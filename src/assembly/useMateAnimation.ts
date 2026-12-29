// The Animate dialog's state and its requestAnimationFrame loop (see
// animate.ts). Frames pose the parts through ViewportApi.poseBodies, as a
// gizmo drag does, so nothing is re-baked and React doesn't re-render per
// frame: only the readout updates, a few times a second. Nothing is written to
// the document; Stop, closing the dialog, or any edit to the assembly puts
// every part back. Pause holds the frame on screen; Resume goes on from it.
//
// It also plays several mates at once (a click on the view's ▶ Animate):
// each on its default sweep and its own clock, after checkTogether has left
// out any that fight the rest.
import { useEffect, useRef, useState } from "react";
import { evaluateVariables } from "../document/document";
import type { ViewportApi } from "../viewport/types";
import {
  animatableDofs,
  animator,
  checkSweep,
  checkTogetherSteps,
  defaultSpec,
  groupAnimator,
  valueAt,
  type AnimateSpec,
  type SweepCheck,
  type TogetherCheck,
} from "./animate";
import {
  EXPORT_FPS,
  exportAnimation,
  exportFrameValues,
  extensionOf,
  groupFrames,
  type ExportFormat,
} from "./exportAnimation";
import { saveBlob } from "../lib/download";
import { multiply } from "./placement";
import { formatValue, invertRigid, isRotation, type Solution } from "./solve";
import type { AssemblyDoc, Dof, Mat4 } from "./types";
import type { FrameOf } from "./path";

/** How often the dialog's live value is refreshed while playing. */
const READOUT_MS = 100;

export interface MateAnimation {
  /** The mate the dialog is open on, or null. */
  mateId: string | null;
  /** Playing several mates at once: the ones asked for, or null. */
  group: string[] | null;
  /** Which of `group` can play together, once worked out. */
  together: TogetherCheck | null;
  spec: AnimateSpec | null;
  playing: boolean;
  /** Paused: the parts hold the frame it stopped on, ready to resume. */
  paused: boolean;
  /** The DOF's value in the frame on screen, while an animation is shown. */
  live: number | null;
  error: string | null;
  /** The sweep tried ahead of playing: locked, jamming, or fine. Null while
   *  it's being worked out. */
  check: SweepCheck | null;
  /** What the check found, in words, and what it rules out. */
  blocked: { text: string; play: boolean; exportable: boolean } | null;
  /** Open the dialog on a mate; `play` starts it as soon as its sweep is
   *  checked (unless the check finds it locked). */
  open(mateId: string, opts?: { play?: boolean }): void;
  /** Play `mateIds` all at once, as soon as it's known which can. */
  openAll(mateIds: string[]): void;
  close(): void;
  setSpec(patch: Partial<AnimateSpec>): void;
  /** Switch the DOF, starting it from its own default sweep. */
  setDof(dof: Dof): void;
  play(): void;
  /** Hold the frame on screen. */
  pause(): void;
  /** Go on from the held frame. */
  resume(): void;
  stop(): void;
  /** An export under way: its format and how far it's got. */
  exporting: { format: ExportFormat; done: number; total: number } | null;
  /** Render one cycle of the animation to a file and download it. */
  exportAs(format: ExportFormat): void;
  cancelExport(): void;
}

