import { describe, expect, it } from "vitest";
import { createDocument } from "../document/document";
import { createAssembly } from "../assembly/assembly";
import type { StoredDoc } from "../storage/db";
import type { AssemblyDoc } from "../assembly/types";
import { buildBundle, keptMeshes, parseBundle, remapBundle, serializeBundle, shareHash, shareStatus } from "./bundle";
import { bundleHead, readBundleHead } from "./bundleHead";
import { packMeshes } from "./meshPack";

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

describe("shareStatus", () => {
  const edited = (rec: StoredDoc): StoredDoc => ({
    ...rec,
    doc: { ...rec.doc, features: [{ id: "f", type: "sketch" } as never] },
  });
  const meshes = [{ id: "ext1", mesh: { name: "m" } as never }];
  const contentOf = async (id: string, load: ReturnType<typeof store>, built = 0) => {
    const { bundle } = (await buildBundle(id, load, 10))!;
    return { hash: await shareHash(bundle.docs), built };
  };

  it("ignores a save that changed nothing", async () => {
    const shared = await contentOf("p1", store(part("p1", 5)));
    expect(await shareStatus("p1", shared, store(part("p1", 99)))).toBe("same");
  });

  it("notices an edit and a rename", async () => {
    const shared = await contentOf("p1", store(part("p1")));
    expect(await shareStatus("p1", shared, store(edited(part("p1"))))).toBe("changed");
    expect(await shareStatus("p1", shared, store({ ...part("p1"), name: "New" }))).toBe("changed");
  });

  it("notices an edited part of an assembly, and a missing one turning up", async () => {
    const asm = assemblyOf("a", ["p1", "p2"]);
    const shared = await contentOf("a", store(asm, part("p1")));
    expect(await shareStatus("a", shared, store(asm, part("p1")))).toBe("same");
    expect(await shareStatus("a", shared, store(asm, part("p1"), part("p2")))).toBe("changed");
    const whole = await contentOf("a", store(asm, part("p1"), part("p2")));
    expect(await shareStatus("a", whole, store(asm, edited(part("p1")), part("p2")))).toBe("changed");
  });

  it("can't tell when a shared part isn't on this device", async () => {
    const asm = assemblyOf("a", ["p1", "p2"]);
    const shared = await contentOf("a", store(asm, part("p1"), part("p2")));
    expect(await shareStatus("a", shared, store(asm, part("p1")))).toBe("missing");
  });

  it("can't tell for a link that doesn't say what it holds", async () => {
    expect(await shareStatus("p1", undefined, store(part("p1")))).toBe("unknown");
  });

  it("notices a build the link went out without", async () => {
    const shared = await contentOf("p1", store(part("p1")));
    expect(await shareStatus("p1", shared, store({ ...part("p1"), meshes, meshesStale: true }))).toBe("same");
    expect(await shareStatus("p1", shared, store({ ...part("p1"), meshes }))).toBe("unbuilt");
    expect(await shareStatus("p1", { ...shared, built: 1 }, store({ ...part("p1"), meshes }))).toBe("same");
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

describe("meshes in a share bundle", () => {
  const mesh = {
    name: "p",
    build: 1,
    faces: {
      vertices: new Float32Array([0.1, 0, 0, 10.123456, 0, 0, 0, 7.7, 0, 0, 0, -3]),
      triangles: new Uint32Array([0, 1, 2, 3, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0.6, 0.8, 0, -1, 0, 0]),
      faceGroups: [
        { start: 0, count: 6, faceId: 4, name: "p/side0", surface: { kind: "cylinder" as const, radius: 5 } },
      ],
    },
    edges: { lines: new Float32Array([0, 0, 0, 1, 2, 3]), edgeGroups: [{ start: 0, count: 2, edgeId: 9, name: "e" }] },
  };
  const built = (id: string): StoredDoc => ({ ...part(id), meshes: [{ id: "ext1", mesh }] });

  it("come back as they were built", async () => {
    const out = await buildBundle("a", store(assemblyOf("a", ["p1", "p2"]), built("p1"), part("p2")));
    const parsed = parseBundle(serializeBundle(out!.bundle));
    const got = parsed.docs.get("p1")!.meshes![0];
    expect(got.id).toBe("ext1");
    expect({ ...got.mesh, faces: { ...got.mesh.faces, normals: null } }).toEqual({
      ...mesh,
      faces: { ...mesh.faces, normals: null },
    });
    got.mesh.faces.normals!.forEach((n, i) => expect(n).toBeCloseTo(mesh.faces.normals[i], 4));
    expect(parsed.docs.get("p2")!.meshes).toBeUndefined();
    const copy = remapBundle(parsed, () => crypto.randomUUID());
    expect(copy.docs.filter((d) => d.doc.meshes).map((d) => d.sourceId)).toEqual(["p1"]);
  });

  it("are cut off without parsing them, whatever the documents say", async () => {
    const rec = { ...built("p1"), name: 'x","meshes":"y' };
    const { bundle } = (await buildBundle("p1", store(rec), 42))!;
    const text = serializeBundle({ ...bundle, thumbnail: "data:," });
    const { head, hasMeshes } = bundleHead(text);
    expect(hasMeshes).toBe(true);
    expect(JSON.parse(head)).toEqual({ ...bundle, thumbnail: "data:,", meshes: undefined });
    const { meshes: _m, ...plain } = bundle;
    expect(bundleHead(serializeBundle(plain))).toEqual({ head: JSON.stringify(plain), hasMeshes: false });
  });

  it("are not sent when saved before the part's latest edit finished rebuilding", async () => {
    const stale: StoredDoc = { ...built("p1"), meshesStale: true };
    const out = await buildBundle("a", store(assemblyOf("a", ["p1", "p2"]), stale, built("p2")));
    const parsed = parseBundle(serializeBundle(out!.bundle));
    expect(parsed.docs.get("p1")!.meshes).toBeUndefined();
    expect(parsed.docs.get("p2")!.meshes).toHaveLength(1);
  });

  it("are cut off by the server as the bundle downloads, without reading the rest", async () => {
    const { bundle } = (await buildBundle("p1", store(built("p1")), 42))!;
    const text = serializeBundle({ ...bundle, thumbnail: "data:," });
    const bytes = new TextEncoder().encode(text);
    let sent = 0;
    let cancelled = false;
    // Seven bytes at a time, so the key arrives split across chunks.
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= bytes.length) return c.close();
        c.enqueue(bytes.subarray(sent, sent + 7));
        sent += 7;
      },
      cancel() {
        cancelled = true;
      },
    });
    // Its card comes before the documents, so the documents aren't read.
    const { head } = await readBundleHead(stream);
    expect(JSON.parse(head)).toEqual({
      format: bundle.format,
      version: bundle.version,
      root: "p1",
      sharedAt: 42,
      card: { name: "Part p1", isAssembly: false, parts: 0 },
      thumbnail: "data:,",
    });
    expect(cancelled).toBe(true);
    // (A stream fetches a chunk or two ahead of its reader.)
    expect(sent).toBeLessThan(text.indexOf('"docs"') + 8 + 2 * 7);
    // A link made before cards: read as far as its meshes.
    const { card: _c, ...old } = { ...bundle, thumbnail: "data:," };
    const oldText = serializeBundle(old);
    expect(await readBundleHead(new Blob([oldText]).stream())).toEqual(bundleHead(oldText));
    const { meshes: _m, ...plain } = old;
    const whole = new Blob([serializeBundle(plain)]).stream();
    expect(await readBundleHead(whole)).toEqual({ head: serializeBundle(plain), hasMeshes: false });
  });

  it("carry an assembly's card: its name and how many parts it places", async () => {
    const { bundle } = (await buildBundle("a", store(assemblyOf("a", ["p1", "p2", "p1"]), part("p1"), part("p2"))))!;
    expect(bundle.card).toEqual({ name: "Asm a", isAssembly: true, parts: 3 });
    const text = serializeBundle(bundle);
    expect(text.indexOf('"card"')).toBeLessThan(text.indexOf('"docs"'));
  });

  it("are refused, not inflated, when the pack claims to be far larger than it is", async () => {
    const { bundle } = (await buildBundle("p1", store(built("p1"))))!;
    const gz = Uint8Array.from(atob(bundle.meshes!), (c) => c.charCodeAt(0));
    new DataView(gz.buffer).setUint32(gz.length - 4, 0xfffffff0, true);
    const meshes = btoa(String.fromCharCode(...gz));
    expect(parseBundle(serializeBundle({ ...bundle, meshes })).docs.get("p1")!.meshes).toBeUndefined();
  });

  it("are left out when damaged, and the documents still open", async () => {
    const { bundle } = (await buildBundle("p1", store(built("p1"))))!;
    const bad = { ...mesh, faces: { ...mesh.faces, triangles: new Uint32Array([0, 1, 99]) } };
    for (const meshes of ["nope", bundle.meshes!.slice(0, -40), packMeshes({ p1: [{ id: "ext1", mesh: bad }] })]) {
      const parsed = parseBundle(serializeBundle({ ...bundle, meshes }));
      expect(parsed.docs.get("p1")!.meshes).toBeUndefined();
    }
  });
});
