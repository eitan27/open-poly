// The Motion dialog's state, and playing a motion (timeline.ts) in the view.
// Like the Animate dialog it poses the parts through ViewportApi.poseBodies,
// frame by frame, without touching where the assembly keeps them. Unlike it,
// the motion is part of the document: each edit here is saved as it's made,
// one undo step at a time, and the view goes on showing the moment the
// playhead is at.
import { useEffect, useMemo, useRef, useState } from "react";
import { evaluateVariables } from "../document/document";
import { saveBlob } from "../lib/download";
import type { ViewportApi } from "../viewport/types";
import { animatableDofs, defaultSpec } from "./animate";
import { EXPORT_FPS, exportAnimation, extensionOf, type ExportFormat } from "./exportAnimation";
import { motionsOf, nextMotionName, putMotion, removeMotions } from "./motions";
import type { FrameOf } from "./path";
import { multiply } from "./placement";
import { invertRigid, type Solution } from "./solve";
import {
  checkMotion,
  frameTimes,
  insertKey,
  keyValue,
  motionAnimator,
  motionTime,
  playMotion,
  trackKey,
  type MotionJam,
  type PlayedMotion,
} from "./timeline";
import type { AssemblyDoc, Dof, Mat4, Motion, MotionTrack } from "./types";

const READOUT_MS = 50;

export interface MotionPlayer {
  motion: Motion | null;
  played: PlayedMotion | null;
  /** The playhead, in the motion's own time. */
  time: number;
  playing: boolean;
  error: string | null;
  /** Where a mate can't follow, found ahead of playing. Null: nowhere, or
   *  still being worked out (`checking`). */
  jam: MotionJam | null;
  checking: boolean;
  /** Each DOF's value where the playhead is. */
  values: Solution["values"] | null;
  open(id: string, opts?: { play?: boolean }): void;
  openNew(): void;
  close(): void;
  play(): void;
  pause(): void;
  /** Move the playhead, and the parts with it. */
  seek(t: number): void;
  /** Change the motion. Runs sharing `coalesce` make one undo step. */
  edit(fn: (m: Motion) => Motion, coalesce?: string): void;
  /** Key a DOF where the playhead is, at the value it has there. */
  addKey(track: { mateId: string; dof: Dof }): void;
  addTrack(mateId: string, dof: Dof): void;
  remove(id: string): void;
  rename(id: string, name: string): void;
  /** Whether the dialog is folded to its title and buttons: opened to watch
   *  (`play`) it is, opened to edit it isn't. */
  folded: boolean;
  setFolded(on: boolean): void;
  /** Draw the paths while the dialog is open, and in what's exported. Not
   *  saved: off again on the next page load. */
  showPaths: boolean;
  setShowPaths(on: boolean): void;
  exporting: { format: ExportFormat; done: number; total: number } | null;
  exportAs(format: ExportFormat): void;
  cancelExport(): void;
}

