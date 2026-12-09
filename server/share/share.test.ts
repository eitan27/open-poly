// Share links end to end, in-process, in mock mode: a browser connects Drive,
// uploads a bundle file the way the app does, asks the broker for a link, and
// an anonymous visitor reads it through /api/view.
import { describe, expect, it } from "vitest";
import { handleDriveRequest, type DriveEnv } from "../drive/broker";
import { memoryKV } from "../drive/kv";
import { handleMockDrive } from "../drive/mockDrive";
import { blockedKey } from "./share";
import { handleViewRequest } from "./view";

const ORIGIN = "http://localhost:5173";

/** The Cache API's surface, in memory. */
function memoryCache() {
  const m = new Map<string, Response>();
  return {
    m,
    cache: {
      async match(k: string) {
        return m.get(k)?.clone();
      },
      async put(k: string, r: Response) {
        m.set(k, r);
      },
      async delete(k: string) {
        return m.delete(k);
      },
    } as unknown as Cache,
  };
}

function browser(env: DriveEnv, cache: Cache | null = null) {
  const jar = new Map<string, string>();
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await handleDriveRequest(new Request(new URL(path, ORIGIN), { ...init, headers }), env, { cache });
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";")[0];
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    return res;
  };
  const post = (path: string, body: unknown = {}) =>
    send(path, {
      method: "POST",
      headers: { "x-openpoly": "1", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const connect = async (email: string) => {
    let res = await send("/api/drive/auth/start?mode=popup");
    for (let hops = 0; hops < 6; hops++) {
      const loc = res.headers.get("location");
      if (!loc) return;
      const next = new URL(loc, ORIGIN);
      if (next.pathname.endsWith("/consent")) {
        const q = new URLSearchParams({
          state: next.searchParams.get("state")!,
          redirect_uri: next.searchParams.get("redirect_uri")!,
          email,
          decision: "allow",
          drive: "on",
        });
        res = await send(`/api/drive/mock/approve?${q}`);
      } else res = await send(next.toString());
    }
  };
  /** A file in this user's mock Drive, as the app would create it. */
  const createFile = async (appProperties: Record<string, string>, content: string) => {
    const { accessToken } = (await (await post("/api/drive/token")).json()) as { accessToken: string };
    const res = await handleMockDrive(
      new Request(`${ORIGIN}/api/mock-drive/drive/v3/files`, {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "x.json", mimeType: "application/json", appProperties }),
      }),
      env.DRIVE_KV!,
    );
    const { id } = (await res.json()) as { id: string };
    // Content via a resumable-less path: the mock keeps content on upload only,
    // so write it straight into the stored record.
    const k = (await env.DRIVE_KV!.list({ prefix: "mockdrive:" })).keys.find((x) => x.name.endsWith(`:${id}`))!;
    const f = JSON.parse((await env.DRIVE_KV!.get(k.name))!);
    await env.DRIVE_KV!.put(k.name, JSON.stringify({ ...f, content }));
    return id;
  };
  return { send, post, connect, createFile };
}

const view = (env: DriveEnv, id: string) => handleViewRequest(new Request(`${ORIGIN}/api/view/${id}`), env);

