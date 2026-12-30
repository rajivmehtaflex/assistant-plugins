import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type Ctx,
	contribute,
	defineFacet,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	type SignInId,
	type ThingId,
	until,
} from "@earendil-works/pi-roam/v1";
import {
	callerKey,
	Http,
	type HttpRoute,
	type HttpSocket,
	ServerRuntime,
	SessionAccess,
	type WebSocketHandle,
} from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import WebSocket, { type RawData } from "ws";
import {
	ANSWER_NO_BRAIN,
	ANSWER_REFUSED,
	ANSWER_UNREADABLE,
	ANSWER_WAIT_FALLBACK,
	ASK_PI_AGENT,
	answerAfter,
	askPiAgentTool,
	BRAIN_POLL_MS,
	BRAIN_TIMEOUT_MS,
	IDLE_WAIT_MS,
	instructions,
	parseQuestion,
	toolOutput,
} from "./brain.ts";
import { realtimeVoicePlugin } from "./plugin.ts";
import {
	MAX_CLIENT_FRAME_BYTES,
	validateClientFrame,
	validateStartFrame,
} from "./relay-protocol.ts";

const REALTIME_URL = "wss://openrouter.ai/api/alpha/realtime";
const MODEL = "x-ai/grok-voice";
const CONNECT_TIMEOUT_MS = 20_000;
const ACCESS_TIMEOUT_MS = 10_000;

/** The session agent behind a call: where brain questions go, and as whom. */
interface Brain {
	session: SessionId;
	person: PersonId;
	name: string;
}

/** A tool call Grok made, waiting for its answer and for the response that holds it to end. */
interface PendingCall {
	callId: string;
	question: string | null;
	responseDone: boolean;
	asked: boolean;
	answer: string | null;
}

function findOpenRouterSecretRef(): { thing: ThingId; token: string } | null {
	const paths = [
		join(homedir(), ".local/share/pi/pis/stage/server/store.sqlite"),
		join(homedir(), ".local/share/pi/pis/default/server/store.sqlite"),
	];
	for (const path of paths) {
		let db: DatabaseSync | null = null;
		try {
			db = new DatabaseSync(path, { open: true, readOnly: true });
			const row = db
				.prepare(
					' SELECT provider, token FROM "pi.providers.model-providers:pi.providers.model-providers" WHERE providerType = ? AND token != ? LIMIT 1',
				)
				.get("openrouter", "") as
				| { provider?: string; token?: string }
				| undefined;
			if (row?.provider && row.token)
				return { thing: row.provider as ThingId, token: row.token };
		} catch {
			// Try the next Pi Roam instance without returning or logging vault metadata.
		} finally {
			db?.close();
		}
	}
	return null;
}

function decodeSecret(bytes: Uint8Array): string | null {
	const raw = new TextDecoder().decode(bytes).trim();
	if (!raw) return null;
	if (!raw.startsWith("{")) return raw;
	try {
		const parsed = JSON.parse(raw) as {
			key?: unknown;
			apiKey?: unknown;
			access?: unknown;
		};
		const value = parsed.key ?? parsed.apiKey ?? parsed.access;
		return typeof value === "string" && value.trim() ? value.trim() : null;
	} catch {
		return null;
	}
}

async function openRouterKey(ctx: Ctx): Promise<string | null> {
	const ref = findOpenRouterSecretRef();
	if (!ref) return null;
	try {
		const secrets = await ctx.get(Secrets, {});
		return decodeSecret(
			await secrets.get({ thing: ref.thing, token: ref.token }, ctx),
		);
	} catch {
		return null;
	}
}

function textFromRaw(data: RawData): string {
	if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
	if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
	return data.toString("utf8");
}

