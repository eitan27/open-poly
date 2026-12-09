// Cloudflare Pages Function: GET /api/preview/<id>.jpg → a share link's
// preview picture (when previewConfig.ts has them on). Logic in
// server/share/page.ts.
import { handlePreviewImage } from "../../../server/share/page";
import type { ViewEnv } from "../../../server/share/view";

const edgeCache = (): Cache | null =>
  (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;

export const onRequest = (context: {
  request: Request;
  env: ViewEnv;
  waitUntil: (p: Promise<unknown>) => void;
}): Promise<Response> =>
  handlePreviewImage(context.request, context.env, {
    cache: edgeCache(),
    waitUntil: (p) => context.waitUntil(p),
  });
