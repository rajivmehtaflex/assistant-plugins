// The plugin's texts people read: the Edit prompt control, the editor's field and buttons.

import { editablePromptsPlugin } from "./plugin.ts";

export const messages = editablePromptsPlugin.messages({
	en: {
		edit: "Edit prompt",
		field: "Revised prompt",
		save: "Send edited prompt",
		cancel: "Cancel edit",
		unavailable: "This message can’t be edited here.",
	},
	de: {
		edit: "Eingabe bearbeiten",
		field: "Überarbeitete Eingabe",
		save: "Bearbeitete Eingabe senden",
		cancel: "Bearbeiten abbrechen",
		unavailable: "Diese Nachricht kann hier nicht bearbeitet werden.",
	},
});
