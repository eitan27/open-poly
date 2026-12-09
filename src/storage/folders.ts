// Folders for the Documents manager.
//
// A folder is a record with its own id. Which folder a document is in is a
// PLACEMENT record here too ({docId, folderId}), never a field written to the
// document's own rows: a tab still running a build from before folders keeps
// autosaving those rows without knowing about folders, and would quietly put
// the document back at the top level (and sync would carry that to Drive).
// Nothing old ever opens this database. `listMeta` (db.ts) joins placements
// in as `DocMeta.folderId` / `movedAt`, so readers see one row.
//
// Folder records live in their OWN IndexedDB
// database rather than a new store in "open-poly": a new store means bumping
// that database's version, and a tab still running an older build (which has
// no `versionchange` handler) would hang the freshly loaded tab at boot — the
// same reason "open-poly-sync" is separate. The cost is that folder and
// document writes can't share a transaction, so every reader treats a dangling
// reference (a document or folder whose parent is gone) as top level, which
// makes each multi-step operation safe to interrupt.
//
// The tree helpers at the bottom are pure (Node-tested in folders.test.ts).

import type { DocMeta } from "./db";
import { VIEW_DB_PREFIX, VIEW_SHARE_ID } from "../share/viewMode";

export interface Folder {
  id: string;
  name: string;
  /** null = top level. */
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
}

// The viewer of a share link gets its own (empty), like its documents
// (share/viewMode.ts).
const DB_NAME = VIEW_SHARE_ID ? `${VIEW_DB_PREFIX}${VIEW_SHARE_ID}-folders` : "open-poly-folders";
// v2 adds `placements` and `folderLinks`. Safe to bump: every build that opens
// this database closes its connection on `versionchange` (below), and no
// build from before folders opens it at all.
const DB_VERSION = 2;
const FOLDERS = "folders";
const PLACEMENTS = "placements";
/** Google Drive's side of each folder (sync/syncStore.ts's FolderLink). Kept
 *  here rather than in "open-poly-sync" so that database's version never
 *  moves: a tab still on a build from before folders keeps syncing (with an
 *  upgraded sync database it would fail until refreshed). */
export const FOLDER_LINKS = "folderLinks";

/** Where one document is filed. */
export interface Placement {
  docId: string;
  /** null = top level. */
  folderId: string | null;
  /** When it was last moved by the user (ms; 0 = moved for them, e.g. out of
   *  a folder deleted elsewhere). Sync's "later move wins" compares it. */
  movedAt?: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(FOLDERS)) req.result.createObjectStore(FOLDERS, { keyPath: "id" });
      if (!req.result.objectStoreNames.contains(PLACEMENTS)) {
        req.result.createObjectStore(PLACEMENTS, { keyPath: "docId" });
      }
      if (!req.result.objectStoreNames.contains(FOLDER_LINKS)) {
        req.result.createObjectStore(FOLDER_LINKS, { keyPath: "folderId" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Let a future version's upgrade through instead of blocking it.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** One transaction on one store of this database (also used by syncStore.ts
 *  for FOLDER_LINKS). */
export async function foldersDbTx<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void,
  store: string = FOLDERS,
): Promise<T> {
  return tx(mode, fn, store);
}

async function tx<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void,
  store: string = FOLDERS,
): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req ? req.result : (undefined as T));
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export function listFolders(): Promise<Folder[]> {
  return tx<Folder[]>("readonly", (s) => s.getAll());
}

const changeListeners = new Set<() => void>();

/** Called after any folder or placement write, whoever made it (the list, the
 *  agent, sync), so a view of where things are — the topbar's folder path —
 *  can re-read. Returns the unsubscribe. */
