// The share link's page and its preview picture (docs/SHARING-PLAN.md).
//
// GET /view/<id> → the app's index.html, with the link's own preview card
// (title, description, picture) in place of the site-wide one, because link
// previewers read the HTML and never run the app. A bundle without meshes rides
// along inline, so the viewer needn't fetch /api/view itself. One with them is
// too big to hold the page up for: the page only tells the browser to start
// fetching it, and the app shows that it's loading.
//
// GET /api/preview/<id>.jpg → the picture saved in the bundle, when
// previewConfig.ts has pictures on.
//
// Both read the bundle through handleViewRequest, so they share its cache.
import { bundleHead, readBundleHead } from "../../src/share/bundleHead";
import { SHARE_PREVIEW_THUMBNAIL, THUMBNAIL_MAX_CHARS } from "../../src/share/previewConfig";
import { SHARE_ID_RE } from "./share";
import { handleViewRequest, type ViewDeps, type ViewEnv } from "./view";

export interface PageEnv extends ViewEnv {
  /** Pages' static files (the built app). */
  ASSETS: { fetch: (request: Request) => Promise<Response> };
}

/** The id of the inline bundle's <script>, read by shareClient.fetchShared. */
export const INLINE_BUNDLE_ID = "openpoly-share";

/** Long enough that a card isn't re-fetched every paste, short enough that an
 *  updated picture shows up the same day. The URL also carries the version. */
const PREVIEW_MAX_AGE = 3600;

interface Preview {
  name: string;
  isAssembly: boolean;
  parts: number;
  sharedAt: number;
  thumbnail: string | null;
  /** The bundle as served to the viewer, without the picture. Null when it
   *  carries meshes: the viewer fetches it. */
  inline: string | null;
}

/** What a card needs from a bundle, or null if it isn't one. */
export function previewOf(text: string, meshesCut = false): Preview | null {
  let b: {
    format?: unknown;
    root?: unknown;
    sharedAt?: unknown;
    card?: { name?: unknown; isAssembly?: unknown; parts?: unknown };
    docs?: Record<string, { name?: unknown; assembly?: { instances?: unknown[] } }>;
    thumbnail?: unknown;
  };
  const cut = bundleHead(text);
  const head = cut.head;
  // `text` may be a head already (loadPreview): its meshes were cut off before.
  const hasMeshes = cut.hasMeshes || meshesCut;
  try {
    b = JSON.parse(head);
  } catch {
    return null;
  }
  if (!b || b.format !== "openpoly-share" || typeof b.root !== "string") return null;
  const thumbnail = typeof b.thumbnail === "string" ? b.thumbnail : null;
  const sharedAt = typeof b.sharedAt === "number" ? b.sharedAt : 0;
  const nameOf = (n: unknown) => (typeof n === "string" && n.trim() ? n.trim() : "Untitled");
  // A link with a card: the head stops before the documents, and the viewer
  // fetches the bundle itself.
  const card = b.card;
  if (card && typeof card === "object") {
    const parts = typeof card.parts === "number" && card.parts >= 0 ? Math.floor(card.parts) : 0;
    return { name: nameOf(card.name), isAssembly: card.isAssembly === true, parts, sharedAt, thumbnail, inline: null };
  }
  if (!b.docs?.[b.root]) return null;
  const root = b.docs[b.root];
  const { thumbnail: _omit, ...rest } = b;
  return {
    name: nameOf(root.name),
    isAssembly: !!root.assembly,
    parts: Array.isArray(root.assembly?.instances) ? root.assembly.instances.length : 0,
    sharedAt,
    thumbnail,
    inline: hasMeshes ? null : thumbnail ? JSON.stringify(rest) : text,
  };
}

const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** JSON that can sit inside a <script> without ending it. */
const scriptSafe = (json: string) =>
  json.replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);

