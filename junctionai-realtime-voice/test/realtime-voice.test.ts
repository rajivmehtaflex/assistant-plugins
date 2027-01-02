import assert from "node:assert/strict";
import { it } from "node:test";
import {
	base64ToPcm16,
	downsampleTo,
	float32ToPcm16,
	pcm16ToBase64,
	pcm16ToFloat32,
} from "../audio.ts";
import {
	ANSWER_NO_BRAIN,
	ASK_PI_AGENT,
	answerAfter,
	askPiAgentDeclaration,
	instructions,
	MAX_QUESTION_CHARS,
	parseQuestion,
	plainText,
	toolOutput,
} from "../brain.ts";
import {
	buildAudioInputAppend,
	buildFunctionCallOutput,
	buildResponseCreate,
	buildSessionUpdate,
	buildTruncateItem,
	parseOpenAIServerMessage,
	shouldAcceptOpenAISessionReady,
	shouldProcessOpenAIServerAction,
} from "../openai-protocol.ts";
import { playedAudioMilliseconds } from "../playback-progress.ts";
import {
	DEFAULT_REALTIME_UPSTREAM_URL,
	resolveRealtimeTarget,
} from "../realtime-config.ts";
import {
	buildUsageEvent,
	RealtimeUsageAccumulator,
	responseTokenUsage,
	sessionUsageFromEvent,
} from "../realtime-usage.ts";
import {
	buildRelayTokenResponse,
	validateClientFrame,
	validatePlaybackProgress,
	validateStartFrame,
} from "../relay-protocol.ts";
import {
	cancelPendingToolCalls,
	consumePendingToolCall,
	markCompletedToolCalls,
} from "../tool-call-gate.ts";

it("downsamples 48 kHz to 24 kHz by averaging sample pairs", () => {
	const input = new Float32Array([0, 1, 0, -1, 0.5, -0.5]);
	const output = downsampleTo(input, 48_000, 24_000);
	assert.equal(output.length, 3);
	assert.ok(Math.abs((output[0] ?? Number.NaN) - 0.5) < 1e-6);
	assert.ok(Math.abs((output[1] ?? Number.NaN) - -0.5) < 1e-6);
	assert.ok(Math.abs((output[2] ?? Number.NaN) - 0) < 1e-6);
});

it("downsample returns the same samples when rates already match", () => {
	const input = new Float32Array([0.1, -0.2]);
	assert.deepEqual(
		Array.from(downsampleTo(input, 24_000, 24_000)),
		Array.from(input),
	);
});

it("float32 to PCM16 clamps and rounds into range", () => {
	const output = float32ToPcm16(new Float32Array([2, -2, 0, 0.5, -0.5]));
	assert.equal(output[0], 0x7fff);
	assert.equal(output[1], -0x7fff);
	assert.equal(output[2], 0);
	assert.equal(output[3], Math.round(0.5 * 0x7fff));
	assert.equal(output[4], Math.round(-0.5 * 0x7fff));
});

it("PCM16 base64 encoding is little-endian and round-trips", () => {
	assert.equal(pcm16ToBase64(new Int16Array([1])), "AQA=");
	assert.equal(pcm16ToBase64(new Int16Array([256])), "AAE=");
	const samples = new Int16Array([0, 1, -1, 0x7fff, -0x8000, 12345, -12345]);
	const decoded = base64ToPcm16(pcm16ToBase64(samples));
	assert.deepEqual(Array.from(decoded), Array.from(samples));
});

it("base64 decoding rejects odd-length byte payloads", () => {
	// "AAAA" decodes to 3 bytes, which cannot be whole 16-bit samples.
	assert.throws(() => base64ToPcm16("AAAA"));
});

it("PCM16 to float32 maps full scale to ±1", () => {
	const output = pcm16ToFloat32(new Int16Array([0x7fff, -0x8000, 0]));
	assert.ok(Math.abs((output[0] ?? Number.NaN) - 1) < 1e-3);
	assert.ok(Math.abs((output[1] ?? Number.NaN) + 1) < 1e-4);
	assert.equal(output[2], 0);
});

it("relay accepts well-formed audio appends", () => {
	const audio = pcm16ToBase64(new Int16Array([100, -100, 200]));
	const check = validateClientFrame(
		JSON.stringify({ type: "input_audio_buffer.append", audio }),
	);
	assert.equal(check.ok, true);
	if (check.ok) assert.equal(check.audio, audio);
});

