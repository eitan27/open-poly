// Playing a motion (types.ts Motion; docs/PATH-MOTION-DESIGN.md §4.4–4.5):
// what every track's value is at a moment, and which parts show. Pure, like
// animate.ts: useMotions runs it on requestAnimationFrame, an export asks it
// for each frame, and the agent for the few it looks at.
//
// Time here is the motion's own. A slowed motion is the same one played over a
// longer time, so the keys never change with the speed.
import { evaluateExpression, type Scope } from "../document/expression";
import { keepPlacements } from "./assembly";
import { phase } from "./animate";
import { ROLLS } from "./motions";
import { cachedFrames, fromDistance, toDistance, type FrameOf, type PathCurve } from "./path";
import { relationDriving } from "./relations";
import { formatValue, isRotation, MATE_DOFS, solve, type Drive, type Solution } from "./solve";
import type { AssemblyDoc, Dof, Motion, MotionKey, MotionTrack } from "./types";

/** mm/s². */
const GRAVITY = 9810;
const STEP = 1 / 480;
/** A part resting where its path starts out level, but drops soon after, is
 *  let go with this (mm/s), looking this far ahead (mm): balanced there it
 *  would never start. */
const NUDGE = 20;
const AHEAD = 20;
/** A part that hasn't got there in this long is taken to have stopped. */
const LONGEST_FALL = 60;

export interface Fall {
  /** Seconds from the start, and how far along the path by then. */
  t: number[];
  s: number[];
  /** How long it took, and its speed (mm/s) on arriving. */
  seconds: number;
  speed: number;
  /** It ran out of speed here instead of arriving. */
  stalled?: number;
}

/** Let a part fall or roll along `curve` from `s0` to `s1`, starting at `v0`
 *  mm/s, with `factor` of gravity's pull along the path. Its speed comes from
 *  how far it has dropped, so it's exact however the path winds. */
export function fall(curve: PathCurve, s0: number, s1: number, v0: number, factor: number): Fall {
  // Moving the other way when it's let go: it drops from rest.
  v0 = Math.max(0, v0);
  const way = Math.sign(s1 - s0) || 1;
  const start = curve.at(s0);
  const z0 = start.p[2];
  const ahead = curve.at(s0 + way * Math.min(AHEAD, Math.abs(s1 - s0))).p[2];
  if (v0 < NUDGE && Math.abs(start.dir[2]) < 0.02 && ahead < z0 - 1e-3) v0 = NUDGE;
  const out: Fall = { t: [0], s: [s0], seconds: 0, speed: v0 };
  let s = s0;
  let v = out.speed;
  for (let t = 0; (s1 - s) * way > 1e-9;) {
    const a = -factor * GRAVITY * curve.at(s).dir[2] * way;
    const ds = v * STEP + 0.5 * a * STEP * STEP;
    // Not moving, and nothing pulling it on.
    if (ds < 1e-9 || t > LONGEST_FALL) return { ...out, seconds: t, speed: 0, stalled: s };
    let next = s + way * ds;
    let dt = STEP;
    const over = (next - s1) * way;
    if (over > 0) {
      dt *= 1 - over / ds;
      next = s1;
    }
    const v2 = v0 * v0 + 2 * factor * GRAVITY * (z0 - curve.at(next).p[2]);
    if (v2 <= 0) return { ...out, seconds: t, speed: 0, stalled: s };
    v = Math.sqrt(v2);
    s = next;
    t += dt;
    out.t.push(t);
    out.s.push(s);
    out.seconds = t;
    out.speed = v;
  }
  return out;
}