describe("share links (mock mode)", () => {
  it("creates a link, serves it anonymously, and stops it", async () => {
    const env: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    const a = browser(env);
    await a.connect("a@example.com");
    const fileId = await a.createFile({ openpolyKind: "share" }, '{"format":"openpoly-share"}');

    const created = await a.post("/api/drive/share/create", { fileId });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    expect(id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(id).not.toContain(fileId);

    // Asking again returns the same link.
    expect(((await (await a.post("/api/drive/share/create", { fileId })).json()) as { id: string }).id).toBe(id);

    const seen = await view(env, id);
    expect(seen.status).toBe(200);
    expect(seen.headers.get("x-robots-tag")).toBe("noindex");
    expect(seen.headers.get("cache-control")).toContain("max-age=60");
    expect(await seen.text()).toBe('{"format":"openpoly-share"}');

    // Another account can't stop it.
    const b = browser(env);
    await b.connect("b@example.com");
    expect((await b.post("/api/drive/share/delete", { id })).status).toBe(403);
    expect((await view(env, id)).status).toBe(200);

    expect((await a.post("/api/drive/share/delete", { id })).status).toBe(200);
    const gone = await view(env, id);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "gone" });
    // Stopping again is fine.
    expect((await a.post("/api/drive/share/delete", { id })).status).toBe(200);
  });

  it("turns off a blocked account's links, and its making new ones, until unblocked", async () => {
    const env: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    const a = browser(env);
    await a.connect("a@example.com");
    const one = await a.createFile({ openpolyKind: "share" }, '{"n":1}');
    const two = await a.createFile({ openpolyKind: "share" }, '{"n":2}');
    const { id } = (await (await a.post("/api/drive/share/create", { fileId: one })).json()) as { id: string };
    const b = browser(env);
    await b.connect("b@example.com");
    const other = await b.createFile({ openpolyKind: "share" }, '{"n":3}');
    const { id: bId } = (await (await b.post("/api/drive/share/create", { fileId: other })).json()) as { id: string };

    // The link leads to its owner, and the owner to their email.
    const { sub } = JSON.parse((await env.DRIVE_KV!.get(`share:${id}`))!) as { sub: string };
    expect(JSON.parse((await env.DRIVE_KV!.get(`user:${sub}`))!).email).toBe("a@example.com");
    await env.DRIVE_KV!.put(blockedKey(sub), JSON.stringify({ at: 1 }));

    const blocked = await view(env, id);
    expect(blocked.status).toBe(404);
    expect(blocked.headers.get("cache-control")).toBe("no-store");
    expect(await blocked.json()).toEqual({ error: "blocked" });
    expect(await (await view(env, `${id}?version`)).json()).toEqual({ error: "blocked" });
    const refused = await a.post("/api/drive/share/create", { fileId: two });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "blocked" });
    // Another account's links are untouched; the owner can still stop theirs.
    expect((await view(env, bId)).status).toBe(200);

    await env.DRIVE_KV!.delete(blockedKey(sub));
    expect((await view(env, id)).status).toBe(200);
    expect((await a.post("/api/drive/share/delete", { id })).status).toBe(200);
  });

  it("stops a link named by its bundle's file, when the file never got the link's id", async () => {
    const env: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    const a = browser(env);
    await a.connect("a@example.com");
    const fileId = await a.createFile({ openpolyKind: "share" }, '{"n":1}');
    const { id } = (await (await a.post("/api/drive/share/create", { fileId })).json()) as { id: string };
    // Another account can't stop it by its file either.
    const b = browser(env);
    await b.connect("b@example.com");
    expect((await b.post("/api/drive/share/delete", { fileId })).status).toBe(403);
    expect((await view(env, id)).status).toBe(200);

    expect((await a.post("/api/drive/share/delete", { fileId })).status).toBe(200);
    expect((await view(env, id)).status).toBe(404);
    // A file with no link on record: fine, nothing to stop.
    expect((await a.post("/api/drive/share/delete", { fileId })).status).toBe(200);
    expect((await a.post("/api/drive/share/delete", { fileId: "../x" })).status).toBe(400);
  });

  it("refuses a file that isn't a share bundle, or isn't the user's", async () => {
    const env: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    const a = browser(env);
    await a.connect("a@example.com");
    const doc = await a.createFile({ openpolyKind: "doc" }, "{}");
    expect((await a.post("/api/drive/share/create", { fileId: doc })).status).toBe(400);

    const b = browser(env);
    await b.connect("b@example.com");
    const bundle = await a.createFile({ openpolyKind: "share" }, "{}");
    expect((await b.post("/api/drive/share/create", { fileId: bundle })).status).toBe(404);
    expect((await b.post("/api/drive/share/create", { fileId: "../etc" })).status).toBe(400);
  });

  it("needs a session and the CSRF header", async () => {
    const env: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    const a = browser(env);
    expect((await a.post("/api/drive/share/create", { fileId: "abcdefghijkl" })).status).toBe(401);
    await a.connect("a@example.com");
    const res = await a.send("/api/drive/share/create", { method: "POST", body: "{}" });
    expect(res.status).toBe(403);
  });

  it("goes dark when the permission is removed in Drive itself", async () => {
    const env: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    const a = browser(env);
    await a.connect("a@example.com");
    const fileId = await a.createFile({ openpolyKind: "share" }, "{}");
    const { id } = (await (await a.post("/api/drive/share/create", { fileId })).json()) as { id: string };
    const { accessToken } = (await (await a.post("/api/drive/token")).json()) as { accessToken: string };
    await handleMockDrive(
      new Request(`${ORIGIN}/api/mock-drive/drive/v3/files/${fileId}/permissions/anyoneWithLink`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
      }),
      env.DRIVE_KV!,
    );
    expect((await view(env, id)).status).toBe(404);
  });

  it("is off in google mode without an API key, and rejects malformed ids", async () => {
    const google: DriveEnv = { DRIVE_MODE: "google", DRIVE_KV: memoryKV() };
    expect(await (await view(google, "a".repeat(22))).json()).toEqual({ error: "disabled" });
    const mock: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    expect((await view(mock, "short")).status).toBe(404);
  });

  it("reads Google with the API key and maps its failures", async () => {
    const kv = memoryKV();
    await kv.put("share:" + "b".repeat(22), JSON.stringify({ fileId: "FILE1234567", sub: "s", createdAt: 0 }));
    const env = { DRIVE_MODE: "google", DRIVE_KV: kv, GOOGLE_API_KEY: "k&y" };
    const urls: string[] = [];
    let status = 200;
    const fetchFn = (async (u: string) => {
      urls.push(u);
      return new Response(status === 200 ? "BUNDLE" : "no", { status });
    }) as typeof fetch;
    const get = () => handleViewRequest(new Request(`${ORIGIN}/api/view/${"b".repeat(22)}`), env, { fetch: fetchFn });
    expect(await (await get()).text()).toBe("BUNDLE");
    expect(urls[0]).toBe("https://www.googleapis.com/drive/v3/files/FILE1234567?alt=media&key=k%26y");
    status = 403;
    expect((await get()).status).toBe(404);
    status = 429;
    expect((await get()).status).toBe(503);
    status = 500;
    expect((await get()).status).toBe(502);
  });

  it("calls a quota or rate-limit 403 busy, not gone; answers ?version from the bundle", async () => {
    const kv = memoryKV();
    await kv.put("share:" + "c".repeat(12), JSON.stringify({ fileId: "FILE1234567", sub: "s", createdAt: 0 }));
    const env = { DRIVE_MODE: "google", DRIVE_KV: kv, GOOGLE_API_KEY: "k" };
    let reply = () => new Response(JSON.stringify({ format: "openpoly-share", sharedAt: 42, docs: {} }));
    const fetchFn = (async () => reply()) as typeof fetch;
    const get = (q = "") =>
      handleViewRequest(new Request(`${ORIGIN}/api/view/${"c".repeat(12)}${q}`), env, { fetch: fetchFn });
    expect(await (await get("?version")).json()).toEqual({ sharedAt: 42 });
    const forbidden = (reason: string) => () =>
      new Response(JSON.stringify({ error: { code: 403, errors: [{ reason }] } }), { status: 403 });
    reply = forbidden("downloadQuotaExceeded");
    expect((await get()).status).toBe(503);
    reply = forbidden("userRateLimitExceeded");
    expect((await get("?version")).status).toBe(503);
    reply = forbidden("forbidden");
    expect(await (await get()).json()).toEqual({ error: "gone" });
  });

  it("serves repeat views from the cache, and evicts on update and on stop", async () => {
    const env: DriveEnv = { DRIVE_MODE: "mock", DRIVE_KV: memoryKV() };
    const { m, cache } = memoryCache();
    const a = browser(env, cache);
    await a.connect("a@example.com");
    const fileId = await a.createFile({ openpolyKind: "share" }, "v1");
    const { id } = (await (await a.post("/api/drive/share/create", { fileId })).json()) as { id: string };
    const cachedView = () => handleViewRequest(new Request(`${ORIGIN}/api/view/${id}`), env, { cache });
    expect(await (await cachedView()).text()).toBe("v1");
    expect(m.size).toBe(1);
    // A new version is written, and asking for the link again evicts the copy.
    const k = (await env.DRIVE_KV!.list({ prefix: "mockdrive:" })).keys.find((x) => x.name.endsWith(`:${fileId}`))!;
    await env.DRIVE_KV!.put(
      k.name,
      JSON.stringify({ ...JSON.parse((await env.DRIVE_KV!.get(k.name))!), content: "v2" }),
    );
    expect(await (await cachedView()).text()).toBe("v1");
    await a.post("/api/drive/share/create", { fileId });
    expect(await (await cachedView()).text()).toBe("v2");
    await a.post("/api/drive/share/delete", { id });
    expect(m.size).toBe(0);
    expect((await cachedView()).status).toBe(404);
  });
});
