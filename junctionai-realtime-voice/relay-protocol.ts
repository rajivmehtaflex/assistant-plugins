/**
 * Browser → upstream relay policy for the realtime voice socket.
 *
 * The browser sends microphone audio appends, and may open the call with one
 * `relay.start` frame naming the session whose agent is the brain (consumed
 * by the server, never forwarded). Everything else — session setup, tool
 * calls, response creation, commits — is owned by the server side, so any
 * other event type from the browser is a protocol violation and the relay
 * rejects it instead of forwarding.
 */

export const MAX_CLIENT_FRAME_BYTES = 256 * 1024;
export const MAX_AUDIO_FIELD_CHARS = 400_000;
export const MAX_SESSION_ID_CHARS = 200;

const AUDIO_APPEND_TYPE = "input_audio_buffer.append";
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/** The browser only receives its short-lived Pi Roam relay URL. */
export function buildRelayTokenResponse(url: string) {
	return { kind: "json" as const, value: { url } };
}

export type StartFrameCheck =
	| { ok: true; session: string | null }
	| { ok: false; reason: string };

/** The call's first frame: `relay.start`, with the brain session or without one. */
export function validateStartFrame(raw: string): StartFrameCheck {
	if (raw.length > 1024) return { ok: false, reason: "frame too large" };
	let event: { type?: unknown; session?: unknown };
	try {
		event = JSON.parse(raw) as { type?: unknown; session?: unknown };
	} catch {
		return { ok: false, reason: "frame is not JSON" };
	}
	if (!event || typeof event !== "object" || event.type !== "relay.start")
		return { ok: false, reason: "unsupported event type" };
	if (event.session === undefined) return { ok: true, session: null };
	if (typeof event.session !== "string") {
		return { ok: false, reason: "session is not a string" };
	}
	if (event.session.length > MAX_SESSION_ID_CHARS) {
		return { ok: false, reason: "session id too long" };
	}
	if (!SESSION_ID_PATTERN.test(event.session)) {
		return { ok: false, reason: "session id has unsupported characters" };
	}
	return { ok: true, session: event.session };
}

export type ClientFrameCheck =
	| { ok: true; audio: string }
	| { ok: false; reason: string };

export type PlaybackProgressTarget = {
	readonly itemId: string;
	readonly contentIndex: number;
	readonly maxPlayedMs: number;
};

export type PlaybackProgressCheck =
	| {
			ok: true;
			itemId: string;
			contentIndex: number;
			playedMs: number;
	  }
	| { ok: false; reason: string };

/** Validates a browser report against the current server-issued audio item. */
export function validatePlaybackProgress(
	raw: string,
	target: PlaybackProgressTarget | undefined,
): PlaybackProgressCheck {
	let event: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return { ok: false, reason: "frame is not an object" };
		}
		event = parsed as Record<string, unknown>;
	} catch {
		return { ok: false, reason: "frame is not JSON" };
	}
	if (event.type !== "relay.playback_progress")
		return { ok: false, reason: "unsupported event type" };
	if (raw.length > 1024) return { ok: false, reason: "frame too large" };
	if (
		typeof event.item_id !== "string" ||
		event.item_id.length === 0 ||
		event.item_id.trim().length === 0 ||
		event.item_id.length > 200 ||
		!Number.isInteger(event.content_index) ||
		typeof event.content_index !== "number" ||
		event.content_index < 0 ||
		typeof event.played_ms !== "number" ||
		!Number.isFinite(event.played_ms) ||
		event.played_ms < 0
	) {
		return { ok: false, reason: "invalid playback progress" };
	}
	if (
		target === undefined ||
		event.item_id !== target.itemId ||
		event.content_index !== target.contentIndex
	) {
		return { ok: false, reason: "stale playback progress" };
	}
	if (event.played_ms > target.maxPlayedMs)
		return { ok: false, reason: "played duration exceeds audio item" };
	return {
		ok: true,
		itemId: event.item_id,
		contentIndex: event.content_index,
		playedMs: event.played_ms,
	};
}

export function validateClientFrame(raw: string): ClientFrameCheck {
	if (raw.length > MAX_CLIENT_FRAME_BYTES)
		return { ok: false, reason: "frame too large" };
	let event: { type?: unknown; audio?: unknown };
	try {
		event = JSON.parse(raw) as { type?: unknown; audio?: unknown };
	} catch {
		return { ok: false, reason: "frame is not JSON" };
	}
	if (!event || typeof event !== "object" || event.type !== AUDIO_APPEND_TYPE) {
		return { ok: false, reason: "unsupported event type" };
	}
	if (typeof event.audio !== "string" || event.audio.length === 0) {
		return { ok: false, reason: "missing audio payload" };
	}
	if (event.audio.length > MAX_AUDIO_FIELD_CHARS)
		return { ok: false, reason: "audio payload too large" };
	if (!BASE64_PATTERN.test(event.audio))
		return { ok: false, reason: "audio payload is not base64" };
	return { ok: true, audio: event.audio };
}
