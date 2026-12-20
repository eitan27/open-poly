// @vitest-environment jsdom
//
// The first tests this subsystem has ever had, and the reason extracting it had
// to wait for a jsdom setup: every path here is effectful — IndexedDB,
// localStorage, BroadcastChannel, timers, a canvas — so no pure test could reach
// it, and the branch that first extracted it verified by hand and said as much.
//
// Setup mirrors src/storage/db.test.ts: a FRESH fake IDBFactory per test plus
// `__resetDBForTests()`, because the db module caches its connection. Storage
// comes from installWebStorage() — vitest's jsdom globals hand back a bare `{}`
// for localStorage (see src/test/webStorage.ts).

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { __resetDBForTests, listMeta, loadDoc, putDoc, setActiveDocId, type StoredDoc } from "../storage/db";
import { createDocument } from "../document/document";
import { serializeDocFile } from "../storage/docFile";
import { __resetFoldersForTests, deleteFolder, folderPath, listFolders } from "../storage/folders";
import { createFolder } from "../storage/folderOps";
import type { UploadFile } from "../storage/bundle";
import { unzipSync, strFromU8 } from "fflate";
import { installWebStorage } from "../test/webStorage";
import { usePersistedDocuments, type ImportResult, type UsePersistedDocumentsParams } from "./usePersistedDocuments";
import type { Document } from "../document/types";
import type { ViewportApi } from "../viewport/types";
import type { AssemblyDoc } from "../assembly/types";
import { createAssembly } from "../assembly/assembly";
import { IDENTITY } from "../assembly/placement";

const record = (id: string, name: string, over: Partial<StoredDoc> = {}): StoredDoc => ({
  id,
  name,
  doc: createDocument(),
  updatedAt: Date.now(),
  createdAt: Date.now(),
  ...over,
});

/** The params App.tsx passes, with spies so a test can assert what the hook
 *  asked the app to do. Overridable per test. */
function params(over: Partial<UsePersistedDocumentsParams> = {}) {
  const viewApiRef = { current: null as ViewportApi | null };
  // Object.assign rather than a spread + `satisfies`: spreading `over` widens
  // each spy to `Mock | the plain signature`, and `.mock` then doesn't exist on
  // the union. tsc -b catches that; vitest alone does not.
  const base = {
    doc: createDocument(),
    resetDoc: vi.fn(),
    assembly: null as AssemblyDoc | null,
    resetAssembly: vi.fn(),
    rawMeshes: [] as UsePersistedDocumentsParams["rawMeshes"],
    setRawMeshes: vi.fn(),
    meshesBuiltFor: { current: null } as UsePersistedDocumentsParams["meshesBuiltFor"],
    regenSettledSeq: 0,
    sectionView: { enabled: false } as UsePersistedDocumentsParams["sectionView"],
    setSectionView: vi.fn(),
    setSelection: vi.fn(),
    viewApiRef,
    onDocumentAdopted: vi.fn(),
    downloadBlob: vi.fn(),
    safeFilename: (n: string) => n.replace(/[^a-z0-9_-]+/gi, "_"),
  };
  return Object.assign(base, over);
}

/** Render the hook and wait for the boot-restore effect to finish. It sets
 *  `activeId` in its `finally`, so that is the signal it has settled. */
async function boot(over: Partial<UsePersistedDocumentsParams> = {}) {
  const p = params(over);
  const r = renderHook(() => usePersistedDocuments(p));
  await waitFor(() => expect(r.result.current.activeId).not.toBeNull());
  return { ...r, p };
}

/** A picked file, as the Documents dialog hands it to importDocuments. */
function upload(text: string, path: string): UploadFile {
  return { path, bytes: new TextEncoder().encode(text) };
}

/** jsdom's Blob has no .text()/.arrayBuffer(); FileReader it has. */
function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(new Uint8Array(fr.result as ArrayBuffer));
    fr.readAsArrayBuffer(blob);
  });
}

