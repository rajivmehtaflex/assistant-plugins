// Unit tests for the pi-durable hook adapters in agent-tracer.ts. These call the hook handlers
// directly with mock `api` objects — no harness, no chord — and assert on the emitted FlowEvents.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentFlowHooks, maskArgs, maskValue, safeRepr, shortToolLane, truncateRepr } from "../agent-tracer.ts";
import type { FlowEvent } from "../contract.ts";

/** Records emitted events; the context is captured but unused (worker.ts forwards over chord). */
function recorder() {
	const events: FlowEvent[] = [];
	const contexts: unknown[] = [];
	const emit = (event: FlowEvent, context: unknown) => {
		events.push(event);
		contexts.push(context);
	};
	return { events, contexts, emit };
}

/** Minimal HookApi stand-in: the tracer only reads conversationId, taskId, and now(). */
function fakeApi(conversationId = "conv-1", taskId = "task-1", startNow = 1_000) {
	let clock = startNow;
	return {
		conversationId,
		taskId,
		now: () => {
			clock += 5;
			return clock;
		},
	};
}

test("beforeRequest → afterResponse → onRunEnd emit balanced spans with source pi-agent", () => {
	const { events, emit } = recorder();
	const hooks = createAgentFlowHooks(emit);
	const generation = hooks[0];
	assert.ok(generation);

	const api = fakeApi();
	const context = { tag: "ctx" };
	// Run the handlers through their `undefined` results and possible promises.
	void (generation.handlers as Record<string, (...args: unknown[]) => unknown>).beforeRequest(
		{ messages: [{ role: "user", content: "hi" }] },
		api,
		context,
	);
	void (generation.handlers as Record<string, (...args: unknown[]) => unknown>).afterResponse(
		{
			role: "assistant",
			model: "anthropic/claude-test",
			provider: "anthropic",
			stopReason: "stop",
			usage: { input: 10, output: 20, totalTokens: 30 },
			durationMs: 123.4,
		},
		api,
		context,
	);
	void (generation.handlers as Record<string, (...args: unknown[]) => unknown>).onRunEnd(
		{ kind: "answered", reason: "answer", taskId: "gen-1", first: "e1", answer: "e2", last: "e2" },
		api,
		context,
	);

	const kinds = events.map((e) => e.kind);
	assert.deepEqual(kinds, ["run_start", "span_start", "span_end", "run_end"]);
	assert.ok(events.every((e) => e.source === "pi-agent"));
	assert.ok(events.every((e) => e.runId === events[0].runId && e.runId.startsWith("agent-")));

	const spanStart = events[1];
	assert.equal(spanStart.fromLane, "@Pi");
	assert.equal(spanStart.toLane, "Model");
	assert.match(spanStart.label, /prompt \(1 messages?\)/);

	const spanEnd = events[2];
	assert.equal(spanEnd.fromLane, "Model");
	assert.equal(spanEnd.toLane, "@Pi");
	assert.equal(spanEnd.label, "anthropic/claude-test");
	assert.equal(spanEnd.durationMs, 123.4);
	assert.equal(spanEnd.attrs?.stopReason, "stop");
	assert.equal(spanEnd.attrs?.totalTokens, 30);

	const runEnd = events[3];
	assert.equal(runEnd.fromLane, "@Pi");
	assert.equal(runEnd.toLane, "Composer");
	assert.equal(runEnd.label, "answered");
	assert.equal(runEnd.attrs?.reason, "answer");
});

test("onRunEnd unanswered carries the failure reason and detail", () => {
	const { events, emit } = recorder();
	const hooks = createAgentFlowHooks(emit);
	const generation = hooks[0];
	const handlers = generation.handlers as Record<string, (...args: unknown[]) => unknown>;
	const api = fakeApi();
	void handlers.beforeRequest({ messages: [] }, api, {});
	void handlers.onRunEnd({ kind: "unanswered", reason: "aborted", detail: "user stop", taskId: "g" }, api, {});
	const runEnd = events.find((e) => e.kind === "run_end");
	assert.ok(runEnd);
	assert.equal(runEnd.label, "unanswered");
	assert.equal(runEnd.attrs?.reason, "aborted");
	assert.equal(runEnd.attrs?.detail, "user stop");
});

