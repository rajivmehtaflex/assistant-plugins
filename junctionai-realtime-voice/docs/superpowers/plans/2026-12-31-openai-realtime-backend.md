# OpenAI Realtime Backend Implementation Plan

> **Superseded on the `oss-realtime-backend` branch:** the direct OpenAI upstream, the `OPENAI_*` variables, and the
> OpenAI price calculation are gone. The plugin now defaults to the self-hosted endpoint with `REALTIME_PROXY_TOKEN`
> (override: `REALTIME_UPSTREAM_URL`) and shows token usage only. See `README.md`; the protocol adapter below is the
> one still in use.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox syntax for tracking.

**Goal:** Replace the Gemini Live upstream with the OpenAI Realtime WebSocket API using gpt-realtime-2.1-mini, while preserving Pi Roam voice relay behavior and Pi-agent handoff.

**Architecture:** The browser continues to capture and play 24 kHz PCM16 audio through the existing authenticated Pi Roam relay. The server owns the upstream WebSocket, credentials, provider protocol translation, VAD, usage accounting, and Pi-agent tool bridge. A full WebSocket URL override allows the same relay to connect to a later OpenAI-compatible playbook server.

**Tech Stack:** TypeScript, Node.js WebSocket client, Pi Roam plugin APIs, and the existing node:test suite.

