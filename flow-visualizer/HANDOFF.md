# Coding-Agent Handoff — `codespace.flow-visualizer`

Self-contained engineering brief for extending, debugging, or maintaining the **Flow Visualizer** Pi Roam plugin. No secrets are included in this document.

## 1. Goal & Current Status

- **Plugin ID:** `codespace.flow-visualizer` (`v0.1.0`)
- **Location:** `flow-visualizer/` inside `assistant-plugins-openrouter` (branch `feat/flow-visualizer`, Layout E monorepo with `workspaces` + `chord.plugins`; `main` stays clean below this plugin)
- **Platform:** Pi Roam `v1.12.0`, Node.js `>=26.15.1`, Python `3.14.2` (works on 3.12+)
- **Current state (v1, deployed & verified on `stage`):**
  - Prompt `@Pi` (*"run main.py and show me flow"*) → agent calls direct tool `run_with_flow` (`direct: true`, `replay: "unsafe"`).
  - `worker.ts` spawns `assets/tracer.py` **detached / non-blocking** (Option A: live streaming) and returns `{ runId, script, folder, url, jsonlPath, source: "python" }` immediately. Optional `args` are appended after `--` as the script's argv; optional `stdin` lines are piped to the script and stdin closes after them (further `input()` raises a traced `EOFError`).
  - Transcript shows a standalone `FileCard` with **Open** → opens a **full-height docked Pi Roam side panel** (`SessionParts` + `sidePart` + `useSessionSide().open`) beside the chat transcript.
  - Opening **Flow Visualizer** from the `+` tab menu (or after a page refresh) automatically passes the session's `?folder=...` and tails the newest `*.jsonl` trace inside `<folder>/.pi/flows/` (zero *"Missing run query parameter"* error).
  - Side panel hosts a same-origin `<iframe>` serving `/x/codespace.flow-visualizer/app` and passes authenticated WS/source credentials via origin-checked `postMessage`.
  - **Pop out ↗** mints a short-lived, path-scoped WebSocket `urlToken` (`ws` query param — never exposes the main session token in URLs).
  - Responsive stacked layout (`@media (max-width: 820px)`) utilizes full space in narrow side panels.
