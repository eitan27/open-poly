import { beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { __resetDBForTests, listMeta, putDoc } from "./db";
import { __resetFoldersForTests, listFolders, putFolder } from "./folders";
import { createFolder, deleteFolderKeepContents, moveFolder, renameFolder } from "./folderOps";
import { createDocument } from "../document/document";

const rec = (id: string) => ({ id, name: id, doc: createDocument(), updatedAt: 1, createdAt: 1 });

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  __resetDBForTests();
  __resetFoldersForTests();
});

describe("folder actions", () => {
  it("a folder whose parent is gone renames as the top-level folder it shows as", async () => {
    await createFolder("Brackets", null);
    const orphan = await createFolder("Other", null);
    await putFolder({ ...orphan, parentId: "gone" }); // its parent was deleted elsewhere
    await renameFolder(orphan.id, "Brackets");
    expect((await listFolders()).find((f) => f.id === orphan.id)?.name).toBe("Brackets 2");
  });

  it("keeps sibling names unique on create, rename and move", async () => {
    const a = await createFolder("Brackets", null);
    const b = await createFolder("Brackets", null);
    expect(b.name).toBe("Brackets 2");
    const inner = await createFolder("Brackets", a.id); // a different level: fine
    expect(inner.name).toBe("Brackets");
    await renameFolder(b.id, "Brackets");
    expect((await listFolders()).find((f) => f.id === b.id)?.name).toBe("Brackets 2");
    await moveFolder(inner.id, null);
    expect((await listFolders()).find((f) => f.id === inner.id)?.name).toBe("Brackets 3");
  });

  it("refuses to move a folder into its own subfolder", async () => {
    const a = await createFolder("A", null);
    const b = await createFolder("B", a.id);
    await expect(moveFolder(a.id, b.id)).rejects.toThrow(/own folders/);
  });

  it("delete-keep moves documents and subfolders up one level", async () => {
    const top = await createFolder("Top", null);
    const mid = await createFolder("Mid", top.id);
    const sub = await createFolder("Sub", mid.id);
    await putDoc(rec("d1"), { folderId: mid.id });
    await putDoc(rec("d2"), { folderId: sub.id });
    await deleteFolderKeepContents(mid.id);
    const folders = await listFolders();
    expect(folders.map((f) => f.id).sort()).toEqual([sub.id, top.id].sort());
    expect(folders.find((f) => f.id === sub.id)?.parentId).toBe(top.id);
    const metas = await listMeta();
    expect(metas.find((m) => m.id === "d1")?.folderId).toBe(top.id);
    expect(metas.find((m) => m.id === "d2")?.folderId).toBe(sub.id);
  });
});
