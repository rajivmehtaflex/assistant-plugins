# JunctionAI Realtime Voice

Plugin ID `junctionai.realtimevoice`. A standalone Pi Roam plugin providing one real-time voice
assistant: Google Gemini Live (`models/gemini-live-1` over `BidiGenerateContent`) is its ears and
mouth, and the Pi agent of the session the call started in is its brain — skills, MCP servers and
agent tools included. Leaves the `junctionai.voice` dictation plugin untouched.

## How it works

```
Browser mic (48 kHz float32)
  → downsample to 24 kHz PCM16, base64
  → authenticated plugin socket /x/junctionai.realtimevoice/session
  → Pi Roam server translates & relays to Google Gemini Live BidiGenerateContent
     (x-goog-api-key header from the Pi Roam provider vault, never the browser)
  → Gemini Live replies in speech + transcripts, translated back to the browser panel

When a request needs information, tools or an action:
  Gemini calls its one tool, ask_pi_agent(question)
  → the server places the question in front of the session's Pi agent, as the person's own
    message (SessionControl.send; the person's Send on the session is checked first)
  → the agent runs whatever it takes — skills, MCP servers, shell, files, agent tools
  → its final answer is read back (SessionControl.answer) and returned via toolResponse
  → Gemini speaks it; the panel shows "Pi: …" under the transcript
```

- The server facet owns everything sensitive: person authentication (signed-in people only), one
  active call per person, the initial Gemini `setup` frame (sent once after both the upstream socket
  and the `relay.start` brain check are ready), and strict relay policy — the browser may send one
  `relay.start` frame and then only `input_audio_buffer.append` frames; malformed, binary, or
  oversized frames close the socket with a generic relay error.
- The pure [`gemini-protocol.ts`](./gemini-protocol.ts) adapter translates between Gemini's
  `BidiGenerateContent` schema and the browser's existing lightweight relay events.
- The web facet adds one composer control with a call panel: call status and duration, whether the
  Pi brain is on, mute, end call, caller / Gemini / Pi transcript lines, and a speaking indicator.
  Closing the panel keeps the call active; ending the call, unmounting, provider failure, or a
  disconnect tears down the mic track, audio nodes, and both sockets.
- Outside a session (the home composer) the call runs on Gemini alone and the panel says the brain
  is off.

## Security

The Google Gemini API credential never leaves the server process: it is read from the Pi Roam
provider vault (`providerType: "google"`, via `Secrets.get`) at call start, used only in the
upstream `x-goog-api-key` handshake header, and never sent to the browser, logs, or plugin
settings. Failure messages are sanitized — upstream errors are reported as generic relay errors.
The brain is reached as the server only, and only after the signed-in person's Send on the chosen
session is confirmed.

## Development

```sh
npm install                     # from the monorepo root
npm run check -w junctionai-realtime-voice
npm test  -w junctionai-realtime-voice
```

Checks run TypeScript, Biome (warnings are errors), and `pi-roam plugin check`. Tests cover PCM
conversion helpers, relay frame policy, brain tool declaration/parsing/answer lookup, and the
Gemini Live `BidiGenerateContent` protocol adapter.