export function onFoldersChanged(fn: () => void): () => void {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

function changed(): void {
  for (const fn of changeListeners) fn();
}

export function putFolder(folder: Folder): Promise<void> {
  return tx<void>("readwrite", (s) => {
    s.put(folder);
  }).then(changed);
}

/** Removes the folder record only — what's inside is the caller's business
 *  (see `folderContents`). Anything left pointing at it reads as top level. */
export function deleteFolder(id: string): Promise<void> {
  return tx<void>("readwrite", (s) => {
    s.delete(id);
  }).then(changed);
}

export function listPlacements(): Promise<Placement[]> {
  return tx<Placement[]>("readonly", (s) => s.getAll(), PLACEMENTS);
}

export function getPlacement(docId: string): Promise<Placement | undefined> {
  return tx<Placement | undefined>("readonly", (s) => s.get(docId), PLACEMENTS);
}

export function putPlacement(p: Placement): Promise<void> {
  return tx<void>(
    "readwrite",
    (s) => {
      s.put(p);
    },
    PLACEMENTS,
  ).then(changed);
}

export function deletePlacement(docId: string): Promise<void> {
  return tx<void>(
    "readwrite",
    (s) => {
      s.delete(docId);
    },
    PLACEMENTS,
  ).then(changed);
}

/** Test hook: drop the cached connection (see db.ts's twin). */
export function __resetFoldersForTests(): void {
  dbPromise = null;
}

// --- Pure helpers ------------------------------------------------------------

/** The parent as readers must see it: a parent that doesn't exist is the top
 *  level. */
export function effectiveParent(parentId: string | null | undefined, byId: ReadonlyMap<string, Folder>): string | null {
  return parentId && byId.has(parentId) ? parentId : null;
}

/** True if putting `folderId` inside `targetParentId` would make it its own
 *  ancestor (including putting it inside itself). */
export function wouldCycle(folders: readonly Folder[], folderId: string, targetParentId: string | null): boolean {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const seen = new Set<string>();
  for (let at = targetParentId; at; at = byId.get(at)?.parentId ?? null) {
    if (at === folderId) return true;
    if (seen.has(at)) return true; // already corrupt: refuse rather than loop
    seen.add(at);
  }
  return false;
}

/** Ancestor names from the top down, e.g. ["Brackets", "V2"]. A broken chain
 *  stops where it breaks (that folder is top level, as everywhere else). */
export function folderPath(folders: readonly Folder[], folderId: string | null | undefined): string[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const names: string[] = [];
  const seen = new Set<string>();
  for (let at = effectiveParent(folderId, byId); at && !seen.has(at);) {
    seen.add(at);
    const f = byId.get(at)!;
    names.unshift(f.name);
    at = effectiveParent(f.parentId, byId);
  }
  return names;
}

/** Every folder strictly inside `folderId`, at any depth, and every document
 *  in it or any of them. */
export function folderContents(
  folders: readonly Folder[],
  metas: readonly DocMeta[],
  folderId: string,
): { folderIds: string[]; docIds: string[] } {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const inside = new Set<string>([folderId]);
  // Repeat until stable: folders aren't ordered parent-first.
  for (let grew = true; grew;) {
    grew = false;
    for (const f of folders) {
      const p = effectiveParent(f.parentId, byId);
      if (!inside.has(f.id) && p && inside.has(p)) {
        inside.add(f.id);
        grew = true;
      }
    }
  }
  inside.delete(folderId);
  const all = new Set([...inside, folderId]);
  const docIds = metas.filter((m) => m.folderId && byId.has(m.folderId) && all.has(m.folderId)).map((m) => m.id);
  return { folderIds: [...inside], docIds };
}

/** A document that is only in Google Drive, placed by the local folder its
 *  Drive folder mirrors (sync fills `folderId`). */
export interface CloudItem {
  fileId: string;
  folderId?: string;
}

export type TreeRow<C extends CloudItem = CloudItem> =
  | { kind: "folder"; folder: Folder; depth: number; expanded: boolean; childCount: number }
  | { kind: "doc"; meta: DocMeta; depth: number }
  | { kind: "cloud"; remote: C; depth: number };

/** The rows of the Documents tree, in display order: at every level folders
 *  first (by name), then documents (in the order given — listMeta's newest
 *  first), then Drive-only documents. Only expanded folders show their
 *  children. `includeDoc` filters
 *  documents (the Parts / Assemblies tabs); folders always show, so there is
 *  somewhere to drop things. `childCount` counts what the folder holds
 *  directly (subfolders + documents passing the filter). */
export function buildTree<C extends CloudItem = CloudItem>(
  folders: readonly Folder[],
  metas: readonly DocMeta[],
  expanded: ReadonlySet<string>,
  includeDoc: (m: DocMeta) => boolean = () => true,
  cloud: readonly C[] = [],
): TreeRow<C>[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const subfolders = new Map<string | null, Folder[]>();
  for (const f of folders) {
    // A folder in a cycle (corrupt data) is shown at the top level so it
    // can't vanish from the tree.
    const p = wouldCycle(folders, f.id, effectiveParent(f.parentId, byId)) ? null : effectiveParent(f.parentId, byId);
    if (!subfolders.has(p)) subfolders.set(p, []);
    subfolders.get(p)!.push(f);
  }
  for (const list of subfolders.values()) list.sort((a, b) => compareNames(a.name, b.name));
  const docs = new Map<string | null, DocMeta[]>();
  for (const m of metas) {
    if (!includeDoc(m)) continue;
    const p = effectiveParent(m.folderId, byId);
    if (!docs.has(p)) docs.set(p, []);
    docs.get(p)!.push(m);
  }
  const clouds = new Map<string | null, C[]>();
  for (const c of cloud) {
    const p = effectiveParent(c.folderId, byId);
    if (!clouds.has(p)) clouds.set(p, []);
    clouds.get(p)!.push(c);
  }
  const rows: TreeRow<C>[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const f of subfolders.get(parent) ?? []) {
      const open = expanded.has(f.id);
      const childCount =
        (subfolders.get(f.id)?.length ?? 0) + (docs.get(f.id)?.length ?? 0) + (clouds.get(f.id)?.length ?? 0);
      rows.push({ kind: "folder", folder: f, depth, expanded: open, childCount });
      if (open) walk(f.id, depth + 1);
    }
    for (const m of docs.get(parent) ?? []) rows.push({ kind: "doc", meta: m, depth });
    for (const c of clouds.get(parent) ?? []) rows.push({ kind: "cloud", remote: c, depth });
  };
  walk(null, 0);
  return rows;
}

/** Natural, case-insensitive name order ("Part 2" before "Part 10"). */
export function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/** Search: case-insensitive, every whitespace-separated word must appear
 *  somewhere in the name. An empty query matches nothing (the caller shows
 *  the tree instead). */
export function matchesQuery(name: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  const hay = name.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Folder ids from the top down to (not including) `folderId`'s own
 *  position — what must be expanded to reveal something filed in `folderId`.
 *  Includes `folderId` itself. */
export function ancestorsOf(folders: readonly Folder[], folderId: string | null | undefined): string[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let at = effectiveParent(folderId, byId); at && !seen.has(at);) {
    seen.add(at);
    ids.unshift(at);
    at = effectiveParent(byId.get(at)!.parentId, byId);
  }
  return ids;
}
