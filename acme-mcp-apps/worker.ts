// Worker facet for `acme.mcp-apps`:
// Registers `switchedTools` & `switchesTools` for `McpAppToolsKind` (`config`, `configure`, `list_tools`, `call_tool`,
// `make`), exposing model-visible MCP App tools and returning bounded run + `ui://` resource context for inline
// transcript rendering in `web.tsx`'s `toolCard`.

import {
	agentTool,
	arr,
	bool,
	type Ctx,
	defineFacet,
	forbidden,
	type JsonObject,
	type JsonValue,
	map,
	type NativeWatchable,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	type Static,
	str,
	union,
	unknown,
	until,
	Workspace,
	WorkspaceId,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { chord, type ToolOutcome } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	MAKER_NOTE,
	makeAsAgents,
	switchedTools,
	switchesTools,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	MCP_APP_SERVER_NAMESPACE,
	MCP_APP_TOOL_NAMES,
	MCP_APP_TOOL_SWITCHES,
	McpAppCsp,
	McpAppListToolsResult,
	McpAppPermissions,
	McpAppRun,
	McpAppRunId,
	McpAppServerId,
	McpAppServerKind,
	McpAppStatus,
	McpAppToolsKind,
	McpAppTraceEvent,
	McpAppTraceId,
	McpAppUiResource,
	McpAppUrl,
} from "./contract.ts";

const SERVER_FROM = `\`server\` from ${agentTool(Workspace.name, "things")} or a make's answer`;
const FIRST_CONNECT_MS = 5_000;

const MCP_APPS_NAMESPACE = {
	name: MCP_APP_SERVER_NAMESPACE,
	description:
		"MCP Apps servers: configure Streamable HTTP MCP Apps servers (`io.modelcontextprotocol/ui`), list tools, and run UI-enabled tools.",
	instructions:
		"Use `config` to inspect server status (and diagnostic traces when Admin), `list_tools` to discover model-visible tools and `ui://` metadata, and `call_tool` to execute a tool.",
};

const ConfigOutput = obj({
	name: str(),
	url: union([McpAppUrl, nul()]),
	status: McpAppStatus,
	lastRun: union([McpAppRun, nul()]),
	traces: union([arr(McpAppTraceEvent), nul()]),
});

const CallToolOutput = obj({
	server: McpAppServerId,
	runId: McpAppRunId,
	traceId: McpAppTraceId,
	tool: str(),
	summary: str(),
	isError: bool(),
	hasUi: bool(),
	resourceUri: union([str(), nul()]),
	framePath: opt(str()),
	html: opt(str()),
	mimeType: opt(str()),
	prefersBorder: opt(bool()),
	csp: opt(McpAppCsp),
	permissions: opt(McpAppPermissions),
	structuredContent: opt(unknown()),
	arguments: opt(map(unknown())),
	uiResource: opt(McpAppUiResource),
	lastRun: opt(McpAppRun),
});

export default defineFacet((_host, self) => {
	switchedTools(self, McpAppToolsKind, [config(), configure(), listTools(), callTool(), make()], MCP_APPS_NAMESPACE);
	switchesTools(self, McpAppToolsKind, {
		description: "MCP App tools settings: enable or disable agent tools for MCP App servers.",
		names: MCP_APP_TOOL_SWITCHES,
		seed: "MCP App tools",
	});
});

function make() {
	return defineTool({
		name: MCP_APP_TOOL_NAMES.make,
		description: `Makes an MCP App server in your session, or in a place (${WORKSPACE_FROM}; needs Admin there), optionally with an initial Streamable HTTP \`url\`. Answers \`{ server }\`. ${MAKER_NOTE}`,
		parameters: obj({ workspace: opt(WorkspaceId), name: str({ min: 1, max: 200 }), url: opt(McpAppUrl) }),
		structuredOutputSchema: obj({ server: McpAppServerId }),
		execute: async ({ workspace, name, url }, _api, context) =>
			answered({
				server: await chord(async (ctx) => {
					const principal = ctx.principal;
					if (principal?.kind !== "worker") {
						throw forbidden("acme.mcp-apps: only a session worker can make an MCP App server");
					}
					const here = await ctx.get(Workspace, { workspace: principal.session });
					return makeAsAgents(
						here,
						workspace,
						McpAppServerKind,
						{ name, input: url === undefined ? {} : { url } },
						ctx,
					);
				}, context),
			}),
	});
}

