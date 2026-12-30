// Bounded trace ring-buffer, trace/run ID generators, redaction, structured stderr logging, and `reportError` helper.

import { type Context, type EpochMs, epochNow, reportError, uuidv7 } from "@earendil-works/pi-roam/v1";
import {
	type McpAppRunId,
	type McpAppTraceEvent,
	type McpAppTraceId,
	type McpAppTraceInput,
	type McpAppTraceSource,
	TRACE_MESSAGE_MAX,
	TRACES_MAX,
} from "./contract.ts";

const TRACE_KIND_MAX = 100;
const TRACE_TOOL_MAX = 256;
const LOG_PREFIX = "[acme.mcp-apps]";

/** Mints a unique server-generated trace identifier. */
export function newTraceId(): McpAppTraceId {
	return uuidv7() as McpAppTraceId;
}

/** Mints a unique server-generated run identifier. */
export function newRunId(): McpAppRunId {
	return uuidv7() as McpAppRunId;
}

/** Strips userinfo, query string, and fragment from a URL before placing it into logs or traces. */
export function sanitizeUrlForTrace(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		return `${parsed.origin}${parsed.pathname}`;
	} catch {
		return "<invalid-url>";
	}
}

/** Redacts secret-like tokens, credentials, and URL userinfo/query values and bounds the message length. */
export function redactTraceMessage(message: string): string {
	const cleaned = message
		// Strip embedded URL userinfo (https://user:pass@host -> https://[redacted]@host)
		.replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
		// Redact Bearer / Basic authorization tokens
		.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
		// Redact common key=value or key: value secret patterns
		.replace(/\b(token|api_?key|secret|password|authorization)\s*([=:])\s*([^\s,;]+)/gi, "$1$2[redacted]")
		// Strip control characters except newlines/tabs normalized to spaces
		.replace(/[\p{Cc}\u2028\u2029]/gu, " ")
		.trim();
	return cleaned.length > TRACE_MESSAGE_MAX ? `${cleaned.slice(0, TRACE_MESSAGE_MAX - 1)}…` : cleaned;
}

/** Builds a bounded, sanitized `McpAppTraceEvent` from an input payload. */
export function sanitizeTraceEvent(
	input: McpAppTraceInput,
	options: {
		readonly source: McpAppTraceSource;
		readonly untrusted: boolean;
		readonly id?: McpAppTraceId;
		readonly at?: EpochMs;
	},
): McpAppTraceEvent {
	const kind = input.kind.trim().slice(0, TRACE_KIND_MAX) || "event";
	const tool = input.tool?.trim().slice(0, TRACE_TOOL_MAX);
	return {
		id: options.id ?? newTraceId(),
		at: options.at ?? epochNow(),
		source: options.source,
		untrusted: options.untrusted,
		level: input.level ?? "info",
		kind,
		message: redactTraceMessage(input.message),
		...(input.runId !== undefined ? { runId: input.runId } : {}),
		...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
		...(tool !== undefined && tool.length > 0 ? { tool } : {}),
	};
}

/** Appends `event` to `traces`, retaining at most `max` (default `TRACES_MAX = 100`) newest entries. */
export function appendTrace(
	traces: readonly McpAppTraceEvent[],
	event: McpAppTraceEvent,
	max: number = TRACES_MAX,
): McpAppTraceEvent[] {
	if (max <= 0) return [];
	const next = [...traces, event];
	return next.length > max ? next.slice(next.length - max) : next;
}

/** Writes a structured `[acme.mcp-apps]` JSON diagnostic line to stderr. */
export function logTrace(event: McpAppTraceEvent, extra?: Readonly<Record<string, unknown>>): void {
	const payload = {
		id: event.id,
		at: event.at,
		source: event.source,
		untrusted: event.untrusted,
		level: event.level,
		kind: event.kind,
		message: event.message,
		...(event.runId !== undefined ? { runId: event.runId } : {}),
		...(event.traceId !== undefined ? { traceId: event.traceId } : {}),
		...(event.tool !== undefined ? { tool: event.tool } : {}),
		...(extra ?? {}),
	};
	console.error(`${LOG_PREFIX} ${JSON.stringify(payload)}`);
}

/** Reports an unexpected failure through Pi Roam's `reportError` with the `[acme.mcp-apps]` prefix. */
export function reportAppError(what: string, error: unknown, context?: Context): void {
	reportError(`${LOG_PREFIX} ${what}`, error, context);
}
