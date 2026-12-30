// The Guestbook's immutable session notes: participants may make a note and every session viewer may read it.
import { type IdOf, int, method, obj, participant, Source, type Static, str, viewer } from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { sqliteGuestbookPlugin } from "./plugin.ts";

/** A note's author, text and creation time, captured by the server when it is made. */
export const GuestbookEntryData = obj({
	text: str({ min: 1, max: 500 }),
	author: Source,
	postedAt: int({ min: 0 }),
});
export type GuestbookEntryData = Static<typeof GuestbookEntryData>;

/** One note in a session's Guestbook. Notes have no edit or delete methods. */
export const GuestbookEntry = sqliteGuestbookPlugin.thing("entry", {
	version: 1,
	make: { atLeast: participant },
	// Bound the raw input while leaving room for whitespace that the server trims before validating the note.
	input: obj({ text: str({ min: 1, max: 4096 }) }),
	methods: {
		entry: method(undefined, GuestbookEntryData),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["entry"],
			atLeast: viewer,
		},
	},
});

/** A page of session notes, newest first. */
export const GuestbookEntries = sqliteGuestbookPlugin.selection("entries", {
	kinds: [GuestbookEntry],
	depth: "here",
	sort: [{ by: "madeAt", dir: "desc" }],
});

/** The ID of one guestbook entry Thing. */
export type GuestbookEntryId = IdOf<typeof GuestbookEntry>;
