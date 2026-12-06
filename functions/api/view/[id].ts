// Cloudflare Pages Function: GET /api/view/<id> → a share link's document
// bundle, public and read-only. Logic in server/share/view.ts.
import { handleViewRequest, type ViewEnv } from "../../../server/share/view";

// Workers' `caches.default` (not in the DOM's CacheStorage type).
const edgeCache = (): Cache | null =>
  (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;

export const onRequest = (context: {
  request: Request;
  env: ViewEnv;
  waitUntil: (p: Promise<unknown>) => void;
}): Promise<Response> =>
  handleViewRequest(context.request, context.env, {
    cache: edgeCache(),
    waitUntil: (p) => context.waitUntil(p),
  });