function config() {
	return defineTool({
		name: MCP_APP_TOOL_NAMES.config,
		description: `Reads an MCP App server (${SERVER_FROM}): its URL, connection status, last run summary, and (when Admin) latest diagnostic traces.`,
		parameters: obj({ server: McpAppServerId, includeTraces: opt(bool()) }),
		structuredOutputSchema: ConfigOutput,
		replay: "safe",
		execute: async ({ server, includeTraces }, _api, context) => {
			const info = await chord(async (ctx) => {
				const ref = await getThingWith(McpAppServerKind, server, "read", ctx);
				const status = await settledStatus(ref.status, ctx);
				const use = withTicks(ref, "use");
				const diag = withTicks(ref, "diagnostics");
				const traces =
					diag === undefined ? null : includeTraces ? [...diag.traces.value] : diag.traces.value.slice(-20);
				return {
					name: ref.name.value,
					url: ref.url.value,
					status,
					lastRun: use?.lastRun.value ?? null,
					traces,
				};
			}, context);
			return answered(info as Static<typeof ConfigOutput> & JsonObject);
		},
	});
}

function configure() {
	return defineTool({
		name: MCP_APP_TOOL_NAMES.configure,
		description: `Configures the Streamable HTTP URL of an MCP App server (${SERVER_FROM}; needs Admin).`,
		parameters: obj({ server: McpAppServerId, url: union([McpAppUrl, nul()]) }),
		structuredOutputSchema: obj({ url: union([McpAppUrl, nul()]), status: McpAppStatus }),
		execute: async ({ server, url }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const ref = await getThingWith(McpAppServerKind, server, "configure", ctx);
					await ref.configureUrl({ url }, ctx);
					return { url: ref.url.value, status: ref.status.value };
				}, context),
			),
	});
}

function listTools() {
	return defineTool({
		name: MCP_APP_TOOL_NAMES.listTools,
		description: `Lists model-visible tools discovered from an MCP App server (${SERVER_FROM}), preserving \`resourceUri\` and visibility.`,
		parameters: obj({ server: McpAppServerId }),
		structuredOutputSchema: McpAppListToolsResult,
		replay: "safe",
		execute: async ({ server }, _api, context) => {
			const res = await chord(async (ctx) => {
				const ref = await getThingWith(McpAppServerKind, server, "read", ctx);
				const listed = await ref.listTools(ctx);
				return {
					...listed,
					tools: listed.tools.filter((tool) => tool.visibility.includes("model")),
				};
			}, context);
			return answered(res as Static<typeof McpAppListToolsResult> & JsonObject);
		},
	});
}

