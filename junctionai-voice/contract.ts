import { bool, method, obj, oneOf, Server, type Static, str } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "./plugin.ts";

export const VoiceLang = oneOf("en", "gu");
export type VoiceLang = Static<typeof VoiceLang>;

export const CleanupResult = obj({
	text: str(),
	usedLlm: bool(),
	reason: str(),
});
export type CleanupResult = Static<typeof CleanupResult>;

export const voiceMessages = voicePlugin.messages({
	en: {
		tickClean: "Polish voice transcripts with AI",
	},
});

export const VoiceCleanup = voicePlugin.remote("cleanup", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		ready: bool(),
	},
	methods: {
		clean: method(obj({ text: str(), lang: VoiceLang }), CleanupResult),
	},
	ticks: {
		polish: { label: voiceMessages.message("tickClean"), gives: ["clean"] },
	},
});
