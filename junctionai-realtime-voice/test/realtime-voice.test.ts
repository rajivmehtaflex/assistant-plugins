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
	buildAudioInputFrame,
	buildSetupFrame,
	buildToolResponseFrame,
	GEMINI_LIVE_MODEL,
	parseGeminiServerMessage,
} from "../gemini-protocol.ts";
import { validateClientFrame, validateStartFrame } from "../relay-protocol.ts";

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

it("gemini setup, audio input, and tool response builders match BidiGenerateContent", () => {
	const withBrain = buildSetupFrame({
		brain: true,
		instructionsText: "hi",
		toolDeclaration: askPiAgentDeclaration(),
	}) as { setup: Record<string, unknown> };
	assert.equal(withBrain.setup.model, GEMINI_LIVE_MODEL);
	assert.ok(Array.isArray(withBrain.setup.tools));

	const withoutBrain = buildSetupFrame({
		brain: false,
		instructionsText: "hi",
		toolDeclaration: askPiAgentDeclaration(),
	}) as { setup: Record<string, unknown> };
	assert.equal(withoutBrain.setup.tools, undefined);

	assert.deepEqual(buildAudioInputFrame("AQID"), {
		realtimeInput: {
			audio: { mimeType: "audio/pcm;rate=24000", data: "AQID" },
		},
	});

	assert.deepEqual(buildToolResponseFrame("call-1", ASK_PI_AGENT, "done"), {
		toolResponse: {
			functionResponses: [
				{ id: "call-1", name: ASK_PI_AGENT, response: { answer: "done" } },
			],
		},
	});
});

it("gemini server message parser translates setup, audio, transcripts, barge-in, and tool calls", () => {
	assert.deepEqual(parseGeminiServerMessage('{"setupComplete":{}}'), [
		{ kind: "ready" },
	]);
	assert.deepEqual(
		parseGeminiServerMessage(
			JSON.stringify({
				serverContent: {
					interrupted: true,
					inputTranscription: { text: " hello " },
					modelTurn: {
						parts: [
							{
								inlineData: { mimeType: "audio/pcm;rate=24000", data: "AA==" },
							},
						],
					},
					outputTranscription: { text: "Hi there" },
					turnComplete: true,
				},
			}),
		),
		[
			{ kind: "interrupted" },
			{ kind: "input_transcript", text: "hello" },
			{ kind: "audio", data: "AA==" },
			{ kind: "output_transcript", text: "Hi there" },
			{ kind: "turn_complete" },
		],
	);
	assert.deepEqual(
		parseGeminiServerMessage(
			JSON.stringify({
				toolCall: {
					functionCalls: [
						{ id: "c1", name: ASK_PI_AGENT, args: { question: "who am i" } },
					],
				},
				toolCallCancellation: { ids: ["c0"] },
			}),
		),
		[
			{
				kind: "tool_call",
				calls: [
					{ id: "c1", name: ASK_PI_AGENT, args: { question: "who am i" } },
				],
			},
			{ kind: "tool_cancel", ids: ["c0"] },
		],
	);
	assert.deepEqual(parseGeminiServerMessage("not json"), []);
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