it("relay rejects non-append events, malformed JSON, and missing audio", () => {
	assert.equal(validateClientFrame('{"type":"response.create"}').ok, false);
	assert.equal(validateClientFrame("not json").ok, false);
	assert.equal(
		validateClientFrame('{"type":"input_audio_buffer.append"}').ok,
		false,
	);
	assert.equal(
		validateClientFrame('{"type":"input_audio_buffer.append","audio":""}').ok,
		false,
	);
});

it("relay rejects oversized frames and non-base64 audio", () => {
	const huge = JSON.stringify({
		type: "input_audio_buffer.append",
		audio: "A".repeat(400_001),
	});
	assert.equal(validateClientFrame(huge).ok, false);
	const bad = JSON.stringify({
		type: "input_audio_buffer.append",
		audio: "not base64!!",
	});
	assert.equal(validateClientFrame(bad).ok, false);
});

it("relay validates playback progress only for the current assistant audio item", () => {
	const expected = { itemId: "item-1", contentIndex: 0, maxPlayedMs: 1_200 };
	assert.deepEqual(
		validatePlaybackProgress(
			JSON.stringify({
				type: "relay.playback_progress",
				item_id: "item-1",
				content_index: 0,
				played_ms: 835,
			}),
			expected,
		),
		{ ok: true, itemId: "item-1", contentIndex: 0, playedMs: 835 },
	);
	assert.equal(
		validatePlaybackProgress(
			JSON.stringify({
				type: "relay.playback_progress",
				item_id: "item-1",
				content_index: 0,
				played_ms: -1,
			}),
			expected,
		).ok,
		false,
	);
	assert.deepEqual(
		validatePlaybackProgress(
			JSON.stringify({
				type: "relay.playback_progress",
				item_id: "stale-item",
				content_index: 0,
				played_ms: 400,
			}),
			expected,
		),
		{ ok: false, reason: "stale playback progress" },
	);
	assert.deepEqual(
		validatePlaybackProgress(
			JSON.stringify({
				type: "relay.playback_progress",
				item_id: "item-1",
				content_index: 0,
				played_ms: 1_300,
			}),
			expected,
		),
		{ ok: false, reason: "played duration exceeds audio item" },
	);
	assert.deepEqual(
		validatePlaybackProgress(
			JSON.stringify({
				type: "relay.playback_progress",
				item_id: "   ",
				content_index: 0,
				played_ms: 10,
			}),
			expected,
		),
		{ ok: false, reason: "invalid playback progress" },
	);

	const micAudio = Buffer.alloc(4_096).toString("base64");
	const micFrame = JSON.stringify({
		type: "input_audio_buffer.append",
		audio: micAudio,
	});
	assert.ok(micFrame.length > 1_024);
	assert.deepEqual(validatePlaybackProgress(micFrame, expected), {
		ok: false,
		reason: "unsupported event type",
	});
	assert.deepEqual(validateClientFrame(micFrame), {
		ok: true,
		audio: micAudio,
	});
});

it("counts actually played chunks across scheduling gaps and skips finished audio", () => {
	const chunks = [
		{ startAt: 0.125, endAt: 0.25 },
		{ startAt: 0.5, endAt: 0.625 },
	];
	assert.equal(playedAudioMilliseconds(chunks, 0.5625, false), 187);
	assert.equal(playedAudioMilliseconds(chunks, 0.25, false), 125);
	assert.equal(playedAudioMilliseconds(chunks, 0.625, true), null);
	assert.equal(playedAudioMilliseconds(chunks, 0.625, false), 250);
});

it("relay token response exposes only the Pi Roam relay URL", () => {
	assert.deepEqual(
		buildRelayTokenResponse(
			"wss://pi.example.test/x/junctionai.realtimevoice/session?pi-roam-token=short-lived",
		),
		{
			kind: "json",
			value: {
				url: "wss://pi.example.test/x/junctionai.realtimevoice/session?pi-roam-token=short-lived",
			},
		},
	);
});

it("relay accepts one start frame, with or without a brain session", () => {
	assert.deepEqual(validateStartFrame('{"type":"relay.start"}'), {
		ok: true,
		session: null,
	});
	const session = "01ABCDEF-1234-7890-abcd-0123456789ef";
	assert.deepEqual(
		validateStartFrame(`{"type":"relay.start","session":"${session}"}`),
		{ ok: true, session },
	);
});

