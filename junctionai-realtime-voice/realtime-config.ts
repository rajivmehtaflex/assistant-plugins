export const DEFAULT_OPENAI_REALTIME_URL =
	"wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini";

export type RealtimeTarget = {
	readonly mode: "openai" | "custom";
	readonly url: string;
	readonly bearerToken: string;
};

/** Resolves the upstream WebSocket without ever mixing OpenAI and proxy credentials. */
export function resolveRealtimeTarget(
	env: Readonly<Record<string, string | undefined>> = process.env,
): RealtimeTarget {
	const customUrl = env.OPENAI_REALTIME_URL?.trim();
	if (!customUrl) {
		const bearerToken = env.OPENAI_API_KEY?.trim();
		if (!bearerToken) {
			throw new Error(
				"OPENAI_API_KEY is required for the default OpenAI Realtime endpoint",
			);
		}
		return {
			mode: "openai",
			url: DEFAULT_OPENAI_REALTIME_URL,
			bearerToken,
		};
	}

	let parsed: URL;
	try {
		parsed = new URL(customUrl);
	} catch {
		throw new Error("OPENAI_REALTIME_URL must be a valid WebSocket URL");
	}
	if (parsed.username || parsed.password) {
		throw new Error("OPENAI_REALTIME_URL must not include credentials");
	}
	if (parsed.protocol !== "wss:") {
		throw new Error(
			"OPENAI_REALTIME_URL must be a secure WebSocket URL (wss://)",
		);
	}

	const bearerToken = env.OPENAI_REALTIME_PROXY_TOKEN?.trim();
	if (!bearerToken) {
		throw new Error(
			"OPENAI_REALTIME_PROXY_TOKEN is required when OPENAI_REALTIME_URL is set",
		);
	}
	return { mode: "custom", url: customUrl, bearerToken };
}