// The site-wide tags the page replaces. [^>] spans line breaks, so this holds
// however index.html is formatted.
const SITE_META = /\s*<meta\b[^>]*\b(?:property|name)="(?:og:[^"]*|twitter:[^"]*|description|robots)"[^>]*>/g;
const CANONICAL = /\s*<link\b[^>]*\brel="canonical"[^>]*>/g;
const TITLE = /<title>[\s\S]*?<\/title>/;

/** index.html with the card for one link. `preview` null = a link that
 *  doesn't work (any more): a plain, unnamed card. */
export function renderViewPage(html: string, preview: Preview | null, opts: { origin: string; id: string }): string {
  const pageUrl = `${opts.origin}/view/${opts.id}`;
  const title = preview ? `${preview.name} — Open Poly` : "Shared document — Open Poly";
  const description = !preview
    ? "A document shared from Open Poly, the free CAD app that runs in your browser."
    : `${
        preview.isAssembly
          ? `A 3D assembly${preview.parts ? ` of ${preview.parts} part${preview.parts === 1 ? "" : "s"}` : ""}`
          : "A 3D part"
      } shared from Open Poly. View it, measure it or copy it into your own workspace, right in your browser. No sign-up.`;
  const picture =
    preview?.thumbnail && SHARE_PREVIEW_THUMBNAIL
      ? {
          url: `${opts.origin}/api/preview/${opts.id}.jpg?v=${preview.sharedAt}`,
          alt: `“${preview.name}”, as shared from Open Poly.`,
        }
      : { url: `${opts.origin}/og.png`, alt: "Open Poly, parametric CAD in your browser." };
  const tag = (attr: "property" | "name", key: string, value: string) =>
    `<meta ${attr}="${key}" content="${escapeAttr(value)}" />`;
  const head = [
    tag("name", "robots", "noindex"),
    tag("name", "description", description),
    tag("property", "og:type", "website"),
    tag("property", "og:site_name", "Open Poly"),
    tag("property", "og:title", title),
    tag("property", "og:description", description),
    tag("property", "og:url", pageUrl),
    tag("property", "og:image", picture.url),
    tag("property", "og:image:width", "1200"),
    tag("property", "og:image:height", "630"),
    tag("property", "og:image:alt", picture.alt),
    tag("name", "twitter:card", "summary_large_image"),
    preview?.inline === null
      ? `<link rel="preload" as="fetch" href="/api/view/${escapeAttr(opts.id)}" crossorigin />`
      : "",
    preview?.inline
      ? `<script type="application/json" id="${INLINE_BUNDLE_ID}" data-id="${escapeAttr(opts.id)}">${scriptSafe(preview.inline)}</script>`
      : "",
  ]
    .filter(Boolean)
    .map((line) => `    ${line}\n`)
    .join("");
  return html
    .replace(SITE_META, "")
    .replace(CANONICAL, "")
    .replace(TITLE, () => `<title>${escapeAttr(title)}</title>`)
    .replace("</head>", () => `${head}  </head>`);
}

const pageHeaders = {
  "content-type": "text/html; charset=utf-8",
  // The page carries the bundle; the bundle itself is cached server-side.
  "cache-control": "no-cache",
  "x-robots-tag": "noindex",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/** What a card needs from the bundle behind a link, through /api/view's cache:
 *  read only as far as its meshes. Null if it's gone or isn't a bundle. */
async function loadPreview(origin: string, id: string, env: ViewEnv, deps: ViewDeps): Promise<Preview | null> {
  const res = await handleViewRequest(new Request(`${origin}/api/view/${id}`), env, deps);
  if (!res.ok) return null;
  const { head, hasMeshes } = await readBundleHead(res.body);
  return previewOf(head, hasMeshes);
}

export async function handleViewPage(request: Request, env: PageEnv, deps: ViewDeps = {}): Promise<Response> {
  const url = new URL(request.url);
  const shell = await env.ASSETS.fetch(new Request(new URL("/", url)));
  if (!shell.ok) return shell;
  const html = await shell.text();
  const id = url.pathname.replace(/^\/view\/?/, "").replace(/\/$/, "");
  let preview: Preview | null = null;
  if (SHARE_ID_RE.test(id)) {
    preview = await loadPreview(url.origin, id, env, deps).catch(() => null);
  }
  return new Response(renderViewPage(html, preview, { origin: url.origin, id }), { headers: pageHeaders });
}

export async function handlePreviewImage(request: Request, env: ViewEnv, deps: ViewDeps = {}): Promise<Response> {
  const notFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  if (!SHARE_PREVIEW_THUMBNAIL || request.method !== "GET") return notFound();
  const url = new URL(request.url);
  const id = url.pathname.replace(/^\/api\/preview\//, "").replace(/\.jpg$/, "");
  if (!SHARE_ID_RE.test(id)) return notFound();
  const data = (await loadPreview(url.origin, id, env, deps).catch(() => null))?.thumbnail;
  const m =
    data && data.length <= THUMBNAIL_MAX_CHARS ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(data) : null;
  if (!m) return notFound();
  const bin = atob(m[1]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, {
    headers: {
      "content-type": "image/jpeg",
      "cache-control": `public, max-age=${PREVIEW_MAX_AGE}`,
      "x-content-type-options": "nosniff",
    },
  });
}
