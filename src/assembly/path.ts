// A path's curve (docs/PATH-MOTION-DESIGN.md §4.1): from waypoints on the
// assembly's parts, or from a part's own curves, to a smooth curve that can be
// asked where it is a distance along it. Pure arithmetic: no DOM, no kernel.
//
// Everything is cubic Bézier spans. Between two waypoints it's a cubic whose
// ends leave along the waypoints' directions; a part's lines, arcs and splines
// come as cubics too. Lengths are integrated on the cubics themselves, so a
// position a distance along is smooth in that distance — the drawn polyline is
// only for drawing, and for finding which span is nearest.
//
// A frame carried along the curve doesn't twist about it (rotation-minimising,
// by double reflection): a Frenet frame would flip where the curve goes from
// bending one way to the other.
import { evaluateExpression, type Scope } from "../document/expression";
import { frameMatrix, type ConnectorShape } from "./frames";
import { applyPoint, multiply, type Vec3 } from "./placement";
import type { AssemblyPath, Mat4, MateConnector, PathCurveRef, PathWaypoint } from "./types";

export type Cubic = [Vec3, Vec3, Vec3, Vec3];

/** What a path mate has for its `a` side: no instance, no face. */
export const PATH_SIDE: MateConnector = { instanceId: "", ref: { kind: "face", name: "" }, anchor: "center" };

/** Connector frames in part coordinates, and (`curve`) a part's own curves as
 *  cubics in part coordinates — or, for either, why there's none. */
export interface FrameOf {
  (c: MateConnector): Mat4 | string;
  curve?: (instanceId: string, ref: PathCurveRef) => Cubic[] | string;
}

/** `frameOf`, each answer worked out once. For a run of solves (an animation)
 *  in which nothing that decides a frame changes. */