/** The value at `x` of a table, straight between its rows. */
function lookup(xs: number[], ys: number[], x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  if (x >= xs[hi]) return ys[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return ys[lo] + ((ys[hi] - ys[lo]) * (x - xs[lo])) / Math.max(1e-12, xs[hi] - xs[lo]);
}

const EASED: Record<Exclude<NonNullable<MotionKey["ease"]>, "gravity">, { at: (u: number) => number; end: number }> = {
  linear: { at: (u) => u, end: 1 },
  in: { at: (u) => u * u, end: 2 },
  out: { at: (u) => u * (2 - u), end: 0 },
  inOut: { at: (u) => u * u * (3 - 2 * u), end: 0 },
  hold: { at: () => 0, end: 0 },
};

/** A track worked out: its value at any moment, and when each key really is —
 *  after a gravity stretch that's when the part arrives, and later keys keep
 *  their distance from it. */
export interface PlayedTrack {
  at(t: number): number;
  times: number[];
  /** Which key times came out of a gravity stretch, not from the key. */
  derived: boolean[];
  /** Why it can't play as written, in words. */
  problem?: string;
}

/** Work out a track's keys. `curve` is the path its mate rides (gravity needs
 *  one), and `percent` whether its values are percent of that. */
export function playKeys(keys: MotionKey[], scope: Scope, curve?: PathCurve, percent?: boolean): PlayedTrack {
  if (!keys.length) return { at: () => 0, times: [], derived: [], problem: "It has no keys." };
  const values: number[] = [];
  for (const k of keys) {
    try {
      values.push(evaluateExpression(k.value, scope));
    } catch (e) {
      return {
        at: () => 0,
        times: keys.map((x) => x.t),
        derived: [],
        problem: `"${k.value}": ${(e as Error).message}`,
      };
    }
  }
  const times = [keys[0].t];
  const derived = [false];
  const spans: ((t: number) => number)[] = [];
  let problem: string | undefined;
  let speed = 0; // in the value's units a second, on reaching the last key
  for (let i = 0; i + 1 < keys.length; i++) {
    const [v0, v1] = [values[i], values[i + 1]];
    const start = times[i];
    const gap = Math.max(0, keys[i + 1].t - keys[i].t);
    const ease = keys[i].ease ?? "linear";
    if (ease === "gravity" && curve) {
      const L = curve.length;
      const factor = ROLLS.find((r) => r.roll === (keys[i].roll ?? "solid"))!.factor;
      const [s0, s1] = [toDistance(v0, percent, L), toDistance(v1, percent, L)];
      const way = Math.sign(s1 - s0) || 1;
      const f = fall(curve, s0, s1, toDistance(speed, percent, L) * way, factor);
      spans.push((t) => fromDistance(lookup(f.t, f.s, t - start), percent, L));
      if (f.stalled !== undefined) {
        const where = percent
          ? `${formatValue(fromDistance(f.stalled, percent, L), true)}%`
          : `${formatValue(f.stalled, true)} mm`;
        problem ??= `It stops at ${where}: not enough drop to reach ${keys[i + 1].value}.`;
        times.push(start + Math.max(gap, f.seconds));
        derived.push(false);
        speed = 0;
      } else {
        times.push(start + f.seconds);
        derived.push(true);
        speed = fromDistance(f.speed, percent, L) * way;
      }
      continue;
    }
    if (ease === "gravity") problem ??= "Gravity needs a part on a path.";
    const e = EASED[ease === "gravity" ? "linear" : ease];
    spans.push((t) => v0 + (v1 - v0) * e.at(gap ? Math.min(1, (t - start) / gap) : 1));
    times.push(start + gap);
    derived.push(false);
    speed = gap ? ((v1 - v0) / gap) * e.end : 0;
  }
  const last = keys.length - 1;
  return {
    times,
    derived,
    ...(problem ? { problem } : {}),
    at(t) {
      if (t < times[0]) return values[0];
      if (t >= times[last]) return values[last];
      let i = 0;
      while (i + 1 < last && t >= times[i + 1]) i++;
      return spans[i](t);
    },
  };
}

export const trackKey = (t: { mateId: string; dof: Dof }) => `${t.mateId}:${t.dof}`;

/** A motion worked out against an assembly, ready to ask for any moment. */
export interface PlayedMotion {
  /** Every DOF's value at the motion's own time `t`. */
  drives(t: number): Drive[];
  /** Instances out of sight at `t`. */
  hidden(t: number): Set<string>;
  /** Each track, by trackKey, as it will play. */
  tracks: Map<string, PlayedTrack>;
  /** Tracks that can't play, by trackKey, and why. The rest still do. */
  problems: Map<string, string>;
}

/** Work a motion out. Distances along a path, and gravity's timing on it, are
 *  measured where the assembly stands before the motion starts: `curveOf`. A
 *  part keeps its place between the path's points if the motion stretches it. */
export function playMotion(
  assembly: AssemblyDoc,
  motion: Motion,
  scope: Scope,
  curveOf: (pathId: string) => PathCurve | undefined,
): PlayedMotion {
  const tracks = new Map<string, PlayedTrack>();
  const problems = new Map<string, string>();
  const loops = motion.mode === "loop";
  const delayed = (t: number, by: number) => {
    const at = t - by;
    return loops ? at - motion.seconds * Math.floor(at / motion.seconds) : at;
  };
  const mateOf = (id: string) => assembly.mates.find((m) => m.id === id);
  const seen = new Set<string>();
  const usable: MotionTrack[] = [];
  for (const t of motion.tracks) {
    const key = trackKey(t);
    const mate = mateOf(t.mateId);
    const driver = mate && relationDriving(assembly, mate.id, t.dof);
    const why = !mate
      ? "Its mate was removed."
      : !MATE_DOFS[mate.type].includes(t.dof)
        ? `${mate.name} doesn't move that way.`
        : mate.suppressed
          ? `${mate.name} is suppressed.`
          : driver
            ? `${driver.name} drives it: give the mate that drives it a track instead.`
            : seen.has(key)
              ? "It already has a track."
              : null;
    if (why) {
      problems.set(key, why);
      continue;
    }
    seen.add(key);
    usable.push(t);
  }
  for (const t of usable) {
    if (t.repeat) continue;
    const mate = mateOf(t.mateId)!;
    const curve = mate.pathId ? curveOf(mate.pathId) : undefined;
    const p = playKeys(t.keys, scope, curve, mate.percent);
    tracks.set(trackKey(t), p);
    if (p.problem) problems.set(trackKey(t), p.problem);
  }
  for (const t of usable) {
    if (!t.repeat) continue;
    // Straight from a track with keys: a repeat of a repeat would have its
    // delays to add up, and could go round in a circle.
    const source = motion.tracks.find((x) => !x.repeat && trackKey(x) === trackKey(t.repeat!));
    const p = source && tracks.get(trackKey(source));
    if (!p) {
      problems.set(trackKey(t), "The track it repeats is gone, or repeats another itself.");
      continue;
    }
    // What can't be read can't be repeated either: say so, and drive nothing.
    if (p.problem && !p.derived.length) problems.set(trackKey(t), `The track it repeats can't play: ${p.problem}`);
    const { delay } = t.repeat;
    // The same place on the path, when one mate counts in percent and the
    // other in millimetres.
    const [from, to] = [mateOf(source.mateId)!, mateOf(t.mateId)!];
    const length = (curveOf(to.pathId ?? "") ?? curveOf(from.pathId ?? ""))?.length;
    const inOwnUnit = (v: number) =>
      length && !from.percent !== !to.percent
        ? fromDistance(toDistance(v, from.percent, length), to.percent, length)
        : v;
    tracks.set(trackKey(t), {
      times: p.times.map((x) => x + delay),
      derived: p.derived,
      ...(p.problem ? { problem: p.problem } : {}),
      at: (x) => inOwnUnit(p.at(delayed(x, delay))),
    });
  }

  // When each part shows. A part on a repeating track also repeats when the
  // first one shows, unless it's told otherwise.
  const shows = new Map<string, (t: number) => boolean>();
  for (const v of motion.visibility ?? []) {
    if (!v.keys.length) continue;
    shows.set(v.instanceId, (t) => v.keys.reduce((on, k) => (k.t <= t ? k.visible : on), true));
  }
  const own = new Map(shows);
  for (const t of motion.tracks) {
    if (!t.repeat) continue;
    const [mine, first] = [mateOf(t.mateId)?.b.instanceId, mateOf(t.repeat.mateId)?.b.instanceId];
    const source = first !== undefined && own.get(first);
    const { delay } = t.repeat;
    if (mine && source && !own.has(mine)) {
      // Until its turn comes, it's as the first one is at the start.
      shows.set(mine, (x) => source(loops ? delayed(x, delay) : Math.max(0, x - delay)));
    }
  }

  return {
    tracks,
    problems,
    drives: (t) =>
      usable.flatMap((x) => {
        const p = tracks.get(trackKey(x));
        const path = mateOf(x.mateId)?.pathId;
        const rest = path && curveOf(path)?.stations;
        // Keys that can't be read drive nothing; one that stalls plays till then.
        return p && p.times.length && !(p.problem && p.derived.length === 0)
          ? [{ mateId: x.mateId, dof: x.dof, value: p.at(t), ...(rest ? { rest } : {}) }]
          : [];
      }),
    hidden: (t) => new Set([...shows].filter(([, on]) => !on(t)).map(([id]) => id)),
  };
}

/** The motion's own time, `t` seconds after Play, and whether it has finished. */
export function motionTime(m: Pick<Motion, "seconds" | "mode" | "speed">, t: number): { at: number; done: boolean } {
  const { u, done } = phase(t * (m.speed || 1), m.seconds, m.mode);
  return { at: u * m.seconds, done };
}

/** How long one time through takes to watch: there and back for a bounce. */
export const watchSeconds = (m: Pick<Motion, "seconds" | "mode" | "speed">) =>
  (m.mode === "bounce" ? 2 * m.seconds : m.seconds) / (m.speed || 1);

/** The times, after Play, of the frames of one time through, for an export:
 *  a loop and a bounce stop a frame short of where they start again. */
export function frameTimes(m: Pick<Motion, "seconds" | "mode" | "speed">, fps: number): number[] {
  const total = watchSeconds(m);
  const n = Math.max(2, Math.round(total * fps));
  return Array.from({ length: n }, (_, i) => (i / (m.mode === "once" ? n - 1 : n)) * total);
}

/** Steps a motion: each `at(t)`, the motion's own time, solves the assembly
 *  with every track applied, from the frame before (see animator). */
export function motionAnimator(
  assembly: AssemblyDoc,
  frameOf: FrameOf,
  played: PlayedMotion,
  scope?: Scope,
): { at(t: number): { solution: Solution; hidden: Set<string> } } {
  const cached = cachedFrames(frameOf);
  let seed = assembly;
  return {
    at(t) {
      const solution = solve(seed, cached, scope, { drive: played.drives(t) });
      seed = keepPlacements(seed, solution.placements);
      return { solution, hidden: played.hidden(t) };
    },
  };
}

/** Where a motion can't go on, found before it plays. */
export interface MotionJam {
  /** The motion's own time. */
  t: number;
  mateId: string;
  problem: string;
}

const MOTION_SAMPLES = 72;

/** Try a motion at moments spread over it: the first where a mate that holds
 *  at rest can't, or null. */
export function checkMotion(
  assembly: AssemblyDoc,
  frameOf: FrameOf,
  motion: Pick<Motion, "seconds">,
  played: PlayedMotion,
  scope?: Scope,
): MotionJam | null {
  const cached = cachedFrames(frameOf);
  const atRest = new Set(solve(assembly, cached, scope).problems.keys());
  const run = motionAnimator(assembly, cached, played, scope);
  for (let i = 0; i <= MOTION_SAMPLES; i++) {
    const t = (motion.seconds * i) / MOTION_SAMPLES;
    for (const [mateId, problem] of run.at(t).solution.problems) if (!atRest.has(mateId)) return { t, mateId, problem };
  }
  return null;
}

/** `keys` with one at the moment the playhead is at (`now`), holding `value`.
 *  `times` is when each key plays, which a gravity stretch puts off its own
 *  time: the new one goes where it shows. One already there takes the value. */
export function insertKey(keys: MotionKey[], times: readonly number[] | undefined, now: number, value: string) {
  const plays = (i: number) => times?.[i] ?? keys[i].t;
  // To the hundredth: where a playhead dragged by hand means to be.
  const same = keys.findIndex((_, i) => Math.abs(plays(i) - now) < 0.005);
  if (same >= 0) return keys.map((k, i) => (i === same ? { ...k, value } : k));
  let after = 0;
  while (after < keys.length && plays(after) < now) after++;
  const before = after ? keys[after - 1] : undefined;
  const own = Math.round((now - (before ? plays(after - 1) - before.t : 0)) * 100) / 100;
  // Inside a gravity stretch the next key's own time says nothing of when it
  // plays: keep the new one's between them, so they stay in order.
  const t = Math.min(keys[after]?.t ?? Infinity, Math.max(before?.t ?? 0, own));
  // Splitting a stretch leaves both halves going the way it did.
  const key: MotionKey = { t, value, ...(before?.ease ? { ease: before.ease, roll: before.roll } : {}) };
  return [...keys.slice(0, after), key, ...keys.slice(after)];
}

/** A value to key: rounded as mate values are. */
export const keyValue = (v: number, dof: Dof) => formatValue(v, isRotation(dof));
