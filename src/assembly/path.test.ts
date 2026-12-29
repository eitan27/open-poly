import { describe, expect, it } from "vitest";
import { defaultX, frameMatrix } from "./frames";
import { pathFollower, pathGlyph } from "./glyph";
import { between, cachedFrames, lineCubic, PathCurve, resolvePath, stretch, type Cubic, type FrameOf } from "./path";
import { applyPoint, IDENTITY, multiply, translation, type Vec3 } from "./placement";
import { rotVec } from "./solve";
import type { AssemblyPath, Mat4, PathWaypoint } from "./types";

const closeV = (p: ArrayLike<number>, q: ArrayLike<number>, digits = 6) => {
  for (let i = 0; i < 3; i++) expect(p[i]).toBeCloseTo(q[i], digits);
};
/** Waypoints named by their frame: "x,y,z>dx,dy,dz". */
const frameOf: FrameOf = (c) => {
  if (c.ref.name === "gone") return "Can't find it.";
  const [o, z] = c.ref.name.split(">").map((t) => t.split(",").map(Number) as Vec3);
  const n = Math.hypot(...z);
  const u = z.map((v) => v / n) as Vec3;
  return frameMatrix({ origin: o, z: u, x: defaultX(u) });
};
const wp = (o: Vec3, z: Vec3 = [0, 0, 1], extra: Partial<PathWaypoint> = {}): PathWaypoint => ({
  instanceId: "A",
  ref: { kind: "face", name: `${o.join(",")}>${z.join(",")}` },
  anchor: "center",
  ...extra,
});
const path = (waypoints: PathWaypoint[], extra: Partial<AssemblyPath> = {}): AssemblyPath => ({
  id: "p",
  name: "Path 1",
  waypoints,
  ...extra,
});
const built = (p: AssemblyPath, place: (id: string) => Mat4 | undefined = () => IDENTITY) => {
  const r = resolvePath(p, place, frameOf);
  if (!r.curve) throw new Error(r.problem);
  return r.curve;
};

