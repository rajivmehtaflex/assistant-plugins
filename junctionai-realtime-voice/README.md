# JunctionAI Realtime Voice

Plugin ID `junctionai.realtimevoice`. A standalone Pi Roam plugin providing one real-time voice
assistant: Grok Voice (`x-ai/grok-voice` on OpenRouter Realtime) is its ears and mouth, and the
Pi agent of the session the call started in is its brain — skills, MCP servers and agent tools
included. Phase 1 of the voice roadmap; it replaces the unfinished LiveKit experiment
(`junctionai.livekit-voice`) after acceptance, and leaves the `junctionai.voice` dictation plugin
untouched.

## How it works

```
Browser mic (48 kHz float32)
  → downsample to 24 kHz PCM16, base64
  → authenticated plugin socket /x/junctionai.realtimevoice/session
  → Pi Roam server relays to wss://openrouter.ai/api/alpha/realtime
     (Authorization header from the Pi Roam provider vault, never the browser)
  → Grok Voice replies in speech + transcripts, relayed back to the browser panel

When a request needs information, tools or an action:
  Grok calls its one tool, ask_pi_agent(question)
  → the server places the question in front of the session's Pi agent, as the person's own
    message (SessionControl.send; the person's Send on the session is checked first)
  → the agent runs whatever it takes — skills, MCP servers, shell, files, agent tools
  → its final answer is read back (SessionControl.answer) and returned to Grok
  → Grok speaks it; the panel shows "Pi: …" under the transcript
```

- The server facet owns everything sensitive: person authentication
  (signed-in people only), one active call per person, session setup
  (24 kHz PCM in/out, server VAD, caller transcription, the `ask_pi_agent`
  tool), and relay policy — the browser may send one `relay.start` frame
  (which session is the brain) and then only `input_audio_buffer.append`
  frames; malformed, binary, or oversized frames close the socket with a
  generic relay error. Function-call events are consumed server-side and
  reported to the panel as `relay.brain` events.
- The web facet adds one composer control with a call panel: call status and
  duration, whether the Pi brain is on, mute, end call, caller / Grok / Pi
  transcript lines, session cost, and a speaking indicator. Closing the panel
  keeps the call active; ending the call, unmounting, provider failure, or a
  disconnect tears down the mic track, audio nodes, and both sockets.
- Assistant reply audio is played through a scheduled WebAudio buffer chain;
  caller speech (`input_audio_buffer.speech_started`) flushes queued audio so
  interruptions cut the reply off immediately. A request cut off this way is
  not spoken; its answer is still shown and stays in the session's transcript.
- Outside a session (the home composer) the call runs on Grok alone and the
  panel says the brain is off.

## The brain

- Grok gets exactly one tool, `ask_pi_agent`, and its instructions tell it to
  call that tool for every request needing the user's files, sessions, tools,
  MCP servers, skills, shell, current information or any action in Pi, and to
  answer greetings directly. Without a brain the tool is switched off
  (`tool_choice: "none"`) so Grok never waits on it.
- Questions go to the session's **main conversation** as the signed-in person's
  own message (`author: person`, `whenBusy: "followUp"`), so the agent sees
  the person's sender block and the transcript shows the exchange. The server
  waits up to 45 s for a run already under way to finish, so the answer read
  back is the one to this question.
- **Brain answers are slower than Grok chatter**: a few seconds for a simple
  question, longer when the agent runs tools. The panel shows "Pi is working
  on it…" meanwhile, and Grok says a short phrase that it is checking. If the
  agent needs the person's approval for a step, it waits in the session's
  transcript; after 120 s the voice says so.
- The agent's Markdown answer is shown in the panel as plain words; Grok is
  told to relay it conversationally and never to add facts it did not get.

## OpenRouter Realtime notes

- Endpoint `wss://openrouter.ai/api/alpha/realtime?model=x-ai/grok-voice`,
  auth via the `Authorization: Bearer` header only (never query params).
- Events consumed: `session.updated`, `response.output_audio.delta`,
  `response.output_audio_transcription.delta`,
  `conversation.item.input_audio_transcription.completed`,
  `input_audio_buffer.speech_started`, `response.created/done`,
  `response.function_call_arguments.done`, `openrouter.session.cost`,
  provider `error` events. The function result goes back as
  `conversation.item.create` (`function_call_output`) + `response.create`,
  only once the call's response ended `completed`.
- OpenRouter Realtime is an alpha: endpoint or event schema may change. Grok
  Voice is billed per session minute; the panel shows the reported cost.

## Security

The OpenRouter credential never leaves the server process: it is read from the
Pi Roam provider vault (`Secrets.get`) at call start, used only in the upstream
handshake headers, and never sent to the browser, logs, or plugin settings.
Failure messages are sanitized — upstream authorization and provider errors are
reported as generic relay errors. The brain is reached as the server only, and
only after the signed-in person's Send on the chosen session was confirmed; the
session id itself comes from the page's composer, never from a request body.

## Development

```sh
npm install                     # from the monorepo root
npm run check -w junctionai-realtime-voice
npm test  -w junctionai-realtime-voice
```

Checks run TypeScript, Biome (warnings are errors), and `pi-roam plugin check`.
Tests cover the PCM conversion helpers, the relay frame policy, the brain
call's question parsing and answer lookup, and the panel's plain-text
rendering. Deploy to a Pi by installing the plugin folder into the Pi's plugin
root and running `pi-roam apply` (or restarting the Pi).

Do not commit until the stage acceptance check passes: a signed-in stage
browser starts a call from a session's composer, speaks, hears Grok reply, asks
something that needs the agent (for example "How many MCP servers are
connected to you?") and hears the agent's answer, sees transcripts, mutes and
unmutes, and ends the call — with no stuck server session and no credential in
the browser bundle or DevTools.
