// Browser-side single-threaded tinyasr WebAssembly engine.
// Runs 100% on-device with no COOP/COEP headers required and fetches assets same-origin.

export type VoiceLang = "en" | "gu";

const ASSET_BASE = "/x/junctionai.voice";
const MODEL_FILES: Readonly<Record<VoiceLang, string>> = {
	en: "en-es-it-pt.tzf.gz",
	gu: "gu-bn-pa-si-or-as.tzf.gz",
};

const TARGET_SAMPLE_RATE = 16000;
const BEAM = 1;

// Auto-stop after silence once the user has started speaking.
const SPEECH_RMS_THRESHOLD = 0.015;
const SILENCE_AUTO_STOP_MS = 2200;

interface TinyAsrExports {
	memory: WebAssembly.Memory;
	tinyasr_alloc(size: number): number;
	tinyasr_dealloc(ptr: number, size: number): void;
	tinyasr_load(
		modelPtr: number,
		modelLen: number,
		vadPtr: number,
		vadLen: number,
		errPtr: number,
		errCap: number,
	): number;
	tinyasr_clock(): number;
	tinyasr_session_new(
		modelPtr: number,
		langPtr: number,
		clock: number,
		beam: number,
		flags: number,
		errPtr: number,
		errCap: number,
	): number;
	tinyasr_session_push(sessionPtr: number, pcmPtr: number, count: number): number;
	tinyasr_session_finish(sessionPtr: number): number;
	tinyasr_session_free(sessionPtr: number): void;
}

interface TinyAsrWord {
	text?: string;
}

interface TinyAsrEvent {
	type?: string;
	words?: TinyAsrWord[];
}

let exportsPromise: Promise<TinyAsrExports> | null = null;
let vadBytesPromise: Promise<Uint8Array> | null = null;
const loadedModels = new Map<VoiceLang, number>();
const loadingModels = new Map<VoiceLang, Promise<number>>();

function memView(ex: TinyAsrExports): Uint8Array {
	return new Uint8Array(ex.memory.buffer);
}

function readCString(ex: TinyAsrExports, ptr: number): string {
	if (!ptr) return "";
	const m = memView(ex);
	let end = ptr;
	while (end < m.length && m[end] !== 0) end += 1;
	return new TextDecoder().decode(m.slice(ptr, end));
}

function putBytes(ex: TinyAsrExports, bytes: Uint8Array): [number, number] {
	const ptr = ex.tinyasr_alloc(bytes.length);
	memView(ex).set(bytes, ptr);
	return [ptr, bytes.length];
}

function putCString(ex: TinyAsrExports, value: string): [number, number] {
	return putBytes(ex, new TextEncoder().encode(`${value}\0`));
}

async function fetchAsset(file: string, gunzip: boolean): Promise<Uint8Array> {
	const res = await fetch(`${ASSET_BASE}/${file}`);
	if (!res.ok) {
		throw new Error(`Failed to fetch ${file}: HTTP ${res.status}`);
	}
	if (!gunzip) {
		return new Uint8Array(await res.arrayBuffer());
	}
	if (typeof DecompressionStream === "undefined") {
		throw new Error("Browser does not support DecompressionStream('gzip')");
	}
	const decompressed = res.body!.pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(decompressed).arrayBuffer());
}

function getExports(): Promise<TinyAsrExports> {
	if (exportsPromise === null) {
		exportsPromise = (async () => {
			const wasmBytes = await fetchAsset("tinyasr.wasm", false);
			const mod = await WebAssembly.compile(wasmBytes);
			const instance = await WebAssembly.instantiate(mod, {
				env: {
					now: () => performance.now() / 1000,
				},
			});
			return instance.exports as unknown as TinyAsrExports;
		})().catch((err) => {
			exportsPromise = null;
			throw err;
		});
	}
	return exportsPromise;
}

function getVadBytes(): Promise<Uint8Array> {
	if (vadBytesPromise === null) {
		vadBytesPromise = fetchAsset("silero_vad.onnx.gz", true).catch((err) => {
			vadBytesPromise = null;
			throw err;
		});
	}
	return vadBytesPromise;
}

