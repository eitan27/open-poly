// The share link's page (its preview card and inline bundle) and its preview
// picture. The bundle is served from the view cache, as on a warm colo.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { memoryKV } from "../drive/kv";
import { SHARE_PREVIEW_THUMBNAIL } from "../../src/share/previewConfig";
import { handlePreviewImage, handleViewPage, previewOf, renderViewPage } from "./page";
import { viewCacheKey } from "./share";

const ORIGIN = "https://openpoly.dev";
const ID = "AbCdEfGhIjKlMnOpQrStUv";
const HTML = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

const bundle = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: "openpoly-share",
    version: 1,
    root: "a",
    sharedAt: 1234,
    docs: {
      a: {
        format: "openpoly-doc",
        version: 2,
        name: 'Rover <arm> & "base"',
        doc: {},
        assembly: { instances: [1, 2, 3] },
      },
      p: { format: "openpoly-doc", version: 1, name: "Wheel", doc: {} },
    },
    thumbnail: JPEG,
    ...over,
  });

function served(text: string | null) {
  const m = new Map<string, Response>();
  if (text) m.set(viewCacheKey(ORIGIN, ID), new Response(text, { headers: { "content-type": "application/json" } }));
  return {
    env: {
      DRIVE_MODE: "mock",
      DRIVE_KV: memoryKV(),
      ASSETS: { fetch: async () => new Response(HTML, { headers: { "content-type": "text/html" } }) },
    },
    deps: {
      cache: {
        match: async (k: string) => m.get(k)?.clone(),
        put: async () => undefined,
      } as unknown as Cache,
    },
  };
}

const metas = (html: string, key: string) =>
  [...html.matchAll(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`, "g"))].map((x) => x[1]);

describe("share link page", () => {
  it("replaces the site's card with the link's own", async () => {
    const { env, deps } = served(bundle());
    const res = await handleViewPage(new Request(`${ORIGIN}/view/${ID}`), env, deps);
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const html = await res.text();
    expect(metas(html, "og:title")).toEqual(["Rover &lt;arm&gt; &amp; &quot;base&quot; — Open Poly"]);
    expect(metas(html, "og:description")[0]).toMatch(/^A 3D assembly of 3 parts shared from Open Poly/);
    expect(metas(html, "description")).toHaveLength(1);
    expect(metas(html, "og:url")).toEqual([`${ORIGIN}/view/${ID}`]);
    expect(metas(html, "twitter:card")).toEqual(["summary_large_image"]);
    expect(metas(html, "og:image")).toEqual([
      SHARE_PREVIEW_THUMBNAIL ? `${ORIGIN}/api/preview/${ID}.jpg?v=1234` : `${ORIGIN}/og.png`,
    ]);
    expect(html).not.toContain('rel="canonical"');
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html).toContain("<title>Rover &lt;arm&gt; &amp; &quot;base&quot; — Open Poly</title>");
    // The app still boots.
    expect(html).toContain('<div id="root"></div>');
  });

  it("carries the bundle inline, without the picture, safe inside <script>", async () => {
    const { env, deps } = served(bundle());
    const html = await (await handleViewPage(new Request(`${ORIGIN}/view/${ID}`), env, deps)).text();
    const m = /<script type="application\/json" id="openpoly-share" data-id="([^"]+)">([\s\S]*?)<\/script>/.exec(html)!;
    expect(m[1]).toBe(ID);
    expect(m[2]).not.toContain("<");
    const inline = JSON.parse(m[2]);
    expect(inline.docs.a.name).toBe('Rover <arm> & "base"');
    expect(inline.thumbnail).toBeUndefined();
  });

  it("leaves a bundle with meshes for the viewer to fetch, and starts that fetch", async () => {
    const { env, deps } = served(bundle({ meshes: "AAAA" }));
    const html = await (await handleViewPage(new Request(`${ORIGIN}/view/${ID}`), env, deps)).text();
    expect(html).toContain(`<link rel="preload" as="fetch" href="/api/view/${ID}" crossorigin />`);
    expect(html).not.toContain('id="openpoly-share"');
    expect(metas(html, "og:title")[0]).toContain("Rover");
  });

  it("falls back to the stock picture when the bundle has none", async () => {
    const { env, deps } = served(bundle({ thumbnail: undefined }));
    const html = await (await handleViewPage(new Request(`${ORIGIN}/view/${ID}`), env, deps)).text();
    expect(metas(html, "og:image")).toEqual([`${ORIGIN}/og.png`]);
  });

  it("a dead or malformed link still gets the app, with a plain card", async () => {
    for (const path of [`/view/${ID}`, "/view/short", "/view/"]) {
      const { env, deps } = served(null);
      const html = await (await handleViewPage(new Request(`${ORIGIN}${path}`), env, deps)).text();
      expect(metas(html, "og:title")).toEqual(["Shared document — Open Poly"]);
      expect(html).not.toContain('id="openpoly-share"');
      expect(html).toContain('<div id="root"></div>');
    }
  });

  it("reads a link's card, not its documents, and leaves the bundle for the viewer", () => {
    const p = previewOf(
      JSON.stringify({
        format: "openpoly-share",
        root: "a",
        sharedAt: 7,
        card: { name: " Rig ", isAssembly: true, parts: 12 },
      }),
    )!;
    expect(p).toMatchObject({ name: "Rig", isAssembly: true, parts: 12, sharedAt: 7, inline: null });
    const html = renderViewPage(HTML, p, { origin: ORIGIN, id: ID });
    expect(metas(html, "og:description")[0]).toMatch(/^A 3D assembly of 12 parts/);
    expect(html).not.toContain('id="openpoly-share"');
  });

  it("names a single part as a part", () => {
    const p = previewOf(
      JSON.stringify({ format: "openpoly-share", root: "p", docs: { p: { name: "Bracket" } }, sharedAt: 1 }),
    )!;
    const html = renderViewPage(HTML, p, { origin: ORIGIN, id: ID });
    expect(metas(html, "og:description")[0]).toMatch(/^A 3D part shared/);
    expect(p.inline).toContain("Bracket");
  });
});

describe("share link preview picture", () => {
  it.runIf(SHARE_PREVIEW_THUMBNAIL)("serves the bundle's JPEG", async () => {
    const { env, deps } = served(bundle());
    const res = await handlePreviewImage(new Request(`${ORIGIN}/api/preview/${ID}.jpg?v=1234`), env, deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  });

  it("404s with no picture, a non-JPEG one, or a dead link", async () => {
    for (const text of [
      bundle({ thumbnail: undefined }),
      bundle({ thumbnail: "data:image/svg+xml;base64,PHN2Zz4=" }),
      null,
    ]) {
      const { env, deps } = served(text);
      const res = await handlePreviewImage(new Request(`${ORIGIN}/api/preview/${ID}.jpg`), env, deps);
      expect(res.status).toBe(404);
    }
  });
});