beforeEach(() => {
  installWebStorage();
  globalThis.indexedDB = new IDBFactory();
  __resetDBForTests();
  __resetFoldersForTests();
});
afterEach(() => {
  // Unmount explicitly: vitest.config.ts does not set `globals: true`, so
  // @testing-library's automatic cleanup never registers. Without this a
  // previous test's hook stays mounted, its debounced autosave fires during a
  // LATER test and writes a record into that test's fresh IDBFactory — which
  // showed up as "deleting the last document" finding a stray `Untitled 2` and
  // adopting it instead of seeding. It passed in isolation and failed in the
  // suite, which is the signature of leaked state rather than a real defect.
  cleanup();
  vi.useRealTimers();
});

describe("boot restore", () => {
  it("seeds a fresh document when storage is empty", async () => {
    const { result, p } = await boot();
    expect(result.current.docName).toBe("Untitled");
    expect(result.current.docIdRef.current).toBeTruthy();
    expect(result.current.activeId).toBe(result.current.docIdRef.current);
    expect(result.current.docRecoveryBanner).toBeNull();
    // Nothing was restored, so the document was never replaced.
    expect(p.resetDoc).not.toHaveBeenCalled();
  });

  it("restores the tab's active document, not merely the most recent", async () => {
    // The distinction matters: another tab may have touched a newer record, and
    // this tab should still come back to the one IT had open.
    await putDoc(record("older", "Older", { updatedAt: 1 }));
    await putDoc(record("newer", "Newer", { updatedAt: 9_999_999 }));
    setActiveDocId("older");
    const { result } = await boot();
    expect(result.current.docName).toBe("Older");
    expect(result.current.docIdRef.current).toBe("older");
  });

  it("falls back to the most recent when there is no active pointer", async () => {
    await putDoc(record("a", "A", { updatedAt: 1 }));
    await putDoc(record("b", "B", { updatedAt: 9_999_999 }));
    const { result } = await boot();
    expect(result.current.docName).toBe("B");
  });

  it("paints the saved meshes immediately, so a heavy document is not blank", async () => {
    const meshes = [{ id: "m1", mesh: {} as never }];
    await putDoc(record("m", "Meshy", { meshes }));
    setActiveDocId("m");
    const { p } = await boot();
    expect(p.setRawMeshes).toHaveBeenCalledWith(meshes);
  });

  it("adopts the restored document and tells the app about it", async () => {
    await putDoc(record("x", "Restored"));
    setActiveDocId("x");
    const { p } = await boot();
    expect(p.resetDoc).toHaveBeenCalledTimes(1);
    expect(p.onDocumentAdopted).toHaveBeenCalledTimes(1);
  });

  it("names an empty record 'Untitled' rather than showing a blank title", async () => {
    await putDoc(record("x", ""));
    setActiveDocId("x");
    const { result } = await boot();
    expect(result.current.docName).toBe("Untitled");
  });
});

describe("boot restore — the corrupt-record path", () => {
  /** A record whose `doc` cannot migrate (`features` is not an array). */
  const corrupt = (id: string, name: string) =>
    ({ ...record(id, name), doc: { features: "not-an-array" } as unknown as Document }) satisfies StoredDoc;

  it("surfaces a banner instead of silently falling back to a blank document", async () => {
    await putDoc(corrupt("bad", "Broken"));
    setActiveDocId("bad");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { result } = await boot();
    expect(result.current.docRecoveryBanner).toEqual({ kind: "corrupted", name: "Broken" });
    warn.mockRestore();
  });

  it("NEVER adopts the broken record's id — the quiet-data-loss guard", async () => {
    // If docIdRef pointed at the corrupt record, the next autosave would
    // overwrite its real content with the fresh seed. This is the whole reason
    // migrateDocument runs before anything is mutated.
    await putDoc(corrupt("bad", "Broken"));
    setActiveDocId("bad");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { result, p } = await boot();
    expect(result.current.docIdRef.current).not.toBe("bad");
    expect(p.resetDoc).not.toHaveBeenCalled();
    // And the record is still there to be exported/deleted by the user.
    expect(await loadDoc("bad")).toBeTruthy();
    warn.mockRestore();
  });

  it("the banner can be dismissed", async () => {
    await putDoc(corrupt("bad", "Broken"));
    setActiveDocId("bad");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { result } = await boot();
    act(() => result.current.setDocRecoveryBanner(null));
    expect(result.current.docRecoveryBanner).toBeNull();
    warn.mockRestore();
  });
});

