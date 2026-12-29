// The two ways a share link reaches the app before it renders
// (docs/SHARING-PLAN.md):
//   /view/<id>          — load the bundle into the viewer's throwaway
//                         database and point the viewer at its root.
//   /?copyShare=<id>    — "Copy to my workspace": import the bundle into the
//                         user's own documents under fresh ids, and open it.
import { hidePaths } from "../assembly/paths";
import { genId, migrateDocument } from "../document/document";
import { listMeta, loadDoc, putDoc, setActiveDocId, type StoredDoc } from "../storage/db";
import { dedupeName } from "../storage/docNames";
import { keptMeshes, remapBundle, type ParsedBundle } from "./bundle";
import { listOrigins, putOrigins, type Origin } from "./origins";
import { fetchShared } from "./shareClient";
import { VIEW_DB_PREFIX } from "./viewMode";

export const COPY_PARAM = "copyShare";

/** The version of the link the viewer opened (its `sharedAt`), once loaded:
 *  useViewerUpdate compares the link's version with it. */
export let viewerSharedAt: number | null = null;

/** Fill the viewer's database from the link. Resolves the root's name, for
 *  the page title. */
export async function loadShareIntoViewer(id: string): Promise<{ name: string }> {
  const parsed = await fetchShared(id);
  viewerSharedAt = parsed.sharedAt;
  const at = parsed.sharedAt || Date.now();
  for (const [docId, d] of parsed.docs) {
    const record: StoredDoc = {
      id: docId,
      name: d.name,
      doc: migrateDocument(d.doc),
      // A path is how the assembly was worked out, not part of what's shown.
      // Its eye still brings it out.
      ...(d.assembly ? { assembly: hidePaths(d.assembly) } : {}),
      createdAt: at,
      updatedAt: at,
    };
    // Built when it was shared. From a link that doesn't carry its meshes, a
    // part built here before keeps that build, so a reload builds only parts
    // that are new or changed since.
    const meshes = d.meshes ?? keptMeshes(await loadDoc(docId).catch(() => undefined), record);
    await putDoc(meshes ? { ...record, meshes } : record);
  }
  setActiveDocId(parsed.root);
  void forgetOtherViewers(id);
  return { name: parsed.docs.get(parsed.root)!.name };
}

/** Delete the databases of links viewed before: each is only a copy, and
 *  they'd pile up. Best-effort, and a database another tab still has open is
 *  deleted once that tab closes. */
async function forgetOtherViewers(keep: string): Promise<void> {
  try {
    const all = (await indexedDB.databases?.()) ?? [];
    for (const { name } of all) {
      if (name?.startsWith(VIEW_DB_PREFIX) && !name.startsWith(`${VIEW_DB_PREFIX}${keep}`)) {
        indexedDB.deleteDatabase(name);
      }
    }
  } catch {
    /* not supported: they stay */
  }
}

/** What Copy to my workspace did, for the note the app shows after it. */
export interface CopyResult {
  root: string;
  /** Documents whose name another document already had, so got a number. */
  renamed: { from: string; to: string }[];
}

/** Import a link's documents as the user's own under fresh ids, and remember
 *  where they came from (origins.ts), so a newer version can be merged in.
 *  Names that are taken get a number, as an import's do. `rootName` names the
 *  shared document instead of its own name (a separate copy of an update). */
export async function copyBundleIntoWorkspace(
  parsed: ParsedBundle,
  shareId: string,
  opts: { rootName?: string } = {},
): Promise<CopyResult> {
  const copy = remapBundle(parsed, genId);
  const taken = (await listMeta()).map((m) => m.name);
  const now = Date.now();
  const copyId = genId();
  const renamed: CopyResult["renamed"] = [];
  const origins: Origin[] = [];
  for (const { id: docId, sourceId, doc: d } of copy.docs) {
    const isRoot = docId === copy.root;
    const wanted = isRoot && opts.rootName ? opts.rootName : d.name;
    const name = dedupeName(wanted, taken);
    taken.push(name);
    if (name !== wanted) renamed.push({ from: wanted, to: name });
    const doc = migrateDocument(d.doc);
    await putDoc({
      id: docId,
      name,
      doc,
      ...(d.assembly ? { assembly: d.assembly } : {}),
      ...(d.meshes ? { meshes: d.meshes } : {}),
      createdAt: now,
      updatedAt: now,
    });
    origins.push({
      docId,
      copyId,
      shareId,
      sourceId,
      root: isRoot,
      sharedAt: parsed.sharedAt,
      givenName: name,
      // The base is the owner's version: their name, not a number this
      // workspace gave it, so a later rename by them still reads as theirs.
      base: { name: d.name, doc, ...(d.assembly ? { assembly: d.assembly } : {}) },
    });
  }
  // Best-effort: without it the copy is still a copy, just one that won't be
  // offered updates.
  await putOrigins(origins).catch(() => {});
  return { root: copy.root, renamed };
}

/** A copy of this link already in the workspace (its shared document still
 *  here): copying again would make a second one. */
export async function existingCopy(shareId: string): Promise<{ docId: string; name: string } | null> {
  const [origins, metas] = await Promise.all([listOrigins().catch(() => []), listMeta()]);
  const byId = new Map(metas.map((m) => [m.id, m]));
  const found = origins
    .filter((o) => o.shareId === shareId && o.root && byId.has(o.docId))
    .sort((a, b) => b.sharedAt - a.sharedAt)[0];
  return found ? { docId: found.docId, name: byId.get(found.docId)!.name } : null;
}

let lastCopy: CopyResult | null = null;

/** The copy this page load made, once: the app's "copied" note reads it. */
export function takeCopyResult(): CopyResult | null {
  const r = lastCopy;
  lastCopy = null;
  return r;
}

export type CopyOutcome = { kind: "copied" } | { kind: "existing"; docId: string; name: string };

/** Copy to my workspace, at boot. With a copy of this link already here it
 *  asks first (`again` makes another anyway). */
export async function copyShareIntoWorkspace(id: string, opts: { again?: boolean } = {}): Promise<CopyOutcome> {
  if (!opts.again) {
    const existing = await existingCopy(id);
    if (existing) return { kind: "existing", ...existing };
  }
  const parsed = await fetchShared(id);
  lastCopy = await copyBundleIntoWorkspace(parsed, id);
  setActiveDocId(lastCopy.root);
  return { kind: "copied" };
}
