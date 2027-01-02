// Worker facet: exposes direct `run_with_flow` tool that spawns `assets/tracer.py`
// non-blocking (Option A: live streaming) so the in-chat Open card appears immediately
// while the Python script executes and flushes JSONL events to `<folder>/.pi/flows/<runId>.jsonl`.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { arr, type Context, defineFacet, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { defineExtension, hold } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { createAgentFlowHooks } from "./agent-tracer.ts";
import { APP_ROUTE_PATH, type FlowEvent, FlowIngest, RUN_FLOW_TOOL, RunInfo } from "./contract.ts";
import { flowVisualizerPlugin } from "./plugin.ts";

const DESCRIPTION =
	"Runs a Python script inside the session's project folder under a live function-level tracer and returns a Flow Visualizer card URL immediately so the user can watch the sequence diagram stream live. Optional args are passed to the script as command-line arguments; optional stdin lines are fed to the script's standard input before stdin closes, so further input() calls raise EOFError. v1 supports This-Device sessions.";

function safeInside(rootDir: string, relOrAbs: string): string {
	const root = resolve(rootDir);
	const target = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(root, relOrAbs);
	if (target !== root && !target.startsWith(`${root}${sep}`)) {
		throw new Error(`Script path escapes project folder: ${relOrAbs}`);
	}
	return target;
}

export default defineFacet((_host, self) => {
	const runFlowTool = defineTool({
		name: RUN_FLOW_TOOL,
		direct: true,
		replay: "unsafe",
		description: DESCRIPTION,
		parameters: obj({
			script: str({ min: 1 }),
			folder: opt(str({ min: 1 })),
			args: opt(arr(str({ min: 1, max: 1000 }), { max: 64 })),
			stdin: opt(str({ min: 1, max: 8192 })),
		}),
		structuredOutputSchema: RunInfo,
		execute: async ({ script, folder: folderArg, args, stdin }) => {
			const folder = resolve(folderArg ?? process.cwd());
			let scriptPath: string;
			try {
				scriptPath = safeInside(folder, script);
			} catch (err) {
				throw new Error(err instanceof Error ? err.message : String(err));
			}

			try {
				const info = await stat(scriptPath);
				if (!info.isFile()) {
					throw new Error(`Not a file: ${script}`);
				}
			} catch {
				throw new Error(`Could not access ${script} on This Device. Note: v1 supports This-Device sessions.`);
			}

			const runId = randomUUID().slice(0, 12);
			const flowsDir = join(folder, ".pi", "flows");
			await mkdir(flowsDir, { recursive: true });

			const tracerDest = join(flowsDir, "tracer.py");
			const tracerSrc = await readFile(pluginFile("assets/tracer.py"), "utf8");
			await writeFile(tracerDest, tracerSrc, "utf8");

			const jsonlRel = `.pi/flows/${runId}.jsonl`;
			const jsonlPath = join(folder, jsonlRel);

			// Option A (non-blocking): spawn detached so the Open card appears immediately
			// and streams live events as tracer.py flushes each line.
			const tracerArgv = ["-u", tracerDest, scriptPath, jsonlPath, "--run-id", runId, "--root", folder];
			if (args !== undefined && args.length > 0) {
				// Everything after `--` becomes the script's own argv (tracer.py handles the split).
				tracerArgv.push("--", ...args);
			}
			const child = spawn("python3", tracerArgv, {
				cwd: folder,
				detached: true,
				// With stdin lines supplied, pipe stdin so input() reads them; it closes after the
				// write, so a further input() hits EOF (visible in the flow as a traced EOFError).
				stdio: stdin === undefined ? "ignore" : ["pipe", "ignore", "ignore"],
			});
			if (stdin !== undefined) {
				child.stdin?.end(stdin.endsWith("\n") ? stdin : `${stdin}\n`);
			}
			child.unref();

			const relScript = relative(folder, scriptPath) || script;
			// `jp` carries the absolute trace path so the stream can be found even when the
			// viewer has no session folder (the server only accepts well-formed trace paths).
			const url = `${APP_ROUTE_PATH}?run=${encodeURIComponent(runId)}&folder=${encodeURIComponent(folder)}&script=${encodeURIComponent(relScript)}&jp=${encodeURIComponent(jsonlPath)}`;

			return answered({
				runId,
				script: relScript,
				folder,
				url,
				jsonlPath: jsonlRel,
				source: "python" as const,
			});
		},
	});

	self.contribute(HarnessPlugins, [
		defineExtension({
			name: flowVisualizerPlugin.id("agent"),
			tools: [runFlowTool],
			hooks: createAgentFlowHooks(forwardToServer),
		}),
	]);
});

/**
 * Fire-and-forget bridge from the pi-durable hooks to the server facet's `RunEventBus`: holds the
 * `FlowIngest` remote on the session worker's chord host (hook contexts carry it) and publishes each
 * batch without awaiting, so tracing can never delay the agent loop. Every failure is swallowed —
 * flow tracing is strictly best-effort.
 */
function forwardToServer(event: FlowEvent, context: Context): void {
	try {
		const ref = hold(FlowIngest, {}, context);
		void ref.publish({ events: [event] }, context).catch(() => {
			// Denials, aborts, and stream drops are all fine: the viewer just misses this event.
		});
	} catch {
		// Not a harness context (no worker host / abort signal): skip this event.
	}
}