export function ensureModel(lang: VoiceLang, onStatus?: (text: string) => void): Promise<number> {
	const existing = loadedModels.get(lang);
	if (existing !== undefined) return Promise.resolve(existing);
	const inflight = loadingModels.get(lang);
	if (inflight !== undefined) return inflight;

	const task = (async () => {
		onStatus?.(lang === "gu" ? "Loading Gujarati model…" : "Loading English model…");
		const [ex, vad, modelBytes] = await Promise.all([
			getExports(),
			getVadBytes(),
			fetchAsset(MODEL_FILES[lang], true),
		]);
		const mBuf = putBytes(ex, modelBytes);
		const vBuf = putBytes(ex, vad);
		const errPtr = ex.tinyasr_alloc(256);
		let ptr = 0;
		try {
			ptr = ex.tinyasr_load(mBuf[0], mBuf[1], vBuf[0], vBuf[1], errPtr, 256);
			if (!ptr) {
				throw new Error(readCString(ex, errPtr) || "tinyasr_load failed");
			}
		} finally {
			ex.tinyasr_dealloc(mBuf[0], mBuf[1]);
			ex.tinyasr_dealloc(vBuf[0], vBuf[1]);
			ex.tinyasr_dealloc(errPtr, 256);
		}
		loadedModels.set(lang, ptr);
		return ptr;
	})().finally(() => {
		loadingModels.delete(lang);
	});

	loadingModels.set(lang, task);
	return task;
}

function downsampleTo16k(input: Float32Array, sampleRate: number): Float32Array {
	if (sampleRate === TARGET_SAMPLE_RATE) return input;
	const ratio = sampleRate / TARGET_SAMPLE_RATE;
	const newLength = Math.max(1, Math.round(input.length / ratio));
	const output = new Float32Array(newLength);
	let offsetResult = 0;
	let offsetBuffer = 0;
	while (offsetResult < newLength) {
		const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
		let accum = 0;
		let count = 0;
		for (let i = offsetBuffer; i < nextOffsetBuffer && i < input.length; i += 1) {
			accum += input[i] ?? 0;
			count += 1;
		}
		output[offsetResult] = count > 0 ? accum / count : 0;
		offsetResult += 1;
		offsetBuffer = nextOffsetBuffer;
	}
	return output;
}

function computeRms(pcm: Float32Array): number {
	let sum = 0;
	for (let i = 0; i < pcm.length; i += 1) {
		const v = pcm[i] ?? 0;
		sum += v * v;
	}
	return pcm.length > 0 ? Math.sqrt(sum / pcm.length) : 0;
}

function extractCommitText(jsonText: string): string {
	if (!jsonText) return "";
	let events: TinyAsrEvent[];
	try {
		events = JSON.parse(jsonText) as TinyAsrEvent[];
	} catch {
		return "";
	}
	const parts: string[] = [];
	for (const ev of events) {
		if (ev.type === "commit" && Array.isArray(ev.words)) {
			let sentence = "";
			for (const w of ev.words) {
				const token = w.text ?? "";
				if (!token) continue;
				if (token === "\n" || token === "\n\n") {
					sentence += token;
				} else if (sentence.length === 0 || sentence.endsWith("\n") || /^[,.;:!?\])}%]+$/.test(token.trim())) {
					sentence += token;
				} else if (/^\s/.test(token)) {
					sentence += token;
				} else {
					sentence += ` ${token}`;
				}
			}
			const trimmed = sentence.trim();
			if (trimmed) parts.push(trimmed);
		}
	}
	return parts.join(" ");
}

export async function cleanupTranscript(
	text: string,
	lang: VoiceLang,
): Promise<{ text: string; usedLlm: boolean; reason?: string }> {
	try {
		const res = await fetch(`${ASSET_BASE}/cleanup`, {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text, lang }),
		});
		if (!res.ok) return { text, usedLlm: false, reason: `route_${res.status}` };
		const data = (await res.json()) as { text?: unknown; usedLlm?: unknown; reason?: unknown };
		if (typeof data.text === "string" && data.text.trim().length > 0) {
			return {
				text: data.text.trim(),
				usedLlm: data.usedLlm === true,
				reason: typeof data.reason === "string" ? data.reason : undefined,
			};
		}
		return { text, usedLlm: false, reason: "empty" };
	} catch (err) {
		return { text, usedLlm: false, reason: err instanceof Error ? err.message : "network" };
	}
}