it("relay rejects malformed start frames and unsafe session ids", () => {
	assert.equal(
		validateStartFrame('{"type":"input_audio_buffer.append"}').ok,
		false,
	);
	assert.equal(validateStartFrame("not json").ok, false);
	assert.equal(
		validateStartFrame('{"type":"relay.start","session":42}').ok,
		false,
	);
	assert.equal(
		validateStartFrame(`{"type":"relay.start","session":"${"x".repeat(201)}"}`)
			.ok,
		false,
	);
	assert.equal(
		validateStartFrame('{"type":"relay.start","session":"abc def&hij"}').ok,
		false,
	);
	assert.equal(
		validateStartFrame(`{"type":"relay.start","session":"${"a".repeat(1100)}"}`)
			.ok,
		false,
	);
});

it("brain call arguments accept JSON strings and plain objects", () => {
	assert.equal(
		parseQuestion(JSON.stringify({ question: "  list my MCP servers " })),
		"list my MCP servers",
	);
	assert.equal(
		parseQuestion({ question: "  check git status " }),
		"check git status",
	);
	assert.equal(parseQuestion("not json"), null);
	assert.equal(parseQuestion(JSON.stringify({ question: 7 })), null);
	assert.equal(parseQuestion(JSON.stringify({})), null);
	assert.equal(parseQuestion(JSON.stringify({ question: "   " })), null);
	assert.equal(
		parseQuestion(
			JSON.stringify({ question: "x".repeat(MAX_QUESTION_CHARS + 1) }),
		),
		null,
	);
	assert.equal(parseQuestion(42), null);
});

it("the agent's answer is the first final answer written after the question", () => {
	const me = { kind: "person", person: "p1" };
	const other = { kind: "person", person: "p2" };
	const answers = [
		{ text: "older answer", at: 1000, author: me },
		{ text: "someone else's", at: 3000, author: other },
		{ text: "  mine  ", at: 4000, author: me },
		{ text: "a later one", at: 5000, author: me },
	];
	assert.equal(answerAfter(answers, 2000, "p1"), "mine");
	assert.equal(answerAfter(answers, 4500, "p1"), "a later one");
	assert.equal(answerAfter(answers, 9000, "p1"), null);
	// An answer whose input is further back than the entries read names no author.
	assert.equal(
		answerAfter([{ text: "unmatched", at: 4000, author: null }], 2000, "p1"),
		"unmatched",
	);
	// Thinking only: nothing to speak yet.
	assert.equal(
		answerAfter([{ text: "  ", at: 4000, author: me }], 2000, "p1"),
		null,
	);
});

it("the tool output and the session instructions follow the brain state", () => {
	assert.deepEqual(JSON.parse(toolOutput(ANSWER_NO_BRAIN)), {
		answer: ANSWER_NO_BRAIN,
	});
	const tool = askPiAgentDeclaration();
	assert.equal(tool.name, ASK_PI_AGENT);
	assert.equal(tool.parameters.type, "OBJECT");
	assert.deepEqual(tool.parameters.required, ["question"]);
	assert.ok(instructions(true).includes(ASK_PI_AGENT));
	assert.ok(!instructions(false).includes(ASK_PI_AGENT));
	assert.ok(instructions(false).includes("no access"));
});

it("OpenAI session update configures realtime audio and only exposes the brain tool when authorized", () => {
	const withBrain = buildSessionUpdate({
		brain: true,
		instructionsText: "Speak briefly.",
		toolDeclaration: askPiAgentDeclaration(),
	});
	assert.deepEqual(withBrain, {
		type: "session.update",
		session: {
			type: "realtime",
			instructions: "Speak briefly.",
			output_modalities: ["audio"],
			audio: {
				input: {
					format: { type: "audio/pcm", rate: 24_000 },
					turn_detection: {
						type: "server_vad",
						create_response: true,
						interrupt_response: true,
					},
				},
				output: {
					format: { type: "audio/pcm", rate: 24_000 },
					voice: "marin",
				},
			},
			tools: [
				{
					type: "function",
					name: ASK_PI_AGENT,
					description: askPiAgentDeclaration().description,
					parameters: {
						type: "object",
						properties: {
							question: {
								type: "string",
								description: "The user's request, word for word.",
							},
						},
						required: ["question"],
					},
				},
			],
			tool_choice: "auto",
		},
	});
	assert.equal("model" in withBrain.session, false);

	const withoutBrain = buildSessionUpdate({
		brain: false,
		instructionsText: "Speak briefly.",
		toolDeclaration: askPiAgentDeclaration(),
	});
	assert.equal("tools" in withoutBrain.session, false);
	assert.equal("tool_choice" in withoutBrain.session, false);
});