export function cachedFrames(frameOf: FrameOf): FrameOf {
  const once = <A extends unknown[], R>(fn: (...a: A) => R) => {
    const seen = new Map<string, R>();
    return (...a: A): R => {
      const k = JSON.stringify(a);
      if (!seen.has(k)) seen.set(k, fn(...a));
      return seen.get(k)!;
    };
  };
  const out: FrameOf = once((c: MateConnector) => frameOf(c));
  if (frameOf.curve) out.curve = once(frameOf.curve);
  return out;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const dist = (a: Vec3, b: Vec3) => len(sub(a, b));
const unit = (a: Vec3): Vec3 => {
  const n = len(a);
  return n > 1e-12 ? scale(a, 1 / n) : [0, 0, 0];
};
const lerp = (a: Vec3, b: Vec3, u: number): Vec3 => add(scale(a, 1 - u), scale(b, u));

const bez = (c: Cubic, t: number): Vec3 => {
  const m = 1 - t;
  const [a, b, d, e] = [m * m * m, 3 * m * m * t, 3 * m * t * t, t * t * t];
  return [0, 1, 2].map((k) => a * c[0][k] + b * c[1][k] + d * c[2][k] + e * c[3][k]) as Vec3;
};
const bezD = (c: Cubic, t: number): Vec3 => {
  const m = 1 - t;
  const [a, b, d] = [3 * m * m, 6 * m * t, 3 * t * t];
  return [0, 1, 2].map((k) => a * (c[1][k] - c[0][k]) + b * (c[2][k] - c[1][k]) + d * (c[3][k] - c[2][k])) as Vec3;
};

/** The direction of travel at `t`: where the speed vanishes (a control point on
 *  the end), from a little further in. */
function direction(c: Cubic, t: number): Vec3 {
  const d = bezD(c, t);
  if (len(d) > 1e-6 * (dist(c[0], c[3]) + dist(c[1], c[2]) + 1e-9)) return unit(d);
  return unit(sub(bez(c, Math.min(1, t + 1e-3)), bez(c, Math.max(0, t - 1e-3))));
}

/** The part of a cubic between two parameters (de Casteljau, both ends). */
function part(c: Cubic, t0: number, t1: number): Cubic {
  const right = (q: Cubic, t: number): Cubic => {
    const [ab, bc, cd] = [lerp(q[0], q[1], t), lerp(q[1], q[2], t), lerp(q[2], q[3], t)];
    const [abc, bcd] = [lerp(ab, bc, t), lerp(bc, cd, t)];
    return [lerp(abc, bcd, t), bcd, cd, q[3]];
  };
  const rev = (q: Cubic): Cubic => [q[3], q[2], q[1], q[0]];
  const r = right(c, t0);
  return rev(right(rev(r), t0 >= 1 ? 0 : 1 - (t1 - t0) / (1 - t0)));
}

export const lineCubic = (a: Vec3, b: Vec3): Cubic => [a, lerp(a, b, 1 / 3), lerp(a, b, 2 / 3), b];
export const reversed = (cs: Cubic[]): Cubic[] => cs.map((c): Cubic => [c[3], c[2], c[1], c[0]]).reverse();

// Gauss–Legendre, 5 points on [0, 1].
const GX = [0.0469100770306681, 0.230765344947158, 0.5, 0.769234655052842, 0.953089922969332];
const GW = [0.118463442528095, 0.239314335249683, 0.284444444444444, 0.239314335249683, 0.118463442528095];
const lengthOf = (c: Cubic, t0: number, t1: number) => {
  let s = 0;
  for (let i = 0; i < 5; i++) s += GW[i] * len(bezD(c, t0 + (t1 - t0) * GX[i]));
  return s * (t1 - t0);
};

/** Most the drawn polyline may stray from the curve, mm. */
const CHORD_ERROR = 0.05;

/** A stretch of one cubic, short enough to be nearly straight. */
interface Piece {
  c: Cubic;
  t0: number;
  t1: number;
  /** Distance along the path at its start, and its own length. */
  s: number;
  length: number;
  p0: Vec3;
  p1: Vec3;
}

/** A curve measured along its length. Distances past the end of an open curve
 *  read as its end; on a closed one they go round. */
export class PathCurve {
  readonly length: number;
  readonly closed: boolean;
  /** How far along each waypoint is (resolvePath), a closed path's length last. */
  stations: number[] = [];
  /** How far along each cubic ends. */
  readonly ends: number[] = [];
  private readonly pieces: Piece[] = [];
  private readonly seedX: Vec3;
  /** The carried X axis at each piece's start, and the turn (radians) that
   *  brings a closed path's frame back to where it began. */
  private frames: { x: Vec3[]; closing: number } | null = null;

  constructor(
    readonly cubics: readonly Cubic[],
    closed = false,
    seedX: Vec3 = [1, 0, 0],
  ) {
    this.closed = closed;
    this.seedX = seedX;
    let s = 0;
    for (const c of cubics) {
      // |C″| is at most 6·max|second difference|; a chord over h strays by
      // at most |C″|h²/8.
      const bend = 6 * Math.max(len(add(sub(c[2], scale(c[1], 2)), c[0])), len(add(sub(c[3], scale(c[2], 2)), c[1])));
      const n = Math.min(200, Math.max(4, Math.ceil(Math.sqrt(bend / (8 * CHORD_ERROR)))));
      for (let i = 0; i < n; i++) {
        const [t0, t1] = [i / n, (i + 1) / n];
        const length = lengthOf(c, t0, t1);
        if (length < 1e-9) continue;
        this.pieces.push({ c, t0, t1, s, length, p0: bez(c, t0), p1: bez(c, t1) });
        s += length;
      }
      this.ends.push(s);
    }
    this.length = s;
  }

  /** Whether it runs just where `other` does. */
  same(other: PathCurve): boolean {
    const [a, b] = [this.cubics, other.cubics];
    return (
      a === b ||
      (a.length === b.length &&
        a.every((c, i) => c.every((p, k) => p.every((x, j) => Math.abs(x - b[i][k][j]) < 1e-6))))
    );
  }

  /** `s` brought onto the curve: wrapped when closed, clamped when open. */
  onto(s: number): number {
    if (this.closed) return s - this.length * Math.floor(s / this.length);
    return Math.min(this.length, Math.max(0, s));
  }

  private pieceAt(s: number): number {
    let lo = 0;
    let hi = this.pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pieces[mid].s <= s) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The parameter within piece `p` a distance `d` into it. */
  private paramAt(p: Piece, d: number): number {
    let t = p.t0 + (p.t1 - p.t0) * (d / p.length);
    for (let i = 0; i < 6; i++) {
      const v = len(bezD(p.c, t));
      if (v < 1e-9) break;
      const step = (lengthOf(p.c, p.t0, t) - d) / v;
      t = Math.min(p.t1, Math.max(p.t0, t - step));
      if (Math.abs(step) < 1e-12) break;
    }
    return t;
  }

  /** Where the curve is a distance `s` along, and which way it's heading. */
  at(s: number): { p: Vec3; dir: Vec3 } {
    const on = this.onto(s);
    const p = this.pieces[this.pieceAt(on)];
    const t = this.paramAt(p, on - p.s);
    return { p: bez(p.c, t), dir: direction(p.c, t) };
  }

  /** The frame a distance `s` along: Z the direction of travel, X carried from
   *  the path's start without twisting. */
  frameAt(s: number): Mat4 {
    const { x: xs, closing } = (this.frames ??= this.carry());
    const on = this.onto(s);
    const k = this.pieceAt(on);
    const piece = this.pieces[k];
    const { p, dir } = this.at(on);
    let x = carried(xs[k], direction(piece.c, piece.t0), dir, sub(p, piece.p0));
    if (closing) x = turned(x, dir, (closing * on) / this.length);
    return frameMatrix({ origin: p, z: dir, x });
  }

  private carry(): { x: Vec3[]; closing: number } {
    const x: Vec3[] = [];
    const d0 = direction(this.pieces[0].c, this.pieces[0].t0);
    let cur = square(this.seedX, d0);
    let dir = d0;
    let at = this.pieces[0].p0;
    for (const p of this.pieces) {
      // A corner between two spans turns the frame on the spot.
      const start = direction(p.c, p.t0);
      cur = carried(cur, dir, start, sub(p.p0, at));
      x.push(cur);
      const end = direction(p.c, p.t1);
      cur = carried(cur, start, end, sub(p.p1, p.p0));
      dir = end;
      at = p.p1;
    }
    if (!this.closed) return { x, closing: 0 };
    const back = carried(cur, dir, d0, [0, 0, 0]);
    const y = cross(d0, back);
    return { x, closing: Math.atan2(dot(x[0], y), dot(x[0], back)) };
  }

  /** The distance along of the point of the curve nearest `p`. `near` breaks
   *  ties, and on a closed path picks which time round. */
  closest(p: Vec3, near = 0): number {
    let best = Infinity;
    const found: { d: number; s: number }[] = [];
    for (const q of this.pieces) {
      const v = sub(q.p1, q.p0);
      const u = Math.min(1, Math.max(0, dot(sub(p, q.p0), v) / Math.max(1e-18, dot(v, v))));
      const d = dist(p, lerp(q.p0, q.p1, u));
      best = Math.min(best, d);
      found.push({ d, s: q.s + u * q.length });
    }
    let s = 0;
    let gap = Infinity;
    for (const f of found) {
      if (f.d > best + CHORD_ERROR) continue;
      const g = Math.abs(this.unwrap(f.s, near) - near);
      if (g < gap) {
        gap = g;
        s = f.s;
      }
    }
    return this.unwrap(this.settle(p, s), near);
  }

  /** From `s`, slide to where the curve comes nearest `p`: the smooth, local
   *  version of `closest` (it won't jump to another stretch). */
  settle(p: Vec3, s: number): number {
    let at = this.closed ? s : this.onto(s);
    let here = this.at(at);
    let d = dist(here.p, p);
    for (let i = 0; i < 60; i++) {
      let step = dot(sub(p, here.p), here.dir);
      if (Math.abs(step) < 1e-10) break;
      // Halve a step that overshoots (inside a tight bend).
      let next = at;
      for (let k = 0; k < 30; k++, step /= 2) {
        next = this.closed ? at + step : this.onto(at + step);
        const there = this.at(next);
        const dn = dist(there.p, p);
        if (dn <= d + 1e-12) {
          here = there;
          d = dn;
          break;
        }
        next = at;
      }
      if (Math.abs(next - at) < 1e-11) break;
      at = next;
    }
    return at;
  }

  private unwrap(s: number, near: number): number {
    return this.closed ? s + this.length * Math.round((near - s) / this.length) : s;
  }

  /** The polyline to draw. */
  points(): Vec3[] {
    return [...this.pieces.map((p) => p.p0), this.pieces[this.pieces.length - 1].p1];
  }

  /** Where the direction of travel turns right back on itself, if it does. */
  cusp(): Vec3 | null {
    let prev: Vec3 | null = this.closed ? direction(this.pieces.at(-1)!.c, this.pieces.at(-1)!.t1) : null;
    for (const p of this.pieces) {
      const start = direction(p.c, p.t0);
      const end = direction(p.c, p.t1);
      if (prev && dot(prev, start) < -0.5) return p.p0;
      if (dot(start, end) < -0.5) return lerp(p.p0, p.p1, 0.5);
      prev = end;
    }
    return null;
  }
}

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** `x` made square to `dir`; any square direction when it's along it. */
function square(x: Vec3, dir: Vec3): Vec3 {
  const q = sub(x, scale(dir, dot(x, dir)));
  if (len(q) > 1e-3) return unit(q);
  const other: Vec3 = Math.abs(dir[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  return unit(sub(other, scale(dir, dot(other, dir))));
}

const turned = (x: Vec3, dir: Vec3, a: number): Vec3 => add(scale(x, Math.cos(a)), scale(cross(dir, x), Math.sin(a)));

/** Carry `x` from a point heading `d0` to one `step` away heading `d1`, with no
 *  twist (double reflection: Wang, Jüttler, Zheng, Liu 2008). */
function carried(x: Vec3, d0: Vec3, d1: Vec3, step: Vec3): Vec3 {
  let r = x;
  let d = d0;
  const c1 = dot(step, step);
  if (c1 > 1e-18) {
    r = sub(x, scale(step, (2 / c1) * dot(step, x)));
    d = sub(d0, scale(step, (2 / c1) * dot(step, d0)));
  } else if (dot(d0, d1) > -0.999999) {
    // On the spot: the smallest turn that takes d0 to d1.
    const h = add(d0, d1);
    r = sub(x, scale(h, (2 * dot(h, x)) / dot(h, h)));
    r = sub(r, scale(d1, 2 * dot(d1, r)));
    return square(scale(r, 1), d1);
  }
  const v2 = sub(d1, d);
  const c2 = dot(v2, v2);
  if (c2 > 1e-18) r = sub(r, scale(v2, (2 / c2) * dot(v2, r)));
  return square(r, d1);
}

/** Two waypoints closer than this are one point, mm. */
const SAME = 1e-3;

/** The cubic from `p0` heading `d0` to `p1` heading `d1`. Its tangents are as
 *  long as the chord, stretched by how far it turns so that a turn of the same
 *  radius all the way comes out as a true arc; `k0`, `k1` scale each. */
export function between(p0: Vec3, d0: Vec3, k0: number, p1: Vec3, d1: Vec3, k1: number): Cubic {
  const chord = dist(p0, p1);
  const turn = Math.acos(Math.min(1, Math.max(-1, dot(d0, d1))));
  const h = chord / Math.cos(turn / 4) ** 2 / 3;
  const c0 = k0 ? add(p0, scale(d0, h * k0)) : p0;
  const c1 = k1 ? sub(p1, scale(d1, h * k1)) : p1;
  return k0 || k1 ? [p0, c0, c1, p1] : lineCubic(p0, p1);
}

/** The stretch of a part's curve between the points nearest `a` and `b`,
 *  travelled from `a` to `b` and eased onto them so it meets the rest of the
 *  path exactly. Null when that's no length at all. */
export function stretch(curve: Cubic[], a: Vec3, b: Vec3): Cubic[] | null {
  const find = (p: Vec3) => {
    let best = { i: 0, t: 0, d: Infinity };
    curve.forEach((c, i) => {
      for (let k = 0; k <= 32; k++) {
        const d = dist(bez(c, k / 32), p);
        if (d < best.d) best = { i, t: k / 32, d };
      }
    });
    let { t } = best;
    for (let k = 0, h = 1 / 32; k < 40; k++, h /= 2)
      for (const u of [t - h, t + h]) {
        if (u < 0 || u > 1) continue;
        const d = dist(bez(curve[best.i], u), p);
        if (d < best.d) {
          best.d = d;
          t = u;
        }
      }
    return best.i + t;
  };
  let [u, v] = [find(a), find(b)];
  let cs = curve;
  const total = curve.length;
  if (u > v) {
    cs = reversed(curve);
    [u, v] = [total - u, total - v];
  }
  // Round a closed curve, the shorter way.
  if (dist(curve[0][0], curve[total - 1][3]) < SAME) {
    const run = (from: number, to: number) => {
      let s = 0;
      for (let i = Math.floor(from); i < Math.min(total, Math.ceil(to)); i++)
        s += lengthOf(cs[i], Math.max(0, from - i), Math.min(1, to - i));
      return s;
    };
    if (run(u, v) > run(0, total) / 2) {
      cs = reversed(cs);
      [u, v] = [total - u, 2 * total - v];
      cs = [...cs, ...cs];
    }
  }
  const out: Cubic[] = [];
  for (let i = Math.floor(u); i < Math.min(cs.length, Math.ceil(v)); i++) {
    const [t0, t1] = [Math.max(0, u - i), Math.min(1, v - i)];
    if (t1 - t0 > 1e-6) out.push(t0 === 0 && t1 === 1 ? cs[i] : part(cs[i], t0, t1));
  }
  if (!out.length) return null;
  const g0 = sub(a, out[0][0]);
  const g1 = sub(b, out[out.length - 1][3]);
  const n = 3 * out.length;
  return out.map((c, i) => c.map((p, k) => add(p, lerp(g0, g1, (3 * i + k) / n))) as Cubic);
}

/** What a path comes to where its parts now are. */
export type ResolvedPath = { curve: PathCurve; problem?: undefined } | { curve?: undefined; problem: string };

/** Build `path`'s curve from where its waypoints' parts are. */
export function resolvePath(
  path: AssemblyPath,
  placement: (instanceId: string) => Mat4 | undefined,
  frameOf: FrameOf,
  scope: Scope = {},
): ResolvedPath {
  interface At {
    w: PathWaypoint;
    n: number;
    p: Vec3;
    /** Null: smooth, worked out from its neighbours. */
    dir: Vec3 | null;
    x: Vec3;
    k: number;
  }
  const at: At[] = [];
  for (const [i, w] of path.waypoints.entries()) {
    const T = placement(w.instanceId);
    if (!T) return { problem: `Point ${i + 1}'s part was removed.` };
    const f = frameOf(w);
    if (typeof f === "string") return { problem: `Point ${i + 1}: ${f}` };
    let k = 1;
    try {
      if (w.tension?.trim()) k = evaluateExpression(w.tension, scope);
    } catch (e) {
      return { problem: `Point ${i + 1}'s tension: ${(e as Error).message}` };
    }
    if (!(k >= 0) || !Number.isFinite(k)) return { problem: `Point ${i + 1}'s tension can't be ${k}.` };
    const m = multiply(T, f);
    const z: Vec3 = [m[8], m[9], m[10]];
    at.push({
      w,
      n: i + 1,
      p: [m[12], m[13], m[14]],
      dir: w.smooth ? null : w.reverse ? scale(z, -1) : z,
      x: [m[0], m[1], m[2]],
      k,
    });
  }
  // Points on top of each other make no stretch between them.
  const pts: At[] = [];
  for (const q of at) {
    const prev = pts.at(-1);
    if (prev && dist(prev.p, q.p) < SAME && !prev.w.curve) {
      if (prev.dir && q.dir && dot(prev.dir, q.dir) < -0.99)
        return { problem: `Points ${prev.n} and ${q.n} are in the same place, facing opposite ways. Reverse one.` };
      pts[pts.length - 1] = { ...q, dir: prev.dir ?? q.dir };
    } else pts.push(q);
  }
  if (path.closed && pts.length > 2 && dist(pts[0].p, pts.at(-1)!.p) < SAME) pts.pop();
  if (pts.length < 2) return { problem: "It needs two points apart from each other." };

  const closed = !!path.closed;
  const count = closed ? pts.length : pts.length - 1;
  const next = (i: number) => pts[(i + 1) % pts.length];

  // The stretches that run along a part's curve, first: they also set the
  // direction at their ends.
  const along: (Cubic[] | null)[] = [];
  for (let i = 0; i < count; i++) {
    const [q, r] = [pts[i], next(i)];
    along.push(null);
    if (!q.w.curve) continue;
    if (q.w.instanceId !== r.w.instanceId)
      return { problem: `Points ${q.n} and ${r.n} must be on the same part to follow its curve.` };
    if (!frameOf.curve) return { problem: `Point ${q.n}: that part's curves aren't loaded.` };
    const cs = frameOf.curve(q.w.instanceId, q.w.curve);
    if (typeof cs === "string") return { problem: `From point ${q.n}: ${cs}` };
    const T = placement(q.w.instanceId)!;
    const world = cs.map((c) => c.map((p) => applyPoint(T, p)) as Cubic);
    const got = stretch(world, q.p, r.p);
    if (!got) return { problem: `Points ${q.n} and ${r.n} are at the same place on the curve between them.` };
    along[i] = got;
  }
  const leaving = pts.map((_, i) => {
    const c = i < count ? along[i]?.[0] : undefined;
    return c ? direction(c, 0) : null;
  });
  const arriving = pts.map((_, i) => {
    const k = i > 0 ? i - 1 : closed ? count - 1 : -1;
    const c = k >= 0 ? along[k]?.at(-1) : undefined;
    return c ? direction(c, 1) : null;
  });
  const dirs = pts.map((q, i) => leaving[i] ?? arriving[i] ?? q.dir);
  // Smooth points inside: parallel to the line joining their neighbours, for
  // evenly spaced points on an arc its true tangent. The nearer neighbour
  // counts for more, so an uneven spacing doesn't bulge.
  const tangent = (prev: Vec3, p: Vec3, nxt: Vec3): Vec3 => {
    const [a, b] = [sub(p, prev), sub(nxt, p)];
    const t = unit(add(scale(a, 1 / Math.max(1e-9, dot(a, a))), scale(b, 1 / Math.max(1e-9, dot(b, b)))));
    return len(t) > 0.5 ? t : unit(b);
  };
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    if (dirs[i] || (!closed && (i === 0 || i === n - 1))) continue;
    dirs[i] = tangent(pts[(i + n - 1) % n].p, pts[i].p, pts[(i + 1) % n].p);
  }
  // Smooth ends of an open path: the direction that makes the end stretch an arc.
  if (!closed)
    for (const [i, j] of [
      [0, 1],
      [n - 1, n - 2],
    ]) {
      if (dirs[i]) continue;
      const c = unit(i ? sub(pts[i].p, pts[j].p) : sub(pts[j].p, pts[i].p));
      const d = dirs[j];
      dirs[i] = d ? unit(sub(scale(c, 2 * dot(d, c)), d)) : c;
    }

  const cubics: Cubic[] = [];
  const upTo = [0]; // cubics before each point
  for (let i = 0; i < count; i++) {
    const [q, r] = [pts[i], next(i)];
    // A curve leaves its end point along itself, whatever joined before.
    if (along[i]) cubics.push(...along[i]!);
    else cubics.push(between(q.p, arriving[i] ?? dirs[i]!, q.k, r.p, leaving[(i + 1) % n] ?? dirs[(i + 1) % n]!, r.k));
    upTo.push(cubics.length);
  }
  const curve = new PathCurve(cubics, closed, pts[0].x);
  // Points on top of each other share a place.
  curve.stations = at.map((q) => {
    const i = pts.findIndex((p) => p.n >= q.n);
    return i < 0 ? curve.length : i ? curve.ends[upTo[i] - 1] : 0;
  });
  if (closed) curve.stations.push(curve.length);
  if (!(curve.length > SAME)) return { problem: "It has no length." };
  const cusp = curve.cusp();
  if (cusp) {
    const nearest = pts.reduce((a, b) => (dist(a.p, cusp) < dist(b.p, cusp) ? a : b));
    return { problem: `It turns back on itself near point ${nearest.n}. Reverse that point, or make it smooth.` };
  }
  return { curve };
}

/** The way through a new waypoint that doesn't turn the path back: a point or a
 *  ball has no direction of its own, so it's smooth; a face or an axis is gone
 *  through along it, whichever way leads on. `at` is its connector in the
 *  world and `from` where the waypoint before it is, where known. */
export function waypointHeading(
  kind: ConnectorShape["kind"],
  at: Mat4 | null,
  from: Vec3 | null,
): Pick<PathWaypoint, "smooth" | "reverse"> {
  if (kind === "point" || kind === "sphere") return { smooth: true };
  if (!at || !from) return {};
  return dot([at[8], at[9], at[10]], sub([at[12], at[13], at[14]], from)) < -1e-9 ? { reverse: true } : {};
}

/** Distinct instances a path's waypoints are on. */
export const pathInstances = (path: AssemblyPath): string[] => [...new Set(path.waypoints.map((w) => w.instanceId))];

/** A path mate's value (mm or percent) as mm along `curve`. */
export const toDistance = (v: number, percent: boolean | undefined, length: number) =>
  percent ? (v / 100) * length : v;
export const fromDistance = (s: number, percent: boolean | undefined, length: number) =>
  percent ? (s / length) * 100 : s;

/** `toDistance`, for a value measured where the path's waypoints were `rest`
 *  far along: the same share of the way between the same two of them, however
 *  the path has stretched since. */
export function placeOn(v: number, percent: boolean | undefined, curve: PathCurve, rest?: readonly number[]): number {
  const now = curve.stations;
  if (!rest || rest.length < 2 || rest.length !== now.length) return toDistance(v, percent, curve.length);
  const L = rest[rest.length - 1];
  const s = toDistance(v, percent, L);
  const laps = curve.closed ? Math.floor(s / L) : 0;
  const on = s - laps * L;
  const before = laps * curve.length;
  if (on <= 0) return before + on;
  if (on >= L) return before + curve.length + (on - L);
  const i = rest.findIndex((r) => r > on);
  return before + now[i - 1] + ((on - rest[i - 1]) * (now[i] - now[i - 1])) / (rest[i] - rest[i - 1]);
}
