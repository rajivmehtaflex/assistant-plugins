// Server facet: RunEventBus, JSONL tailer (ThisDevice), authenticated WebSocket streaming,
// viewer HTTP routes, path-validated source endpoint, and v2 ingest endpoint.
import { open, readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import {
	allow,
	constant,
	contribute,
	defineFacet,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import {
	Http,
	type HttpRequest,
	type HttpResponse,
	type HttpRoute,
	type HttpSocket,
} from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import {
	APP_ROUTE_PATH,
	type FlowEvent,
	FlowIngest,
	INGEST_ROUTE_PATH,
	RUNS_ROUTE_PATH,
	type RunSummaryRecord,
	SOCKET_PATH,
	SOURCE_ROUTE_PATH,
	TOKEN_ROUTE_PATH,
	VIEWER_CSS_PATH,
	VIEWER_JS_PATH,
} from "./contract.ts";
import { flowVisualizerPlugin } from "./plugin.ts";

const FRAME_SOURCES: Readonly<Record<string, readonly string[]>> = { "frame-src": ["'self'"] };
const TAIL_POLL_MS = 400;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_BUS_BUFFER = 20_000;
const MAX_BUS_RUNS = 100;
const LIST_RUNS_LIMIT = 50;

const VIEWER_BASE_CSP = [
	"default-src 'self'",
	"script-src 'self' 'unsafe-inline'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data:",
	"connect-src 'self' ws: wss:",
].join("; ");

export function viewerResponseHeaders(framer?: string): Readonly<Record<string, string>> {
	if (framer === undefined) {
		return {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": `${VIEWER_BASE_CSP}; frame-ancestors 'self'`,
			"X-Frame-Options": "SAMEORIGIN",
		};
	}
	return {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		"Content-Security-Policy": `${VIEWER_BASE_CSP}; frame-ancestors 'self' ${framer}`,
	};
}

/**
 * Decoupled in-memory event bus so Python (JSONL tailer), Node (JSONL tailer),
 * Pi Roam internal listeners, and Cloudflare Workers (POST /ingest) all feed
 * the exact same WebSocket stream and SVG frontend.
 */
export class RunEventBus {
	readonly #buffers = new Map<string, FlowEvent[]>();
	readonly #listeners = new Map<string, Set<(event: FlowEvent) => void>>();
	readonly #allListeners = new Set<(event: FlowEvent) => void>();
	readonly #runs = new Map<string, RunSummaryRecord>();

	publish(event: FlowEvent): void {
		let buf = this.#buffers.get(event.runId);
		if (buf === undefined) {
			buf = [];
			this.#buffers.set(event.runId, buf);
			// Keep the run registry bounded: retire the oldest finished run when full.
			while (this.#runs.size >= MAX_BUS_RUNS) {
				const oldest = this.#runs.keys().next().value;
				if (oldest === undefined) break;
				this.#runs.delete(oldest);
			}
			this.#runs.set(event.runId, {
				runId: event.runId,
				source: event.source,
				label: event.fromLane,
				startedAt: Date.now(),
				done: false,
				events: 0,
			});
		}
		if (buf.length < MAX_BUS_BUFFER) {
			buf.push(event);
		}
		const run = this.#runs.get(event.runId);
		if (run !== undefined) {
			run.events += 1;
			if (event.kind === "run_end") {
				run.done = true;
			}
		}
		const subs = this.#listeners.get(event.runId);
		if (subs !== undefined) {
			for (const cb of subs) {
				cb(event);
			}
		}
		for (const cb of this.#allListeners) {
			cb(event);
		}
	}

	history(runId: string): readonly FlowEvent[] {
		return this.#buffers.get(runId) ?? [];
	}

	subscribe(runId: string, listener: (event: FlowEvent) => void): () => void {
		let subs = this.#listeners.get(runId);
		if (subs === undefined) {
			subs = new Set();
			this.#listeners.set(runId, subs);
		}
		subs.add(listener);
		return () => {
			subs.delete(listener);
			if (subs.size === 0) {
				this.#listeners.delete(runId);
			}
		};
	}

	/** Listens to every event of every run (the stream's agent-latest mode follows run switches with it). */
	subscribeAll(listener: (event: FlowEvent) => void): () => void {
		this.#allListeners.add(listener);
		return () => {
			this.#allListeners.delete(listener);
		};
	}

	/** The newest run's id, newest first in creation order; optionally narrowed to one source. */
	latestRunId(source?: FlowEvent["source"]): string | undefined {
		const ids = [...this.#runs.values()].reverse();
		return (source === undefined ? ids : ids.filter((run) => run.source === source))[0]?.runId;
	}

	/** Recent runs, newest first. */
	listRuns(limit = LIST_RUNS_LIMIT): readonly RunSummaryRecord[] {
		return [...this.#runs.values()].reverse().slice(0, limit);
	}
}

export const runEventBus = new RunEventBus();

/** Safely reads a new slice of bytes from a JSONL file starting at `offset`. */
export async function readJsonlChunk(
	filePath: string,
	offset: number,
): Promise<{ readonly nextOffset: number; readonly events: readonly FlowEvent[]; readonly done: boolean }> {
	let info: import("node:fs").Stats;
	try {
		info = await stat(filePath);
	} catch {
		return { nextOffset: offset, events: [], done: false };
	}
	if (info.size <= offset) {
		return { nextOffset: offset, events: [], done: false };
	}
	const length = info.size - offset;
	const buf = Buffer.alloc(length);
	const handle = await open(filePath, "r");
	try {
		const { bytesRead } = await handle.read(buf, 0, length, offset);
		const text = buf.subarray(0, bytesRead).toString("utf8");
		const lastNewline = text.lastIndexOf("\n");
		if (lastNewline < 0) {
			return { nextOffset: offset, events: [], done: false };
		}
		const complete = text.slice(0, lastNewline);
		const consumedBytes = Buffer.byteLength(complete, "utf8") + 1;
		const events: FlowEvent[] = [];
		let done = false;
		for (const rawLine of complete.split("\n")) {
			const line = rawLine.trim();
			if (line === "") continue;
			try {
				const parsed = JSON.parse(line) as FlowEvent;
				if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") {
					events.push(parsed);
					if (parsed.kind === "run_end") {
						done = true;
					}
				}
			} catch {
				// Skip malformed partial lines
			}
		}
		return { nextOffset: offset + consumedBytes, events, done };
	} finally {
		await handle.close();
	}
}

/** Resolves a path strictly inside `folder`; throws on traversal. */
export function resolveInsideFolder(folder: string, relativePath: string): string {
	const trimmed = folder.trim();
	if (trimmed === "" || !isAbsolute(trimmed)) {
		throw new Error("Project folder must be an absolute path.");
	}
	const root = resolve(trimmed);
	const target = resolve(root, relativePath);
	if (target !== root && !target.startsWith(`${root}${sep}`)) {
		throw new Error("Path escapes project folder.");
	}
	return target;
}

/**
 * Accepts an absolute path only when it is genuinely a `.pi/flows/<run>.jsonl` trace file, so a stream can be located
 * without a folder parameter. `resolve()` collapses any `..` segments before the shape check, so the validated form is
 * the path actually read.
 */
export function safeTracePath(rawPath: string): string | undefined {
	const resolved = resolve(rawPath.trim());
	return /^\/.+\/\.pi\/flows\/[A-Za-z0-9._-]{1,64}\.jsonl$/.test(resolved) ? resolved : undefined;
}

/** Serves the viewer HTML page (`assets/flow-viewer.html`). */
export async function serveViewerHtml(
	framer?: string,
	filePath = pluginFile("assets/flow-viewer.html"),
): Promise<HttpResponse> {
	const body = await readFile(filePath, "utf8");
	return { kind: "html", body, headers: viewerResponseHeaders(framer) };
}

/** Serves a static JS/CSS viewer asset with `kind: "bytes"`. */
export async function serveStaticAsset(filePath: string, mime: string): Promise<HttpResponse> {
	const raw = await readFile(filePath);
	const bytes = new Uint8Array(raw);
	return {
		kind: "bytes",
		mime,
		size: bytes.byteLength,
		read: async (offset, length) => bytes.subarray(offset, Math.min(offset + length, bytes.byteLength)),
		headers: { "Cache-Control": "no-store" },
	};
}

/** Path-validated source reader for the code panel (`GET .../source?folder=...&file=...`). */
export async function serveSourceFile(request: HttpRequest): Promise<HttpResponse> {
	const folder = request.query.get("folder") ?? "";
	const file = request.query.get("file") ?? "";
	if (folder === "" || file === "") {
		return { kind: "error", status: 400, message: "Missing folder or file query parameter." };
	}
	try {
		const target = resolveInsideFolder(folder, file);
		const info = await stat(target);
		if (!info.isFile()) {
			return { kind: "error", status: 404, message: "Source file not found." };
		}
		if (info.size > MAX_SOURCE_BYTES) {
			return { kind: "error", status: 413, message: "Source file exceeds 512 KB limit." };
		}
		const content = await readFile(target, "utf8");
		return { kind: "json", value: { file, content } };
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return { kind: "error", status: 400, message: msg };
	}
}

/** Issues a short-lived WebSocket URL token for signed-in users. */
const tokenRoute: HttpRoute = async (_request, ctx) => {
	const principal = ctx.principal as { readonly kind?: string; readonly signIn?: string } | undefined;
	if (principal?.kind !== "person" || !principal.signIn) {
		return { kind: "error", status: 401, message: "Sign in to Pi Roam to stream flows." };
	}
	try {
		const signIns = await ctx.get(SignIns, {});
		const answer = await signIns.urlToken(
			{ signIn: principal.signIn as never, path: SOCKET_PATH, lasts: "hour" },
			ctx,
		);
		return { kind: "json", value: { url: answer.url } };
	} catch {
		return { kind: "error", status: 500, message: "Could not issue flow stream token." };
	}
};

/**
 * Future-ready ingestion endpoint for distributed producers (e.g., Cloudflare Workers / Tail Workers).
 * Accepts a single FlowEvent or `{ events: FlowEvent[] }` and publishes directly to `runEventBus`.
 */
const ingestRoute: HttpRoute = async (request) => {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return { kind: "error", status: 400, message: "Invalid JSON payload." };
	}
	const list = Array.isArray((body as { events?: unknown })?.events)
		? ((body as { events: unknown[] }).events as FlowEvent[])
		: [body as FlowEvent];
	let accepted = 0;
	for (const ev of list) {
		if (ev && typeof ev === "object" && typeof ev.runId === "string" && typeof ev.kind === "string") {
			runEventBus.publish(ev);
			accepted += 1;
		}
	}
	return { kind: "json", value: { accepted } };
};