export interface DictationHandle {
	stop(): void;
}

export async function startDictation(
	lang: VoiceLang,
	callbacks: {
		onFinished: (rawText: string) => void;
		onStatus: (text: string) => void;
		onError: (message: string) => void;
		autoStop?: boolean;
	},
): Promise<DictationHandle> {
	const modelPtr = await ensureModel(lang, callbacks.onStatus);
	const ex = await getExports();

	const langBuf = putCString(ex, lang);
	const errPtr = ex.tinyasr_alloc(512);
	let sessionPtr = 0;
	try {
		sessionPtr = ex.tinyasr_session_new(modelPtr, langBuf[0], ex.tinyasr_clock(), BEAM, 0, errPtr, 512);
		if (!sessionPtr) {
			throw new Error(readCString(ex, errPtr) || "tinyasr_session_new failed");
		}
	} finally {
		ex.tinyasr_dealloc(langBuf[0], langBuf[1]);
		ex.tinyasr_dealloc(errPtr, 512);
	}

	let stream: MediaStream;
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			audio: {
				echoCancellation: true,
				noiseSuppression: true,
				autoGainControl: true,
			},
		});
	} catch (err) {
		ex.tinyasr_session_free(sessionPtr);
		throw err;
	}

	const audioCtx = new AudioContext();
	const source = audioCtx.createMediaStreamSource(stream);
	const processor = audioCtx.createScriptProcessor(4096, 1, 1);

	let stopped = false;
	let heardSpeech = false;
	let lastSpeechAt = 0;
	const segments: string[] = [];

	const stop = () => {
		if (stopped) return;
		stopped = true;
		callbacks.onStatus("Finishing…");
		try {
			processor.disconnect();
			source.disconnect();
			for (const track of stream.getTracks()) track.stop();
			void audioCtx.close();
		} catch {
			// ignore teardown errors
		}
		try {
			if (sessionPtr) {
				const resPtr = ex.tinyasr_session_finish(sessionPtr);
				const text = extractCommitText(readCString(ex, resPtr));
				if (text) segments.push(text);
				ex.tinyasr_session_free(sessionPtr);
				sessionPtr = 0;
			}
		} catch (err) {
			callbacks.onError(String(err));
		}
		callbacks.onFinished(segments.join(" ").trim());
	};

	const pushPcm = (pcm: Float32Array) => {
		if (stopped || !sessionPtr || pcm.length === 0) return;
		const ptr = ex.tinyasr_alloc(pcm.length * 4);
		try {
			new Float32Array(ex.memory.buffer, ptr, pcm.length).set(pcm);
			const resPtr = ex.tinyasr_session_push(sessionPtr, ptr, pcm.length);
			const text = extractCommitText(readCString(ex, resPtr));
			if (text) {
				segments.push(text);
				heardSpeech = true;
				lastSpeechAt = performance.now();
			}
		} catch (err) {
			callbacks.onError(String(err));
		} finally {
			ex.tinyasr_dealloc(ptr, pcm.length * 4);
		}
	};

	processor.onaudioprocess = (ev) => {
		if (stopped) return;
		const raw = ev.inputBuffer.getChannelData(0);
		const pcm = downsampleTo16k(raw, audioCtx.sampleRate);
		const rms = computeRms(pcm);
		const now = performance.now();
		if (rms >= SPEECH_RMS_THRESHOLD) {
			heardSpeech = true;
			lastSpeechAt = now;
		}
		pushPcm(pcm);
		if (callbacks.autoStop !== false && heardSpeech && now - lastSpeechAt >= SILENCE_AUTO_STOP_MS) {
			stop();
		}
	};

	source.connect(processor);
	processor.connect(audioCtx.destination);
	callbacks.onStatus(lang === "gu" ? "Listening (GU)…" : "Listening (EN)…");

	return { stop };
}
