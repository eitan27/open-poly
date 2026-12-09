import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  MANIFEST_NAME,
  bundleFiles,
  bundleFilename,
  planImport,
  remapAssembly,
  safeSegment,
  zipBundle,
  type BundleDoc,
} from "./bundle";
import { serializeDocFile } from "./docFile";
import { createDocument } from "../document/document";
import { createAssembly } from "../assembly/assembly";
import { IDENTITY } from "../assembly/placement";
import type { AssemblyDoc } from "../assembly/types";

const part = (id: string, name: string, folder: string[] = []): BundleDoc => ({
  id,
  name,
  doc: createDocument(),
  folder,
});
const asmUsing = (...docIds: string[]): AssemblyDoc => ({
  ...createAssembly(),
  instances: docIds.map((docId, n) => ({
    id: `i${n}`,
    name: `P <${n}>`,
    source: { docId, partId: "ext1" },
    transform: IDENTITY,
  })),
});

describe("safeSegment", () => {
  it("keeps readable names and replaces what a filesystem refuses", () => {
    expect(safeSegment("Bracket v2 (final)")).toBe("Bracket v2 (final)");
    expect(safeSegment('a/b\\c:d*e?"f<g>h|i')).toBe("a_b_c_d_e_f_g_h_i");
    expect(safeSegment("..")).toBe("_");
    expect(safeSegment("  ")).toBe("_");
    expect(safeSegment("trailing. ")).toBe("trailing");
    expect(safeSegment("CON")).toBe("_CON");
  });
});

describe("bundleFiles", () => {
  it("lays documents out by folder, and separates same names", () => {
    const files = bundleFiles([part("a", "Hinge", ["Brackets"]), part("b", "Hinge", ["Brackets"]), part("c", "Hinge")]);
    expect(Object.keys(files)).toEqual([
      "Brackets/Hinge.openpoly.json",
      "Brackets/Hinge 2.openpoly.json",
      "Hinge.openpoly.json",
      MANIFEST_NAME,
    ]);
    // The document's own name and id are inside.
    expect(JSON.parse(files["Brackets/Hinge 2.openpoly.json"])).toMatchObject({ name: "Hinge", id: "b" });
  });

  it("gives sibling folders whose safe names clash (or differ only by case) their own directories", () => {
    const files = bundleFiles([part("a", "X", ["A/B"]), part("b", "Y", ["A_B"]), part("c", "Z", ["a_b"])]);
    expect(Object.keys(files).filter((p) => p !== MANIFEST_NAME)).toEqual([
      "A_B/X.openpoly.json",
      "A_B 2/Y.openpoly.json",
      "a_b 3/Z.openpoly.json",
    ]);
  });
});

describe("folder names and empty folders survive a round trip", () => {
  it("restores names a directory can't hold, from the manifest", () => {
    const zip = zipBundle([part("a", "Hinge", ["A/B: rev?", "CON"])]);
    const plan = planImport([{ path: "x.zip", bytes: zip }]);
    expect(plan.errors).toEqual([]);
    expect(plan.items[0].folder).toEqual(["A/B: rev?", "CON"]);
  });

  it("carries empty folders, and their parents", () => {
    const zip = zipBundle([part("a", "Hinge")], [["Jigs", "Empty"]]);
    const plan = planImport([{ path: "x.zip", bytes: zip }]);
    expect(plan.folders).toEqual([["Jigs"], ["Jigs", "Empty"]]);
    expect(plan.items.map((i) => i.folder)).toEqual([[]]);
  });

  it("applies an extracted zip's manifest below the directory it sits in", () => {
    const files = bundleFiles([part("a", "Hinge", ["A/B"])]);
    const uploads = Object.entries(files).map(([p, text]) => ({ path: `Dropped/${p}`, bytes: strToU8(text) }));
    const plan = planImport(uploads);
    expect(plan.errors).toEqual([]);
    expect(plan.items[0].folder).toEqual(["Dropped", "A/B"]);
    expect(plan.folders).toEqual([["Dropped", "A/B"]]);
  });

  it("falls back to the directory names when the manifest is broken", () => {
    const doc = strToU8(serializeDocFile("A", createDocument()));
    const zip = zipSync({ "F_G/A.openpoly.json": doc, [MANIFEST_NAME]: strToU8("{ nope") });
    const plan = planImport([{ path: "a.zip", bytes: zip }]);
    expect(plan.items[0].folder).toEqual(["F_G"]);
  });
});

