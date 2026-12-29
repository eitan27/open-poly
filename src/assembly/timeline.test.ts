import { describe, expect, it } from "vitest";
import { defaultX, frameMatrix } from "./frames";
import { putMotion } from "./motions";
import { lineCubic, PATH_SIDE, PathCurve, type FrameOf } from "./path";
import { applyPoint, IDENTITY, type Vec3 } from "./placement";
import { solve } from "./solve";
import {
  checkMotion,
  fall,
  frameTimes,
  motionAnimator,
  motionTime,
  playKeys,
  playMotion,
  watchSeconds,
  insertKey,
} from "./timeline";
import type { AssemblyDoc, Instance, Mate, Motion } from "./types";

const G = 9810;
const drop = new PathCurve([lineCubic([0, 0, 500], [0, 0, 0])]);
/** Down a 30° ramp, then along the flat, then up a lip. */
const ramp = new PathCurve([
  lineCubic([0, 0, 100], [100 * Math.sqrt(3), 0, 0]),
  lineCubic([100 * Math.sqrt(3), 0, 0], [400, 0, 0]),
  lineCubic([400, 0, 0], [400, 0, 60]),
]);

describe("falling along a path", () => {
  it("drops as a stone does", () => {
    const f = fall(drop, 0, 500, 0, 1);
    expect(f.seconds).toBeCloseTo(Math.sqrt((2 * 500) / G), 4);
    expect(f.speed).toBeCloseTo(Math.sqrt(2 * G * 500), 3);
  });

  it("rolls down a ramp slower, by what goes into spinning", () => {
    const f = fall(ramp, 0, 200, 0, 5 / 7);
    expect(f.seconds).toBeCloseTo(Math.sqrt((2 * 200) / ((5 / 7) * G * 0.5)), 3);
  });

  it("starts with the speed it's given, and coasts on the flat", () => {
    const f = fall(ramp, 200, 400, 1000, 1);
    expect(f.seconds).toBeCloseTo(0.2, 4);
    expect(f.speed).toBeCloseTo(1000, 6);
  });

  it("starts off a level edge that then drops, but not along the flat", () => {
    const brow = new PathCurve([
      [
        [0, 0, 100],
        [50, 0, 100],
        [100, 0, 50],
        [100, 0, 0],
      ],
    ]);
    const f = fall(brow, 0, brow.length, 0, 1);
    expect(f.stalled).toBeUndefined();
    // Arriving at the speed its 100 mm drop gives, the nudge aside.
    expect(f.speed).toBeCloseTo(Math.sqrt(2 * G * 100 + 400), 0);
  });

  it("drops from rest when it was being lifted till then", () => {
    expect(fall(drop, 0, 500, -1000, 1)).toEqual(fall(drop, 0, 500, 0, 1));
  });

  it("stops where it runs out of drop, or never starts", () => {
    const up = fall(drop, 500, 0, 2000, 1);
    expect(500 - up.stalled!).toBeCloseTo((2000 * 2000) / (2 * G), -1);
    expect(fall(ramp, 250, 300, 0, 1).stalled).toBe(250);
  });
});