describe("autosave", () => {
  it("writes the working document after the debounce, not before", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = await boot();
    const id = result.current.docIdRef.current!;
    expect(await loadDoc(id)).toBeUndefined(); // nothing yet
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(async () => expect(await loadDoc(id)).toBeTruthy());
  });

  it("marks the saved meshes stale unless they were built from the doc it saves", async () => {
    const mesh = { name: "b", faces: { vertices: [], triangles: [] }, edges: { lines: [] } };
    const rawMeshes = [{ id: "b", mesh }] as UsePersistedDocumentsParams["rawMeshes"];
    const doc = createDocument();
    const meshesBuiltFor: UsePersistedDocumentsParams["meshesBuiltFor"] = { current: null };
    const { result } = await boot({ doc, rawMeshes, meshesBuiltFor });
    const id = result.current.docIdRef.current!;
    await act(() => result.current.flushSave());
    expect((await loadDoc(id))?.meshesStale).toBe(true);
    meshesBuiltFor.current = doc;
    await act(() => result.current.flushSave());
    expect((await loadDoc(id))?.meshesStale).toBeUndefined();
  });

  it("persists a rename through the same path", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = await boot();
    const id = result.current.docIdRef.current!;
    await act(async () => {
      result.current.setDocName("Bracket");
    });
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(async () => expect((await loadDoc(id))?.name).toBe("Bracket"));
  });

  it("preserves createdAt across saves — it is not reset on every write", async () => {
    await putDoc(record("x", "X", { createdAt: 12_345 }));
    setActiveDocId("x");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = await boot();
    await act(async () => {
      result.current.setDocName("Renamed");
      vi.advanceTimersByTime(700);
    });
    await waitFor(async () => expect((await loadDoc("x"))?.createdAt).toBe(12_345));
  });
});

