/**
 * Session usage as the upstream reports it: token counts per response, summed
 * over the call. The upstream is self-hosted, so no price is applied here; the
 * panel shows usage only while every response reports it.
 */

export interface ResponseTokenUsage {
	readonly inputTokens: number;
	readonly outputTokens: number;
}

export interface SessionUsage {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly responses: number;
}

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

/** A response's `usage` object as token counts, or null when it reports none. */
export function responseTokenUsage(usage: unknown): ResponseTokenUsage | null {
	const root = record(usage);
	if (!root) return null;
	const inputTokens = count(root.input_tokens);
	const outputTokens = count(root.output_tokens);
	if (inputTokens === null || outputTokens === null) return null;
	// `total_tokens` is optional, but when sent it must agree with the parts.
	const totalTokens =
		root.total_tokens === undefined ? null : count(root.total_tokens);
	if (totalTokens !== null && totalTokens !== inputTokens + outputTokens)
		return null;
	return { inputTokens, outputTokens };
}

/** Keeps a session total only while every response reported its usage. */
export class RealtimeUsageAccumulator {
	private total: SessionUsage = {
		inputTokens: 0,
		outputTokens: 0,
		responses: 0,
	};
	private isAvailable = true;

	add(usage: unknown): SessionUsage | null {
		if (!this.isAvailable) return null;
		const reported = responseTokenUsage(usage);
		if (reported === null) {
			this.isAvailable = false;
			return null;
		}
		this.total = {
			inputTokens: this.total.inputTokens + reported.inputTokens,
			outputTokens: this.total.outputTokens + reported.outputTokens,
			responses: this.total.responses + 1,
		};
		return this.total;
	}
}

/**
 * The relay event the page shows usage from; `usage: null` hides the value.
 * The wire keys are snake_case, like the relay's other data fields.
 */
export function buildUsageEvent(usage: SessionUsage | null) {
	return {
		type: "relay.usage" as const,
		usage:
			usage === null
				? null
				: {
						input_tokens: usage.inputTokens,
						output_tokens: usage.outputTokens,
						responses: usage.responses,
					},
	};
}

/**
 * The session usage in a `relay.usage` event: null hides it, and undefined
 * means the event is not one, or carries no readable usage.
 */
export function sessionUsageFromEvent(
	event: unknown,
): SessionUsage | null | undefined {
	if (typeof event !== "object" || event === null || Array.isArray(event))
		return undefined;
	const { type, usage } = event as Record<string, unknown>;
	if (type !== "relay.usage") return undefined;
	if (usage === null) return null;
	if (typeof usage !== "object" || usage === null || Array.isArray(usage))
		return undefined;
	const { input_tokens, output_tokens, responses } = usage as Record<
		string,
		unknown
	>;
	if (
		typeof input_tokens !== "number" ||
		typeof output_tokens !== "number" ||
		typeof responses !== "number" ||
		!Number.isSafeInteger(input_tokens) ||
		!Number.isSafeInteger(output_tokens) ||
		!Number.isSafeInteger(responses)
	)
		return undefined;
	return { inputTokens: input_tokens, outputTokens: output_tokens, responses };
}
