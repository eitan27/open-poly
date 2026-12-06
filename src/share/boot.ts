// The two ways a share link reaches the app before it renders
// (docs/SHARING-PLAN.md):
//   /view/<id>          — load the bundle into the viewer's throwaway
//                         database and point the viewer at its root.
//   /?copyShare=<id>    — "Copy to my workspace": import the bundle into the
//                         user's own documents under fresh ids, and open it.
import { genId, migrateDocument } from "../document/document";
import { listMeta, putDoc, setActiveDocId, type StoredDoc } from "../storage/db";
import { dedupeName } from "../storage/docNames";
import { remapBundle } from "./bundle";
import { fetchShared } from "./shareClient";
import { VIEW_DB_PREFIX } from "./viewMode";

export const COPY_PARAM = "copyShare";

/** Fill the viewer's database from the link. Resolves the root's name, for
 *  the page title. */
export async function loadShareIntoViewer(id: string): Promise<{ name: string }> {
  const parsed = await fetchShared(id);
  const at = parsed.sharedAt || Date.now();
  for (const [docId, d] of parsed.docs) {
    const record: StoredDoc = {
      id: docId,
      name: d.name,
      doc: migrateDocument(d.doc),
      ...(d.assembly ? { assembly: d.assembly } : {}),
      createdAt: at,
      updatedAt: at,
    };
    await putDoc(record);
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

/** Import the link's documents as the user's own and make the root the open
 *  document. Names that are taken get a number, as an import's do. */
export async function copyShareIntoWorkspace(id: string): Promise<void> {
  const parsed = await fetchShared(id);
  const copy = remapBundle(parsed, genId);
  const taken = (await listMeta()).map((m) => m.name);
  const now = Date.now();
  for (const { id: docId, doc: d } of copy.docs) {
    const name = dedupeName(d.name, taken);
    taken.push(name);
    await putDoc({
      id: docId,
      name,
      doc: migrateDocument(d.doc),
      ...(d.assembly ? { assembly: d.assembly } : {}),
      createdAt: now,
      updatedAt: now,
    });
  }
  setActiveDocId(copy.root);
}
