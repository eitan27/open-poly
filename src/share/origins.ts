// Where a copied document came from (docs/SHARING-PLAN.md): Copy to my
// workspace records, for each document it adds, the link and the version it
// was copied from, so a newer version of that link can be offered and merged
// in (merge.ts) — which needs the version copied as the merge's base.
//
// Kept in a database of its own, like folder placements: no path that
// rewrites a document (autosave, a Drive pull) can drop it. Drive sync carries
// it to the user's other devices inside the document's file (SyncedOrigin).
import { READ_ONLY } from "./viewMode";
import type { Version } from "./merge";

export interface Origin {
  /** The copy (a document of this user's). */
  docId: string;
  /** One Copy to my workspace: the shared document and, for an assembly, its
   *  part documents. An update merges into all of them together. */
  copyId: string;
  shareId: string;
  /** This document's id in the link's bundle. */
  sourceId: string;
  /** The shared document itself, not one of its parts. */
  root: boolean;
  /** The link's version this copy is at (the bundle's `sharedAt`). */
  sharedAt: number;
  /** That version, with ids as in this workspace: the merge's base. Its name
   *  is the owner's. */
  base: Version;
  /** The name this workspace gave the document (the owner's, or numbered when
   *  that was taken): still this name means the user hasn't renamed it. */
  givenName: string;
  /** A version the user declined (undid, or took as a separate copy): not
   *  offered again; a newer one is. */
  skipped?: number;
  /** The user stopped following the original: the copy is just theirs now,
   *  and nothing is checked or offered. Kept (and synced) rather than the
   *  origin deleted, so every device learns it. */
  detached?: true;
  /** The update last applied, so it can be undone (Undo = skip it). */
  undo?: {
    /** The update changed this document's content (false: only its record
     *  of the version moved on). */
    changed: boolean;
    /** What the document was before (absent with `changed`: the update
     *  created it). */
    before?: Version;
    base: Version;
    sharedAt: number;
    givenName: string;
    /** What the document was after the update: undo only while it still is
     *  that (nothing edited since). */
    after: Version;
  };
}

/** What Drive sync carries in the document's file (storage/docFile.ts), so
 *  another device knows the copy too. The undo stays on the device. */
export type SyncedOrigin = Omit<Origin, "docId" | "undo">;

export function syncedOrigin(o: Origin): SyncedOrigin {
  const { docId: _d, undo: _u, ...rest } = o;
  return rest;
}

const DB_NAME = "open-poly-share-origins";
const STORE = "origins";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "docId" });
    };
    req.onsuccess = () => {
      const db = req.result;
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

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req ? req.result : (undefined as T));
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

/** Every origin (a handful: one per copied document). The viewer has none. */
export function listOrigins(): Promise<Origin[]> {
  if (READ_ONLY) return Promise.resolve([]);
  return tx<Origin[]>("readonly", (s) => s.getAll());
}

export async function getOrigin(docId: string): Promise<Origin | undefined> {
  if (READ_ONLY) return undefined;
  return tx<Origin | undefined>("readonly", (s) => s.get(docId));
}

export async function putOrigins(list: Origin[]): Promise<void> {
  if (READ_ONLY || !list.length) return;
  await tx<void>("readwrite", (s) => {
    for (const o of list) s.put(o);
  });
}

export async function deleteOrigin(docId: string): Promise<void> {
  if (READ_ONLY) return;
  await tx<void>("readwrite", (s) => {
    s.delete(docId);
  });
}

/** The documents of one copy, the shared document's first. */
export async function copyGroup(copyId: string): Promise<Origin[]> {
  const all = (await listOrigins()).filter((o) => o.copyId === copyId);
  return all.sort((a, b) => Number(b.root) - Number(a.root));
}

/** Test hook: drop the cached connection. */
export function __resetOriginsForTests(): void {
  dbPromise = null;
}
