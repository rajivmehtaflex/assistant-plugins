export const DEFAULT_REALTIME_UPSTREAM_URL =
	"wss://speak.junctionai.online/v1/realtime";

export type RealtimeTarget = {
	readonly url: string;
	readonly bearerToken: string;
};

/**
 * Resolves the self-hosted Realtime upstream. The bearer token is the
 * operator-generated proxy secret, sent only by this server on its upstream
 * handshake; it never reaches the browser.
 */
export function resolveRealtimeTarget(
	env: Readonly<Record<string, string | undefined>> = process.env,
): RealtimeTarget {
	let url = DEFAULT_REALTIME_UPSTREAM_URL;
	const override = env.REALTIME_UPSTREAM_URL?.trim();
	if (override) {
		let parsed: URL;
		try {
			parsed = new URL(override);
		} catch {
			throw new Error("REALTIME_UPSTREAM_URL must be a valid WebSocket URL");
		}
		if (parsed.username || parsed.password) {
			throw new Error("REALTIME_UPSTREAM_URL must not include credentials");
		}
		if (parsed.protocol !== "wss:") {
			throw new Error(
				"REALTIME_UPSTREAM_URL must be a secure WebSocket URL (wss://)",
			);
		}
		url = override;
	}

	const bearerToken = env.REALTIME_PROXY_TOKEN?.trim();
	if (!bearerToken) {
		throw new Error(
			"REALTIME_PROXY_TOKEN is required for the Realtime upstream",
		);
	}
	return { url, bearerToken };
}
