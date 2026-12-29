// Motions: saved clips of several mates moving on one clock
// (docs/PATH-MOTION-DESIGN.md §4.4–4.5). This file is the persisted side —
// edits and validation — and timeline.ts plays them.
import type { AssemblyDoc, Dof, Ease, Motion, MotionKey, MotionTrack, MotionVisibility } from "./types";

export const EASES: { ease: Ease; label: string; title: string }[] = [
  { ease: "linear", label: "Steady", title: "At one speed" },
  { ease: "in", label: "Speed up", title: "Starts slowly" },
  { ease: "out", label: "Slow down", title: "Ends slowly" },
  { ease: "inOut", label: "Smooth", title: "Starts and ends slowly" },
  { ease: "hold", label: "Hold", title: "Stays put, then jumps to the next value" },
  {
    ease: "gravity",
    label: "Gravity",
    title:
      "Falls or rolls along the path. How long it takes comes from the drop, so the next key's time is worked out.",
  },
];

/** How much of gravity's pull along the path speeds a part up: part of it goes
 *  into spinning a ball that rolls. */
export const ROLLS: { roll: NonNullable<MotionKey["roll"]>; label: string; title: string; factor: number }[] = [
  { roll: "solid", label: "Solid ball", title: "Rolls: 5/7 of gravity's pull", factor: 5 / 7 },
  { roll: "hollow", label: "Hollow ball", title: "Rolls, like a tennis ball: 3/5 of gravity's pull", factor: 3 / 5 },
  { roll: "slide", label: "Sliding", title: "Slides or falls with no friction: all of gravity's pull", factor: 1 },
];

export const motionsOf = (a: AssemblyDoc): Motion[] => a.motions ?? [];

/** "Motion 2": the lowest number not taken. */
export function nextMotionName(a: AssemblyDoc): string {
  const used = new Set(motionsOf(a).map((m) => m.name));
  for (let n = 1; ; n++) if (!used.has(`Motion ${n}`)) return `Motion ${n}`;
}

function withMotions(a: AssemblyDoc, motions: Motion[]): AssemblyDoc {
  if (motions.length) return { ...a, motions };
  const { motions: _drop, ...rest } = a;
  return rest;
}

/** Add a motion, or replace the one with its id. */
export function putMotion(a: AssemblyDoc, motion: Motion): AssemblyDoc {
  const list = motionsOf(a);
  const tidy = tidyMotion(motion);
  return withMotions(
    a,
    list.some((m) => m.id === motion.id) ? list.map((m) => (m.id === motion.id ? tidy : m)) : [...list, tidy],
  );
}

export function removeMotions(a: AssemblyDoc, ids: string[]): AssemblyDoc {
  return withMotions(
    a,
    motionsOf(a).filter((m) => !ids.includes(m.id)),
  );
}

/** Keys in order of time, and only what's set. */
export function tidyMotion(m: Motion): Motion {
  const byTime = <T extends { t: number }>(keys: T[]) => [...keys].sort((p, q) => p.t - q.t);
  const visibility = (m.visibility ?? []).filter((v) => v.keys.length).map((v) => ({ ...v, keys: byTime(v.keys) }));
  const { visibility: _v, speed, ...rest } = m;
  return {
    ...rest,
    ...(speed && speed !== 1 ? { speed } : {}),
    tracks: m.tracks.map((t) => {
      if (t.repeat) return { mateId: t.mateId, dof: t.dof, keys: [], repeat: t.repeat };
      return {
        mateId: t.mateId,
        dof: t.dof,
        keys: byTime(t.keys).map(({ t: at, value, ease, roll }) => ({
          t: at,
          value,
          ...(ease && ease !== "linear" ? { ease } : {}),
          ...(ease === "gravity" && roll && roll !== "solid" ? { roll } : {}),
        })),
      };
    }),
    ...(visibility.length ? { visibility } : {}),
  };
}

/** `a` with every value `mateId`'s tracks key passed through `convert`: its
 *  mate now counts in another unit. */
export function convertKeys(a: AssemblyDoc, mateId: string, convert: (text: string) => string): AssemblyDoc {
  if (!a.motions) return a;
  const track = (t: MotionTrack): MotionTrack =>
    t.mateId === mateId ? { ...t, keys: t.keys.map((k) => ({ ...k, value: convert(k.value) })) } : t;
  return { ...a, motions: a.motions.map((m) => ({ ...m, tracks: m.tracks.map(track) })) };
}

/** `a` with tracks and visibility of mates and instances that are gone left
 *  out, and tracks that repeated one of them. A motion left with nothing in it
 *  stays: it's the user's to delete. */
export function dropOrphanMotion(a: AssemblyDoc): AssemblyDoc {
  if (!a.motions) return a;
  const mates = new Set(a.mates.map((m) => m.id));
  const instances = new Set(a.instances.map((i) => i.id));
  let changed = false;
  const motions = a.motions.map((m) => {
    const tracks = m.tracks.filter((t) => mates.has(t.mateId) && (!t.repeat || mates.has(t.repeat.mateId)));
    const visibility = m.visibility?.filter((v) => instances.has(v.instanceId));
    if (tracks.length === m.tracks.length && visibility?.length === m.visibility?.length) return m;
    changed = true;
    const { visibility: _v, ...rest } = m;
    return { ...rest, tracks, ...(visibility?.length ? { visibility } : {}) };
  });
  return changed ? { ...a, motions } : a;
}

const EASE_IDS = EASES.map((e) => e.ease);
const ROLL_IDS = ROLLS.map((r) => r.roll);
const DOFS: Dof[] = ["tx", "ty", "tz", "rx", "ry", "rz"];
const time = (t: unknown): t is number => typeof t === "number" && Number.isFinite(t);

const isTrack = (t: Partial<MotionTrack> | null) =>
  !!t &&
  typeof t.mateId === "string" &&
  DOFS.includes(t.dof as Dof) &&
  Array.isArray(t.keys) &&
  t.keys.every(
    (k) =>
      !!k &&
      time(k.t) &&
      typeof k.value === "string" &&
      (k.ease === undefined || EASE_IDS.includes(k.ease)) &&
      (k.roll === undefined || ROLL_IDS.includes(k.roll)),
  ) &&
  (t.repeat === undefined ||
    (typeof t.repeat?.mateId === "string" && DOFS.includes(t.repeat.dof) && time(t.repeat.delay)));

const isVisibility = (v: Partial<MotionVisibility> | null) =>
  !!v &&
  typeof v.instanceId === "string" &&
  Array.isArray(v.keys) &&
  v.keys.every((k) => !!k && time(k.t) && typeof k.visible === "boolean");

/** Whether `raw` is a motion as saved. */
export function isMotion(raw: unknown): raw is Motion {
  const m = raw as Partial<Motion> | null;
  return (
    !!m &&
    typeof m.id === "string" &&
    typeof m.name === "string" &&
    time(m.seconds) &&
    (m.speed === undefined || time(m.speed)) &&
    ["once", "loop", "bounce"].includes(m.mode as string) &&
    Array.isArray(m.tracks) &&
    m.tracks.every(isTrack) &&
    (m.visibility === undefined || (Array.isArray(m.visibility) && m.visibility.every(isVisibility)))
  );
}
