import { describe, expect, it } from "vitest";
import { addFeature, createDocument } from "../document/document";
import { newPlaneImage, setDatumImage } from "../document/planeImage";
import type { Document, Feature } from "../document/types";
import type { AssemblyDoc, Instance } from "../assembly/types";
import { changesBetween, freshName, groupConflicts, groupOf, mergeVersions, type Version } from "./merge";

/** A part with boxes named as given, ids b0, b1… */
function part(names: string[], name = "Plate"): Version {
  let doc: Document = createDocument();
  for (let i = 0; i < names.length; i++) doc = addFeature(doc, "box").doc;
  doc = {
    ...doc,
    features: doc.features.map((f, i) => ({ ...f, id: `b${i}`, name: names[i] })),
    rollbackIndex: names.length,
  };
  return { name, doc };
}

const edit = (v: Version, id: string, fn: (f: Feature) => Feature): Version => ({
  ...v,
  doc: { ...v.doc, features: v.doc.features.map((f) => (f.id === id ? fn(f) : f)) },
});
const withParam = (k: string, val: string) => (f: Feature) =>
  ({ ...f, params: { ...(f as { params: Record<string, string> }).params, [k]: val } }) as Feature;
const add = (v: Version, id: string, name: string, after?: string): Version => {
  const f = { ...v.doc.features[0], id, name } as Feature;
  const list = [...v.doc.features];
  list.splice(after ? list.findIndex((x) => x.id === after) + 1 : list.length, 0, f);
  return { ...v, doc: { ...v.doc, features: list, rollbackIndex: list.length } };
};
const ids = (v: Version) => v.doc.features.map((f) => f.id);
const names = (v: Version) => v.doc.features.map((f) => f.name);
const param = (v: Version, id: string, k: string) =>
  (v.doc.features.find((f) => f.id === id) as unknown as { params: Record<string, string> }).params[k];