describe("multi-document actions", () => {
  it("newDocument creates a record that exists in the list before it is edited", async () => {
    const { result } = await boot();
    const firstId = result.current.docIdRef.current;
    await act(async () => {
      await result.current.newDocument();
    });
    expect(result.current.docIdRef.current).not.toBe(firstId);
    const metas = await listMeta();
    expect(metas.some((m) => m.id === result.current.docIdRef.current)).toBe(true);
  });

  it("newDocument picks the next free Untitled name", async () => {
    const { result } = await boot();
    await act(async () => {
      await result.current.newDocument();
    });
    expect(result.current.docName).toMatch(/^Untitled/);
  });

  it("openDocument switches the active id and clears the selection", async () => {
    // Seed the doc to switch TO *after* boot: boot's most-recent fallback would
    // otherwise adopt it, making the switch a no-op and the test vacuous.
    const { result, p } = await boot();
    await putDoc(record("other", "Other"));
    await act(async () => {
      await result.current.openDocument("other");
    });
    expect(result.current.docIdRef.current).toBe("other");
    expect(result.current.docName).toBe("Other");
    expect(result.current.activeId).toBe("other");
    expect(p.setSelection).toHaveBeenCalledWith([]);
  });

  it("openDocument is a no-op on the document already open", async () => {
    const { result, p } = await boot();
    const before = p.resetDoc.mock.calls.length;
    await act(async () => {
      await result.current.openDocument(result.current.docIdRef.current!);
    });
    expect(p.resetDoc.mock.calls.length).toBe(before);
  });

  it("openDocument rejects a document that no longer exists", async () => {
    const { result } = await boot();
    await expect(result.current.openDocument("ghost")).rejects.toThrow(/no longer exists/i);
  });

  it("openDocument raises CorruptDocError for a record that will not migrate", async () => {
    const { result } = await boot();
    await putDoc({ ...record("bad", "Broken"), doc: { features: 1 } as unknown as Document });
    await expect(result.current.openDocument("bad")).rejects.toMatchObject({ name: "CorruptDocError" });
  });

  it("duplicateDocument copies under a new id with a derived name", async () => {
    const { result } = await boot();
    await putDoc(record("src", "Bracket"));
    await act(async () => {
      await result.current.duplicateDocument("src");
    });
    expect(result.current.docIdRef.current).not.toBe("src");
    expect(result.current.docName).toMatch(/Bracket/);
    expect(await loadDoc("src")).toBeTruthy(); // the original survives
  });

  it("renameDocument renames the ACTIVE document in state and in storage", async () => {
    const { result } = await boot();
    const id = result.current.docIdRef.current!;
    await putDoc(record(id, "Untitled"));
    await act(async () => {
      await result.current.renameDocument(id, "Flange");
    });
    expect(result.current.docName).toBe("Flange");
    await waitFor(async () => expect((await loadDoc(id))?.name).toBe("Flange"));
  });

  it("renameDocument on an INACTIVE document leaves the open one's title alone", async () => {
    const { result } = await boot();
    await putDoc(record("other", "Other"));
    const openName = result.current.docName;
    await act(async () => {
      await result.current.renameDocument("other", "Renamed");
    });
    expect(result.current.docName).toBe(openName);
    expect((await loadDoc("other"))?.name).toBe("Renamed");
  });

  it("deleteDocument removes an inactive document without switching away", async () => {
    const { result } = await boot();
    await putDoc(record("other", "Other"));
    const id = result.current.docIdRef.current;
    await act(async () => {
      await result.current.deleteDocument("other");
    });
    expect(result.current.docIdRef.current).toBe(id);
    expect(await loadDoc("other")).toBeUndefined();
  });

  it("deleting the ACTIVE document falls back to the next most recent", async () => {
    const { result } = await boot();
    const active = result.current.docIdRef.current!;
    await putDoc(record(active, "Active", { updatedAt: 1 }));
    await putDoc(record("keep", "Keep", { updatedAt: 5 }));
    await act(async () => {
      await result.current.deleteDocument(active);
    });
    expect(result.current.docIdRef.current).toBe("keep");
    expect(result.current.docName).toBe("Keep");
  });

  it("deleting the LAST document seeds a fresh one rather than leaving none", async () => {
    const { result } = await boot();
    const active = result.current.docIdRef.current!;
    await putDoc(record(active, "Only"));
    await act(async () => {
      await result.current.deleteDocument(active);
    });
    expect(result.current.docIdRef.current).not.toBe(active);
    expect(result.current.docName).toBe("Untitled");
    expect(await listMeta()).toHaveLength(1);
  });
});

describe("export / import", () => {
  it("exportDocument hands a .openpoly.json blob to the caller's downloader", async () => {
    const { result, p } = await boot();
    await putDoc(record("x", "My Part"));
    await act(async () => {
      await result.current.exportDocument("x");
    });
    expect(p.downloadBlob).toHaveBeenCalledTimes(1);
    const [blob, filename] = p.downloadBlob.mock.calls[0];
    expect(filename).toBe("My_Part.openpoly.json");
    expect(blob).toBeInstanceOf(Blob);
  });

  it("exportDocument does nothing for a document that is not there", async () => {
    const { result, p } = await boot();
    await act(async () => {
      await result.current.exportDocument("ghost");
    });
    expect(p.downloadBlob).not.toHaveBeenCalled();
  });

  it("importDocuments opens a lone file as a NEW document, never overwriting one", async () => {
    const { result } = await boot();
    await putDoc(record("existing", "Existing"));
    // Build the fixture with the real serializer, so the envelope can't drift
    // out from under the test the way a hand-written literal would. Even with
    // the id of a document that's here, the import gets a fresh one.
    const text = serializeDocFile("Imported", createDocument(), undefined, { id: "existing" });
    let r: ImportResult | undefined;
    await act(async () => {
      r = await result.current.importDocuments([upload(text, "Imported.openpoly.json")]);
    });
    expect(r).toMatchObject({ imported: 1, opened: true, errors: [] });
    expect(result.current.docName).toMatch(/Imported/);
    expect(result.current.docIdRef.current).not.toBe("existing");
    expect((await loadDoc("existing"))?.name).toBe("Existing");
  });

  it("importDocuments reports a bad file rather than throwing at the dialog", async () => {
    const { result } = await boot();
    let r: ImportResult | undefined;
    await act(async () => {
      r = await result.current.importDocuments([upload("{ not json", "bad.json")]);
    });
    expect(r?.imported).toBe(0);
    expect(r?.errors).toEqual(["bad.json: Not a JSON file."]);
  });
});

