// GET /api/view/<id> — the public, login-free read of a share link's bundle
// (see share.ts and docs/SHARING-PLAN.md).
//
// Every view runs this Function, cached or not: Pages has no cache in front of
// Functions. The Cache API still saves the KV read and the Drive call, and
// browsers keep the answer for 60 s, so a refresh costs nothing.
import { readBundleHead } from "../../src/share/bundleHead";
import type { KVLike } from "../drive/kv";
import { handleMockDrive } from "../drive/mockDrive";
import { blockedKey, isDriveBusy, SHARE_ID_RE, viewCacheKey, type ShareRecord } from "./share";

export interface ViewEnv {
  DRIVE_MODE?: string;
  DRIVE_KV?: KVLike;
  /** An API key restricted to the Drive API: reads public files with no
   *  login. Unset in google mode = sharing is off. */
  GOOGLE_API_KEY?: string;
}

export interface ViewDeps {
  fetch?: typeof fetch;
  /** The Cache API's cache, or null where there is none (tests, dev). */
  cache?: Cache | null;
  waitUntil?: (p: Promise<unknown>) => void;
}

export const VIEW_MAX_AGE = 60;

/** Whether links can be made and viewed here. Mock mode needs no key. */
export function sharingMode(env: ViewEnv): "google" | "mock" | null {
  if (!env.DRIVE_KV) return null;
  if (env.DRIVE_MODE === "mock") return "mock";
  if (env.DRIVE_MODE === "google" && env.GOOGLE_API_KEY) return "google";
  return null;
}

const json = (status: number, data: unknown, extra: HeadersInit = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      ...extra,
    },
  });

export async function handleViewRequest(request: Request, env: ViewEnv, deps: ViewDeps = {}): Promise<Response> {
  if (request.method !== "GET") return json(405, { error: "method" });
  const url = new URL(request.url);
  const id = url.pathname.replace(/^\/api\/view\/?/, "");
  const mode = sharingMode(env);
  if (!mode) return json(404, { error: "disabled" });
  if (!SHARE_ID_RE.test(id)) return json(404, { error: "gone" });

  const bundle = await readBundle(url, id, mode, env, deps);
  if (!bundle.ok) return bundle;
  // `?version`: only the version (`sharedAt`), for a page checking whether
  // it's out of date — read from the same cached bundle, so it costs no
  // Drive call when the bundle is cached, and the browser downloads bytes.
  if (url.searchParams.has("version")) {
    try {
      const { sharedAt } = JSON.parse((await readBundleHead(bundle.body)).head) as { sharedAt?: unknown };
      return json(200, { sharedAt: typeof sharedAt === "number" ? sharedAt : 0 });
    } catch {
      return json(502, { error: "upstream" });
    }
  }
  return bundle;
}

/** The bundle's response: from the cache, or Drive (then cached). */
async function readBundle(
  url: URL,
  id: string,
  mode: "google" | "mock",
  env: ViewEnv,
  deps: ViewDeps,
): Promise<Response> {
  const cache = deps.cache ?? null;
  const key = viewCacheKey(url.origin, id);
  const hit = cache ? await cache.match(key) : undefined;
  if (hit) return hit;

  const raw = await env.DRIVE_KV!.get(`share:${id}`);
  if (!raw) return json(404, { error: "gone" });
  const { fileId, sub } = JSON.parse(raw) as ShareRecord;
  // Its owner's links are turned off (share.ts blockedKey). Checked only
  // here, past the cache: a block reaches every view within the cache's
  // minute (and KV's own minute to spread), for no read on a cached view.
  if (sub && (await env.DRIVE_KV!.get(blockedKey(sub)))) return json(404, { error: "blocked" });

  let res: Response;
  try {
    res =
      mode === "mock"
        ? await handleMockDrive(
            new Request(`${url.origin}/api/mock-drive/drive/v3/files/${fileId}?alt=media&key=mock`),
            env.DRIVE_KV!,
          )
        : await (deps.fetch ?? fetch)(
            `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&key=${encodeURIComponent(env.GOOGLE_API_KEY!)}`,
          );
  } catch {
    return json(502, { error: "upstream" });
  }
  // Too many downloads or requests (a popular link): busy, not gone.
  if (res.status === 429 || (await isDriveBusy(res))) return json(503, { error: "busy" }, { "retry-after": "60" });
  // Not public any more, trashed or deleted — in Drive itself, or by a stop
  // whose KV delete hasn't reached this colo yet.
  if (res.status === 404 || res.status === 403) return json(404, { error: "gone" });
  if (!res.ok) return json(502, { error: "upstream" });

  const out = new Response(res.body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": `public, max-age=${VIEW_MAX_AGE}`,
      "x-robots-tag": "noindex",
      "x-content-type-options": "nosniff",
    },
  });
  if (cache) {
    const put = cache.put(key, out.clone()).catch(() => undefined);
    if (deps.waitUntil) deps.waitUntil(put);
    else await put;
  }
  return out;
}
