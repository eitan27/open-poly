// Per-document Google Drive links, in their OWN IndexedDB database rather than
// a new store in "open-poly". Adding a store means bumping that database's
// version, and an upgrade waits for every other open connection to close — a
// tab still running an older build never closes its connection (it has no
// `versionchange` handler), so the freshly loaded tab would hang at boot. A
// separate database sidesteps that. The cost is that deleting a document can't
// drop its link in the same transaction; the engine treats a link whose
// document is gone as "removed from this device" and drops it then.

import { FOLDER_LINKS, foldersDbTx } from "../storage/folders";

const DB_NAME = "open-poly-sync";
// Version 1, and it stays there: folders keep their Drive links in the
// folders database instead (FOLDER_LINKS, storage/folders.ts), so a tab still
// on a build from before folders keeps syncing alongside a newer one.
const DB_VERSION = 1;
const LINKS = "links";

/** How one local document relates to Google Drive, under one Google account
 *  (`account` = the email it was linked under; links made under another
 *  account are ignored, so switching accounts never cross-wires documents).
 *  Either linked to a Drive file, or opted out (`localOnly`). */
export interface SyncLink {
  docId: string;
  account: string;
  /** The Drive file this document syncs with. Absent when `localOnly`. */
  fileId?: string;
  /** Drive's `version` of that file at the last sync — any other value means
   *  it changed in Drive since. */
  remoteVersion?: string;
  /** docHash of what both sides held at the last sync. */
  syncedHash?: string;
  /** The local `updatedAt` at the last sync. Unchanged = no local edits, known
   *  without loading and hashing the full record. */
  syncedUpdatedAt?: number;
  /** The name at the last sync. A rename doesn't bump `updatedAt` (db.ts), so
   *  this is how a rename alone is noticed. */
  syncedName?: string;
  /** The user chose to keep this document off Drive. */
  localOnly?: boolean;
  /** Byte size of the thumbnail Drive's copy carries (0 = none), standing in
   *  for its identity: a different local size means a newer capture to send. */
  thumbSize?: number;
  /** The document's folder HERE at the last sync (null = top level), and its
   *  parent IN DRIVE then (a Drive folder id). Kept apart because the two can
   *  legitimately differ: a file the user dragged into a Drive folder of their
   *  own shows at the top level here, and stays where they put it in Drive.
   *  Both absent on links made before folders existed: the next pass records
   *  them without moving anything. */
  syncedFolderId?: string | null;
  syncedParentFile?: string;
}

/** How one local folder relates to its Drive folder, under one account. */
export interface FolderLink {
  folderId: string;
  account: string;
  fileId: string;
  /** Name and parent (an Open Poly folder id, null = top level) at the last
   *  sync — what tells "renamed / moved here" from "renamed / moved in Drive". */
  syncedName: string;
  syncedParent: string | null;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = openAt(DB_VERSION).catch((e: unknown) => {
    // Already at a HIGHER version (a later build, or an early build of the
    // folders work that raised it to 2): open it as it is — the `links`
    // store every version has is all this needs. Anything else: let the next
    // call try again rather than keep the failure forever.
    if (e instanceof DOMException && e.name === "VersionError") return openAt(undefined);
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

function openAt(version: number | undefined): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(LINKS)) req.result.createObjectStore(LINKS, { keyPath: "docId" });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Let a future version's upgrade through instead of blocking it — the
      // mistake this database exists to route around.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const db = await openDB();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(LINKS, mode);
    const req = fn(t.objectStore(LINKS));
    t.oncomplete = () => resolve(req ? req.result : (undefined as T));
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export function listSyncLinks(): Promise<SyncLink[]> {
  return tx<SyncLink[]>("readonly", (s) => s.getAll());
}

export function putSyncLink(link: SyncLink): Promise<void> {
  return tx<void>("readwrite", (s) => {
    s.put(link);
  });
}

export function deleteSyncLink(docId: string): Promise<void> {
  return tx<void>("readwrite", (s) => {
    s.delete(docId);
  });
}

export function listFolderLinks(): Promise<FolderLink[]> {
  return foldersDbTx<FolderLink[]>("readonly", (s) => s.getAll(), FOLDER_LINKS);
}

export function putFolderLink(link: FolderLink): Promise<void> {
  return foldersDbTx<void>(
    "readwrite",
    (s) => {
      s.put(link);
    },
    FOLDER_LINKS,
  );
}

export function deleteFolderLink(folderId: string): Promise<void> {
  return foldersDbTx<void>(
    "readwrite",
    (s) => {
      s.delete(folderId);
    },
    FOLDER_LINKS,
  );
}

/** Test hook: drop the cached connection (see db.ts's twin). */
export function __resetSyncStoreForTests(): void {
  dbPromise = null;
}
