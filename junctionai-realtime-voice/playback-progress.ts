export interface PlaybackSegment {
	readonly startAt: number;
	readonly endAt: number;
}

/** Measures audio time actually heard, excluding gaps between scheduled chunks. */
export function playedAudioMilliseconds(
	segments: readonly PlaybackSegment[],
	currentTime: number,
	responseFinished: boolean,
): number | null {
	if (segments.length === 0 || !Number.isFinite(currentTime)) return null;
	let latestEndAt = Number.NEGATIVE_INFINITY;
	let playedSeconds = 0;
	for (const segment of segments) {
		if (
			!Number.isFinite(segment.startAt) ||
			!Number.isFinite(segment.endAt) ||
			segment.startAt < 0 ||
			segment.endAt < segment.startAt
		) {
			return null;
		}
		latestEndAt = Math.max(latestEndAt, segment.endAt);
		playedSeconds += Math.max(
			0,
			Math.min(segment.endAt, currentTime) - segment.startAt,
		);
	}
	if (responseFinished && currentTime >= latestEndAt) return null;
	return Math.floor(playedSeconds * 1_000);
}