describe("a track's keys", () => {
  it("eases between them and holds either side", () => {
    const at = (ease: "linear" | "in" | "out" | "inOut" | "hold", t: number) =>
      playKeys(
        [
          { t: 1, value: "10", ease },
          { t: 3, value: "30" },
        ],
        {},
      ).at(t);
    expect([0, 1, 2, 3, 9].map((t) => at("linear", t))).toEqual([10, 10, 20, 30, 30]);
    expect(at("in", 2)).toBe(15);
    expect(at("out", 2)).toBe(25);
    expect(at("inOut", 2)).toBe(20);
    expect([at("hold", 2.99), at("hold", 3)]).toEqual([10, 30]);
  });

  it("reads variables, and says when it can't", () => {
    expect(playKeys([{ t: 0, value: "2*gap" }], { gap: 7 }).at(5)).toBe(14);
    expect(playKeys([{ t: 0, value: "oops" }], {}).problem).toMatch(/oops/);
    expect(playKeys([], {}).problem).toMatch(/no keys/);
  });

  it("times a gravity stretch from the drop, and shifts the keys after it", () => {
    const p = playKeys(
      [
        { t: 1, value: "0", ease: "gravity", roll: "slide" },
        { t: 9, value: "500" },
        { t: 9.5, value: "500" },
      ],
      {},
      drop,
    );
    const took = Math.sqrt(1000 / G);
    expect(p.derived).toEqual([false, true, false]);
    expect(p.times[1]).toBeCloseTo(1 + took, 4);
    expect(p.times[2]).toBeCloseTo(1.5 + took, 4);
    expect(p.at(1 + took / 2)).toBeCloseTo(125, 1);
  });

  it("carries speed into it, in percent as in millimetres", () => {
    const keys = (k: number) => [
      { t: 0, value: "0" },
      { t: 0.1, value: String(100 * k), ease: "gravity" as const, roll: "slide" as const },
      { t: 1, value: String(500 * k) },
    ];
    const mm = playKeys(keys(1), {}, drop);
    const pc = playKeys(keys(0.2), {}, drop, true);
    expect(mm.times[2]).toBeCloseTo(pc.times[2], 6);
    // 1000 mm/s to start with: quicker than from rest.
    expect(mm.times[2] - 0.1).toBeLessThan(Math.sqrt(800 / G));
  });

  it("says where a part stops, and needs a path to fall along", () => {
    const stuck = playKeys(
      [
        { t: 0, value: "0", ease: "gravity" },
        { t: 1, value: "460" },
      ],
      {},
      ramp,
    );
    expect(stuck.problem).toBeUndefined(); // the ramp is higher than the lip
    const flat = playKeys(
      [
        { t: 0, value: "250", ease: "gravity" },
        { t: 1, value: "460" },
      ],
      {},
      ramp,
    );
    expect(flat.problem).toMatch(/stops at 250 mm/);
    expect(
      playKeys(
        [
          { t: 0, value: "0", ease: "gravity" },
          { t: 2, value: "4" },
        ],
        {},
      ).problem,
    ).toMatch(/needs a part on a path/);
  });
});

const frameOf: FrameOf = (c) => {
  const [o, z] = c.ref.name.split(">").map((t) => t.split(",").map(Number) as Vec3);
  return frameMatrix({ origin: o, z, x: defaultX(z) });
};
const inst = (id: string, extra: Partial<Instance> = {}): Instance => ({
  id,
  name: id,
  source: { docId: "d", partId: "p" },
  transform: IDENTITY,
  ...extra,
});
const conn = (instanceId: string, name: string) => ({
  instanceId,
  ref: { kind: "face" as const, name },
  anchor: "center" as const,
});
const ride = (id: string, ball: string): Mate => ({
  id,
  name: id,
  type: "path",
  a: PATH_SIDE,
  b: conn(ball, "0,0,0>0,0,1"),
  pathId: "p",
  orient: "keep",
});
const machine: AssemblyDoc = {
  instances: [inst("frame", { grounded: true }), inst("wheel"), inst("ball1"), inst("ball2")],
  mates: [
    {
      id: "w",
      name: "w",
      type: "revolute",
      a: conn("frame", "0,0,0>0,0,1"),
      b: conn("wheel", "0,0,0>0,0,1"),
      flip: true,
    },
    ride("m1", "ball1"),
    ride("m2", "ball2"),
  ],
  variables: [],
  paths: [{ id: "p", name: "p", waypoints: [conn("frame", "0,0,0>1,0,0"), conn("frame", "100,0,0>1,0,0")] }],
};
const motion = (extra: Partial<Motion> = {}): Motion => ({
  id: "c",
  name: "Motion 1",
  seconds: 4,
  mode: "loop",
  tracks: [
    {
      mateId: "w",
      dof: "rz",
      keys: [
        { t: 0, value: "0" },
        { t: 4, value: "360" },
      ],
    },
    {
      mateId: "m1",
      dof: "tz",
      keys: [
        { t: 0, value: "0" },
        { t: 2, value: "100" },
      ],
    },
    { mateId: "m2", dof: "tz", keys: [], repeat: { mateId: "m1", dof: "tz", delay: 1 } },
  ],
  visibility: [{ instanceId: "ball1", keys: [{ t: 2, visible: false }] }],
  ...extra,
});
const played = (m: Motion, a = machine) => {
  const paths = solve(a, frameOf).paths;
  return playMotion(a, m, {}, (id) => paths.get(id)?.curve);
};