describe("assembly documents", () => {
  const anAssembly = (): AssemblyDoc => ({
    ...createAssembly(),
    instances: [
      { id: "i1", name: "Bracket <1>", source: { docId: "p", partId: "ext1" }, transform: IDENTITY, grounded: true },
    ],
  });

  it("newDocument('assembly') stores an assembly record and hands it to the app", async () => {
    const { result, p } = await boot();
    await act(async () => {
      await result.current.newDocument("assembly");
    });
    const rec = await loadDoc(result.current.docIdRef.current!);
    expect(rec?.assembly).toEqual(createAssembly());
    expect(p.resetAssembly).toHaveBeenLastCalledWith(createAssembly());
    const meta = (await listMeta()).find((m) => m.id === rec!.id);
    expect(meta?.kind).toBe("assembly");
  });

  it("newDocument() with no kind is still a part", async () => {
    const { result, p } = await boot();
    await act(async () => {
      await result.current.newDocument();
    });
    expect((await loadDoc(result.current.docIdRef.current!))?.assembly).toBeUndefined();
    expect(p.resetAssembly).toHaveBeenLastCalledWith(null);
  });

  it("opening an assembly hands the app its assembly; opening a part clears it", async () => {
    const { result, p } = await boot();
    await putDoc(record("asm", "Asm", { assembly: anAssembly() }));
    await putDoc(record("part", "Part"));
    await act(async () => {
      await result.current.openDocument("asm");
    });
    expect(p.resetAssembly).toHaveBeenLastCalledWith(anAssembly());
    await act(async () => {
      await result.current.openDocument("part");
    });
    expect(p.resetAssembly).toHaveBeenLastCalledWith(null);
  });

  it("restores an assembly at boot", async () => {
    await putDoc(record("asm", "Asm", { assembly: anAssembly() }));
    setActiveDocId("asm");
    const { p } = await boot();
    expect(p.resetAssembly).toHaveBeenCalledWith(anAssembly());
  });

  it("refuses a record whose assembly is corrupt, without adopting its id", async () => {
    await putDoc(record("bad", "Bad", { assembly: { instances: "no" } as unknown as AssemblyDoc }));
    setActiveDocId("bad");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { result } = await boot();
    expect(result.current.docIdRef.current).not.toBe("bad");
    expect(result.current.docRecoveryBanner).toEqual({ kind: "corrupted", name: "Bad" });
    warn.mockRestore();
  });

  it("autosaves the assembly, and no meshes with it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = await boot({ assembly: anAssembly(), rawMeshes: [{ id: "m", mesh: {} as never }] });
    const id = result.current.docIdRef.current!;
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    await waitFor(async () => expect(await loadDoc(id)).toBeTruthy());
    const rec = await loadDoc(id);
    expect(rec?.assembly).toEqual(anAssembly());
    expect(rec?.meshes).toBeUndefined();
    const meta = (await listMeta()).find((m) => m.id === id);
    expect(meta).toMatchObject({ kind: "assembly", instanceCount: 1, mateCount: 0, partCount: 0 });
    expect(meta?.unbuilt).toBeUndefined();
  });

  it("exports and re-imports an assembly as an assembly", async () => {
    const { result, p } = await boot();
    await putDoc(record("asm", "Asm", { assembly: anAssembly() }));
    await act(async () => {
      await result.current.exportDocument("asm");
    });
    const [blob] = p.downloadBlob.mock.calls[0] as [Blob, string];
    // jsdom's Blob has no .text() (see fileWithText); FileReader it has.
    const text = await new Promise<string>((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as string);
      fr.readAsText(blob);
    });
    let r: ImportResult | undefined;
    await act(async () => {
      r = await result.current.importDocuments([upload(text, "Asm.openpoly.json")]);
    });
    expect(r?.opened).toBe(true);
    const imported = await loadDoc(result.current.docIdRef.current!);
    expect(imported?.id).not.toBe("asm");
    expect(imported?.assembly).toEqual(anAssembly());
  });
});

