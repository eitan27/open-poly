// Cloudflare Pages Function: /mcp, the address an AI agent connects to.
// Logic in server/agent/http.ts; see functions/README.md for configuration.
import { handleMcpRequest, type AgentEnv } from "../server/agent/http";

export const onRequest = (context: { request: Request; env: AgentEnv }): Promise<Response> =>
  handleMcpRequest(context.request, context.env);
