import {
	type Ctx,
	contribute,
	defineFacet,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	type SignInId,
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
	askPiAgentDeclaration,
	BRAIN_POLL_MS,
	BRAIN_TIMEOUT_MS,
	IDLE_WAIT_MS,
	instructions,
	parseQuestion,
} from "./brain.ts";
import {
	buildAudioInputAppend,
	buildFunctionCallOutput,
	buildResponseCreate,
	buildSessionUpdate,
	buildTruncateItem,
	parseOpenAIServerMessage,
	shouldAcceptOpenAISessionReady,
	shouldProcessOpenAIServerAction,
} from "./openai-protocol.ts";
import { realtimeVoicePlugin } from "./plugin.ts";
import {
	type RealtimeTarget,
	resolveRealtimeTarget,
} from "./realtime-config.ts";
import { OpenAIRealtimeUsageAccumulator } from "./realtime-usage.ts";
import {
	buildRelayTokenResponse,
	MAX_CLIENT_FRAME_BYTES,
	validateClientFrame,
	validatePlaybackProgress,
	validateStartFrame,
} from "./relay-protocol.ts";
import {
	cancelPendingToolCalls,
	consumePendingToolCall,
	markCompletedToolCalls,
} from "./tool-call-gate.ts";

const CONNECT_TIMEOUT_MS = 20_000;
const ACCESS_TIMEOUT_MS = 10_000;

/** The session agent behind a call: where brain questions go, and as whom. */
interface Brain {
	session: SessionId;
	person: PersonId;
	name: string;
}

/** A tool call Realtime made, waiting for the Pi agent's answer. */
interface PendingCall {
	id: string;
	responseId: string;
	name: string;
	question: string | null;
	started: boolean;
}

