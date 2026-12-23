// Cloudflare Pages Function: OAuth discovery for /mcp. Agents ask at
// /.well-known/oauth-protected-resource, some with the endpoint's path appended.
import { protectedResourceMetadata, type AgentEnv } from "../../../server/agent/http";

export const onRequest = (context: { request: Request; env: AgentEnv }): Response =>
  protectedResourceMetadata(context.request, context.env);
