import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDocument } from "../document/document";
import { BUILD_VERSION, type ShapeMeshPayload } from "../kernel/types";
import { loadDoc, putDoc } from "../storage/db";
import { readSource, type SourceState } from "./useAssemblySources";

const mesh = (name: string, build?: number): ShapeMeshPayload =>
  ({ name, faces: { vertices: [], triangles: [] }, edges: { lines: [] }, ...(build ? { build } : {}) }) as never;
const save = (meshes?: { id: string; mesh: ShapeMeshPayload }[]) =>
  putDoc({ id: "p", name: "Part", doc: createDocument(), updatedAt: 5, createdAt: 5, ...(meshes ? { meshes } : {}) });
const shown = (s: SourceState | undefined) => (s?.status === "ready" ? s.parts.map((p) => p.mesh.name) : s?.status);

describe("readSource", () => {
  const build = vi.fn(async () => ({ meshes: [{ id: "b", mesh: mesh("new", BUILD_VERSION) }] }));
  beforeEach(() => build.mockClear());

  it("shows a build this engine saved as it is", async () => {
    await save([{ id: "b", mesh: mesh("saved", BUILD_VERSION) }]);
    expect(shown(await readSource("p", build))).toEqual(["saved"]);
    expect(build).not.toHaveBeenCalled();
  });

  it("makes an earlier engine's build again once, showing it meanwhile", async () => {
    await save([{ id: "b", mesh: mesh("saved") }]);
    const old: SourceState[] = [];
    expect(shown(await readSource("p", build, undefined, (s) => old.push(s)))).toEqual(["new"]);
    expect(old.map(shown)).toEqual([["saved"]]);
    const rec = await loadDoc("p");
    expect(rec?.meshes?.[0].mesh.name).toBe("new");
    expect(rec?.updatedAt).toBe(5); // not an edit: sync sees no change
    await readSource("p", build);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("marks it old until the kernel is up", async () => {
    await save([{ id: "b", mesh: mesh("saved") }]);
    expect(await readSource("p", null)).toMatchObject({ status: "ready", old: true });
  });

  it("keeps the earlier build when a new one can't be made", async () => {
    await save([{ id: "b", mesh: mesh("saved") }]);
    const s = await readSource("p", async () => Promise.reject(new Error("out of memory")));
    expect(shown(s)).toEqual(["saved"]);
    expect(s).not.toHaveProperty("old"); // or every focus would try it again
  });

  it("keeps the earlier build when a feature of the new one fails", async () => {
    await save([{ id: "b", mesh: mesh("saved") }]);
    const partial = async () => ({ meshes: [{ id: "b", mesh: mesh("uncut", BUILD_VERSION) }], failed: true });
    expect(shown(await readSource("p", partial))).toEqual(["saved"]);
    expect((await loadDoc("p"))?.meshes?.[0].mesh.name).toBe("saved");
  });

  it("builds a part once for two that want it at the same time", async () => {
    await save();
    let finish = () => {};
    const slow = vi.fn(async () => {
      await new Promise<void>((done) => (finish = done));
      return build();
    });
    const first = readSource("p", slow);
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    const building = vi.fn();
    const second = readSource("p", slow, building);
    await vi.waitFor(() => expect(building).toHaveBeenCalled());
    finish();
    expect([shown(await first), shown(await second)]).toEqual([["new"], ["new"]]);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("reports a part that was never built and can't be", async () => {
    await save();
    expect(await readSource("p", null)).toMatchObject({ status: "building" });
    const s = await readSource("p", async () => Promise.reject(new Error("no")));
    expect(s).toMatchObject({ status: "error", message: "no" });
  });
});
