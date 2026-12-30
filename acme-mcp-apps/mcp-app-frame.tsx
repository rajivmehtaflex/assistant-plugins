// Sandboxed MCP App frame (`<iframe sandbox="allow-scripts" srcDoc={...} />`) and strict postMessage JSON-RPC 2.0
// bridge (`io.modelcontextprotocol/ui`, 2026-01-26): handles `ui/initialize`, `ui/notifications/initialized`,
// `tools/call`, `ui/notifications/size-changed`, pushes `ui/notifications/tool-input` / `ui/notifications/tool-result`,
// proxies tool calls through `held.can.use.callTool`, and forwards iframe errors into `recordClientTrace` + `reportError`.

import { Notice } from "@earendil-works/elanor-react";
import { reportError } from "@earendil-works/pi-roam/v1";
import { type Access, ErrorLine, useAction } from "@earendil-works/pi-roam/v1/web";
import { type MutableRefObject, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	MCP_APPS_PROTOCOL_VERSION,
	type McpAppCallResult,
	type McpAppRunId,
	type McpAppServerKind,
	type McpAppTraceId,
	type McpAppTraceLevel,
	TRACE_MESSAGE_MAX,
} from "./contract.ts";
import styles from "./mcp-app-frame.module.css";

const DEFAULT_FRAME_HEIGHT = 260;
const MIN_FRAME_HEIGHT = 120;
const MAX_FRAME_HEIGHT = 2_000;
const CLIENT_TRACE_DEDUP_LIMIT = 40;

/** Active iframe windows owned by mounted `McpAppFrame` instances, so sibling frames do not flag each other. */
const activeFrameWindows = new Set<MessageEventSource>();

export type McpAppToolInput = {
	readonly arguments: Record<string, unknown>;
};

export type McpAppToolResult = {
	readonly summary: string;
	readonly isError: boolean;
	readonly structuredContent?: unknown;
};

export type McpAppFrameProps = {
	readonly frameUrl?: string;
	readonly html?: string;
	readonly title: string;
	readonly useAccess?: Access<typeof McpAppServerKind.contract, "use">;
	readonly tool?: string;
	readonly runId?: McpAppRunId;
	readonly traceId?: McpAppTraceId;
	readonly toolInput?: McpAppToolInput;
	readonly toolResult?: McpAppToolResult;
	readonly prefersBorder?: boolean;
	readonly onToolResult?: (result: McpAppCallResult) => void;
	readonly className?: string;
};

type JsonRpcId = string | number;

type JsonRpcRequestOrNotification = {
	readonly jsonrpc: "2.0";
	readonly id?: JsonRpcId | null;
	readonly method: string;
	readonly params?: unknown;
};

