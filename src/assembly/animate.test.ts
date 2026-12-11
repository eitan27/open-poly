import { describe, expect, it } from "vitest";
import {
  animator,
  checkSweep,
  checkTogether,
  cycleSeconds,
  defaultSpec,
  groupAnimator,
  phase,
  valueAt,
  type AnimateSpec,
} from "./animate";
import { defaultX, frameMatrix } from "./frames";
import { applyPoint, IDENTITY, type Vec3 } from "./placement";
import { solve } from "./solve";
import type { AssemblyDoc, Instance, Mat4, Mate, MateConnector, MateType } from "./types";

const frame = (origin: Vec3, z: Vec3): Mat4 => frameMatrix({ origin, z, x: defaultX(z) });
const inst = (id: string, extra: Partial<Instance> = {}): Instance => ({
  id,
  name: id,
  source: { docId: "d", partId: "p" },
  transform: IDENTITY,
  ...extra,
});
const conn = (instanceId: string, name: string): MateConnector => ({
  instanceId,
  ref: { kind: "face", name },
  anchor: "center",
});
const mate = (id: string, type: MateType, a: MateConnector, b: MateConnector, extra: Partial<Mate> = {}): Mate => ({
  id,
  name: id,
  type,
  a,
  b,
  ...extra,
});
const lookupIn =
  (frames: Record<string, Mat4>) =>
  (c: MateConnector): Mat4 | string =>
    frames[c.ref.name] ?? `No ${c.ref.name}`;
const dist = (p: Vec3, q: Vec3) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
const at = (s: { placements: Map<string, Mat4> }, id: string, p: Vec3) => applyPoint(s.placements.get(id)!, p);

describe("phase", () => {
  it("runs once and stops at the end", () => {
    expect(phase(0, 2, "once")).toEqual({ u: 0, done: false });
    expect(phase(1, 2, "once")).toEqual({ u: 0.5, done: false });
    expect(phase(3, 2, "once")).toEqual({ u: 1, done: true });
  });
  it("loops back to the start", () => {
    expect(phase(2.5, 2, "loop").u).toBeCloseTo(0.25);
    expect(phase(4, 2, "loop").u).toBeCloseTo(0);
  });
  it("bounces back and forth", () => {
    expect(phase(1, 2, "bounce").u).toBeCloseTo(0.5);
    expect(phase(3, 2, "bounce").u).toBeCloseTo(0.5);
    expect(phase(3.5, 2, "bounce").u).toBeCloseTo(0.25);
    expect(phase(4, 2, "bounce").u).toBeCloseTo(0);
  });
  it("treats a zero duration as already at the end", () => {
    expect(phase(0, 0, "once")).toEqual({ u: 1, done: true });
    expect(phase(0, 0, "loop").done).toBe(false);
  });
});

describe("valueAt", () => {
  it("sweeps from `from` to `to`", () => {
    const spec: AnimateSpec = { mateId: "m", dof: "rz", from: 10, to: 30, seconds: 2, mode: "once" };
    expect(valueAt(spec, 1).value).toBeCloseTo(20);
    expect(valueAt(spec, 5)).toEqual({ value: 30, done: true });
  });
});

describe("defaultSpec", () => {
  const m = (extra: Partial<Mate> = {}) => mate("m", "cylindrical", conn("A", "x"), conn("B", "y"), extra);
  it("sweeps between the limits when both are set", () => {
    const s = defaultSpec(m({ limits: { tz: { min: "0", max: "w" } } }), "tz", 5, { w: 40 });
    expect(s).toMatchObject({ from: 0, to: 40, mode: "bounce" });
  });
  it("turns a rotation a full turn from where it is, looping", () => {
    expect(defaultSpec(m(), "rz", 30, {})).toMatchObject({ from: 30, to: 390, mode: "loop" });
  });
  it("moves a translation 20 mm from where it is, bouncing", () => {
    expect(defaultSpec(m(), "tz", 5, {})).toMatchObject({ from: 5, to: 25, mode: "bounce" });
  });
});

