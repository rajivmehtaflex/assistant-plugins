// Text shown by the Guestbook kind, its composer/header launchers and popup.
import { sqliteGuestbookPlugin } from "./plugin.ts";

export const messages = sqliteGuestbookPlugin.messages({
	en: {
		kindTitle: "Guestbook entry",
		tickRead: "Read guestbook entries",
		guestbook: "Guestbook",
		close: "Close guestbook",
		heading: "Guestbook",
		intro: "Notes shared in this session.",
		loading: "Loading notes…",
		empty: "No notes yet. Add the first one.",
		emptyReadOnly: "No notes yet.",
		placeholder: "Write a short note",
		add: "Add note",
		adding: "Adding…",
		readOnly: "You can read notes here, but you can’t add one.",
		older: "Load older notes",
		agent: "Agent",
		unknownAuthor: "Guest",
		textRequired: "Write a note before adding it.",
		tooLong: "Keep the note to 500 characters or fewer.",
		postFailed: "The note could not be added. Try again.",
	},
});
