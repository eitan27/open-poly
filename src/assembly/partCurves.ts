// The curves of a part a path can run along (docs/PATH-MOTION-DESIGN.md §4.3),
// as cubics in the part's own coordinates: the runs its sketches draw, and the
// chains of edges on its mesh.
import { applyDerived } from "../document/derived";
import { resolveDocument } from "../document/document";
import { featureIdOfPart } from "../document/parts";
import { frameOf, uvToWorld, type PlaneFrameData } from "../document/planes";
import { splineBeziers } from "../document/sketchTools";
import type { Document, SketchEntity, Vec2 } from "../document/types";
import { edgeNamed } from "../geom/namedIn";
import type { MeshedEdges, ShapeMeshPayload } from "../kernel/types";
import { edgeShape } from "./frames";
import { lineCubic, reversed, type Cubic } from "./path";
import type { Vec3 } from "./placement";
import type { PathCurveRef } from "./types";

/** An open or closed run of sketch curves, joined end to end. */
export interface SketchCurve {
  sketchId: string;
  entityIds: string[];
  /** "Sketch 2 · spline", for a list. */
  label: string;
  cubics: Cubic[];
}

const dist = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], (a[2] ?? 0) - (b[2] ?? 0));
const JOIN = 1e-3;

/** A circular arc as cubics of at most 45°, each within a few millionths of
 *  the radius of true. */
function arcCubics(at: (u: number, v: number) => Vec3, c: Vec2, r: number, start: number, sweep: number): Cubic[] {
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 4) - 1e-9));
  const step = sweep / n;
  const h = (4 / 3) * Math.tan(step / 4) * r;
  return Array.from({ length: n }, (_, i): Cubic => {
    const [a, b] = [start + i * step, start + (i + 1) * step];
    const p = (t: number, k: number) =>
      at(c[0] + r * Math.cos(t) - k * Math.sin(t), c[1] + r * Math.sin(t) + k * Math.cos(t));
    return [p(a, 0), p(a, h), p(b, -h), p(b, 0)];
  });
}

function entityCubics(e: SketchEntity, frame: PlaneFrameData): Cubic[] | null {
  const at = (u: number, v: number) => uvToWorld(frame, u, v) as Vec3;
  if (e.type === "line") return dist(e.a, e.b) > JOIN ? [lineCubic(at(...e.a), at(...e.b))] : null;
  if (e.type === "circle") return arcCubics(at, e.c, e.r, 0, 2 * Math.PI);
  if (e.type === "arc") {
    // Drawn anticlockwise from start to end.
    let sweep = (e.end - e.start) % (2 * Math.PI);
    if (sweep <= 1e-9) sweep += 2 * Math.PI;
    return arcCubics(at, e.c, e.r, e.start, sweep);
  }
  if (e.type === "spline" && e.points.length >= 2) {
    if (e.points.length === 2) return [lineCubic(at(...e.points[0]), at(...e.points[1]))];
    const { start, spans } = splineBeziers(e.points);
    let from = start;
    return spans.map((s): Cubic => {
      const c: Cubic = [at(...from), at(...s.c1), at(...s.c2), at(...s.end)];
      from = s.end;
      return c;
    });
  }
  return null;
}

/** Join pieces into runs, end to end. Where three or more meet, the run stops:
 *  there's no telling which way it goes. */
function runs<T>(pieces: { of: T; cubics: Cubic[] }[]): { of: T[]; cubics: Cubic[] }[] {
  const start = (c: Cubic[]) => c[0][0];
  const end = (c: Cubic[]) => c[c.length - 1][3];
  const meeting = (p: Vec3) =>
    pieces.reduce((n, q) => n + +(dist(start(q.cubics), p) < JOIN) + +(dist(end(q.cubics), p) < JOIN), 0);
  const left = new Set(pieces);
  const out: { of: T[]; cubics: Cubic[] }[] = [];
  for (const seed of pieces) {
    if (!left.delete(seed)) continue;
    let run = { of: [seed.of], cubics: seed.cubics };
    // Grow from the end, then turn it round and grow from the other.
    for (let side = 0; side < 2; side++) {
      for (;;) {
        const p = end(run.cubics);
        if (dist(p, start(run.cubics)) < JOIN || meeting(p) !== 2) break;
        const next = [...left].find((q) => dist(start(q.cubics), p) < JOIN || dist(end(q.cubics), p) < JOIN);
        if (!next) break;
        left.delete(next);
        const forward = dist(start(next.cubics), p) < JOIN;
        run = { of: [...run.of, next.of], cubics: [...run.cubics, ...(forward ? next.cubics : reversed(next.cubics))] };
      }
      run = { of: run.of.reverse(), cubics: reversed(run.cubics) };
    }
    out.push(run);
  }
  return out;
}

/** What Transform features did to a body after `sketchId` was drawn: the
 *  sketch stays where it was, so a curve of it has to go along. */