it("OpenAI server event parser maps audio, assistant transcript, VAD, tool, usage, and errors", () => {
	assert.deepEqual(
		parseOpenAIServerMessage(
			'{"type":"session.created","session":{"type":"realtime"}}',
		),
		[{ kind: "session_created" }],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			'{"type":"session.updated","session":{"type":"realtime"}}',
		),
		[{ kind: "ready" }],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			JSON.stringify({
				type: "response.output_audio.delta",
				item_id: "item-1",
				content_index: 0,
				response_id: "response-1",
				delta: "AQID",
			}),
		),
		[
			{
				kind: "audio",
				itemId: "item-1",
				contentIndex: 0,
				responseId: "response-1",
				data: "AQID",
			},
		],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			JSON.stringify({
				type: "response.output_audio_transcript.delta",
				item_id: "item-1",
				content_index: 0,
				delta: "Hello",
			}),
		),
		[{ kind: "assistant_transcript_delta", itemId: "item-1", text: "Hello" }],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			JSON.stringify({
				type: "response.output_audio_transcript.done",
				item_id: "item-1",
				content_index: 0,
				transcript: "Hello there.",
			}),
		),
		[
			{
				kind: "assistant_transcript_done",
				itemId: "item-1",
				text: "Hello there.",
			},
		],
	);
	assert.deepEqual(
		parseOpenAIServerMessage('{"type":"input_audio_buffer.speech_started"}'),
		[{ kind: "speech_started" }],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			JSON.stringify({
				type: "response.function_call_arguments.done",
				call_id: "call-1",
				response_id: "response-1",
				name: ASK_PI_AGENT,
				arguments: '{"question":"check my session"}',
			}),
		),
		[
			{
				kind: "tool_call",
				id: "call-1",
				responseId: "response-1",
				name: ASK_PI_AGENT,
				arguments: '{"question":"check my session"}',
			},
		],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			JSON.stringify({
				type: "response.function_call_arguments.done",
				call_id: "call-1",
				name: ASK_PI_AGENT,
				arguments: '{"question":"check my session"}',
			}),
		),
		[],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			JSON.stringify({
				type: "response.done",
				response: {
					id: "response-2",
					status: "cancelled",
					usage: { total_tokens: 12 },
				},
			}),
		),
		[
			{
				kind: "response_done",
				responseId: "response-2",
				status: "cancelled",
				usage: { total_tokens: 12 },
			},
		],
	);
	assert.deepEqual(
		parseOpenAIServerMessage(
			JSON.stringify({
				type: "error",
				error: { message: "bad request" },
			}),
		),
		[{ kind: "error", message: "bad request" }],
	);
	assert.deepEqual(parseOpenAIServerMessage("not json"), []);
	assert.deepEqual(parseOpenAIServerMessage('{"type":"future.event"}'), []);
});

it("gates upstream traffic until session configuration is acknowledged", () => {
	const toolCall = {
		kind: "tool_call" as const,
		id: "call-1",
		responseId: "response-1",
		name: ASK_PI_AGENT,
		arguments: '{"question":"hello"}',
	};
	assert.equal(shouldProcessOpenAIServerAction(false, toolCall), false);
	assert.equal(shouldProcessOpenAIServerAction(true, toolCall), true);
	assert.equal(
		shouldAcceptOpenAISessionReady({
			sessionCreated: false,
			sessionUpdateSent: true,
			configured: false,
		}),
		false,
	);
	assert.equal(
		shouldAcceptOpenAISessionReady({
			sessionCreated: true,
			sessionUpdateSent: false,
			configured: false,
		}),
		false,
	);
	assert.equal(
		shouldAcceptOpenAISessionReady({
			sessionCreated: true,
			sessionUpdateSent: true,
			configured: false,
		}),
		true,
	);
	assert.equal(
		shouldAcceptOpenAISessionReady({
			sessionCreated: true,
			sessionUpdateSent: true,
			configured: true,
		}),
		false,
	);
});

it("OpenAI client event builders use the Realtime WebSocket wire shapes", () => {
	assert.deepEqual(buildAudioInputAppend("AQID"), {
		type: "input_audio_buffer.append",
		audio: "AQID",
	});
	assert.deepEqual(buildFunctionCallOutput("call-1", { answer: "done" }), {
		type: "conversation.item.create",
		item: {
			type: "function_call_output",
			call_id: "call-1",
			output: '{"answer":"done"}',
		},
	});
	assert.deepEqual(buildResponseCreate(), { type: "response.create" });
	assert.deepEqual(buildTruncateItem("item-1", 0, 950), {
		type: "conversation.item.truncate",
		item_id: "item-1",
		content_index: 0,
		audio_end_ms: 950,
	});
	assert.throws(() => buildTruncateItem("item-1", 0, -1));
	assert.throws(() => buildTruncateItem("item-1", 0, Number.NaN));
});

