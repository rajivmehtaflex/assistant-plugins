// Server and worker tests for `acme.mcp-apps`:
// (a) Connecting via McpClient + StreamableHttpTransport and listing tools with `_meta.ui.resourceUri` & visibility
// (b) Calling `counter_widget`, recording `lastRun`, reading `ui://acme/counter.html`, visibility & validation
// (c) Trace recording, `recordClientTrace` (untrusted, redacted), and `TRACES_MAX` (100) ring-buffer cap
// (d) RBAC ticks (`viewer`, `participant`, `editor`, `admin`)
// (e) Persistence across `kindServer` reload (`url`, `lastRun`, `traces`)
// (f) Worker `switchedTools` (`make`, `config`, `configure`, `list_tools`, `call_tool` structuredOutput/details)

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	collectedByKey,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	memoryLinkPair,
	type NativeWatchable,
	NO_KIND,
	type Party,
	type PiRoamPrincipal,
	plugin,
	Session,
	sessionOf,
	type TableItem,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Http } from "@earendil-works/pi-roam/v1/server";
import { type KindServer, kindServer, refused, within } from "@earendil-works/pi-roam/v1/testing";
import { withChordHost } from "@earendil-works/pi-roam/v1/worker";
import {
	type HarnessPart,
	type HeldThing,
	KindTools,
	type SessionObjects,
	type ThingHarness,
	ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	MCP_APP_MIME_TYPE,
	MCP_APP_TOOL_NAMES,
	MCP_APPS_EXTENSION,
	type McpAppRunId,
	type McpAppServerId,
	McpAppServerKind,
	type McpAppToolsId,
	McpAppToolsKind,
	TRACES_MAX,
	UI_RESOURCE_BYTES_MAX,
} from "../contract.ts";
import { mcpAppsPlugin } from "../plugin.ts";
import mcpAppsServer, { FRAME_CSP, FRAME_PATH, framedPage, frameHeaders, framePathFor } from "../server.ts";
import mcpAppsWorker from "../worker.ts";
import {
	COUNTER_UI_URI,
	COUNTER_WIDGET_HTML,
	type MockMcpAppServer,
	startMockMcpAppServer,
} from "./mock-mcp-app-server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

