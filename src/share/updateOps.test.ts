// Applying and undoing an update against the real IndexedDB layer
// (fake-indexeddb): Undo puts every document of the copy back — the ones the
// update didn't change too — and declines that version.
import { beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { __resetDBForTests, loadDoc, putDoc, type StoredDoc } from "../storage/db";
import { __resetFoldersForTests } from "../storage/folders";
import { addFeature, createDocument } from "../document/document";
import type { AssemblyDoc } from "../assembly/types";
import type { ParsedBundle } from "./bundle";
import { __resetOriginsForTests, copyGroup, getOrigin, putOrigins, type Origin } from "./origins";
import { mapIds, planUpdate } from "./update";
import { applyUpdate, skipVersion, stopFollowing, undoUpdate } from "./updateOps";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  __resetDBForTests();
  __resetFoldersForTests();
  __resetOriginsForTests();
});

const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as AssemblyDoc["instances"][number]["transform"];
const asm = (sources: string[]): AssemblyDoc => ({
  instances: sources.map((docId, i) => ({
    id: `i${i}`,
    name: `P <${i + 1}>`,
    source: { docId, partId: "x" },
    transform: I,
  })),
  mates: [],
  variables: [],
});

/** A copy of an assembly R placing part W: local L-R and L-W, at version 1. */
async function seed() {
  const wheel = addFeature(createDocument(), "box").doc;
  const rig = asm(["L-W"]);
  const recs: StoredDoc[] = [
    { id: "L-R", name: "Rig", doc: createDocument(), assembly: rig, createdAt: 1, updatedAt: 1 },
    {
      id: "L-W",
      name: "Wheel",
      doc: wheel,
      createdAt: 1,
      updatedAt: 1,
      sectionView: { enabled: true } as unknown as StoredDoc["sectionView"],
    },
  ];
  for (const r of recs) await putDoc(r);
  const origin = (docId: string, sourceId: string, root: boolean, base: Origin["base"]): Origin => ({
    docId,
    copyId: "c",
    shareId: "abcdefghijkl",
    sourceId,
    root,
    sharedAt: 1,
    givenName: base.name,
    base,
  });
  const group = [
    origin("L-R", "R", true, { name: "Rig", doc: createDocument(), assembly: rig }),
    origin("L-W", "W", false, { name: "Wheel", doc: wheel }),
  ];
  await putOrigins(group);
  return { wheel, group, recs };
}

/** Version 2: the owner changed only Wheel (a second box) and added Hub. */
function version2(wheel: ReturnType<typeof createDocument>): ParsedBundle {
  return {
    root: "R",
    sharedAt: 2,
    docs: new Map([
      ["R", { name: "Rig", doc: createDocument(), assembly: asm(["W", "H"]) }],
      ["W", { name: "Wheel", doc: addFeature(wheel, "cylinder").doc }],
      ["H", { name: "Hub", doc: addFeature(createDocument(), "sphere").doc }],
    ]),
  };
}

async function apply() {
  const { wheel, group, recs } = await seed();
  const parsed = version2(wheel);
  const current = new Map(recs.map((r) => [r.id, r]));
  let n = 0;
  const ids = mapIds(group, parsed, current, () => `new${++n}`);
  const plan = planUpdate({ group, parsed, current, ids, names: ["Rig", "Wheel"] });
  const written = await applyUpdate(plan, { copyId: "c", name: "Rig", group, parsed });
  return { written, wheel };
}

describe("applyUpdate / undoUpdate", () => {
  it("applies, keeping a document's section view, and moves every document to the version", async () => {
    const { written } = await apply();
    expect(written.map((r) => r.id).sort()).toEqual(["L-R", "L-W", "new1"]);
    const w = (await loadDoc("L-W"))!;
    expect(w.doc.features).toHaveLength(2);
    expect(w.sectionView).toEqual({ enabled: true });
    expect((await copyGroup("c")).map((o) => o.sharedAt)).toEqual([2, 2, 2]);
  });

  it("undo puts everything back, takes the added part away, and declines the version", async () => {
    await apply();
    const r = await undoUpdate("c");
    expect(r.complete).toBe(true);
    expect(r.deleted).toEqual(["new1"]);
    expect(r.rootId).toBe("L-R");
    expect(await loadDoc("new1")).toBeUndefined();
    expect((await loadDoc("L-W"))!.doc.features).toHaveLength(1);
    expect((await loadDoc("L-R"))!.assembly!.instances).toHaveLength(1);
    const group = await copyGroup("c");
    expect(group.map((o) => [o.docId, o.sharedAt, o.skipped])).toEqual([
      ["L-R", 1, 2],
      ["L-W", 1, 2],
    ]);
  });

  it("an edit made since the update is kept, and that document stays at the new version", async () => {
    await apply();
    const w = (await loadDoc("L-W"))!;
    await putDoc({ ...w, doc: addFeature(w.doc, "box").doc, updatedAt: Date.now() + 1 });
    const r = await undoUpdate("c");
    expect(r.complete).toBe(false);
    expect((await loadDoc("L-W"))!.doc.features).toHaveLength(3);
    expect(await getOrigin("L-W")).toMatchObject({ sharedAt: 2, skipped: 2 });
  });

  it("skipping and stopping following mark every document, and re-save them for sync", async () => {
    await seed();
    await skipVersion("c", 5);
    expect((await copyGroup("c")).map((o) => o.skipped)).toEqual([5, 5]);
    expect((await loadDoc("L-R"))!.updatedAt).toBeGreaterThan(1);
    await stopFollowing("c");
    expect((await copyGroup("c")).every((o) => o.detached)).toBe(true);
  });
});
