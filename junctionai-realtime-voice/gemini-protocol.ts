/**
 * Pure protocol helpers for Google Gemini Live (`BidiGenerateContent` v1beta).
 *
 * The browser keeps speaking the relay's lightweight internal JSON events
 * (`session.updated`, `response.output_audio.delta`, `input_audio_buffer.speech_started`,
 * transcripts, and `relay.brain`). This module owns the translation to and from
 * Gemini's WebSocket schema so `server.ts` stays thin and every message shape is
 * unit-testable without a network connection.
 */

export const GEMINI_LIVE_URL =
	"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const GEMINI_LIVE_MODEL = "models/gemini-live-1";
export const INPUT_AUDIO_MIME_TYPE = "audio/pcm;rate=24000";

export interface GeminiFunctionDeclaration {
	name: string;
	description: string;
	parameters: {
		type: "OBJECT";
		properties: Record<
			string,
			{
				type: "STRING";
				description: string;
			}
		>;
		required: string[];
	};
}

export function buildSetupFrame(options: {
	model?: string;
	brain: boolean;
	instructionsText: string;
	toolDeclaration: GeminiFunctionDeclaration;
}): Record<string, unknown> {
	return {
		setup: {
			model: options.model ?? GEMINI_LIVE_MODEL,
			generationConfig: {
				responseModalities: ["AUDIO"],
			},
			systemInstruction: {
				parts: [{ text: options.instructionsText }],
			},
			...(options.brain
				? {
						tools: [
							{
								functionDeclarations: [options.toolDeclaration],
							},
						],
					}
				: {}),
			inputAudioTranscription: {},
			outputAudioTranscription: {},
		},
	};
}

export function buildAudioInputFrame(
	base64Pcm16: string,
	mimeType: string = INPUT_AUDIO_MIME_TYPE,
): Record<string, unknown> {
	return {
		realtimeInput: {
			audio: {
				mimeType,
				data: base64Pcm16,
			},
		},
	};
}

export function buildToolResponseFrame(
	id: string,
	name: string,
	answer: string,
): Record<string, unknown> {
	return {
		toolResponse: {
			functionResponses: [
				{
					id,
					name,
					response: { answer },
				},
			],
		},
	};
}

export interface GeminiToolCallItem {
	id: string;
	name: string;
	args: unknown;
}

export type GeminiServerAction =
	| { kind: "ready" }
	| { kind: "audio"; data: string }
	| { kind: "input_transcript"; text: string }
	| { kind: "output_transcript"; text: string }
	| { kind: "interrupted" }
	| { kind: "turn_complete" }
	| { kind: "tool_call"; calls: GeminiToolCallItem[] }
	| { kind: "tool_cancel"; ids: string[] }
	| { kind: "error"; message: string };

interface RawGeminiMessage {
	setupComplete?: unknown;
	error?: { message?: unknown } | null;
	serverContent?: {
		interrupted?: unknown;
		turnComplete?: unknown;
		inputTranscription?: { text?: unknown } | null;
		outputTranscription?: { text?: unknown } | null;
		modelTurn?: {
			parts?: Array<{
				inlineData?: { mimeType?: unknown; data?: unknown } | null;
			}> | null;
		} | null;
	} | null;
	toolCall?: {
		functionCalls?: Array<{
			id?: unknown;
			name?: unknown;
			args?: unknown;
		}> | null;
	} | null;
	toolCallCancellation?: {
		ids?: unknown;
	} | null;
}

/**
 * Parses one JSON frame from Gemini `BidiGenerateContent` into ordered actions.
 * Malformed JSON or unrecognized metadata frames produce an empty array so the
 * relay safely ignores them.
 */
export function parseGeminiServerMessage(raw: string): GeminiServerAction[] {
	let message: RawGeminiMessage;
	try {
		message = JSON.parse(raw) as RawGeminiMessage;
	} catch {
		return [];
	}
	if (!message || typeof message !== "object") return [];

	const actions: GeminiServerAction[] = [];

	if (message.error && typeof message.error === "object") {
		const msg =
			typeof message.error.message === "string"
				? message.error.message
				: "Gemini Live reported an error.";
		actions.push({ kind: "error", message: msg });
		return actions;
	}

	if ("setupComplete" in message && message.setupComplete !== undefined) {
		actions.push({ kind: "ready" });
	}

	const sc = message.serverContent;
	if (sc && typeof sc === "object") {
		if (sc.interrupted === true) {
			actions.push({ kind: "interrupted" });
		}
		if (
			sc.inputTranscription &&
			typeof sc.inputTranscription.text === "string" &&
			sc.inputTranscription.text.trim()
		) {
			actions.push({
				kind: "input_transcript",
				text: sc.inputTranscription.text.trim(),
			});
		}
		const parts = sc.modelTurn?.parts;
		if (Array.isArray(parts)) {
			for (const part of parts) {
				const inline = part?.inlineData;
				if (
					inline &&
					typeof inline.mimeType === "string" &&
					inline.mimeType.startsWith("audio/pcm") &&
					typeof inline.data === "string" &&
					inline.data.length > 0
				) {
					actions.push({ kind: "audio", data: inline.data });
				}
			}
		}
		if (
			sc.outputTranscription &&
			typeof sc.outputTranscription.text === "string" &&
			sc.outputTranscription.text.length > 0
		) {
			actions.push({
				kind: "output_transcript",
				text: sc.outputTranscription.text,
			});
		}
		if (sc.turnComplete === true) {
			actions.push({ kind: "turn_complete" });
		}
	}

	const fnCalls = message.toolCall?.functionCalls;
	if (Array.isArray(fnCalls)) {
		const calls: GeminiToolCallItem[] = [];
		for (const call of fnCalls) {
			if (typeof call?.id === "string" && typeof call?.name === "string") {
				calls.push({ id: call.id, name: call.name, args: call.args });
			}
		}
		if (calls.length > 0) actions.push({ kind: "tool_call", calls });
	}

	const cancelIds = message.toolCallCancellation?.ids;
	if (Array.isArray(cancelIds)) {
		const ids = cancelIds.filter((id): id is string => typeof id === "string");
		if (ids.length > 0) actions.push({ kind: "tool_cancel", ids });
	}

	return actions;
}