/** Lists recent in-memory runs (id, source, label, startedAt, done, event count), newest first. */
const runsRoute: HttpRoute = async () => ({
	kind: "json",
	value: { runs: runEventBus.listRuns().map((run) => ({ ...run })) },
});

/** Finds the newest `*.jsonl` trace inside `<folder>/.pi/flows/`. */
async function findLatestFlowJsonl(folder: string): Promise<{ runId: string; jsonlPath: string } | undefined> {
	const flowsDir = join(resolve(folder), ".pi", "flows");
	let entries: string[];
	try {
		entries = await readdir(flowsDir);
	} catch {
		return undefined;
	}
	let best: { runId: string; jsonlPath: string; mtimeMs: number } | undefined;
	for (const name of entries) {
		if (!name.endsWith(".jsonl")) continue;
		const full = join(flowsDir, name);
		try {
			const info = await stat(full);
			if (!info.isFile()) continue;
			if (best === undefined || info.mtimeMs > best.mtimeMs) {
				best = { runId: name.slice(0, -".jsonl".length), jsonlPath: full, mtimeMs: info.mtimeMs };
			}
		} catch {
			// Skip unreadable entries
		}
	}
	return best === undefined ? undefined : { runId: best.runId, jsonlPath: best.jsonlPath };
}

