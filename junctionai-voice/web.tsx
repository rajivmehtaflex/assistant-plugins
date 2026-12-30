import { defineFacet } from "@earendil-works/pi-roam/v1";
import { PiSettings, useAction, useHeld, useMe } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef, useState } from "react";
import { type HealthReport, VoiceCleanup, type VoiceLang } from "./contract.ts";
import { type DictationHandle, startDictation } from "./tinyasr-client.ts";

const SETTINGS_READ = ["ready", "settings"] as const;

function MicIcon({ active }: { readonly active: boolean }) {
	return (
		<svg
			aria-hidden="true"
			fill={active ? "currentColor" : "none"}
			height={16}
			stroke="currentColor"
			strokeLinecap="round"
			strokeLinejoin="round"
			strokeWidth={1.75}
			viewBox="0 0 24 24"
			width={16}
		>
			<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
			<path d="M19 10v2a7 7 0 0 1-14 0v-2" />
			<line x1="12" x2="12" y1="19" y2="22" />
		</svg>
	);
}

function formatBytes(bytes: number): string {
	if (bytes <= 0) return "—";
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${Math.round(bytes / 1024)} KB`;
}

function VoiceSettingsRow() {
	const me = useMe();
	const hold = useHeld(VoiceCleanup, me?.kind === "person" ? {} : undefined, SETTINGS_READ);
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);
	const api = hold.kind === "ready" ? hold.held.can.polish : undefined;
	const saved = hold.kind === "ready" ? hold.held.data.settings : undefined;

	const [open, setOpen] = useState(false);
	const [model, setModel] = useState("openrouter/free");
	const [defaultLang, setDefaultLang] = useState<VoiceLang>("en");
	const [aiCleanDefault, setAiCleanDefault] = useState(true);
	const [silenceMs, setSilenceMs] = useState(2200);
	const [apiKey, setApiKey] = useState("");
	const [notice, setNotice] = useState("");
	const [health, setHealth] = useState<HealthReport | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		if (!saved) return;
		setModel(saved.model);
		setDefaultLang(saved.defaultLang);
		setAiCleanDefault(saved.aiCleanDefault);
		setSilenceMs(saved.silenceMs);
	}, [saved?.model, saved?.defaultLang, saved?.aiCleanDefault, saved?.silenceMs]);

	const runSave = async (clearApiKey = false) => {
		if (!api || busy) return;
		setBusy(true);
		setNotice("Saving…");
		const res = await action.run((ctx) =>
			api.saveSettings(
				{
					aiCleanDefault,
					model,
					defaultLang,
					silenceMs,
					apiKey: clearApiKey ? "" : apiKey,
					clearApiKey,
				},
				ctx,
			),
		);
		setBusy(false);
		if (res.kind === "done") {
			setApiKey("");
			setNotice("Saved");
		} else {
			setNotice(res.kind === "failed" ? res.error : "Busy");
		}
	};

	const runHealth = async () => {
		if (!api || busy) return;
		setBusy(true);
		setNotice("Checking health…");
		const res = await action.run((ctx) => api.checkHealth({}, ctx));
		setBusy(false);
		if (res.kind === "done") {
			setHealth(res.value);
			setNotice(res.value.llmStatus === "ok" ? "Health check passed" : `LLM: ${res.value.llmStatus}`);
		} else {
			setNotice(res.kind === "failed" ? res.error : "Busy");
		}
	};

	const downloadOne = async (name: string) => {
		if (!api || busy) return;
		setBusy(true);
		setNotice(`Downloading ${name}…`);
		const res = await action.run((ctx) => api.downloadAsset({ name }, ctx));
		setBusy(false);
		if (res.kind === "done") {
			setNotice(`Cached ${name}`);
			void runHealth();
		} else {
			setNotice(res.kind === "failed" ? res.error : "Busy");
		}
	};

	const inputStyle = {
		padding: "6px 10px",
		borderRadius: "var(--semantic-dimension-radius-small)",
		border: "1px solid var(--semantic-color-border-secondary)",
		background: "var(--semantic-color-background-canvas)",
		color: "var(--semantic-color-text-primary)",
		fontSize: "13px",
	};

	const btnStyle = (primary = false) => ({
		padding: "6px 12px",
		borderRadius: "var(--semantic-dimension-radius-small)",
		border: primary ? "0" : "1px solid var(--semantic-color-border-secondary)",
		background: primary ? "var(--semantic-color-background-fill-primary)" : "transparent",
		color: primary ? "var(--semantic-color-text-on-primary-fill)" : "var(--semantic-color-text-primary)",
		fontSize: "12px",
		fontWeight: 600,
		cursor: busy || !api ? "default" : "pointer",
		opacity: busy || !api ? 0.6 : 1,
	});

	return (
		<div
			style={{
				padding: "10px 14px",
				borderRadius: "var(--semantic-dimension-radius-small)",
				border: "1px solid var(--semantic-color-border-secondary)",
				background: "var(--semantic-color-background-fill-secondary)",
				marginBlock: "4px",
			}}
		>
			<button
				aria-expanded={open}
				onClick={() => {
					const next = !open;
					setOpen(next);
					if (next && health === null && api) void runHealth();
				}}
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					inlineSize: "100%",
					padding: 0,
					border: 0,
					background: "transparent",
					color: "var(--semantic-color-text-primary)",
					cursor: "pointer",
					textAlign: "left",
				}}
				type="button"
			>
				<span style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
					<span style={{ fontWeight: 600, fontSize: "14px" }}>JunctionAI Voice</span>
					<span style={{ fontSize: "12px", color: "var(--semantic-color-text-secondary)" }}>
						TinyASR (EN / GU) · {saved?.model ?? "openrouter/free"} · Key: {saved?.keySource ?? "checking"}
					</span>
				</span>
				<span style={{ fontSize: "12px", color: "var(--semantic-color-text-secondary)" }}>
					{open ? "Hide" : "Configure"}
				</span>
			</button>

			{open ? (
				<div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBlockStart: "12px" }}>
					<label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
						<span>Cleanup Model (OpenRouter ID)</span>
						<input onChange={(e) => setModel(e.target.value)} style={inputStyle} type="text" value={model} />
					</label>

					<label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
						<span>
							Custom OpenRouter API Key (optional · current source: <strong>{saved?.keySource ?? "none"}</strong>)
						</span>
						<input
							onChange={(e) => setApiKey(e.target.value)}
							placeholder="Leave blank to keep existing key"
							style={inputStyle}
							type="password"
							value={apiKey}
						/>
					</label>

					<div style={{ display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "center", fontSize: "12px" }}>
						<label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
							<input
								checked={aiCleanDefault}
								onChange={(e) => setAiCleanDefault(e.target.checked)}
								type="checkbox"
							/>
							AI cleanup ON by default
						</label>

						<label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
							<span>Default language:</span>
							<select
								onChange={(e) => setDefaultLang(e.target.value === "gu" ? "gu" : "en")}
								style={inputStyle}
								value={defaultLang}
							>
								<option value="en">English (EN)</option>
								<option value="gu">Gujarati (GU)</option>
							</select>
						</label>

						<label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
							<span>Auto-stop silence (ms):</span>
							<input
								max={8000}
								min={800}
								onChange={(e) => setSilenceMs(Number(e.target.value) || 2200)}
								step={200}
								style={{ ...inputStyle, inlineSize: "84px" }}
								type="number"
								value={silenceMs}
							/>
						</label>
					</div>

					<div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
						<button disabled={busy || !api} onClick={() => void runSave(false)} style={btnStyle(true)} type="button">
							Save Settings
						</button>
						{saved?.keySource === "custom" ? (
							<button disabled={busy || !api} onClick={() => void runSave(true)} style={btnStyle(false)} type="button">
								Clear Custom Key
							</button>
						) : null}
						<button disabled={busy || !api} onClick={() => void runHealth()} style={btnStyle(false)} type="button">
							Run Health Check
						</button>
						{notice ? (
							<span style={{ fontSize: "12px", color: "var(--semantic-color-text-secondary)" }}>{notice}</span>
						) : null}
					</div>

					{health ? (
						<div
							style={{
								padding: "10px",
								borderRadius: "var(--semantic-dimension-radius-small)",
								border: "1px solid var(--semantic-color-border-secondary)",
								fontSize: "12px",
								display: "flex",
								flexDirection: "column",
								gap: "6px",
							}}
						>
							<div>
								<strong>LLM Health:</strong>{" "}
								<span
									style={{
										color:
											health.llmStatus === "ok"
												? "#22c55e"
												: health.llmStatus === "error"
													? "#ef4444"
													: "var(--semantic-color-text-secondary)",
										fontWeight: 600,
									}}
								>
									{health.llmStatus.toUpperCase()}
								</span>
								{health.llmLatencyMs > 0 ? ` (${health.llmLatencyMs} ms)` : ""} — {health.llmDetail}
							</div>
							<div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
								<strong>Local ASR Assets:</strong>
								{health.assets.map((a) => (
									<div
										key={a.name}
										style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}
									>
										<span>
											<code>{a.name}</code> — {a.state} ({formatBytes(a.bytes)})
										</span>
										{a.state === "missing" ? (
											<button
												disabled={busy || !api}
												onClick={() => void downloadOne(a.name)}
												style={btnStyle(false)}
												type="button"
											>
												Download
											</button>
										) : null}
									</div>
								))}
							</div>
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function VoiceDictate({ insert, focus }: ComposerButtonProps) {
	const me = useMe();
	const hold = useHeld(VoiceCleanup, me?.kind === "person" ? {} : undefined, SETTINGS_READ);
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);
	const cleaner = hold.kind === "ready" ? hold.held.can.polish : undefined;
	const saved = hold.kind === "ready" ? hold.held.data.settings : undefined;

	const [lang, setLang] = useState<VoiceLang>("en");
	const [aiClean, setAiClean] = useState(true);
	const [state, setState] = useState<"idle" | "loading" | "listening" | "cleaning">("idle");
	const [status, setStatus] = useState("");
	const initializedRef = useRef(false);
	const handleRef = useRef<DictationHandle | null>(null);
	const insertRef = useRef(insert);
	const focusRef = useRef(focus);
	const langRef = useRef(lang);
	const aiCleanRef = useRef(aiClean);
	const cleanerRef = useRef(cleaner);
	const actionRef = useRef(action);
	insertRef.current = insert;
	focusRef.current = focus;
	langRef.current = lang;
	aiCleanRef.current = aiClean;
	cleanerRef.current = cleaner;
	actionRef.current = action;

	useEffect(() => {
		if (saved && !initializedRef.current) {
			initializedRef.current = true;
			setLang(saved.defaultLang);
			setAiClean(saved.aiCleanDefault);
		}
	}, [saved]);

	useEffect(() => {
		return () => {
			handleRef.current?.stop();
			handleRef.current = null;
		};
	}, []);

	const toggleRecording = async () => {
		if (state === "listening") {
			handleRef.current?.stop();
			handleRef.current = null;
			return;
		}
		if (state === "loading" || state === "cleaning") return;

		setState("loading");
		setStatus(lang === "gu" ? "Loading GU…" : "Loading EN…");
		try {
			const handle = await startDictation(lang, {
				autoStop: true,
				onFinished: (rawText) => {
					handleRef.current = null;
					if (!rawText) {
						setStatus("");
						setState("idle");
						return;
					}
					const activeCleaner = cleanerRef.current;
					if (!aiCleanRef.current || activeCleaner === undefined) {
						insertRef.current(`${rawText} `);
						focusRef.current();
						setStatus(aiCleanRef.current && activeCleaner === undefined ? "Raw (not signed in)" : "");
						setState("idle");
						return;
					}
					setState("cleaning");
					setStatus("Polishing…");
					void actionRef.current
						.run((ctx) => activeCleaner.clean({ text: rawText, lang: langRef.current }, ctx))
						.then((answered) => {
							if (answered.kind === "done") {
								insertRef.current(`${answered.value.text} `);
								focusRef.current();
								setStatus(answered.value.usedLlm ? "" : `Raw (${answered.value.reason || "unavailable"})`);
							} else {
								insertRef.current(`${rawText} `);
								focusRef.current();
								setStatus(`Raw (${answered.kind === "failed" ? answered.error : "busy"})`);
							}
							setState("idle");
						});
				},
				onStatus: (msg) => {
					setStatus(msg);
					if (msg.startsWith("Listening")) setState("listening");
				},
				onError: (msg) => {
					setStatus(msg);
				},
			});
			handleRef.current = handle;
			setState("listening");
		} catch (err) {
			setStatus(err instanceof Error ? err.message : String(err));
			setState("idle");
		}
	};

	const toggleLang = () => {
		if (state !== "idle") return;
		setLang((prev) => (prev === "en" ? "gu" : "en"));
		setStatus("");
	};

	const pillStyle = (active: boolean) => ({
		display: "inline-flex",
		alignItems: "center",
		justifyContent: "center",
		padding: "2px 6px",
		blockSize: "26px",
		border: `1px solid ${active ? "var(--semantic-color-border-information, #3b82f6)" : "var(--semantic-color-border-secondary)"}`,
		borderRadius: "var(--semantic-dimension-radius-small)",
		background: active ? "rgba(59, 130, 246, 0.14)" : "transparent",
		color: active ? "var(--semantic-color-text-primary)" : "var(--semantic-color-text-secondary)",
		fontSize: "11px",
		fontWeight: 600,
		cursor: state === "idle" ? "pointer" : "default",
		opacity: state === "idle" ? 1 : 0.5,
	});

	return (
		<span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
			{status ? (
				<span
					style={{
						fontSize: "11px",
						color: state === "listening" ? "#ef4444" : "var(--semantic-color-text-secondary)",
						maxInlineSize: "180px",
						overflow: "hidden",
						textOverflow: "ellipsis",
						whiteSpace: "nowrap",
					}}
					title={status}
				>
					{status}
				</span>
			) : null}
			<button
				aria-label={aiClean ? "AI cleanup enabled (click for raw)" : "Raw output (click to enable AI cleanup)"}
				aria-pressed={aiClean}
				disabled={state !== "idle"}
				onClick={() => {
					if (state === "idle") setAiClean((prev) => !prev);
				}}
				style={pillStyle(aiClean)}
				title={aiClean ? `AI grammar cleanup ON (${saved?.model ?? "openrouter/free"})` : "Raw TinyASR output"}
				type="button"
			>
				{aiClean ? "AI" : "Raw"}
			</button>
			<button
				aria-label={`Voice language: ${lang === "en" ? "English" : "Gujarati"} (click to switch)`}
				disabled={state !== "idle"}
				onClick={toggleLang}
				style={pillStyle(false)}
				title={lang === "en" ? "Switch to Gujarati" : "Switch to English"}
				type="button"
			>
				{lang.toUpperCase()}
			</button>
			<button
				aria-label={state === "listening" ? "Stop voice dictation" : "Start voice dictation"}
				aria-pressed={state === "listening"}
				onClick={() => void toggleRecording()}
				style={{
					display: "inline-flex",
					alignItems: "center",
					justifyContent: "center",
					inlineSize: "30px",
					blockSize: "30px",
					padding: 0,
					border: 0,
					borderRadius: "var(--semantic-dimension-radius-small)",
					background: state === "listening" ? "rgba(239, 68, 68, 0.16)" : "transparent",
					color: state === "listening" ? "#ef4444" : "var(--semantic-color-icon-primary)",
					cursor: state === "loading" || state === "cleaning" ? "wait" : "pointer",
				}}
				title={state === "listening" ? "Stop dictation" : `Dictate (${lang.toUpperCase()})`}
				type="button"
			>
				<MicIcon active={state === "listening"} />
			</button>
		</span>
	);
}

export default defineFacet((_host, self) => {
	self.contribute(PiSettings, [
		{ slot: "this-pi", part: "junctionai.voice.settings", order: 40, component: VoiceSettingsRow },
	]);
	composerPart(self, {
		slot: "controls",
		part: "junctionai.voice.dictate",
		component: VoiceDictate,
	});
});