describe("animator", () => {
  it("turns a hinged part without writing the document", () => {
    const z: Vec3 = [0, 0, 1];
    const lookup = lookupIn({ O: frame([0, 0, 0], z) });
    const asm: AssemblyDoc = {
      instances: [inst("A", { grounded: true }), inst("B")],
      mates: [mate("r", "revolute", conn("A", "O"), conn("B", "O"), { flip: true })],
      variables: [],
    };
    const before = JSON.stringify(asm);
    const run = animator(asm, lookup, { mateId: "r", dof: "rz" });
    const s = run.at(90);
    const p = at(s, "B", [10, 0, 0]);
    expect(p[0]).toBeCloseTo(0, 5);
    expect(Math.abs(p[1])).toBeCloseTo(10, 5);
    expect(JSON.stringify(asm)).toBe(before);
  });

  it("ignores the mate's limits, which the sweep was chosen within", () => {
    const lookup = lookupIn({ O: frame([0, 0, 0], [0, 0, 1]) });
    const asm: AssemblyDoc = {
      instances: [inst("A", { grounded: true }), inst("B")],
      mates: [mate("s", "slider", conn("A", "O"), conn("B", "O"), { limits: { tz: { max: "5" } } })],
      variables: [],
    };
    const s = animator(asm, lookup, { mateId: "s", dof: "tz" }).at(8);
    expect(s.values.get("s")?.tz).toBe(8);
  });

  describe("a four-bar's crank", () => {
    // As in loops.test.ts: ground pins at (0,0) and (40,0), crank 10, rocker 30.
    const z: Vec3 = [0, 0, 1];
    const lookup = lookupIn({
      O1: frame([0, 0, 0], z),
      O2: frame([40, 0, 0], z),
      B1: frame([0, 0, 0], z),
      B2: frame([0, 10, 0], z),
      C1: frame([0, 10, 0], z),
      C2: frame([40, 30, 0], z),
      D1: frame([40, 0, 0], z),
      D2: frame([40, 30, 0], z),
    });
    const hinge = (id: string, a: MateConnector, b: MateConnector) => mate(id, "revolute", a, b, { flip: true });
    const asm: AssemblyDoc = {
      instances: [inst("A", { grounded: true }), inst("B"), inst("C"), inst("D")],
      mates: [
        hinge("r1", conn("A", "O1"), conn("B", "B1")),
        hinge("r2", conn("B", "B2"), conn("C", "C1")),
        hinge("r3", conn("C", "C2"), conn("D", "D2")),
        hinge("r4", conn("A", "O2"), conn("D", "D1")),
      ],
      variables: [],
    };

    it("drives the loop with a plain-number crank, a full turn, staying on its branch", () => {
      expect(solve(asm, lookup).loops).toHaveLength(1);
      const run = animator(asm, lookup, { mateId: "r1", dof: "rz" });
      for (let deg = 0; deg <= 360; deg += 15) {
        const s = run.at(deg);
        expect(s.problems.size).toBe(0);
        const r = (deg * Math.PI) / 180;
        // The crank is where the animation put it…
        expect(dist(at(s, "B", [0, 10, 0]), [-10 * Math.sin(r), 10 * Math.cos(r), 0])).toBeLessThan(1e-4);
        // …and every hinge still holds, the rocker elbow up.
        expect(dist(at(s, "B", [0, 10, 0]), at(s, "C", [0, 10, 0]))).toBeLessThan(1e-4);
        expect(dist(at(s, "C", [40, 30, 0]), at(s, "D", [40, 30, 0]))).toBeLessThan(1e-4);
        expect(at(s, "D", [40, 30, 0])[1]).toBeGreaterThan(0);
      }
    });
  });
});

describe("checkSweep", () => {
  const z: Vec3 = [0, 0, 1];

  it("passes a free hinge", () => {
    const lookup = lookupIn({ O: frame([0, 0, 0], z) });
    const asm: AssemblyDoc = {
      instances: [inst("A", { grounded: true }), inst("B")],
      mates: [mate("r", "revolute", conn("A", "O"), conn("B", "O"), { flip: true })],
      variables: [],
    };
    expect(checkSweep(asm, lookup, { mateId: "r", dof: "rz", from: 0, to: 360 }, 0)).toEqual({ kind: "ok" });
  });

  it("finds a hinge locked by a fastened mate on the same parts, and names it", () => {
    const lookup = lookupIn({ O: frame([0, 0, 0], z), P: frame([10, 0, 0], z) });
    const asm: AssemblyDoc = {
      instances: [inst("A", { grounded: true }), inst("B")],
      mates: [
        mate("r", "revolute", conn("A", "O"), conn("B", "O"), { flip: true }),
        mate("f", "fastened", conn("A", "P"), conn("B", "P"), { flip: true }),
      ],
      variables: [],
    };
    expect(solve(asm, lookup).problems.size).toBe(0);
    expect(checkSweep(asm, lookup, { mateId: "r", dof: "rz", from: 0, to: 360 }, 0)).toEqual({
      kind: "locked",
      blockers: ["f"],
    });
  });

  it("finds where a four-bar whose crank can't turn all the way jams", () => {
    // Ground pins at (0,0) and (40,0); crank 30, coupler 15, rocker ~39. With
    // the crank pointing at the far pin its tip is 10 from it, closer than
    // the coupler and rocker can fold to, so a full turn can't happen.
    const lookup = lookupIn({
      O1: frame([0, 0, 0], z),
      O2: frame([40, 0, 0], z),
      B1: frame([0, 0, 0], z),
      B2: frame([0, 30, 0], z),
      C1: frame([0, 30, 0], z),
      C2: frame([15, 30, 0], z),
      D1: frame([40, 0, 0], z),
      D2: frame([15, 30, 0], z),
    });
    const hinge = (id: string, a: MateConnector, b: MateConnector) => mate(id, "revolute", a, b, { flip: true });
    const asm: AssemblyDoc = {
      instances: [inst("A", { grounded: true }), inst("B"), inst("C"), inst("D")],
      mates: [
        hinge("r1", conn("A", "O1"), conn("B", "B1")),
        hinge("r2", conn("B", "B2"), conn("C", "C1")),
        hinge("r3", conn("C", "C2"), conn("D", "D2")),
        hinge("r4", conn("A", "O2"), conn("D", "D1")),
      ],
      variables: [],
    };
    expect(solve(asm, lookup).problems.size).toBe(0);
    const forward = checkSweep(asm, lookup, { mateId: "r1", dof: "rz", from: 0, to: 360 }, 0);
    const back = checkSweep(asm, lookup, { mateId: "r1", dof: "rz", from: 0, to: -360 }, 0);
    // One way or the other it jams before the far pin, somewhere past the start.
    for (const c of [forward, back]) {
      expect(c.kind).toBe("jams");
      if (c.kind === "jams") expect(Math.abs(c.at)).toBeGreaterThan(0);
      if (c.kind === "jams") expect(Math.abs(c.at)).toBeLessThan(360);
    }
  });
});

