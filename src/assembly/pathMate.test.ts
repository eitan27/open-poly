// Path mates in the solver: a part carried by its path alone, and one held by
// other mates as well (a loop group).
import { describe, expect, it } from "vitest";
import { migrateAssembly, removeInstances, removeMates, renameInMates } from "./assembly";
import { checkSweep, defaultSpec } from "./animate";
import { dragAssembly } from "./drag";
import { defaultX, frameMatrix } from "./frames";
import { PATH_SIDE, type FrameOf } from "./path";
import { hidePaths, removePaths } from "./paths";
import { applyPoint, IDENTITY, multiply, translation, type Vec3 } from "./placement";
import { rotVec, rotZ, solve } from "./solve";
import type { AssemblyDoc, AssemblyPath, Instance, Mate, MateConnector, MateType, PathWaypoint } from "./types";

/** Connectors named by their frame in the part: "x,y,z>dx,dy,dz". */
const frameOf: FrameOf = (c) => {
  const [o, z] = c.ref.name.split(">").map((t) => t.split(",").map(Number) as Vec3);
  const n = Math.hypot(...z);
  const u = z.map((v) => v / n) as Vec3;
  return frameMatrix({ origin: o, z: u, x: defaultX(u) });
};
const conn = (instanceId: string, o: Vec3, z: Vec3 = [0, 0, 1]): MateConnector => ({
  instanceId,
  ref: { kind: "face", name: `${o.join(",")}>${z.join(",")}` },
  anchor: "center",
});
const wp = (id: string, o: Vec3, z: Vec3, extra: Partial<PathWaypoint> = {}): PathWaypoint => ({
  ...conn(id, o, z),
  ...extra,
});
const inst = (id: string, extra: Partial<Instance> = {}): Instance => ({
  id,
  name: id,
  source: { docId: "d", partId: "p" },
  transform: IDENTITY,
  ...extra,
});
const mate = (id: string, type: MateType, a: MateConnector, b: MateConnector, extra: Partial<Mate> = {}): Mate => ({
  id,
  name: id,
  type,
  a,
  b,
  ...extra,
});
const on = (id: string, pathId: string, b: MateConnector, tz: string, extra: Partial<Mate> = {}): Mate =>
  mate(id, "path", PATH_SIDE, b, { pathId, values: { tz }, ...extra });
const asm = (
  instances: Instance[],
  mates: Mate[],
  paths: AssemblyPath[],
  extra: Partial<AssemblyDoc> = {},
): AssemblyDoc => ({
  instances,
  mates,
  variables: [],
  paths,
  ...extra,
});
const G = { grounded: true };
const line = (id: string, on: string, len = 100): AssemblyPath => ({
  id,
  name: id,
  waypoints: [wp(on, [0, 0, 0], [1, 0, 0]), wp(on, [len, 0, 0], [1, 0, 0])],
});
const closeV = (p: Vec3, q: Vec3, digits = 6) => p.forEach((v, i) => expect(v).toBeCloseTo(q[i], digits));
const at = (s: ReturnType<typeof solve>, id: string, p: Vec3 = [0, 0, 0]) => applyPoint(s.placements.get(id)!, p);

