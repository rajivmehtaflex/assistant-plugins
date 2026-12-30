// Deterministic local HTTP Streamable MCP Apps server fixture for tests (`io.modelcontextprotocol/ui`).
// Implements `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`, and `resources/read`,
// serving a self-contained HTML+JS widget that communicates with its host via `window.parent.postMessage`.

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MCP_APP_MIME_TYPE, MCP_APPS_EXTENSION } from "../contract.ts";

export const COUNTER_UI_URI = "ui://acme/counter.html";

/** Self-contained MCP Apps counter widget HTML+JS using `window.parent.postMessage`. */
export const COUNTER_WIDGET_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Acme Counter Widget</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 12px; color: #111827; background: #ffffff; }
  .card { border: 1px solid #d1d5db; border-radius: 8px; padding: 12px; display: inline-flex; gap: 12px; align-items: center; }
  button { padding: 6px 12px; border-radius: 6px; border: 1px solid #2563eb; background: #2563eb; color: #ffffff; cursor: pointer; }
  #count { font-weight: 700; font-size: 1.25rem; min-width: 2ch; text-align: center; }
  #status { font-size: 0.85rem; color: #4b5563; margin-top: 8px; }
</style>
</head>
<body>
  <div class="card">
    <span>Counter:</span>
    <span id="count">0</span>
    <button id="increment" type="button">+1</button>
  </div>
  <div id="status">initializing</div>
  <script>
    (() => {
      let nextId = 1;
      const pending = new Map();
      const countEl = document.getElementById("count");
      const statusEl = document.getElementById("status");
      const incBtn = document.getElementById("increment");

      function sendRequest(method, params) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
        });
      }

      function sendNotification(method, params) {
        window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
      }

      function applyCount(value) {
        if (typeof value === "number" && Number.isFinite(value)) {
          countEl.textContent = String(value);
        }
      }

      function reportSize() {
        const rect = document.documentElement.getBoundingClientRect();
        sendNotification("ui/notifications/size-changed", {
          width: Math.ceil(rect.width),
          height: Math.ceil(rect.height),
        });
      }

      window.addEventListener("message", (event) => {
        if (event.source !== window.parent) return;
        const msg = event.data;
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

        if ("id" in msg && msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry.reject(msg.error);
          else entry.resolve(msg.result);
          return;
        }

        if (msg.method === "ui/notifications/tool-input") {
          const args = msg.params && msg.params.arguments;
          if (args && typeof args.initial === "number") applyCount(args.initial);
          statusEl.textContent = "input-received";
          reportSize();
        } else if (msg.method === "ui/notifications/tool-result") {
          const structured = msg.params && msg.params.structuredContent;
          if (structured && typeof structured.count === "number") applyCount(structured.count);
          statusEl.textContent = msg.params && msg.params.isError ? "error" : "ready";
          reportSize();
        }
      });

      incBtn.addEventListener("click", async () => {
        statusEl.textContent = "calling";
        try {
          const res = await sendRequest("tools/call", { name: "increment_counter", arguments: { delta: 1 } });
          if (res && res.structuredContent && typeof res.structuredContent.count === "number") {
            applyCount(res.structuredContent.count);
          }
          statusEl.textContent = "ready";
        } catch (err) {
          statusEl.textContent = "call-failed";
        }
      });

      sendRequest("ui/initialize", {
        appInfo: { name: "acme-counter-widget", version: "1.0.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      })
        .then(() => {
          sendNotification("ui/notifications/initialized", {});
          statusEl.textContent = "ready";
          reportSize();
        })
        .catch(() => {
          statusEl.textContent = "init-failed";
        });
    })();
  </script>
</body>
</html>`;

export interface MockToolDefinition {
	readonly name: string;
	readonly title?: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
	readonly annotations?: Record<string, unknown>;
	readonly _meta?: Record<string, unknown>;
}

export interface MockResourceEntry {
	readonly uri: string;
	readonly mimeType?: string;
	readonly text?: string;
	readonly blob?: string;
	readonly _meta?: Record<string, unknown>;
}

export interface RecordedRequest {
	readonly method: string;
	readonly params?: unknown;
	readonly sessionId?: string;
}

export interface MockMcpAppServerOptions {
	readonly initialCount?: number;
	readonly protocolVersion?: string;
	readonly uiSupported?: boolean;
	readonly requireSession?: boolean;
	readonly tools?: readonly MockToolDefinition[];
}

export interface MockMcpAppServer {
	readonly url: string;
	readonly port: number;
	readonly sessionId: () => string;
	readonly count: () => number;
	readonly requests: () => readonly RecordedRequest[];
	readonly initializeCapabilities: () => readonly unknown[];
	expireSession: () => void;
	setHttpStatus: (status: number) => void;
	setUiSupported: (supported: boolean) => void;
	setTools: (tools: readonly MockToolDefinition[]) => void;
	setResource: (uri: string, content: MockResourceEntry | null) => void;
	reset: () => void;
	close: () => Promise<void>;
}

const DEFAULT_TOOLS: readonly MockToolDefinition[] = [
	{
		name: "counter_widget",
		title: "Counter Widget",
		description: "Displays an interactive counter widget.",
		inputSchema: {
			type: "object",
			properties: {
				initial: { type: "number", description: "Optional initial counter value." },
			},
		},
		_meta: {
			ui: {
				resourceUri: COUNTER_UI_URI,
				visibility: ["model", "app"],
			},
		},
	},
	{
		name: "increment_counter",
		title: "Increment Counter",
		description: "Increments the counter value (app-only).",
		inputSchema: {
			type: "object",
			properties: {
				delta: { type: "number", description: "Amount to add (default 1)." },
			},
		},
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
		},
		_meta: {
			ui: {
				resourceUri: COUNTER_UI_URI,
				visibility: ["app"],
			},
		},
	},
	{
		name: "text_only_echo",
		title: "Text Echo",
		description: "Echoes the provided text without UI.",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string", description: "Text to echo." },
			},
			required: ["text"],
		},
		annotations: {
			readOnlyHint: true,
		},
		_meta: {
			ui: {
				visibility: ["model"],
			},
		},
	},
	{
		name: "default_visibility_note",
		title: "Note Widget",
		description: "Renders a note widget using default visibility.",
		inputSchema: {
			type: "object",
			properties: {
				note: { type: "string" },
			},
		},
		_meta: {
			ui: {
				resourceUri: COUNTER_UI_URI,
			},
		},
	},
];

type JsonRpcIncoming = {
	jsonrpc?: unknown;
	id?: unknown;
	method?: unknown;
	params?: Record<string, unknown>;
};

/** Starts a deterministic local HTTP Streamable MCP Apps server on 127.0.0.1 with an ephemeral port. */
export async function startMockMcpAppServer(options: MockMcpAppServerOptions = {}): Promise<MockMcpAppServer> {
	const protocolVersion = options.protocolVersion ?? "2025-11-25";
	const requireSession = options.requireSession ?? true;
	let count = options.initialCount ?? 0;
	let uiSupported = options.uiSupported ?? true;
	let forcedStatus = 0;
	let currentSessionId = randomUUID();
	let tools: readonly MockToolDefinition[] = [...(options.tools ?? DEFAULT_TOOLS)];
	const resources = new Map<string, MockResourceEntry>([
		[
			COUNTER_UI_URI,
			{
				uri: COUNTER_UI_URI,
				mimeType: MCP_APP_MIME_TYPE,
				text: COUNTER_WIDGET_HTML,
				_meta: { ui: { prefersBorder: true } },
			},
		],
	]);
	const recorded: RecordedRequest[] = [];
	const initCaps: unknown[] = [];

	const handleRpc = (message: JsonRpcIncoming): Record<string, unknown> | undefined => {
		const method = typeof message.method === "string" ? message.method : "";
		const params = message.params;
		recorded.push({ method, params, sessionId: currentSessionId });

		if (message.id === undefined) return undefined;
		const ok = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
		const err = (code: number, msg: string) => ({ jsonrpc: "2.0", id: message.id, error: { code, message: msg } });

		switch (method) {
			case "initialize": {
				if (params && typeof params === "object" && "capabilities" in params) {
					initCaps.push(params.capabilities);
				}
				return ok({
					protocolVersion,
					serverInfo: { name: "acme-mock-mcp-app", version: "1.0.0" },
					capabilities: {
						tools: { listChanged: true },
						resources: { listChanged: false },
						...(uiSupported
							? {
									extensions: {
										[MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
									},
								}
							: {}),
					},
				});
			}
			case "ping":
				return ok({});
			case "tools/list":
				return ok({ tools });
			case "tools/call": {
				const name = typeof params?.name === "string" ? params.name : "";
				const args = (params?.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<
					string,
					unknown
				>;
				if (name === "counter_widget") {
					if (typeof args.initial === "number" && Number.isFinite(args.initial)) {
						count = args.initial;
					}
					return ok({
						content: [{ type: "text", text: `Counter is ${count}` }],
						structuredContent: { count },
					});
				}
				if (name === "increment_counter") {
					const delta = typeof args.delta === "number" && Number.isFinite(args.delta) ? args.delta : 1;
					count += delta;
					return ok({
						content: [{ type: "text", text: `Counter incremented to ${count}` }],
						structuredContent: { count, delta },
					});
				}
				if (name === "text_only_echo") {
					const text = typeof args.text === "string" ? args.text : "";
					return ok({
						content: [{ type: "text", text: `Echo: ${text}` }],
						structuredContent: { text },
					});
				}
				if (name === "default_visibility_note") {
					const note = typeof args.note === "string" ? args.note : "";
					return ok({
						content: [{ type: "text", text: `Note: ${note}` }],
						structuredContent: { note },
					});
				}
				return ok({
					content: [{ type: "text", text: `Unknown tool: ${name}` }],
					isError: true,
				});
			}
			case "resources/read": {
				const uri = typeof params?.uri === "string" ? params.uri : "";
				const entry = resources.get(uri);
				if (!entry) return err(-32002, `Resource not found: ${uri}`);
				return ok({ contents: [entry] });
			}
			default:
				return err(-32601, `Method not found: ${method}`);
		}
	};

	const server = createServer((req, res) => {
		if (forcedStatus !== 0) {
			res.writeHead(forcedStatus, { "content-type": "text/plain" }).end(`Forced HTTP ${forcedStatus}`);
			return;
		}
		if (req.url !== "/mcp") {
			res.writeHead(404).end();
			return;
		}
		if (req.method === "DELETE") {
			currentSessionId = randomUUID();
			res.writeHead(204).end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			let parsed: JsonRpcIncoming;
			try {
				parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRpcIncoming;
			} catch {
				res.writeHead(400, { "content-type": "application/json" }).end(
					JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }),
				);
				return;
			}

			const method = typeof parsed.method === "string" ? parsed.method : "";
			if (requireSession && method !== "initialize") {
				const reqSession = req.headers["mcp-session-id"];
				if (reqSession !== currentSessionId) {
					res.writeHead(404, { "content-type": "text/plain" }).end("Session expired");
					return;
				}
			}

			const reply = handleRpc(parsed);
			const headers: Record<string, string> = {};
			if (requireSession && method === "initialize") {
				headers["mcp-session-id"] = currentSessionId;
			}
			if (reply === undefined) {
				res.writeHead(202, headers).end();
			} else {
				res.writeHead(200, { ...headers, "content-type": "application/json" }).end(JSON.stringify(reply));
			}
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${port}/mcp`,
		port,
		sessionId: () => currentSessionId,
		count: () => count,
		requests: () => recorded,
		initializeCapabilities: () => initCaps,
		expireSession: () => {
			currentSessionId = randomUUID();
		},
		setHttpStatus: (status) => {
			forcedStatus = status;
		},
		setUiSupported: (supported) => {
			uiSupported = supported;
		},
		setTools: (next) => {
			tools = [...next];
		},
		setResource: (uri, content) => {
			if (content === null) resources.delete(uri);
			else resources.set(uri, content);
		},
		reset: () => {
			count = options.initialCount ?? 0;
			uiSupported = options.uiSupported ?? true;
			forcedStatus = 0;
			currentSessionId = randomUUID();
			tools = [...(options.tools ?? DEFAULT_TOOLS)];
			resources.clear();
			resources.set(COUNTER_UI_URI, {
				uri: COUNTER_UI_URI,
				mimeType: MCP_APP_MIME_TYPE,
				text: COUNTER_WIDGET_HTML,
				_meta: { ui: { prefersBorder: true } },
			});
			recorded.length = 0;
			initCaps.length = 0;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
