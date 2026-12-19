import { describe, expect, it } from "vitest";
import { createDocument } from "../document/document";
import { createAssembly } from "../assembly/assembly";
import type { StoredDoc } from "../storage/db";
import type { AssemblyDoc } from "../assembly/types";
import { buildBundle, keptMeshes, parseBundle, remapBundle, serializeBundle, latestMemberEdit } from "./bundle";

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function part(id: string, updatedAt = 1): StoredDoc {
  return { id, name: `Part ${id}`, doc: createDocument(), updatedAt };
}

function assemblyOf(id: string, sources: string[], updatedAt = 1): StoredDoc {
  const a: AssemblyDoc = {
    ...createAssembly(),
    instances: sources.map((docId, i) => ({
      id: `i${i}`,
      name: `Inst ${i}`,
      source: { docId, partId: "ext1" },
      transform: IDENTITY as AssemblyDoc["instances"][number]["transform"],
    })),
  };
  return { id, name: `Asm ${id}`, doc: createDocument(), assembly: a, updatedAt };
}

const store = (...recs: StoredDoc[]) => {
  const m = new Map(recs.map((r) => [r.id, r]));
  return async (id: string) => m.get(id);
};

describe("share bundles", () => {
  it("bundles a part alone", async () => {
    const out = await buildBundle("p1", store(part("p1")), 42);
    expect(out!.missing).toEqual([]);
    expect(Object.keys(out!.bundle.docs)).toEqual(["p1"]);
    const parsed = parseBundle(serializeBundle(out!.bundle));
    expect(parsed.root).toBe("p1");
    expect(parsed.sharedAt).toBe(42);
    expect(parsed.docs.get("p1")!.name).toBe("Part p1");
  });

  it("bundles an assembly with its parts once each, and names the missing ones", async () => {
    const load = store(assemblyOf("a", ["p1", "p2", "p1", "gone"], 5), part("p1", 9), part("p2", 3));
    const out = await buildBundle("a", load);
    expect(Object.keys(out!.bundle.docs).sort()).toEqual(["a", "p1", "p2"]);
    expect(out!.missing).toEqual(["gone"]);
    expect(out!.latestEdit).toBe(9);
    expect(await latestMemberEdit("a", load)).toBe(9);
  });

  it("returns null for a root that isn't there", async () => {
    expect(await buildBundle("nope", store())).toBeNull();
  });

  it("refuses foreign, newer and rootless files", () => {
    expect(() => parseBundle("nope")).toThrow(/doesn't hold/);
    expect(() => parseBundle(JSON.stringify({ format: "x" }))).toThrow(/doesn't hold/);
    expect(() => parseBundle(JSON.stringify({ format: "openpoly-share", version: 99 }))).toThrow(/newer/);
    expect(() => parseBundle(JSON.stringify({ format: "openpoly-share", version: 1, root: "r", docs: {} }))).toThrow(
      /missing or corrupt/,
    );
    expect(() =>
      parseBundle(JSON.stringify({ format: "openpoly-share", version: 1, root: "r", docs: { r: { format: "x" } } })),
    ).toThrow(/Not an Open Poly document/);
  });

  it("remaps ids for a copy, rewriting the assembly's references", async () => {
    const out = await buildBundle("a", store(assemblyOf("a", ["p1", "gone"]), part("p1")));
    let n = 0;
    const copy = remapBundle(parseBundle(serializeBundle(out!.bundle)), () => `new${n++}`);
    const ids = copy.docs.map((d) => d.id);
    expect(ids).not.toContain("a");
    expect(ids).not.toContain("p1");
    // Parts come first.
    expect(copy.docs[copy.docs.length - 1].id).toBe(copy.root);
    const asm = copy.docs.find((d) => d.id === copy.root)!.doc.assembly!;
    const p1New = copy.docs.find((d) => !d.doc.assembly)!.id;
    expect(asm.instances.map((i) => i.source.docId)).toEqual([p1New, "gone"]);
  });
});

describe("keptMeshes", () => {
  const meshes = [{ id: "ext1", mesh: { name: "m" } as never }];
  it("keeps a part's saved build when the link serves the same model", () => {
    expect(keptMeshes({ ...part("a"), meshes }, part("a", 9))).toBe(meshes);
  });
  it("drops it when the model changed, or there's nothing saved", () => {
    const changed = part("a");
    changed.doc = { ...changed.doc, features: [{ id: "f", type: "sketch" } as never] };
    expect(keptMeshes({ ...part("a"), meshes }, changed)).toBeUndefined();
    expect(keptMeshes(part("a"), part("a"))).toBeUndefined();
    expect(keptMeshes(undefined, part("a"))).toBeUndefined();
  });
  it("never applies to an assembly", () => {
    expect(keptMeshes({ ...assemblyOf("x", ["a"]), meshes }, assemblyOf("x", ["a"]))).toBeUndefined();
  });
});