describe("a path through waypoints", () => {
  it("runs straight between points that face along it", () => {
    const c = built(path([wp([0, 0, 0], [1, 0, 0]), wp([100, 0, 0], [1, 0, 0])]));
    expect(c.length).toBeCloseTo(100, 9);
    closeV(c.at(37).p, [37, 0, 0]);
    closeV(c.at(37).dir, [1, 0, 0]);
  });

  it("makes a quarter bend a true arc, within a few hundredths of a millimetre", () => {
    const r = 56;
    const c = built(path([wp([r, 0, 0], [0, 1, 0]), wp([0, r, 0], [-1, 0, 0])]));
    expect(Math.abs(c.length - (Math.PI / 2) * r)).toBeLessThan(0.03);
    for (let k = 0; k <= 10; k++) {
      const { p } = c.at((c.length * k) / 10);
      expect(Math.abs(Math.hypot(p[0], p[1]) - r)).toBeLessThan(0.03);
    }
  });

  it("travels an even distance for an even step, however it bends", () => {
    const c = built(path([wp([0, 0, 0], [1, 0, 0]), wp([80, 60, 20], [0, 0, 1]), wp([10, 90, 70], [-1, 0, 0])]));
    const h = 1e-3;
    for (let s = 1; s < c.length - 1; s += c.length / 50) {
      const [p, q] = [c.at(s).p, c.at(s + h).p];
      expect(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) / h).toBeCloseTo(1, 5);
    }
  });

  it("leaves a reversed point along −Z", () => {
    const c = built(path([wp([0, 0, 50], [0, 0, 1], { reverse: true }), wp([0, 0, 0], [0, 0, -1])]));
    expect(c.length).toBeCloseTo(50, 6);
    closeV(c.at(10).p, [0, 0, 40]);
  });

  it("finds a smooth point's direction from its neighbours: exact on an arc", () => {
    const at = (deg: number): Vec3 => [40 * Math.cos((deg * Math.PI) / 180), 40 * Math.sin((deg * Math.PI) / 180), 0];
    const c = built(path([0, 30, 75, 120].map((d) => wp(at(d), [0, 0, 1], { smooth: true }))));
    expect(c.length).toBeCloseTo(40 * ((120 * Math.PI) / 180), 1);
    closeV(c.at(0).dir, [0, 1, 0], 2);
  });

  it("moves with the parts its points are on", () => {
    const p = path([wp([0, 0, 0], [0, 0, 1]), { ...wp([0, 0, 0], [0, 0, 1]), instanceId: "B" }]);
    const at = (z: number) => built(p, (id) => (id === "B" ? translation([0, 0, z]) : IDENTITY)).length;
    expect(at(30)).toBeCloseTo(30, 6);
    expect(at(80)).toBeCloseTo(80, 6);
  });

  it("goes round a closed path, and carries its frame round with no jump", () => {
    const c = built(
      path(
        [
          wp([30, 0, 0], [0, 1, 0.4]),
          wp([0, 30, 9], [-1, 0, 0]),
          wp([-30, 0, 0], [0, -1, 0]),
          wp([0, -30, 0], [1, 0, 0]),
        ],
        { closed: true },
      ),
    );
    closeV(c.at(c.length + 5).p, c.at(5).p);
    closeV(c.at(-5).p, c.at(c.length - 5).p);
    const [f, g] = [c.frameAt(0), c.frameAt(c.length - 1e-6)];
    f.forEach((v, i) => expect(v).toBeCloseTo(g[i], 4));
  });

  it("carries a frame that never twists: square to the path, and steady past an inflection", () => {
    const c = built(path([wp([0, 0, 0], [1, 0, 0]), wp([50, 30, 0], [1, 0, 0]), wp([100, 0, 10], [1, 0, 0])]));
    let last = c.frameAt(0);
    for (let s = 0; s <= c.length; s += 1) {
      const f = c.frameAt(s);
      expect(Math.hypot(f[0], f[1], f[2])).toBeCloseTo(1, 9);
      expect(f[0] * f[8] + f[1] * f[9] + f[2] * f[10]).toBeCloseTo(0, 9);
      expect(f[0] * last[0] + f[1] * last[1] + f[2] * last[2]).toBeGreaterThan(0.98);
      last = f;
    }
  });

  it("finds the nearest point, and on a closed path counts on past the start", () => {
    const c = built(path([wp([0, 0, 0], [1, 0, 0]), wp([80, 60, 20], [0, 0, 1]), wp([10, 90, 70], [-1, 0, 0])]));
    for (const s of [0, 3, c.length / 2, c.length - 2, c.length]) expect(c.closest(c.at(s).p)).toBeCloseTo(s, 6);
    const ring = new PathCurve(
      [
        between([10, 0, 0], [0, 1, 0], 1, [-10, 0, 0], [0, -1, 0], 1),
        between([-10, 0, 0], [0, -1, 0], 1, [10, 0, 0], [0, 1, 0], 1),
      ],
      true,
    );
    expect(ring.closest(ring.at(1).p, ring.length - 1)).toBeCloseTo(ring.length + 1, 5);
  });

  it("skips a point on top of the last one", () => {
    const c = built(
      path([wp([0, 0, 0], [1, 0, 0]), wp([50, 0, 0], [1, 0, 0]), wp([50, 0, 0], [1, 0, 0]), wp([90, 0, 0], [1, 0, 0])]),
    );
    expect(c.length).toBeCloseTo(90, 6);
  });

  it("says what's wrong", () => {
    const why = (p: AssemblyPath, place: (id: string) => Mat4 | undefined = () => IDENTITY) =>
      resolvePath(p, place, frameOf).problem;
    expect(why(path([wp([0, 0, 0])]))).toMatch(/two points/);
    expect(why(path([wp([0, 0, 0]), wp([0, 0, 0])]))).toMatch(/two points/);
    expect(why(path([wp([0, 0, 0]), wp([0, 0, 0], [0, 0, -1]), wp([0, 0, 9])]))).toMatch(/opposite ways/);
    expect(why(path([wp([0, 0, 0]), wp([0, 0, 9])]), () => undefined)).toMatch(/removed/);
    expect(why(path([wp([0, 0, 0]), { ...wp([0, 0, 9]), ref: { kind: "face", name: "gone" } }]))).toBe(
      "Point 2: Can't find it.",
    );
    expect(why(path([wp([0, 0, 0]), wp([0, 0, 9], [0, 0, 1], { tension: "-1" })]))).toMatch(/tension/);
    // Straight up, then the next point faces back down the same line.
    expect(why(path([wp([0, 0, 0]), wp([0, 0, 50], [0, 0, -1]), wp([40, 0, 50], [1, 0, 0])]))).toMatch(/turns back/);
  });
});

