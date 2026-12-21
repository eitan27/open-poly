import { describe, expect, it } from "vitest";
import { polyMeshEdgeProblems, polyMeshVolume, type PolyMesh, type V3 } from "./polyMesh";
import {
  wheelCutter,
  wheelDims,
  wheelProblem,
  wormDims,
  wormMesh,
  wormProblem,
  wormWheelMesh,
  type WheelSpec,
} from "./worm";

/** Each triangle's centroid: where a facet strays furthest from its exact corners. */
const facetMiddles = (m: PolyMesh) =>
  m.faces
    .filter((f) => f.loop.length === 3)
    .map((f) => [0, 1, 2].map((i) => f.loop.reduce((t, v) => t + m.vertices[v][i], 0) / 3) as V3);

// The user's bought set: module 1, one start, Ø16 pitch (Ø18 over the
// thread), a 20-tooth wheel.
const worm = { module: 1, starts: 1, pitchDiameter: 16, pressureAngle: 20 };
const wheel: WheelSpec = { teeth: 20, faceWidth: 10, backlash: 0, worm, wormAt: 16 };

describe("wormMesh", () => {
  it("is closed, wound outward, and about the size of its rod", () => {
    const m = wormMesh({ ...worm, length: 32 });
    expect(polyMeshEdgeProblems(m)).toBe(0);
    const v = polyMeshVolume(m);
    // Between the root and tip cylinders.
    const d = wormDims(worm);
    expect(v).toBeGreaterThan((Math.PI * (d.rootDiameter / 2) ** 2 * 32) | 0);
    expect(v).toBeLessThan(Math.PI * (d.tipDiameter / 2) ** 2 * 32);
    const r = Math.max(...m.vertices.map(([x, y]) => Math.hypot(x, y)));
    expect(r).toBeCloseTo(9, 3);
  });
  it("has two starts' worth of thread with two starts", () => {
    const m = wormMesh({ ...worm, starts: 2, length: 32 });
    expect(polyMeshEdgeProblems(m)).toBe(0);
    expect(wormDims({ ...worm, starts: 2 }).lead).toBeCloseTo(2 * Math.PI, 9);
  });
  it("says what's wrong", () => {
    expect(wormProblem({ ...worm, starts: 1.5 })).toMatch(/whole number/);
    expect(wormProblem({ ...worm, pitchDiameter: 2 })).toMatch(/core/);
    expect(() => wormMesh({ ...worm, length: 3 })).toThrow(/length/);
  });
});