export function useMateAnimation({
  assembly,
  solution,
  frameFor,
  viewApi,
}: {
  assembly: AssemblyDoc | null;
  solution: Solution | null;
  frameFor: (a: AssemblyDoc) => FrameOf;
  viewApi: { current: ViewportApi | null };
}): MateAnimation {
  const [mateId, setMateId] = useState<string | null>(null);
  const [group, setGroup] = useState<string[] | null>(null);
  const [together, setTogether] = useState<TogetherCheck | null>(null);
  const [spec, setSpecState] = useState<AnimateSpec | null>(null);
  const [playing, setPlaying] = useState(false);
  const [paused, setPaused] = useState(false);
  // How far into the animation the frame on screen is, in seconds: where
  // Resume picks up.
  const elapsed = useRef(0);
  const [live, setLive] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<SweepCheck | null>(null);
  const raf = useRef<number | null>(null);
  // Opened to play straight away (the view's ▶ Animate): played once the
  // sweep's check is in.
  const playOnCheck = useRef(false);
  const [exporting, setExporting] = useState<MateAnimation["exporting"]>(null);
  const exportAbort = useRef<AbortController | null>(null);
  // Whether parts are posed away from their meshes (playing, or a finished
  // "once" holding its last frame).
  const posed = useRef(false);
  // The motion on screen, kept through a pause so Resume goes on from the
  // frame it held: each frame is solved from the one before, and a fresh
  // motion would solve the resumed frame from the rest pose, which can land a
  // linkage on its other branch. `baked` is where the meshes were.
  const held = useRef<{
    single?: ReturnType<typeof animator>;
    group?: ReturnType<typeof groupAnimator>;
    baked: Solution["placements"];
  } | null>(null);

  const release = () => {
    if (raf.current !== null) cancelAnimationFrame(raf.current);
    raf.current = null;
    if (posed.current) viewApi.current?.poseBodies(null);
    posed.current = false;
    held.current = null;
    elapsed.current = 0;
    setPlaying(false);
    setPaused(false);
    setLive(null);
  };

  // Any edit to the assembly (or switching document) ends the animation: its
  // frames were solved from the assembly as it was.
  useEffect(
    () => () => {
      release();
      exportAbort.current?.abort();
    },
    [assembly], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const specFor = (id: string, dof?: Dof): AnimateSpec | null => {
    const mate = assembly?.mates.find((m) => m.id === id);
    if (!assembly || !mate) return null;
    const dofs = animatableDofs(assembly, mate);
    const d = dof && dofs.includes(dof) ? dof : dofs[0];
    if (!d) return null;
    const current = solution?.values.get(id)?.[d] ?? 0;
    const curve = mate.pathId ? solution?.paths.get(mate.pathId)?.curve : undefined;
    return defaultSpec(mate, d, current, evaluateVariables(assembly.variables).scope, curve);
  };

  const open = (id: string, opts?: { play?: boolean }) => {
    release();
    playOnCheck.current = !!opts?.play;
    setError(null);
    setGroup(null);
    setMateId(id);
    setSpecState(specFor(id));
  };
  const openAll = (ids: string[]) => {
    release();
    playOnCheck.current = true;
    setError(null);
    setMateId(null);
    setSpecState(null);
    setGroup(ids);
  };
  const close = () => {
    playOnCheck.current = false;
    exportAbort.current?.abort();
    release();
    setMateId(null);
    setSpecState(null);
    setGroup(null);
    setError(null);
  };
  const setSpec = (patch: Partial<AnimateSpec>) => setSpecState((s) => (s ? { ...s, ...patch } : s));
  const setDof = (dof: Dof) => {
    if (!mateId) return;
    release();
    setSpecState(specFor(mateId, dof));
  };

  const play = () => {
    release();
    if (group) runGroup(0);
    else run(0);
  };
  const pause = () => {
    if (raf.current === null) return;
    cancelAnimationFrame(raf.current);
    raf.current = null;
    setPlaying(false);
    setPaused(true);
    if (spec) setLive(valueAt(spec, elapsed.current).value);
  };
  const resume = () => {
    if (!paused) return;
    setPaused(false);
    if (group) runGroup(elapsed.current);
    else run(elapsed.current);
  };

  /** The parts posed as `s` places them, each by its motion from where the
   *  viewport's meshes were baked (`baked`). */
  const pose = (s: Solution, baked: Solution["placements"]) => {
    const poses = new Map<string, Mat4>();
    for (const [id, p] of s.placements) {
      const was = baked.get(id);
      if (was) poses.set(id, multiply(p, invertRigid(was)));
    }
    viewApi.current?.poseBodies(poses, undefined, s.paths);
    posed.current = true;
  };

  /** Play every sweep `together` kept, from `from` seconds in. */
  const runGroup = (from: number) => {
    if (!assembly || !solution || !together?.kept.length) return;
    const kept = held.current?.group ? held.current : null;
    const baked = kept?.baked ?? solution.placements;
    const motion = kept?.group ?? groupAnimator(assembly, frameFor(assembly), together.kept);
    held.current = { group: motion, baked };
    const t0 = performance.now() - from * 1000;
    setError(null);
    setPlaying(true);
    const frame = (now: number) => {
      elapsed.current = (now - t0) / 1000;
      const { solution: s, done } = motion.at(elapsed.current);
      const bad = [...s.problems.keys()].filter((id) => !solution.problems.has(id));
      if (bad.length) {
        setError(`Stopped: ${mateName(bad[0])} can't follow.`);
        raf.current = null;
        setPlaying(false);
        return;
      }
      pose(s, baked);
      if (done) {
        raf.current = null;
        setPlaying(false);
        return;
      }
      raf.current = requestAnimationFrame(frame);
    };
    raf.current = requestAnimationFrame(frame);
  };

  /** Play from `from` seconds in, the parts posed frame by frame. */
  const run = (from: number) => {
    if (!assembly || !solution || !spec) return;
    // The viewport's meshes are baked where this solution put them; each frame
    // poses a part by its motion from there.
    const kept = held.current?.single ? held.current : null;
    const baked = kept?.baked ?? solution.placements;
    const motion = kept?.single ?? animator(assembly, frameFor(assembly), spec);
    held.current = { single: motion, baked };
    const t0 = performance.now() - from * 1000;
    let shown = -Infinity;
    setError(null);
    setPlaying(true);
    const frame = (now: number) => {
      elapsed.current = (now - t0) / 1000;
      const { value, done } = valueAt(spec, elapsed.current);
      const s = motion.at(value);
      const bad = [...s.problems.keys()].filter((id) => !solution.problems.has(id));
      if (bad.length) {
        // The sweep went somewhere the mates can't follow: stop there.
        const other = bad.find((id) => id !== spec.mateId);
        setError(
          `Stopped at ${formatSweepValue(value, spec.dof, isPercent(spec.mateId))}: ${other ? mateName(other) : "the mates"} can't follow.`,
        );
        raf.current = null;
        setPlaying(false);
        return;
      }
      pose(s, baked);
      if (done || now - shown >= READOUT_MS) {
        shown = now;
        setLive(value);
      }
      if (done) {
        raf.current = null;
        setPlaying(false);
        return;
      }
      raf.current = requestAnimationFrame(frame);
    };
    raf.current = requestAnimationFrame(frame);
  };

  const exportAs = async (format: ExportFormat) => {
    release();
    const vp = viewApi.current;
    if (!assembly || !solution || !vp || exportAbort.current) return;
    const baked = solution.placements;
    const cycle = group
      ? together?.kept.length && groupFrames(together.kept, EXPORT_FPS[format])
      : spec && { values: exportFrameValues(spec, EXPORT_FPS[format]), once: spec.mode === "once" };
    if (!cycle) return;
    const { values, once } = cycle;
    const frames = frameFor(assembly);
    const all = group && groupAnimator(assembly, frames, together!.kept);
    const one = !all && animator(assembly, frames, spec!);
    const when = (value: number) =>
      one ? formatSweepValue(value, spec!.dof, isPercent(spec!.mateId)) : `${value.toFixed(2)} s`;
    const abort = new AbortController();
    exportAbort.current = abort;
    setError(null);
    setExporting({ format, done: 0, total: values.length });
    try {
      const blob = await exportAnimation({
        format,
        values,
        aspect: vp.frameAspect(),
        once,
        signal: abort.signal,
        draw: (value, ctx) => {
          const s = one ? one.at(value) : (all as ReturnType<typeof groupAnimator>).at(value).solution;
          const bad = [...s.problems.keys()].find((id) => !solution.problems.has(id));
          // A frame the mates can't hold would show parts pulled apart: stop.
          if (bad) throw new Error(`the motion jams at ${when(value)} (${mateName(bad)}).`);
          const poses = new Map<string, Mat4>();
          for (const [id, p] of s.placements) {
            const was = baked.get(id);
            if (was) poses.set(id, multiply(p, invertRigid(was)));
          }
          vp.poseBodies(poses, undefined, s.paths);
          posed.current = true;
          vp.drawFrame(ctx);
        },
        onProgress: (done, total) => setExporting({ format, done, total }),
      });
      const name = one ? `${mateName(spec!.mateId)} ${spec!.dof}` : "All mates";
      saveBlob(blob, `${name}.${extensionOf(blob.type)}`);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError(`Export failed: ${(e as Error).message}`);
    } finally {
      if (exportAbort.current === abort) exportAbort.current = null;
      setExporting(null);
      vp.poseBodies(null);
      posed.current = false;
    }
  };
  const cancelExport = () => exportAbort.current?.abort();

  // Try the sweep whenever it, or the assembly, changes: off the event that
  // changed it, so typing in From/To stays responsive.
  useEffect(() => {
    setCheck(null);
    if (!assembly || !solution || !spec) return;
    const current = solution.values.get(spec.mateId)?.[spec.dof] ?? 0;
    const t = setTimeout(() => setCheck(checkSweep(assembly, frameFor(assembly), spec, current)), 0);
    return () => clearTimeout(t);
  }, [assembly, solution, spec?.mateId, spec?.dof, spec?.from, spec?.to]); // eslint-disable-line react-hooks/exhaustive-deps

  // Which of the group can play together: worked out when it opens, and
  // again if the assembly changes under it (which also stops the playing).
  // Not when only the solution is re-made with the same assembly (a part's
  // mesh arriving, in a viewer): that would drop the list mid-play and leave
  // Resume nothing to go on with. One trial a task, so a big assembly's check
  // doesn't hold the page.
  const hasSolution = solution !== null;
  useEffect(() => {
    setTogether(null);
    if (!assembly || !solution || !group) return;
    const specs = group.map((id) => specFor(id)).filter((s): s is AnimateSpec => s !== null);
    const steps = checkTogetherSteps(assembly, frameFor(assembly), specs);
    let t: ReturnType<typeof setTimeout>;
    const step = () => {
      const r = steps.next();
      if (r.done) setTogether(r.value);
      else t = setTimeout(step, 0);
    };
    t = setTimeout(step, 0);
    return () => clearTimeout(t);
  }, [assembly, hasSolution, group]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!together || !playOnCheck.current) return;
    playOnCheck.current = false;
    if (together.kept.length) play();
  }, [together]); // eslint-disable-line react-hooks/exhaustive-deps

  const isPercent = (id: string) => !!assembly?.mates.find((m) => m.id === id)?.percent;
  const mateName = (id: string) => assembly?.mates.find((m) => m.id === id)?.name ?? "a mate";

  const names = (ids: string[]) =>
    ids.length === 1
      ? mateName(ids[0])
      : `${ids.slice(0, -1).map(mateName).join(", ")} or ${mateName(ids[ids.length - 1])}`;
  const blocked: MateAnimation["blocked"] =
    check?.kind === "locked"
      ? {
          text: check.blockers.length
            ? `Can't animate: ${names(check.blockers)} ${check.blockers.length === 1 ? "holds" : "hold"} this part still. Suppress or delete ${check.blockers.length === 1 ? "it" : "one"}, then try again.`
            : "Can't animate: other mates hold this part still. Suppress one of them, then try again.",
          play: false,
          exportable: false,
        }
      : check?.kind === "jams" && spec
        ? {
            text: `Jams at ${formatSweepValue(check.at, spec.dof, isPercent(spec.mateId))}${check.blocker ? ` (${mateName(check.blocker)} can't follow)` : ""}. Set From and To short of it to export.`,
            play: true,
            exportable: false,
          }
        : null;

  // Opened to play: once the check is in, play, unless it found the mate
  // locked (the dialog then says why).
  useEffect(() => {
    if (!check || !playOnCheck.current) return;
    playOnCheck.current = false;
    if (check.kind !== "locked") play();
  }, [check]); // eslint-disable-line react-hooks/exhaustive-deps

  // Editing the sweep while it plays restarts it with the new one; while it's
  // paused, the held frame was of the old one, so the parts go back.
  useEffect(() => {
    if (raf.current !== null) play();
    else if (paused) release();
  }, [spec]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    mateId,
    group,
    together,
    spec,
    playing,
    paused,
    live,
    error,
    check,
    blocked,
    open,
    openAll,
    close,
    setSpec,
    setDof,
    play,
    pause,
    resume,
    stop: release,
    exporting,
    exportAs: (f) => void exportAs(f),
    cancelExport,
  };
}

/** A sweep value with its unit: 132°, 12.5 mm, or 40% of a path. */
export const formatSweepValue = (v: number, dof: Dof, percent?: boolean) =>
  isRotation(dof) ? `${formatValue(v, true)}°` : `${formatValue(v, false)}${percent ? "%" : " mm"}`;
