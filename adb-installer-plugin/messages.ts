// Localized strings for the Web APK Installer plugin.
import { adbInstallerPlugin } from "./plugin.ts";

export const messages = adbInstallerPlugin.messages({
	en: {
		title: "Web APK Installer",
		subtitle: "WebUSB Android App Installer • Ready",
		open: "Open",
		popOut: "Pop out ↗",
		close: "Close",
		cardVerb: "Ready: Web APK Installer",
		cardRunning: "Preparing Web APK Installer",
		cardSummary: (count: number) =>
			count === 1 ? "Opened Web APK Installer" : `Opened Web APK Installer ${count} times`,
		cardDescription: "WebUSB Android App Installer • Ready",
		tickRead: "Scan the current project folder for APK files",
	},
});