describe("wormWheelMesh", () => {
  const m = wormWheelMesh(wheel);
  const d = wheelDims(wheel);
  it("is closed and wound outward", () => {
    expect(polyMeshEdgeProblems(m)).toBe(0);
    expect(polyMeshVolume(m)).toBeGreaterThan(0);
  });
  it("is throated: tips at the throat mid-face, flaring toward the faces", () => {
    const tipAt = (z: number) =>
      Math.max(...m.vertices.filter((p) => Math.abs(p[2] - z) < 1e-6).map(([x, y]) => Math.hypot(x, y)));
    expect(tipAt(0)).toBeLessThan(d.throatDiameter / 2 + 1e-3);
    expect(tipAt(0)).toBeGreaterThan(d.throatDiameter / 2 - 0.05);
    expect(tipAt(5)).toBeGreaterThan(tipAt(0) + 0.5);
    expect(tipAt(5)).toBeLessThanOrEqual(d.outerDiameter / 2 + 1e-9);
  });
  it("never overlaps its worm, at any phase, and touches it", () => {
    const r2 = d.pitchDiameter / 2;
    const T = (2 * Math.PI) / wheel.teeth;
    // The worm proper (no clearance), thinned 0.01 mm: sampling slack.
    const wormIn = wheelCutter(wheel, false, -0.01);
    const fatter = wheelCutter(wheel, false, 0.1); // the backlash floor (0.05 × m) and 0.05
    let overlaps = 0;
    let near = 0;
    for (let k = 0; k < 7; k++) {
      // The worm turned; the wheel turned with it (a worm turn per tooth).
      const tw = (T * k) / 7;
      const c = Math.cos(tw);
      const sn = Math.sin(tw);
      // Every corner, and every facet's middle (a long facet's chord could
      // dip into the worm between its corners).
      const mids = facetMiddles(m);
      for (const [x, y, z] of [...m.vertices, ...mids]) {
        const X = x * c - y * sn;
        const Y = x * sn + y * c;
        if (wormIn(X, Y, z, -r2 * tw)) overlaps++;
        if (fatter(X, Y, z, -r2 * tw)) near++;
      }
    }
    expect(overlaps).toBe(0);
    // With no backlash the flanks bear on the thread.
    expect(near).toBeGreaterThan(50);
  });
  for (const spec of [
    {
      teeth: 40,
      faceWidth: 14,
      backlash: 0,
      worm: { module: 2, starts: 2, pitchDiameter: 24, pressureAngle: 20 },
      wormAt: 20,
    },
    {
      teeth: 30,
      faceWidth: 8,
      backlash: 0.1,
      worm: { module: 1.5, starts: 1, pitchDiameter: 15, pressureAngle: 14.5 },
      wormAt: 3.3,
    },
    {
      teeth: 25,
      faceWidth: 9,
      backlash: 0,
      worm: { module: 1.25, starts: 3, pitchDiameter: 16, pressureAngle: 25 },
      wormAt: 10,
    },
    {
      // A big printed set: the facet counts grow with it.
      teeth: 30,
      faceWidth: 30,
      backlash: 0,
      worm: { module: 3, starts: 1, pitchDiameter: 40, pressureAngle: 20 },
      wormAt: 16,
    },
  ] satisfies WheelSpec[])
    it(`clears its worm: ${spec.teeth} teeth, m${spec.worm.module}, ${spec.worm.starts} start(s), ${spec.worm.pressureAngle}°`, () => {
      const mesh = wormWheelMesh(spec);
      expect(polyMeshEdgeProblems(mesh)).toBe(0);
      const r2 = wheelDims(spec).pitchDiameter / 2;
      const T = (2 * Math.PI) / spec.teeth;
      const wormIn = wheelCutter(spec, false, -0.01);
      let overlaps = 0;
      for (let k = 0; k < 5; k++) {
        const tw = (T * k) / 5;
        const c = Math.cos(tw);
        const sn = Math.sin(tw);
        for (const [x, y, z] of [...mesh.vertices, ...facetMiddles(mesh)])
          if (wormIn(x * c - y * sn, x * sn + y * c, z, -r2 * tw)) overlaps++;
      }
      expect(overlaps).toBe(0);
    });
  it("is whole wherever along the worm it sits (every phase of the thread)", () => {
    const r2 = d.pitchDiameter / 2;
    const T = (2 * Math.PI) / wheel.teeth;
    for (let i = 0; i < 12; i++) {
      const spec = { ...wheel, wormAt: 10 + (Math.PI * i) / 12 };
      const mesh = wormWheelMesh(spec);
      expect(polyMeshEdgeProblems(mesh)).toBe(0);
      // Tips reach the throat at mid-face, not collapsed onto the roots.
      const tip = Math.max(...mesh.vertices.filter((p) => Math.abs(p[2]) < 1e-6).map(([x, y]) => Math.hypot(x, y)));
      expect(tip).toBeGreaterThan(d.throatDiameter / 2 - 0.05);
      const wormIn = wheelCutter(spec, false, -0.01);
      let overlaps = 0;
      for (let k = 0; k < 3; k++) {
        const tw = (T * k) / 3;
        const c = Math.cos(tw);
        const sn = Math.sin(tw);
        for (const [x, y, z] of [...mesh.vertices, ...facetMiddles(mesh)])
          if (wormIn(x * c - y * sn, x * sn + y * c, z, -r2 * tw)) overlaps++;
      }
      expect(overlaps).toBe(0);
    }
  });
  it("grows its facet counts with its size, staying within 0.05 mm of exact", () => {
    const big: WheelSpec = {
      teeth: 30,
      faceWidth: 30,
      backlash: 0,
      worm: { module: 3, starts: 1, pitchDiameter: 40, pressureAngle: 20 },
      wormAt: 16,
    };
    expect(wormWheelMesh(big).faces.length).toBeGreaterThan(2 * m.faces.length);
    // The worm: 32 facets a turn on Ø18 over the thread, more on Ø46.
    const perTurn = (w: typeof worm) => {
      const mesh = wormMesh({ ...w, length: 40 });
      const P = Math.PI * w.module;
      return mesh.faces.length / (40 / P);
    };
    expect(perTurn({ ...big.worm })).toBeGreaterThan(1.5 * perTurn(worm));
    // Margin left between every facet and the worm, at the cut's 0.05 mm
    // allowance: at least 0.02 mm, so the chords dip under 0.03 mm.
    for (const spec of [wheel, big]) {
      const mesh = wormWheelMesh(spec);
      const pts = [...mesh.vertices, ...facetMiddles(mesh)];
      const r2 = wheelDims(spec).pitchDiameter / 2;
      const T = (2 * Math.PI) / spec.teeth;
      const wormIn = wheelCutter(spec, false, 0.02);
      let overlaps = 0;
      for (let k = 0; k < 8; k++) {
        const tw = (T * k) / 8;
        const c = Math.cos(tw);
        const sn = Math.sin(tw);
        for (const [x, y, z] of pts) if (wormIn(x * c - y * sn, x * sn + y * c, z, -r2 * tw)) overlaps++;
      }
      expect(overlaps).toBe(0);
    }
  });
  it("sizes and limits", () => {
    expect(d.centerDistance).toBe(18);
    expect(d.ratio).toBe(0.05);
    expect(wheelProblem({ ...wheel, faceWidth: 20 })).toMatch(/at most/);
    expect(wheelProblem({ ...wheel, teeth: 6 })).toMatch(/at least 10/);
    // A fat worm's tips swing clear of a wide blank's faces.
    const fat = { ...wheel, teeth: 30, worm: { ...worm, pitchDiameter: 30 } };
    expect(wheelProblem({ ...fat, faceWidth: 15 })).toBeNull();
    expect(wheelProblem({ ...fat, faceWidth: 25 })).toMatch(/at most 15\.67/);
  });
});