describe("adding a key at the playhead", () => {
  const keys = [
    { t: 0, value: "0", ease: "gravity" as const },
    { t: 1, value: "1600" },
    { t: 2, value: "1700" },
  ];
  const times = [0, 2.3, 3.3];
  it("puts it between the keys it shows between, whatever gravity did to their times", () => {
    const inside = insertKey(keys, times, 1.5, "700");
    expect(inside.map((k) => k.value)).toEqual(["0", "700", "1600", "1700"]);
    expect(inside[1]).toMatchObject({ t: 1, ease: "gravity" });
    // Saving sorts by time: ties stay as they are.
    const saved = putMotion(machine, motion({ tracks: [{ mateId: "m1", dof: "tz", keys: inside }] })).motions![0];
    expect(saved.tracks[0].keys.map((k) => k.value)).toEqual(["0", "700", "1600", "1700"]);
    // Past the drop, its shift comes off: 2.8 s shows halfway from 2.3 to 3.3.
    expect(insertKey(keys, times, 2.8, "1650").map((k) => k.t)).toEqual([0, 1, 1.5, 2]);
  });
  it("changes the one that's there, and goes before the first or after the last", () => {
    expect(insertKey(keys, times, 2.301, "9")[1]).toEqual({ t: 1, value: "9" });
    expect(insertKey([{ t: 1, value: "5" }], undefined, 0.5, "5").map((k) => k.t)).toEqual([0.5, 1]);
    expect(insertKey(keys, times, 4, "9").at(-1)).toEqual({ t: 2.7, value: "9" });
  });
});

