// Folders: the pure tree helpers, and the folder database round trip
// (fake-indexeddb, fresh factory per test — see db.test.ts).
import { beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  __resetFoldersForTests,
  ancestorsOf,
  buildTree,
  deleteFolder,
  folderContents,
  folderPath,
  listFolders,
  matchesQuery,
  putFolder,
  wouldCycle,
  type Folder,
} from "./folders";
import type { DocMeta } from "./db";

const f = (id: string, parentId: string | null = null, name = id): Folder => ({
  id,
  name,
  parentId,
  createdAt: 0,
  updatedAt: 0,
});
const m = (id: string, folderId?: string, extra: Partial<DocMeta> = {}): DocMeta => ({
  id,
  name: id,
  updatedAt: 0,
  createdAt: 0,
  featureCount: 0,
  partCount: 0,
  ...(folderId ? { folderId } : {}),
  ...extra,
});

describe("wouldCycle", () => {
  const folders = [f("a"), f("b", "a"), f("c", "b")];
  it("refuses a folder inside itself or its own descendant", () => {
    expect(wouldCycle(folders, "a", "a")).toBe(true);
    expect(wouldCycle(folders, "a", "c")).toBe(true);
    expect(wouldCycle(folders, "b", "c")).toBe(true);
  });
  it("allows moves elsewhere, including to the top level", () => {
    expect(wouldCycle(folders, "c", "a")).toBe(false);
    expect(wouldCycle(folders, "c", null)).toBe(false);
    expect(wouldCycle(folders, "b", null)).toBe(false);
  });
});

describe("folderPath / ancestorsOf", () => {
  const folders = [f("a", null, "Brackets"), f("b", "a", "V2")];
  it("names the chain from the top down", () => {
    expect(folderPath(folders, "b")).toEqual(["Brackets", "V2"]);
    expect(ancestorsOf(folders, "b")).toEqual(["a", "b"]);
    expect(folderPath(folders, undefined)).toEqual([]);
  });
  it("treats a missing folder as top level", () => {
    expect(folderPath(folders, "gone")).toEqual([]);
    expect(folderPath([f("x", "gone", "X")], "x")).toEqual(["X"]);
  });
});

describe("folderContents", () => {
  it("collects nested folders and every document inside them", () => {
    const folders = [f("a"), f("b", "a"), f("c", "b"), f("other")];
    const metas = [m("d1", "a"), m("d2", "c"), m("d3", "other"), m("d4")];
    const { folderIds, docIds } = folderContents(folders, metas, "a");
    expect(folderIds.sort()).toEqual(["b", "c"]);
    expect(docIds.sort()).toEqual(["d1", "d2"]);
  });
});

/** A tree row's id, whatever it is. */
const rowId = (r: ReturnType<typeof buildTree>[number]) =>
  r.kind === "folder" ? r.folder.id : r.kind === "doc" ? r.meta.id : r.remote.fileId;

describe("buildTree", () => {
  const folders = [f("z", null, "Zeta"), f("a", null, "alpha"), f("sub", "a", "Sub")];
  const metas = [m("top"), m("inA", "a"), m("inSub", "sub"), m("orphan", "gone")];
  it("lists folders first by name, then documents; collapsed folders hide children", () => {
    const rows = buildTree(folders, metas, new Set());
    expect(rows.map((r) => rowId(r))).toEqual(["a", "z", "top", "orphan"]);
    const a = rows[0];
    expect(a.kind === "folder" && a.childCount).toBe(2);
  });
  it("indents the children of expanded folders", () => {
    const rows = buildTree(folders, metas, new Set(["a", "sub"]));
    expect(rows.map((r) => [rowId(r), r.depth])).toEqual([
      ["a", 0],
      ["sub", 1],
      ["inSub", 2],
      ["inA", 1],
      ["z", 0],
      ["top", 0],
      ["orphan", 0],
    ]);
  });
  it("filters documents but always shows folders", () => {
    const rows = buildTree(folders, metas, new Set(["a"]), (x) => x.id === "top");
    expect(rows.map((r) => rowId(r))).toEqual(["a", "sub", "z", "top"]);
  });
  it("places Drive-only documents in their folder, after the local ones", () => {
    const rows = buildTree(folders, metas, new Set(["a"]), () => true, [
      { fileId: "c1", folderId: "a" },
      { fileId: "c2" },
    ]);
    const ids = rows.map((r) => (r.kind === "folder" ? r.folder.id : r.kind === "doc" ? r.meta.id : r.remote.fileId));
    expect(ids).toEqual(["a", "sub", "inA", "c1", "z", "top", "orphan", "c2"]);
    expect(rows[0].kind === "folder" && rows[0].childCount).toBe(3);
  });
  it("shows folders caught in a cycle at the top level instead of losing them", () => {
    const rows = buildTree([f("p", "q"), f("q", "p")], [], new Set());
    expect(rows.map((r) => r.kind === "folder" && r.folder.id).sort()).toEqual(["p", "q"]);
  });
});

describe("matchesQuery", () => {
  it("is case-insensitive and needs every word", () => {
    expect(matchesQuery("Hinge Bracket v2", "bracket")).toBe(true);
    expect(matchesQuery("Hinge Bracket v2", "BRACK hin")).toBe(true);
    expect(matchesQuery("Hinge Bracket v2", "bracket v3")).toBe(false);
    expect(matchesQuery("Anything", "   ")).toBe(false);
  });
});

describe("folder database", () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    __resetFoldersForTests();
  });
  it("puts, lists and deletes folders", async () => {
    await putFolder(f("a", null, "A"));
    await putFolder(f("b", "a", "B"));
    expect((await listFolders()).map((x) => x.id).sort()).toEqual(["a", "b"]);
    await putFolder({ ...f("b", null, "B renamed") });
    expect((await listFolders()).find((x) => x.id === "b")).toMatchObject({ name: "B renamed", parentId: null });
    await deleteFolder("a");
    expect((await listFolders()).map((x) => x.id)).toEqual(["b"]);
  });
});
