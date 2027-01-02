# Pi Roam Plugin Suite

A GitHub-installable bundle of six Pi Roam plugins: MCP Apps, Editable Prompts, Hello Greetings, JunctionAI UI, JunctionAI Voice, and SQLite Guestbook.

## Requirements

- Pi Roam 1.12.0 or newer.
- Node.js 26.15.1 or newer on the Pi Roam host.

## Install the bundle

From the machine running Pi Roam, install the bundle from GitHub and apply the plugins:

```sh
pi-roam plugin install git:github.com/rajivmehtaflex/assistant-plugins --yes
pi-roam apply
pi-roam plugin list
```

You can also open **Plugins → Add plugin** in Pi Roam and enter:

```text
git:github.com/rajivmehtaflex/assistant-plugins
```

The root `package.json` declares all six plugin folders under `chord.plugins`, so one installation command installs the
whole suite.

## Plugins in this bundle

- **Editable Prompts** adds an editor for the latest prompt you sent in a Coding session. Sending an edit adds a new
  message, leaving the original transcript entry intact.
- **Flow Visualizer** runs Python scripts under a live `sys.settrace` tracer (`run_with_flow`) and streams a sequence
  diagram, call inspector, source context, event timeline, and live ticker into a modal viewer over WebSockets. Its
  generalized `FlowEvent` schema and `RunEventBus` are ready for Node.js, Pi Roam agent flows, and Cloudflare Workers.
- **MCP Apps** connects to Streamable HTTP MCP servers that advertise the `io.modelcontextprotocol/ui` extension. It
  renders `ui://` resources in sandboxed iframes and provides agent tools, server settings, and diagnostics.
- **Hello Greetings** adds a deterministic greeting tool for India Standard Time and a `/hi-there <name>` prompt
  template.
- **JunctionAI UI** applies global `14px` rounded corners, **JunctionAI** branding (title bar, tab title, favicon,
  and inline marks), and a hover fade-in/out **Copy prompt** button under every user prompt bubble.
- **JunctionAI Voice** adds on-device English and Gujarati voice input to the composer using tinyasr WebAssembly
  (models download on demand to `~/.cache/pi/junctionai-voice/`), hands-free auto-stop on silence, and optional
  `openrouter/free` grammar cleanup without answering questions.
- **SQLite Guestbook** adds a session-scoped guestbook. Participants can add notes; Viewers can read them.
- **Web APK Installer** adds an in-chat `open_apk_installer` tool card that opens a modal pop-up for scanning the active
  session's project folder for `.apk` files and installing them over WebUSB ADB (Tango).

## Set up `/hi-there`

Prompt templates live in a project's `.pi/prompts/` directory. From your project directory, copy the bundled template
there, then use the slash command in a session working in that project:

```sh
mkdir -p .pi/prompts
curl -fsSL https://raw.githubusercontent.com/rajivmehtaflex/assistant-plugins/main/hello-greetings/templates/hi-there.md \
  -o .pi/prompts/hi-there.md
```

For example, enter `/hi-there Mantra`. The template calls the installed greeting tool, which returns only the greeting.

## Set up JunctionAI Voice

No large model binaries or Git LFS are required. The first time a user clicks **Mic** for **English** or **Gujarati**, the
server automatically downloads the needed assets from [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) into
`~/.cache/pi/junctionai-voice/` and serves them same-origin from `/x/junctionai.voice/:file`:

| Asset | Size | Purpose |
|---|---|---|
| `tinyasr.wasm` | ~866 KB | Single-threaded WebAssembly speech engine (no COOP/COEP headers required) |
| `silero_vad.onnx.gz` | ~1.9 MB | Local Voice Activity Detection (drops silence & noise) |
| `en-es-it-pt.tzf.gz` | ~31 MB | English ASR model |
| `gu-bn-pa-si-or-as.tzf.gz` | ~37 MB | Gujarati ASR model |

Controls added to the composer bar:

- **`AI` / `Raw`:** toggles strict copy-edit grammar cleanup via your configured **OpenRouter** provider (`openrouter/free`,
  polishes questions without answering them). Falls back automatically to raw text if OpenRouter is unavailable or
  unconfigured.
- **`EN` / `GU`:** switches between English and Gujarati dictation.
- **Mic:** starts recording with browser noise suppression, echo cancellation, and auto gain control. Auto-stops and
  inserts text into the composer after **2.2 seconds of silence** (or click **Mic** again to stop immediately).

Configure defaults and run diagnostics in **Settings → This Pi → JunctionAI Voice**:

- Set the cleanup model ID (default `openrouter/free`), optional custom OpenRouter API key (stored server-side at
  `~/.cache/pi/junctionai-voice/openrouter.key`, mode `0600`), default language (`EN` / `GU`), AI cleanup default, and
  auto-stop silence timeout (`800–8000 ms`).
- Click **Run Health Check** to test the live LLM model (latency + sample output) and check whether all four ASR assets
  are `bundled`, `cached`, or `missing` — with 1-click **Download** buttons for any missing asset.

## Set up & use Web APK Installer

**Web APK Installer** (`codespace.adb-installer`) wraps a 3-step WebUSB Android APK Installer inside a Pi Roam modal launched from an in-chat tool card (`open_apk_installer`). It scans the active chat session's project folder recursively for `.apk` builds and installs the selected package directly over WebUSB ADB (Tango) — no local `adb` CLI required on the user's computer.

### Requirements

- A Chromium-based browser with WebUSB support (**Chrome, Edge, Brave, or Opera**) over **HTTPS** or **`http://localhost`**.
- An Android device with **Developer options → USB Debugging** enabled, connected via USB.
- If you see *"USB interface is busy"*, close Android Studio, other WebADB tabs, or run `adb kill-server` on your machine.

### Sample prompts

In any Pi Roam chat session, ask `@Pi`:

```text
Open the Web APK Installer
```

```text
Call open_apk_installer so I can scan and install the latest APK from this project
```

```text
Show the APK installer card in chat
```

### How to use

1. Click **Open** on the **Web APK Installer** card that appears inside the chat transcript.
2. **Step 1 — Connect Android Device:** Click **Connect Android Device** and pick your phone in the browser's USB prompt. (Previously paired devices are detected automatically on open.)
3. **Step 2 — Select APK Build:** Click **Scan** to find all `.apk` files in the active chat session's project folder (skips `node_modules`, `.git`, `.next`, `.cache`, and `Pods`).
4. **Step 3 — Install via USB:** Select an APK row and click **Install via USB**. On first connection, unlock your phone and tap **Allow** on the *"Allow USB debugging?"* prompt.
5. Use **Pop out ↗** in the modal header if you want the installer in its own browser window.

## Install one plugin from a local checkout

After cloning this repository, install one plugin by its folder path instead of installing the whole bundle:

```sh
pi-roam plugin install ./hello-greetings --yes
pi-roam apply
```

Replace `hello-greetings` with `acme-mcp-apps`, `adb-installer-plugin`, `editable-prompts`, `flow-visualizer`, `junctionai-ui`, `junctionai-voice`, or `sqlite-guestbook` to install another plugin.

## Development

Install the workspace dependencies and check all plugins from the repository root:

```sh
npm install --ignore-scripts
npm run check
```
