# JunctionAI Realtime Voice

Plugin ID `junctionai.realtimevoice`. This Pi Roam plugin provides real-time speech-to-speech
calls from a composer. It sends 24 kHz PCM16 audio through the authenticated Pi Roam server relay
to OpenAI Realtime by default. The server also routes the model's `ask_pi_agent` function call to
the Pi agent for the session where the call started, after checking that the signed-in person has
Send access.

## Configure the upstream

Set these variables in the **Pi Roam server process environment**, then restart or redeploy that
server. Do not put upstream credentials in browser or plugin settings.

### Official OpenAI endpoint (default)

```sh
OPENAI_API_KEY=your-server-side-openai-api-key
```

With no custom URL, the plugin connects to `gpt-realtime-2.1-mini` at OpenAI's Realtime WebSocket
endpoint. The API key is sent only by the Pi Roam server as the upstream bearer credential. It is
not sent to the browser.

### Custom OpenAI-compatible endpoint

```sh
OPENAI_REALTIME_URL=wss://voice.example.com/v1/realtime?model=your-model
OPENAI_REALTIME_PROXY_TOKEN=your-proxy-bearer-token
```

`OPENAI_REALTIME_URL` is the full `wss://` URL, including any path and query parameters required by
the server. When it is set, the relay uses `OPENAI_REALTIME_PROXY_TOKEN` as the upstream bearer
credential and does not send `OPENAI_API_KEY`. The URL must not contain credentials. The proxy
needs to accept `Authorization: Bearer …` on the WebSocket handshake; configure Cloudflare or the
TLS reverse proxy to forward that header to the service.

Keep the normal Pi Roam sign-in and relay authentication enabled in either mode. The custom proxy
token authenticates only the server-to-server upstream connection; it does not replace Pi Roam
authentication.

## Custom endpoint contract

The relay expects the upstream to implement the following subset of the OpenAI Realtime WebSocket
protocol. A server that only accepts audio and returns audio is not enough for the complete plugin
experience.

- Accept `session.update` after sending `session.created`, then acknowledge it with `session.updated`.
  The requested session uses 24 kHz PCM input and output, audio output, and server VAD with
  `create_response` and `interrupt_response` enabled.
- Accept `input_audio_buffer.append` events carrying base64 PCM16 audio at 24 kHz.
- Return assistant audio with `response.output_audio.delta` events containing `item_id`,
  `content_index`, `response_id`, and base64 audio, then finish the response with `response.done`.
  The plugin plays the audio in the browser.
- For assistant captions, emit `response.output_audio_transcript.delta` and
  `response.output_audio_transcript.done` with the standard `item_id`, `delta` or `transcript`
  fields. The UI displays assistant text only. Caller transcription events are not required.
- Emit `input_audio_buffer.speech_started` when VAD detects caller speech during model playback.
  The plugin stops queued audio and sends `conversation.item.truncate` with the played prefix's
  `item_id`, `content_index`, and `audio_end_ms`. With server VAD interruption enabled, the service
  should cancel the active response and report its completion status through `response.done`.
- When the model requests the Pi agent, emit `response.function_call_arguments.done` with the
  function `name`, `call_id`, `response_id`, and `arguments`. The relay waits for that matching
  response's `response.done` with `status: "completed"` before starting the Pi-agent work. It
  returns a `conversation.item.create` event containing a `function_call_output` item with that
  same `call_id` and a JSON-string `output`, then sends `response.create`. Support function-call
  output and a follow-up response.
- Report setup or runtime failures using the standard Realtime `error` event. Include
  `response.done.response.id` and `response.done.response.status` so cancelled tool calls can be
  discarded safely.

Caller-transcription events are optional and intentionally unused. The plugin does not configure
`gpt-transcribe` and does not show caller captions. A playbook server may use TinyASR internally if
it wants, without changing this contract.

## Usage cost

For the official OpenAI endpoint, the panel shows a **usage-based estimate** accumulated from each
`response.done` usage object. It applies the published `gpt-realtime-2.1-mini` text and audio token
rates, including cached input rates. Incomplete or inconsistent usage is shown as unavailable
rather than as a zero-cost response. It excludes separate transcription charges and any Pi-agent
model costs. OpenAI may change pricing; see the [current API pricing](https://developers.openai.com/api/docs/pricing).

Custom endpoint cost is currently shown as unavailable. The relay does not apply OpenAI rates to a
different service; a custom price configuration and agreed usage format would be needed before it
could calculate that service's cost.

## Development

```sh
npm install                     # from the monorepo root
npm run check -w junctionai-realtime-voice
npm test  -w junctionai-realtime-voice
```

Tests cover audio conversion, relay frame and playback-progress validation, the OpenAI event
adapter, direct and custom credential selection, tool-call cancellation, and usage-cost estimates.
