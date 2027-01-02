// Localized strings for the Flow Visualizer plugin.
import { flowVisualizerPlugin } from "./plugin.ts";

export const messages = flowVisualizerPlugin.messages({
	en: {
		title: "Flow Visualizer",
		open: "Open",
		popOut: "Pop out ↗",
		close: "Close",
		cardVerb: "Flow trace started",
		cardRunning: "Starting flow trace",
		cardSummary: (count: number) => (count === 1 ? "Started 1 flow trace" : `Started ${count} flow traces`),
		cardDescription: "Live sequence diagram • Click Open to inspect",
		agentMonitor: "@Pi agent flow",
	},
});
