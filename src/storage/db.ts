// Local-first persistence in the browser's IndexedDB. The parametric `Document`
// is plain JSON-serializable data, so we store records directly (structured
// clone). Two object stores, both keyed by document id:
//  • `documents` — the full payload (doc + cached meshes). Loaded ONLY for the
//    active document (boot / open / switch).
//  • `meta` — light metadata (name, dates, counts, thumbnail). This is all a
//    document list ever reads — full records carry the tessellation cache, and
//    deserializing every document's meshes just to show a picker would make
//    "open the Documents dialog" scale with total geometry, not document count.
// Every write goes through `putDoc`/`renameDoc`/`deleteDoc`, which update both
// stores in ONE transaction so they can't drift.
import type { Document } from "../document/types";
import type { ShapeMeshPayload } from "../kernel/types";
import type { SectionViewState } from "../document/sectionView";
import type { AssemblyDoc } from "../assembly/types";
import { deletePlacement, getPlacement, listPlacements, putPlacement } from "./folders";
import { VIEW_DB_PREFIX, VIEW_SHARE_ID } from "../share/viewMode";
import { deleteOrigin } from "../share/origins";

// A share link's viewer works on a throwaway copy, never the user's own
// documents (share/viewMode.ts).
const DB_NAME = VIEW_SHARE_ID ? `${VIEW_DB_PREFIX}${VIEW_SHARE_ID}` : "open-poly";
const DB_VERSION = 2;
const DOCS = "documents";
const META = "meta";

/** A persisted document plus light metadata. */
export interface StoredDoc {
  id: string;
  name: string;
  /** The part model. An assembly's is always empty (`createDocument()`): it
   *  stays required so the many paths that read a record's `doc` need no
   *  branch, and an assembly is told apart by `assembly` alone. */
  doc: Document;
  /** Present iff this is an assembly document (see assembly/types.ts). Every
   *  path that rebuilds a record — autosave, import, a Drive pull — must carry
   *  it, or the assembly silently becomes an empty part. */
  assembly?: AssemblyDoc;
  updatedAt: number;
  /** Absent on records written before DB v2. */
  createdAt?: number;
  /** Last-regenerated body meshes (plain JSON-serializable arrays). Saved so the
   *  viewport can paint the model INSTANTLY on load while the kernel re-runs the
   *  (expensive) full regen in the background — without them a heavy document
   *  shows a blank viewport until every feature rebuilds through OCCT. Purely a
   *  render-time cache: the parametric `doc` remains the source of truth, and the
   *  meshes are replaced the moment regen settles. Optional (older records and
   *  documents that never regenerated have none). */
  meshes?: { id: string; mesh: ShapeMeshPayload }[];
  /** Set when `meshes` were saved before the latest edit finished rebuilding:
   *  fine to paint meanwhile, but not this version's build, so an assembly
   *  builds the part again and a share link doesn't carry them. */
  meshesStale?: true;
  /** Section-view UI state (plane ref, offset, flip, on/off) — pure view state,
   *  never part of `doc`/undo (see document/sectionView.ts), but persisted here
   *  so reopening a document restores it. Absent on records written before this
   *  field existed, and on any freshly-created document. */
  sectionView?: SectionViewState;
}

/** The list-view projection of a document — everything a picker needs, nothing
 *  a picker doesn't (no feature tree, no meshes). */
export interface DocMeta {
  id: string;
  name: string;
  updatedAt: number;
  createdAt: number;
  featureCount: number;
  partCount: number;
  /** Absent = a part document. */
  kind?: "assembly";
  /** Assemblies only: how many instances it places, and how many mates join
   *  them (absent on a meta row written before mates were counted). */
  instanceCount?: number;
  mateCount?: number;
  /** Assemblies only: the documents its instances come from — what lets a
   *  delete warn "used in …" without loading every assembly. */
  referencedDocIds?: string[];
  /** Never built on this device (no cached meshes yet: it came from Drive and
   *  hasn't been opened), so `partCount` isn't known — the list omits it. */
  unbuilt?: true;
  /** Small downscaled snapshot for the Documents dialog, written by the
   *  thumbnail capture in usePersistedDocuments. */
  thumb?: Blob;
  /** The folder this document is filed in (storage/folders.ts); absent = top
   *  level. NOT stored on this row: `listMeta` joins it in from the folders
   *  database's placements, where no code path that rewrites documents (an
   *  autosave — including one from a tab still on a build from before
   *  folders — a Drive pull, a mesh write) can reach it. A `folderId` naming a
   *  folder that no longer exists means top level. */
  folderId?: string;
  /** When the document was last filed by `moveDoc` (ms), joined in like
   *  `folderId`. Sync compares it with Drive's record of a move made
   *  elsewhere: when both devices moved the same document, the later wins. */
  movedAt?: number;
}

/** Derive a meta row from a full record (thumb is carried separately — see
 *  `putDoc`, which preserves an existing thumbnail across autosaves). */
