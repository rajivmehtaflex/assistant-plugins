// The MCP Apps plugin's localized texts. Imported by contract.ts and UI/server facets.

import { mcpAppsPlugin } from "./plugin.ts";

/** The plugin's message catalog, by key. */
export const messages = mcpAppsPlugin.messages({
	en: {
		kindTitle: "MCP App server",
		viewPreview: "Interactive Preview",
		viewDiagnostics: "Diagnostics",
		tickRead: "See server status and tools",
		tickUse: "Call tools and open app UI",
		tickConfigure: "Configure server address",
		tickDiagnostics: "View diagnostic traces",
		urlLabel: "Server URL",
		urlPlaceholder: "https://example.com/mcp",
		saveUrl: "Save",
		unconfigured: "Not configured",
		connecting: "Connecting…",
		connected: "Connected",
		failed: "Connection failed",
		uiSupported: "MCP Apps UI supported",
		uiUnsupported: "Text-only (no io.modelcontextprotocol/ui)",
		noTools: "No tools discovered.",
		noPreview: "Configure a server URL and run a UI tool to preview.",
		openPreview: "Open Preview",
		toolsTitle: "MCP App tools",
		toolsNote: "Agents connect to configured MCP App servers, list tools, and run UI-enabled tools.",
		toolsHidden: "Disabled here: agents here and below get no MCP App tools.",
		toolConfig: "Read server status and configuration",
		toolConfigure: "Configure server URL",
		toolAdminOnly: "Only where agents are Admin.",
		toolListTools: "List server tools",
		toolCallTool: "Call server tools",
		toolMake: "Create MCP App servers",
	},
});