/**
 * Authenticated WebSocket stream handler.
 * Accepts query params: `run=<runId>&folder=<folder>&jsonl=<path>`.
 * - `run=agent-latest` follows the newest `pi-agent` run in the bus and switches to each newer turn as it opens.
 * - If `run` is omitted but `folder` is given, automatically tails the newest trace in `<folder>/.pi/flows/`.
 * - With no JSONL trace to tail, falls back to the newest in-memory bus run.
 */
const streamSocket: HttpSocket = async (client, request) => {
	const runParam = request.query.get("run") ?? "";
	const folder = request.query.get("folder") ?? "";
	const jsonlParam = request.query.get("jsonl") ?? "";
	const jpParam = request.query.get("jp") ?? "";

	let closed = false;
	let timer: ReturnType<typeof setInterval> | undefined;

	const sendBatch = (events: readonly FlowEvent[]) => {
		if (closed || events.length === 0) return;
		if (client.readyState === 1) {
			client.send(JSON.stringify({ type: "events", events }));
		}
	};

	const sendDone = () => {
		if (closed) return;
		if (client.readyState === 1) {
			client.send(JSON.stringify({ type: "done" }));
		}
	};

	const sendReset = (nextRunId: string) => {
		if (closed) return;
		if (client.readyState === 1) {
			client.send(JSON.stringify({ type: "reset", runId: nextRunId }));
		}
	};

	const cleanup = () => {
		closed = true;
		if (timer !== undefined) clearInterval(timer);
	};

	// Agent-latest mode: an always-on monitor that replays the newest pi-agent turn and follows each
	// newer one as it opens (reset → history → live). The socket stays open across turns.
	if (runParam === "agent-latest") {
		let currentRun: string | undefined = runEventBus.latestRunId("pi-agent");
		let unsubRun: (() => void) | undefined;
		const attach = (runId: string) => {
			unsubRun?.();
			unsubRun = runEventBus.subscribe(runId, (ev) => {
				sendBatch([ev]);
				if (ev.kind === "run_end") {
					// The finished turn's replay becomes available in the viewer; the monitor stays open.
					sendDone();
				}
			});
			// The triggering event is already buffered, so the replay covers it.
			sendBatch(runEventBus.history(runId));
		};
		if (currentRun !== undefined) {
			attach(currentRun);
		}
		const unsubAll = runEventBus.subscribeAll((ev) => {
			if (closed || ev.source !== "pi-agent" || ev.runId === currentRun) return;
			if (ev.kind !== "run_start") return; // only a newly opened turn moves the monitor
			currentRun = ev.runId;
			sendReset(ev.runId);
			attach(ev.runId);
		});
		client.on("close", () => {
			cleanup();
			unsubAll();
			unsubRun?.();
		});
		client.on("error", () => {
			cleanup();
			unsubAll();
			unsubRun?.();
		});
		return;
	}

	let runId = runParam;
	let autoJsonlPath: string | undefined;

	if (runId === "" && folder !== "") {
		const latest = await findLatestFlowJsonl(folder);
		if (latest !== undefined) {
			runId = latest.runId;
			autoJsonlPath = latest.jsonlPath;
		}
	}
	// No JSONL trace to select: fall back to the newest in-memory run (usually a pi-agent turn).
	if (runId === "") {
		runId = runEventBus.latestRunId() ?? "";
	}

	if (runId === "") {
		client.send(
			JSON.stringify({ type: "error", message: "No flow runs found yet. Run a script with run_with_flow." }),
		);
		client.close(1008, "No run");
		return;
	}

	// Replay any buffered events from the decoupled RunEventBus immediately.
	const existing = runEventBus.history(runId);
	if (existing.length > 0) {
		sendBatch(existing);
		if (existing.some((e) => e.kind === "run_end")) {
			sendDone();
		}
	}

	const unsubscribe = runEventBus.subscribe(runId, (ev) => {
		sendBatch([ev]);
		if (ev.kind === "run_end") {
			sendDone();
		}
	});

	// If a ThisDevice JSONL file path is available, tail it incrementally (~400ms poll).
	// A pi-agent run lives only in memory, so it never starts a poller.
	let jsonlPath: string | undefined;
	if (!existing.some((e) => e.source === "pi-agent")) {
		if (autoJsonlPath !== undefined) {
			jsonlPath = autoJsonlPath;
		} else if (jpParam !== "") {
			jsonlPath = safeTracePath(jpParam);
		} else if (jsonlParam !== "" && folder !== "") {
			try {
				jsonlPath = resolveInsideFolder(folder, jsonlParam);
			} catch {
				jsonlPath = undefined;
			}
		} else if (folder !== "") {
			try {
				jsonlPath = resolveInsideFolder(folder, `.pi/flows/${runId}.jsonl`);
			} catch {
				jsonlPath = undefined;
			}
		}
	}

	if (jsonlPath !== undefined) {
		let offset = 0;
		let finished = false;
		const poll = async () => {
			if (closed || finished || jsonlPath === undefined) return;
			const chunk = await readJsonlChunk(jsonlPath, offset);
			offset = chunk.nextOffset;
			if (chunk.events.length > 0) {
				sendBatch(chunk.events);
			}
			if (chunk.done) {
				finished = true;
				if (timer !== undefined) clearInterval(timer);
				sendDone();
			}
		};
		await poll();
		if (!finished) {
			timer = setInterval(() => {
				void poll();
			}, TAIL_POLL_MS);
		}
	}

	client.on("close", () => {
		cleanup();
		unsubscribe();
	});
	client.on("error", () => {
		cleanup();
		unsubscribe();
	});
};