function metaOf(record: StoredDoc): DocMeta {
  return {
    id: record.id,
    name: record.name,
    updatedAt: record.updatedAt,
    createdAt: record.createdAt ?? record.updatedAt,
    featureCount: record.doc.features.length,
    partCount: record.meshes?.length ?? 0,
    // An assembly has no build of its own, so it is never "unbuilt".
    // Tolerant of a corrupt assembly: its meta row must still be writable, or
    // the record couldn't even be listed for Export / Delete.
    ...(record.assembly
      ? {
          kind: "assembly" as const,
          instanceCount: Array.isArray(record.assembly.instances) ? record.assembly.instances.length : 0,
          mateCount: Array.isArray(record.assembly.mates) ? record.assembly.mates.length : 0,
          referencedDocIds: Array.isArray(record.assembly.instances)
            ? [...new Set(record.assembly.instances.map((i) => i?.source?.docId).filter((d) => typeof d === "string"))]
            : [],
        }
      : record.meshes
        ? {}
        : { unbuilt: true as const }),
  };
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DOCS)) {
        db.createObjectStore(DOCS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(META)) {
        db.createObjectStore(META, { keyPath: "id" });
        // v1 → v2: backfill a meta row for every existing document, inside the
        // upgrade transaction (the only place both stores are writable here).
        const t = req.transaction!;
        const docs = t.objectStore(DOCS);
        const meta = t.objectStore(META);
        docs.openCursor().onsuccess = (e) => {
          const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cursor) return;
          meta.put(metaOf(cursor.value as StoredDoc));
          cursor.continue();
        };
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** Run `fn` against both stores in one readwrite transaction; resolves on
 *  transaction COMPLETE (not first request success), so multi-request writes
 *  are atomic from the caller's point of view. */
async function dualTx<T>(fn: (docs: IDBObjectStore, meta: IDBObjectStore) => T): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction([DOCS, META], "readwrite");
    const result = fn(t.objectStore(DOCS), t.objectStore(META));
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

/** Run a single-store read and resolve the request's result. */
async function readTx<T>(store: string, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, "readonly");
    const req = fn(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Write a full document record + its derived meta row atomically. An existing
 *  thumbnail is preserved (autosave doesn't know about thumbs; only the
 *  explicit thumbnail capture path replaces them). */
export function putDoc(record: StoredDoc, opts: { folderId?: string | null } = {}): Promise<void> {
  return dualTx((docs, meta) => {
    docs.put(record);
    const row = metaOf(record);
    const get = meta.get(record.id);
    get.onsuccess = () => {
      const prev = get.result as DocMeta | undefined;
      if (prev?.createdAt) row.createdAt = prev.createdAt;
      if (prev?.thumb) row.thumb = prev.thumb;
      if (prev?.folderId) row.folderId = prev.folderId; // an early build's (see listMeta)
      meta.put(row);
    };
  }).then(() =>
    // Filed on creation (a download, New in a folder). Otherwise the
    // placement, kept apart, is simply left as it is. Best-effort: the
    // document is saved either way, and unfiled it shows at the top level.
    opts.folderId === undefined
      ? undefined
      : putPlacement({ docId: record.id, folderId: opts.folderId }).catch(() => {}),
  );
}

/** File a document in a folder (`null` = top level). Meta only, and like a
 *  rename it does NOT bump `updatedAt`; it stamps `movedAt` (`at`, default
 *  now). No-op if the document is gone. */
export async function moveDoc(id: string, folderId: string | null, at: number = Date.now()): Promise<void> {
  if (!(await readTx<DocMeta | undefined>(META, (s) => s.get(id)))) return;
  await putPlacement({ docId: id, folderId, movedAt: at });
}

/** Rename in both stores. Deliberately does NOT bump `updatedAt` — the model's
 *  content didn't change, so the list order shouldn't reshuffle. */
export function renameDoc(id: string, name: string): Promise<void> {
  return dualTx((docs, meta) => {
    const getDoc = docs.get(id);
    getDoc.onsuccess = () => {
      const rec = getDoc.result as StoredDoc | undefined;
      if (rec) docs.put({ ...rec, name });
    };
    const getMeta = meta.get(id);
    getMeta.onsuccess = () => {
      const row = getMeta.result as DocMeta | undefined;
      if (row) meta.put({ ...row, name });
    };
  });
}

/** Copy a document under a new identity (fresh id/name/dates; same content and
 *  cached meshes, so the copy paints instantly too). No thumb — the copy earns
 *  its own on first regen. Resolves the new record, or undefined if the source
 *  vanished. */
export async function duplicateDoc(sourceId: string, newId: string, name: string): Promise<StoredDoc | undefined> {
  const src = await loadDoc(sourceId);
  if (!src) return undefined;
  const now = Date.now();
  const copy: StoredDoc = { ...src, id: newId, name, createdAt: now, updatedAt: now };
  await dualTx((docs, meta) => {
    docs.put(copy);
    meta.put(metaOf(copy));
  });
  // The copy lands next to its source.
  const at = await getPlacement(sourceId);
  if (at?.folderId) await putPlacement({ docId: newId, folderId: at.folderId });
  return copy;
}

/** Save meshes built for a document that isn't open (an assembly building a
 *  part it uses), but only if the record hasn't been saved since it was read —
 *  checked inside the write transaction, so a newer edit from another tab is
 *  never replaced by the older content these meshes were built from. Keeps
 *  `updatedAt`: building isn't editing, and sync must not see a change.
 *  Resolves whether it wrote. */
export async function putMeshesIfUnchanged(
  id: string,
  updatedAt: number,
  meshes: { id: string; mesh: ShapeMeshPayload }[],
): Promise<boolean> {
  let wrote = false;
  await dualTx((docs, meta) => {
    const get = docs.get(id);
    get.onsuccess = () => {
      const rec = get.result as StoredDoc | undefined;
      if (!rec || rec.updatedAt !== updatedAt || rec.assembly) return;
      const { meshesStale: _stale, ...built } = rec;
      const next = { ...built, meshes };
      docs.put(next);
      const getMeta = meta.get(id);
      getMeta.onsuccess = () => {
        const prev = getMeta.result as DocMeta | undefined;
        const row = metaOf(next);
        if (prev?.createdAt) row.createdAt = prev.createdAt;
        if (prev?.thumb) row.thumb = prev.thumb;
        if (prev?.folderId) row.folderId = prev.folderId; // an early build's (see listMeta)
        meta.put(row);
      };
      wrote = true;
    };
  });
  return wrote;
}

const thumbListeners = new Set<() => void>();

/** Called after any thumbnail is replaced, so an open Documents list can
 *  repaint its tiles: a document seen for the first time on this device has
 *  none until it has drawn once, which is often just after the list opened. */
export function onThumbChanged(fn: () => void): () => void {
  thumbListeners.add(fn);
  return () => thumbListeners.delete(fn);
}

/** Replace a document's list thumbnail (meta only — the full record doesn't
 *  carry it). No-op if the document vanished. */
export async function setThumb(id: string, thumb: Blob): Promise<void> {
  await dualTx((_docs, meta) => {
    const get = meta.get(id);
    get.onsuccess = () => {
      const row = get.result as DocMeta | undefined;
      if (row) meta.put({ ...row, thumb });
    };
  });
  for (const fn of thumbListeners) fn();
}

/** A document's list thumbnail, if it has been captured. */
export async function loadThumb(id: string): Promise<Blob | undefined> {
  return (await readTx<DocMeta | undefined>(META, (s) => s.get(id)))?.thumb;
}

export function loadDoc(id: string): Promise<StoredDoc | undefined> {
  return readTx<StoredDoc | undefined>(DOCS, (s) => s.get(id));
}

export async function deleteDoc(id: string): Promise<void> {
  await dualTx((docs, meta) => {
    docs.delete(id);
    meta.delete(id);
  });
  // Best-effort: a placement left behind names a document that doesn't
  // exist, which nothing lists. Likewise where a copy came from (a copy only
  // removed from this device gets it back from Drive with the document).
  await deletePlacement(id).catch(() => {});
  await deleteOrigin(id).catch(() => {});
}

/** All documents' metadata, most-recently-updated first — the ONLY list read
 *  (never load full records to browse). */
export async function listMeta(): Promise<DocMeta[]> {
  const [all, placements] = await Promise.all([
    readTx<DocMeta[]>(META, (s) => s.getAll()),
    // Filing is bookkeeping: if the folders database can't be read, list
    // everything at the top level rather than list nothing.
    listPlacements().catch(() => []),
  ]);
  const at = new Map(placements.map((p) => [p.docId, p]));
  return all
    .map((m) => {
      // Rows don't carry these (see DocMeta), but an early build of the
      // folders work wrote `folderId` there: honoured until the document is
      // next moved (which writes a placement), then the placement rules.
      const { folderId: legacy, movedAt: _m, ...row } = m;
      const p = at.get(m.id);
      if (!p) return legacy ? { ...row, folderId: legacy } : row;
      return {
        ...row,
        ...(p.folderId ? { folderId: p.folderId } : {}),
        ...(p.movedAt !== undefined ? { movedAt: p.movedAt } : {}),
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

// --- Active-document pointer (localStorage) --------------------------------
// Which document the tab is looking at. NOT "most recent in the DB": another
// tab may have touched a different doc more recently, and a refresh should
// reopen what YOU were working on. Guarded — localStorage can throw in private
// browsing / blocked-storage contexts, and persistence is best-effort there.

const ACTIVE_KEY = "openpoly.activeDocId";
/** The viewer's pointer: in memory, so a link never moves the user's own. */
let viewActiveId: string | null = null;

export function getActiveDocId(): string | null {
  if (VIEW_SHARE_ID) return viewActiveId;
  try {
    return localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function setActiveDocId(id: string): void {
  if (VIEW_SHARE_ID) {
    viewActiveId = id;
    return;
  }
  try {
    localStorage.setItem(ACTIVE_KEY, id);
  } catch {
    /* best-effort */
  }
}

/** Test hook: drop the cached connection so a test can swap the global
 *  `indexedDB` (fake-indexeddb) for a fresh, isolated database. */
export function __resetDBForTests(): void {
  dbPromise = null;
}
