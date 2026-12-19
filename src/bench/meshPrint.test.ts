import { describe, expect, it } from "vitest";
import { bounds, meshVolume } from "./meshPrint";

// A 2 × 3 × 4 box: 8 corners, 12 outward-facing triangles.
const v = [0, 0, 0, 2, 0, 0, 2, 3, 0, 0, 3, 0, 0, 0, 4, 2, 0, 4, 2, 3, 4, 0, 3, 4];
const t = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];

describe("meshPrint", () => {
  it("measures a closed mesh's volume, whichever way it winds", () => {
    expect(meshVolume(v, t)).toBeCloseTo(24);
    const flipped = t.map((_, i) => t[i - (i % 3) + (2 - (i % 3))]);
    expect(meshVolume(new Float32Array(v), new Uint32Array(flipped))).toBeCloseTo(24);
  });
  it("finds the bounds", () => {
    expect(bounds(v)).toEqual([0, 0, 0, 2, 3, 4]);
  });
  it("is zero for nothing", () => {
    expect(meshVolume([], [])).toBe(0);
  });
});