function callTool() {
	return defineTool({
		name: MCP_APP_TOOL_NAMES.callTool,
		description: `Calls a model-visible tool on an MCP App server (${SERVER_FROM}) with \`arguments\`. When the tool declares a \`ui://\` resource and the server supports \`io.modelcontextprotocol/ui\`, fetches the UI resource so the transcript card can render it inline.`,
		parameters: obj({
			server: McpAppServerId,
			tool: str({ min: 1, max: 1024 }),
			arguments: opt(map(unknown())),
		}),
		structuredOutputSchema: CallToolOutput,
		subject: (
			{ server, tool }: { readonly server: McpAppServerId; readonly tool: string },
			outcome: ToolOutcome | undefined,
		): JsonObject => {
			const out = outcome?.structuredOutput as Record<string, unknown> | undefined;
			return {
				server,
				tool: typeof out?.tool === "string" ? out.tool : tool,
				...(typeof out?.runId === "string" ? { runId: out.runId } : {}),
				...(typeof out?.traceId === "string" ? { traceId: out.traceId } : {}),
				...(typeof out?.resourceUri === "string" ? { resourceUri: out.resourceUri } : {}),
				...(typeof out?.hasUi === "boolean" ? { hasUi: out.hasUi } : {}),
				...(typeof out?.isError === "boolean" ? { isError: out.isError } : {}),
			};
		},
		execute: async ({ server, tool, arguments: toolArgs }, api, context) => {
			const args = toolArgs ?? {};
			const { callResult, uiResource, lastRun } = await chord(async (ctx) => {
				const ref = await getThingWith(McpAppServerKind, server, "use", ctx);
				const callResult = await ref.callTool({ tool, arguments: args, callerOrigin: "model" }, ctx);
				let uiResource: McpAppUiResource | undefined;
				if (callResult.hasUi && callResult.resourceUri !== null) {
					try {
						uiResource = await ref.readUi({ uri: callResult.resourceUri, runId: callResult.runId }, ctx);
					} catch {
						// Leave usable text tool result if UI resource fails validation or retrieval.
					}
				}
				return { callResult, uiResource, lastRun: ref.lastRun.value };
			}, context);

			const hasUi = uiResource !== undefined;
			const framePath = callResult.framePath;
			const persistedUiResource: McpAppUiResource | undefined =
				uiResource === undefined
					? undefined
					: (() => {
							const { framePath: _tokenized, ...rest } = uiResource;
							return framePath !== undefined ? { ...rest, framePath } : rest;
						})();
			const payload = {
				server,
				runId: callResult.runId,
				traceId: callResult.traceId,
				tool: callResult.tool,
				summary: callResult.summary,
				isError: callResult.isError,
				hasUi,
				resourceUri: callResult.resourceUri,
				...(framePath !== undefined ? { framePath } : {}),
				...(uiResource !== undefined ? { html: uiResource.html, mimeType: uiResource.mimeType } : {}),
				...(uiResource?.prefersBorder !== undefined ? { prefersBorder: uiResource.prefersBorder } : {}),
				...(uiResource?.csp !== undefined ? { csp: uiResource.csp } : {}),
				...(uiResource?.permissions !== undefined ? { permissions: uiResource.permissions } : {}),
				...(callResult.structuredContent !== undefined ? { structuredContent: callResult.structuredContent } : {}),
				arguments: args,
				...(persistedUiResource !== undefined ? { uiResource: persistedUiResource } : {}),
				...(lastRun !== null ? { lastRun } : {}),
			};

			const modelSummary = {
				server,
				runId: callResult.runId,
				traceId: callResult.traceId,
				tool: callResult.tool,
				summary: callResult.summary,
				isError: callResult.isError,
				hasUi,
				resourceUri: callResult.resourceUri,
				...(callResult.structuredContent !== undefined ? { structuredContent: callResult.structuredContent } : {}),
			};

			await api.details(payload as JsonValue, context);
			return {
				output: [{ type: "text" as const, text: JSON.stringify(modelSummary) }],
				structuredOutput: payload as Static<typeof CallToolOutput> & JsonObject,
				details: payload as JsonValue,
			};
		},
	});
}

async function settledStatus(status: NativeWatchable<McpAppStatus>, ctx: Ctx<PiRoamPrincipal>): Promise<McpAppStatus> {
	if (!(status.value.kind === "connecting" && status.value.problem === null)) return status.value;
	try {
		return await until(
			status,
			(now) => !(now.kind === "connecting" && now.problem === null),
			withAbortSignal(AbortSignal.timeout(FIRST_CONNECT_MS), ctx),
		);
	} catch {
		ctx.abortSignal?.throwIfAborted();
		return status.value;
	}
}