**Spec:** User requirements in this conversation and the attached playbook at /home/codespace/.codex/attachments/2742ec33-2f3f-4acb-ab1a-be97cd929b84/realtime_voice_agent_coding_playbook.md. The official protocol and price references are the [Realtime conversations guide](https://developers.openai.com/api/docs/guides/realtime-conversations), [Realtime client events reference](https://developers.openai.com/api/reference/resources/realtime/client-events), [gpt-realtime-2.1-mini model page](https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini), and [API pricing](https://developers.openai.com/api/docs/pricing).

## Global Constraints

- Use gpt-realtime-2.1-mini as the direct OpenAI default.
- Select the direct OpenAI model in the WebSocket URL query. Use session.update for session settings; do not rely on it to change the model after connection.
- OPENAI_API_KEY is used only for the official OpenAI endpoint and stays on the Pi Roam server.
- OPENAI_REALTIME_URL is an optional full WebSocket URL override. A custom endpoint uses OPENAI_REALTIME_PROXY_TOKEN as its bearer credential; do not send OPENAI_API_KEY to a custom endpoint.
- Do not configure gpt-transcribe or expose caller transcription in the UI. The realtime model handles caller audio natively. Do not require caller-transcription events from a custom endpoint.
- Keep assistant transcript display through the Realtime output-audio transcript events when the upstream provides them.
- Keep 24 kHz PCM16 audio, server VAD, the current Pi Roam relay authentication, and the existing Pi-agent Send-access check.
- Keep the Pi-agent handoff as a server-side function tool. The browser never sends tool calls or upstream session configuration directly.
- Calculate direct OpenAI usage from response usage details. Do not include a transcription charge or Pi-agent model costs. Do not apply OpenAI prices to a custom endpoint; show custom cost only when that endpoint supplies usage with an agreed price basis.
- Current direct OpenAI rates for gpt-realtime-2.1-mini are audio input $10.00 per million tokens, cached audio input $0.30, audio output $20.00, text input $0.60, cached text input $0.06, and text output $2.40. Recheck the official pricing page during implementation.

## Feasibility Gates

Do these checks before spending time on UI polish or assuming the playbook server will be a drop-in backend:

1. **OpenAI access:** Verify a short server-side WebSocket connection can open a gpt-realtime-2.1-mini session and receive session.created. The official model page lists the Free tier as unsupported, so a valid key alone does not prove that the project can use this model.
2. **OpenAI protocol:** Verify session.update is accepted, a short 24 kHz PCM16 audio turn receives response audio, and a Pi-agent function call can complete. This validates the plugin's direct-provider foundation.
3. **Playbook contract:** Before pointing the plugin at the future server, verify that it implements the plugin's exact tool-call and interruption events. The playbook describes audio and VAD, but does not spell out the standard function_call_output round trip or conversation.item.truncate event. A general claim of OpenAI compatibility is not enough to prove those paths.
4. **Remote auth and latency:** The playbook says the server has no built-in authentication by default and expects an authenticated TLS reverse proxy. Confirm Cloudflare forwards the bearer header to that check, then measure a full voice turn on the deployed CPU pipeline. Passing the hosted OpenAI test does not measure the self-hosted pipeline's latency.

The custom server may omit caller-transcription events. Its assistant transcript display needs standard response.output_audio_transcript events; its custom cost must stay unavailable unless the service exposes compatible usage and an explicit price basis.

## Review Focus

- Invalid, oversized, or unexpected browser frames must remain rejected at the relay boundary; cover this in the relay protocol tests.
- Invalid or unknown upstream events and missing usage fields must not break a call or produce a false cost; cover this in the OpenAI protocol and usage tests.
- A custom endpoint must never receive the OpenAI key and must fail clearly when its proxy token is missing; cover both provider-config paths.
- Barge-in can happen before output finishes or after only part of a chunk has played; test that truncation reports only played audio and safely handles absent item IDs.
- Malformed or denied Pi-agent calls and late tool replies must preserve the current access check and call cleanup; cover allowed, denied, and canceled handoffs.

---

### Task 1: Add the OpenAI Realtime protocol adapter

**Files:**
- Create: openai-protocol.ts
- Modify: test/realtime-voice.test.ts
- Delete after cutover: gemini-protocol.ts

**Interfaces:**
- Produces buildSessionUpdate, buildAudioInputAppend, buildFunctionCallOutput, buildResponseCreate, buildTruncateItem, and parseOpenAIServerMessage.
- The parser returns typed actions for session readiness, audio chunks, assistant transcript delta/completion, speech-started, completed function calls, response usage, cancellation, and errors.
- No input-transcript action is required.

- [ ] Write test OpenAI session update sets realtime audio without input transcription. Assert 24 kHz PCM input/output, server VAD with interrupt_response enabled, audio output, instructions, and conditional Pi-agent tool declaration. Assert the update does not try to change the connected model.
- [ ] Write test OpenAI parser maps assistant audio, assistant transcript, speech-started, tool-call, usage, and error events. Assert malformed JSON and unknown event types produce no action.
- [ ] Write test OpenAI builders create audio append, function-call output, response.create, and conversation.item.truncate events with their required fields.
- [ ] Run npm test. Expected: the new OpenAI adapter tests fail because its exports do not exist yet.
- [ ] Implement the typed OpenAI builders and parser in openai-protocol.ts; remove the Gemini protocol imports and expectations from the test file.
- [ ] Run npm test. Expected: all existing audio and relay tests plus the new OpenAI protocol tests pass.

### Task 2: Resolve upstream endpoint and credentials on the server

**Files:**
- Create: realtime-config.ts
- Modify: server.ts
- Modify: test/realtime-voice.test.ts

**Interfaces:**
- Produces resolveRealtimeTarget(env), returning the selected mode, full WebSocket URL, and bearer credential without exposing credentials to browser code.
- Direct mode is selected when OPENAI_REALTIME_URL is unset and requires OPENAI_API_KEY.
- Custom mode is selected when OPENAI_REALTIME_URL is set and requires OPENAI_REALTIME_PROXY_TOKEN.

- [ ] Write test direct mode uses OPENAI_API_KEY and custom mode uses only OPENAI_REALTIME_PROXY_TOKEN. Assert the default URL includes the gpt-realtime-2.1-mini model query, plus full custom URL, missing credentials, and invalid URL rejection.
- [ ] Run npm test. Expected: the new target-resolution tests fail because resolveRealtimeTarget does not exist yet.
- [ ] Implement resolveRealtimeTarget in realtime-config.ts and use it in server.ts to construct the upstream WebSocket with a server-side bearer credential.
- [ ] Remove the Google-provider secret lookup and Gemini model/URL configuration from the voice server.
- [ ] Run npm test. Expected: the new target-resolution tests pass and the existing relay tests remain green.
- [ ] Add or update a token-route test to assert it returns only the authenticated Pi Roam relay URL, never the upstream URL or bearer credential.

### Task 3: Connect the relay to OpenAI and preserve the Pi-agent bridge

**Files:**
- Modify: server.ts
- Modify: relay-protocol.ts
- Modify: test/realtime-voice.test.ts

**Interfaces:**
- The existing browser relay events remain stable for audio and status. Server-generated relay events carry assistant audio item ID/content index, assistant transcript updates, speech-started, turn completion, cost, and errors.
- A validated browser playback-progress event supplies the server with the assistant item ID and the amount of audio actually played for interruption truncation.

- [ ] Write relay tests for accepted audio append frames, rejected provider-control frames, valid playback progress, and invalid or stale playback progress.
- [ ] Run npm test. Expected: the new playback-progress tests fail until the browser-to-server event is added.
- [ ] Implement the playback-progress relay event. Track output item ID, content index, and scheduled playback duration in web.tsx; report only the played duration when speech-started interrupts playback.
- [ ] Implement the OpenAI session lifecycle: wait for session.created, send session.update after the existing Send-access check, and report relay.ready only after session.updated. Surface setup errors as relay.error.
- [ ] Implement audio and interruption handling. With server VAD interrupt_response enabled, immediately stop browser playback and send conversation.item.truncate for only the played duration; rely on the server's cancelled response.done instead of redundantly sending response.cancel. Send response.cancel only for a deliberate client-side interruption when automatic interruption is disabled.
- [ ] Route completed askPiAgent calls through existing brain logic. Return conversation.item.create with an item of type function_call_output, the original call_id, and a JSON-string output, then send response.create. Preserve no-brain, unreadable-answer, access-denied, and cancellation behavior.
- [ ] Add or update relay tests for allowed/denied Pi-agent handoff, tool cancellation, speech-started, and safe truncation.
- [ ] Run npm test. Expected: the new relay and tool-flow tests pass without changing existing brain behavior.

### Task 4: Show assistant transcript and usage-based cost

**Files:**
- Create: realtime-usage.ts
- Modify: web.tsx
- Modify: server.ts
- Modify: test/realtime-voice.test.ts

**Interfaces:**
- The UI displays assistant transcript text from output-audio transcript events; it does not render caller transcript text.
- The server emits an accumulated estimated cost based on OpenAI response usage. Custom endpoint cost is unavailable unless the endpoint returns compatible usage with a configured price basis.

- [ ] Create realtime-usage.ts and write test usage estimate applies gpt-realtime-2.1-mini text/audio rates, cached rates, and accumulates multiple responses. Assert missing or invalid usage returns unavailable rather than a false zero-cost estimate.
- [ ] Run npm test. Expected: the new usage tests fail because the estimator does not exist yet.
- [ ] Implement estimateOpenAIUsageCost in realtime-usage.ts and parse response.done usage in server.ts.
- [ ] Wire assistant transcript deltas/completion into web.tsx; remove caller transcript display and caller-transcription relay handling.
- [ ] Update the cost label to say estimate. For custom endpoints, show unavailable unless compatible usage and an explicit price basis are configured.
- [ ] Run npm test. Expected: usage, transcript protocol, and existing UI-adjacent tests pass.

### Task 5: Document configuration and verify both connection modes

**Files:**
- Modify: README.md
- Verify: test/realtime-voice.test.ts and the plugin check

- [ ] Document direct OpenAI and custom proxy environment variables in README.md, including that credentials stay server-side.
- [ ] Document that gpt-transcribe and caller captions are out of scope. The playbook may retain TinyASR internally without emitting caller-transcript events.
- [ ] Document the custom endpoint contract: 24 kHz PCM16, session.update, server VAD, response audio, assistant output transcript events for transcript UI, function calls, cancellation/truncation, and compatible usage plus explicit pricing for cost display.
- [ ] Run npm test and npm run check. Expected: both pass on the implementation branch.
- [ ] Hand the working plugin to the user for the hosted OpenAI smoke test: audio in/out, assistant transcript, usage estimate, barge-in, and allowed/denied Pi-agent handoff.
- [ ] When the playbook server is available, smoke-test the same relay against its Cloudflare WebSocket URL and proxy bearer token. Caller-transcript events are optional; custom cost stays unavailable unless compatible usage and pricing are provided.