describe("mergeVersions", () => {
  const base = part(["Box 1", "Box 2"]);

  it("takes the owner's changes when the copy is unchanged", () => {
    const theirs = edit(base, "b0", withParam("width", "99"));
    const r = mergeVersions(base, base, theirs);
    expect(r.conflicts).toEqual([]);
    expect(param(r, "b0", "width")).toBe("99");
  });

  it("keeps both sides' changes to different steps and fields", () => {
    const ours = edit(base, "b0", withParam("width", "11"));
    const theirs = edit(edit(base, "b1", withParam("width", "22")), "b0", withParam("height", "33"));
    const r = mergeVersions(base, ours, theirs);
    expect(r.conflicts).toEqual([]);
    expect(param(r, "b0", "width")).toBe("11");
    expect(param(r, "b0", "height")).toBe("33");
    expect(param(r, "b1", "width")).toBe("22");
  });

  it("makes a conflict of one field changed both ways, keeping ours unless told", () => {
    const ours = edit(base, "b0", withParam("width", "11"));
    const theirs = edit(base, "b0", withParam("width", "22"));
    const r = mergeVersions(base, ours, theirs);
    expect(r.conflicts.map((c) => c.path)).toEqual([["doc", "features", "#b0", "params", "width"]]);
    expect(param(r, "b0", "width")).toBe("11");
    const t = mergeVersions(base, ours, theirs, () => "theirs");
    expect(param(t, "b0", "width")).toBe("22");
    const [g] = groupConflicts(r.conflicts, ours, theirs);
    expect(g.label).toBe("Box 1");
    expect(g.details).toEqual(["width: “11” (yours) / “22” (owner's)"]);
  });

  it("keeps each side's new steps where that side put them", () => {
    const ours = add(base, "o1", "Mine", "b0");
    const theirs = add(base, "t1", "Theirs");
    const r = mergeVersions(base, ours, theirs);
    expect(ids(r)).toEqual(["b0", "o1", "b1", "t1"]);
    expect(r.doc.rollbackIndex).toBe(4);
  });

  it("numbers a new step whose name the copy already uses", () => {
    const ours = add(base, "o1", "Box 3");
    const theirs = add(base, "t1", "Box 3");
    const r = mergeVersions(base, ours, theirs);
    expect(names(r)).toEqual(["Box 1", "Box 2", "Box 3", "Box 4"]);
  });

  it("deletes what one side deleted and the other left alone", () => {
    const theirs = { ...base, doc: { ...base.doc, features: [base.doc.features[1]], rollbackIndex: 1 } };
    const r = mergeVersions(base, base, theirs);
    expect(ids(r)).toEqual(["b1"]);
  });

  it("asks when one side deleted what the other changed", () => {
    const ours = edit(base, "b0", withParam("width", "11"));
    const theirs = { ...base, doc: { ...base.doc, features: [base.doc.features[1]], rollbackIndex: 1 } };
    const r = mergeVersions(base, ours, theirs);
    expect(ids(r)).toEqual(["b0", "b1"]);
    expect(groupConflicts(r.conflicts, ours, theirs)[0].details).toEqual(["The owner deleted it; you changed it."]);
    expect(ids(mergeVersions(base, ours, theirs, () => "theirs"))).toEqual(["b1"]);
  });

  it("merges a sketch as a whole", () => {
    const sk = (pts: number) =>
      ({
        id: "s1",
        name: "Sketch 1",
        type: "sketch",
        suppressed: false,
        plane: { kind: "datum", plane: "XY" },
        entities: [{ type: "line", id: "l1", a: [0, 0], b: [pts, 0] }],
        constraints: [],
      }) as unknown as Feature;
    const b = { name: "P", doc: { ...createDocument(), features: [sk(1)], rollbackIndex: 1 } };
    const o = { name: "P", doc: { ...b.doc, features: [{ ...sk(2), name: "Sketch A" } as Feature] } };
    const t = { name: "P", doc: { ...b.doc, features: [sk(3)] } };
    const r = mergeVersions(b, o, t);
    expect(r.conflicts.map((c) => groupOf(c.path))).toEqual(["doc/features/#s1"]);
    expect(r.conflicts[0].path).toEqual(["doc", "features", "#s1"]);
  });

  it("keeps a rolled-back copy rolled back before the same step", () => {
    const ours = { ...base, doc: { ...base.doc, rollbackIndex: 1 } };
    const theirs = add(base, "t0", "First", undefined);
    const moved = { ...theirs, doc: { ...theirs.doc, features: [theirs.doc.features[2], ...base.doc.features] } };
    const r = mergeVersions(base, ours, moved);
    expect(ids(r)).toEqual(["t0", "b0", "b1"]);
    expect(r.doc.rollbackIndex).toBe(2);
  });

  it("makes two variables added with one name a conflict", () => {
    const v = (id: string, expression: string) => ({ id, name: "width", expression });
    const ours = { ...base, doc: { ...base.doc, variables: [v("vo", "10")] } };
    const theirs = { ...base, doc: { ...base.doc, variables: [v("vt", "20")] } };
    const r = mergeVersions(base, ours, theirs);
    expect(r.doc.variables.map((x) => x.id)).toEqual(["vo"]);
    const [g] = groupConflicts(r.conflicts, ours, theirs);
    expect(g.label).toBe("Variable “width”");
    expect(mergeVersions(base, ours, theirs, () => "theirs").doc.variables.map((x) => x.id)).toEqual(["vt"]);
  });

  it("asks when the owner renames a variable to a name the copy just added", () => {
    const b0 = { ...base, doc: { ...base.doc, variables: [{ id: "v1", name: "a", expression: "1" }] } };
    const ours = {
      ...b0,
      doc: { ...b0.doc, variables: [...b0.doc.variables, { id: "v2", name: "w", expression: "2" }] },
    };
    const theirs = { ...b0, doc: { ...b0.doc, variables: [{ id: "v1", name: "w", expression: "1" }] } };
    const kept = mergeVersions(b0, ours, theirs);
    // Yours: the owner's variable keeps its old name.
    expect(kept.doc.variables.map((v) => `${v.id}=${v.name}`)).toEqual(["v1=a", "v2=w"]);
    expect(groupConflicts(kept.conflicts, ours, theirs)[0].label).toBe("Variable “w”");
    // The owner's: yours (new) gives the name up, and goes.
    const taken = mergeVersions(b0, ours, theirs, () => "theirs");
    expect(taken.doc.variables.map((v) => `${v.id}=${v.name}`)).toEqual(["v1=w"]);
  });

  it("takes a rename made only by the owner, and asks when both renamed", () => {
    expect(mergeVersions(base, base, { ...base, name: "Plate v2" }).name).toBe("Plate v2");
    const r = mergeVersions(base, { ...base, name: "Mine" }, { ...base, name: "Theirs" });
    expect(r.name).toBe("Mine");
    expect(groupConflicts(r.conflicts, base, base)[0]).toMatchObject({ group: "name", label: "Document name" });
  });

  it("merges assemblies: instances numbered, solved placements not asked about", () => {
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as Instance["transform"];
    const inst = (id: string, name: string, x = 0): Instance => ({
      id,
      name,
      source: { docId: "p", partId: "f" },
      transform: I.map((n, i) => (i === 12 ? x : n)) as Instance["transform"],
    });
    const asm = (instances: Instance[]): Version => ({
      name: "Rig",
      doc: createDocument(),
      assembly: { instances, mates: [], variables: [] } as AssemblyDoc,
    });
    const b = asm([inst("i1", "Plate <1>")]);
    const o = asm([inst("i1", "Plate <1>", 5), inst("o2", "Plate <2>")]);
    const t = asm([inst("i1", "Plate <1>", 7), inst("t2", "Plate <2>")]);
    const r = mergeVersions(b, o, t);
    expect(r.conflicts).toEqual([]);
    expect(r.assembly!.instances.map((i) => [i.id, i.name, i.transform[12]])).toEqual([
      ["i1", "Plate <1>", 5],
      ["o2", "Plate <2>", 0],
      ["t2", "Plate <3>", 0],
    ]);
  });
});