describe("planImport", () => {
  it("round-trips a zip: folders, names, original ids, assemblies", () => {
    const zip = zipBundle([part("p1", "Gear", ["Box", "Inner"]), { ...part("a1", "Drive"), assembly: asmUsing("p1") }]);
    const plan = planImport([{ path: "export.zip", bytes: zip }]);
    expect(plan.errors).toEqual([]);
    expect(plan.items.map((i) => [i.source, i.name, i.originalId, i.folder])).toEqual([
      ["Box/Inner/Gear.openpoly.json", "Gear", "p1", ["Box", "Inner"]],
      ["Drive.openpoly.json", "Drive", "a1", []],
    ]);
    expect(plan.items[1].assembly?.instances[0].source.docId).toBe("p1");
  });

  it("places a zip found inside a dropped directory under that directory", () => {
    const zip = zipBundle([part("p1", "Gear", ["Box"])]);
    const plan = planImport([{ path: "Drop/sub/x.zip", bytes: zip }]);
    expect(plan.items[0].folder).toEqual(["Drop", "sub", "Box"]);
  });

  it("reads loose files with their directories, skips non-documents and OS junk, reports bad ones", () => {
    const good = strToU8(serializeDocFile("Plate", createDocument()));
    const plan = planImport([
      { path: "Parts/Plate.openpoly.json", bytes: good },
      { path: "Parts/notes.txt", bytes: strToU8("hi") },
      { path: "Parts/.DS_Store", bytes: strToU8("x") },
      { path: "Parts/broken.json", bytes: strToU8("{") },
      { path: "Parts/other.json", bytes: strToU8('{"a":1}') },
    ]);
    expect(plan.items.map((i) => [i.name, i.folder, i.originalId])).toEqual([["Plate", ["Parts"], undefined]]);
    expect(plan.skipped).toBe(1);
    expect(plan.errors).toEqual([
      { source: "Parts/broken.json", message: "Not a JSON file." },
      { source: "Parts/other.json", message: "Not an Open Poly document file." },
    ]);
  });

  it("ignores __MACOSX in a zip made by macOS Finder", () => {
    const doc = strToU8(serializeDocFile("A", createDocument()));
    const zip = zipSync({ "A.openpoly.json": doc, "__MACOSX/._A.openpoly.json": strToU8("junk") });
    const plan = planImport([{ path: "a.zip", bytes: zip }]);
    expect(plan.items).toHaveLength(1);
    expect(plan.errors).toEqual([]);
  });

  it("drops '..' from paths instead of making a folder of it", () => {
    const doc = strToU8(serializeDocFile("A", createDocument()));
    const plan = planImport([{ path: "z.zip", bytes: zipSync({ "../../evil/A.openpoly.json": doc }) }]);
    expect(plan.items[0].folder).toEqual(["evil"]);
  });

  it("skips what isn't a document inside a zip without failing it", () => {
    const doc = strToU8(serializeDocFile("A", createDocument()));
    const zip = zipSync({ "A.openpoly.json": doc, "model.stl": strToU8("solid x"), "dir/": new Uint8Array(0) });
    const plan = planImport([{ path: "z.zip", bytes: zip }]);
    expect(plan.items).toHaveLength(1);
    expect(plan.skipped).toBe(1);
    expect(plan.errors).toEqual([]);
  });

  it("reports a corrupt zip", () => {
    const plan = planImport([{ path: "bad.zip", bytes: strToU8("PK not really") }]);
    expect(plan.errors).toEqual([{ source: "bad.zip", message: "Not a readable .zip file." }]);
  });
});

describe("remapAssembly", () => {
  it("moves references in the map and leaves the rest", () => {
    const a = asmUsing("old1", "elsewhere", "old1");
    const out = remapAssembly(a, new Map([["old1", "new1"]]));
    expect(out.instances.map((i) => i.source.docId)).toEqual(["new1", "elsewhere", "new1"]);
    expect(out.instances[0].source.partId).toBe("ext1");
    expect(a.instances[0].source.docId).toBe("old1"); // not mutated
  });

  it("returns the same object when nothing is in the map", () => {
    const a = asmUsing("x");
    expect(remapAssembly(a, new Map([["y", "z"]]))).toBe(a);
  });
});

describe("bundleFilename", () => {
  it("dates the download", () => {
    expect(bundleFilename("Open Poly documents", new Date(2026, 11, 2))).toBe("Open Poly documents 2026-12-02.zip");
  });
});
