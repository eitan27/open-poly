// Getting a sketch region's TRUE curves back from its flattened outline.
//
// Region detection (document/regions.ts) works on polylines: a circle becomes
// 96 chords, and the outline it hands on is points. Each outline edge is tagged
// with the entity it came from, though, so a run of edges off one circle or arc
// IS that arc, exactly — nothing is fitted, and a 96-gon somebody really drew
// stays a 96-gon.
//
// Numbering matters as much as geometry. Faces used to be named after the
// chords (`<id>/side0` … `side95`), and saved documents hold those names. A
// curve here keeps the index of the FIRST chord it replaces, so every straight
// wall keeps the name it always had and the round wall answers to its first
// chord's; `legacyWalls` maps the rest (see kernel/legacyNames.ts).
//
// Pure arithmetic, no OCCT, so it is unit-tested in Node.

export type P2 = [number, number];

export type LoopCurve =
  | { kind: "line"; first: number; count: number; from: P2; to: P2 }
  | { kind: "arc"; first: number; count: number; from: P2; mid: P2; to: P2; c: P2; r: number }
  /** A whole circle: a loop of its own. */
  | { kind: "circle"; first: number; count: number; c: P2; r: number; ccw: boolean };

export interface RoundEntity {
  c: P2;
  r: number;
}

// How far off its circle an arc's end may sit and still be built as one. Ends
// are put on the curve by regions.ts; this only guards against an outline and
// entities that don't belong together.
const ON_CIRCLE = 1e-4;

/** The exact curves of a closed outline (first point not repeated), in order.
 *  `edgeEntities[i]` is the entity behind edge i; `round` looks up the circle an
 *  entity lies on (null for a line or a spline). */
export function exactLoop(
  outline: readonly P2[],
  edgeEntities: readonly string[] | undefined,
  round: (entityId: string) => RoundEntity | null,
): LoopCurve[] {
  const n = outline.length;
  const at = (i: number) => outline[((i % n) + n) % n];
  const line = (i: number): LoopCurve => ({ kind: "line", first: i, count: 1, from: at(i), to: at(i + 1) });
  if (!edgeEntities || edgeEntities.length !== n) return outline.map((_, i) => line(i));

  const circleAt = edgeEntities.map((id) => round(id));
  if (n >= 3 && circleAt[0] && edgeEntities.every((id) => id === edgeEntities[0])) {
    const { c, r } = circleAt[0];
    const fits = outline.every((p) => Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1]) - r) < ON_CIRCLE);
    if (fits) return [{ kind: "circle", first: 0, count: n, c, r, ccw: turn(outline, c) > 0 }];
  }

  // Start at a change of entity, so a run that wraps past index 0 stays whole.
  let start = 0;
  while (start < n && edgeEntities[start] === edgeEntities[(start - 1 + n) % n]) start++;
  if (start === n) start = 0;
  const curves: LoopCurve[] = [];
  for (let done = 0; done < n;) {
    const i = (start + done) % n;
    const circle = circleAt[i];
    let count = 1;
    if (circle) while (done + count < n && edgeEntities[(i + count) % n] === edgeEntities[i]) count++;
    const arc =
      circle &&
      arcThrough(
        Array.from({ length: count + 1 }, (_, k) => at(i + k)),
        circle,
      );
    if (arc) curves.push({ ...arc, first: i, count });
    else for (let k = 0; k < count; k++) curves.push(line((i + k) % n));
    done += count;
  }
  return curves;
}

/** Signed angle the points turn through about `c`, closing the loop. */
function turn(pts: readonly P2[], c: P2, closed = true): number {
  let sum = 0;
  for (let k = 0; k + 1 < pts.length + (closed ? 1 : 0); k++) {
    const p = pts[k];
    const q = pts[(k + 1) % pts.length];
    const ux = p[0] - c[0];
    const uy = p[1] - c[1];
    const vx = q[0] - c[0];
    const vy = q[1] - c[1];
    sum += Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  }
  return sum;
}

function arcThrough(pts: P2[], { c, r }: RoundEntity) {
  const from = pts[0];
  const to = pts[pts.length - 1];
  if (pts.some((p) => Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1]) - r) > ON_CIRCLE)) return null;
  const sweep = turn(pts, c, false);
  // Shorter than the kernel can tell from a point: leave it a straight edge.
  if (Math.abs(sweep) * r < 1e-4) return null;
  const a = Math.atan2(from[1] - c[1], from[0] - c[0]) + sweep / 2;
  const mid: P2 = [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];
  return { kind: "arc" as const, from, mid, to, c, r };
}

/** The wall number each of a profile's flattened edges used to have, in the
 *  order the kernel numbered them: the outline's edges as drawn, then the holes
 *  from the last to the first, each one backwards (how the 2D cut that made them
 *  left the wires). Verified against the faceted builds. */
export function wallNumbering(outlineCount: number, holeCounts: readonly number[]) {
  const base: number[] = [];
  let next = outlineCount;
  for (let h = holeCounts.length - 1; h >= 0; h--) {
    base[h] = next;
    next += holeCounts[h];
  }
  return {
    outline: (i: number) => i,
    hole: (h: number, i: number) => base[h] + holeCounts[h] - 1 - i,
    total: next,
  };
}

/** A profile's exact loops with the wall number each curve answers to, and the
 *  retired numbers: `[from, to, wall]`, every old wall from..to being `wall`. */
export function wallsOf(outline: readonly LoopCurve[], holes: readonly (readonly LoopCurve[])[]) {
  const size = (loop: readonly LoopCurve[]) => loop.reduce((s, c) => s + c.count, 0);
  const counts = holes.map(size);
  const num = wallNumbering(size(outline), counts);
  const retired: [number, number, number][] = [];
  const number = (loop: readonly LoopCurve[], of: (i: number) => number) => {
    const n = size(loop);
    return loop.map((c) => {
      const olds = Array.from({ length: c.count }, (_, k) => of((c.first + k) % n)).sort((a, b) => a - b);
      const wall = olds[0];
      for (let s = 0, i = 1; i <= olds.length; i++) {
        if (i < olds.length && olds[i] === olds[i - 1] + 1) continue;
        if (c.count > 1) retired.push([olds[s], olds[i - 1], wall]);
        s = i;
      }
      return wall;
    });
  };
  return {
    outline: number(outline, num.outline),
    holes: holes.map((h, k) => number(h, (i) => num.hole(k, i))),
    retired,
  };
}