describe("a part its path alone carries", () => {
  const base = [inst("rail", G), inst("ball", { transform: multiply(translation([5, 5, 5]), rotZ(1)) })];

  it("sits its value along, keeping its orientation", () => {
    const a = asm(base, [on("m", "p", conn("ball", [0, 0, 7]), "30", { orient: "keep" })], [line("p", "rail")]);
    const s = solve(a, frameOf);
    closeV(at(s, "ball", [0, 0, 7]), [30, 0, 0]);
    const t = s.placements.get("ball")!;
    expect(t[0]).toBeCloseTo(Math.cos(1), 9);
    expect(s.drivenBy.get("ball")).toEqual({ mateId: "m", reversed: false });
    expect(s.paths.get("p")!.curve!.length).toBeCloseTo(100, 6);
    expect(s.problems.size).toBe(0);
  });

  it("turns with the path when it follows it, and Flip faces it back", () => {
    const bend: AssemblyPath = {
      id: "p",
      name: "p",
      waypoints: [wp("rail", [50, 0, 0], [0, 1, 0]), wp("rail", [0, 50, 0], [-1, 0, 0])],
    };
    const z = (flip: boolean, tz: string) => {
      const s = solve(asm(base, [on("m", "p", conn("ball", [0, 0, 0]), tz, flip ? { flip } : {})], [bend]), frameOf);
      const t = s.placements.get("ball")!;
      return [t[8], t[9], t[10]] as Vec3;
    };
    closeV(z(false, "0"), [0, 1, 0]);
    closeV(z(true, "0"), [0, -1, 0]);
    closeV(z(false, "78.5"), [-1, 0, 0], 2);
  });

  it("reads percent of the length", () => {
    const a = asm(base, [on("m", "p", conn("ball", [0, 0, 0]), "25", { percent: true })], [line("p", "rail", 80)]);
    closeV(at(solve(a, frameOf), "ball"), [20, 0, 0]);
  });

  it("stops at the end and says so; goes round a closed one", () => {
    const over = solve(asm(base, [on("m", "p", conn("ball", [0, 0, 0]), "130")], [line("p", "rail")]), frameOf);
    closeV(at(over, "ball"), [100, 0, 0]);
    expect(over.problems.get("m")).toBe("Past the end of the path.");
    const ring: AssemblyPath = {
      id: "p",
      name: "p",
      closed: true,
      waypoints: [wp("rail", [20, 0, 0], [0, 1, 0]), wp("rail", [-20, 0, 0], [0, -1, 0])],
    };
    const round = solve(
      asm(base, [on("m", "p", conn("ball", [0, 0, 0]), String(2 * Math.PI * 20 * 1.25))], [ring]),
      frameOf,
    );
    expect(round.problems.size).toBe(0);
    expect(at(round, "ball")[1]).toBeCloseTo(20, 0);
  });

  it("carries what's mated to it, whichever is listed first", () => {
    const a = asm(
      [inst("rail", G), inst("hat"), inst("ball")],
      [
        mate("f", "fastened", conn("hat", [0, 0, 0]), conn("ball", [0, 0, 10]), { flip: true }),
        on("m", "p", conn("ball", [0, 0, 0]), "30", { orient: "keep" }),
      ],
      [line("p", "rail")],
    );
    const s = solve(a, frameOf);
    closeV(at(s, "ball"), [30, 0, 0]);
    closeV(at(s, "hat"), [30, 0, 10]);
  });

  it("rides a path on a part that itself rides one", () => {
    const a = asm(
      [inst("ball"), inst("cart"), inst("rail", G)],
      [
        on("m2", "q", conn("ball", [0, 0, 0]), "10", { orient: "keep" }),
        on("m1", "p", conn("cart", [0, 0, 0]), "30", { orient: "keep" }),
      ],
      [
        line("p", "rail"),
        { id: "q", name: "q", waypoints: [wp("cart", [0, 0, 5], [0, 1, 0]), wp("cart", [0, 40, 5], [0, 1, 0])] },
      ],
    );
    closeV(at(solve(a, frameOf), "ball"), [30, 10, 5]);
  });

  it("follows the path as its parts move: a relation can drive it", () => {
    const a = asm(
      [...base, inst("wheel")],
      [
        mate("r", "revolute", conn("rail", [0, 0, 50]), conn("wheel", [0, 0, 0]), { flip: true, values: { rz: "90" } }),
        on("m", "p", conn("ball", [0, 0, 0]), "0", { orient: "keep" }),
      ],
      [line("p", "rail")],
      {
        relations: [
          {
            id: "k",
            name: "k",
            type: "rack",
            driver: { mateId: "r", dof: "rz" },
            driven: { mateId: "m", dof: "tz" },
            value: "200/pi",
          },
        ],
      },
    );
    closeV(at(solve(a, frameOf), "ball"), [100, 0, 0]);
    const p = asm(
      a.instances,
      a.mates.map((m) => (m.id === "m" ? { ...m, percent: true } : m)),
      a.paths!,
      { relations: a.relations },
    );
    expect(solve(p, frameOf).relationProblems.get("k")).toMatch(/percent/);
  });

  it("can't be on a path through itself, or have no path", () => {
    const own = solve(asm(base, [on("m", "p", conn("ball", [0, 0, 0]), "0")], [line("p", "ball")]), frameOf);
    expect(own.problems.get("m")).toMatch(/runs through the part on it/);
    const none = solve(asm(base, [on("m", "x", conn("ball", [0, 0, 0]), "0")], []), frameOf);
    expect(none.problems.get("m")).toMatch(/path was removed/);
    // Two parts, each on a path through the other.
    const each = solve(
      asm(
        [inst("a"), inst("b")],
        [on("m", "p", conn("a", [0, 0, 0]), "0"), on("n", "q", conn("b", [0, 0, 0]), "0")],
        [line("p", "b"), line("q", "a")],
      ),
      frameOf,
    );
    expect([...each.problems.values()].join()).toMatch(/wait on the other/);
    expect(each.placements.size).toBe(2);
  });

  it("drags along the path", () => {
    const a = asm(base, [on("m", "p", conn("ball", [0, 0, 0]), "30", { orient: "keep" })], [line("p", "rail")]);
    const s = solve(a, frameOf);
    const drag = (v: Vec3) => dragAssembly(a, s, frameOf, "ball", translation(v)).next!.mates[0].values!.tz;
    expect(drag([12.5, 40, 3])).toBe("42.5");
    expect(drag([500, 0, 0])).toBe("100");
    const pc = { ...a, mates: a.mates.map((m) => ({ ...m, percent: true })) };
    const r = dragAssembly(pc, solve(pc, frameOf), frameOf, "ball", translation([500, 0, 0]));
    expect(r.next!.mates[0].values!.tz).toBe("100");
  });

  it("animates the whole path by default, with no trouble at the end", () => {
    const wavy: AssemblyPath = {
      id: "p",
      name: "p",
      waypoints: [wp("rail", [0, 0, 0], [1, 0, 0]), wp("rail", [70, 33, 0], [0, 1, 0])],
    };
    const a = asm(base, [on("m", "p", conn("ball", [0, 0, 0]), "0")], [wavy]);
    const { curve } = solve(a, frameOf).paths.get("p")!;
    const spec = defaultSpec(a.mates[0], "tz", 0, {}, curve);
    expect(spec.to).toBeCloseTo(curve!.length, 2);
    expect(checkSweep(a, frameOf, spec, 0)).toEqual({ kind: "ok" });
  });
});