describe("the multi-tab guard", () => {
  it("does not warn when this tab is the only holder", async () => {
    const { result } = await boot();
    await waitFor(() => expect(result.current.docInOtherTab).toBe(false));
  });

  it("warns when another tab announces the SAME document", async () => {
    const { result } = await boot();
    const id = result.current.activeId!;
    const other = new BroadcastChannel("openpoly-docs");
    act(() => {
      other.postMessage({ t: "open", docId: id, tab: "another-tab" });
    });
    await waitFor(() => expect(result.current.docInOtherTab).toBe(true));
    other.close();
  });

  it("ignores a tab holding a DIFFERENT document", async () => {
    const { result } = await boot();
    const other = new BroadcastChannel("openpoly-docs");
    act(() => {
      other.postMessage({ t: "open", docId: "some-other-doc", tab: "another-tab" });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.docInOtherTab).toBe(false);
    other.close();
  });

  it("clears the warning when the other holder leaves", async () => {
    const { result } = await boot();
    const id = result.current.activeId!;
    const other = new BroadcastChannel("openpoly-docs");
    act(() => {
      other.postMessage({ t: "open", docId: id, tab: "another-tab" });
    });
    await waitFor(() => expect(result.current.docInOtherTab).toBe(true));
    act(() => {
      other.postMessage({ t: "leave", docId: id, tab: "another-tab" });
    });
    await waitFor(() => expect(result.current.docInOtherTab).toBe(false));
    other.close();
  });
});

describe("moving many documents (Export all / folder Export / batch import)", () => {
  const asmUsing = (docId: string): AssemblyDoc => ({
    ...createAssembly(),
    instances: [
      { id: "i1", name: "Bracket <1>", source: { docId, partId: "ext1" }, transform: IDENTITY, grounded: true },
    ],
  });

  it("round-trips folders and keeps an assembly pointing at its part's copy", async () => {
    const { result, p } = await boot();
    const brackets = await createFolder("Brackets", null);
    const v2 = await createFolder("V2", brackets.id);
    await putDoc(record("part1", "Hinge"), { folderId: v2.id });
    await putDoc(record("asm1", "Arm", { assembly: asmUsing("part1") }), { folderId: brackets.id });
    await putDoc(record("loose", "Elsewhere"));

    // Export the Brackets folder: the zip's top directory is the folder.
    let n = 0;
    await act(async () => {
      n = await result.current.exportDocuments(brackets.id, "Brackets.zip");
    });
    expect(n).toBe(2);
    const [blob, filename] = p.downloadBlob.mock.calls.at(-1) as [Blob, string];
    expect(filename).toBe("Brackets.zip");
    const zipped = await blobBytes(blob);
    expect(Object.keys(unzipSync(zipped)).sort()).toEqual([
      "Brackets/Arm.openpoly.json",
      "Brackets/V2/Hinge.openpoly.json",
      "openpoly-bundle.json",
    ]);

    // Import it back into the same browser: new documents, merged into the
    // existing Brackets folder, the assembly on the NEW hinge.
    const before = new Set((await listMeta()).map((m) => m.id));
    let r: ImportResult | undefined;
    await act(async () => {
      r = await result.current.importDocuments([{ path: "Brackets.zip", bytes: zipped }]);
    });
    expect(r).toMatchObject({ imported: 2, opened: false, errors: [], folderIds: [brackets.id] });
    const folders = await listFolders();
    expect(folders.filter((f) => f.name === "Brackets")).toHaveLength(1);
    const added = (await listMeta()).filter((m) => !before.has(m.id));
    const hinge = added.find((m) => m.name.startsWith("Hinge"))!;
    const arm = added.find((m) => m.name.startsWith("Arm"))!;
    expect(hinge.name).toBe("Hinge 2"); // a same-named document was already there
    expect(folderPath(folders, hinge.folderId)).toEqual(["Brackets", "V2"]);
    expect(folderPath(folders, arm.folderId)).toEqual(["Brackets"]);
    expect((await loadDoc(arm.id))?.assembly?.instances[0].source.docId).toBe(hinge.id);
    // The originals are untouched.
    expect((await loadDoc("asm1"))?.assembly?.instances[0].source.docId).toBe("part1");
  });

  it("Export all saves every document with its folder path, and carries ids", async () => {
    const { result, p } = await boot();
    const f = await createFolder("Jigs", null);
    await putDoc(record("a", "A"), { folderId: f.id });
    let n = 0;
    await act(async () => {
      n = await result.current.exportDocuments(null, "all.zip");
    });
    expect(n).toBe(2); // A plus the seeded Untitled
    const files = unzipSync(await blobBytes((p.downloadBlob.mock.calls.at(-1) as [Blob])[0]));
    expect(Object.keys(files).sort()).toEqual([
      "Jigs/A.openpoly.json",
      "Untitled.openpoly.json",
      "openpoly-bundle.json",
    ]);
    expect(JSON.parse(strFromU8(files["Jigs/A.openpoly.json"])).id).toBe("a");
  });

  it("an empty folder comes across, and a zip of only folders says so", async () => {
    const { result, p } = await boot();
    const jigs = await createFolder("Jigs", null);
    await createFolder("Empty", jigs.id);
    await putDoc(record("a", "A"), { folderId: jigs.id });
    await act(async () => {
      await result.current.exportDocuments(jigs.id, "jigs.zip");
    });
    const zipped = await blobBytes((p.downloadBlob.mock.calls.at(-1) as [Blob])[0]);
    // Into a browser without them: remove the folders, keep the documents.
    for (const f of await listFolders()) await deleteFolder(f.id);
    let r: ImportResult | undefined;
    await act(async () => {
      r = await result.current.importDocuments([{ path: "jigs.zip", bytes: zipped }]);
    });
    expect(r).toMatchObject({ imported: 1, foldersMade: 2, errors: [] });
    const folders = await listFolders();
    expect(folders.map((f) => folderPath(folders, f.id).join("/")).sort()).toEqual(["Jigs", "Jigs/Empty"]);
  });

  it("a separately picked part and assembly still link up", async () => {
    const { result } = await boot();
    const part = serializeDocFile("Gear", createDocument(), undefined, { id: "g-old" });
    const asm = serializeDocFile("Drive", createDocument(), asmUsing("g-old"), { id: "d-old" });
    let r: ImportResult | undefined;
    await act(async () => {
      // The assembly first: it must still find the part imported after it.
      r = await result.current.importDocuments([
        upload(asm, "Drive.openpoly.json"),
        upload(part, "Gear.openpoly.json"),
      ]);
    });
    expect(r).toMatchObject({ imported: 2, opened: false });
    const metas = await listMeta();
    const gear = metas.find((m) => m.name === "Gear")!;
    const drive = metas.find((m) => m.name === "Drive")!;
    expect((await loadDoc(drive.id))?.assembly?.instances[0].source.docId).toBe(gear.id);
  });
});
