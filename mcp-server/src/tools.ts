// Registers the shared tools (src/agent/mcpTools.ts) on the local MCP server.
// Every call is forwarded over the WS hub to the live tab.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { TOOL_DEFS, toolPayload, toToolResult } from "../../src/agent/mcpTools.ts";
import type { ResultMsg } from "../../src/agent/protocol.ts";
import { HubError, type WsHub } from "./wsHub.ts";

async function forward(hub: Pick<WsHub, "request">, kind: "apply" | "read", payload: unknown): Promise<ResultMsg> {
  try {
    return await hub.request(kind, payload);
  } catch (err) {
    const kindTag = err instanceof HubError ? err.kind : "invalid_op";
    return {
      type: "result",
      id: "",
      ok: false,
      error: { message: String((err as Error).message ?? err), kind: kindTag },
    };
  }
}

/** Register every Operation tool + read tool on the server. */
export function registerBridgeTools(server: McpServer, hub: Pick<WsHub, "request">): void {
  for (const tool of TOOL_DEFS) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input.shape,
        annotations: { readOnlyHint: tool.kind === "read" },
      },
      async (args: Record<string, unknown>) =>
        toToolResult(tool, await forward(hub, tool.kind, toolPayload(tool, args)), 2) as CallToolResult,
    );
  }
}
