import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RunEventBus, readJsonlChunk, resolveInsideFolder, safeTracePath, serveViewerHtml } from "../server.ts";

test("serveViewerHtml returns flow viewer HTML with framing headers", async () => {
	const htmlPath = fileURLToPath(new URL("../assets/flow-viewer.html", import.meta.url));
	const res = await serveViewerHtml(undefined, htmlPath);
	assert.equal(res.kind, "html");
	assert.match(res.body, /Flow Visualizer/);
	assert.equal(String(res.headers?.["X-Frame-Options"]), "SAMEORIGIN");
	assert.match(String(res.headers?.["Content-Security-Policy"] ?? ""), /frame-ancestors 'self'/);
});

test("readJsonlChunk tails appended events incrementally and detects run_end", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flow-tail-test-"));
	const file = join(dir, "run.jsonl");
	try {
		const ev1 = {
			t: 1,
			runId: "r1",
			source: "python",
			kind: "call",
			fromLane: "main.py",
			toLane: "auth.py",
			label: "login",
			depth: 0,
		};
		const ev2 = {
			t: 5,
			runId: "r1",
			source: "python",
			kind: "run_end",
			fromLane: "main.py",
			toLane: "runtime",
			label: "exit",
			depth: 0,
		};
		await writeFile(file, `${JSON.stringify(ev1)}\n`, "utf8");
		const first = await readJsonlChunk(file, 0);
		assert.equal(first.events.length, 1);
		assert.equal(first.done, false);

		await appendFile(file, `${JSON.stringify(ev2)}\n`, "utf8");
		const second = await readJsonlChunk(file, first.nextOffset);
		assert.equal(second.events.length, 1);
		assert.equal(second.events[0]?.kind, "run_end");
		assert.equal(second.done, true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("RunEventBus buffers history and notifies live subscribers", () => {
	const bus = new RunEventBus();
	const seen: string[] = [];
	const unsub = bus.subscribe("bus-1", (ev) => seen.push(ev.label));

	bus.publish({
		t: 0,
		runId: "bus-1",
		source: "cloudflare",
		kind: "span_start",
		fromLane: "Client",
		toLane: "KV:cache",
		label: "KV.get",
		depth: 1,
	});
	assert.deepEqual(seen, ["KV.get"]);
	assert.equal(bus.history("bus-1").length, 1);
	unsub();
});

test("RunEventBus tracks runs: latestRunId, listRuns, and done on run_end", () => {
	const bus = new RunEventBus();
	bus.publish({
		t: 0,
		runId: "agent-1",
		source: "pi-agent",
		kind: "run_start",
		fromLane: "Composer",
		toLane: "@Pi",
		label: "turn start",
		depth: 0,
	});
	bus.publish({
		t: 4,
		runId: "agent-1",
		source: "pi-agent",
		kind: "span_start",
		fromLane: "@Pi",
		toLane: "Model",
		label: "prompt (1 messages)",
		depth: 0,
	});
	bus.publish({
		t: 9,
		runId: "python-1",
		source: "python",
		kind: "run_start",
		fromLane: "main.py",
		toLane: "runtime",
		label: "start",
		depth: 0,
	});

	assert.equal(bus.latestRunId(), "python-1");
	assert.equal(bus.latestRunId("pi-agent"), "agent-1");
	assert.equal(bus.latestRunId("node"), undefined);

	const runs = bus.listRuns();
	assert.equal(runs.length, 2);
	assert.equal(runs[0].runId, "python-1"); // newest first
	assert.equal(runs[1].runId, "agent-1");
	assert.equal(runs[1].source, "pi-agent");
	assert.equal(runs[1].done, false);
	assert.equal(runs[1].events, 2);

	bus.publish({
		t: 12,
		runId: "agent-1",
		source: "pi-agent",
		kind: "run_end",
		fromLane: "@Pi",
		toLane: "Composer",
		label: "answered",
		depth: 0,
	});
	assert.equal(bus.listRuns().find((run) => run.runId === "agent-1")?.done, true);
});

test("RunEventBus.subscribeAll sees every event and unsubscribes cleanly", () => {
	const bus = new RunEventBus();
	const seen: string[] = [];
	const unsubAll = bus.subscribeAll((ev) => seen.push(`${ev.runId}:${ev.kind}`));
	const unsubRun = bus.subscribe("r-a", () => {
		// Per-run listener also fires; subscribeAll must stay independent.
	});

	bus.publish({
		t: 0,
		runId: "r-a",
		source: "pi-agent",
		kind: "run_start",
		fromLane: "Composer",
		toLane: "@Pi",
		label: "turn start",
		depth: 0,
	});
	bus.publish({
		t: 1,
		runId: "r-b",
		source: "python",
		kind: "run_start",
		fromLane: "m.py",
		toLane: "runtime",
		label: "start",
		depth: 0,
	});
	assert.deepEqual(seen, ["r-a:run_start", "r-b:run_start"]);

	unsubAll();
	unsubRun();
	bus.publish({
		t: 2,
		runId: "r-a",
		source: "pi-agent",
		kind: "run_end",
		fromLane: "@Pi",
		toLane: "Composer",
		label: "answered",
		depth: 0,
	});
	assert.deepEqual(seen, ["r-a:run_start", "r-b:run_start"]);
});

test("resolveInsideFolder blocks path traversal", () => {
	assert.throws(() => resolveInsideFolder("/tmp/project", "../../etc/passwd"), /escapes project folder/);
	assert.equal(resolveInsideFolder("/tmp/project", "src/main.py"), "/tmp/project/src/main.py");
});

test("safeTracePath accepts only well-formed .pi/flows trace paths", () => {
	assert.equal(safeTracePath("/tmp/project/.pi/flows/abc123.jsonl"), "/tmp/project/.pi/flows/abc123.jsonl");
	// `..` segments collapse before the shape check: the resolved path is what is read.
	assert.equal(safeTracePath("/tmp/project/.pi/flows/../flows/abc123.jsonl"), "/tmp/project/.pi/flows/abc123.jsonl");
	assert.equal(safeTracePath("/tmp/project/.pi/flows/abc.jsonl?x=1"), undefined);
	assert.equal(safeTracePath("/tmp/project/secret.jsonl"), undefined);
	assert.equal(safeTracePath("/tmp/project/.pi/flows/"), undefined);
	assert.equal(safeTracePath(""), undefined);
});
