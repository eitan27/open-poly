// Measurements of a built mesh, for the engine benchmark (bench.ts): enough to
// tell that an engine change altered the geometry. Pure: Node-tested.
import type { FloatBuffer, IndexBuffer } from "../kernel/types";

/** [min x, min y, min z, max x, max y, max z] in mm. */
export type Bounds = [number, number, number, number, number, number];

/** Signed volume of a closed triangle mesh (divergence theorem). */
export function meshVolume(v: FloatBuffer, t: IndexBuffer): number {
  let sum = 0;
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * 3;
    const b = t[i + 1] * 3;
    const c = t[i + 2] * 3;
    sum +=
      v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) -
      v[a + 1] * (v[b] * v[c + 2] - v[b + 2] * v[c]) +
      v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }
  return Math.abs(sum / 6);
}

export function bounds(v: FloatBuffer): Bounds {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], v[i + k]);
      hi[k] = Math.max(hi[k], v[i + k]);
    }
  }
  return [lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]];
}