function serveRoutes(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, flowVisualizerPlugin.id("http"), (self) => {
		self.contribute(Http, {
			csp: FRAME_SOURCES,
			routes: {
				[`GET ${APP_ROUTE_PATH}`]: {
					public: true,
					handler: (request: HttpRequest) => serveViewerHtml(request.framer),
				},
				[`GET ${VIEWER_JS_PATH}`]: {
					public: true,
					handler: () =>
						serveStaticAsset(pluginFile("assets/flow-viewer.js"), "application/javascript; charset=utf-8"),
				},
				[`GET ${VIEWER_CSS_PATH}`]: {
					public: true,
					handler: () => serveStaticAsset(pluginFile("assets/flow-viewer.css"), "text/css; charset=utf-8"),
				},
				[`GET ${TOKEN_ROUTE_PATH}`]: tokenRoute,
				[`GET ${SOURCE_ROUTE_PATH}`]: serveSourceFile,
				[`POST ${INGEST_ROUTE_PATH}`]: ingestRoute,
				[`GET ${RUNS_ROUTE_PATH}`]: runsRoute,
			},
			sockets: {
				[SOCKET_PATH]: streamSocket,
			},
		});
	});
}

/** Allows the plugin's own workers (and the server) to publish agent flow events; nobody else. */
const WORKER_ALLOWED = allow({ granted: [] });
const NOT_A_WORKER = deny("flow-visualizer: only a session worker may publish agent flow events");

export default defineFacet((host) => {
	serveRoutes(host);
	// The worker facet's pi-durable hooks publish `pi-agent` events here, fire-and-forget, over chord.
	host.serve(
		FlowIngest,
		(_params, _principal, _admitted, _objSelf) => ({
			publish: async ({ events }) => {
				let accepted = 0;
				for (const event of events) {
					runEventBus.publish(event);
					accepted += 1;
				}
				return { accepted };
			},
		}),
		{
			admit: (_params, principal) =>
				constant(principal.kind === "worker" || principal.kind === "server" ? WORKER_ALLOWED : NOT_A_WORKER),
		},
	);
});