it("cancelled Realtime tool calls suppress late Pi-agent replies", () => {
	const pending = new Map([
		["call-1", { responseId: "response-1", question: "first" }],
		["call-2", { responseId: "response-2", question: "second" }],
	]);
	assert.deepEqual(cancelPendingToolCalls(pending, "response-1"), [
		{ responseId: "response-1", question: "first" },
	]);
	assert.equal(consumePendingToolCall(pending, "call-1"), false);
	assert.equal(consumePendingToolCall(pending, "call-2"), true);
	assert.equal(pending.size, 0);
});

it("starts Realtime tool calls only after their matching response completed", () => {
	const pending = new Map([
		["call-1", { responseId: "response-1", started: false }],
		["call-2", { responseId: "response-2", started: false }],
	]);
	assert.deepEqual(markCompletedToolCalls(pending, "response-1"), [
		{ responseId: "response-1", started: true },
	]);
	assert.deepEqual(markCompletedToolCalls(pending, "response-1"), []);
	assert.deepEqual(cancelPendingToolCalls(pending, "response-2"), [
		{ responseId: "response-2", started: false },
	]);
	const cancelled = new Map([
		["call-3", { responseId: "response-3", started: false }],
	]);
	assert.equal(cancelPendingToolCalls(cancelled, "response-3").length, 1);
	assert.deepEqual(markCompletedToolCalls(cancelled, "response-3"), []);
});

it("the deployed endpoint's event shapes parse without a translation layer", () => {
	// Shapes as observed from wss://speak.junctionai.online/v1/realtime.
	const parse = (event: Record<string, unknown>) =>
		parseOpenAIServerMessage(JSON.stringify(event));
	assert.deepEqual(
		parse({
			type: "session.created",
			event_id: "event_1",
			session: {
				type: "realtime",
				audio: {
					input: {
						format: null,
						noise_reduction: null,
						transcription: null,
						turn_detection: null,
					},
					output: { format: null, speed: null, voice: null },
				},
				include: null,
			},
		}),
		[{ kind: "session_created" }],
	);
	assert.deepEqual(
		parse({
			type: "session.updated",
			event_id: "event_2",
			session: {
				type: "realtime",
				audio: {
					input: {
						format: { rate: 24000, type: "audio/pcm" },
						turn_detection: {
							type: "server_vad",
							create_response: true,
							interrupt_response: true,
						},
					},
					output: { voice: "marin" },
				},
			},
		}),
		[{ kind: "ready" }],
	);
	assert.deepEqual(
		parse({
			type: "input_audio_buffer.speech_started",
			event_id: "event_3",
			audio_start_ms: 4908,
			item_id: "item-user",
		}),
		[{ kind: "speech_started" }],
	);
	assert.deepEqual(
		parse({
			type: "response.output_audio.delta",
			event_id: "event_4",
			item_id: "item-assistant",
			output_index: 0,
			content_index: 0,
			response_id: "resp-1",
			delta: "AQID",
		}),
		[
			{
				kind: "audio",
				itemId: "item-assistant",
				contentIndex: 0,
				responseId: "resp-1",
				data: "AQID",
			},
		],
	);
	assert.deepEqual(
		parse({
			type: "response.output_audio_transcript.delta",
			item_id: "item-assistant",
			output_index: 0,
			content_index: 0,
			response_id: "resp-1",
			delta: "That's a famous",
		}),
		[
			{
				kind: "assistant_transcript_delta",
				itemId: "item-assistant",
				text: "That's a famous",
			},
		],
	);
	assert.deepEqual(
		parse({
			type: "response.output_audio_transcript.done",
			item_id: "item-assistant",
			output_index: 0,
			content_index: 0,
			response_id: "resp-1",
			transcript: "That's a famous call to action.",
		}),
		[
			{
				kind: "assistant_transcript_done",
				itemId: "item-assistant",
				text: "That's a famous call to action.",
			},
		],
	);
	const [toolCall] = parse({
		type: "response.function_call_arguments.done",
		event_id: "event_5",
		item_id: "fc-1",
		output_index: 1,
		response_id: "resp-2",
		name: ASK_PI_AGENT,
		call_id: "call-1",
		arguments: '{"question":"what sessions do I have open?"}',
	});
	assert.deepEqual(toolCall, {
		kind: "tool_call",
		id: "call-1",
		responseId: "resp-2",
		name: ASK_PI_AGENT,
		arguments: '{"question":"what sessions do I have open?"}',
	});
	const [done] = parse({
		type: "response.done",
		event_id: "event_6",
		response: {
			id: "resp-2",
			object: "realtime.response",
			status: "completed",
			status_details: null,
			output: [{ type: "message" }, { type: "function_call" }],
			usage: REPORTED_USAGE,
			metadata: { "speech_to_speech.turn_latency": '{"e2e_s":null}' },
		},
	});
	assert.deepEqual(done, {
		kind: "response_done",
		responseId: "resp-2",
		status: "completed",
		usage: REPORTED_USAGE,
	});
	// Caller transcription and lifecycle events are received but intentionally unused.
	assert.deepEqual(
		parse({
			type: "conversation.item.input_audio_transcription.completed",
			item_id: "item-user",
			content_index: 0,
			transcript: "And so my fellow Americans ask...",
			usage: { seconds: 4.192, type: "duration" },
		}),
		[],
	);
	for (const type of [
		"conversation.item.created",
		"input_audio_buffer.committed",
		"input_audio_buffer.speech_stopped",
		"response.created",
		"response.output_item.added",
		"response.content_part.added",
		"response.output_audio.done",
		"response.content_part.done",
		"response.output_item.done",
	])
		assert.deepEqual(parse({ type, response_id: "resp-2", item_id: "x" }), []);
	// An error without a message still surfaces as an error.
	assert.deepEqual(parse({ type: "error", error: { code: "server_error" } }), [
		{ kind: "error", message: "The Realtime endpoint reported an error." },
	]);
});

