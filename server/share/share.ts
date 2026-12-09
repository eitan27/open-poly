// Public read-only share links: the server half (the plan is
// docs/SHARING-PLAN.md).
//
// The browser uploads a bundle file (the shared document, plus an assembly's
// part documents) to the user's Drive, then asks for a link. Here:
//   create — prove the file is this user's own Open Poly share bundle by
//            reading it AS them, grant `anyone`/`reader` on it, and keep
//            `share:<id>` → { fileId, sub } in KV. The link carries only <id>:
//            a public Drive file's id would reveal its owner to anyone who
//            looked it up in Drive.
//   delete — only by the user who created it: remove the Drive permission
//            and both KV records.
//   view   — GET /api/view/<id>, no login: read the public file with an API
//            key and return the bytes, with no Drive metadata.
//
// KV per link: 2 writes to create, 2 deletes to stop, 1 read per uncached
// view (see the free-tier notes in the plan).
import { randomToken } from "../drive/crypto";
import type { KVLike } from "../drive/kv";

/** A new link id: 9 random bytes, base64url (12 characters). 72 bits is far
 *  beyond guessing, even by a bot trying ids for years. */
const SHARE_ID_BYTES = 9;
/** A link id: 12 characters, or 22 for links made before ids were shortened
 *  (16 bytes), which keep working. src/share/viewMode.ts must agree. */
export const SHARE_ID_RE = /^(?:[A-Za-z0-9_-]{12}|[A-Za-z0-9_-]{22})$/;
/** Drive file ids are URL-safe; checked before they're put in a URL. */
const FILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

/** The appProperty values the client tags a bundle file with
 *  (src/sync/driveApi.ts must agree). */
export const KIND_KEY = "openpolyKind";
export const SHARE_KIND = "share";
export const SHARE_ID_KEY = "openpolyShareId";
/** Google's fixed id for the `anyone` permission. */
const ANYONE_PERMISSION = "anyoneWithLink";

/** An account whose links are turned off, by Open Poly rather than by its
 *  owner: its links read as "blocked" and it can't make new ones. Written by
 *  scripts/share-admin.mjs; the value is `{ at, reason? }`, for the record. */
export const blockedKey = (sub: string) => `blocked:${sub}`;

export interface ShareRecord {
  fileId: string;
  /** The Google account that created it — the only one that may stop it. */
  sub: string;
  createdAt: number;
}

/** A Drive v3 call already authenticated as the user: `path` starts at
 *  `/drive/v3/…`. */
export type UserDrive = (path: string, init?: RequestInit) => Promise<Response>;

export type ShareResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

const fail = (status: number, error: string): ShareResult<never> => ({ ok: false, status, error });

/** A new link id no other link has. A clash is next to impossible at 72
 *  bits; checking costs one KV read per new link. */
async function freshId(kv: KVLike): Promise<string> {
  for (;;) {
    const id = randomToken(SHARE_ID_BYTES);
    if ((await kv.get(`share:${id}`)) === null) return id;
  }
}

/** Drive's 403 reasons that mean "too much, try later", not "no access":
 *  a popular public file's download quota, and the API's rate limits. */
const BUSY_REASONS = new Set([
  "downloadQuotaExceeded",
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  "quotaExceeded",
  "sharingRateLimitExceeded",
]);

/** Whether a Drive 403 is a quota or rate limit (read from a clone, so the
 *  caller can still read the body). */
export async function isDriveBusy(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    const body = (await res.clone().json()) as { error?: { errors?: { reason?: string }[] } };
    return (body.error?.errors ?? []).some((e) => !!e.reason && BUSY_REASONS.has(e.reason));
  } catch {
    return false;
  }
}