describe("a part held by its path and other mates", () => {
  it("lifts a cam's follower on its slide", () => {
    // A round cam, radius 20, turning about a pin 5 off its centre; the
    // follower slides up and down over the pin, its foot on the cam's rim.
    const cam: AssemblyPath = {
      id: "p",
      name: "p",
      closed: true,
      waypoints: [
        wp("cam", [25, 0, 0], [0, 1, 0]),
        wp("cam", [5, 20, 0], [-1, 0, 0]),
        wp("cam", [-15, 0, 0], [0, -1, 0]),
        wp("cam", [5, -20, 0], [1, 0, 0]),
      ],
    };
    const at90 = (deg: string) => {
      const a = asm(
        [inst("frame", G), inst("cam"), inst("foot", { transform: translation([0, 22, 0]) })],
        [
          mate("r", "revolute", conn("frame", [0, 0, 0]), conn("cam", [0, 0, 0]), {
            flip: true,
            values: { rz: `${deg}+0*pi` },
          }),
          mate("s", "slider", conn("frame", [0, 0, 0], [0, 1, 0]), conn("foot", [0, 0, 0], [0, 1, 0]), { flip: true }),
          on("m", "p", conn("foot", [0, 0, 0]), "0", { orient: "keep" }),
        ],
        [cam],
      );
      const s = solve(a, frameOf);
      expect([...s.problems]).toEqual([]);
      expect(s.loops).toHaveLength(1);
      return at(s, "foot");
    };
    closeV(at90("90"), [0, 25, 0], 2);
    closeV(at90("-90"), [0, 15, 0], 2);
    closeV(at90("0"), [0, Math.sqrt(400 - 25), 0], 1);
  });

  it("keeps both wheels of a carriage on a curved rail", () => {
    const rail: AssemblyPath = {
      id: "p",
      name: "p",
      waypoints: [wp("rail", [100, 0, 0], [0, 1, 0]), wp("rail", [0, 100, 0], [-1, 0, 0])],
    };
    const a = asm(
      [inst("rail", G), inst("cart", { transform: translation([95, 30, 0]) })],
      [
        on("m1", "p", conn("cart", [0, -10, 0]), "30+0*pi", { orient: "keep" }),
        on("m2", "p", conn("cart", [0, 10, 0]), "50", { orient: "keep" }),
      ],
      [rail],
    );
    const s = solve(a, frameOf);
    expect([...s.problems]).toEqual([]);
    for (const p of [
      [0, -10, 0],
      [0, 10, 0],
    ] as Vec3[]) {
      const w = at(s, "cart", p);
      expect(Math.hypot(w[0], w[1])).toBeCloseTo(100, 1);
    }
    expect(s.values.get("m1")!.tz).toBeCloseTo(30, 6);
    expect(s.values.get("m2")!.tz!).toBeGreaterThan(49);
  });

  it("says a path that runs through a part fastened to it can't hold", () => {
    const a = asm(
      [inst("rail", G), inst("ball", { transform: translation([0, 20, 0]) }), inst("hat")],
      [
        mate("f", "fastened", conn("ball", [0, 20, 0]), conn("hat", [0, 0, 0]), { flip: true }),
        on("m", "p", conn("ball", [0, 0, 0]), "10"),
      ],
      [line("p", "hat")],
    );
    expect(solve(a, frameOf).problems.has("m")).toBe(true);
  });
});