it("a Pi handoff starts only once its response completed, and a late answer is dropped", () => {
	const [call] = parseOpenAIServerMessage(
		JSON.stringify({
			type: "response.function_call_arguments.done",
			item_id: "fc-1",
			output_index: 1,
			response_id: "resp-1",
			name: ASK_PI_AGENT,
			call_id: "call-1",
			arguments: JSON.stringify({ question: "  list my sessions " }),
		}),
	);
	assert.equal(call?.kind, "tool_call");
	if (call?.kind !== "tool_call") return;
	const pending = new Map([
		[
			call.id,
			{
				id: call.id,
				responseId: call.responseId,
				question: parseQuestion(call.arguments),
				started: false,
			},
		],
	]);
	assert.equal(pending.get(call.id)?.question, "list my sessions");
	// The model may still be speaking: nothing reaches the Pi agent before
	// this call's response.done.
	assert.deepEqual(markCompletedToolCalls(pending, "resp-other"), []);
	assert.equal(pending.get(call.id)?.started, false);
	assert.deepEqual(
		markCompletedToolCalls(pending, "resp-1").map((ready) => ready.id),
		["call-1"],
	);
	// The agent's answer goes back exactly once, under the same call id, and
	// is followed by a new response for the model to speak it.
	assert.equal(consumePendingToolCall(pending, "call-1"), true);
	assert.equal(consumePendingToolCall(pending, "call-1"), false);
	assert.deepEqual(
		buildFunctionCallOutput("call-1", { answer: "two sessions" }),
		{
			type: "conversation.item.create",
			item: {
				type: "function_call_output",
				call_id: "call-1",
				output: '{"answer":"two sessions"}',
			},
		},
	);
	assert.deepEqual(buildResponseCreate(), { type: "response.create" });
});

it("a cancelled response never reaches the Pi agent", () => {
	const [done] = parseOpenAIServerMessage(
		JSON.stringify({
			type: "response.done",
			response: { id: "resp-1", status: "cancelled", usage: null },
		}),
	);
	assert.equal(done?.kind, "response_done");
	if (done?.kind !== "response_done") return;
	const pending = new Map([
		["call-1", { responseId: "resp-1", question: "first", started: false }],
	]);
	if (done.status !== "completed")
		cancelPendingToolCalls(pending, done.responseId);
	assert.equal(pending.size, 0);
	assert.deepEqual(markCompletedToolCalls(pending, "resp-1"), []);
	assert.equal(consumePendingToolCall(pending, "call-1"), false);
});