function sizeOfRaw(data: RawData): number {
	if (Array.isArray(data)) return Buffer.concat(data).length;
	if (data instanceof ArrayBuffer) return data.byteLength;
	return data.length;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `promise`, refused when it has not answered in `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out")), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

function sendError(socket: WebSocketHandle, message: string): void {
	if (socket.readyState !== WebSocket.OPEN) return;
	socket.send(JSON.stringify({ type: "relay.error", message }));
	socket.close(1011, "realtime setup failed");
}

function sessionUpdate(brain: boolean): string {
	return JSON.stringify({
		type: "session.update",
		session: {
			type: "realtime",
			instructions: instructions(brain),
			output_modalities: ["audio"],
			audio: {
				input: {
					format: { type: "audio/pcm", rate: 24_000 },
					turn_detection: { type: "server_vad" },
					transcription: {},
				},
				output: { format: { type: "audio/pcm", rate: 24_000 } },
			},
			tools: [askPiAgentTool()],
			// Without a session behind the call there is nothing the tool could
			// ask; Grok then answers alone instead of calling it for nothing.
			tool_choice: brain ? "auto" : "none",
		},
	});
}

/**
 * Whether `principal` may send to `session`'s agent (its Send tick). The
 * session's access is served on its worker, so it is reached as the server
 * through the runtime's root — never from the socket's own context, which
 * has no route to a worker.
 */
async function maySend(
	host: ServerRuntime["host"],
	session: SessionId,
	principal: PiRoamPrincipal,
	ctx: Ctx,
): Promise<boolean> {
	return within(
		host.root(async (root) => {
			const access = await root.get(SessionAccess, {
				session,
				callerKey: callerKey(principal),
			});
			try {
				const answer = await until(
					access.answer,
					(now) => now !== undefined,
					root,
				);
				return answer?.ticks.includes("send") === true;
			} finally {
				access.release();
			}
		}, ctx),
		ACCESS_TIMEOUT_MS,
	);
}

/**
 * Places `question` in front of `brain`'s session agent as the person's own
 * message and waits for the agent's final answer. The agent runs whatever the
 * request needs — skills, MCP servers, tools — as it would for a typed message;
 * only the final text comes back, for Grok to speak.
 */
async function askBrain(
	host: ServerRuntime["host"],
	brain: Brain,
	callId: string,
	question: string,
	ctx: Ctx,
): Promise<string> {
	const { session } = brain;
	const readState = async (entries: number) =>
		host.root(
			async (root) =>
				(await root.get(SessionControl, { session })).answer({ entries }, root),
			ctx,
		);
	const deadline = Date.now() + BRAIN_TIMEOUT_MS;
	// Let a run already under way finish first, so the answer read back is
	// this question's and not the one that was running.
	const idleBy = Date.now() + IDLE_WAIT_MS;
	while ((await readState(1)).state === "working" && Date.now() < idleBy)
		await sleep(BRAIN_POLL_MS);
	const sentAt = Date.now();
	await host.root(
		async (root) =>
			(await root.get(SessionControl, { session })).send(
				{
					text: question,
					// The person's own words, from their own signed-in call.
					author: { kind: "person", person: brain.person, name: brain.name },
					requestId: `voice:${callId}:${sentAt}`,
					whenBusy: "followUp",
				},
				root,
			),
		ctx,
	);
	while (Date.now() < deadline) {
		await sleep(BRAIN_POLL_MS);
		const state = await readState(5);
		const text = answerAfter(state.answers, sentAt, brain.person);
		if (text !== null) return text;
	}
	return ANSWER_WAIT_FALLBACK;
}

const activeByPerson = new Map<string, WebSocketHandle>();

const SOCKET_PATH = "/x/junctionai.realtimevoice/session";

/**
 * Issues a short-lived URL token for the session socket. Pages authenticate
 * plugin requests with their sign-in token as a bearer header (Pi Roam never
 * sets cookies), but browsers cannot send headers on a WebSocket handshake, so
 * the page asks for this token first and rides it in the socket URL's
 * `pi-roam-token` query — the sign-in plugin honors it, only for that path.
 */
const tokenRoute: HttpRoute = async (_request, ctx) => {
	const principal = ctx.principal as
		| { kind?: string; person?: string; signIn?: SignInId }
		| undefined;
	if (principal?.kind !== "person" || !principal.signIn) {
		return { kind: "error", status: 403, message: "Sign in to use voice." };
	}
	try {
		const signIns = await ctx.get(SignIns, {});
		const answer = await signIns.urlToken(
			{ signIn: principal.signIn, path: SOCKET_PATH, lasts: "hour" },
			ctx,
		);
		return { kind: "json", value: { url: answer.url } };
	} catch {
		return {
			kind: "error",
			status: 500,
			message: "Could not start the voice session.",
		};
	}
};

const realtimeSocket =
	(runtime: { readonly value: ServerRuntime }): HttpSocket =>
	async (client, _request, ctx) => {
		const principal = ctx.principal as PiRoamPrincipal | undefined;
		if (principal?.kind !== "person") {
			client.close(1008, "sign in to use voice");
			return;
		}
		const owner = principal.person;
		if (activeByPerson.has(owner)) {
			client.close(1008, "a voice call is already active");
			return;
		}
		activeByPerson.set(owner, client);

		let upstream: WebSocket | undefined;
		let timeout: NodeJS.Timeout | undefined;
		let settled = false;
		let started = false;
		let brain: Brain | null = null;
		let pending: PendingCall | undefined;
		const clean = () => {
			if (settled) return;
			settled = true;
			pending = undefined;
			if (timeout) clearTimeout(timeout);
			if (activeByPerson.get(owner) === client) activeByPerson.delete(owner);
			if (
				upstream &&
				(upstream.readyState === WebSocket.OPEN ||
					upstream.readyState === WebSocket.CONNECTING)
			) {
				upstream.close(1000, "browser call ended");
			}
		};
		client.on("close", clean);
		client.on("error", clean);

		const sendToClient = (event: Record<string, unknown>) => {
			if (!settled && client.readyState === WebSocket.OPEN)
				client.send(JSON.stringify(event));
		};
		const sendSessionUpdate = () => {
			if (upstream?.readyState === WebSocket.OPEN)
				upstream.send(sessionUpdate(brain !== null));
		};

		/** Hands a finished tool call back to Grok once both its answer and its response are in. */
		const flushCall = () => {
			const call = pending;
			if (!call || !call.responseDone || call.answer === null) return;
			pending = undefined;
			if (upstream?.readyState !== WebSocket.OPEN) return;
			upstream.send(
				JSON.stringify({
					type: "conversation.item.create",
					item: {
						type: "function_call_output",
						call_id: call.callId,
						output: toolOutput(call.answer),
					},
				}),
			);
			upstream.send(JSON.stringify({ type: "response.create" }));
		};
		/** Answers one tool call: through the brain when there is one, else with why not. */
		const resolveCall = async () => {
			const call = pending;
			if (!call || call.asked) return;
			call.asked = true;
			if (call.question === null) {
				call.answer = ANSWER_UNREADABLE;
				flushCall();
				return;
			}
			if (brain === null) {
				call.answer = ANSWER_NO_BRAIN;
				flushCall();
				return;
			}
			sendToClient({
				type: "relay.brain",
				state: "working",
				question: call.question,
			});
			let answer: string;
			try {
				answer = await askBrain(
					runtime.value.host,
					brain,
					call.callId,
					call.question,
					ctx,
				);
			} catch {
				answer = ANSWER_REFUSED;
			}
			if (settled) return;
			// The answer is shown when it comes, even for a call the caller cut
			// off meanwhile; only an uncutoff one is handed to Grok to speak.
			sendToClient({ type: "relay.brain", state: "answered", text: answer });
			if (pending !== call) return;
			call.answer = answer;
			flushCall();
		};
		/** The call's first frame named its brain (or not): checked, then Grok is told. */
		const begin = async (sessionId: string | null) => {
			let behind: Brain | null = null;
			if (sessionId !== null) {
				try {
					const session = sessionId as SessionId;
					if (await maySend(runtime.value.host, session, principal, ctx))
						behind = { session, person: owner, name: principal.name };
				} catch {
					behind = null;
				}
			}
			if (settled) return;
			brain = behind;
			sendSessionUpdate();
			sendToClient({
				type: "relay.ready",
				brain: behind !== null,
				requested: sessionId !== null,
			});
		};

		// Registered before the first await: the page sends `relay.start` the
		// moment the socket opens, while the credential is still being read.
		client.on("message", (data, isBinary) => {
			if (settled) return;
			if (isBinary || sizeOfRaw(data) > MAX_CLIENT_FRAME_BYTES) {
				sendError(
					client,
					"Only small JSON audio frames are accepted on this socket.",
				);
				clean();
				return;
			}
			const text = textFromRaw(data);
			if (!started) {
				started = true;
				const start = validateStartFrame(text);
				if (start.ok) {
					void begin(start.session);
					return;
				}
				// An older page bundle opens with audio alone: the call runs on Grok only.
				if (!validateClientFrame(text).ok) {
					sendError(
						client,
						"Unsupported voice event; this socket only accepts audio appends.",
					);
					clean();
					return;
				}
				void begin(null);
			}
			const check = validateClientFrame(text);
			if (!check.ok) {
				sendError(
					client,
					"Unsupported voice event; this socket only accepts audio appends.",
				);
				clean();
				return;
			}
			if (upstream?.readyState === WebSocket.OPEN) upstream.send(text);
		});

		const key = await openRouterKey(ctx);
		if (settled || client.readyState !== WebSocket.OPEN) return;
		if (!key) {
			sendError(
				client,
				"OpenRouter credential is unavailable from Pi Roam's provider vault.",
			);
			clean();
			return;
		}

		const url = new URL(REALTIME_URL);
		url.searchParams.set("model", MODEL);
		try {
			// The credential is used only inside these server-side handshake headers;
			// it is never relayed to the browser or logged.
			upstream = new WebSocket(url, {
				headers: { Authorization: `Bearer ${key}` },
				maxPayload: 1024 * 1024,
			});
		} catch {
			sendError(client, "Could not open the OpenRouter Realtime connection.");
			clean();
			return;
		}

		let configured = false;
		timeout = setTimeout(() => {
			if (!configured) {
				sendError(
					client,
					"OpenRouter Realtime did not finish connecting in time.",
				);
				clean();
			}
		}, CONNECT_TIMEOUT_MS);

		upstream.on("open", () => {
			sendSessionUpdate();
		});

		upstream.on("message", (data) => {
			const message = textFromRaw(data);
			let event: {
				type?: unknown;
				call_id?: unknown;
				name?: unknown;
				arguments?: unknown;
				response?: { status?: unknown } | null;
			} | null = null;
			try {
				event = JSON.parse(message);
			} catch {
				// Relay provider frames unchanged; the browser treats them as protocol noise.
			}
			const type = typeof event?.type === "string" ? event.type : "";
			if (type === "session.updated") {
				configured = true;
				if (timeout) clearTimeout(timeout);
			}
			if (type === "error" && !configured) {
				if (timeout) clearTimeout(timeout);
				sendError(
					client,
					"OpenRouter Realtime rejected the session setup. Check model access and account balance.",
				);
				clean();
				return;
			}
			if (type === "response.function_call_arguments.done") {
				// Grok asked for the brain. The browser hears of it through relay.brain.
				if (typeof event?.call_id === "string") {
					pending = {
						callId: event.call_id,
						question:
							event.name === ASK_PI_AGENT
								? parseQuestion(event.arguments)
								: null,
						responseDone: false,
						asked: false,
						answer: null,
					};
					void resolveCall();
				}
				return;
			}
			if (type === "response.done") {
				if (pending && !pending.responseDone) {
					if (event?.response?.status === "completed") {
						pending.responseDone = true;
						flushCall();
					} else {
						// Cancelled (the caller barged in): nothing is spoken for it,
						// the panel stops waiting, and the answer, if the agent gives
						// one, is still shown and stays in the session's transcript.
						const cut = pending;
						pending = undefined;
						if (cut.asked && cut.question !== null && brain !== null)
							sendToClient({ type: "relay.brain", state: "dropped" });
					}
				}
			}
			if (client.readyState === WebSocket.OPEN) client.send(message);
		});

		upstream.on("unexpected-response", (_request, response) => {
			if (timeout) clearTimeout(timeout);
			const status = response.statusCode;
			const accessHint =
				status === 401 || status === 403
					? " Check realtime access, region, and account balance."
					: "";
			sendError(
				client,
				`OpenRouter rejected the Realtime connection (HTTP ${status ?? "unknown"}).${accessHint}`,
			);
			clean();
		});

		upstream.on("error", () => {
			if (timeout) clearTimeout(timeout);
			sendError(client, "OpenRouter Realtime connection failed.");
			clean();
		});

		upstream.on("close", () => {
			if (timeout) clearTimeout(timeout);
			if (!settled && client.readyState === WebSocket.OPEN)
				client.close(1000, "OpenRouter session ended");
			clean();
		});
	};

export default defineFacet((host) => {
	// The brain call reaches a session's worker as the server, through the
	// server runtime — a registry, so it needs an object to be declared in.
	contribute(host, realtimeVoicePlugin.id("brain"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.contribute(Http, {
			routes: { "GET /x/junctionai.realtimevoice/token": tokenRoute },
			sockets: { [SOCKET_PATH]: realtimeSocket(runtime) },
		});
	});
});