export async function createShare(p: {
  kv: KVLike;
  sub: string;
  fileId: unknown;
  drive: UserDrive;
  now: () => number;
}): Promise<ShareResult<{ id: string }>> {
  const { kv, sub, drive } = p;
  if (typeof p.fileId !== "string" || !FILE_ID_RE.test(p.fileId)) return fail(400, "bad_file_id");
  const fileId = p.fileId;
  // Stopping a link stays open to a blocked account; making one doesn't.
  if (await kv.get(blockedKey(sub))) return fail(403, "blocked");

  // Under drive.file this answers only for files Open Poly created for this
  // user, and the tag says it's a bundle rather than a synced document.
  const meta = await drive(`/drive/v3/files/${fileId}?fields=id,appProperties,trashed`);
  if (await isDriveBusy(meta)) return fail(503, "busy");
  if (meta.status === 404 || meta.status === 403) return fail(404, "not_found");
  if (!meta.ok) return fail(502, "upstream");
  const file = (await meta.json()) as { appProperties?: Record<string, string>; trashed?: boolean };
  if (file.trashed || file.appProperties?.[KIND_KEY] !== SHARE_KIND) return fail(400, "not_a_share");

  // One link per bundle: asking again (a retry, a second device) returns it.
  const prevId = await kv.get(`sharefile:${fileId}`);
  const prevRaw = prevId ? await kv.get(`share:${prevId}`) : null;
  const prev = prevRaw ? (JSON.parse(prevRaw) as ShareRecord) : null;
  const id = prev && prev.sub === sub ? prevId! : await freshId(kv);

  // Google returns the existing permission if it's already there.
  const perm = await drive(`/drive/v3/files/${fileId}/permissions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "anyone", role: "reader", allowFileDiscovery: false }),
  });
  if (await isDriveBusy(perm)) return fail(503, "busy");
  if (!perm.ok) return fail(perm.status === 403 ? 403 : 502, "permission_failed");

  if (!prev || prev.sub !== sub) {
    const record: ShareRecord = { fileId, sub, createdAt: p.now() };
    await kv.put(`share:${id}`, JSON.stringify(record));
    await kv.put(`sharefile:${fileId}`, id);
  }
  // So every device can see this bundle's link by listing its own bundles.
  // Best-effort: the link works without it.
  await drive(`/drive/v3/files/${fileId}?fields=id`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appProperties: { [SHARE_ID_KEY]: id } }),
  }).catch(() => undefined);
  return { ok: true, value: { id } };
}

/** Stop a link, named by its id or by its bundle's Drive file: a bundle
 *  whose file never got the id written on it (createShare's best-effort
 *  PATCH failed) can still be stopped. */
export async function deleteShare(p: {
  kv: KVLike;
  sub: string;
  id?: unknown;
  fileId?: unknown;
  drive: UserDrive;
}): Promise<ShareResult<{ id: string | null; fileId: string | null }>> {
  const { kv, sub, drive } = p;
  let id: string;
  if (p.id !== undefined) {
    if (typeof p.id !== "string" || !SHARE_ID_RE.test(p.id)) return fail(400, "bad_id");
    id = p.id;
  } else {
    if (typeof p.fileId !== "string" || !FILE_ID_RE.test(p.fileId)) return fail(400, "bad_file_id");
    const found = await kv.get(`sharefile:${p.fileId}`);
    if (!found) {
      // No link on record. The file may still be public (a create that
      // failed half-way): take that away too. Only works on this user's
      // own files (drive.file), and a 404 means there was nothing to remove.
      const res = await drive(`/drive/v3/files/${p.fileId}/permissions/${ANYONE_PERMISSION}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) return fail(502, "permission_failed");
      return { ok: true, value: { id: null, fileId: p.fileId } };
    }
    id = found;
  }
  const raw = await kv.get(`share:${id}`);
  // Already gone: stopping is idempotent.
  if (!raw) return { ok: true, value: { id, fileId: null } };
  const record = JSON.parse(raw) as ShareRecord;
  if (record.sub !== sub) return fail(403, "not_yours");

  const res = await drive(`/drive/v3/files/${record.fileId}/permissions/${ANYONE_PERMISSION}`, {
    method: "DELETE",
  });
  // 404: the permission (or the file) is already gone — removed in Drive.
  if (!res.ok && res.status !== 404) return fail(502, "permission_failed");
  await kv.delete(`share:${id}`);
  await kv.delete(`sharefile:${record.fileId}`);
  return { ok: true, value: { id, fileId: record.fileId } };
}

/** The cache key for a link's view response (the Cache API wants a URL). */
export function viewCacheKey(origin: string, id: string): string {
  return `${origin}/api/view/${id}`;
}