describe("mergeVersions, lists one side doesn't have", () => {
  const rel = (id: string) => ({ id, type: "gear", a: "m1", b: "m2", ratio: 2 });
  const asmWith = (relations?: unknown[]): Version => ({
    name: "Rig",
    doc: createDocument(),
    assembly: {
      instances: [],
      mates: [],
      variables: [],
      ...(relations ? { relations } : {}),
    } as unknown as AssemblyDoc,
  });

  it("merges item by item when one side dropped the list (its last item deleted)", () => {
    const b = asmWith([rel("r1")]);
    const o = asmWith(); // the copy deleted r1, and with it the list
    const t = asmWith([rel("r1"), rel("r2")]); // the owner added r2
    const r = mergeVersions(b, o, t);
    expect(r.conflicts).toEqual([]);
    expect((r.assembly!.relations ?? []).map((x) => x.id)).toEqual(["r2"]);
  });

  it("doesn't change the versions it was given", () => {
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as Instance["transform"];
    const inst = (id: string, name: string): Instance => ({
      id,
      name,
      source: { docId: "p", partId: "f" },
      transform: I,
    });
    const b = { ...asmWith(), assembly: { instances: [inst("i1", "P <1>")], mates: [], variables: [] } as AssemblyDoc };
    const o = { ...b, assembly: { ...b.assembly!, instances: [inst("i1", "P <1>"), inst("o2", "P <2>")] } };
    const t = { ...b, assembly: { ...b.assembly!, instances: [inst("i1", "P <1>"), inst("t2", "P <2>")] } };
    // Frozen: any write to them throws.
    const freeze = (v: unknown): void => {
      if (v && typeof v === "object" && !Object.isFrozen(v)) {
        Object.freeze(v);
        Object.values(v).forEach(freeze);
      }
    };
    [b, o, t].forEach(freeze);
    expect(() => [mergeVersions(b, o, t), mergeVersions(b, b, t), mergeVersions(b, o, b)]).not.toThrow();
  });
});

describe("planes' background images", () => {
  const image = (name: string, width = "100") => ({
    ...newPlaneImage({ name, source: "data:image/png;base64,AAAA", aspect: 1 }),
    params: { width, u: "0", v: "0", rotation: "0" },
  });
  const on = (v: Version, id: "plane-top" | "plane-front", img: ReturnType<typeof image> | null): Version => ({
    ...v,
    doc: setDatumImage(v.doc, id, img),
  });
  const base = on(part(["Box 1"]), "plane-front", image("a.png"));

  it("takes both sides' images on different planes", () => {
    const m = mergeVersions(base, on(base, "plane-top", image("mine.png")), on(base, "plane-front", image("new.png")));
    expect(m.conflicts).toEqual([]);
    expect(m.doc.datumImages?.["plane-top"]?.name).toBe("mine.png");
    expect(m.doc.datumImages?.["plane-front"]?.name).toBe("new.png");
  });

  it("never mixes one side's picture with the other's size", () => {
    const ours = on(base, "plane-front", image("a.png", "250"));
    const theirs = on(base, "plane-front", image("b.png"));
    const m = mergeVersions(base, ours, theirs);
    expect(m.doc.datumImages?.["plane-front"]).toEqual(image("a.png", "250"));
    expect(groupConflicts(m.conflicts, ours, theirs).map((g) => g.label)).toEqual(["Front plane image"]);
  });

  it("lists them among the changes", () => {
    const theirs = on(on(base, "plane-front", null), "plane-top", image("t.png"));
    expect(changesBetween(base, theirs).map((c) => `${c.kind} ${c.label}`)).toEqual([
      "added Top plane image",
      "removed Front plane image",
    ]);
  });
});

describe("changesBetween", () => {
  it("lists steps added, removed and changed", () => {
    const base = part(["Box 1", "Box 2"]);
    const theirs = add(
      edit({ ...base, doc: { ...base.doc, features: [base.doc.features[0]] } }, "b0", withParam("width", "5")),
      "n",
      "Fillet 1",
    );
    expect(changesBetween(base, theirs).map((c) => `${c.kind} ${c.label}`)).toEqual([
      "changed Box 1",
      "added Fillet 1",
      "removed Box 2",
    ]);
  });
});

describe("freshName", () => {
  it("numbers names", () => {
    expect(freshName("Fillet 3", new Set(["Fillet 3", "Fillet 4"]))).toBe("Fillet 5");
    expect(freshName("Bracket <1>", new Set())).toBe("Bracket <2>");
    expect(freshName("Plate", new Set())).toBe("Plate 2");
  });
});
