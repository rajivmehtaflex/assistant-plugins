// Pure, unit-testable pi-durable hook adapters: they turn GenerationTask / ToolTask hook calls into
// sanitized `pi-agent` FlowEvents. Observe-only by contract — every handler returns `undefined` and
// every path is try/catch-wrapped, because a throwing `beforeTool` would BLOCK the agent's tool call.
//
// Run model: one flow run per agent turn (user prompt → final answer). `beforeRequest` opens the turn
// (run_start) and emits a span_start (@Pi → Model) per request attempt; `afterResponse` closes that
// request (Model → @Pi, model name, token counts); `beforeTool`/`afterTool` emit call/return/exception
// between @Pi and `Tool:<name>` lanes (nested calls route between tool lanes via `call.parent`);
// `onRunEnd` closes the turn (run_end, @Pi → Composer).

import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/pi-roam/v1";
import {
	GenerationTask,
	type HookApi,
	type HookRegistration,
	hook,
	type RunEnd,
	type RunEndApi,
	type ToolExecutionResult,
	type ToolHookCall,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import type { FlowEvent } from "./contract.ts";

/** How the worker forwards an emitted event (worker.ts batches these over the FlowIngest remote). */
export type EmitFlowEvent = (event: FlowEvent, context: Context) => void;

const SECRET_KEY_RE = /password|passwd|token|api[_-]?key|secret|auth|hash/i;
const MAX_REPR = 100;
const MAX_EVENTS = 20_000;
const MAX_DEPTH = 200;
const MAX_OPEN_TURNS = 32;
const MAX_LANE = 40;

/** One open agent turn: its run id, start time, event budget, and per-tool-call lane registry. */
interface TurnState {
	runId: string;
	startedAt: number;
	eventCount: number;
	toolLanes: Map<HookApi["taskId"], { lane: string; depth: number; startedAt: number }>;
}

/** Truncates to the 100-char repr cap shared with `assets/tracer.py`. */
export function truncateRepr(text: string): string {
	return text.length > MAX_REPR ? text.slice(0, MAX_REPR) : text;
}

/** Safe, bounded repr of any value: strings stay raw, everything else is JSON-stringified. */
export function safeRepr(value: unknown): string {
	try {
		if (typeof value === "string") return truncateRepr(value);
		const json = JSON.stringify(value);
		return json === undefined ? "undefined" : truncateRepr(json);
	} catch {
		return "[unserializable]";
	}
}

/** Values under secret-looking keys collapse to `•••`, matching the Python tracer's masking. */
export function maskValue(key: string, value: unknown): string {
	return SECRET_KEY_RE.test(key) ? "•••" : safeRepr(value);
}

/** Masks and bounds a tool-call arguments object for an `args` chip map. */
export function maskArgs(args: Record<string, unknown> | undefined): Record<string, string> | undefined {
	if (args === undefined || typeof args !== "object") return undefined;
	const masked: Record<string, string> = {};
	for (const [key, value] of Object.entries(args)) {
		masked[key] = maskValue(key, value);
	}
	return Object.keys(masked).length > 0 ? masked : undefined;
}

/** Readable sequence-diagram lane for a tool: `Tool:run_with_flow`, `Tool:read`, … */
export function shortToolLane(toolName: string): string {
	const lane = `Tool:${toolName}`;
	return lane.length > MAX_LANE ? `${lane.slice(0, MAX_LANE - 1)}…` : lane;
}

/** Flattens a tool result's model-facing content into one bounded string (undefined when empty). */
export function extractOutput(output: unknown): string | undefined {
	if (output === undefined || output === null) return undefined;
	if (typeof output === "string") {
		const text = output.trim();
		return text === "" ? undefined : truncateRepr(text);
	}
	if (Array.isArray(output)) {
		const text = output
			.map((part) =>
				typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
					? (part as { text: string }).text
					: "",
			)
			.join("\n")
			.trim();
		return text === "" ? undefined : truncateRepr(text);
	}
	return truncateRepr(String(output));
}

/** Builds a `pi-agent` event with the turn-relative time every event of the turn shares. */
function makeEvent(state: TurnState, now: number, fields: Omit<FlowEvent, "t" | "runId" | "source">): FlowEvent {
	return {
		t: Math.max(0, now - state.startedAt),
		runId: state.runId,
		source: "pi-agent",
		...fields,
	};
}

/** Emits unless the turn exhausted its 20k-event budget; `run_end` always passes. */
function emitWithinBudget(state: TurnState, event: FlowEvent, emit: EmitFlowEvent, context: Context): void {
	if (event.kind !== "run_end") {
		if (state.eventCount >= MAX_EVENTS) return;
		state.eventCount += 1;
	}
	emit(event, context);
}

/** Opens a turn for `api`'s conversation, pruning long-lost turns so the map stays bounded. */
function openTurn(
	api: Pick<HookApi, "conversationId" | "now">,
	turns: Map<HookApi["conversationId"], TurnState>,
): TurnState {
	while (turns.size >= MAX_OPEN_TURNS) {
		const oldest = turns.keys().next().value;
		if (oldest === undefined) break;
		turns.delete(oldest);
	}
	const state: TurnState = {
		runId: `agent-${randomUUID().slice(0, 12)}`,
		startedAt: api.now(),
		eventCount: 0,
		toolLanes: new Map(),
	};
	turns.set(api.conversationId, state);
	return state;
}

/**
 * Builds the pi-durable hook registrations for Pi Roam's internal agent flow. `emit` receives each
 * sanitized event plus the hook's own `Context` (worker.ts forwards it over the FlowIngest remote).
 * All returned handlers are observe-only: they return `undefined` and swallow their own errors.
 */
export function createAgentFlowHooks(emit: EmitFlowEvent): readonly HookRegistration[] {
	const turns = new Map<HookApi["conversationId"], TurnState>();

	return [
		hook(GenerationTask, {
			beforeRequest(request, api, context) {
				try {
					// Continue the open turn (a retry, or the request after a tool round); open a new one otherwise.
					const existing = turns.get(api.conversationId);
					const state = existing ?? openTurn(api, turns);
					if (existing === undefined) {
						emitWithinBudget(
							state,
							makeEvent(state, api.now(), {
								kind: "run_start",
								fromLane: "Composer",
								toLane: "@Pi",
								label: "turn start",
								depth: 0,
								attrs: { messages: request.messages.length },
							}),
							emit,
							context,
						);
					}
					emitWithinBudget(
						state,
						makeEvent(state, api.now(), {
							kind: "span_start",
							fromLane: "@Pi",
							toLane: "Model",
							label: `prompt (${request.messages.length} messages)`,
							depth: 0,
						}),
						emit,
						context,
					);
				} catch {
					// Tracing must never disrupt the real request.
				}
				return undefined;
			},
			afterResponse(message, api, context) {
				try {
					const state = turns.get(api.conversationId);
					if (state !== undefined) {
						emitWithinBudget(
							state,
							makeEvent(state, api.now(), {
								kind: "span_end",
								fromLane: "Model",
								toLane: "@Pi",
								label: message.model,
								depth: 0,
								durationMs: message.durationMs,
								attrs: {
									stopReason: message.stopReason,
									provider: message.provider,
									inputTokens: message.usage.input,
									outputTokens: message.usage.output,
									totalTokens: message.usage.totalTokens,
								},
							}),
							emit,
							context,
						);
					}
				} catch {
					// Observe-only.
				}
				return undefined;
			},
			onRunEnd(end: RunEnd, api: RunEndApi, context) {
				try {
					const state = turns.get(api.conversationId);
					if (state !== undefined) {
						const attrs: Record<string, unknown> = { reason: end.reason };
						if (end.kind === "answered") {
							if (end.cut !== undefined) attrs.cut = end.cut;
						} else if (end.detail !== undefined) {
							attrs.detail = truncateRepr(end.detail);
						}
						turns.delete(api.conversationId);
						emit(
							makeEvent(state, api.now(), {
								kind: "run_end",
								fromLane: "@Pi",
								toLane: "Composer",
								label: end.kind,
								depth: 0,
								attrs,
							}),
							context,
						);
					}
				} catch {
					// Observe-only.
				}
				return undefined;
			},
		}),
		hook(ToolTask, {
			beforeTool(call: ToolHookCall, api: HookApi, context) {
				try {
					let state = turns.get(api.conversationId);
					if (state === undefined) {
						// A tool without a seen request (hooks attached mid-turn): open its turn lazily.
						state = openTurn(api, turns);
					}
					const lane = shortToolLane(call.name);
					const parent = call.parent !== undefined ? state.toolLanes.get(call.parent.taskId) : undefined;
					const depth = parent !== undefined ? Math.min(parent.depth + 1, MAX_DEPTH) : 0;
					state.toolLanes.set(api.taskId, { lane, depth, startedAt: api.now() });
					emitWithinBudget(
						state,
						makeEvent(state, api.now(), {
							kind: "call",
							fromLane: parent?.lane ?? "@Pi",
							toLane: lane,
							label: call.name,
							depth,
							args: maskArgs(call.arguments as Record<string, unknown> | undefined),
						}),
						emit,
						context,
					);
				} catch {
					// Never block: a throwing beforeTool would block the agent's tool call.
				}
				return undefined;
			},
			afterTool(call: ToolHookCall, result: ToolExecutionResult, api: HookApi, context) {
				try {
					const state = turns.get(api.conversationId);
					if (state === undefined) return undefined;
					const entry = state.toolLanes.get(api.taskId);
					const lane = entry?.lane ?? shortToolLane(call.name);
					const depth = entry?.depth ?? 0;
					const parent = call.parent !== undefined ? state.toolLanes.get(call.parent.taskId) : undefined;
					const durationMs = entry !== undefined ? Math.max(0, api.now() - entry.startedAt) : undefined;
					state.toolLanes.delete(api.taskId);

					const errorDiag = result.diagnostics?.find((d) => d.severity === "error");
					if (result.isError === true || errorDiag !== undefined) {
						emitWithinBudget(
							state,
							makeEvent(state, api.now(), {
								kind: "exception",
								fromLane: lane,
								toLane: parent?.lane ?? "@Pi",
								label: call.name,
								depth,
								exc:
									errorDiag !== undefined
										? truncateRepr(`${errorDiag.code ?? "error"}: ${errorDiag.message}`)
										: truncateRepr(extractOutput(result.output) ?? "error"),
								durationMs,
							}),
							emit,
							context,
						);
					} else {
						emitWithinBudget(
							state,
							makeEvent(state, api.now(), {
								kind: "return",
								fromLane: lane,
								toLane: parent?.lane ?? "@Pi",
								label: call.name,
								depth,
								returned: extractOutput(result.output),
								durationMs,
							}),
							emit,
							context,
						);
					}
				} catch {
					// Observe-only: never mutate or replace the tool's result.
				}
				return undefined;
			},
		}),
	];
}
