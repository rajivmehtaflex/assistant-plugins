// Stores each guestbook entry in the Things layer before its make commits.
import { ChordError, defineFacet, invalid, nul, union, Workspace } from "@earendil-works/pi-roam/v1";
import { serveSelections, thingServer } from "@earendil-works/pi-roam/v1/server";
import { GuestbookEntries, GuestbookEntry, GuestbookEntryData } from "./contract.ts";
import { messages } from "./messages.ts";
import { sqliteGuestbookPlugin } from "./plugin.ts";

// Use the public kind name so the server facet can load independently of the sessions plugin.
const SESSION_WORKSPACE_KIND = "pi.sessions.session";

const EntryValue = sqliteGuestbookPlugin.thingValue(GuestbookEntry, "entry-data", {
	version: 1,
	schema: union([GuestbookEntryData, nul()]),
	empty: null,
});

export default defineFacet((host) => {
	serveSelections(host, [GuestbookEntries]);
	thingServer(host, GuestbookEntry, {
		values: [EntryValue],
		implement: ({ thing, self }) => {
			const entry = EntryValue.at(self, thing).value;
			const read = () => {
				const value = entry.value;
				if (value === null)
					throw new ChordError({ code: "unavailable", message: "Guestbook entry data is missing" });
				return value;
			};
			return {
				entry: async () => read(),
			};
		},
		making: async ({ thing, workspace, input, by }, ctx) => {
			const place = await ctx.get(Workspace, { workspace });
			if (place.info.value.kind !== SESSION_WORKSPACE_KIND) {
				throw invalid("args", "Guestbook entries can only be posted in a session.");
			}
			const text = input.text.trim();
			if (text.length === 0) {
				throw invalid("args", "Write a note before adding it.", { message: messages.message("textRequired") });
			}
			if (Array.from(text).length > 500) {
				throw invalid("args", "Keep the note to 500 characters or fewer.", {
					message: messages.message("tooLong"),
				});
			}
			await EntryValue.start(thing, { text, author: by, postedAt: Date.now() }, ctx);
		},
	});
});