function movedWith(
  doc: Document,
  resolved: ReturnType<typeof resolveDocument>,
  bodyId: string,
  sketchId: string,
): ((p: Vec3) => Vec3) | null {
  const order = (id: string) => doc.features.findIndex((f) => f.id === id);
  // A copy went wherever what it copies had gone by then, then its own way.
  const moves = (id: string): Extract<(typeof resolved.features)[number], { type: "transform" }>[] => {
    const all = resolved.features.filter((t) => t.type === "transform");
    const made = all.find((t) => t.id === id && t.copy);
    return [
      ...(made ? [...moves(made.targetId).filter((t) => order(t.id) < order(made.id)), made] : []),
      ...all.filter((t) => t.targetId === id && !t.copy),
    ];
  };
  let move = (p: Vec3) => p;
  for (const t of moves(bodyId)) {
    if (order(t.id) < order(sketchId)) continue;
    if (!t.axisOrigin || !t.axisDir) return null; // turned about a body edge: only the kernel knows
    const [o, d, k, pivot] = [t.axisOrigin, t.axisDir, t.scale, t.pivot];
    const n = Math.hypot(...d);
    const u = d.map((x) => x / n) as Vec3;
    const a = (t.angle * Math.PI) / 180;
    const shift = [t.tx, t.ty, t.tz];
    const before = move;
    move = (p) => {
      const q = before(p).map((x, i) => pivot[i] + (x - pivot[i]) * k - o[i]);
      const cross = [u[1] * q[2] - u[2] * q[1], u[2] * q[0] - u[0] * q[2], u[0] * q[1] - u[1] * q[0]];
      const along = u[0] * q[0] + u[1] * q[1] + u[2] * q[2];
      return q.map(
        (x, i) => o[i] + x * Math.cos(a) + cross[i] * Math.sin(a) + u[i] * along * (1 - Math.cos(a)) + shift[i],
      ) as Vec3;
    };
  }
  return move;
}

/** Every run of lines, arcs, circles and splines the document's sketches draw,
 *  construction ones included (a sweep's path often is), where they'd be on
 *  the part `partId`. */
export function sketchCurves(doc: Document, partId: string): SketchCurve[] {
  let resolved: ReturnType<typeof resolveDocument>;
  try {
    resolved = resolveDocument(doc);
  } catch {
    return [];
  }
  const out: SketchCurve[] = [];
  const body = featureIdOfPart(partId);
  for (const f of doc.features) {
    if (f.type !== "sketch") continue;
    let frame: PlaneFrameData;
    let sketch = f;
    try {
      frame = frameOf(f.plane, resolved.planeFrames);
      sketch = applyDerived(f, resolved.scope);
    } catch {
      continue; // on a plane that's gone
    }
    const move = movedWith(doc, resolved, body, f.id);
    if (!move) continue;
    const pieces = sketch.entities.flatMap((e) => {
      const cubics = entityCubics(e, frame);
      return cubics ? [{ of: e, cubics: cubics.map((c) => c.map(move) as Cubic) }] : [];
    });
    for (const r of runs(pieces)) {
      const kinds = new Set(r.of.map((e) => e.type));
      const what = r.of.length === 1 ? r.of[0].type : kinds.size === 1 ? `${r.of.length} ${r.of[0].type}s` : "curve";
      out.push({
        sketchId: f.id,
        entityIds: r.of.map((e) => e.id),
        label: `${f.name} · ${what}`,
        cubics: r.cubics,
      });
    }
  }
  return out;
}

/** The middle of a curve, for its fingerprint. */
export function curveMiddle(cubics: Cubic[]): Vec3 {
  const c = cubics[Math.floor(cubics.length / 2)];
  if (cubics.length % 2 === 0) return c[0];
  return [0, 1, 2].map((k) => (c[0][k] + 3 * c[1][k] + 3 * c[2][k] + c[3][k]) / 8) as Vec3;
}

/** An edge and the ones that run on from it smoothly (its chain), as a curve
 *  through the points it's drawn with: true to within its own tessellation. */
