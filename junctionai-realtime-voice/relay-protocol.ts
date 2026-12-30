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
