// The browser side of share links (docs/SHARING-PLAN.md): write the bundle
// to Drive, ask the broker to make it public under a random link id, read a
// link back, and stop one.
import type { DriveApi, RemoteShare } from "../sync/driveApi";
import { loadDoc } from "../storage/db";
import { buildBundle, parseBundle, serializeBundle, shareHash, type BuiltShare, type ParsedBundle } from "./bundle";

/** The link is dead: its owner stopped it, or (`disabled`) Open Poly turned
 *  it off. Either way nothing more will come from it. */
export class ShareGoneError extends Error {
  constructor(readonly disabled = false) {
    super(disabled ? "Open Poly has disabled this link." : "Its owner may have stopped sharing it, or deleted it.");
  }
}

export function shareUrl(id: string): string {
  return `${location.origin}/view/${id}`;
}

async function brokerPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/drive/${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "x-openpoly": "1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 401) throw new Error("Reconnect Google Drive to manage share links.");
  if (!res.ok) {
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    if (err === "blocked") {
      throw new Error(
        "Open Poly has turned off share links for you (see its terms of use). Your documents and syncing aren't affected.",
      );
    }
    throw new Error(`Couldn't update the share link (${err ?? res.status}).`);
  }
  return (await res.json()) as T;
}

/** The share of `docId` in this account's Drive, if there is one. More than
 *  one (two devices racing) → the newest; the others are left alone. */
export async function findShare(api: DriveApi, docId: string): Promise<RemoteShare | null> {
  const mine = (await api.listShares()).filter((s) => s.docId === docId);
  mine.sort((a, b) => b.sharedAt - a.sharedAt);
  return mine[0] ?? null;
}

/** What sharing `docId` would bundle, for the dialog to check before it
 *  publishes (`missing` = members that aren't on this device). */
export function prepareShare(docId: string) {
  return buildBundle(docId, loadDoc);
}

/** Write the bundle to Drive (a new file, or new content for `existing`'s)
 *  and make sure it has a link. Resolves the share with its link id. */
export async function publishShare(
  api: DriveApi,
  { bundle, built }: BuiltShare,
  name: string,
  existing: RemoteShare | null,
): Promise<RemoteShare & { shareId: string }> {
  const written = await api.putShare(existing?.fileId ?? null, {
    name,
    docId: bundle.root,
    content: serializeBundle(bundle),
    sharedAt: bundle.sharedAt,
  });
  // Asked every time: for an existing bundle it returns the same link (no KV
  // writes) and re-grants the permission if it was removed in Drive.
  const shareId = (await brokerPost<{ id: string }>("share/create", { fileId: written.fileId })).id;
  // Only now, so a failure above leaves the link open to another try. If this
  // fails the link still works; it just can't say it's up to date.
  await shareHash(bundle.docs)
    .then((hash) => api.recordShared(written.fileId, bundle.sharedAt, { hash, built }))
    .catch(() => undefined);
  return { ...written, shareId };
}

/** Stop the link, then put the bundle in Drive's trash. */
export async function stopShare(api: DriveApi, share: RemoteShare): Promise<void> {
  // Without the id on the file (written best-effort when the link was
  // made), the server finds the link by the file.
  await brokerPost("share/delete", share.shareId ? { id: share.shareId } : { fileId: share.fileId });
  await api.trash(share.fileId);
}

/** The bundle the /view/<id> page brought inline (server/share/page.ts), once:
 *  it's removed on read, so a retry fetches a fresh copy. */
function takeInlineBundle(id: string): string | null {
  const el = typeof document === "undefined" ? null : document.getElementById("openpoly-share");
  if (!el || el.dataset.id !== id) return null;
  el.remove();
  return el.textContent;
}

/** Why a link can't be read, from a failed /api/view answer. */
async function viewFailure(res: Response): Promise<Error> {
  if (res.status === 404) {
    // Only "gone" means the link is dead; "disabled" is this site not
    // offering links (a preview without the API key), which says nothing
    // about the link.
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    if (err === "disabled") return new Error("Share links aren't available on this site.");
    return new ShareGoneError(err === "blocked");
  }
  if (res.status === 503) return new Error("This link is busy right now. Try again in a minute.");
  return new Error(`Couldn't load this shared document (${res.status}).`);
}

/** Only the link's version (its `sharedAt`): what a page holding a copy asks
 *  to know whether it's out of date, without downloading the documents.
 *  Revalidated, never this browser's cached answer. */
export async function fetchSharedVersion(id: string): Promise<number> {
  let res: Response;
  try {
    res = await fetch(`/api/view/${encodeURIComponent(id)}?version`, { cache: "no-cache" });
  } catch {
    throw new Error("Couldn't reach Open Poly. Check your connection and try again.");
  }
  if (!res.ok) throw await viewFailure(res);
  const at = ((await res.json()) as { sharedAt?: unknown }).sharedAt;
  if (typeof at !== "number") throw new Error("Couldn't read this link's version.");
  return at;
}

/** A link's bundle, as anyone sees it. */
export async function fetchShared(id: string, opts: { fresh?: boolean } = {}): Promise<ParsedBundle> {
  const inline = takeInlineBundle(id);
  if (inline) return parseBundle(inline);
  let res: Response;
  try {
    res = await fetch(`/api/view/${encodeURIComponent(id)}`, opts.fresh ? { cache: "no-cache" } : {});
  } catch {
    throw new Error("Couldn't reach Open Poly. Check your connection and try again.");
  }
  if (!res.ok) throw await viewFailure(res);
  if (!res.headers.get("content-type")?.includes("application/json")) {
    throw new Error(`Couldn't load this shared document (${res.status}).`);
  }
  return parseBundle(await res.text());
}
