import { defineFacet, PAGE_SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { useMe } from "@earendil-works/pi-roam/v1/web";
import {
	type ComposerButtonProps,
	composerPart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef, useState } from "react";
import {
	base64ToPcm16,
	downsampleTo,
	float32ToPcm16,
	pcm16ToBase64,
	pcm16ToFloat32,
} from "./audio.ts";
import { plainText } from "./brain.ts";

const TOKEN_PATH = "/x/junctionai.realtimevoice/token";
const TARGET_RATE = 24_000;
const CAPTURE_SAMPLES = 4096;
const MAX_LINES = 80;

type CallStatus = "idle" | "connecting" | "connected" | "ended" | "error";

interface TranscriptLine {
	id: number;
	speaker: "caller" | "assistant" | "brain";
	text: string;
}

interface EngineHandlers {
	onStatus(status: CallStatus, detail?: string): void;
	onNotice(text: string): void;
	onCallerLine(text: string): void;
	onAssistantTurn(): void;
	onAssistantDelta(text: string): void;
	onAgentSpeaking(speaking: boolean): void;
	onCost(costDollars: number, durationMs: number): void;
	/** The server answered the call's first frame: whether a Pi agent is behind it. */
	onBrain(brain: boolean, requested: boolean): void;
	/**
	 * The agent is working on Grok's question, has answered it, or the caller cut
	 * the question off (nothing will be spoken for it).
	 */
	onBrainState(state: "working" | "answered" | "dropped", text: string): void;
}

interface CallEngine {
	setMuted(muted: boolean): void;
	stop(): void;
}

interface CallOptions {
	/** The session whose agent is the brain (the composer the call started in). */
	readonly session?: string | undefined;
}

type RelayEvent = { type?: unknown } & Record<string, unknown>;

/**
 * Opens the relay socket the way Pi Roam pages authenticate: the page's
 * sign-in token (kept in this tab's sessionStorage) goes to a plugin route as
 * a bearer header, which answers a short-lived URL token for the socket path —
 * browsers cannot send headers on a WebSocket handshake, and the relay socket
 * echoes no subprotocols, so the URL token is the one supported door.
 */
async function startGrokCall(
	handlers: EngineHandlers,
	options: CallOptions,
): Promise<CallEngine | null> {
	const pageToken = sessionStorage.getItem(PAGE_SIGN_IN_STORAGE) ?? "";
	let socketUrl: string;
	try {
		const response = await fetch(TOKEN_PATH, {
			headers: pageToken ? { Authorization: `Bearer ${pageToken}` } : {},
		});
		if (!response.ok) {
			handlers.onStatus(
				"error",
				response.status === 401 || response.status === 403
					? "Sign in to Pi Roam to use voice."
					: "Could not start the voice session. Try again.",
			);
			return null;
		}
		const answer = (await response.json()) as { url?: unknown };
		if (typeof answer.url !== "string" || !answer.url) {
			handlers.onStatus(
				"error",
				"Could not start the voice session. Try again.",
			);
			return null;
		}
		socketUrl = answer.url.startsWith("http")
			? answer.url.replace(/^http/, "ws")
			: `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${answer.url}`;
	} catch {
		handlers.onStatus("error", "Could not reach the voice service. Try again.");
		return null;
	}

	const socket = new WebSocket(socketUrl);

	let ended = false;
	let torn = false;
	let muted = false;
	let sessionReady = false;
	let assistantTurnOpen = false;

	const audioCtx = new AudioContext();
	void audioCtx.resume();
	let nextPlayAt = 0;
	const activeSources = new Set<AudioBufferSourceNode>();

	let stream: MediaStream | undefined;
	let source: MediaStreamAudioSourceNode | undefined;
	let processor: ScriptProcessorNode | undefined;

	const flushPlayback = () => {
		for (const src of activeSources) {
			try {
				src.stop();
			} catch {
				// already stopped
			}
		}
		activeSources.clear();
		nextPlayAt = 0;
	};

	const teardownAudio = () => {
		if (torn) return;
		torn = true;
		flushPlayback();
		try {
			processor?.disconnect();
		} catch {
			// already disconnected
		}
		try {
			source?.disconnect();
		} catch {
			// already disconnected
		}
		for (const track of stream?.getTracks() ?? []) track.stop();
		void audioCtx.close().catch(() => {
			// context already closed
		});
	};

	const stop = () => {
		if (ended) return;
		ended = true;
		try {
			socket.close(1000, "call ended");
		} catch {
			// socket already closed
		}
		teardownAudio();
	};

	const scheduleChunk = (value: string) => {
		let floats: Float32Array<ArrayBuffer>;
		try {
			floats = pcm16ToFloat32(base64ToPcm16(value));
		} catch {
			return;
		}
		if (floats.length === 0) return;
		const buffer = audioCtx.createBuffer(1, floats.length, TARGET_RATE);
		buffer.copyToChannel(floats, 0);
		const src = audioCtx.createBufferSource();
		src.buffer = buffer;
		src.connect(audioCtx.destination);
		const now = audioCtx.currentTime;
		if (nextPlayAt < now + 0.02) nextPlayAt = now + 0.02;
		src.start(nextPlayAt);
		nextPlayAt += buffer.duration;
		activeSources.add(src);
		src.onended = () => {
			activeSources.delete(src);
		};
	};

	socket.onopen = () => {
		// First frame: which session's agent is the brain behind this call.
		try {
			socket.send(
				JSON.stringify({
					type: "relay.start",
					...(options.session ? { session: options.session } : {}),
				}),
			);
		} catch {
			// socket closing; the close handler finishes the call
		}
		void (async () => {
			try {
				stream = await navigator.mediaDevices.getUserMedia({
					audio: {
						echoCancellation: true,
						noiseSuppression: true,
						autoGainControl: true,
					},
				});
			} catch {
				handlers.onStatus(
					"error",
					"Microphone permission was denied. Allow mic access and start a new call.",
				);
				stop();
				return;
			}
			if (ended) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			source = audioCtx.createMediaStreamSource(stream);
			processor = audioCtx.createScriptProcessor(CAPTURE_SAMPLES, 1, 1);
			processor.onaudioprocess = (event) => {
				if (
					ended ||
					muted ||
					!sessionReady ||
					socket.readyState !== WebSocket.OPEN
				)
					return;
				const raw = event.inputBuffer.getChannelData(0);
				const pcm = downsampleTo(raw, audioCtx.sampleRate, TARGET_RATE);
				if (pcm.length === 0) return;
				const frame = {
					type: "input_audio_buffer.append",
					audio: pcm16ToBase64(float32ToPcm16(pcm)),
				};
				try {
					socket.send(JSON.stringify(frame));
				} catch {
					// socket closing; the close handler finishes the call
				}
			};
			source.connect(processor);
			processor.connect(audioCtx.destination);
		})();
	};

	socket.onmessage = (event) => {
		if (ended || typeof event.data !== "string") return;
		let parsed: RelayEvent;
		try {
			parsed = JSON.parse(event.data) as RelayEvent;
		} catch {
			return;
		}
		switch (parsed.type) {
			case "relay.ready": {
				handlers.onBrain(parsed.brain === true, parsed.requested === true);
				break;
			}
			case "relay.brain": {
				const text =
					typeof parsed.text === "string"
						? parsed.text
						: typeof parsed.question === "string"
							? parsed.question
							: "";
				handlers.onBrainState(
					parsed.state === "answered" ||
						parsed.state === "dropped" ||
						parsed.state === "working"
						? parsed.state
						: "working",
					text,
				);
				break;
			}
			case "session.updated": {
				sessionReady = true;
				handlers.onStatus("connected");
				break;
			}
			case "response.output_audio.delta": {
				if (typeof parsed.delta === "string") {
					handlers.onAgentSpeaking(true);
					scheduleChunk(parsed.delta);
				}
				break;
			}
			case "response.output_audio.done": {
				handlers.onAgentSpeaking(false);
				break;
			}
			case "input_audio_buffer.speech_started": {
				// Caller interrupted: drop any queued reply audio immediately.
				flushPlayback();
				handlers.onAgentSpeaking(false);
				break;
			}
			case "response.created": {
				assistantTurnOpen = true;
				handlers.onAssistantTurn();
				break;
			}
			case "response.output_audio_transcription.delta": {
				if (typeof parsed.delta === "string" && parsed.delta) {
					if (!assistantTurnOpen) {
						assistantTurnOpen = true;
						handlers.onAssistantTurn();
					}
					handlers.onAssistantDelta(parsed.delta);
				}
				break;
			}
			case "response.done": {
				assistantTurnOpen = false;
				handlers.onAgentSpeaking(false);
				break;
			}
			case "conversation.item.input_audio_transcription.completed": {
				if (typeof parsed.transcript === "string" && parsed.transcript.trim()) {
					handlers.onCallerLine(parsed.transcript.trim());
				}
				break;
			}
			case "openrouter.session.cost": {
				const dollars = parsed.cost_dollars;
				const durationMs = parsed.duration_ms;
				if (typeof dollars === "number" && typeof durationMs === "number")
					handlers.onCost(dollars, durationMs);
				break;
			}
			case "relay.error": {
				const message =
					typeof parsed.message === "string"
						? parsed.message
						: "The voice relay reported an error.";
				handlers.onStatus("error", message);
				stop();
				break;
			}
			case "error": {
				const detail = parsed.error;
				const message =
					detail &&
					typeof detail === "object" &&
					typeof (detail as Record<string, unknown>).message === "string"
						? ((detail as Record<string, string>).message as string)
						: "";
				if (!sessionReady) {
					handlers.onStatus(
						"error",
						message || "The voice session was rejected.",
					);
					stop();
				} else {
					handlers.onNotice(
						message
							? `Voice error: ${message}`
							: "The voice provider reported an error.",
					);
				}
				break;
			}
			default:
				break;
		}
	};

	socket.onclose = () => {
		if (ended) {
			teardownAudio();
			return;
		}
		ended = true;
		teardownAudio();
		handlers.onStatus("ended", "The call connection closed.");
	};

	socket.onerror = () => {
		if (!ended) handlers.onNotice("Voice connection problem.");
	};

	return {
		setMuted: (value) => {
			muted = value;
		},
		stop,
	};
}

function SoundwaveIcon({ active }: { readonly active: boolean }) {
	return (
		<svg
			aria-hidden="true"
			fill="none"
			height={18}
			stroke="currentColor"
			strokeLinecap="round"
			strokeWidth={2}
			viewBox="0 0 24 24"
			width={18}
		>
			<line x1="4" x2="4" y1="10" y2="14" />
			<line x1="8" x2="8" y1="6" y2="18" />
			<line x1="12" x2="12" y1={active ? "2" : "3"} y2={active ? "22" : "21"} />
			<line x1="16" x2="16" y1="6" y2="18" />
			<line x1="20" x2="20" y1="10" y2="14" />
		</svg>
	);
}

function formatTime(seconds: number): string {
	return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function GrokVoiceButton({ where }: ComposerButtonProps) {
	const me = useMe();
	const signedIn = me?.kind === "person";

	const [open, setOpen] = useState(false);
	const [status, setStatus] = useState<CallStatus>("idle");
	const [detail, setDetail] = useState("");
	const [notice, setNotice] = useState("");
	const [muted, setMuted] = useState(false);
	const [agentSpeaking, setAgentSpeaking] = useState(false);
	const [lines, setLines] = useState<TranscriptLine[]>([]);
	const [elapsed, setElapsed] = useState(0);
	const [cost, setCost] = useState("");
	const [brain, setBrain] = useState(false);
	const [brainWorking, setBrainWorking] = useState(false);
	const engineRef = useRef<CallEngine | null>(null);
	const lineIdRef = useRef(0);
	const assistantBubbleRef = useRef<number | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);

	const busy = status === "connecting";
	const active = busy || status === "connected";

	const mountedRef = useRef(true);

	useEffect(() => {
		return () => {
			mountedRef.current = false;
			engineRef.current?.stop();
			engineRef.current = null;
		};
	}, []);

	useEffect(() => {
		if (status !== "connected") {
			setElapsed(0);
			return;
		}
		const startedAt = Date.now();
		const tick = () => setElapsed(Math.floor((Date.now() - startedAt) / 1000));
		tick();
		const timer = window.setInterval(tick, 1000);
		return () => window.clearInterval(timer);
	}, [status]);

	useEffect(() => {
		const element = scrollRef.current;
		if (element) element.scrollTop = element.scrollHeight;
	}, [lines, open]);

	const appendLine = (speaker: TranscriptLine["speaker"], text: string) => {
		lineIdRef.current += 1;
		const id = lineIdRef.current;
		if (speaker === "assistant") assistantBubbleRef.current = id;
		setLines((prev) => [
			...prev.slice(-(MAX_LINES - 1)),
			{ id, speaker, text },
		]);
	};

	const start = () => {
		if (!signedIn) return;
		// A failed or disconnected call leaves its engine behind; clear it so the
		// call can be retried straight from the panel.
		if (engineRef.current) {
			engineRef.current.stop();
			engineRef.current = null;
		}
		setStatus("connecting");
		setDetail("");
		setNotice("");
		setLines([]);
		setCost("");
		setBrain(false);
		setBrainWorking(false);
		lineIdRef.current = 0;
		assistantBubbleRef.current = null;
		setOpen(true);
		void startGrokCall(
			{
				onStatus: (next, text) => {
					setStatus(next);
					setDetail(text ?? "");
				},
				onNotice: (text) => setNotice(text),
				onCallerLine: (text) => appendLine("caller", text),
				onAssistantTurn: () => appendLine("assistant", ""),
				onAssistantDelta: (text) => {
					const id = assistantBubbleRef.current;
					if (id === null) return;
					setLines((prev) =>
						prev.map((line) =>
							line.id === id ? { ...line, text: line.text + text } : line,
						),
					);
				},
				onAgentSpeaking: setAgentSpeaking,
				onCost: (dollars, durationMs) =>
					setCost(`$${dollars.toFixed(4)} · ${Math.round(durationMs / 1000)}s`),
				onBrain: (on, requested) => {
					setBrain(on);
					if (requested && !on)
						setNotice(
							"Pi isn't available for this session; Grok answers alone. Start the call from a session you can send in.",
						);
				},
				onBrainState: (state, text) => {
					setBrainWorking(state === "working");
					if (state === "answered" && text)
						appendLine("brain", plainText(text));
				},
			},
			{ session: where.session },
		).then((engine) => {
			// The panel closed or the composer unmounted while the token fetch ran.
			if (engine === null) return;
			if (!mountedRef.current) {
				engine.stop();
				return;
			}
			engineRef.current = engine;
		});
	};

	const end = () => {
		engineRef.current?.stop();
		engineRef.current = null;
		setStatus("idle");
		setDetail("");
		setNotice("");
		setMuted(false);
		setAgentSpeaking(false);
		setLines([]);
		setCost("");
		setBrain(false);
		setBrainWorking(false);
		assistantBubbleRef.current = null;
	};

	const toggleMute = () => {
		const next = !muted;
		setMuted(next);
		engineRef.current?.setMuted(next);
	};

	const statusText = () => {
		if (status === "connecting") return "Connecting…";
		if (status === "error") return "Call failed";
		if (status === "ended") return "Call ended";
		if (active)
			return brainWorking
				? "Pi is working on it…"
				: agentSpeaking
					? "Speaking"
					: muted
						? "Microphone muted"
						: "Listening";
		return "Ready";
	};

	const drawerStyle = {
		position: "fixed",
		right: 16,
		bottom: 72,
		zIndex: 60,
		inlineSize: 340,
		maxInlineSize: "calc(100vw - 32px)",
		padding: 12,
		borderRadius: 12,
		border: "1px solid var(--semantic-color-border-secondary)",
		background: "var(--semantic-color-background-primary)",
		color: "var(--semantic-color-text-primary)",
		boxShadow: "0 12px 32px rgba(0,0,0,0.35)",
		display: "grid",
		gap: 10,
		fontSize: 12,
	} as const;

	return (
		<span style={{ display: "inline-flex", alignItems: "center" }}>
			{open ? (
				<div aria-label="Grok Voice call" role="dialog" style={drawerStyle}>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: 8,
						}}
					>
						<div
							style={{
								display: "flex",
								alignItems: "center",
								gap: 7,
								fontWeight: 600,
							}}
						>
							<span
								aria-hidden="true"
								style={{
									inlineSize: 8,
									blockSize: 8,
									borderRadius: 9999,
									background:
										status === "connected"
											? "#10b981"
											: busy || status === "ended"
												? "#f59e0b"
												: status === "error"
													? "#ef4444"
													: "#6b7280",
								}}
							/>
							<span>Grok Voice</span>
						</div>
						<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
							{status === "connected" ? (
								<span
									style={{
										fontFamily: "monospace",
										color: "var(--semantic-color-text-secondary)",
									}}
								>
									{formatTime(elapsed)}
								</span>
							) : null}
							<button
								aria-label="Close Grok Voice panel"
								onClick={() => setOpen(false)}
								title={
									active ? "Hide the panel; the call stays active" : "Close"
								}
								type="button"
							>
								×
							</button>
						</div>
					</div>

					<div style={{ color: "var(--semantic-color-text-secondary)" }}>
						<strong>OpenRouter · x-ai/grok-voice</strong> · real-time
						speech-to-speech
						{status === "connected" ? (
							<span
								style={{
									color: brain ? "#10b981" : "#f59e0b",
									marginLeft: 6,
								}}
								title={
									brain
										? "Requests needing information, tools, or actions go to this session's Pi agent"
										: "Grok answers alone; start the call from a session's composer to use Pi"
								}
							>
								· {brain ? "Pi brain on" : "Pi brain off"}
							</span>
						) : null}
						<div
							style={{
								alignItems: "center",
								display: "flex",
								gap: 3,
								height: 24,
								marginTop: 4,
							}}
						>
							{[6, 12, 18, 12, 6].map((height, index) => (
								<span
									aria-hidden="true"
									key={index}
									style={{
										width: 3,
										height: agentSpeaking || brainWorking ? height : height / 2,
										borderRadius: 2,
										background: brainWorking
											? "#f59e0b"
											: agentSpeaking
												? "#10b981"
												: "var(--semantic-color-text-secondary)",
										transition: "height 120ms ease",
									}}
								/>
							))}
							<span>{statusText()}</span>
						</div>
					</div>

					{notice && status !== "error" ? (
						<output style={{ color: "#f59e0b", display: "block" }}>
							{notice}
						</output>
					) : null}
					{status === "error" || status === "ended" ? (
						<div
							role="alert"
							style={{
								color:
									status === "error"
										? "#ef4444"
										: "var(--semantic-color-text-secondary)",
							}}
						>
							{detail ||
								(status === "error" ? "The call failed." : "The call ended.")}
						</div>
					) : null}

					{lines.length > 0 ? (
						<div style={{ display: "grid", gap: 4 }}>
							<div style={{ color: "var(--semantic-color-text-secondary)" }}>
								Transcript
							</div>
							<div
								ref={scrollRef}
								style={{
									maxBlockSize: 180,
									overflowY: "auto",
									padding: "6px 8px",
									border: "1px solid var(--semantic-color-border-secondary)",
									borderRadius: 6,
									display: "grid",
									gap: 4,
									alignContent: "start",
								}}
							>
								{lines.map((line) => (
									<div key={line.id}>
										<strong
											style={{
												color: line.speaker === "brain" ? "#f59e0b" : undefined,
											}}
										>
											{line.speaker === "caller"
												? "You"
												: line.speaker === "brain"
													? "Pi"
													: "Grok"}
											{": "}
										</strong>
										{line.text}
									</div>
								))}
							</div>
						</div>
					) : null}

					{cost ? (
						<div
							style={{
								color: "var(--semantic-color-text-secondary)",
								fontFamily: "monospace",
							}}
						>
							Session: {cost}
						</div>
					) : null}

					<div
						style={{ display: "flex", justifyContent: "space-between", gap: 6 }}
					>
						{active ? (
							<>
								<button
									disabled={status !== "connected"}
									onClick={toggleMute}
									type="button"
								>
									{muted ? "Unmute" : "Mute"}
								</button>
								<button
									onClick={end}
									style={{ color: "#ef4444" }}
									type="button"
								>
									End Call
								</button>
							</>
						) : (
							<button
								disabled={!signedIn || busy}
								onClick={start}
								style={{ inlineSize: "100%" }}
								title={
									signedIn ? "Start a Grok Voice call" : "Sign in to use voice"
								}
								type="button"
							>
								{signedIn ? "Start Grok Voice Call" : "Sign in to use voice"}
							</button>
						)}
					</div>
				</div>
			) : null}
			<button
				aria-label={
					active
						? "Grok Voice call active, open panel"
						: "Start Grok Voice call"
				}
				aria-pressed={active || open}
				disabled={busy}
				onClick={() => {
					if (!open) setOpen(true);
					else setOpen(false);
				}}
				style={{
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					inlineSize: 30,
					blockSize: 30,
					padding: 0,
					border: active
						? "1px solid #10b981"
						: "1px solid rgba(59,130,246,.45)",
					borderRadius: 9999,
					background: active ? "rgba(16,185,129,.2)" : "rgba(37,99,235,.16)",
					color: active ? "#10b981" : "#3b82f6",
					cursor: busy ? "wait" : "pointer",
				}}
				title={
					active ? "Grok Voice Active · x-ai/grok-voice" : "Start Grok Voice"
				}
				type="button"
			>
				<SoundwaveIcon active={active} />
			</button>
		</span>
	);
}

export default defineFacet((_host, self) => {
	composerPart(self, {
		slot: "controls",
		part: "junctionai.realtimevoice.button",
		component: GrokVoiceButton,
	});
});