function currentHostTheme(): "dark" | "light" {
	if (typeof document !== "undefined") {
		const scheme = document.documentElement.dataset.colorScheme;
		if (scheme === "light" || scheme === "dark") return scheme;
	}
	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
	}
	return "dark";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcLike(value: unknown): boolean {
	return isPlainObject(value) && value.jsonrpc === "2.0";
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
	return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function clampHeight(height: number): number {
	return Math.max(MIN_FRAME_HEIGHT, Math.min(MAX_FRAME_HEIGHT, Math.ceil(height)));
}

function boundedText(value: unknown): string {
	const raw =
		typeof value === "string"
			? value
			: value instanceof Error
				? value.stack || value.message
				: (() => {
						try {
							return JSON.stringify(value) ?? String(value);
						} catch {
							return String(value);
						}
					})();
	return raw.slice(0, TRACE_MESSAGE_MAX);
}

/**
 * Prepends an inline error-forwarding listener inside the opaque-origin `srcDoc` so uncaught iframe runtime errors
 * and unhandled promise rejections are forwarded via `window.parent.postMessage` as `ui/notifications/error`.
 */
function withErrorBridge(html: string): string {
	const bridge = `<script>(function(){var p=function(k,m){try{window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/error",params:{kind:k,message:String(m||"Unknown error").slice(0,${TRACE_MESSAGE_MAX})}},"*");}catch{}};window.addEventListener("error",function(e){var loc=e&&e.filename?(" ("+e.filename+":"+e.lineno+":"+e.colno+")"):"";p("error",(e&&e.error&&(e.error.stack||e.error.message))||(e&&e.message)||"Uncaught iframe error"+loc);});window.addEventListener("unhandledrejection",function(e){var r=e&&e.reason;p("unhandledrejection",(r&&(r.stack||r.message))||String(r||"Unhandled rejection"));});window.addEventListener("securitypolicyviolation",function(e){p("csp","Blocked by CSP: "+(e&&e.violatedDirective||"unknown")+" "+(e&&e.blockedURI||""));});})();</script>`;
	const headMatch = /<head\b[^>]*>/i.exec(html);
	if (headMatch) {
		const idx = headMatch.index + headMatch[0].length;
		return `${html.slice(0, idx)}${bridge}${html.slice(idx)}`;
	}
	const doctypeMatch = /<!doctype\b[^>]*>/i.exec(html);
	if (doctypeMatch) {
		const idx = doctypeMatch.index + doctypeMatch[0].length;
		return `${html.slice(0, idx)}${bridge}${html.slice(idx)}`;
	}
	return `${bridge}${html}`;
}

function sendPendingNotifications(
	win: Window,
	toolInput: McpAppToolInput | undefined,
	toolResult: McpAppToolResult | undefined,
	pushedInputRef: MutableRefObject<McpAppToolInput | undefined>,
	pushedResultRef: MutableRefObject<McpAppToolResult | undefined>,
): void {
	if (toolInput !== undefined && pushedInputRef.current !== toolInput) {
		pushedInputRef.current = toolInput;
		win.postMessage(
			{
				jsonrpc: "2.0",
				method: "ui/notifications/tool-input",
				params: { arguments: toolInput.arguments },
			},
			"*",
		);
	}
	if (toolResult !== undefined && pushedResultRef.current !== toolResult) {
		pushedResultRef.current = toolResult;
		win.postMessage(
			{
				jsonrpc: "2.0",
				method: "ui/notifications/tool-result",
				params: {
					content: toolResult.summary ? [{ type: "text", text: toolResult.summary }] : [],
					structuredContent: toolResult.structuredContent,
					isError: toolResult.isError,
				},
			},
			"*",
		);
	}
}

/**
 * Sandboxed MCP App iframe (`sandbox="allow-scripts"`, never `allow-same-origin`) with a strict
 * `event.source === frameRef.current?.contentWindow` postMessage JSON-RPC 2.0 bridge.
 * Prefers `frameUrl` (HTTP route with its own CSP) and falls back to `srcDoc` only when `frameUrl` is absent.
 */
export function McpAppFrame(props: McpAppFrameProps) {
	const srcDoc = useMemo(
		() => (props.frameUrl ? undefined : withErrorBridge(props.html ?? "")),
		[props.frameUrl, props.html],
	);
	const frameKey = props.frameUrl ?? srcDoc ?? "";
	return <McpAppFrameInner {...props} frameUrl={props.frameUrl} key={frameKey} srcDoc={srcDoc} />;
}

function McpAppFrameInner({
	frameUrl,
	srcDoc,
	title,
	useAccess,
	tool,
	runId,
	traceId,
	toolInput,
	toolResult,
	prefersBorder = true,
	onToolResult,
	className,
}: McpAppFrameProps & { readonly srcDoc: string | undefined }) {
	const frameRef = useRef<HTMLIFrameElement>(null);
	const action = useAction(useAccess);
	const runAction = useEffectEvent(action.overlap);
	const [height, setHeight] = useState<number>(DEFAULT_FRAME_HEIGHT);
	const [ready, setReady] = useState(false);

	// Track last pushed input/result per loaded frame so each notification is sent once per change.
	const pushedInputRef = useRef<McpAppToolInput | undefined>(undefined);
	const pushedResultRef = useRef<McpAppToolResult | undefined>(undefined);
	const recordedKeysRef = useRef<Set<string>>(new Set());

	const postToFrame = useEffectEvent((target: MessageEventSource | null | undefined, payload: unknown) => {
		const win = frameRef.current?.contentWindow;
		if (!win || target !== win) return;
		win.postMessage(payload, "*");
	});

	const traceClient = useEffectEvent(
		(kind: string, level: McpAppTraceLevel, rawMessage: unknown, detailTool?: string) => {
			const message = boundedText(rawMessage);
			const dedupKey = `${kind}:${level}:${message}`;
			if (recordedKeysRef.current.size >= CLIENT_TRACE_DEDUP_LIMIT || recordedKeysRef.current.has(dedupKey)) {
				return;
			}
			recordedKeysRef.current.add(dedupKey);
			if (!useAccess) return;
			void runAction((ctx) =>
				useAccess.recordClientTrace(
					{
						kind,
						level,
						message,
						...(runId !== undefined ? { runId } : {}),
						...(traceId !== undefined ? { traceId } : {}),
						...(detailTool !== undefined ? { tool: detailTool } : tool !== undefined ? { tool } : {}),
					},
					ctx,
				),
			);
		},
	);

	// Push updated toolInput / toolResult once initialized.
	useEffect(() => {
		if (!ready) return;
		const win = frameRef.current?.contentWindow;
		if (!win) return;
		sendPendingNotifications(win, toolInput, toolResult, pushedInputRef, pushedResultRef);
	}, [ready, toolInput, toolResult]);

	const handleBridgeMessage = useEffectEvent((event: MessageEvent) => {
		const win = frameRef.current?.contentWindow;
		if (!win) return;

		// Strict opaque-origin source check: only accept messages from our own iframe's contentWindow.
		if (event.source === null || event.source !== win) {
			if (isJsonRpcLike(event.data) && (event.source === null || !activeFrameWindows.has(event.source))) {
				traceClient("bridge.rejected_source", "warn", "Rejected postMessage from non-matching window source");
			}
			return;
		}

		const data = event.data;
		if (!isJsonRpcLike(data)) {
			traceClient("bridge.malformed_message", "warn", `Ignored non-JSON-RPC message: ${boundedText(data)}`);
			return;
		}

		const msg = data as Partial<JsonRpcRequestOrNotification>;
		const hasId = msg.id !== undefined && msg.id !== null;
		if (hasId && !isJsonRpcId(msg.id)) {
			traceClient("bridge.malformed_message", "warn", "Received JSON-RPC message with invalid id");
			return;
		}
		if (typeof msg.method !== "string" || msg.method.trim() === "") {
			traceClient("bridge.malformed_message", "warn", "Received JSON-RPC message missing valid method");
			if (hasId && isJsonRpcId(msg.id)) {
				postToFrame(event.source, {
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32600, message: "Invalid Request" },
				});
			}
			return;
		}

		const method = msg.method;
		const params = msg.params;
		const id = isJsonRpcId(msg.id) ? msg.id : undefined;

		switch (method) {
			case "ui/initialize": {
				if (params !== undefined && !isPlainObject(params)) {
					traceClient("bridge.malformed_message", "warn", "ui/initialize params must be an object");
					if (id !== undefined) {
						postToFrame(event.source, {
							jsonrpc: "2.0",
							id,
							error: { code: -32602, message: "Invalid params" },
						});
					}
					return;
				}
				if (id !== undefined) {
					postToFrame(event.source, {
						jsonrpc: "2.0",
						id,
						result: {
							protocolVersion: MCP_APPS_PROTOCOL_VERSION,
							hostInfo: { name: "pi-roam", version: "1.0.0" },
							hostCapabilities: { serverTools: {} },
							hostContext: { theme: currentHostTheme() },
						},
					});
				}
				return;
			}
			case "ui/notifications/initialized": {
				setReady(true);
				sendPendingNotifications(win, toolInput, toolResult, pushedInputRef, pushedResultRef);
				return;
			}
			case "ui/notifications/size-changed": {
				if (!isPlainObject(params) || typeof params.height !== "number" || !Number.isFinite(params.height)) {
					traceClient("bridge.malformed_message", "warn", "ui/notifications/size-changed missing numeric height");
					return;
				}
				if (params.height > 0) {
					setHeight(clampHeight(params.height));
				}
				return;
			}
			case "tools/call": {
				if (id === undefined) {
					traceClient("bridge.malformed_message", "warn", "tools/call must include a JSON-RPC id");
					return;
				}
				if (!isPlainObject(params) || typeof params.name !== "string" || params.name.trim() === "") {
					traceClient("bridge.malformed_message", "warn", "tools/call params missing tool name");
					postToFrame(event.source, {
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: "Invalid params: tool name is required" },
					});
					return;
				}
				if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
					traceClient("bridge.malformed_message", "warn", "tools/call arguments must be an object", params.name);
					postToFrame(event.source, {
						jsonrpc: "2.0",
						id,
						error: { code: -32602, message: "Invalid params: arguments must be an object" },
					});
					return;
				}
				if (!useAccess) {
					postToFrame(event.source, {
						jsonrpc: "2.0",
						id,
						error: { code: -32001, message: "Read-only view: calling tools requires participant access." },
					});
					return;
				}
				const toolName = params.name.trim();
				const toolArgs = params.arguments ?? {};
				const sourceWindow = event.source;
				void runAction((ctx) =>
					useAccess.callTool(
						{
							tool: toolName,
							arguments: toolArgs,
							callerOrigin: "app",
							...(runId !== undefined ? { runId } : {}),
						},
						ctx,
					),
				).then((res) => {
					if (res.kind === "done") {
						const value = res.value;
						postToFrame(sourceWindow, {
							jsonrpc: "2.0",
							id,
							result: {
								content: value.summary ? [{ type: "text", text: value.summary }] : [],
								structuredContent: value.structuredContent,
								isError: value.isError,
							},
						});
						onToolResult?.(value);
					} else if (res.kind === "failed") {
						traceClient("app.tools_call.failed", "error", res.error, toolName);
						reportError(`acme.mcp-apps: app tools/call (${toolName})`, res.error);
						postToFrame(sourceWindow, {
							jsonrpc: "2.0",
							id,
							error: { code: -32000, message: res.error },
						});
					}
				});
				return;
			}
			case "ui/notifications/error": {
				const errKind = isPlainObject(params) && typeof params.kind === "string" ? params.kind : "error";
				const errMsg =
					isPlainObject(params) && typeof params.message === "string"
						? params.message
						: "Uncaught MCP App iframe error";
				const traceKind =
					errKind === "unhandledrejection"
						? "iframe.unhandledrejection"
						: errKind === "csp"
							? "iframe.csp"
							: "iframe.error";
				traceClient(traceKind, "error", errMsg);
				reportError(`acme.mcp-apps: ${traceKind}`, errMsg);
				return;
			}
			default: {
				traceClient("bridge.unknown_method", "warn", `Unsupported JSON-RPC method: ${method}`);
				if (id !== undefined) {
					postToFrame(event.source, {
						jsonrpc: "2.0",
						id,
						error: { code: -32601, message: `Method not found: ${method}` },
					});
				}
			}
		}
	});

	useLayoutEffect(() => {
		const heard = (event: MessageEvent) => handleBridgeMessage(event);
		window.addEventListener("message", heard);
		return () => {
			window.removeEventListener("message", heard);
		};
	}, []);

	useEffect(() => {
		const win = frameRef.current?.contentWindow;
		if (!win) return;
		activeFrameWindows.add(win);
		return () => {
			activeFrameWindows.delete(win);
		};
	}, []);

	const handleFrameLoad = () => {
		const win = frameRef.current?.contentWindow;
		if (win) activeFrameWindows.add(win);
	};

	const handleFrameError = () => {
		const msg = "Failed to load MCP App iframe";
		traceClient("iframe.load_error", "error", msg);
		reportError("acme.mcp-apps: iframe load", msg);
	};

	return (
		<div className={`${styles.container} ${className ?? ""}`} data-mcp-app-frame="">
			{useAccess === undefined ? (
				<Notice.Root data-mcp-app-readonly="" live={false} semantic="information">
					<Notice.Icon />
					<Notice.Title>Read-only preview: tool calls from this app require participant access.</Notice.Title>
				</Notice.Root>
			) : null}
			<iframe
				className={`${styles.frame} ${prefersBorder ? styles.bordered : ""}`}
				data-mcp-app-iframe=""
				onError={handleFrameError}
				onLoad={handleFrameLoad}
				ref={frameRef}
				referrerPolicy="no-referrer"
				sandbox="allow-scripts"
				{...(frameUrl !== undefined ? { src: frameUrl } : { srcDoc })}
				style={{ blockSize: `${height}px` }}
				title={title}
			/>
			<ErrorLine text={action.error} />
		</div>
	);
}