interface OutputItem {
	readonly itemId: string;
	readonly contentIndex: number;
	readonly responseId: string;
	durationMs: number;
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
 * only the final text comes back, for the Realtime voice model to speak.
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
		return buildRelayTokenResponse(answer.url);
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
		let upstreamOpen = false;
		let sessionCreated = false;
		let brainResolved = false;
		let sessionUpdateSent = false;
		let configured = false;
		let turnOpen = false;
		let brain: Brain | null = null;
		let requestedBrain = false;
		let latestOutput: OutputItem | undefined;
		let interruptedOutput: OutputItem | undefined;
		let interruptResetTimer: NodeJS.Timeout | undefined;
		const callStartedAt = Date.now();
		const usage = new OpenAIRealtimeUsageAccumulator();
		const pendingCalls = new Map<string, PendingCall>();
		const cancelledResponses = new Set<string>();
		const clean = () => {
			if (settled) return;
			settled = true;
			pendingCalls.clear();
			cancelledResponses.clear();
			if (timeout) clearTimeout(timeout);
			if (interruptResetTimer) clearTimeout(interruptResetTimer);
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
		/** Configure only after the model-created event and the Pi Send check. */
		const maybeSendSessionUpdate = () => {
			if (
				sessionUpdateSent ||
				!upstreamOpen ||
				!sessionCreated ||
				!brainResolved ||
				upstream?.readyState !== WebSocket.OPEN
			)
				return;
			sessionUpdateSent = true;
			upstream.send(
				JSON.stringify(
					buildSessionUpdate({
						brain: brain !== null,
						instructionsText: instructions(brain !== null),
						toolDeclaration: askPiAgentDeclaration(),
					}),
				),
			);
		};

		/** Answers one Realtime tool call, keeping stale async replies out of the session. */
		const resolveCall = async (call: PendingCall) => {
			const sendResponse = (answer: string) => {
				if (!consumePendingToolCall(pendingCalls, call.id)) return;
				if (!settled && upstream?.readyState === WebSocket.OPEN) {
					upstream.send(
						JSON.stringify(buildFunctionCallOutput(call.id, { answer })),
					);
					upstream.send(JSON.stringify(buildResponseCreate()));
				}
			};
			if (call.name !== ASK_PI_AGENT || call.question === null) {
				sendResponse(ANSWER_UNREADABLE);
				return;
			}
			if (brain === null) {
				sendResponse(ANSWER_NO_BRAIN);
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
					call.id,
					call.question,
					ctx,
				);
			} catch {
				answer = ANSWER_REFUSED;
			}
			if (settled || !pendingCalls.has(call.id)) return;
			sendToClient({ type: "relay.brain", state: "answered", text: answer });
			sendResponse(answer);
		};
		/** The call's first frame named its brain (or not): check Send, then configure. */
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
			requestedBrain = sessionId !== null;
			brainResolved = true;
			maybeSendSessionUpdate();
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
				// An older page bundle opens with audio alone: run without a brain.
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
			const progress = validatePlaybackProgress(
				text,
				interruptedOutput === undefined
					? undefined
					: {
							itemId: interruptedOutput.itemId,
							contentIndex: interruptedOutput.contentIndex,
							maxPlayedMs: interruptedOutput.durationMs,
						},
			);
			if (progress.ok) {
				if (upstream?.readyState === WebSocket.OPEN) {
					upstream.send(
						JSON.stringify(
							buildTruncateItem(
								progress.itemId,
								progress.contentIndex,
								progress.playedMs,
							),
						),
					);
				}
				interruptedOutput = undefined;
				if (interruptResetTimer) clearTimeout(interruptResetTimer);
				interruptResetTimer = undefined;
				return;
			}
			if (progress.reason === "stale playback progress") return;
			if (progress.reason !== "unsupported event type") {
				sendError(client, "Invalid voice playback progress.");
				clean();
				return;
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
			if (configured && upstream?.readyState === WebSocket.OPEN) {
				upstream.send(JSON.stringify(buildAudioInputAppend(check.audio)));
			}
		});

		let target: RealtimeTarget;
		try {
			target = resolveRealtimeTarget();
		} catch (error) {
			if (settled || client.readyState !== WebSocket.OPEN) return;
			sendError(
				client,
				error instanceof Error
					? error.message
					: "Realtime credentials are unavailable.",
			);
			clean();
			return;
		}
		const providerName =
			target.mode === "openai" ? "OpenAI Realtime" : "custom Realtime endpoint";
		try {
			// Upstream credentials stay in this server-side handshake and never reach the page.
			upstream = new WebSocket(target.url, {
				headers: { Authorization: `Bearer ${target.bearerToken}` },
				maxPayload: 1024 * 1024,
			});
		} catch {
			sendError(client, `Could not open the ${providerName} connection.`);
			clean();
			return;
		}

		timeout = setTimeout(() => {
			if (!configured) {
				sendError(client, `${providerName} did not finish setting up in time.`);
				clean();
			}
		}, CONNECT_TIMEOUT_MS);

		upstream.on("open", () => {
			upstreamOpen = true;
			maybeSendSessionUpdate();
		});

		upstream.on("message", (data) => {
			if (settled) return;
			const actions = parseOpenAIServerMessage(textFromRaw(data));
			for (const action of actions) {
				if (!shouldProcessOpenAIServerAction(configured, action)) continue;
				switch (action.kind) {
					case "session_created": {
						sessionCreated = true;
						maybeSendSessionUpdate();
						break;
					}
					case "ready": {
						if (
							!shouldAcceptOpenAISessionReady({
								sessionCreated,
								sessionUpdateSent,
								configured,
							})
						)
							break;
						configured = true;
						if (timeout) clearTimeout(timeout);
						sendToClient({ type: "session.updated" });
						sendToClient({
							type: "relay.ready",
							brain: brain !== null,
							requested: requestedBrain,
						});
						if (target.mode === "custom") {
							sendToClient({
								type: "relay.cost",
								cost_dollars: null,
								duration_ms: Date.now() - callStartedAt,
							});
						}
						break;
					}
					case "speech_started": {
						for (const call of cancelPendingToolCalls(pendingCalls)) {
							cancelledResponses.add(call.responseId);
							if (call.question !== null && brain !== null)
								sendToClient({ type: "relay.brain", state: "dropped" });
						}
						interruptedOutput = latestOutput;
						if (interruptResetTimer) clearTimeout(interruptResetTimer);
						const captured = interruptedOutput;
						interruptResetTimer = setTimeout(() => {
							if (interruptedOutput === captured) interruptedOutput = undefined;
						}, 2_000);
						sendToClient({ type: "input_audio_buffer.speech_started" });
						break;
					}
					case "audio": {
						const durationMs =
							Buffer.from(action.data, "base64").byteLength / 48;
						latestOutput =
							latestOutput?.itemId === action.itemId &&
							latestOutput.contentIndex === action.contentIndex
								? {
										...latestOutput,
										durationMs: latestOutput.durationMs + durationMs,
									}
								: {
										itemId: action.itemId,
										contentIndex: action.contentIndex,
										responseId: action.responseId,
										durationMs,
									};
						if (!turnOpen) {
							turnOpen = true;
							sendToClient({ type: "response.created" });
						}
						sendToClient({
							type: "response.output_audio.delta",
							item_id: action.itemId,
							content_index: action.contentIndex,
							delta: action.data,
						});
						break;
					}
					case "assistant_transcript_delta": {
						if (!turnOpen) {
							turnOpen = true;
							sendToClient({ type: "response.created" });
						}
						sendToClient({
							type: "response.output_audio_transcription.delta",
							item_id: action.itemId,
							delta: action.text,
						});
						break;
					}
					case "assistant_transcript_done": {
						sendToClient({
							type: "response.output_audio_transcription.done",
							item_id: action.itemId,
							transcript: action.text,
						});
						break;
					}
					case "response_done": {
						turnOpen = false;
						sendToClient({
							type: "relay.cost",
							cost_dollars:
								target.mode === "openai" ? usage.add(action.usage) : null,
							duration_ms: Date.now() - callStartedAt,
						});
						sendToClient({ type: "response.output_audio.done" });
						sendToClient({
							type: "response.done",
							response_id: action.responseId,
							status: action.status,
						});
						if (action.status === "completed") {
							for (const call of markCompletedToolCalls(
								pendingCalls,
								action.responseId,
							)) {
								void resolveCall(call);
							}
						} else {
							cancelledResponses.add(action.responseId);
							for (const call of cancelPendingToolCalls(
								pendingCalls,
								action.responseId,
							)) {
								if (call.question !== null && brain !== null)
									sendToClient({ type: "relay.brain", state: "dropped" });
							}
						}
						break;
					}
					case "tool_call": {
						if (cancelledResponses.has(action.responseId)) break;
						const pending: PendingCall = {
							id: action.id,
							responseId: action.responseId,
							name: action.name,
							question:
								action.name === ASK_PI_AGENT
									? parseQuestion(action.arguments)
									: null,
							started: false,
						};
						pendingCalls.set(pending.id, pending);
						break;
					}
					case "error": {
						if (!configured) {
							if (timeout) clearTimeout(timeout);
							sendError(
								client,
								`${providerName} rejected the session setup. Check endpoint access and credentials.`,
							);
							clean();
							return;
						}
						sendToClient({
							type: "error",
							error: { message: "Realtime provider reported an error." },
						});
						break;
					}
				}
			}
		});

		upstream.on("unexpected-response", (_request, response) => {
			if (timeout) clearTimeout(timeout);
			const status = response.statusCode;
			const accessHint =
				status === 401 || status === 403
					? target.mode === "openai"
						? " Check OPENAI_API_KEY access and billing."
						: " Check the proxy bearer token and endpoint authentication."
					: "";
			sendError(
				client,
				`${providerName} rejected the connection (HTTP ${status ?? "unknown"}).${accessHint}`,
			);
			clean();
		});

		upstream.on("error", () => {
			if (timeout) clearTimeout(timeout);
			sendError(client, `${providerName} connection failed.`);
			clean();
		});

		upstream.on("close", () => {
			if (timeout) clearTimeout(timeout);
			if (!settled && client.readyState === WebSocket.OPEN)
				client.close(1000, `${providerName} session ended`);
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
