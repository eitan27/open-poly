// Cloudflare Pages Function: GET /view/<id> → the app's page, with the share
// link's own preview card and its bundle inline. Logic in server/share/page.ts.
import { handleViewPage, type PageEnv } from "../../server/share/page";

const edgeCache = (): Cache | null =>
  (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;

export const onRequest = (context: {
  request: Request;
  env: PageEnv;
  waitUntil: (p: Promise<unknown>) => void;
}): Promise<Response> =>
  handleViewPage(context.request, context.env, {
    cache: edgeCache(),
    waitUntil: (p) => context.waitUntil(p),
  });
