# Flow Visualizer

Runs Python scripts under a live function-level `sys.settrace` tracer (`run_with_flow`) and streams a live sequence diagram into a docked side-panel viewer over WebSockets. It can also trace **Pi Roam's own agent loop** (`source: "pi-agent"`): pi-durable observe-only hooks publish each `@Pi` turn — `Composer → @Pi → Model → Tool:* → @Pi → Composer` — straight into the same viewer over a chord remote (`FlowIngest`).

Its generalized `FlowEvent` schema and decoupled `RunEventBus` are designed to extend to Node.js (`v1.1`) and Cloudflare Workers & bindings (`v2`); Pi Roam internal agent flows are done.

## Usage

### Watch the agent itself

Open **Flow Visualizer** from the `+` tab menu in a chat session (no card needed): the panel follows the newest `@Pi` turn live — every model request/response (with token counts), every tool call with masked arguments, nested tool calls between their parent's lanes, and a fresh view per turn. Secrets under password/token/key/secret-ish keys render as `•••`, exactly like the Python tracer.

### Trace a Python script

In a Pi Roam chat session on **This Device**, ask `@Pi`:

```text
Run examples/login_demo/main.py and show me the flow
```

Click **Open** on the **Flow Visualizer** card in chat to watch the sequence diagram stream live. By default it renders in **slow motion at `0.5×`** — the speed selector (visible during both live and replay) paces the drawing, **pause/resume** freezes the view while the script keeps running, and **⏭** draws one event at a time. If the script runs faster than the pacing, adaptive catch-up accelerates the view so it never falls hopelessly behind.

When the run finishes, a **▶ Replay** button appears — slow-motion replay of the whole flow. You can also **click any arrow** in the diagram to replay from that event onward. The view auto-pans horizontally and vertically to keep the newest arrow visible during both live streaming and replay, and returns to the overview when the replay completes. Each new arrow animates in (draw-on + fade), unless your OS asks for reduced motion.

Scripts that take command-line arguments or stdin work too:

```text
Run process_orders.py with args --limit 50 --dry-run and show me the flow
```

```text
Run login_cli.py, feed it alice@example.com then mypassword, and show me the flow
```

```text
Run examples/recursive_demo/fibonacci.py with args 7 and show me the flow
```

`stdin` lines are piped to the script and stdin closes after them — a further `input()` raises a traced `EOFError` at that line. Note that `stdin` text is stored with the tool call in the transcript, so avoid feeding real secrets this way.

## Development Checks

```bash
npm run check
npm test
```