describe("acme.mcp-apps server", () => {
	let k: KindServer<typeof McpAppServerKind>;
	let mock: MockMcpAppServer;

	beforeEach(async () => {
		mock = await startMockMcpAppServer();
		k = await kindServer({ name: mcpAppsPlugin.name, root: ROOT, server: mcpAppsServer }, McpAppServerKind, context);
	});

	afterEach(async () => {
		try {
			await k.close();
		} finally {
			await mock.close();
		}
	});

	async function makeServer(url?: string): Promise<McpAppServerId> {
		return k.thingIn(k.pi, "MockAppServer", url === undefined ? {} : { url });
	}

	it("(a) connects with io.modelcontextprotocol/ui capability and lists tools with _meta.ui.resourceUri and visibility", async () => {
		const ann = await k.person("Ann");
		const server = await makeServer(mock.url);

		await k.holding(ann, k.pi, server, async (ref, ctx) => {
			const status = await until(ref.status!, (now) => now.kind === "connected", within("connected status", ctx));
			assert.equal(status.kind, "connected");
			assert.equal(status.uiSupported, true);
			assert.equal(status.serverName, "acme-mock-mcp-app");
			assert.equal(ref.url?.value, mock.url);

			// Verify initialize advertised io.modelcontextprotocol/ui with required mimeType
			const caps = mock.initializeCapabilities() as Array<{
				extensions?: Record<string, { mimeTypes?: string[] }>;
			}>;
			assert.ok(caps.length >= 1);
			assert.deepEqual(caps[0]?.extensions?.[MCP_APPS_EXTENSION], {
				mimeTypes: [MCP_APP_MIME_TYPE],
			});

			const listed = await ref.listTools!(ctx);
			assert.equal(listed.uiSupported, true);
			assert.ok(listed.generation >= 1);
			assert.equal(listed.tools.length, 4);

			const counter = listed.tools.find((t) => t.name === "counter_widget");
			assert.ok(counter);
			assert.equal(counter.resourceUri, COUNTER_UI_URI);
			assert.deepEqual(counter.visibility, ["model", "app"]);

			const increment = listed.tools.find((t) => t.name === "increment_counter");
			assert.ok(increment);
			assert.equal(increment.resourceUri, COUNTER_UI_URI);
			assert.deepEqual(increment.visibility, ["app"]);

			const echo = listed.tools.find((t) => t.name === "text_only_echo");
			assert.ok(echo);
			assert.equal(echo.resourceUri, undefined);
			assert.deepEqual(echo.visibility, ["model"]);

			const note = listed.tools.find((t) => t.name === "default_visibility_note");
			assert.ok(note);
			assert.equal(note.resourceUri, COUNTER_UI_URI);
			assert.deepEqual(note.visibility, ["model", "app"]);
		});
	});

	it("(a2) falls back cleanly when server does not advertise io.modelcontextprotocol/ui", async () => {
		mock.setUiSupported(false);
		const ann = await k.person("Ann");
		const server = await makeServer(mock.url);

		await k.holding(ann, k.pi, server, async (ref, ctx) => {
			const status = await until(ref.status!, (now) => now.kind === "connected", within("connected status", ctx));
			assert.equal(status.kind, "connected");
			assert.equal(status.uiSupported, false);

			const res = await ref.callTool!({ tool: "counter_widget", arguments: { initial: 3 } }, ctx);
			assert.equal(res.hasUi, false);
			assert.equal(res.resourceUri, COUNTER_UI_URI);
			assert.match(res.summary, /Counter is 3/);
		});
	});

	it("(b) calls counter_widget, persists lastRun, reads ui://acme/counter.html, and enforces visibility + URI/size checks", async () => {
		const ann = await k.person("Ann");
		const server = await makeServer(mock.url);

		await k.holding(ann, k.pi, server, async (ref, ctx) => {
			await until(ref.status!, (now) => now.kind === "connected", within("connected", ctx));

			const callResult = await ref.callTool!(
				{ tool: "counter_widget", arguments: { initial: 7 }, callerOrigin: "model" },
				ctx,
			);
			assert.equal(callResult.tool, "counter_widget");
			assert.equal(callResult.isError, false);
			assert.equal(callResult.hasUi, true);
			assert.equal(callResult.resourceUri, COUNTER_UI_URI);
			assert.match(callResult.summary, /Counter is 7/);
			assert.deepEqual(callResult.structuredContent, { count: 7 });
			assert.ok(callResult.runId.length > 0);
			assert.ok(callResult.traceId.length > 0);

			// lastRun watchable should match
			const lastRun = await until(ref.lastRun!, (run) => run?.runId === callResult.runId, within("lastRun", ctx));
			assert.ok(lastRun);
			assert.equal(lastRun.tool, "counter_widget");
			assert.equal(lastRun.traceId, callResult.traceId);

			// readUi by runId
			const ui = await ref.readUi!({ runId: callResult.runId }, ctx);
			assert.equal(ui.uri, COUNTER_UI_URI);
			assert.equal(ui.mimeType, MCP_APP_MIME_TYPE);
			assert.equal(ui.html, COUNTER_WIDGET_HTML);
			assert.equal(ui.prefersBorder, true);
			assert.equal(ui.run?.runId, callResult.runId);

			// App-initiated call allowed on increment_counter (visibility: ["app"])
			const appCall = await ref.callTool!(
				{ tool: "increment_counter", arguments: { delta: 5 }, callerOrigin: "app", runId: callResult.runId },
				ctx,
			);
			assert.deepEqual(appCall.structuredContent, { count: 12, delta: 5 });

			// Model-initiated call forbidden on app-only tool
			await refused(
				ref.callTool!({ tool: "increment_counter", arguments: { delta: 1 }, callerOrigin: "model" }, ctx),
				"forbidden",
			);

			// App-initiated call forbidden on model-only tool
			await refused(
				ref.callTool!({ tool: "text_only_echo", arguments: { text: "hi" }, callerOrigin: "app" }, ctx),
				"forbidden",
			);

			// readUi rejects non-ui:// URI
			await refused(ref.readUi!({ uri: "https://example.com/evil.html" }, ctx), "invalid");

			// readUi rejects oversized resource (> UI_RESOURCE_BYTES_MAX)
			mock.setResource(COUNTER_UI_URI, {
				uri: COUNTER_UI_URI,
				mimeType: MCP_APP_MIME_TYPE,
				text: "x".repeat(UI_RESOURCE_BYTES_MAX + 1),
			});
			await refused(ref.readUi!({ uri: COUNTER_UI_URI }, ctx), "invalid");

			// readUi rejects bad MIME type
			mock.setResource(COUNTER_UI_URI, {
				uri: COUNTER_UI_URI,
				mimeType: "text/plain",
				text: "hello",
			});
			await refused(ref.readUi!({ uri: COUNTER_UI_URI }, ctx), "invalid");
		});
	});

	it("(c) records server traces and untrusted sanitized client traces within TRACES_MAX ring buffer", async () => {
		const ann = await k.person("Ann");
		await k.role(k.pi, k.pi, { kind: "person", person: ann.person }, "admin");
		const server = await makeServer(mock.url);

		await k.holding(ann, k.pi, server, async (ref, ctx) => {
			await until(ref.status!, (now) => now.kind === "connected", within("connected", ctx));
			const res = await ref.callTool!({ tool: "counter_widget", arguments: {} }, ctx);
			await ref.readUi!({ runId: res.runId }, ctx);

			await ref.recordClientTrace!(
				{
					kind: "iframe_error",
					level: "error",
					message: "Failed with Bearer secret_abc123 and https://user:pass@example.com/path",
					runId: res.runId,
					traceId: res.traceId,
					tool: "counter_widget",
				},
				ctx,
			);

			const traces = await until(
				ref.traces!,
				(list) => list.some((e) => e.kind === "iframe_error"),
				within("client trace", ctx),
			);
			const serverCallTrace = traces.find((e) => e.kind === "call_tool" && e.runId === res.runId);
			assert.ok(serverCallTrace);
			assert.equal(serverCallTrace.source, "server");
			assert.equal(serverCallTrace.untrusted, false);

			const clientTrace = traces.find((e) => e.kind === "iframe_error");
			assert.ok(clientTrace);
			assert.equal(clientTrace.source, "client");
			assert.equal(clientTrace.untrusted, true);
			assert.equal(clientTrace.level, "error");
			assert.equal(clientTrace.traceId, res.traceId);
			assert.ok(!clientTrace.message.includes("secret_abc123"), "Bearer token must be redacted");
			assert.ok(!clientTrace.message.includes("user:pass"), "URL userinfo must be redacted");

			// Exceed TRACES_MAX and verify ring-buffer bound
			for (let i = 0; i < TRACES_MAX + 15; i += 1) {
				await ref.recordClientTrace!({ kind: "flood", message: `event-${i}` }, ctx);
			}
			const capped = await until(
				ref.traces!,
				(list) => list.some((e) => e.message === `event-${TRACES_MAX + 14}`),
				within("capped traces", ctx),
			);
			assert.equal(capped.length, TRACES_MAX);
			assert.equal(capped.at(-1)?.message, `event-${TRACES_MAX + 14}`);
		});
	});

	it("(d) enforces RBAC ticks for viewer, participant, and admin", async () => {
		const viewUser = await k.person("ViewerUser");
		const partUser = await k.person("ParticipantUser");
		const adminUser = await k.person("AdminUser");
		const server = await makeServer(mock.url);

		await k.role(k.pi, server, { kind: "person", person: viewUser.person }, "viewer");
		await k.role(k.pi, server, { kind: "person", person: partUser.person }, "participant");
		await k.role(k.pi, server, { kind: "person", person: adminUser.person }, "admin");

		// Viewer: read-only (`url`, `status`, `listTools`, `readUi` allowed; `use`, `configure`, `diagnostics` absent)
		await k.holding(viewUser, k.pi, server, async (ref, ctx) => {
			assert.ok(withTicks(ref, "read"));
			assert.equal(withTicks(ref, "use"), undefined);
			assert.equal(withTicks(ref, "configure"), undefined);
			assert.equal(withTicks(ref, "diagnostics"), undefined);
			assert.equal(ref.callTool, undefined);
			assert.ok(ref.readUi, "viewer should be able to call readUi to view rendered UI");
			assert.equal(ref.recordClientTrace, undefined);
			assert.equal(ref.configureUrl, undefined);
			assert.equal(ref.lastRun, undefined);
			assert.equal(ref.traces, undefined);

			await until(ref.status!, (now) => now.kind === "connected", within("connected", ctx));
			const listed = await ref.listTools!(ctx);
			assert.equal(listed.tools.length, 4);
		});

		// Participant: `use` allowed (`callTool`, `readUi`, `recordClientTrace`, `lastRun`), `configureUrl` & `traces` rejected/absent
		let participantRunId: McpAppRunId | undefined;
		await k.holding(partUser, k.pi, server, async (ref, ctx) => {
			assert.ok(withTicks(ref, "use"));
			assert.equal(withTicks(ref, "configure"), undefined);
			assert.equal(withTicks(ref, "diagnostics"), undefined);
			assert.equal(ref.configureUrl, undefined);
			assert.equal(ref.traces, undefined);

			const res = await ref.callTool!({ tool: "counter_widget", arguments: { initial: 4 } }, ctx);
			assert.equal(res.hasUi, true);
			participantRunId = res.runId;
			const ui = await ref.readUi!({ runId: res.runId }, ctx);
			assert.equal(ui.uri, COUNTER_UI_URI);
			await ref.recordClientTrace!({ kind: "ui_ready", message: "ok", runId: res.runId }, ctx);
		});

		// Viewer can readUi for an existing runId with a fresh tokenized framePath
		await k.holding(viewUser, k.pi, server, async (ref, ctx) => {
			const ui = await ref.readUi!({ runId: participantRunId }, ctx);
			assert.equal(ui.uri, COUNTER_UI_URI);
			assert.ok(ui.framePath?.startsWith(`${framePathFor(k.pi, server, participantRunId!)}?t=`));
		});

		// Admin: `configureUrl` and `traces` allowed
		await k.holding(adminUser, k.pi, server, async (ref, ctx) => {
			assert.ok(withTicks(ref, "configure"));
			assert.ok(withTicks(ref, "diagnostics"));
			await ref.configureUrl!({ url: null }, ctx);
			const cleared = await until(ref.status!, (now) => now.kind === "unconfigured", within("unconfigured", ctx));
			assert.equal(cleared.kind, "unconfigured");

			await ref.configureUrl!({ url: mock.url }, ctx);
			const reconnected = await until(ref.status!, (now) => now.kind === "connected", within("reconnected", ctx));
			assert.equal(reconnected.kind, "connected");
			assert.ok((ref.traces?.value.length ?? 0) > 0);
		});
	});

	it("(e) persists url, lastRun, and traces across kindServer reload", async () => {
		const ann = await k.person("Ann");
		await k.role(k.pi, k.pi, { kind: "person", person: ann.person }, "admin");
		const server = await makeServer();
		let expectedRunId = "";

		await k.holding(ann, k.pi, server, async (ref, ctx) => {
			await ref.configureUrl!({ url: mock.url }, ctx);
			await until(ref.status!, (now) => now.kind === "connected", within("connected", ctx));
			const res = await ref.callTool!({ tool: "counter_widget", arguments: { initial: 99 } }, ctx);
			expectedRunId = res.runId;
			await ref.recordClientTrace!({ kind: "before_reload", message: "persisted-check", runId: res.runId }, ctx);
			await until(ref.traces!, (list) => list.some((e) => e.kind === "before_reload"), within("trace written", ctx));
		});

		// Reload the server facet
		await k.reload();

		await k.holding(ann, k.pi, server, async (ref, ctx) => {
			assert.equal(ref.url?.value, mock.url);
			assert.equal(ref.lastRun?.value?.runId, expectedRunId);
			assert.equal(ref.lastRun?.value?.tool, "counter_widget");
			assert.ok(ref.traces?.value.some((e) => e.kind === "before_reload" && e.message === "persisted-check"));

			// And reconnects cleanly after reload
			const status = await until(
				ref.status!,
				(now) => now.kind === "connected",
				within("reconnected after reload", ctx),
			);
			assert.equal(status.kind, "connected");
			const listed = await ref.listTools!(ctx);
			assert.equal(listed.tools.length, 4);
		});
	});
	it("(f) worker switchedTools (make, configure, list_tools, call_tool, config) returns UI + lastRun in structuredOutput and details", async () => {
		// Create a workspace where the worker agents have Admin so `make` and `configure` succeed
		const sessionWs = await k.workspace("worker-session" as ReturnType<typeof sessionOf>);
		const session = sessionOf(sessionWs);
		const agents: Party = { kind: "agent", session };
		await k.role(sessionWs, sessionWs, agents, "admin");

		// Create a McpAppToolsKind thing in this workspace (default: all switches enabled)
		const toolsThing = await k.things.make(
			{
				kind: McpAppToolsKind.name,
				name: "MCP App tools",
				workspace: sessionWs,
				input: { disabled: [] },
				by: { kind: "plugin", plugin: mcpAppsPlugin.name },
			},
			context,
		);

		const [up, down] = memoryLinkPair();
		const principal: PiRoamPrincipal = { kind: "worker", session };
		const workerHost = createHost<PiRoamPrincipal>({
			address: Session({ session }),
			principal,
			onError: (error) => console.error("workerHost error:", error),
		});
		workerHost.connect(up, { principal: { kind: "server" }, trusted: true }, context);
		k.host.connect(down, { principal, trusted: true }, context);

		let partsWatch: NativeWatchable<ReadonlyMap<string, TableItem<ThingHarness>>> | undefined;
		const probePlugin = plugin("test.probe");
		const ProbeLocal = probePlugin.local("reader", { version: 1, params: {}, members: {} });
		const probeFacet = {
			name: probePlugin.name,
			facet: defineFacet((host) => {
				host.serve(ThingHarnessParts, {
					compose: (table, { report }) => collectedByKey(table, (entry) => entry.kind, report),
				});
				host.serve(KindTools, {
					compose: (table, { report }) => collectedByKey(table, (entry) => entry.kind, report),
				});
				host.serve(ProbeLocal, (_p, self) => {
					partsWatch = self.registry(ThingHarnessParts);
					return {};
				});
			}),
		};

		try {
			await workerHost.load([{ name: mcpAppsPlugin.name, facet: mcpAppsWorker }, probeFacet], context);
			await workerHost.root(async (ctx) => {
				const callCtx = withChordHost(workerHost, ctx);
				// Activate probe local object to read ThingHarnessParts registry
				const probeHandle = await workerHost.get(ProbeLocal, {}, ctx);
				try {
					const entry = partsWatch?.value.get(McpAppToolsKind.name)?.value;
					assert.ok(entry?.part, "worker must register switchedTools part for McpAppToolsKind");

					const toolsRef = await ctx.get(McpAppToolsKind.contract, { workspace: sessionWs, thing: toolsThing });
					const hereRef = await ctx.get(Workspace, { workspace: sessionWs });
					const held: HeldThing<typeof McpAppToolsKind>[] = [
						{
							thing: toolsThing as McpAppToolsId,
							workspace: sessionWs,
							depth: 0,
							kind: McpAppToolsKind.name,
							implements: McpAppToolsKind.info.interface?.name ?? NO_KIND,
							ref: toolsRef,
							granted: (toolsRef as unknown as { readonly granted: ReadonlySet<string> }).granted,
						},
					];
					const objects: SessionObjects = {
						here: hereRef,
						get agent(): never {
							throw new Error("unused");
						},
						given: async () => "last",
					};
					const part = entry.part(held as unknown as readonly HeldThing[], objects);

					const findTool = (name: string) => {
						const tool = (part as HarnessPart).tools?.find((t) => t.name === name);
						assert.ok(tool, `expected tool ${name} to be registered`);
						return tool;
					};

					const recordedDetails: unknown[] = [];
					const fakeApi = {
						details: async (val: unknown) => {
							recordedDetails.push(val);
						},
					} as never;

					// 1. make
					const makeRes = await findTool(MCP_APP_TOOL_NAMES.make).execute(
						{ name: "WorkerCounter" } as never,
						fakeApi,
						callCtx,
					);
					assert.ok(!("kind" in makeRes));
					const serverId = (makeRes.structuredOutput as { server: McpAppServerId }).server;
					assert.equal(typeof serverId, "string");

					// 2. configure
					const cfgRes = await findTool(MCP_APP_TOOL_NAMES.configure).execute(
						{ server: serverId, url: mock.url } as never,
						fakeApi,
						callCtx,
					);
					assert.ok(!("kind" in cfgRes));
					assert.equal((cfgRes.structuredOutput as { url: string }).url, mock.url);
					assert.equal((cfgRes.structuredOutput as { status: { kind: string } }).status.kind, "connected");

					// 3. list_tools (excludes app-only `increment_counter`)
					const listRes = await findTool(MCP_APP_TOOL_NAMES.listTools).execute(
						{ server: serverId } as never,
						fakeApi,
						callCtx,
					);
					assert.ok(!("kind" in listRes));
					const listedTools = (
						listRes.structuredOutput as { tools: Array<{ name: string; resourceUri?: string }> }
					).tools;
					assert.ok(listedTools.some((t) => t.name === "counter_widget" && t.resourceUri === COUNTER_UI_URI));
					assert.ok(!listedTools.some((t) => t.name === "increment_counter"));

					// 4. call_tool (fetches ui:// HTML, populates structuredOutput + details + lastRun)
					const callRes = await findTool(MCP_APP_TOOL_NAMES.callTool).execute(
						{ server: serverId, tool: "counter_widget", arguments: { initial: 42 } } as never,
						fakeApi,
						callCtx,
					);
					assert.ok(!("kind" in callRes));
					const out = callRes.structuredOutput as Record<string, unknown>;
					assert.equal(out.server, serverId);
					assert.equal(out.tool, "counter_widget");
					assert.equal(out.hasUi, true);
					assert.equal(out.resourceUri, COUNTER_UI_URI);
					assert.equal(out.framePath, framePathFor(sessionWs, serverId, out.runId as McpAppRunId));
					assert.equal(out.html, COUNTER_WIDGET_HTML);
					assert.equal(out.prefersBorder, true);
					assert.deepEqual(out.structuredContent, { count: 42 });
					assert.equal((out.lastRun as { tool: string }).tool, "counter_widget");
					assert.equal((out.uiResource as { uri: string }).uri, COUNTER_UI_URI);
					assert.ok(typeof out.traceId === "string" && out.traceId.length > 0);
					assert.equal(recordedDetails.length, 1);
					assert.deepEqual(recordedDetails[0], out);
					assert.deepEqual(callRes.details, out);

					// 5. config (includes traces when Admin)
					const readRes = await findTool(MCP_APP_TOOL_NAMES.config).execute(
						{ server: serverId, includeTraces: true } as never,
						fakeApi,
						callCtx,
					);
					assert.ok(!("kind" in readRes));
					const cfgOut = readRes.structuredOutput as { name: string; traces: unknown[] | null };
					assert.equal(cfgOut.name, "WorkerCounter");
					assert.ok(Array.isArray(cfgOut.traces) && cfgOut.traces.length > 0);
				} finally {
					probeHandle.release();
				}
			}, context);
		} finally {
			await workerHost.close(context);
		}
	});

	it("(g) registers public: true frame route with capability tokens, FRAME_CSP, and error bridge", async (t) => {
		const ann = await k.person("Ann");
		const server = await makeServer(mock.url);
		const otherServer = await makeServer(mock.url);

		const router = await k.host.registry(Http, context);
		assert.deepEqual(router.value.csp.get("frame-src"), ["'self'"]);
		assert.equal(FRAME_PATH, mcpAppsPlugin.route("frame"));

		let tokenizedFramePath = "";
		let latestTokenizedPath = "";
		let runId!: McpAppRunId;

		await k.holding(ann, k.pi, server, async (ref, ctx) => {
			await until(ref.status!, (now) => now.kind === "connected", within("connected status", ctx));
			const res = await ref.callTool!({ tool: "counter_widget", arguments: { initial: 7 } }, ctx);
			runId = res.runId;
			const baseFramePath = framePathFor(k.pi, server, runId);
			assert.equal(res.framePath, baseFramePath);

			const ui = await ref.readUi!({ uri: COUNTER_UI_URI, runId }, ctx);
			assert.ok(ui.framePath);
			tokenizedFramePath = ui.framePath;
			assert.ok(tokenizedFramePath.startsWith(`${baseFramePath}?t=`));

			const latestUi = await ref.readUi!({ uri: COUNTER_UI_URI, runId: "latest" as McpAppRunId }, ctx);
			assert.ok(latestUi.framePath);
			latestTokenizedPath = latestUi.framePath;
		});

		const parsed = new URL(tokenizedFramePath, "http://127.0.0.1");
		const token = parsed.searchParams.get("t");
		assert.ok(token && token.length >= 32);

		const exactMatch = router.value.route("GET", parsed.pathname);
		assert.ok(exactMatch && exactMatch !== "bad_path", "expected route match for framePath");
		assert.equal(
			exactMatch.public,
			true,
			"frame route must be public: true so iframe GET without cookies reaches handler",
		);

		await k.host.root(async (anonCtx) => {
			// Missing token -> 403 with X-Frame-Options: SAMEORIGIN
			const missingToken = await exactMatch.handler(
				{ params: exactMatch.params, query: new URLSearchParams(), framer: undefined } as never,
				anonCtx,
			);
			assert.deepEqual(missingToken, {
				kind: "error",
				status: 403,
				headers: { "X-Frame-Options": "SAMEORIGIN" },
			});

			// Invalid token -> 403 with X-Frame-Options: SAMEORIGIN
			const invalidToken = await exactMatch.handler(
				{
					params: exactMatch.params,
					query: new URLSearchParams({ t: "bad-token-value" }),
					framer: undefined,
				} as never,
				anonCtx,
			);
			assert.deepEqual(invalidToken, {
				kind: "error",
				status: 403,
				headers: { "X-Frame-Options": "SAMEORIGIN" },
			});

			// Valid token bound to wrong server/runId -> 403
			const wrongServer = await exactMatch.handler(
				{
					params: { workspace: k.pi, server: otherServer, runId },
					query: parsed.searchParams,
					framer: undefined,
				} as never,
				anonCtx,
			);
			assert.deepEqual(wrongServer, {
				kind: "error",
				status: 403,
				headers: { "X-Frame-Options": "SAMEORIGIN" },
			});

			const wrongRun = await exactMatch.handler(
				{
					params: { workspace: k.pi, server, runId: "nonexistent-run" },
					query: parsed.searchParams,
					framer: undefined,
				} as never,
				anonCtx,
			);
			assert.deepEqual(wrongRun, {
				kind: "error",
				status: 403,
				headers: { "X-Frame-Options": "SAMEORIGIN" },
			});

			// Valid token with anonymous context -> 200 HTML + FRAME_CSP + error bridge
			const okExact = await exactMatch.handler(
				{ params: exactMatch.params, query: parsed.searchParams, framer: undefined } as never,
				anonCtx,
			);
			assert.equal(okExact.kind, "html");
			assert.ok(okExact.body.includes("ui/notifications/error"));
			assert.ok(okExact.body.startsWith("<!doctype html><script>"));
			assert.equal(okExact.headers?.["Content-Security-Policy"], `${FRAME_CSP}; frame-ancestors 'self'`);
			assert.equal(okExact.headers?.["X-Frame-Options"], "SAMEORIGIN");

			// "latest" via readUi mints a fresh token and resolves lastRun
			const latestUrl = new URL(latestTokenizedPath, "http://127.0.0.1");
			const latestMatch = router.value.route("GET", latestUrl.pathname);
			assert.ok(latestMatch && latestMatch !== "bad_path");
			const okLatest = await latestMatch.handler(
				{ params: latestMatch.params, query: latestUrl.searchParams, framer: "https://radius.example" } as never,
				anonCtx,
			);
			assert.equal(okLatest.kind, "html");
			assert.equal(
				okLatest.headers?.["Content-Security-Policy"],
				`${FRAME_CSP}; frame-ancestors 'self' https://radius.example`,
			);
			assert.equal(okLatest.headers?.["X-Frame-Options"], undefined);

			// 400 on malformed params
			const badParams = await exactMatch.handler(
				{ params: { workspace: k.pi, server, runId: "" }, query: parsed.searchParams, framer: undefined } as never,
				anonCtx,
			);
			assert.deepEqual(badParams, {
				kind: "error",
				status: 400,
				headers: { "X-Frame-Options": "SAMEORIGIN" },
			});

			// Expired token (> 120s TTL) -> 403
			const realNow = Date.now();
			t.mock.method(Date, "now", () => realNow + 121_000);
			const expired = await exactMatch.handler(
				{ params: exactMatch.params, query: parsed.searchParams, framer: undefined } as never,
				anonCtx,
			);
			assert.deepEqual(expired, {
				kind: "error",
				status: 403,
				headers: { "X-Frame-Options": "SAMEORIGIN" },
			});
		}, context);

		// Verify framedPage & frameHeaders helpers directly
		assert.ok(framedPage("<!DOCTYPE html><html></html>").startsWith("<!DOCTYPE html><script>"));
		assert.equal(frameHeaders(undefined)["X-Frame-Options"], "SAMEORIGIN");
	});

	it("(h) allows origin=app callTool across same-URL reconnects and readUi with uri for evicted runs, but rejects different server URLs", async () => {
		const ann = await k.person("Ann");
		await k.role(k.pi, k.pi, { kind: "person", person: ann.person }, "admin");
		const server = await makeServer(mock.url);
		const mock2 = await startMockMcpAppServer();

		try {
			await k.holding(ann, k.pi, server, async (ref, ctx) => {
				const conn1 = await until(ref.status!, (now) => now.kind === "connected", within("connected 1", ctx));
				assert.equal(conn1.kind, "connected");

				const callResult = await ref.callTool!(
					{ tool: "counter_widget", arguments: { initial: 10 }, callerOrigin: "model" },
					ctx,
				);

				// Reconnect to the same URL (bumps generation)
				await ref.configureUrl!({ url: mock.url }, ctx);
				const conn2 = await until(
					ref.status!,
					(now) => now.kind === "connected" && now.generation > conn1.generation,
					within("reconnected same url", ctx),
				);
				assert.equal(conn2.kind, "connected");

				// origin="app" callTool with earlier runId still succeeds on same URL
				const appCall = await ref.callTool!(
					{ tool: "increment_counter", arguments: { delta: 3 }, callerOrigin: "app", runId: callResult.runId },
					ctx,
				);
				assert.deepEqual(appCall.structuredContent, { count: 13, delta: 3 });

				// readUi with uri + unknown/evicted runId still succeeds and mints framePath
				const ui = await ref.readUi!({ uri: COUNTER_UI_URI, runId: "evicted-older-run-id" as McpAppRunId }, ctx);
				assert.equal(ui.uri, COUNTER_UI_URI);
				assert.equal(ui.html, COUNTER_WIDGET_HTML);
				assert.ok(ui.framePath?.includes("?t="));

				// Changing url via configureUrl to a different server URL rejects the old runId for origin="app"
				await ref.configureUrl!({ url: mock2.url }, ctx);
				const conn3 = await until(
					ref.status!,
					(now) => now.kind === "connected" && now.generation > conn2.generation,
					within("connected mock2", ctx),
				);
				assert.equal(conn3.kind, "connected");

				await refused(
					ref.callTool!(
						{ tool: "increment_counter", arguments: { delta: 1 }, callerOrigin: "app", runId: callResult.runId },
						ctx,
					),
					"invalid",
				);
			});
		} finally {
			await mock2.close();
		}
	});
});
