# MCP Apps

Connects to Streamable HTTP MCP servers that advertise the `io.modelcontextprotocol/ui` extension and renders `ui://` HTML resources in sandboxed (`sandbox="allow-scripts"`) opaque-origin iframes with an interactive JSON-RPC 2.0 `postMessage` bridge and bounded diagnostic traces.

## Passing the MCP URL

1. **In the UI**: Open **+ New → MCP App server** in a workspace's Settings and enter the Streamable HTTP MCP URL (`https://example.com/mcp`), or open an existing MCP App server's **Settings** to update or clear its URL (`configureUrl`).
2. **Via agent tools**: Use the `acme__mcp_apps__server__make` tool with `{ name, url }` or `acme__mcp_apps__server__configure` with `{ server, url }`, then list and call tools with `list_tools` and `call_tool`. Tools that return a `ui://` resource render inline in the chat transcript.
3. **Via declarative config**: Configure `acme.mcp-apps.json` to keep MCP App server entries synchronized automatically.

## Viewing traces

Open an MCP App server and switch to the **Diagnostics** view (requires Admin access on the server) to inspect bounded client and server trace events (`Time`, `Trace ID`, `Source`, `Level`, `Event`, `Duration`, and `Detail`). Client bridge warnings and iframe errors are also forwarded into `recordClientTrace` and Pi Roam's error reporter.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

`npm run test:page` runs the view in a page of a real browser: it needs Chrome or Chromium (`CHROMIUM_BIN` names one it doesn't find by itself).

## Example project

[`ref/mcp-web-app-example.zip`](ref/mcp-web-app-example.zip) contains a small FastMCP app that advertises the MCP Apps
extension and can be connected to this plugin. The example includes its own setup and local verification instructions.