export function edgeCurve(edges: MeshedEdges, edgeId: number): Cubic[] | null {
  const groups = edges.edgeGroups ?? [];
  const g = groups.find((x) => x.edgeId === edgeId);
  if (!g) return null;
  const mine = g.chainId === undefined ? [g] : groups.filter((x) => x.chainId === g.chainId);
  const { lines } = edges;
  const at = (i: number): Vec3 => [lines[i * 3], lines[i * 3 + 1], lines[i * 3 + 2]];
  const pieces = mine.flatMap((x) => {
    const out: { of: number; cubics: Cubic[] }[] = [];
    for (let i = x.start; i + 1 < x.start + x.count; i += 2)
      if (dist(at(i), at(i + 1)) > 1e-6) out.push({ of: x.edgeId, cubics: [lineCubic(at(i), at(i + 1))] });
    return out;
  });
  const run = runs(pieces).sort((p, q) => q.cubics.length - p.cubics.length)[0];
  if (!run) return null;
  const pts = [run.cubics[0][0], ...run.cubics.map((c) => c[3])];
  if (pts.length < 3) return run.cubics;
  const closed = dist(pts[0], pts[pts.length - 1]) < JOIN;
  // Heading at each point: the circle through it and its neighbours. A real
  // corner (over 30° between chords) keeps its chords.
  const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const n = pts.length;
  const heading = (i: number): Vec3 | null => {
    const before = i > 0 ? pts[i - 1] : closed ? pts[n - 2] : null;
    const after = i < n - 1 ? pts[i + 1] : closed ? pts[1] : null;
    if (!before || !after) return null;
    const [a, b] = [sub(pts[i], before), sub(after, pts[i])];
    const [la, lb] = [Math.hypot(...a), Math.hypot(...b)];
    if ((a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb) < Math.cos(Math.PI / 6)) return null;
    const t = [0, 1, 2].map((k) => a[k] / (la * la) + b[k] / (lb * lb)) as Vec3;
    const l = Math.hypot(...t);
    return t.map((x) => x / l) as Vec3;
  };
  const heads = pts.map((_, i) => heading(i));
  return run.cubics.map(([p, , , q], i): Cubic => {
    const l = dist(p, q);
    const c = sub(q, p).map((x) => x / l) as Vec3;
    // An end with no heading of its own mirrors the other about the chord, as
    // an arc does; two such make a straight line.
    const mirror = (h: Vec3): Vec3 => {
      const d = h[0] * c[0] + h[1] * c[1] + h[2] * c[2];
      return [0, 1, 2].map((k) => 2 * d * c[k] - h[k]) as Vec3;
    };
    const [h0, h1] = [heads[i], heads[i + 1]];
    const d0 = h0 ?? (h1 ? mirror(h1) : c);
    const d1 = h1 ?? (h0 ? mirror(h0) : c);
    return [
      p,
      [0, 1, 2].map((k) => p[k] + (d0[k] * l) / 3) as Vec3,
      [0, 1, 2].map((k) => q[k] - (d1[k] * l) / 3) as Vec3,
      q,
    ];
  });
}

/** A curve a waypoint names, on the part as it is now; `rematched` when what
 *  it named is gone and the curve was found by where it was. Or why it can't
 *  be. */
export function resolveCurve(
  part: { mesh: ShapeMeshPayload; curves?: () => SketchCurve[] },
  ref: PathCurveRef,
): { cubics: Cubic[]; rematched: boolean } | string {
  const near = <T>(list: { c: T; cubics: Cubic[] }[]) => {
    let best: { c: T; cubics: Cubic[] } | null = null;
    let bestD = 0.05;
    for (const x of list) {
      const d = ref.center ? dist(curveMiddle(x.cubics), ref.center) : Infinity;
      if (d < bestD) {
        bestD = d;
        best = x;
      }
    }
    return best;
  };
  if (ref.kind === "edge") {
    const g = ref.name ? edgeNamed(part.mesh, ref.name) : undefined;
    const cubics = g && edgeCurve(part.mesh.edges, g.edgeId);
    if (cubics) return { cubics, rematched: false };
    const all = (part.mesh.edges.edgeGroups ?? []).flatMap((e) => {
      const c = edgeCurve(part.mesh.edges, e.edgeId);
      return c ? [{ c: e.edgeId, cubics: c }] : [];
    });
    const found = near(all);
    return found ? { cubics: found.cubics, rematched: true } : "the edge it followed is gone.";
  }
  const curves = part.curves?.() ?? [];
  const named = curves.find((c) => c.sketchId === ref.sketchId && c.entityIds.includes(ref.entityId ?? ""));
  if (named) return { cubics: named.cubics, rematched: false };
  const found = near(curves.map((c) => ({ c, cubics: c.cubics })));
  return found ? { cubics: found.cubics, rematched: true } : "the sketch curve it followed is gone.";
}

/** A picked edge as a curve reference, or null for one that's only a straight
 *  line or can't be named. */
export function edgeCurveRef(mesh: ShapeMeshPayload, edgeId: number): PathCurveRef | null {
  const name = mesh.edges.edgeGroups?.find((g) => g.edgeId === edgeId)?.name;
  const cubics = edgeCurve(mesh.edges, edgeId);
  return name && cubics ? { kind: "edge", name, center: curveMiddle(cubics) } : null;
}

/** What to call an edge chain in a list. */
export const edgeCurveWord = (mesh: ShapeMeshPayload, edgeId: number): string =>
  ({ circle: "circle edge", line: "straight edge" })[edgeShape(mesh.edges, edgeId)?.kind as "circle" | "line"] ??
  "curved edge";