describe("paths in the document", () => {
  const a = asm(
    [inst("rail", G), inst("ball")],
    [on("m", "p", conn("ball", [0, 0, 0]), "gap*2")],
    [
      {
        ...line("p", "rail"),
        waypoints: [
          wp("rail", [0, 0, 0], [1, 0, 0], { offset: { x: "gap" }, tension: "gap" }),
          wp("rail", [9, 0, 0], [1, 0, 0]),
        ],
      },
    ],
    {
      variables: [{ id: "v", name: "gap", expression: "3" }] as AssemblyDoc["variables"],
      relations: [],
      motions: [
        {
          id: "c",
          name: "Motion 1",
          seconds: 2,
          mode: "loop",
          tracks: [{ mateId: "m", dof: "tz", keys: [{ t: 0, value: "gap" }] }],
          visibility: [{ instanceId: "ball", keys: [{ t: 1, visible: false }] }],
        },
      ],
    },
  );

  it("round-trips, and leaves an assembly without any as it was", () => {
    const { relations: _r, ...saved } = a;
    expect(migrateAssembly(JSON.parse(JSON.stringify(a)))).toEqual(saved);
    expect(Object.keys(migrateAssembly({ instances: [], mates: [] }))).toEqual(["instances", "mates", "variables"]);
    expect(() => migrateAssembly({ ...a, paths: [{ id: "p" }] })).toThrow(/corrupt/);
    expect(() => migrateAssembly({ ...a, motions: [{ id: "c", tracks: [{}] }] })).toThrow(/corrupt/);
  });

  it("takes what depends on a removed part, mate or path with it", () => {
    const gone = removeInstances(a, ["ball"]);
    expect(gone.mates).toEqual([]);
    expect(gone.motions![0].tracks).toEqual([]);
    expect(gone.motions![0].visibility).toBeUndefined();
    expect(removeMates(a, ["m"]).motions![0].tracks).toEqual([]);
    const noPath = removePaths(a, ["p"]);
    expect("paths" in noPath).toBe(false);
    expect(noPath.mates).toEqual([]);
    // The path's own part going leaves the path, saying so.
    const noRail = removeInstances(a, ["rail"]);
    expect(noRail.paths).toHaveLength(1);
    expect(solve(noRail, frameOf).problems.get("m")).toMatch(/removed/);
  });

  it("renames a variable everywhere", () => {
    const r = renameInMates(a, (e) => e.replace("gap", "g2"));
    expect(r.paths![0].waypoints[0]).toMatchObject({ offset: { x: "g2" }, tension: "g2" });
    expect(r.motions![0].tracks[0].keys[0].value).toBe("g2");
  });
});

it("keeps a tilted keep-orientation part tilted through a solve and its drag", () => {
  const T = multiply(translation([1, 2, 3]), rotVec([0.4, 0.2, 0]));
  const a = asm(
    [inst("rail", G), inst("ball", { transform: T })],
    [on("m", "p", conn("ball", [0, 0, 0]), "5", { orient: "keep" })],
    [line("p", "rail")],
  );
  const p = solve(a, frameOf).placements.get("ball")!;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) expect(p[i]).toBeCloseTo(T[i], 12);
});

describe("hidePaths", () => {
  it("hides every path in a copy, and leaves an assembly without any as it is", () => {
    const path: AssemblyPath = { id: "p", name: "p", waypoints: [] };
    const a: AssemblyDoc = { instances: [], mates: [], variables: [], paths: [path] };
    expect(hidePaths(a).paths).toEqual([{ ...path, hidden: true }]);
    expect(a.paths).toEqual([path]);
    const none: AssemblyDoc = { instances: [], mates: [], variables: [] };
    expect(hidePaths(none)).toBe(none);
  });
});