it("an interruption cancels pending Pi calls and truncates only the played prefix", () => {
	const [started] = parseOpenAIServerMessage(
		JSON.stringify({
			type: "input_audio_buffer.speech_started",
			audio_start_ms: 4908,
			item_id: "item-user",
		}),
	);
	assert.equal(started?.kind, "speech_started");
	// A call whose agent is already working is dropped with the turn, so its
	// late answer cannot be spoken.
	const pending = new Map([
		["call-1", { responseId: "resp-1", question: "first", started: true }],
	]);
	assert.equal(cancelPendingToolCalls(pending).length, 1);
	assert.equal(consumePendingToolCall(pending, "call-1"), false);

	// The relay tracks the assistant audio it sent: 24 kHz PCM16 is 48 bytes a millisecond.
	const [delta] = parseOpenAIServerMessage(
		JSON.stringify({
			type: "response.output_audio.delta",
			item_id: "item-assistant",
			content_index: 0,
			response_id: "resp-1",
			delta: Buffer.alloc(4_800).toString("base64"),
		}),
	);
	assert.equal(delta?.kind, "audio");
	if (delta?.kind !== "audio") return;
	const maxPlayedMs = Buffer.from(delta.data, "base64").byteLength / 48;
	assert.equal(maxPlayedMs, 100);
	const item = {
		itemId: delta.itemId,
		contentIndex: delta.contentIndex,
		maxPlayedMs,
	};
	// The page reports what was actually heard; the relay truncates to that.
	const progress = (played_ms: number, item_id = item.itemId) =>
		validatePlaybackProgress(
			JSON.stringify({
				type: "relay.playback_progress",
				item_id,
				content_index: 0,
				played_ms,
			}),
			item,
		);
	assert.deepEqual(progress(37), {
		ok: true,
		itemId: "item-assistant",
		contentIndex: 0,
		playedMs: 37,
	});
	assert.deepEqual(buildTruncateItem("item-assistant", 0, 37), {
		type: "conversation.item.truncate",
		item_id: "item-assistant",
		content_index: 0,
		audio_end_ms: 37,
	});
	// More than the item holds, or another item's audio, is refused.
	assert.equal(progress(101).ok, false);
	assert.equal(progress(37, "item-older").ok, false);
});

/** A `response.done` usage object in the shape the deployed endpoint sends. */
const REPORTED_USAGE = {
	input_tokens: 333,
	output_tokens: 22,
	total_tokens: 355,
	input_token_details: {
		text_tokens: 333,
		audio_tokens: 0,
		image_tokens: 0,
		cached_tokens: 0,
		cached_tokens_details: { text_tokens: 0, audio_tokens: 0, image_tokens: 0 },
	},
	output_token_details: { text_tokens: 22, audio_tokens: 0 },
};

it("session usage sums the tokens each response reports, without a price", () => {
	assert.deepEqual(responseTokenUsage(REPORTED_USAGE), {
		inputTokens: 333,
		outputTokens: 22,
	});
	const accumulator = new RealtimeUsageAccumulator();
	assert.deepEqual(accumulator.add(REPORTED_USAGE), {
		inputTokens: 333,
		outputTokens: 22,
		responses: 1,
	});
	// `total_tokens` is optional; the parts are what count.
	assert.deepEqual(accumulator.add({ input_tokens: 486, output_tokens: 21 }), {
		inputTokens: 819,
		outputTokens: 43,
		responses: 2,
	});
	// No OpenAI rates remain: usage is tokens, never a dollar amount.
	assert.equal(
		Object.keys(accumulator.add(REPORTED_USAGE) ?? {}).some((key) =>
			/dollar|cost|price/i.test(key),
		),
		false,
	);
});

it("missing or inconsistent usage hides the session usage", () => {
	assert.equal(responseTokenUsage(null), null);
	assert.equal(responseTokenUsage({}), null);
	assert.equal(responseTokenUsage({ input_tokens: 10 }), null);
	assert.equal(
		responseTokenUsage({ input_tokens: 10, output_tokens: -1 }),
		null,
	);
	assert.equal(
		responseTokenUsage({
			input_tokens: 10,
			output_tokens: 5,
			total_tokens: 20,
		}),
		null,
	);
	// Once a response reports none, the session total is withdrawn rather than
	// shown as if nothing had been used.
	const accumulator = new RealtimeUsageAccumulator();
	assert.deepEqual(accumulator.add({ input_tokens: 10, output_tokens: 5 }), {
		inputTokens: 10,
		outputTokens: 5,
		responses: 1,
	});
	assert.equal(accumulator.add(null), null);
	assert.equal(accumulator.add({ input_tokens: 1, output_tokens: 1 }), null);
});