describe("animating mates together", () => {
  const z: Vec3 = [0, 0, 1];
  const spin = (mateId: string, seconds = 4): AnimateSpec => ({
    mateId,
    dof: "rz",
    from: 0,
    to: 360,
    seconds,
    mode: "loop",
  });
  // Two parts hinged to the ground, side by side: nothing ties them.
  const twoHinges = (): AssemblyDoc => ({
    instances: [inst("A", { grounded: true }), inst("B"), inst("C")],
    mates: [
      mate("r1", "revolute", conn("A", "O"), conn("B", "O"), { flip: true }),
      mate("r2", "revolute", conn("A", "P"), conn("C", "P"), { flip: true }),
    ],
    variables: [],
  });
  const lookup = lookupIn({ O: frame([0, 0, 0], z), P: frame([50, 0, 0], z), Q: frame([10, 0, 0], z) });

  it("knows how long a sweep takes to come back", () => {
    expect(cycleSeconds({ seconds: 2, mode: "bounce" })).toBe(4);
    expect(cycleSeconds({ seconds: 4, mode: "loop" })).toBe(4);
  });

  it("drives every mate at once, each on its own clock", () => {
    const run = groupAnimator(twoHinges(), lookup, [spin("r1", 4), spin("r2", 2)]);
    const { solution, done } = run.at(1);
    expect(done).toBe(false);
    expect(solution.problems.size).toBe(0);
    expect(solution.values.get("r1")?.rz).toBeCloseTo(90);
    expect(solution.values.get("r2")?.rz).toBeCloseTo(180);
  });

  it("keeps mates that don't fight", () => {
    expect(checkTogether(twoHinges(), lookup, [spin("r1"), spin("r2")])).toEqual({
      kept: [spin("r1"), spin("r2")],
      dropped: [],
    });
  });

  it("leaves out a mate held still, naming what holds it", () => {
    const asm = twoHinges();
    asm.mates.push(mate("f", "fastened", conn("A", "Q"), conn("C", "Q"), { flip: true }));
    const got = checkTogether(asm, lookup, [spin("r1"), spin("r2")]);
    expect(got.kept.map((s) => s.mateId)).toEqual(["r1"]);
    expect(got.dropped).toEqual([{ mateId: "r2", with: "f" }]);
  });

  it("leaves out a second drive on one linkage: it can only follow the first", () => {
    // A parallelogram four-bar: turning the crank turns the rocker with it, so
    // the rocker can't also loop on a clock of its own.
    const lookup4 = lookupIn({
      O1: frame([0, 0, 0], z),
      O2: frame([40, 0, 0], z),
      B1: frame([0, 0, 0], z),
      B2: frame([0, 30, 0], z),
      C1: frame([0, 30, 0], z),
      C2: frame([40, 30, 0], z),
      D1: frame([40, 0, 0], z),
      D2: frame([40, 30, 0], z),
    });
    const hinge = (id: string, a: MateConnector, b: MateConnector) => mate(id, "revolute", a, b, { flip: true });
    const asm: AssemblyDoc = {
      instances: [inst("A", { grounded: true }), inst("B"), inst("C"), inst("D")],
      mates: [
        hinge("r1", conn("A", "O1"), conn("B", "B1")),
        hinge("r2", conn("B", "B2"), conn("C", "C1")),
        hinge("r3", conn("C", "C2"), conn("D", "D2")),
        hinge("r4", conn("A", "O2"), conn("D", "D1")),
      ],
      variables: [],
    };
    expect(solve(asm, lookup4).problems.size).toBe(0);
    const got = checkTogether(asm, lookup4, [spin("r1", 4), spin("r4", 3)]);
    expect(got.kept.map((s) => s.mateId)).toEqual(["r1"]);
    expect(got.dropped.map((d) => d.mateId)).toEqual(["r4"]);
  });
});