describe("a stretch along a part's curve", () => {
  const L: Cubic[] = [lineCubic([0, 0, 0], [100, 0, 0]), lineCubic([100, 0, 0], [100, 50, 0])];

  it("takes the piece between the two points, either way", () => {
    const len = (cs: Cubic[] | null) => new PathCurve(cs!).length;
    expect(len(stretch(L, [20, 0, 0], [100, 30, 0]))).toBeCloseTo(110, 6);
    const back = new PathCurve(stretch(L, [100, 30, 0], [20, 0, 0])!);
    closeV(back.at(0).p, [100, 30, 0]);
    closeV(back.at(back.length).p, [20, 0, 0]);
    expect(stretch(L, [20, 0, 0], [20, 5, 0])).toBeNull();
  });

  it("is eased onto points that aren't on it", () => {
    const c = new PathCurve(stretch(L, [0, 0, 4], [100, 50, 4])!);
    closeV(c.at(50).p, [50, 0, 4]);
  });

  it("goes the shorter way round a closed one", () => {
    const at = (a: number): Vec3 => [20 * Math.cos(a), 20 * Math.sin(a), 0];
    const q = Math.PI / 2;
    const circle = [0, 1, 2, 3].map((k) =>
      between(
        at(k * q),
        [-Math.sin(k * q), Math.cos(k * q), 0],
        1,
        at((k + 1) * q),
        [-Math.sin((k + 1) * q), Math.cos((k + 1) * q), 0],
        1,
      ),
    );
    const c = new PathCurve(stretch(circle, at(0.4), at(-0.4))!);
    expect(c.length).toBeCloseTo(16, 1);
    expect(c.at(c.length / 2).p[0]).toBeCloseTo(20, 1);
  });

  it("sets the direction of the stretches either side", () => {
    const curve: FrameOf["curve"] = () => L;
    const p = path([
      wp([-50, 0, 0], [1, 0, 0]),
      wp([0, 0, 0], [0, 0, 1], { curve: { kind: "edge", name: "e" } }),
      wp([100, 50, 0], [0, 0, 1]),
      wp([100, 90, 0], [0, 1, 0]),
    ]);
    const r = resolvePath(
      p,
      () => multiply(translation([5, 0, 0]), rotVec([0.3, 0, 0])),
      Object.assign(frameOf.bind(null), { curve }),
    );
    expect(r.curve?.length).toBeCloseTo(50 + 150 + 40, 6);
    const other = { ...p, waypoints: p.waypoints.map((w, i) => (i === 2 ? { ...w, instanceId: "B" } : w)) };
    expect(resolvePath(other, () => IDENTITY, Object.assign(frameOf.bind(null), { curve })).problem).toMatch(
      /same part/,
    );
  });
});

it("caches frames and curves by what they name", () => {
  let n = 0;
  const f: FrameOf = () => (n++, IDENTITY);
  f.curve = () => (n++, []);
  const c = cachedFrames(f);
  const w = wp([0, 0, 0]);
  c(w);
  c({ ...w });
  c.curve!("A", { kind: "edge", name: "e" });
  c.curve!("A", { kind: "edge", name: "e" });
  c.curve!("B", { kind: "edge", name: "e" });
  expect(n).toBe(3);
  closeV(applyPoint(IDENTITY, [1, 2, 3]), [1, 2, 3]);
});

describe("drawing a path that a motion moves", () => {
  const line = (x: number) => new PathCurve([lineCubic([0, 0, 0], [x, 0, 0])]);
  it("redraws it only when it has moved, with as many dashes as at rest", () => {
    const rest = line(100);
    const follow = pathFollower("p", rest, 20);
    expect(follow(null)).toBeNull();
    expect(follow(new Map([["p", { curve: line(100) }]]))).toBeNull();
    const longer = follow(new Map([["p", { curve: line(150) }]]))!;
    expect(longer.edges.lines.length).toBe(pathGlyph(rest, 20).edges.lines.length);
    expect(Math.max(...longer.edges.lines)).toBeCloseTo(150, 3);
    expect(Math.max(...follow(null)!.edges.lines)).toBeCloseTo(100, 3);
    expect(follow(null)).toBeNull();
  });
});
