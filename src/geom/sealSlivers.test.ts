import { describe, expect, it } from "vitest";
import { openSideCount, sealSlivers, type Sliver, type SliverMesh } from "./sealSlivers";

type V3 = [number, number, number];

/** A drum whose top disc is a hair smaller than its wall on one side: between the
 *  two lies a crescent, its inner side drawn with `inner` chords and its outer
 *  one with `outer`. Face 1 is everything else, face 2 the crescent. */
function drum(inner: number, outer: number): { mesh: SliverMesh; sliver: Sliver } {
  const tip0: V3 = [10, 0, 5];
  const tip1: V3 = [-10, 0, 5];
  const arc = (n: number, r: number): V3[] =>
    Array.from({ length: n + 1 }, (_, i): V3 => {
      const a = (Math.PI * i) / n;
      return i === 0 ? tip0 : i === n ? tip1 : [10 * Math.cos(a), r * Math.sin(a), 5];
    });
  const near = arc(inner, 9.998);
  const far = arc(outer, 10);
  const mesh: SliverMesh = { vertices: [], triangles: [], normals: [], faceGroups: [] };
  const tri = (a: V3, b: V3, c: V3) => {
    for (const p of [a, b, c]) {
      mesh.triangles.push(mesh.vertices.length / 3);
      mesh.vertices.push(...p);
      mesh.normals!.push(0, 0, 1);
    }
  };
  const low: V3 = [0, 0, 0];
  for (let i = 0; i < inner; i++) tri([0, 0, 5], near[i], near[i + 1]);
  for (let i = 0; i < outer; i++) tri(low, far[i + 1], far[i]);
  // The flat back, closing the solid.
  tri([0, 0, 5], low, tip0);
  tri([0, 0, 5], tip1, low);
  mesh.faceGroups.push({ start: 0, count: mesh.triangles.length, faceId: 1 });
  return {
    mesh,
    sliver: { faceId: 2, outlines: [{ corners: [tip0, tip1], between: [[0, 10, 5]] }], normal: [0, 0, 1] },
  };
}

const area = (m: SliverMesh, faceId: number) => {
  let sum = 0;
  for (const g of m.faceGroups.filter((x) => x.faceId === faceId)) {
    for (let k = g.start; k < g.start + g.count; k += 3) {
      const [a, b, c] = [0, 1, 2].map((q) => m.vertices.slice(m.triangles[k + q] * 3, m.triangles[k + q] * 3 + 3));
      sum += ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
    }
  }
  return sum;
};

describe("sealSlivers", () => {
  it("closes a crescent the mesher left out, whatever its sides were divided into", () => {
    for (const [inner, outer] of [
      [24, 24],
      [24, 37],
      [96, 40],
    ]) {
      const { mesh, sliver } = drum(inner, outer);
      expect(openSideCount(mesh)).toBe(inner + outer);
      expect([...sealSlivers(mesh, [sliver])]).toEqual([2]);
      expect(openSideCount(mesh)).toBe(0);
    }
  });

  it("draws a thin strip, not the disc the crescent runs round", () => {
    const { mesh, sliver } = drum(48, 48);
    sealSlivers(mesh, [sliver]);
    expect(Math.abs(area(mesh, 2))).toBeLessThan(0.1); // the half disc is 157
  });

  it("replaces a crescent drawn as something else", () => {
    const { mesh, sliver } = drum(24, 24);
    const start = mesh.triangles.length;
    const n = mesh.vertices.length / 3;
    mesh.vertices.push(10, 0, 5, 0, 10, 5, -10, 0, 5);
    mesh.normals!.push(0, 0, 1, 0, 0, 1, 0, 0, 1);
    mesh.triangles.push(n, n + 1, n + 2);
    mesh.faceGroups.push({ start, count: 3, faceId: 2 });
    sealSlivers(mesh, [sliver]);
    expect(openSideCount(mesh)).toBe(0);
    expect(mesh.faceGroups.map((g) => g.faceId)).toEqual([1, 2]);
    expect(mesh.faceGroups.reduce((s, g) => s + g.count, 0)).toBe(mesh.triangles.length);
    expect(mesh.normals!.length).toBe(mesh.vertices.length);
  });

  it("joins the two outlines of a thin ring", () => {
    const at = (n: number, r: number, turn: number): V3[] =>
      Array.from({ length: n }, (_, i): V3 => {
        const a = (2 * Math.PI * i) / n + turn;
        return [r * Math.cos(a), r * Math.sin(a), 5];
      });
    const [near, far] = [at(48, 9.99, 0.3), at(31, 10.03, 1)];
    const mesh: SliverMesh = { vertices: [], triangles: [], normals: null, faceGroups: [] };
    const tri = (...ps: V3[]) => {
      for (const p of ps) {
        mesh.triangles.push(mesh.vertices.length / 3);
        mesh.vertices.push(...p);
      }
    };
    near.forEach((p, i) => tri([0, 0, 5], p, near[(i + 1) % near.length]));
    far.forEach((p, i) => tri([0, 0, 0], far[(i + 1) % far.length], p));
    mesh.faceGroups.push({ start: 0, count: mesh.triangles.length, faceId: 1 });
    const ring = (r: number) => ({ corners: [[r, 0, 5]] as V3[], between: [[-r, 0, 5]] as V3[] });
    const sliver: Sliver = { faceId: 2, outlines: [ring(10.03), ring(9.99)], normal: [0, 0, 1] };
    expect(openSideCount(mesh)).toBe(79);
    expect([...sealSlivers(mesh, [sliver])]).toEqual([2]);
    expect(openSideCount(mesh)).toBe(0);
    expect(Math.abs(area(mesh, 2))).toBeLessThan(5); // the disc is 314
  });

  it("leaves a closed mesh, and a hole that isn't the sliver's, alone", () => {
    const { mesh, sliver } = drum(24, 24);
    const far: Sliver = {
      ...sliver,
      outlines: sliver.outlines.map((o) => ({ ...o, corners: o.corners.map(([x, y, z]): V3 => [x, y, z + 50]) })),
    };
    const was = structuredClone(mesh);
    expect(sealSlivers(mesh, [far]).size).toBe(0);
    expect(mesh).toEqual(was);
    sealSlivers(mesh, [sliver]);
    const closed = structuredClone(mesh);
    expect(sealSlivers(mesh, [sliver]).size).toBe(0);
    expect(mesh).toEqual(closed);
  });
});