- **Current state (`pi-agent` phase — implemented, deployed on branch, stage reload pending approval):**
  - Opening **Flow Visualizer** from the `+` tab menu opens the **agent monitor** (`/app?run=agent-latest&folder=...`): it follows the newest `@Pi` turn live and switches to each newer turn via a WS `reset` message.
  - `agent-tracer.ts` builds pi-durable `hook(GenerationTask, ...)` / `hook(ToolTask, ...)` registrations (observe-only, every handler returns `undefined`, all paths try/catch-wrapped — a throwing `beforeTool` would block the agent's tool call).
  - One flow run per agent turn: `run_start` + `span_start` (@Pi → Model, per request attempt), `span_end` (Model → @Pi, model name / stopReason / token counts in `attrs`), `call`/`return`/`exception` between `@Pi` and `Tool:<name>` lanes (nested calls route between tool lanes via `call.parent`, depth-capped), `run_end` (@Pi → Composer, answered/unanswered + reason).
  - `worker.ts` forwards each event fire-and-forget over the chord `FlowIngest` remote (`hold()` on the hook's harness context — worker and server are separate processes; no shared module state). A slow/denied publish parks and later rejects — swallowed; the agent loop never awaits it.
  - `server.ts` serves `FlowIngest` (`admit` allows only `worker`/`server` principals), publishes into `RunEventBus`, which now tracks run metadata (`latestRunId`, `listRuns`, `subscribeAll`).

## 2. File Map

| File | Responsibility |
| --- | --- |
| `plugin.json` | Manifest (`codespace.flow-visualizer`, requires `pi.sessions`, `pi.transcript`, `pi.harness`) |
| `plugin.ts` | Name maker (`plugin("codespace.flow-visualizer")`) |
| `messages.ts` | Localized UI strings (`title`, `open`, `popOut`, `close`, card strings) |
| `contract.ts` | Shared data-only contract: route paths (+ `RUNS_ROUTE_PATH`), `RUN_FLOW_TOOL`, generalized `FlowEvent`, `RunInfo`, `RunSummaryRecord`, `FlowEventBatch`/`FlowIngestAck`, chord remote `FlowIngest` (worker → server publish) |
| `agent-tracer.ts` | Pure pi-durable hook adapters: secret masking + 100-char repr (mirror of `tracer.py`), per-turn run state (20k events / 200 depth / 32 open turns), `createAgentFlowHooks(emit)` → `[hook(GenerationTask,…), hook(ToolTask,…)]`, `shortToolLane` |
| `assets/tracer.py` | Function-level `sys.settrace` tracer: project-file filter, secret masking (`password`/`token`/`key`/`secret`/`auth`/`hash` → `"•••"`), 100-char truncation, 20k events / 200 depth caps, per-event JSONL flush, `try/finally` `run_end` |
| `worker.ts` | Direct `run_with_flow` tool (unchanged) **plus** the `codespace.flow-visualizer.agent` extension's pi-durable hooks wired through `createAgentFlowHooks(forwardToServer)`; `forwardToServer` holds `FlowIngest` and publishes fire-and-forget |
| `server.ts` | `RunEventBus` (run registry: `latestRunId`/`listRuns`/`subscribeAll`), `readJsonlChunk` offset tailer (~400ms poll), `resolveInsideFolder` + `safeTracePath` guards, HTTP routes (`/app`, `/flow-viewer.js`, `/flow-viewer.css`, `/token`, `/source`, `/ingest`, `/runs`), WebSocket `/stream` (incl. `run=agent-latest` turn-following mode), `host.serve(FlowIngest, …)` with worker-only `admit` |
| `web.tsx` | Standalone `toolCard` + `SessionParts` `sidePart` docked viewer + `PAGE_SIGN_IN_STORAGE` token minting + `postMessage` (`flow-auth` / `flow-ready`) + **Pop out ↗** |
| `assets/flow-viewer.{html,css,js}` | Zero-build dark-theme SVG sequence diagram (dynamic lanes, animated draw-on arrows), **paced rendering pipeline** (live events drain at the selected speed — default `0.5×`, adaptive catch-up when the backlog grows), **replay bar** (slow-motion replay, pause/resume that never pauses the script, step-one-event, click-any-arrow to replay from that event), bottom live ticker, `REC` → `PAUSED` → `DONE` pill states; WS `reset` clears the view (agent monitor turn switches); `span_end` labels show duration + token counts |
| `examples/login_demo/{main,auth,db}.py` | Multi-module demo with masked secrets and a handled `PermissionError` |
| `test/tracer.test.ts` | Standalone tracer execution test (masking, `run_start`/`run_end`, exception propagation) |
| `test/server.test.ts` | Viewer HTML framing headers, incremental JSONL tailing, `RunEventBus` (history/subscribers/runs/subscribeAll), path-traversal blocking |
| `test/agent-tracer.test.ts` | Hook adapters: balanced spans, masked args, exceptions, nested lanes, fresh runIds per turn, hooks never throw / always return `undefined` |

## 3. Generalized Event Schema & Decoupled Bus

`contract.ts` keeps `FlowEvent` runtime-agnostic so the exact same WebSocket + SVG frontend can visualize four runtimes:

- `source`: `"python" | "node" | "pi-agent" | "cloudflare"`
- `kind`: `"run_start" | "run_end" | "call" | "return" | "exception" | "span_start" | "span_end"`
- Routing: `fromLane`, `toLane`, `label`, `depth`, `durationMs?`
- Code metadata: `file?`, `line?`, `callerLine?`, `args?` (`map(str())`), `returned?`, `exc?`
- Arbitrary metadata: `attrs?` (`map(unknown())`)

`server.ts` decouples ingestion from broadcasting via `RunEventBus`:
- **Python (v1) / Node.js (v1.1):** Local JSONL tailer (`~400ms` poll)
- **Pi Roam Internal Agent Flow (done):** `agent-tracer.ts` hooks → `worker.ts` `forwardToServer` → chord `FlowIngest.publish` → server factory calls `runEventBus.publish(event)` (worker and server are separate chord processes; the remote is the bridge)
- **Cloudflare Workers & Bindings (v2):** `POST /x/codespace.flow-visualizer/ingest` publishing into `runEventBus`

## 4. Routes & Auth Model

| Route | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/x/codespace.flow-visualizer/app` | `GET` | `public: true` | Viewer HTML (`X-Frame-Options: SAMEORIGIN`, `frame-ancestors 'self'`, `connect-src 'self' ws: wss:`) |
| `/x/codespace.flow-visualizer/flow-viewer.js` | `GET` | `public: true` | Viewer JS bundle (`kind: "bytes"`) |
| `/x/codespace.flow-visualizer/flow-viewer.css` | `GET` | `public: true` | Viewer CSS bundle (`kind: "bytes"`) |
| `/x/codespace.flow-visualizer/token` | `GET` | Bearer (`PAGE_SIGN_IN_STORAGE`) | Issues short-lived `SignIns.urlToken` for `SOCKET_PATH` |
| `/x/codespace.flow-visualizer/source` | `GET` | Bearer (`PAGE_SIGN_IN_STORAGE`) | Path-validated source reader (max 512 KB) |
| `/x/codespace.flow-visualizer/ingest` | `POST` | Authenticated | Future-ready batch/single `FlowEvent` ingest into `RunEventBus` |
| `/x/codespace.flow-visualizer/runs` | `GET` | Authenticated | Recent in-memory runs (`RunSummaryRecord[]`, newest first) |
| `/x/codespace.flow-visualizer/stream` | `WS` | `?pi-roam-token=` | Live event stream (`{ type: "events" | "done" | "error" | "reset" }`); `run=agent-latest` follows the newest `pi-agent` turn; auto-selects newest `*.jsonl` in `<folder>/.pi/flows/` when `run` is omitted, else falls back to the newest bus run |
| chord remote `codespace.flow-visualizer.ingest` (`FlowIngest`) | `publish(events)` | `admit`: workers + server only | Worker → server event bridge into `RunEventBus` (no ticks ⇒ `publish` granted to every admitted caller) |

## 5. Pi Roam v1.12.0 Platform Lessons (Don't Re-Hit These)

1. **No `import.meta.url` / `__dirname`:** Always use `pluginFile(path)` from `@earendil-works/chord/plugins`.
2. **Use `direct: true` on `defineTool`:** Avoids `toolSwitches` and prevents unwanted Admin elevation prompts.
3. **Use `standalone: true` on `toolCard`:** Keeps the card visible outside collapsed script/activity rows.
4. **Always override `X-Frame-Options`:** Pi Roam defaults to `X-Frame-Options: DENY`; return `"X-Frame-Options": "SAMEORIGIN"` (or include `request.framer` in `frame-ancestors`).
5. **Static assets use `kind: "bytes"`** with `{ mime, size, read: async (offset, length) => ... }` (there is no `kind: "text"`).
6. **Do not cache static HTML in memory** inside `server.ts` if you want `index.html` / `flow-viewer.html` edits to reflect immediately without restarting the server.
7. **Token auth in iframes:** `fetch("/token")` and `fetch("/source")` require `Authorization: Bearer <PAGE_SIGN_IN_STORAGE>`; pass via same-origin `postMessage` from `web.tsx` (and `?ws=` path-scoped `urlToken` for Pop-out tabs).
8. **Schema helper name:** `@earendil-works/pi-roam/v1` exports `map(...)`, not `dict(...)`.

## 6. Verification Commands

```bash
# Syntax check zero-build viewer JS
node --check /home/codespace/content/assistant-plugins-openrouter/flow-visualizer/assets/flow-viewer.js

# Typecheck, Biome, Pi Roam plugin check, and unit tests
cd /home/codespace/content/assistant-plugins-openrouter
npm run check --workspace=codespace-flow-visualizer
npm test --workspace=codespace-flow-visualizer

# Reload on the stage Pi instance (only when approved)
pi-roam --dir /home/codespace/.local/share/pi/pis/stage apply
```

*(Note: No Chromium is installed in this environment, so headless page tests are skipped.)*

## 7. Known Gaps & Next Milestones

- **Pop-out tab source preview:** Pop-out tabs receive the short-lived WS `urlToken` (so the diagram renders live), but do not receive `PAGE_SIGN_IN_STORAGE` in the URL; source preview works in the docked side panel.
- **Remote session machines (`v1.1`):** `worker.ts` currently supports `ThisDevice` sessions only.
- **AST pre-scan (`v1.1`):** Python stdlib `ast` pre-scan to render all module lanes on frame 0 and highlight unvisited functions.
- **Additional producers (`v1.1+` / `v2`):** Node.js (`AsyncLocalStorage` + V8 Inspector) and Cloudflare Workers/Bindings (`KV`, `D1`, `R2`, `DO`, `FETCH`) via `/ingest`.
- **Agent monitor scope:** hooks trace every conversation (main + subagents) but the monitor follows the newest `pi-agent` run only; subagent-specific lanes (`Subagent:<id>`) are not separated yet. During replay the monitor drops events of a newer turn until the replay ends (the next `reset` recovers it).
- **`stage` reload pending:** the `pi-agent` phase is committed on `feat/flow-visualizer`; run the apply command below (when approved) and verify: open **Flow Visualizer** from `+`, send any prompt, watch `Composer → @Pi → Model → Tool:*` lanes.
