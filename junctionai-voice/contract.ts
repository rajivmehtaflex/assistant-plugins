import { arr, bool, int, method, obj, oneOf, Server, type Static, str } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "./plugin.ts";

export const VoiceLang = oneOf("en", "gu");
export type VoiceLang = Static<typeof VoiceLang>;

export const CleanupResult = obj({
	text: str(),
	usedLlm: bool(),
	reason: str(),
});
export type CleanupResult = Static<typeof CleanupResult>;

export const VoiceSettings = obj({
	aiCleanDefault: bool(),
	model: str(),
	defaultLang: VoiceLang,
	silenceMs: int(),
	keySource: oneOf("custom", "provider", "env", "none"),
});
export type VoiceSettings = Static<typeof VoiceSettings>;

export const AssetStatus = obj({
	name: str(),
	state: oneOf("bundled", "cached", "missing"),
	bytes: int(),
});
export type AssetStatus = Static<typeof AssetStatus>;

export const HealthReport = obj({
	checkedAt: str(),
	keySource: oneOf("custom", "provider", "env", "none"),
	llmStatus: oneOf("ok", "error", "skipped"),
	llmLatencyMs: int(),
	llmDetail: str(),
	assets: arr(AssetStatus),
});
export type HealthReport = Static<typeof HealthReport>;

export const voiceMessages = voicePlugin.messages({
	en: {
		tickClean: "Use AI voice cleanup and settings",
	},
});

export const VoiceCleanup = voicePlugin.remote("cleanup", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		ready: bool(),
		settings: VoiceSettings,
	},
	methods: {
		clean: method(obj({ text: str(), lang: VoiceLang }), CleanupResult),
		saveSettings: method(
			obj({
				aiCleanDefault: bool(),
				model: str(),
				defaultLang: VoiceLang,
				silenceMs: int(),
				apiKey: str(),
				clearApiKey: bool(),
			}),
			VoiceSettings,
		),
		checkHealth: method(obj({}), HealthReport),
		downloadAsset: method(obj({ name: str() }), AssetStatus),
	},
	ticks: {
		polish: { label: voiceMessages.message("tickClean"), gives: ["clean", "saveSettings", "checkHealth", "downloadAsset"] },
	},
});
