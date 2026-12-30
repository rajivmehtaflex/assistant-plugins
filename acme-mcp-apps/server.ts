// Server facet for `acme.mcp-apps`:
// - Persisted `url`, `status`, `lastRun`, and `traces` (`thingValue`) on `McpAppServerKind`
// - Shared `McpClient` + `StreamableHttpTransport` connection lifecycle per server thing
// - Tool discovery (`listTools`) preserving `_meta.ui.resourceUri` and `_meta.ui.visibility`
// - Tool execution (`callTool`) enforcing visibility, recording `lastRun` and traces
// - UI resource reading (`readUi`) validating `ui://`, MIME type, and `UI_RESOURCE_BYTES_MAX`
// - Untrusted client trace recording (`recordClientTrace`)
// - Agent tool switches (`serveToolSwitches` for `McpAppToolsKind`)
// - Optional `acme.mcp-apps.json` declarative config (`defineConfigFile` + `keepThingsFrom`)

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	arr,
	type Ctx,
	checkValue,
	contribute,
	defineFacet,
	epochNow,
	epochPlus,
	type FacetHost,
	forbidden,
	invalid,
	isChordError,
	type JsonObject,
	type JsonValue,
	map,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	type Reference,
	type Schema,
	str,
	union,
	unknown,
	untilAborted,
	type Watchable,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import {
	ConfigFiles,
	defineConfigFile,
	Http,
	type HttpRequest,
	type HttpResponse,
	KeptDeclarations,
	keepThingsFrom,
	keptEntry,
	type LayerEntry,
	McpAuthRequiredError,
	McpClient,
	McpConnectionClosedError,
	McpError,
	McpHttpError,
	McpInitializeRejectedError,
	McpSessionExpiredError,
	McpTimeoutError,
	StreamableHttpTransport,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import {
	DEFAULT_TOOL_VISIBILITY,
	MCP_APP_MIME_TYPE,
	MCP_APP_TOOL_SWITCHES,
	MCP_APPS_EXTENSION,
	McpAppCallResult,
	type McpAppCsp,
	type McpAppFailureCategory,
	McpAppListToolsResult,
	type McpAppPermissions,
	McpAppReadUiInput,
	McpAppRun,
	McpAppRunId,
	McpAppServerId,
	McpAppServerKind,
	McpAppStatus,
	type McpAppTool,
	McpAppToolCall,
	McpAppToolsKind,
	McpAppTraceEvent,
	McpAppTraceInput,
	McpAppUiResource,
	McpAppUrl,
	type McpAppVisibility,
	messages,
	SUMMARY_MAX,
	TRACE_MESSAGE_MAX,
	TRACES_MAX,
	UI_RESOURCE_BYTES_MAX,
} from "./contract.ts";
import { mcpAppsPlugin } from "./plugin.ts";
import {
	appendTrace,
	logTrace,
	newRunId,
	newTraceId,
	redactTraceMessage,
	reportAppError,
	sanitizeTraceEvent,
	sanitizeUrlForTrace,
} from "./trace.ts";

const UNCONFIGURED: McpAppStatus = { kind: "unconfigured" };
const RUN_TTL_MS = 60 * 60 * 1000;
const RUN_CACHE_MAX = 50;
const FRAME_TOKEN_TTL_MS = 120_000;
const FRAME_TOKEN_MAX = 1_000;
const FRAME_HTML_CACHE_MAX = 200;
const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
export const FRAME_PATH = mcpAppsPlugin.route("frame");
const FRAME_SOURCES: Readonly<Record<string, readonly string[]>> = { "frame-src": ["'self'"] };

export const FRAME_CSP = [
	"default-src 'none'",
	"script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https:",
	"style-src 'unsafe-inline' https:",
	"img-src data: blob: https:",
	"font-src data: https:",
	"media-src data: blob: https:",
	"connect-src https:",
	"worker-src blob:",
	"frame-src 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
	"sandbox allow-scripts allow-modals",
].join("; ");

const ERROR_BRIDGE_SCRIPT = `(function(){var p=function(k,m){try{window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/error",params:{kind:k,message:String(m||"Unknown error").slice(0,${TRACE_MESSAGE_MAX})}},"*");}catch{}};window.addEventListener("error",function(e){var loc=e&&e.filename?(" ("+e.filename+":"+e.lineno+":"+e.colno+")"):"";p("error",(e&&e.error&&(e.error.stack||e.error.message))||(e&&e.message)||"Uncaught iframe error"+loc);});window.addEventListener("unhandledrejection",function(e){var r=e&&e.reason;p("unhandledrejection",(r&&(r.stack||r.message))||String(r||"Unhandled rejection"));});window.addEventListener("securitypolicyviolation",function(e){p("csp","Blocked by CSP: "+(e&&e.violatedDirective||"unknown")+" "+(e&&e.blockedURI||""));});})();`;

export function frameHeaders(framer: string | undefined): Readonly<Record<string, string>> {
	if (framer === undefined) {
		return { "Content-Security-Policy": `${FRAME_CSP}; frame-ancestors 'self'`, "X-Frame-Options": "SAMEORIGIN" };
	}
	return { "Content-Security-Policy": `${FRAME_CSP}; frame-ancestors 'self' ${framer}` };
}

function frameErrorHeaders(framer: string | undefined): Readonly<Record<string, string>> | undefined {
	return framer === undefined ? { "X-Frame-Options": "SAMEORIGIN" } : undefined;
}

export function framedPage(html: string): string {
	const script = `<script>${ERROR_BRIDGE_SCRIPT}</script>`;
	const doctype = /^(?:\s|<!--[\s\S]*?-->)*<!doctype\s+html\b[^>]*>/i.exec(html);
	if (doctype === null) return `${script}${html}`;
	const at = doctype[0].length;
	return `${html.slice(0, at)}${script}${html.slice(at)}`;
}

export function framePathFor(
	workspace: WorkspaceId,
	server: McpAppServerId,
	runId: McpAppRunId,
	token?: string,
): string {
	const base = `${FRAME_PATH}/${encodeURIComponent(workspace)}/${encodeURIComponent(server)}/${encodeURIComponent(runId)}`;
	return token === undefined ? base : `${base}?t=${encodeURIComponent(token)}`;
}

type FrameTokenEntry = {
	readonly tokenBuf: Buffer;
	readonly workspace: WorkspaceId;
	readonly server: McpAppServerId;
	readonly runId: string;
	readonly expiresAt: number;
};

type FrameStore = {
	mint(workspace: WorkspaceId, server: McpAppServerId, runId: string): string;
	verify(token: string | null | undefined, workspace: WorkspaceId, server: McpAppServerId, runId: string): boolean;
	setHtml(server: McpAppServerId, runId: string, html: string): void;
	getHtml(server: McpAppServerId, runId: string): string | undefined;
};

function createFrameStore(): FrameStore {
	const tokens = new Map<string, FrameTokenEntry>();
	const htmlByRun = new Map<string, string>();

	const pruneExpired = (now: number) => {
		for (const [key, entry] of tokens) {
			if (entry.expiresAt <= now) tokens.delete(key);
		}
	};

	const htmlKey = (server: McpAppServerId, runId: string) => `${server}\0${runId}`;

	return {
		mint(workspace, server, runId) {
			const now = Date.now();
			pruneExpired(now);
			while (tokens.size >= FRAME_TOKEN_MAX) {
				const oldest = tokens.keys().next().value;
				if (oldest === undefined) break;
				tokens.delete(oldest);
			}
			const token = randomBytes(32).toString("base64url");
			tokens.set(token, {
				tokenBuf: Buffer.from(token, "utf8"),
				workspace,
				server,
				runId,
				expiresAt: now + FRAME_TOKEN_TTL_MS,
			});
			return token;
		},

		verify(token, workspace, server, runId) {
			if (typeof token !== "string" || token.length === 0) return false;
			const now = Date.now();
			const providedBuf = Buffer.from(token, "utf8");
			let matched: FrameTokenEntry | undefined;
			for (const [key, entry] of tokens) {
				if (entry.expiresAt <= now) {
					tokens.delete(key);
					continue;
				}
				if (entry.tokenBuf.length === providedBuf.length && timingSafeEqual(entry.tokenBuf, providedBuf)) {
					matched = entry;
				}
			}
			return (
				matched !== undefined &&
				matched.workspace === workspace &&
				matched.server === server &&
				matched.runId === runId
			);
		},

		setHtml(server, runId, html) {
			const key = htmlKey(server, runId);
			htmlByRun.delete(key);
			htmlByRun.set(key, html);
			while (htmlByRun.size > FRAME_HTML_CACHE_MAX) {
				const oldest = htmlByRun.keys().next().value;
				if (oldest === undefined) break;
				htmlByRun.delete(oldest);
			}
		},

		getHtml(server, runId) {
			return htmlByRun.get(htmlKey(server, runId));
		},
	};
}

/** Persisted per-thing values for `McpAppServerKind`. */
const ServerUrl = mcpAppsPlugin.thingValue(McpAppServerKind, "url", {
	version: 1,
	schema: union([McpAppUrl, nul()]),
	empty: null,
});

const ServerStatus = mcpAppsPlugin.thingValue(McpAppServerKind, "status", {
	version: 1,
	schema: McpAppStatus,
	empty: UNCONFIGURED,
});

type StoredRun = (McpAppRun & JsonObject) | null;

const ServerLastRun = mcpAppsPlugin.thingValue(McpAppServerKind, "last-run", {
	version: 1,
	schema: union([McpAppRun, nul()]) as unknown as Schema<StoredRun>,
	empty: null,
});

const ServerTraces = mcpAppsPlugin.thingValue(McpAppServerKind, "traces", {
	version: 1,
	schema: arr(McpAppTraceEvent, { max: TRACES_MAX }),
	empty: [],
});

/** Persisted switches for `McpAppToolsKind`. */
const McpAppToolSwitches = mcpAppsPlugin.thingValue(
	McpAppToolsKind,
	"server-tools-switches",
	switchesValue(MCP_APP_TOOL_SWITCHES),
);

/** Optional `acme.mcp-apps.json` schema (`{ servers: { "<key>": { url, enabled? } } }`). */
const McpAppsFileSchema = obj({
	servers: opt(map(unknown())),
});

export const McpAppsConfigFile = defineConfigFile({
	name: "acme.mcp-apps.json",
	format: "json",
	schema: McpAppsFileSchema,
	display: { "/servers/*": "present" },
	reporters: [mcpAppsPlugin.id("keeper")],
});

/** Shared per-server connection object, managing one live `McpClient` across all holders of a server thing. */
const McpAppConnection = mcpAppsPlugin.local("connection", {
	version: 1,
	params: { server: McpAppServerId },
	members: {
		configureUrl: method(obj({ url: union([McpAppUrl, nul()]) }), nul()),
		listTools: method(undefined, McpAppListToolsResult),
		callTool: method(obj({ call: McpAppToolCall, workspace: WorkspaceId, callerKind: str() }), McpAppCallResult),
		readUi: method(obj({ input: McpAppReadUiInput, workspace: WorkspaceId, callerKind: str() }), McpAppUiResource),
		readFrameHtml: method(obj({ runId: str({ min: 1, max: 128 }) }), union([str(), nul()])),
		recordClientTrace: method(McpAppTraceInput, nul()),
	},
});

export default defineFacet((host, self) => {
	const frameStore = createFrameStore();
	serveToolSwitches(host, McpAppToolsKind, MCP_APP_TOOL_SWITCHES, McpAppToolSwitches);
	self.contribute(ConfigFiles, [McpAppsConfigFile]);
	serveConnection(host, frameStore);
	serveKeeper(host);
	serveFrames(host, frameStore);

	thingServer(host, McpAppServerKind, {
		values: [ServerUrl, ServerStatus, ServerLastRun, ServerTraces],
		implement: ({ thing, workspace, caller, self: objSelf }) => {
			const conn = objSelf.get(McpAppConnection, { server: thing });
			const url = ServerUrl.at(objSelf, thing).value;
			const status = ServerStatus.at(objSelf, thing).value;
			const lastRun = ServerLastRun.at(objSelf, thing).value;
			const traces = ServerTraces.at(objSelf, thing).value;
			const things = objSelf.get(Things, {});

			return {
				url: () => url,
				status: () => status,
				lastRun: () => lastRun as unknown as Watchable<McpAppRun | null>,
				traces: () => traces,
				configureUrl: async (args, ctx) => {
					const kept = await things.keptOf({ thing }, ctx);
					if (kept !== null) {
						throw invalid("args", `acme.mcp-apps: ${thing} URL is managed by ${kept.file} (${kept.layer} layer)`);
					}
					return conn.configureUrl(args, ctx);
				},
				listTools: (ctx) => conn.listTools(ctx),
				callTool: (call, ctx) => conn.callTool({ call, workspace, callerKind: caller.kind }, ctx),
				readUi: (input, ctx) => conn.readUi({ input, workspace, callerKind: caller.kind }, ctx),
				recordClientTrace: (event, ctx) => conn.recordClientTrace(event, ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			const url = input.url ?? null;
			if (url !== null) validateServerUrl(url);
			await ServerUrl.start(thing, url, ctx);
			await ServerStatus.start(thing, url === null ? UNCONFIGURED : { kind: "connecting", problem: null }, ctx);
			await ServerLastRun.start(thing, null, ctx);
			await ServerTraces.start(thing, [], ctx);
		},
	});
});

type ConnectedState = {
	readonly client: McpClient;
	readonly url: string;
	readonly uiSupported: boolean;
	readonly serverName: string;
	readonly serverVersion: string;
	readonly protocolVersion: string;
	readonly generation: number;
};

/** Serves the per-thing shared `McpAppConnection` local object. */
function serveConnection(host: FacetHost<PiRoamPrincipal>, frameStore: FrameStore): void {
	host.serve(McpAppConnection, ({ server }, self) => {
		const urlVal = ServerUrl.at(self, server);
		const statusVal = ServerStatus.at(self, server);
		const lastRunVal = ServerLastRun.at(self, server);
		const tracesVal = ServerTraces.at(self, server);

		let live: ConnectedState | undefined;
		let connecting: { readonly url: string; readonly promise: Promise<ConnectedState> } | undefined;
		let generation = 0;
		let catalog: { readonly generation: number; readonly tools: readonly McpAppTool[] } | undefined;
		const runs = new Map<McpAppRunId, McpAppRun>();
		const runUrls = new Map<McpAppRunId, string>();
		const generationUrls = new Map<number, string>();
		const frameHtmlCache = new Map<McpAppRunId, { readonly uri: string; readonly html: string }>();

		const appendServerTrace = async (
			input: Omit<McpAppTraceInput, "level"> & { readonly level?: McpAppTraceInput["level"] },
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			const event = sanitizeTraceEvent(input, { source: "server", untrusted: false });
			logTrace(event);
			await tracesVal.update((current) => appendTrace(current, event, TRACES_MAX), ctx);
			return event;
		};

		const closeClient = async () => {
			const current = live;
			live = undefined;
			catalog = undefined;
			if (current !== undefined) {
				await current.client.close().catch(() => {});
			}
		};

		const connectTo = async (targetUrl: string, ctx: Ctx<PiRoamPrincipal>): Promise<ConnectedState> => {
			if (live !== undefined && live.url === targetUrl && live.client.connectionState === "connected") {
				return live;
			}
			if (connecting !== undefined && connecting.url === targetUrl) {
				return connecting.promise;
			}

			const runConnect = async (): Promise<ConnectedState> => {
				await closeClient();
				await statusVal.update(() => ({ kind: "connecting", problem: null }), ctx);
				const traceId = newTraceId();
				const safeUrl = sanitizeUrlForTrace(targetUrl);

				const client = new McpClient({
					name: "acme-mcp-apps",
					title: "Acme MCP Apps",
					version: "0.1.0",
					capabilities: {
						experimental: {},
						extensions: {
							[MCP_APPS_EXTENSION]: {
								mimeTypes: [MCP_APP_MIME_TYPE],
							},
						},
					},
					connectTimeoutMs: CONNECT_TIMEOUT_MS,
					requestTimeoutMs: REQUEST_TIMEOUT_MS,
				});

				const transport = new StreamableHttpTransport({ url: targetUrl });

				try {
					const init = await client.connect(transport);
					if (urlVal.value.value !== targetUrl) {
						await client.close().catch(() => {});
						throw new McpConnectionClosedError("Server URL changed during connect");
					}

					const uiSupported = hasMcpAppsCapability(init.capabilities);
					generation += 1;
					generationUrls.set(generation, targetUrl);
					const state: ConnectedState = {
						client,
						url: targetUrl,
						uiSupported,
						serverName: init.serverInfo.name,
						serverVersion: init.serverInfo.version,
						protocolVersion: init.protocolVersion,
						generation,
					};
					live = state;
					client.onClose(() => {
						if (live === state) {
							live = undefined;
							catalog = undefined;
						}
					});

					await statusVal.update(
						() => ({
							kind: "connected",
							uiSupported,
							serverName: init.serverInfo.name,
							serverVersion: init.serverInfo.version,
							protocolVersion: init.protocolVersion,
							generation,
						}),
						ctx,
					);

					await appendServerTrace(
						{
							kind: "connect",
							level: "info",
							traceId,
							message: `Connected to ${safeUrl} (${init.serverInfo.name} ${init.serverInfo.version}, uiSupported=${uiSupported})`,
						},
						ctx,
					);
					return state;
				} catch (error) {
					await client.close().catch(() => {});
					const category = classifyFailure(error);
					const details = redactTraceMessage(error instanceof Error ? error.message : String(error));
					await statusVal.update(
						() => ({
							kind: "failed",
							category,
							problem: {
								message: messages.message("failed"),
								details,
							},
						}),
						ctx,
					);
					await appendServerTrace(
						{
							kind: "connect_failed",
							level: "error",
							traceId,
							message: `Connect failed (${category}) for ${safeUrl}: ${details}`,
						},
						ctx,
					);
					reportAppError(`connect failed for ${server} (${safeUrl})`, error, ctx);
					throw error;
				}
			};

			const promise = runConnect().finally(() => {
				if (connecting?.promise === promise) connecting = undefined;
			});
			connecting = { url: targetUrl, promise };
			return promise;
		};

		const ensureConnected = async (ctx: Ctx<PiRoamPrincipal>): Promise<ConnectedState> => {
			const currentUrl = urlVal.value.value;
			if (currentUrl === null) {
				throw invalid("args", `acme.mcp-apps: server ${server} URL is not configured`);
			}
			return connectTo(currentUrl, ctx);
		};

		const listToolsOn = async (ctx: Ctx<PiRoamPrincipal>): Promise<McpAppListToolsResult> => {
			let state = await ensureConnected(ctx);
			let rawTools: Awaited<ReturnType<McpClient["listTools"]>>;
			try {
				rawTools = await state.client.listTools({ signal: ctx.abortSignal });
			} catch (error) {
				if (isSessionOrTransportError(error)) {
					await closeClient();
					state = await ensureConnected(ctx);
					rawTools = await state.client.listTools({ signal: ctx.abortSignal });
				} else {
					throw error;
				}
			}

			const tools = rawTools.map(parseMcpTool);
			catalog = { generation: state.generation, tools };
			await appendServerTrace(
				{
					kind: "list_tools",
					level: "info",
					message: `Listed ${tools.length} tool(s) (uiSupported=${state.uiSupported}, generation=${state.generation})`,
				},
				ctx,
			);
			return {
				tools,
				uiSupported: state.uiSupported,
				generation: state.generation,
			};
		};

		const ensureCatalog = async (
			state: ConnectedState,
			ctx: Ctx<PiRoamPrincipal>,
		): Promise<readonly McpAppTool[]> => {
			if (catalog !== undefined && catalog.generation === state.generation) {
				return catalog.tools;
			}
			const listed = await listToolsOn(ctx);
			return listed.tools;
		};

		const rememberRun = (run: McpAppRun, url: string) => {
			runs.set(run.runId, run);
			runUrls.set(run.runId, url);
			while (runs.size > RUN_CACHE_MAX) {
				const oldest = runs.keys().next().value;
				if (oldest === undefined) break;
				runs.delete(oldest);
				runUrls.delete(oldest);
			}
		};

		const cacheFrameHtml = (runId: McpAppRunId, uri: string, html: string) => {
			frameHtmlCache.set(runId, { uri, html });
			while (frameHtmlCache.size > RUN_CACHE_MAX) {
				const oldest = frameHtmlCache.keys().next().value;
				if (oldest === undefined) break;
				frameHtmlCache.delete(oldest);
			}
		};

		const resolveRun = (runId: McpAppRunId): McpAppRun | undefined => {
			const cached = runs.get(runId);
			if (cached !== undefined) return cached;
			const persisted = lastRunVal.value.value;
			if (persisted !== null && persisted.runId === runId) {
				runs.set(runId, persisted);
				return persisted;
			}
			return undefined;
		};

		// Follow persisted URL changes (e.g. initial URL at creation or keeper updates) while held live.
		self.onLive(async (ctx) => {
			if (statusVal.value.value.kind === "connected") {
				generation = Math.max(generation, statusVal.value.value.generation);
			}
			const initialRun = lastRunVal.value.value;
			if (initialRun !== null) runs.set(initialRun.runId, initialRun);

			const initialUrl = urlVal.value.value;
			if (initialUrl !== null) {
				void connectTo(initialUrl, ctx).catch(() => {});
			}
			try {
				await untilAborted(ctx);
			} finally {
				await closeClient();
			}
		});

		self.on(urlVal.value, async ({ value }, ctx) => {
			if (value === null) {
				await closeClient();
				await statusVal.update(() => UNCONFIGURED, ctx);
				return;
			}
			if (live?.url !== value && connecting?.url !== value) {
				void connectTo(value, ctx).catch(() => {});
			}
		});

		return {
			configureUrl: async ({ url }, ctx) => {
				if (url !== null) validateServerUrl(url);
				await urlVal.update(() => url, ctx);
				await closeClient();
				if (url === null) {
					await statusVal.update(() => UNCONFIGURED, ctx);
					await appendServerTrace(
						{
							kind: "configure_url",
							level: "info",
							message: "Cleared server URL",
						},
						ctx,
					);
					return null;
				}
				await appendServerTrace(
					{
						kind: "configure_url",
						level: "info",
						message: `Configured server URL ${sanitizeUrlForTrace(url)}`,
					},
					ctx,
				);
				// Attempt initial connect; failures are persisted on status rather than rejecting configureUrl.
				await connectTo(url, ctx).catch(() => {});
				return null;
			},

			listTools: (ctx) => listToolsOn(ctx),

			callTool: async ({ call, workspace, callerKind }, ctx) => {
				const state = await ensureConnected(ctx);
				const tools = await ensureCatalog(state, ctx);
				const listed = tools.find((item) => item.name === call.tool);
				if (listed === undefined) {
					throw invalid("args", `acme.mcp-apps: unknown tool "${call.tool}"`);
				}
				const origin: McpAppVisibility = call.callerOrigin ?? "model";
				if (!listed.visibility.includes(origin)) {
					throw forbidden(`acme.mcp-apps: tool "${call.tool}" does not allow "${origin}" visibility`);
				}
				if (origin === "app" && call.runId !== undefined) {
					const parentRun = resolveRun(call.runId);
					const parentUrl =
						runUrls.get(call.runId) ??
						(parentRun !== undefined ? generationUrls.get(parentRun.generation) : undefined);
					if (parentUrl !== undefined && parentUrl !== state.url) {
						throw invalid("args", `acme.mcp-apps: run "${call.runId}" belongs to a different server URL`);
					}
				}

				const runId = newRunId();
				const traceId = newTraceId();
				const startedAt = performance.now();

				await appendServerTrace(
					{
						kind: "call_tool_start",
						level: "info",
						runId,
						traceId,
						tool: call.tool,
						message: `Calling tool "${call.tool}" (origin=${origin})`,
					},
					ctx,
				);

				let rawResult: Awaited<ReturnType<McpClient["callTool"]>>;
				try {
					rawResult = await state.client.callTool(call.tool, call.arguments, { signal: ctx.abortSignal });
				} catch (error) {
					const durationMs = Math.round(performance.now() - startedAt);
					const details = redactTraceMessage(error instanceof Error ? error.message : String(error));
					if (isSessionOrTransportError(error)) {
						await closeClient();
						await statusVal.update(
							() => ({
								kind: "failed",
								category: classifyFailure(error),
								problem: { message: messages.message("failed"), details },
							}),
							ctx,
						);
					}
					await appendServerTrace(
						{
							kind: "call_tool_error",
							level: "error",
							runId,
							traceId,
							tool: call.tool,
							message: `Tool "${call.tool}" failed after ${durationMs}ms: ${details}`,
						},
						ctx,
					);
					reportAppError(`callTool ${call.tool} failed`, error, ctx);
					throw error;
				}

				const durationMs = Math.round(performance.now() - startedAt);
				const isError = rawResult.isError === true;
				const summary = summarizeCallResult(rawResult);
				const resultUiUri = extractUiUri(rawResult._meta);
				const resolvedUri = listed.resourceUri ?? resultUiUri ?? null;
				const hasUi = Boolean(resolvedUri?.startsWith("ui://") && state.uiSupported);
				const framePath = hasUi ? framePathFor(workspace, server, runId) : undefined;
				const createdAt = epochNow();
				const run: McpAppRun = {
					runId,
					tool: call.tool,
					resourceUri: resolvedUri,
					summary,
					isError,
					arguments: call.arguments,
					...(rawResult.structuredContent !== undefined ? { structuredContent: rawResult.structuredContent } : {}),
					generation: state.generation,
					traceId,
					...(callerKind === "agent" ? { session: workspace } : {}),
					createdAt,
					expiresAt: epochPlus(createdAt, RUN_TTL_MS),
				};

				rememberRun(run, state.url);
				await lastRunVal.update(() => run as McpAppRun & JsonObject, ctx);

				await appendServerTrace(
					{
						kind: "call_tool",
						level: isError ? "error" : "info",
						runId,
						traceId,
						tool: call.tool,
						message: `Tool "${call.tool}" ${isError ? "returned error" : "completed"} in ${durationMs}ms${hasUi ? ` (${resolvedUri})` : ""}`,
					},
					ctx,
				);

				return {
					runId,
					traceId,
					tool: call.tool,
					summary,
					isError,
					hasUi,
					resourceUri: resolvedUri,
					...(rawResult.structuredContent !== undefined ? { structuredContent: rawResult.structuredContent } : {}),
					...(framePath !== undefined ? { framePath } : {}),
				};
			},

			readUi: async ({ input, workspace, callerKind }, ctx) => {
				let boundRun: McpAppRun | undefined;
				if (input.runId === "latest") {
					const persisted = lastRunVal.value.value;
					if (persisted !== null) {
						boundRun = persisted;
					} else {
						for (const candidate of runs.values()) boundRun = candidate;
					}
					if (boundRun === undefined) {
						throw invalid("args", 'acme.mcp-apps: unknown or expired run "latest"');
					}
				} else if (input.runId !== undefined) {
					boundRun = resolveRun(input.runId);
					if (boundRun === undefined && input.uri === undefined) {
						throw invalid("args", `acme.mcp-apps: unknown or expired run "${input.runId}"`);
					}
				}
				if (boundRun !== undefined) {
					if (epochNow() > boundRun.expiresAt && input.uri === undefined) {
						throw invalid("args", `acme.mcp-apps: run "${input.runId}" has expired`);
					}
					if (callerKind === "agent" && boundRun.session !== undefined && boundRun.session !== workspace) {
						throw forbidden("acme.mcp-apps: run belongs to a different session");
					}
				}

				const uri = input.uri ?? boundRun?.resourceUri ?? undefined;
				if (uri === undefined) {
					throw invalid("args", "acme.mcp-apps: missing ui:// resource URI");
				}
				if (!uri.startsWith("ui://")) {
					throw invalid("args", `acme.mcp-apps: UI resource URI must start with "ui://" (got "${uri}")`);
				}
				if (
					boundRun !== undefined &&
					boundRun.resourceUri !== null &&
					input.uri !== undefined &&
					input.uri !== boundRun.resourceUri
				) {
					throw invalid(
						"args",
						`acme.mcp-apps: URI "${input.uri}" does not match run resource "${boundRun.resourceUri}"`,
					);
				}

				let state = await ensureConnected(ctx);
				let readResult: Awaited<ReturnType<McpClient["readResource"]>>;
				try {
					readResult = await state.client.readResource(uri, { signal: ctx.abortSignal });
				} catch (error) {
					if (isSessionOrTransportError(error)) {
						await closeClient();
						state = await ensureConnected(ctx);
						readResult = await state.client.readResource(uri, { signal: ctx.abortSignal });
					} else {
						throw error;
					}
				}

				const entry = readResult.contents.find((item) => item.uri === uri) ?? readResult.contents[0];
				if (entry === undefined || entry.uri !== uri || !entry.uri.startsWith("ui://")) {
					throw invalid("args", `acme.mcp-apps: server did not return matching resource for "${uri}"`);
				}

				const mimeType = typeof entry.mimeType === "string" ? entry.mimeType : "";
				if (!isMcpAppMimeType(mimeType)) {
					throw invalid(
						"args",
						`acme.mcp-apps: invalid UI resource MIME type "${mimeType}" (expected ${MCP_APP_MIME_TYPE})`,
					);
				}

				const { html, byteLength } = decodeUiHtml(entry);
				let framePath: string | undefined;
				const resolvedRunId =
					boundRun?.runId ?? (input.runId !== undefined && input.runId !== "latest" ? input.runId : undefined);
				if (resolvedRunId !== undefined) {
					const frameRunId = input.runId === "latest" ? ("latest" as McpAppRunId) : resolvedRunId;
					cacheFrameHtml(resolvedRunId, entry.uri, html);
					frameStore.setHtml(server, resolvedRunId, html);
					if (frameRunId === "latest") {
						frameStore.setHtml(server, "latest", html);
					}
					const token = frameStore.mint(workspace, server, frameRunId);
					framePath = framePathFor(workspace, server, frameRunId, token);
				}
				const uiMeta = isPlainRecord(entry._meta) && isPlainRecord(entry._meta.ui) ? entry._meta.ui : undefined;
				const csp = parseCsp(uiMeta?.csp);
				const permissions = parsePermissions(uiMeta?.permissions);
				const prefersBorder = typeof uiMeta?.prefersBorder === "boolean" ? uiMeta.prefersBorder : undefined;

				await appendServerTrace(
					{
						kind: "read_ui",
						level: "info",
						...(boundRun !== undefined
							? { runId: boundRun.runId, traceId: boundRun.traceId, tool: boundRun.tool }
							: {}),
						message: `Read UI resource ${uri} (${byteLength} bytes)`,
					},
					ctx,
				);

				return {
					uri: entry.uri,
					mimeType,
					html,
					...(csp !== undefined ? { csp } : {}),
					...(permissions !== undefined ? { permissions } : {}),
					...(prefersBorder !== undefined ? { prefersBorder } : {}),
					...(framePath !== undefined ? { framePath } : {}),
					...(boundRun !== undefined ? { run: boundRun } : {}),
				};
			},

			readFrameHtml: async ({ runId }, ctx) => {
				const run = runId === "latest" ? lastRunVal.value.value : resolveRun(runId as McpAppRunId);
				if (run === undefined || run === null) return null;
				if (epochNow() > run.expiresAt) return null;
				if (run.resourceUri === null || !run.resourceUri.startsWith("ui://")) return null;

				const cached = frameHtmlCache.get(run.runId);
				if (cached !== undefined && cached.uri === run.resourceUri) {
					return cached.html;
				}

				let state = await ensureConnected(ctx);
				let readResult: Awaited<ReturnType<McpClient["readResource"]>>;
				try {
					readResult = await state.client.readResource(run.resourceUri, { signal: ctx.abortSignal });
				} catch (error) {
					if (isSessionOrTransportError(error)) {
						await closeClient();
						state = await ensureConnected(ctx);
						readResult = await state.client.readResource(run.resourceUri, { signal: ctx.abortSignal });
					} else {
						throw error;
					}
				}

				const entry = readResult.contents.find((item) => item.uri === run.resourceUri) ?? readResult.contents[0];
				if (entry === undefined || entry.uri !== run.resourceUri || !entry.uri.startsWith("ui://")) {
					return null;
				}
				const mimeType = typeof entry.mimeType === "string" ? entry.mimeType : "";
				if (!isMcpAppMimeType(mimeType)) {
					return null;
				}
				const { html } = decodeUiHtml(entry);
				cacheFrameHtml(run.runId, entry.uri, html);
				return html;
			},

			recordClientTrace: async (input, ctx) => {
				const event = sanitizeTraceEvent(input, { source: "client", untrusted: true });
				logTrace(event);
				await tracesVal.update((current) => appendTrace(current, event, TRACES_MAX), ctx);
				return null;
			},
		};
	});
}

/** Serves the MCP App frame route on `host`, and lets the Pi's page frame it (`frame-src 'self'`). */
function serveFrames(host: FacetHost<PiRoamPrincipal>, frameStore: FrameStore): void {
	contribute(host, mcpAppsPlugin.id("frames"), (self) => {
		self.contribute(Http, {
			csp: FRAME_SOURCES,
			routes: {
				[`GET ${FRAME_PATH}/:workspace/:server/:runId`]: {
					public: true,
					handler: (request, ctx) => framed(request, ctx, frameStore),
				},
			},
		});
	});
}

/**
 * Serves the framed MCP App HTML for a run using a capability token minted by `readUi`: 400 for malformed address,
 * 403 (with `X-Frame-Options: SAMEORIGIN`) when the `?t=<token>` capability is missing, invalid, mismatched, or expired,
 * and 404 when the server or run/resource is missing or expired.
 */
async function framed(request: HttpRequest, ctx: Ctx, frameStore: FrameStore): Promise<HttpResponse> {
	const { workspace: asked, server: named, runId: rawRunId } = request.params;
	const errorHeaders = frameErrorHeaders(request.framer);
	if (
		typeof asked !== "string" ||
		asked.length === 0 ||
		typeof named !== "string" ||
		named.length === 0 ||
		checkValue(WorkspaceId, asked) !== undefined ||
		checkValue(McpAppServerId, named) !== undefined ||
		(rawRunId !== "latest" && checkValue(McpAppRunId, rawRunId) !== undefined)
	) {
		return { kind: "error", status: 400, ...(errorHeaders ? { headers: errorHeaders } : {}) };
	}
	const workspace = asked as WorkspaceId;
	const id = named as McpAppServerId;
	const token = request.query?.get("t") ?? undefined;
	if (!frameStore.verify(token, workspace, id, rawRunId)) {
		return { kind: "error", status: 403, ...(errorHeaders ? { headers: errorHeaders } : {}) };
	}

	const cachedHtml = frameStore.getHtml(id, rawRunId);
	if (cachedHtml !== undefined) {
		return { kind: "html", body: framedPage(cachedHtml), headers: frameHeaders(request.framer) };
	}

	let conn: Reference<typeof McpAppConnection> | undefined;
	try {
		conn = await ctx.get(McpAppConnection, { server: id });
		const html = await conn.readFrameHtml({ runId: rawRunId as string }, ctx);
		if (html === null) {
			return { kind: "error", status: 404, ...(errorHeaders ? { headers: errorHeaders } : {}) };
		}
		frameStore.setHtml(id, rawRunId, html);
		return { kind: "html", body: framedPage(html), headers: frameHeaders(request.framer) };
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") {
			return { kind: "error", status: 403, ...(errorHeaders ? { headers: errorHeaders } : {}) };
		}
		if (isChordError(error) && error.code === "invalid") {
			return { kind: "error", status: 404, ...(errorHeaders ? { headers: errorHeaders } : {}) };
		}
		throw error;
	} finally {
		conn?.release();
	}
}

/** Keeps `acme.mcp-apps.json` declarative server entries in sync as `McpAppServerKind` things in Pi. */
function serveKeeper(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, mcpAppsPlugin.id("keeper"), (self) => {
		let liveCtx: Ctx<PiRoamPrincipal> | undefined;
		self.onLive((ctx) => {
			liveCtx = ctx;
		});

		const kept = keepThingsFrom(self, McpAppsConfigFile, {
			keeper: mcpAppsPlugin.name,
			reporter: mcpAppsPlugin.id("keeper"),
			kinds: [McpAppServerKind.name],
			dependencies: [],
			by: async () => ({ kind: "plugin", plugin: mcpAppsPlugin.name }),
			pointer: (key) => `/servers/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
			rawEntries: ({ value }) => (value.servers ?? {}) as Readonly<Record<string, JsonValue>>,
			entries: async (read) => {
				const entries = new Map<string, LayerEntry>();
				const rawServers = (read.value.servers ?? {}) as Readonly<Record<string, JsonValue>>;
				for (const [key, raw] of Object.entries(rawServers)) {
					if (!isPlainRecord(raw)) {
						entries.set(key, { kind: "refused", reason: "entry must be a JSON object" });
						continue;
					}
					if (raw.enabled === false) {
						entries.set(key, { kind: "disabled" });
						continue;
					}
					if (typeof raw.url !== "string") {
						entries.set(key, { kind: "refused", reason: "entry is missing a string url" });
						continue;
					}
					try {
						validateServerUrl(raw.url);
					} catch {
						entries.set(key, {
							kind: "refused",
							reason: "entry url must be a valid http/https URL without userinfo",
						});
						continue;
					}
					const url = raw.url;
					entries.set(key, {
						kind: "entry",
						entry: keptEntry(McpAppServerKind, {
							key,
							name: key,
							input: { url },
							prepared: { url },
							layer: read.layer,
							update: async (thing) => {
								if (liveCtx === undefined) return;
								await ServerUrl.start(thing, url, liveCtx);
							},
						}),
					});
				}
				return entries;
			},
		});

		self.contribute(KeptDeclarations, kept.declarations);
	});
}

function validateServerUrl(rawUrl: string): void {
	if (rawUrl.length === 0 || rawUrl.length > 2048 || /\s/.test(rawUrl)) {
		throw invalid("args", "acme.mcp-apps: invalid server URL");
	}
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw invalid("args", "acme.mcp-apps: server URL is not a valid URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw invalid("args", "acme.mcp-apps: server URL must use http:// or https://");
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw invalid("args", "acme.mcp-apps: server URL must not contain userinfo credentials");
	}
}

function hasMcpAppsCapability(
	capabilities: { readonly extensions?: Record<string, Record<string, unknown>> } | undefined,
): boolean {
	const ext = capabilities?.extensions?.[MCP_APPS_EXTENSION];
	if (!isPlainRecord(ext)) return false;
	// Servers advertise `"io.modelcontextprotocol/ui": {}` (or optional settings); only validate `mimeTypes` if provided.
	if (ext.mimeTypes === undefined) return true;
	const mimeTypes = ext.mimeTypes;
	return Array.isArray(mimeTypes) && mimeTypes.some((item) => typeof item === "string" && isMcpAppMimeType(item));
}

function isMcpAppMimeType(mimeType: string): boolean {
	const normalized = mimeType.trim().toLowerCase();
	return normalized === MCP_APP_MIME_TYPE || normalized.startsWith(`${MCP_APP_MIME_TYPE};`);
}

function parseMcpTool(raw: {
	readonly name: string;
	readonly title?: string;
	readonly description?: string;
	readonly inputSchema: Record<string, unknown>;
	readonly annotations?: { readonly title?: string };
	readonly _meta?: Record<string, unknown>;
}): McpAppTool {
	const uiMeta = isPlainRecord(raw._meta) && isPlainRecord(raw._meta.ui) ? raw._meta.ui : undefined;
	const resourceUri = extractUiUri(raw._meta);
	const rawVis = uiMeta?.visibility;
	const parsedVis: McpAppVisibility[] = Array.isArray(rawVis)
		? rawVis.filter((v): v is McpAppVisibility => v === "model" || v === "app")
		: [];
	const visibility: McpAppVisibility[] = parsedVis.length > 0 ? [...new Set(parsedVis)] : [...DEFAULT_TOOL_VISIBILITY];

	return {
		name: raw.name,
		title:
			typeof raw.title === "string"
				? raw.title
				: typeof raw.annotations?.title === "string"
					? raw.annotations.title
					: "",
		description: typeof raw.description === "string" ? raw.description : "",
		inputSchema: isPlainRecord(raw.inputSchema) ? raw.inputSchema : { type: "object" },
		...(resourceUri !== undefined ? { resourceUri } : {}),
		visibility,
	};
}

function extractUiUri(meta: Record<string, unknown> | undefined): string | undefined {
	if (!isPlainRecord(meta)) return undefined;
	if (isPlainRecord(meta.ui) && typeof meta.ui.resourceUri === "string" && meta.ui.resourceUri.length > 0) {
		return meta.ui.resourceUri;
	}
	if (typeof meta["ui/resourceUri"] === "string" && meta["ui/resourceUri"].length > 0) {
		return meta["ui/resourceUri"];
	}
	return undefined;
}

function summarizeCallResult(result: {
	readonly content: readonly { readonly type: string; readonly text?: string }[];
	readonly structuredContent?: unknown;
}): string {
	const texts = result.content
		.filter(
			(part): part is { readonly type: "text"; readonly text: string } =>
				part.type === "text" && typeof part.text === "string",
		)
		.map((part) => part.text.trim())
		.filter((text) => text.length > 0);
	const combined =
		texts.length > 0
			? texts.join("\n")
			: result.structuredContent !== undefined
				? JSON.stringify(result.structuredContent)
				: "";
	return combined.length > SUMMARY_MAX ? `${combined.slice(0, SUMMARY_MAX - 1)}…` : combined;
}

function decodeUiHtml(entry: { readonly text?: string; readonly blob?: string }): {
	readonly html: string;
	readonly byteLength: number;
} {
	if (typeof entry.text === "string") {
		const byteLength = Buffer.byteLength(entry.text, "utf8");
		if (byteLength > UI_RESOURCE_BYTES_MAX) {
			throw invalid(
				"args",
				`acme.mcp-apps: UI resource exceeds ${UI_RESOURCE_BYTES_MAX} bytes (${byteLength} bytes)`,
			);
		}
		return { html: entry.text, byteLength };
	}
	if (typeof entry.blob === "string") {
		if (entry.blob.length > UI_RESOURCE_BYTES_MAX * 2) {
			throw invalid("args", `acme.mcp-apps: base64 UI resource exceeds ${UI_RESOURCE_BYTES_MAX} bytes`);
		}
		const decoded = Buffer.from(entry.blob, "base64");
		if (decoded.byteLength > UI_RESOURCE_BYTES_MAX) {
			throw invalid(
				"args",
				`acme.mcp-apps: decoded UI resource exceeds ${UI_RESOURCE_BYTES_MAX} bytes (${decoded.byteLength} bytes)`,
			);
		}
		return { html: decoded.toString("utf8"), byteLength: decoded.byteLength };
	}
	throw invalid("args", "acme.mcp-apps: UI resource has neither text nor blob content");
}

function parseCsp(raw: unknown): McpAppCsp | undefined {
	if (!isPlainRecord(raw)) return undefined;
	const strArray = (value: unknown): string[] | undefined => {
		if (!Array.isArray(value)) return undefined;
		const filtered = value
			.filter((item): item is string => typeof item === "string" && item.length <= 512)
			.slice(0, 64);
		return filtered;
	};
	const connectDomains = strArray(raw.connectDomains);
	const resourceDomains = strArray(raw.resourceDomains);
	const frameDomains = strArray(raw.frameDomains);
	const baseUriDomains = strArray(raw.baseUriDomains);
	if (
		connectDomains === undefined &&
		resourceDomains === undefined &&
		frameDomains === undefined &&
		baseUriDomains === undefined
	) {
		return undefined;
	}
	return {
		...(connectDomains !== undefined ? { connectDomains } : {}),
		...(resourceDomains !== undefined ? { resourceDomains } : {}),
		...(frameDomains !== undefined ? { frameDomains } : {}),
		...(baseUriDomains !== undefined ? { baseUriDomains } : {}),
	};
}

function parsePermissions(raw: unknown): McpAppPermissions | undefined {
	if (!isPlainRecord(raw)) return undefined;
	const objField = (value: unknown): Record<string, unknown> | undefined => (isPlainRecord(value) ? value : undefined);
	const camera = objField(raw.camera);
	const microphone = objField(raw.microphone);
	const geolocation = objField(raw.geolocation);
	const clipboardWrite = objField(raw.clipboardWrite);
	if (camera === undefined && microphone === undefined && geolocation === undefined && clipboardWrite === undefined) {
		return undefined;
	}
	return {
		...(camera !== undefined ? { camera } : {}),
		...(microphone !== undefined ? { microphone } : {}),
		...(geolocation !== undefined ? { geolocation } : {}),
		...(clipboardWrite !== undefined ? { clipboardWrite } : {}),
	};
}

function classifyFailure(error: unknown): McpAppFailureCategory {
	if (error instanceof McpAuthRequiredError) return "authorization";
	if (error instanceof McpHttpError && (error.status === 401 || error.status === 403)) return "authorization";
	if (error instanceof McpInitializeRejectedError || error instanceof McpError) return "protocol";
	if (
		error instanceof McpTimeoutError ||
		error instanceof McpConnectionClosedError ||
		error instanceof McpSessionExpiredError ||
		error instanceof McpHttpError
	) {
		return "transport";
	}
	return "transport";
}

function isSessionOrTransportError(error: unknown): boolean {
	return error instanceof McpSessionExpiredError || error instanceof McpConnectionClosedError;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