it("the relay shows session usage only while the upstream reports it", () => {
	// As the page receives it: over the socket, then parsed back.
	const overTheSocket = (usage: Parameters<typeof buildUsageEvent>[0]) =>
		sessionUsageFromEvent(JSON.parse(JSON.stringify(buildUsageEvent(usage))));
	// Absent: the event carries no value, so the page shows nothing.
	assert.deepEqual(buildUsageEvent(null), { type: "relay.usage", usage: null });
	assert.equal(overTheSocket(null), null);
	const accumulator = new RealtimeUsageAccumulator();
	const event = buildUsageEvent(accumulator.add(REPORTED_USAGE));
	assert.deepEqual(event, {
		type: "relay.usage",
		usage: { input_tokens: 333, output_tokens: 22, responses: 1 },
	});
	assert.deepEqual(
		overTheSocket(accumulator.add({ input_tokens: 486, output_tokens: 21 })),
		{
			inputTokens: 819,
			outputTokens: 43,
			responses: 2,
		},
	);
	// A later response without usage withdraws the value again.
	assert.equal(overTheSocket(accumulator.add(null)), null);
	// An event the page cannot read shows nothing rather than a wrong value.
	assert.equal(sessionUsageFromEvent(event) !== undefined, true);
	assert.equal(sessionUsageFromEvent({ type: "relay.usage" }), undefined);
	assert.equal(
		sessionUsageFromEvent({
			type: "relay.usage",
			usage: { input_tokens: "333", output_tokens: 22, responses: 1 },
		}),
		undefined,
	);
	assert.equal(
		sessionUsageFromEvent({ type: "relay.ready", usage: null }),
		undefined,
	);
	assert.equal(sessionUsageFromEvent("relay.usage"), undefined);
});

it("the default Realtime target is the self-hosted endpoint with the proxy token", () => {
	assert.equal(
		DEFAULT_REALTIME_UPSTREAM_URL,
		"wss://speak.junctionai.online/v1/realtime",
	);
	assert.deepEqual(
		resolveRealtimeTarget({ REALTIME_PROXY_TOKEN: " proxy-token " }),
		{
			url: DEFAULT_REALTIME_UPSTREAM_URL,
			bearerToken: "proxy-token",
		},
	);
	assert.throws(() => resolveRealtimeTarget({}), /REALTIME_PROXY_TOKEN/);
});

it("the OpenAI API key is no longer a credential for the upstream", () => {
	assert.throws(
		() => resolveRealtimeTarget({ OPENAI_API_KEY: "openai-test-key" }),
		/REALTIME_PROXY_TOKEN/,
	);
	// The retired override names are not read either: the default endpoint is
	// used and only the proxy token is sent.
	assert.deepEqual(
		resolveRealtimeTarget({
			OPENAI_REALTIME_URL: "wss://retired.example.test/v1/realtime",
			OPENAI_REALTIME_PROXY_TOKEN: "retired-token",
			REALTIME_PROXY_TOKEN: "proxy-token",
		}),
		{ url: DEFAULT_REALTIME_UPSTREAM_URL, bearerToken: "proxy-token" },
	);
});

it("REALTIME_UPSTREAM_URL overrides the default upstream", () => {
	const url = "wss://voice.example.test/v1/realtime?model=local-voice";
	assert.deepEqual(
		resolveRealtimeTarget({
			REALTIME_UPSTREAM_URL: ` ${url} `,
			REALTIME_PROXY_TOKEN: "proxy-token",
		}),
		{ url, bearerToken: "proxy-token" },
	);
});

it("the upstream override rejects invalid, plaintext, and credentialed URLs", () => {
	const override = (REALTIME_UPSTREAM_URL: string) => ({
		REALTIME_UPSTREAM_URL,
		REALTIME_PROXY_TOKEN: "proxy-token",
	});
	assert.throws(
		() => resolveRealtimeTarget(override("not a url")),
		/valid WebSocket URL/,
	);
	assert.throws(
		() =>
			resolveRealtimeTarget(override("https://voice.example.test/v1/realtime")),
		/secure WebSocket/,
	);
	assert.throws(
		() =>
			resolveRealtimeTarget(override("ws://voice.example.test/v1/realtime")),
		/secure WebSocket/,
	);
	assert.throws(
		() =>
			resolveRealtimeTarget(
				override("wss://user:secret@voice.example.test/v1/realtime"),
			),
		/must not include credentials/,
	);
});

it("the agent's Markdown reads as plain words in the panel", () => {
	assert.equal(
		plainText("**2 MCP servers** are `connected`"),
		"2 MCP servers are connected",
	);
	assert.equal(
		plainText("## Tools\n- exa\n- youdotcom"),
		"Tools\nexa\nyoudotcom",
	);
	assert.equal(
		plainText("see [docs](https://example.com) now"),
		"see docs now",
	);
	assert.equal(
		plainText("| exa | HTTP |\n| --- | --- |\n| youdotcom | HTTP |"),
		"exa · HTTP\nyoudotcom · HTTP",
	);
	assert.equal(
		plainText("run ```sh\\nnpm test\\n``` please"),
		"run [code] please",
	);
});
