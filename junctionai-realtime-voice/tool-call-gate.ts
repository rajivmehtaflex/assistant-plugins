/** Removes calls cancelled by one Realtime response, or all calls if its id is absent. */
export function cancelPendingToolCalls<
	T extends { readonly responseId?: string },
>(pending: Map<string, T>, responseId?: string): T[] {
	const cancelled: T[] = [];
	for (const [id, call] of pending) {
		if (
			responseId === undefined ||
			call.responseId === undefined ||
			call.responseId === responseId
		) {
			pending.delete(id);
			cancelled.push(call);
		}
	}
	return cancelled;
}

/** Marks calls from a completed Realtime response ready for Pi-agent execution. */
export function markCompletedToolCalls<
	T extends { readonly responseId: string; started: boolean },
>(pending: Map<string, T>, responseId: string): T[] {
	const ready: T[] = [];
	for (const call of pending.values()) {
		if (call.responseId === responseId && !call.started) {
			call.started = true;
			ready.push(call);
		}
	}
	return ready;
}

/** Atomically consumes an outstanding call so a late async result cannot reply twice. */
export function consumePendingToolCall<T>(
	pending: Map<string, T>,
	id: string,
): boolean {
	if (!pending.has(id)) return false;
	pending.delete(id);
	return true;
}
