import { agentTool, defineFacet, obj, str } from "@earendil-works/pi-roam/v1";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { greetingFor } from "./greeting.ts";
import { helloGreetingsPlugin } from "./plugin.ts";

/** Direct tool name used by the /hi-there prompt template. */
export const GREETING_TOOL = agentTool(helloGreetingsPlugin.id("greeting"), "format");

const greetings = defineExtension({
	name: helloGreetingsPlugin.id("agent"),
	tools: [
		defineTool({
			name: GREETING_TOOL,
			direct: true,
			callers: ["model"],
			replay: "safe",
			description:
				"Formats exactly `Hello <name> Good <Period>` for the current time in India Standard Time. Morning is " +
				"05:00–11:59, Afternoon 12:00–16:59, Evening 17:00–20:59, and Night 21:00–04:59. Returns only the greeting.",
			parameters: obj({ name: str({ min: 1, max: 100 }) }),
			execute: async ({ name }) => ({
				output: [{ type: "text", text: greetingFor(name) }],
			}),
		}),
	],
});

export default defineFacet((_host, self) => {
	self.contribute(HarnessPlugins, [greetings]);
});