export function useMotions({
  assembly,
  setAssembly,
  solution,
  frameFor,
  viewApi,
  genId,
}: {
  assembly: AssemblyDoc | null;
  setAssembly: (a: AssemblyDoc, coalesceKey?: string) => void;
  solution: Solution | null;
  frameFor: (a: AssemblyDoc) => FrameOf;
  viewApi: { current: ViewportApi | null };
  genId: () => string;
}): MotionPlayer {
  const [openId, setOpenId] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jam, setJam] = useState<MotionJam | null>(null);
  const [checking, setChecking] = useState(false);
  const [values, setValues] = useState<Solution["values"] | null>(null);
  const [folded, setFolded] = useState(false);
  const [showPaths, setShowPaths] = useState(false);
  const [exporting, setExporting] = useState<MotionPlayer["exporting"]>(null);
  const exportAbort = useRef<AbortController | null>(null);
  const raf = useRef<number | null>(null);
  /** Seconds since Play, for the frame on screen. */
  const elapsed = useRef(0);
  const playSoon = useRef(false);

  const motion = (assembly && openId && motionsOf(assembly).find((m) => m.id === openId)) || null;
  const scope = useMemo(() => evaluateVariables(assembly?.variables ?? []).scope, [assembly?.variables]);
  // What the motion plays against: the assembly but for its motions, so an
  // edit to a key doesn't count as one to the mechanism.
  const ready = !!assembly && !!solution;
  const played = useMemo(
    () =>
      assembly && motion && solution
        ? playMotion(assembly, motion, scope, (id) => solution.paths.get(id)?.curve)
        : null,
    [assembly, motion, solution, scope],
  );

  // The animator carries each frame's pose into the next, so it lives as long
  // as what it was made from does.
  const runner = useRef<{ of: PlayedMotion; at: ReturnType<typeof motionAnimator>["at"] } | null>(null);
  const latest = useRef({ assembly, solution, motion, played, frameFor, scope });
  latest.current = { assembly, solution, motion, played, frameFor, scope };

  /** Pose the parts as `run` has them at the motion's time `t`, from where
   *  their meshes are baked (`baked`). */
  const pose = (run: ReturnType<typeof motionAnimator>, baked: Solution, t: number) => {
    const { solution: s, hidden } = run.at(t);
    const poses = new Map<string, Mat4>();
    for (const [id, p] of s.placements) {
      const was = baked.placements.get(id);
      if (was) poses.set(id, multiply(p, invertRigid(was)));
    }
    viewApi.current?.poseBodies(poses, hidden, s.paths);
    return { solution: s, bad: [...s.problems.keys()].find((id) => !baked.problems.has(id)) ?? null };
  };
  /** The same for the motion as it now is. `bad`: the mate that can't follow
   *  there, if one can't. */
  const poseAt = (t: number): { solution: Solution; bad: string | null } | null => {
    const { assembly, solution, played, frameFor, scope } = latest.current;
    if (!assembly || !solution || !played) return null;
    if (runner.current?.of !== played)
      runner.current = { of: played, at: motionAnimator(assembly, frameFor(assembly), played, scope).at };
    return pose(runner.current, solution, t);
  };
  const show = (t: number) => {
    const r = poseAt(t);
    setTime(t);
    if (r) setValues(r.solution.values);
    return r;
  };

  const halt = () => {
    playSoon.current = false;
    if (raf.current !== null) cancelAnimationFrame(raf.current);
    raf.current = null;
    setPlaying(false);
  };
  const close = () => {
    exportAbort.current?.abort();
    halt();
    runner.current = null;
    if (openId) viewApi.current?.poseBodies(null);
    setOpenId(null);
    setError(null);
    setJam(null);
    setValues(null);
    elapsed.current = 0;
    setTime(0);
  };
  const open = (id: string, opts?: { play?: boolean }) => {
    halt();
    runner.current = null;
    // Playing from the click: the first frame waits only for the check.
    playSoon.current = !!opts?.play;
    setPlaying(!!opts?.play);
    setFolded(!!opts?.play);
    elapsed.current = 0;
    setTime(0);
    setError(null);
    setOpenId(id);
  };

  const mateName = (id: string) => latest.current.assembly?.mates.find((m) => m.id === id)?.name ?? "a mate";

  const play = () => {
    const { motion } = latest.current;
    if (!motion || exportAbort.current) return halt();
    halt();
    setError(null);
    // Played to the end: from the start again.
    if (motionTime(motion, elapsed.current).done) elapsed.current = 0;
    let t0 = performance.now() - elapsed.current * 1000;
    let speed = motion.speed || 1;
    let shown = -Infinity;
    setPlaying(true);
    const frame = (now: number) => {
      const { motion } = latest.current;
      if (!motion) return halt();
      // Changing the speed goes on from the same moment.
      if ((motion.speed || 1) !== speed) {
        elapsed.current *= speed / (motion.speed || 1);
        speed = motion.speed || 1;
        t0 = now - elapsed.current * 1000;
      }
      elapsed.current = Math.max(0, (now - t0) / 1000);
      const { at, done } = motionTime(motion, elapsed.current);
      const r = poseAt(at);
      if (!r || r.bad) {
        if (r) setError(`Stopped at ${at.toFixed(2)} s: ${mateName(r.bad!)} can't follow.`);
        if (r) setValues(r.solution.values);
        setTime(at);
        return halt();
      }
      if (done || now - shown >= READOUT_MS) {
        shown = now;
        setTime(at);
        setValues(r.solution.values);
      }
      if (done) return halt();
      raf.current = requestAnimationFrame(frame);
    };
    raf.current = requestAnimationFrame(frame);
  };
  const seek = (t: number) => {
    const { motion } = latest.current;
    if (!motion) return;
    halt();
    setError(null);
    const at = Math.min(motion.seconds, Math.max(0, t));
    elapsed.current = at / (motion.speed || 1);
    show(at);
  };

  // Whatever changed — a key, a mate, where a part's mesh now is — show the
  // moment the playhead is at as it now is. While playing, the next frame does.
  useEffect(() => {
    if (!played || raf.current !== null || exportAbort.current) return;
    const at = Math.min(latest.current.motion!.seconds, time);
    const s = setTimeout(() => {
      if (raf.current === null && !exportAbort.current) show(at);
    }, 0);
    return () => clearTimeout(s);
    // `time` is where to show, not a reason to.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [played]);

  // Try it ahead of playing, off the event that changed it.
  useEffect(() => {
    setJam(null);
    if (!played) return;
    setChecking(true);
    const t = setTimeout(() => {
      const { assembly, motion, frameFor, scope } = latest.current;
      if (assembly && motion) setJam(checkMotion(assembly, frameFor(assembly), motion, played, scope));
      setChecking(false);
      if (playSoon.current) {
        playSoon.current = false;
        play();
      }
    }, 150);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [played]);

  // The motion went (undone, deleted, or another document opened).
  useEffect(() => {
    if (openId && (!assembly || !motion)) close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assembly, motion]);
  useEffect(
    () => () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
      exportAbort.current?.abort();
    },
    [],
  );

  const edit = (fn: (m: Motion) => Motion, coalesce?: string) => {
    const { assembly, motion } = latest.current;
    if (assembly && motion) setAssembly(putMotion(assembly, fn(motion)), coalesce && `motion:${motion.id}:${coalesce}`);
  };
  const openNew = () => {
    if (!assembly) return;
    const id = genId();
    setAssembly(putMotion(assembly, { id, name: nextMotionName(assembly), seconds: 4, mode: "loop", tracks: [] }));
    open(id);
  };

  /** The value a DOF has where the playhead is: what a new key starts from. */
  const valueNow = (mateId: string, dof: Dof) =>
    keyValue(values?.get(mateId)?.[dof] ?? solution?.values.get(mateId)?.[dof] ?? 0, dof);
  const addKey = ({ mateId, dof }: { mateId: string; dof: Dof }) => {
    const key = trackKey({ mateId, dof });
    const value = valueNow(mateId, dof);
    const times = played?.tracks.get(key)?.times;
    edit((m) => ({
      ...m,
      tracks: m.tracks.map((x): MotionTrack =>
        trackKey(x) === key ? { ...x, keys: insertKey(x.keys, times, time, value) } : x,
      ),
    }));
  };
  const addTrack = (mateId: string, dof: Dof) => {
    const mate = assembly?.mates.find((m) => m.id === mateId);
    if (!assembly || !mate) return;
    // The sweep Animate would start with, over the whole motion: something to
    // see at once, and to change.
    const { from, to } = defaultSpec(
      mate,
      dof,
      solution?.values.get(mateId)?.[dof] ?? 0,
      evaluateVariables(assembly.variables).scope,
      solution?.paths.get(mate.pathId ?? "")?.curve,
    );
    edit((m) => ({
      ...m,
      tracks: [
        ...m.tracks,
        {
          mateId,
          dof,
          keys: [
            { t: 0, value: keyValue(from, dof) },
            { t: m.seconds, value: keyValue(to, dof) },
          ],
        },
      ],
    }));
  };

  const exportAs = async (format: ExportFormat) => {
    const vp = viewApi.current;
    const { assembly, solution, motion, played, frameFor, scope } = latest.current;
    if (!vp || !assembly || !solution || !motion || !played || exportAbort.current) return;
    halt();
    // The motion as it is now, to the last frame: an edit made meanwhile is for
    // the next export.
    const run = motionAnimator(assembly, frameFor(assembly), played, scope);
    const values = frameTimes(motion, EXPORT_FPS[format]);
    const abort = new AbortController();
    exportAbort.current = abort;
    setError(null);
    setExporting({ format, done: 0, total: values.length });
    runner.current = null;
    try {
      const blob = await exportAnimation({
        format,
        values,
        aspect: vp.frameAspect(),
        once: motion.mode === "once",
        signal: abort.signal,
        draw: (t, ctx) => {
          const { at } = motionTime(motion, t);
          const r = pose(run, solution, at);
          if (r.bad) throw new Error(`the motion jams at ${at.toFixed(2)} s (${mateName(r.bad)}).`);
          vp.drawFrame(ctx);
        },
        onProgress: (done, total) => setExporting({ format, done, total }),
      });
      saveBlob(blob, `${motion.name}.${extensionOf(blob.type)}`);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError(`Export failed: ${(e as Error).message}`);
    } finally {
      exportAbort.current = null;
      setExporting(null);
      runner.current = null;
      if (latest.current.motion) poseAt(motionTime(motion, elapsed.current).at);
      else vp.poseBodies(null);
    }
  };

  return {
    motion,
    played: ready ? played : null,
    time,
    playing,
    error,
    jam,
    checking,
    values,
    open,
    openNew,
    close,
    play,
    pause: halt,
    seek,
    edit,
    addKey,
    addTrack,
    remove: (id) => {
      if (openId === id) close();
      if (assembly) setAssembly(removeMotions(assembly, [id]));
    },
    rename: (id, name) => {
      const m = assembly && motionsOf(assembly).find((x) => x.id === id);
      if (m) setAssembly(putMotion(assembly, { ...m, name }), `asm-motion-name:${id}`);
    },
    folded,
    setFolded,
    showPaths,
    setShowPaths,
    exporting,
    exportAs: (f) => void exportAs(f),
    cancelExport: () => exportAbort.current?.abort(),
  };
}

/** Every DOF a motion could drive: those a mate leaves free and no relation
 *  works out from another. */
export const drivableDofs = (a: AssemblyDoc) =>
  a.mates.filter((m) => !m.suppressed).flatMap((m) => animatableDofs(a, m).map((dof) => ({ mate: m, dof })));
