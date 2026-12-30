# JunctionAI Voice

On-device voice input plugin for Pi Roam powered by **[tinyasr](https://github.com/dkaraush/tinyasr)** WebAssembly (single-threaded, no COOP/COEP headers required):

- **Languages:** English (`en-es-it-pt.tzf.gz`) and Gujarati (`gu-bn-pa-si-or-as.tzf.gz`)
- **On-demand model downloads:** No large binaries are committed to Git. On first use on any machine, `server.ts` downloads `tinyasr.wasm`, `silero_vad.onnx.gz`, and the selected `.tzf.gz` model once into `~/.cache/pi/junctionai-voice/` (or serves local `assets/` if present) and serves them same-origin from `/x/junctionai.voice/:file` with `Cache-Control: immutable`.
- **Hands-free dictation:** Adds **AI / Raw**, **EN / GU**, and **Mic** controls to the composer bar (`composerPart`), with explicit mic noise suppression/echo cancellation/auto gain and automatic stop after 2.2 seconds of silence.
- **Strict grammar cleanup:** When **AI** is enabled, the raw transcript is sent over Pi Roam's authenticated `VoiceCleanup` RPC to `openrouter/free` with strict copy-edit instructions (polishes grammar, punctuation, and fillers without answering questions). Falls back cleanly to raw text on errors or timeouts.
