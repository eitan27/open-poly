// Cloudflare Pages Function: /api/agent/* → the agent connection's OAuth
// endpoints and the WebSocket the app's tab dials. Logic in server/agent/http.ts.
import { handleAgentApi, type AgentEnv } from "../../../server/agent/http";

export const onRequest = (context: { request: Request; env: AgentEnv }): Promise<Response> =>
  handleAgentApi(context.request, context.env);
