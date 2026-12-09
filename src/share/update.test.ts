import { describe, expect, it } from "vitest";
import { addFeature, createDocument } from "../document/document";
import type { StoredDoc } from "../storage/db";
import type { AssemblyDoc } from "../assembly/types";
import type { ParsedBundle } from "./bundle";
import type { Origin } from "./origins";
import { mapIds, planUpdate } from "./update";

const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as AssemblyDoc["instances"][number]["transform"];
const partDoc = (n = 1) => {
  let d = createDocument();
  for (let i = 0; i < n; i++) d = addFeature(d, "box").doc;
  return d;
};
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
const rec = (id: string, name: string, extra: Partial<StoredDoc> = {}): StoredDoc => ({
  id,
  name,
  doc: partDoc(),
  updatedAt: 1,
  ...extra,
});

describe("planUpdate", () => {
  // The copy: owner's rig R (local L-R) placing part P (local L-P).
  const base = { rig: asm(["L-P"]), part: partDoc() };
  const group: Origin[] = [
    {
      docId: "L-R",
      copyId: "c",
      shareId: "s",
      sourceId: "R",
      root: true,
      sharedAt: 1,
      givenName: "Rig",
      base: { name: "Rig", doc: createDocument(), assembly: base.rig },
    },
    {
      docId: "L-P",
      copyId: "c",
      shareId: "s",
      sourceId: "P",
      root: false,
      sharedAt: 1,
      // It was copied beside an existing "Plate", so it's "Plate 2" here.
      givenName: "Plate 2",
      base: { name: "Plate", doc: base.part },
    },
  ];
  const current = new Map([
    ["L-R", rec("L-R", "Rig", { doc: createDocument(), assembly: base.rig })],
    ["L-P", rec("L-P", "Plate 2", { doc: base.part })],
  ]);

  it("adds a part the owner added, maps the assembly to it, and numbers names that are taken", () => {
    const parsed: ParsedBundle = {
      root: "R",
      sharedAt: 2,
      docs: new Map([
        ["R", { name: "Rig", doc: createDocument(), assembly: asm(["P", "W"]) }],
        ["P", { name: "Plate", doc: base.part }],
        ["W", { name: "Wheel", doc: partDoc(2) }],
      ]),
    };
    let n = 0;
    const ids = mapIds(group, parsed, current, () => `new${++n}`);
    expect(ids.get("W")).toBe("new1");
    const plan = planUpdate({ group, parsed, current, ids, names: ["Rig", "Plate", "Plate 2", "Wheel"] });
    const [rig, plate, wheel] = plan.docs;
    expect(rig.result.assembly!.instances.map((i) => i.source.docId)).toEqual(["L-P", "new1"]);
    // Unchanged by the owner, still under the name it was given here.
    expect(plate).toMatchObject({ changed: false });
    expect(plate.result.name).toBe("Plate 2");
    expect(wheel).toMatchObject({ kind: "new", wantedName: "Wheel" });
    expect(wheel.result.name).toBe("Wheel 2");
    expect(plan.conflictCount).toBe(0);
  });

  it("takes the owner's rename of a document the copy didn't rename, numbered if taken", () => {
    const parsed: ParsedBundle = {
      root: "R",
      sharedAt: 2,
      docs: new Map([
        ["R", { name: "Rig", doc: createDocument(), assembly: asm(["P"]) }],
        ["P", { name: "Base", doc: base.part }],
      ]),
    };
    const ids = mapIds(group, parsed, current, () => "x");
    const plan = planUpdate({ group, parsed, current, ids, names: ["Rig", "Plate", "Plate 2", "Base"] });
    expect(plan.docs[1]).toMatchObject({ changed: true, wantedName: "Base" });
    expect(plan.docs[1].result.name).toBe("Base 2");
  });
});

describe("checkPlanBuilds", () => {
  it("reports only what the update breaks, and instances left without their part", async () => {
    const { checkPlanBuilds } = await import("./buildCheck");
    const before = partDoc(1);
    const afterDoc = partDoc(2);
    const [b0] = before.features;
    const [, b1] = afterDoc.features;
    const assembly = asm(["L-P"]);
    assembly.instances[0].source.partId = b0.id;
    const plan = {
      conflictCount: 0,
      docs: [
        {
          localId: "L-R",
          sourceId: "R",
          root: true,
          kind: "merge" as const,
          theirs: { name: "Rig", doc: createDocument(), assembly },
          result: { name: "Rig", doc: createDocument(), assembly },
          conflicts: [],
          theirChanges: [],
          ourChanges: [],
          changed: false,
          givenName: "Rig",
        },
        {
          localId: "L-P",
          sourceId: "P",
          root: false,
          kind: "merge" as const,
          theirs: { name: "Plate", doc: afterDoc },
          result: { name: "Plate", doc: afterDoc },
          conflicts: [],
          theirChanges: [],
          ourChanges: [],
          changed: true,
          givenName: "Plate",
        },
      ],
    };
    const current = new Map([
      ["L-R", rec("L-R", "Rig", { doc: createDocument(), assembly })],
      ["L-P", rec("L-P", "Plate", { doc: before })],
    ]);
    // The current part builds b0; the updated one fails at b0 (gone) and b1.
    const build = async (d: typeof before) =>
      d === before
        ? { built: new Set([b0.id]), failed: [] }
        : { built: new Set<string>(), failed: [{ id: b1.id, error: "Fillet failed\nstack" }] };
    expect(await checkPlanBuilds(plan, current, build)).toEqual({
      "L-P": [`${b1.name} won't build: Fillet failed`],
      "L-R": ["P <1>: its part isn't made by “Plate” any more"],
    });
  });
});
