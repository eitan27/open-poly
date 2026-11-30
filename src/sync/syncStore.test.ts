import { beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { __resetSyncStoreForTests, listSyncLinks, putSyncLink } from "./syncStore";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  __resetSyncStoreForTests();
});

/** Create "open-poly-sync" at `version` with its `links` store, as an
 *  earlier (or later) build would have. */
function seed(version: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open("open-poly-sync", version);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("links", { keyPath: "docId" });
      req.result.createObjectStore("folderLinks", { keyPath: "folderId" });
    };
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

describe("syncStore", () => {
  it("opens a database a build left at a higher version, instead of failing every sync", async () => {
    await seed(2);
    await putSyncLink({ docId: "d1", account: "a@example.com", fileId: "f1" });
    expect(await listSyncLinks()).toEqual([{ docId: "d1", account: "a@example.com", fileId: "f1" }]);
  });
});
