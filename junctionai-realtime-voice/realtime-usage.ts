const TOKEN_DENOMINATOR = 1_000_000;

const RATES_PER_MILLION = {
	audioInput: 10,
	cachedAudioInput: 0.3,
	audioOutput: 20,
	textInput: 0.6,
	cachedTextInput: 0.06,
	textOutput: 2.4,
} as const;

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as JsonRecord)
		: null;
}

function count(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

/** Returns a direct gpt-realtime-2.1-mini estimate, or null if usage is incomplete. */
export function estimateOpenAIUsageCost(usage: unknown): number | null {
	const root = record(usage);
	const input = record(root?.input_token_details);
	const output = record(root?.output_token_details);
	if (!root || !input || !output) return null;

	const inputTokens = count(root.input_tokens);
	const outputTokens = count(root.output_tokens);
	const totalTokens =
		root.total_tokens === undefined ? null : count(root.total_tokens);
	const inputText = count(input.text_tokens);
	const inputAudio = count(input.audio_tokens);
	const inputImage =
		input.image_tokens === undefined ? 0 : count(input.image_tokens);
	const outputText = count(output.text_tokens);
	const outputAudio = count(output.audio_tokens);
	const outputImage =
		output.image_tokens === undefined ? 0 : count(output.image_tokens);
	const cachedInput = count(input.cached_tokens);
	if (
		inputTokens === null ||
		outputTokens === null ||
		inputText === null ||
		inputAudio === null ||
		inputImage === null ||
		outputText === null ||
		outputAudio === null ||
		outputImage === null ||
		cachedInput === null ||
		(totalTokens !== null && totalTokens !== inputTokens + outputTokens) ||
		inputTokens !== inputText + inputAudio + inputImage ||
		outputTokens !== outputText + outputAudio + outputImage ||
		inputImage !== 0 ||
		outputImage !== 0
	) {
		return null;
	}

	let cachedText = 0;
	let cachedAudio = 0;
	const cachedDetails = record(input.cached_tokens_details);
	if (cachedDetails) {
		const text =
			cachedDetails.text_tokens === undefined
				? 0
				: count(cachedDetails.text_tokens);
		const audio =
			cachedDetails.audio_tokens === undefined
				? 0
				: count(cachedDetails.audio_tokens);
		const image =
			cachedDetails.image_tokens === undefined
				? 0
				: count(cachedDetails.image_tokens);
		if (text === null || audio === null || image === null || image !== 0)
			return null;
		cachedText = text;
		cachedAudio = audio;
	} else if (cachedInput !== 0) {
		return null;
	}
	if (
		cachedText + cachedAudio !== cachedInput ||
		cachedText > inputText ||
		cachedAudio > inputAudio
	) {
		return null;
	}

	const dollars =
		((inputText - cachedText) * RATES_PER_MILLION.textInput +
			cachedText * RATES_PER_MILLION.cachedTextInput +
			(inputAudio - cachedAudio) * RATES_PER_MILLION.audioInput +
			cachedAudio * RATES_PER_MILLION.cachedAudioInput +
			outputText * RATES_PER_MILLION.textOutput +
			outputAudio * RATES_PER_MILLION.audioOutput) /
		TOKEN_DENOMINATOR;
	return Number.isFinite(dollars) ? dollars : null;
}

/** Keeps a session total only while every response has complete usage. */
export class OpenAIRealtimeUsageAccumulator {
	private totalDollars = 0;
	private isAvailable = true;

	add(usage: unknown): number | null {
		if (!this.isAvailable) return null;
		const responseDollars = estimateOpenAIUsageCost(usage);
		if (responseDollars === null) {
			this.isAvailable = false;
			return null;
		}
		this.totalDollars += responseDollars;
		return this.totalDollars;
	}
}
