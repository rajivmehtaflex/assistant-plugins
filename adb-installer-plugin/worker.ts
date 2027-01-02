// Worker facet: registers `open_apk_installer` directly in every session's agent
// (no Thing creation and no Admin elevation required).
import { defineFacet, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { APP_ROUTE_PATH, OPEN_INSTALLER_TOOL } from "./contract.ts";
import { adbInstallerPlugin } from "./plugin.ts";

const DESCRIPTION =
	"Shows an interactive Web APK Installer card with an Open button directly in the chat transcript. Clicking Open launches the WebUSB APK Installer UI in a modal pop-up. Requires no permissions or widgets.";

export default defineFacet((_host, self) => {
	const openTool = defineTool({
		name: OPEN_INSTALLER_TOOL,
		direct: true,
		description: DESCRIPTION,
		parameters: obj({
			note: opt(str({ max: 200 })),
		}),
		structuredOutputSchema: obj({
			url: str(),
			title: str(),
			note: opt(str()),
		}),
		replay: "safe",
		execute: async ({ note }) =>
			answered({
				url: APP_ROUTE_PATH,
				title: "Web APK Installer",
				...(note === undefined ? {} : { note }),
			}),
	});

	self.contribute(HarnessPlugins, [
		defineExtension({
			name: adbInstallerPlugin.id("agent"),
			tools: [openTool],
		}),
	]);
});
