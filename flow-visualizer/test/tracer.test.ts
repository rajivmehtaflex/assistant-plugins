import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TRACER_PATH = fileURLToPath(new URL("../assets/tracer.py", import.meta.url));
const DEMO_DIR = fileURLToPath(new URL("../examples/login_demo", import.meta.url));
const DEMO_SCRIPT = join(DEMO_DIR, "main.py");

test("tracer.py emits valid generalized FlowEvent JSONL, masks secrets, and ends with run_end", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flow-tracer-test-"));
	const outPath = join(dir, "trace.jsonl");
	try {
		await execFileAsync("python3", [
			"-u",
			TRACER_PATH,
			DEMO_SCRIPT,
			outPath,
			"--run-id",
			"test-run",
			"--root",
			DEMO_DIR,
		]);
		const raw = await readFile(outPath, "utf8");
		assert.ok(!raw.includes("super-secret-password"), "password must be masked");
		assert.ok(!raw.includes("sk-live-12345"), "api_key must be masked");
		assert.ok(!raw.includes("wrong-password"), "wrong password must be masked");

		const events = raw
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);

		assert.ok(events.length >= 10);
		assert.equal(events[0]?.kind, "run_start");
		assert.equal(events[0]?.source, "python");
		assert.equal(events[0]?.runId, "test-run");
		assert.equal(events.at(-1)?.kind, "run_end");
		assert.ok(events.some((e) => e.kind === "call" && e.label === "authenticate"));
		assert.ok(events.some((e) => e.kind === "exception" && String(e.exc).includes("PermissionError")));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("tracer.py passes script argv after -- and feeds piped stdin to input()", async () => {
	const dir = await mkdtemp(join(tmpdir(), "flow-stdin-test-"));
	const scriptPath = join(dir, "greeter.py");
	const outPath = join(dir, "trace.jsonl");
	try {
		await writeFile(
			scriptPath,
			[
				"import sys",
				"",
				"",
				"def show(argv_list):",
				"    return argv_list",
				"",
				"",
				"def main():",
				"    name = input()",
				"    show(sys.argv[1:])",
				"    return name",
				"",
				"",
				"main()",
			].join("\n"),
			"utf8",
		);
		// Mirrors the worker's spawn shape exactly: script args after `--`, stdin lines piped
		// then closed. (`execFile` has no `input` option, so spawn it directly.)
		const child = spawn(
			"python3",
			["-u", TRACER_PATH, scriptPath, outPath, "--run-id", "stdin-run", "--root", dir, "--", "--mode", "fast"],
			{ stdio: ["pipe", "ignore", "ignore"] },
		);
		child.stdin?.end("alice\n");
		const [exitCode] = (await once(child, "exit")) as [number | null, string | null];
		assert.equal(exitCode, 0, "traced script must exit cleanly");

		const events = (await readFile(outPath, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);

		const end = events.at(-1) as { kind: string; attrs?: { exitCode?: number; error?: string } };
		assert.equal(end?.kind, "run_end");
		assert.equal(end?.attrs?.exitCode, 0, `expected clean exit, got: ${JSON.stringify(end?.attrs)}`);
		assert.ok(events.some((e) => e.kind === "call" && e.label === "main"));
		// `show` received the script's argv (without the tracer's own flags).
		assert.ok(
			events.some(
				(e) =>
					e.kind === "call" &&
					e.label === "show" &&
					JSON.stringify(e.args).includes("--mode") &&
					JSON.stringify(e.args).includes("fast"),
			),
			"script argv must reach the traced call",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