describe("a motion", () => {
  it("doesn't repeat a track whose keys can't be read", () => {
    const m = motion();
    m.tracks[1].keys[1].value = "10+";
    const p = played(m);
    expect(p.drives(1.5).map((d) => d.mateId)).toEqual(["w"]);
    expect(p.problems.get("m2:tz")).toMatch(/repeats can't play/);
  });

  it("repeats a track in the unit its own mate counts in", () => {
    const inPercent = (id: string): AssemblyDoc => ({
      ...machine,
      paths: [{ id: "p", name: "p", waypoints: [conn("frame", "0,0,0>1,0,0"), conn("frame", "200,0,0>1,0,0")] }],
      mates: machine.mates.map((x) => (x.id === id ? { ...x, percent: true } : x)),
    });
    const b2 = (id: string) =>
      played(motion(), inPercent(id))
        .drives(3)
        .find((d) => d.mateId === "m2")!.value;
    expect(b2("m1")).toBeCloseTo(200); // 100% of a 200 mm path
    expect(b2("m2")).toBeCloseTo(50); // 100 mm of it
  });

  it("keeps a repeating part hidden until its turn, when nothing loops", () => {
    const visibility = [
      {
        instanceId: "ball1",
        keys: [
          { t: 0, visible: false },
          { t: 1, visible: true },
        ],
      },
    ];
    for (const mode of ["once", "bounce"] as const) {
      const p = played(motion({ mode, visibility }));
      expect([0, 0.5, 1.5, 2.5].map((t) => p.hidden(t).has("ball2"))).toEqual([true, true, true, false]);
    }
  });

  it("moves every track on one clock, repeats one later, and wraps it round a loop", () => {
    const run = motionAnimator(machine, frameOf, played(motion()));
    const at = (t: number) => {
      const { solution, hidden } = run.at(t);
      const x = (id: string) => applyPoint(solution.placements.get(id)!, [0, 0, 0])[0];
      return { b1: x("ball1"), b2: x("ball2"), rz: solution.values.get("w")!.rz, hidden: [...hidden].sort() };
    };
    expect(at(1.5)).toEqual({ b1: 75, b2: 25, rz: 135, hidden: [] });
    expect(at(2.5)).toEqual({ b1: 100, b2: 75, rz: 225, hidden: ["ball1"] });
    // A second into the next time round, ball 2 is still a second behind: at
    // the end of its run, which ball 1 spent hidden.
    expect(at(0.5)).toEqual({ b1: 25, b2: 100, rz: 45, hidden: ["ball2"] });
  });

  it("keeps a part's place between the path's points while the path stretches", () => {
    // The path's last two points slide 100 mm away, stretching its middle.
    const a: AssemblyDoc = {
      ...machine,
      mates: [
        {
          id: "w",
          name: "w",
          type: "slider",
          a: conn("frame", "0,0,0>1,0,0"),
          b: conn("wheel", "0,0,0>1,0,0"),
          flip: true,
        },
        ride("m1", "ball1"),
      ],
      paths: [
        {
          id: "p",
          name: "p",
          waypoints: [
            conn("frame", "0,0,0>1,0,0"),
            conn("frame", "50,0,0>1,0,0"),
            conn("wheel", "100,0,0>1,0,0"),
            conn("wheel", "200,0,0>1,0,0"),
          ],
        },
      ],
    };
    const track = (mateId: string, value: string) => ({ mateId, dof: "tz" as const, keys: [{ t: 0, value }] });
    const x = (value: string, slid: string) => {
      const p = played(motion({ tracks: [track("w", slid), track("m1", value)], visibility: [] }), a);
      const { solution } = motionAnimator(a, frameOf, p).at(0);
      expect([...solution.problems]).toEqual([]);
      return applyPoint(solution.placements.get("ball1")!, [0, 0, 0])[0];
    };
    for (const s of ["25", "75", "150", "200"]) expect(x(s, "0")).toBeCloseTo(Number(s), 6);
    expect(x("25", "100")).toBeCloseTo(25, 6);
    expect(x("75", "100")).toBeCloseTo(125, 6);
    expect(x("150", "100")).toBeCloseTo(250, 6);
    expect(x("200", "100")).toBeCloseTo(300, 6);
  });

  it("plays slower for the same motion, and exports a loop with no repeated frame", () => {
    expect(motionTime(motion({ speed: 0.5 }), 2)).toEqual({ at: 1, done: false });
    expect(watchSeconds(motion({ speed: 0.5 }))).toBe(8);
    expect(watchSeconds(motion({ mode: "bounce" }))).toBe(8);
    const loop = frameTimes(motion(), 10);
    expect([loop.length, loop.at(-1)]).toEqual([40, 3.9]);
    expect(frameTimes(motion({ mode: "once" }), 10).at(-1)).toBe(4);
    expect(motionTime(motion({ mode: "once" }), 5)).toEqual({ at: 4, done: true });
  });

  it("leaves out a track that can't play, and says why", () => {
    const a: AssemblyDoc = {
      ...machine,
      relations: [
        {
          id: "r",
          name: "Rack 1",
          type: "rack",
          driver: { mateId: "w", dof: "rz" },
          driven: { mateId: "m1", dof: "tz" },
          value: "5",
        },
      ],
    };
    const p = played(motion(), a);
    expect(p.problems.get("m1:tz")).toMatch(/Rack 1 drives it/);
    expect(p.drives(1).map((d) => d.mateId)).toEqual(["w"]);
    const orphan = played(
      motion({
        tracks: [
          { mateId: "w", dof: "tx", keys: [] },
          { mateId: "x", dof: "tz", keys: [] },
        ],
      }),
    );
    expect([...orphan.problems.values()]).toEqual(["w doesn't move that way.", "Its mate was removed."]);
  });

  it("finds where it can't go on", () => {
    expect(checkMotion(machine, frameOf, motion(), played(motion()))).toBeNull();
    const long = motion({
      tracks: [
        {
          mateId: "m1",
          dof: "tz",
          keys: [
            { t: 0, value: "0" },
            { t: 4, value: "200" },
          ],
        },
      ],
    });
    const jam = checkMotion(machine, frameOf, long, played(long))!;
    expect(jam.mateId).toBe("m1");
    expect(jam.t).toBeCloseTo(2, 0);
    expect(jam.problem).toMatch(/Past the end/);
  });

  it("is saved in order of time, with only what's set", () => {
    const a = putMotion(
      machine,
      motion({
        speed: 1,
        tracks: [
          {
            mateId: "w",
            dof: "rz",
            keys: [
              { t: 3, value: "9", ease: "linear" },
              { t: 1, value: "2", ease: "in", roll: "hollow" },
            ],
          },
        ],
        visibility: [],
      }),
    );
    expect(a.motions![0]).toEqual({
      id: "c",
      name: "Motion 1",
      seconds: 4,
      mode: "loop",
      tracks: [
        {
          mateId: "w",
          dof: "rz",
          keys: [
            { t: 1, value: "2", ease: "in" },
            { t: 3, value: "9" },
          ],
        },
      ],
    });
  });
});
