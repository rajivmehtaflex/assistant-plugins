import { defineFacet } from "@earendil-works/pi-roam/v1";
import { useAction, useHeld, useMe } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef, useState } from "react";
import { VoiceCleanup } from "./contract.ts";
import { type DictationHandle, startDictation, type VoiceLang } from "./tinyasr-client.ts";

const READY = ["ready"] as const;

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

function VoiceDictate({ insert, focus }: ComposerButtonProps) {
	const me = useMe();
	const hold = useHeld(VoiceCleanup, me?.kind === "person" ? {} : undefined, READY);
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);
	const cleaner = hold.kind === "ready" ? hold.held.can.polish : undefined;

	const [lang, setLang] = useState<VoiceLang>("en");
	const [aiClean, setAiClean] = useState(true);
	const [state, setState] = useState<"idle" | "loading" | "listening" | "cleaning">("idle");
	const [status, setStatus] = useState("");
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
				title={aiClean ? "AI grammar cleanup ON (openrouter/free)" : "Raw TinyASR output"}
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
	composerPart(self, {
		slot: "controls",
		part: "junctionai.voice.dictate",
		component: VoiceDictate,
	});
});
