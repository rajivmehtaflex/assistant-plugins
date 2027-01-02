/**
 * Pure protocol helpers for the OpenAI-compatible Realtime WebSocket protocol,
 * as the self-hosted upstream speaks it (the same GA event names and fields).
 *
 * The browser continues to speak the relay's internal events. This module
 * translates between those events and the upstream wire format so the server
 * relay can remain testable without a network connection.
 */

const AUDIO_RATE = 24_000;

export interface FunctionDeclaration {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

export interface OpenAISessionUpdate {
	type: "session.update";
	session: {
		type: "realtime";
		instructions: string;
		output_modalities: ["audio"];
		audio: {
			input: {
				format: { type: "audio/pcm"; rate: 24_000 };
				turn_detection: {
					type: "server_vad";
					create_response: true;
					interrupt_response: true;
				};
			};
			output: {
				format: { type: "audio/pcm"; rate: 24_000 };
				voice: "marin";
			};
		};
		tools?: Array<{
			type: "function";
			name: string;
			description: string;
			parameters: Record<string, unknown>;
		}>;
		tool_choice?: "auto";
	};
}

export type OpenAIServerAction =
	| { kind: "session_created" }
	| { kind: "ready" }
	| {
			kind: "audio";
			itemId: string;
			contentIndex: number;
			responseId: string;
			data: string;
	  }
	| { kind: "assistant_transcript_delta"; itemId: string; text: string }
	| { kind: "assistant_transcript_done"; itemId: string; text: string }
	| { kind: "speech_started" }
	| {
			kind: "tool_call";
			id: string;
			responseId: string;
			name: string;
			arguments: string;
	  }
	| {
			kind: "response_done";
			responseId: string;
			status: string;
			usage: Record<string, unknown> | null;
	  }
	| { kind: "error"; message: string };

export function shouldProcessOpenAIServerAction(
	configured: boolean,
	action: OpenAIServerAction,
): boolean {
	return (
		configured ||
		action.kind === "session_created" ||
		action.kind === "ready" ||
		action.kind === "error"
	);
}

export function shouldAcceptOpenAISessionReady(state: {
	sessionCreated: boolean;
	sessionUpdateSent: boolean;
	configured: boolean;
}): boolean {
	return state.sessionCreated && state.sessionUpdateSent && !state.configured;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asIndex(value: unknown): number {
	return Number.isInteger(value) && typeof value === "number" && value >= 0
		? value
		: 0;
}

function openAISchema(value: unknown): unknown {
	if (!isRecord(value)) return value;
	const schema: JsonRecord = { ...value };
	if (schema.type === "OBJECT") schema.type = "object";
	if (schema.type === "STRING") schema.type = "string";
	if (isRecord(schema.properties)) {
		schema.properties = Object.fromEntries(
			Object.entries(schema.properties).map(([name, property]) => [
				name,
				openAISchema(property),
			]),
		);
	}
	return schema;
}

export function buildSessionUpdate(options: {
	brain: boolean;
	instructionsText: string;
	toolDeclaration: FunctionDeclaration;
}): OpenAISessionUpdate {
	const base = {
		type: "realtime" as const,
		instructions: options.instructionsText,
		output_modalities: ["audio"] as ["audio"],
		audio: {
			input: {
				format: { type: "audio/pcm" as const, rate: AUDIO_RATE as 24_000 },
				turn_detection: {
					type: "server_vad" as const,
					create_response: true as const,
					interrupt_response: true as const,
				},
			},
			output: {
				format: { type: "audio/pcm" as const, rate: AUDIO_RATE as 24_000 },
				voice: "marin" as const,
			},
		},
	};
	if (!options.brain) return { type: "session.update", session: base };

	return {
		type: "session.update",
		session: {
			...base,
			tools: [
				{
					type: "function",
					name: options.toolDeclaration.name,
					description: options.toolDeclaration.description,
					parameters: openAISchema(
						options.toolDeclaration.parameters,
					) as Record<string, unknown>,
				},
			],
			tool_choice: "auto",
		},
	};
}

export function buildAudioInputAppend(audio: string): {
	type: "input_audio_buffer.append";
	audio: string;
} {
	return { type: "input_audio_buffer.append", audio };
}

export function buildFunctionCallOutput(
	callId: string,
	output: string | Record<string, unknown>,
): {
	type: "conversation.item.create";
	item: {
		type: "function_call_output";
		call_id: string;
		output: string;
	};
} {
	return {
		type: "conversation.item.create",
		item: {
			type: "function_call_output",
			call_id: callId,
			output: typeof output === "string" ? output : JSON.stringify(output),
		},
	};
}

export function buildResponseCreate(): { type: "response.create" } {
	return { type: "response.create" };
}

export function buildTruncateItem(
	itemId: string,
	contentIndex: number,
	audioEndMs: number,
): {
	type: "conversation.item.truncate";
	item_id: string;
	content_index: number;
	audio_end_ms: number;
} {
	if (!itemId.trim()) throw new Error("item id is required");
	if (!Number.isInteger(contentIndex) || contentIndex < 0)
		throw new Error("content index must be a non-negative integer");
	if (!Number.isFinite(audioEndMs) || audioEndMs < 0)
		throw new Error("audio end time must be a non-negative number");
	return {
		type: "conversation.item.truncate",
		item_id: itemId,
		content_index: contentIndex,
		audio_end_ms: Math.round(audioEndMs),
	};
}

export function parseOpenAIServerMessage(raw: string): OpenAIServerAction[] {
	let event: JsonRecord;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed)) return [];
		event = parsed;
	} catch {
		return [];
	}

	switch (event.type) {
		case "session.created":
			return [{ kind: "session_created" }];
		case "session.updated":
			return [{ kind: "ready" }];
		case "response.output_audio.delta":
			if (
				typeof event.item_id === "string" &&
				typeof event.response_id === "string" &&
				typeof event.delta === "string" &&
				event.delta.length > 0
			) {
				return [
					{
						kind: "audio",
						itemId: event.item_id,
						contentIndex: asIndex(event.content_index),
						responseId: event.response_id,
						data: event.delta,
					},
				];
			}
			return [];
		case "response.output_audio_transcript.delta":
			if (
				typeof event.item_id === "string" &&
				typeof event.delta === "string" &&
				event.delta.length > 0
			) {
				return [
					{
						kind: "assistant_transcript_delta",
						itemId: event.item_id,
						text: event.delta,
					},
				];
			}
			return [];
		case "response.output_audio_transcript.done":
			if (
				typeof event.item_id === "string" &&
				typeof event.transcript === "string"
			) {
				return [
					{
						kind: "assistant_transcript_done",
						itemId: event.item_id,
						text: event.transcript,
					},
				];
			}
			return [];
		case "input_audio_buffer.speech_started":
			return [{ kind: "speech_started" }];
		case "response.function_call_arguments.done":
			if (
				typeof event.call_id === "string" &&
				typeof event.response_id === "string" &&
				typeof event.name === "string" &&
				typeof event.arguments === "string"
			) {
				return [
					{
						kind: "tool_call",
						id: event.call_id,
						responseId: event.response_id,
						name: event.name,
						arguments: event.arguments,
					},
				];
			}
			return [];
		case "response.done":
			if (
				isRecord(event.response) &&
				typeof event.response.id === "string" &&
				typeof event.response.status === "string"
			) {
				return [
					{
						kind: "response_done",
						responseId: event.response.id,
						status: event.response.status,
						usage: isRecord(event.response.usage) ? event.response.usage : null,
					},
				];
			}
			return [];
		case "error":
			if (isRecord(event.error) && typeof event.error.message === "string") {
				return [{ kind: "error", message: event.error.message }];
			}
			return [
				{ kind: "error", message: "The Realtime endpoint reported an error." },
			];
		default:
			return [];
	}
}
