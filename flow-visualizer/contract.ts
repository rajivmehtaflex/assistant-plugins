// Shared, data-only contract imported by server.ts, worker.ts, and web.tsx.
import { int, map, num, obj, oneOf, opt, type Static, str, unknown } from "@earendil-works/pi-roam/v1";

export { messages } from "./messages.ts";

/** Direct agent tool name: matches between worker.ts and web.tsx's standalone toolCard. */
export const RUN_FLOW_TOOL = "run_with_flow";

/** HTTP routes and WebSocket endpoint. */
export const APP_ROUTE_PATH = "/x/codespace.flow-visualizer/app";
export const VIEWER_JS_PATH = "/x/codespace.flow-visualizer/flow-viewer.js";
export const VIEWER_CSS_PATH = "/x/codespace.flow-visualizer/flow-viewer.css";
export const TOKEN_ROUTE_PATH = "/x/codespace.flow-visualizer/token";
export const SOURCE_ROUTE_PATH = "/x/codespace.flow-visualizer/source";
export const INGEST_ROUTE_PATH = "/x/codespace.flow-visualizer/ingest";
export const SOCKET_PATH = "/x/codespace.flow-visualizer/stream";

/** Supported execution runtimes for the generalized event bus. */
export const FlowSource = oneOf("python", "node", "pi-agent", "cloudflare");
export type FlowSource = Static<typeof FlowSource>;

/** Event kinds understood by the generic sequence diagram renderer. */
export const FlowEventKind = oneOf("run_start", "run_end", "call", "return", "exception", "span_start", "span_end");
export type FlowEventKind = Static<typeof FlowEventKind>;

/**
 * Runtime-agnostic execution event emitted by any producer (Python tracer v1,
 * Node hook v1.1, Pi Roam agent listener v1.1+, Cloudflare OTel/Tail Worker v2).
 */
export const FlowEvent = obj({
	t: num(),
	runId: str(),
	source: FlowSource,
	kind: FlowEventKind,
	fromLane: str(),
	toLane: str(),
	label: str(),
	depth: int(),
	durationMs: opt(num()),
	file: opt(str()),
	line: opt(int()),
	callerLine: opt(int()),
	args: opt(map(str())),
	returned: opt(str()),
	exc: opt(str()),
	attrs: opt(map(unknown())),
});
export type FlowEvent = Static<typeof FlowEvent>;

/** Returned by `run_with_flow` so the transcript card can open the live viewer. */
export const RunInfo = obj({
	runId: str(),
	script: str(),
	folder: str(),
	url: str(),
	jsonlPath: str(),
	source: FlowSource,
});
export type RunInfo = Static<typeof RunInfo>;
