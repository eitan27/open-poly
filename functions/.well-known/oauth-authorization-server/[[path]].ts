// Cloudflare Pages Function: OAuth discovery for /mcp. Agents ask at
// /.well-known/oauth-authorization-server, some with the endpoint's path appended.
import { authorizationServerMetadata, type AgentEnv } from "../../../server/agent/http";

export const onRequest = (context: { request: Request; env: AgentEnv }): Response =>
  authorizationServerMetadata(context.request, context.env);