test("beforeTool / afterTool emit call → return, masked args, duration", () => {
	const { events, emit } = recorder();
	const hooks = createAgentFlowHooks(emit);
	const tool = hooks[1];
	const handlers = tool.handlers as Record<string, (...args: unknown[]) => unknown>;
	const api = fakeApi("conv-1", "tool-task-9");

	void handlers.beforeTool(
		{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/tmp/x.txt", api_key: "sk-super-secret" } },
		api,
		{},
	);
	void handlers.afterTool(
		{ type: "toolCall", id: "c1", name: "read", arguments: {} },
		{ output: [{ type: "text", text: "file contents here" }], isError: false },
		api,
		{},
	);

	const call = events.find((e) => e.kind === "call");
	const ret = events.find((e) => e.kind === "return");
	assert.ok(call && ret);
	assert.equal(call.fromLane, "@Pi");
	assert.equal(call.toLane, "Tool:read");
	assert.equal(call.depth, 0);
	assert.equal(call.args?.path, "/tmp/x.txt");
	assert.equal(call.args?.api_key, "•••");

	assert.equal(ret.fromLane, "Tool:read");
	assert.equal(ret.toLane, "@Pi");
	assert.equal(ret.returned, "file contents here");
	assert.equal(ret.durationMs, 10); // fakeApi advances 5ms per now() call: beforeTool ×2, afterTool ×1
});

test("afterTool emits exception for error results and error diagnostics", () => {
	const { events, emit } = recorder();
	const hooks = createAgentFlowHooks(emit);
	const tool = hooks[1];
	const handlers = tool.handlers as Record<string, (...args: unknown[]) => unknown>;
	const api = fakeApi("conv-1", "tool-task-err");

	void handlers.beforeTool({ type: "toolCall", id: "c2", name: "bash", arguments: { command: "rm -rf /" } }, api, {});
	void handlers.afterTool(
		{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
		{ isError: true, diagnostics: [{ severity: "error", message: "command not allowed", code: "blocked" }] },
		api,
		{},
	);
	const exc = events.find((e) => e.kind === "exception");
	assert.ok(exc);
	assert.equal(exc.fromLane, "Tool:bash");
	assert.equal(exc.toLane, "@Pi");
	assert.match(String(exc.exc), /^blocked: command not allowed/);
});

test("nested tool calls route between parent and child tool lanes with depth", () => {
	const { events, emit } = recorder();
	const hooks = createAgentFlowHooks(emit);
	const tool = hooks[1];
	const handlers = tool.handlers as Record<string, (...args: unknown[]) => unknown>;

	const parentApi = fakeApi("conv-1", "parent-task");
	const childApi = fakeApi("conv-1", "child-task");

	void handlers.beforeTool(
		{ type: "toolCall", id: "p1", name: "codemode", arguments: { script: "x()" } },
		parentApi,
		{},
	);
	void handlers.beforeTool(
		{
			type: "toolCall",
			id: "n1",
			name: "read",
			arguments: { path: "/tmp/a" },
			parent: { taskId: "parent-task", callId: "p1" },
		},
		childApi,
		{},
	);
	void handlers.afterTool(
		{
			type: "toolCall",
			id: "n1",
			name: "read",
			arguments: {},
			parent: { taskId: "parent-task", callId: "p1" },
		},
		{ output: "ok", isError: false },
		childApi,
		{},
	);

	const nestedCall = events.filter((e) => e.kind === "call")[1];
	const nestedReturn = events.find((e) => e.kind === "return");
	assert.ok(nestedCall && nestedReturn);
	assert.equal(nestedCall.fromLane, "Tool:codemode");
	assert.equal(nestedCall.toLane, "Tool:read");
	assert.equal(nestedCall.depth, 1);
	assert.equal(nestedReturn.fromLane, "Tool:read");
	assert.equal(nestedReturn.toLane, "Tool:codemode");
	assert.equal(nestedReturn.depth, 1);
});

test("hooks always return undefined and never let tracing errors escape", async () => {
	const hooks = createAgentFlowHooks(() => {
		throw new Error("simulated forwarder crash");
	});
	const generation = hooks[0];
	const toolHooks = hooks[1];
	const generationHandlers = generation.handlers as Record<string, (...args: unknown[]) => unknown>;
	const toolHandlers = toolHooks.handlers as Record<string, (...args: unknown[]) => unknown>;
	const api = fakeApi();

	// Even with a crashing forwarder and malformed payloads, the handlers stay observe-only.
	assert.equal(await generationHandlers.beforeRequest({ messages: [] }, api, {}), undefined);
	assert.equal(await generationHandlers.afterResponse({ usage: {} }, api, {}), undefined);
	assert.equal(
		await generationHandlers.onRunEnd({ kind: "answered", reason: "answer", taskId: "g" }, api, {}),
		undefined,
	);
	assert.equal(await toolHandlers.beforeTool(undefined, api, {}), undefined);
	assert.equal(await toolHandlers.afterTool(undefined, undefined, api, {}), undefined);
});

test("maskValue, safeRepr, maskArgs, and truncation mirror the Python tracer's caps", () => {
	assert.equal(maskValue("password", "hunter2"), "•••");
	assert.equal(maskValue("API_KEY", "sk-123"), "•••");
	assert.equal(maskValue("MY-TOKEN", "abc"), "•••");
	assert.equal(maskValue("path", "/tmp/a.txt"), "/tmp/a.txt");
	assert.equal(truncateRepr("a".repeat(200)).length, 100);
	assert.equal(safeRepr({ b: 1 }), '{"b":1}');
	assert.equal(safeRepr(undefined), "undefined");
	assert.equal(shortToolLane("run_with_flow"), "Tool:run_with_flow");
	assert.ok(shortToolLane("x".repeat(80)).length <= 40);
	const masked = maskArgs({ q: "search", secret: "nope" });
	assert.equal(masked?.q, "search");
	assert.equal(masked?.secret, "•••");
	assert.equal(maskArgs(undefined), undefined);
});

test("each turn opens its own run: onRunEnd closes it, the next turn gets a fresh runId", () => {
	const { events, emit } = recorder();
	const hooks = createAgentFlowHooks(emit);
	const generation = hooks[0];
	const handlers = generation.handlers as Record<string, (...args: unknown[]) => unknown>;
	const api = fakeApi();

	void handlers.beforeRequest({ messages: [] }, api, {});
	void handlers.onRunEnd({ kind: "answered", reason: "answer", taskId: "g1" }, api, {});
	void handlers.beforeRequest({ messages: [] }, api, {});

	const runStarts = events.filter((e) => e.kind === "run_start");
	const runEnds = events.filter((e) => e.kind === "run_end");
	assert.equal(runStarts.length, 2);
	assert.equal(runEnds.length, 1);
	assert.notEqual(runStarts[0].runId, runStarts[1].runId);
});
