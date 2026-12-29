// The Path dialog's session (PathDialog.tsx): a new path or one being edited,
// as a draft. The draft itself lives in the workspace, which hands it to
// useMates, so the view shows the path — and whatever rides it — as it would
// be; this hook reads the clicks that make its points, and draws every path.
import { useMemo, useState } from "react";
import type { Selection } from "../selection/types";
import type { GhostMesh } from "../viewport/types";
import { anchorsOf } from "./frames";
import { connectorGlyph, pathFollower, pathGlyph } from "./glyph";
import { curveMiddle, edgeCurveRef } from "./partCurves";
import { waypointHeading, type Cubic, type PathCurve } from "./path";
import { addPath, nextPathName, pathsOf, removePaths, tidyWaypoint, updatePath } from "./paths";
import { multiply, type Vec3 } from "./placement";
import type { PathDialogProps } from "./PathDialog";
import type { AssemblyDoc, AssemblyPath, Mat4, PathCurveRef, PathWaypoint } from "./types";
import type { useMates } from "./useMates";

const pathGhost = (id: string, curve: PathCurve, size: number): GhostMesh => ({
  mesh: pathGlyph(curve, size),
  variant: "path",
  follow: pathFollower(id, curve, size),
});

export interface PathSession {
  draft: AssemblyPath;
  /** The path was there before the dialog opened. */
  editing: boolean;
  /** What the next click in the view gives: a point to add ("add"), another
   *  place for a point, or the edge the stretch from a point follows. */
  armed: "add" | { point: number } | { curve: number } | null;
  /** The point whose settings show. */
  selected: number | null;
  message: string | null;
}

/** Curves offered for one stretch: the nearest ones. */
const MOST_CURVES = 12;

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

export function usePaths({
  assembly,
  mates,
  session,
  setSession,
  genId,
  onMade,
}: {
  assembly: AssemblyDoc | null;
  mates: ReturnType<typeof useMates>;
  session: PathSession | null;
  setSession: React.Dispatch<React.SetStateAction<PathSession | null>>;
  genId: () => string;
  /** The dialog closed: with the new path's id, or null if it was cancelled. */
  onMade: (pathId: string | null) => void;
}) {
  const { solution, display } = mates;
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const openNew = () => {
    if (!assembly) return;
    setSession({
      draft: { id: genId(), name: nextPathName(assembly), waypoints: [] },
      editing: false,
      armed: "add",
      selected: null,
      message: null,
    });
  };
  const openEdit = (id: string) => {
    const draft = assembly && pathsOf(assembly).find((p) => p.id === id);
    if (draft) setSession({ draft, editing: true, armed: null, selected: null, message: null });
  };
  const close = () => setSession(null);

  /** A point's connector in the world, or null while it can't be found. */
  const worldOf = (a: AssemblyDoc, w: PathWaypoint): Mat4 | null => {
    const f = mates.frameFor(a)(w);
    const place = solution?.placements.get(w.instanceId);
    return typeof f === "string" || !place ? null : multiply(place, f);
  };
  const at = (m: Mat4): Vec3 => [m[12], m[13], m[14]];
  const facing = (m: Mat4): Vec3 => [m[8], m[9], m[10]];

  /** Any edit to the draft. A curve only holds between two points of one part,
   *  so one left without its other end goes. */
  const edit = (fn: (p: AssemblyPath) => AssemblyPath, more: Partial<PathSession> = {}) =>
    setSession((s) => {
      if (!s) return s;
      const draft = fn(s.draft);
      const n = draft.waypoints.length;
      const waypoints = draft.waypoints.map((w, i) => {
        const next = draft.waypoints[i + 1] ?? (draft.closed && n > 1 ? draft.waypoints[0] : undefined);
        if (!w.curve || next?.instanceId === w.instanceId) return w;
        const { curve: _curve, ...rest } = w;
        return rest;
      });
      return { ...s, draft: { ...draft, waypoints }, message: null, ...more };
    });
  const editPoint = (i: number, change: Partial<PathWaypoint>) =>
    edit((p) => ({
      ...p,
      waypoints: p.waypoints.map((w, k) => (k === i ? tidyWaypoint({ ...w, ...change }) : w)),
    }));

  /** A click in the view. True if the dialog used it. */
  const pick = (picked: Selection | null): boolean => {
    if (!session || !assembly) return false;
    const { armed, draft } = session;
    if (armed === null || !picked) return true;
    if (picked.kind !== "face" && picked.kind !== "edge" && picked.kind !== "vertex") return true;
    if (typeof armed === "object" && "curve" in armed) {
      const w = draft.waypoints[armed.curve];
      const mesh = mates.partMesh(assembly, picked.featureId);
      const ref = picked.kind === "edge" && mesh ? edgeCurveRef(mesh, picked.edgeId) : null;
      if (picked.featureId !== w.instanceId || !ref)
        setSession({ ...session, message: "Pick an edge of the part both points are on." });
      else {
        editPoint(armed.curve, { curve: ref });
        setSession((s) => s && { ...s, armed: null });
      }
      return true;
    }
    const c = mates.connectorAt(assembly, picked);
    if (!c) {
      setSession({
        ...session,
        message: "A path can't go through that. Pick a flat face, a round wall, a ball, an edge or a vertex.",
      });
      return true;
    }
    const w: PathWaypoint = { instanceId: picked.featureId, ref: c.ref, anchor: "center" };
    const i = armed === "add" ? draft.waypoints.length : armed.point;
    const before = draft.waypoints[i - 1];
    const from = before ? worldOf(assembly, before) : null;
    const here = worldOf(assembly, w);
    const point = { ...w, ...waypointHeading(c.shape.kind, here, from && at(from)) };
    const waypoints = [...draft.waypoints];
    if (armed === "add") waypoints.push(point);
    else {
      const { tension } = waypoints[i];
      waypoints[i] = { ...point, ...(tension ? { tension } : {}) };
    }
    // The first point had nothing to face away from: it leads to the second.
    if (armed === "add" && i === 1 && from && here && !before.smooth)
      waypoints[0] = tidyWaypoint({ ...before, reverse: dot(facing(from), sub(at(here), at(from))) < -1e-9 });
    edit((p) => ({ ...p, waypoints }), { armed: armed === "add" ? "add" : null });
    return true;
  };

  const problem = session ? solution?.paths.get(session.draft.id)?.problem : undefined;
  const confirm = () => {
    if (!session || !assembly || problem || session.draft.waypoints.length < 2) return;
    const { draft, editing } = session;
    // One that was there may have been undone meanwhile: it's kept, not lost.
    const there = pathsOf(assembly).some((p) => p.id === draft.id);
    mates.commit(there ? updatePath(assembly, draft) : addPath(assembly, draft));
    setSession(null);
    onMade(editing ? null : draft.id);
  };
  const cancel = () => {
    setSession(null);
    onMade(null);
  };

  /** What the panel changes of the path open in the dialog, the draft takes
   *  too: Done would put the old back otherwise. */
  const patchOpen = (id: string, fn: (p: AssemblyPath) => AssemblyPath) =>
    setSession((s) => (s?.draft.id === id ? { ...s, draft: fn(s.draft) } : s));

  /** What the stretch from point `i` can follow: the curves of the part both
   *  its ends are on, nearest first. Null when they're on different parts. */
  const curvesFor = (i: number): { label: string; ref: PathCurveRef }[] | null => {
    if (!session || !display) return null;
    const { waypoints, closed } = session.draft;
    const w = waypoints[i];
    const next = waypoints[i + 1] ?? (closed && waypoints.length > 1 ? waypoints[0] : undefined);
    if (!next || next.instanceId !== w.instanceId) return null;
    const part = mates.partOf(display, w.instanceId);
    const frameOf = mates.frameFor(display);
    const ends = [w, next].map((x) => frameOf(x)).filter((f): f is Mat4 => typeof f !== "string");
    const away = (cubics: Cubic[]) =>
      ends.reduce((sum, f) => sum + Math.min(...cubics.flatMap((c) => c.map((p) => Math.hypot(...sub(p, at(f)))))), 0);
    return (part?.curves?.() ?? [])
      .map((c) => ({ c, d: away(c.cubics) }))
      .sort((x, y) => x.d - y.d)
      .slice(0, MOST_CURVES)
      .map(({ c }) => ({
        label: c.label,
        ref: {
          kind: "sketch" as const,
          sketchId: c.sketchId,
          entityId: c.entityIds[0],
          center: curveMiddle(c.cubics),
        },
      }));
  };

  /** What the next click is for once the points are renumbered by `to` (null:
   *  gone). A stretch waiting for its edge stops: it runs to another point now. */
  const armedAfter = (to: (i: number) => number | null): PathSession["armed"] => {
    const armed = session?.armed ?? null;
    if (armed === null || armed === "add") return armed;
    const point = "point" in armed ? to(armed.point) : null;
    return point === null ? null : { point };
  };

  const partName = (id: string) => display?.instances.find((x) => x.id === id)?.name ?? "?";
  const dialog: PathDialogProps | null =
    session && display
      ? {
          editing: session.editing,
          name: session.draft.name,
          onName: (name) => edit((p) => ({ ...p, name })),
          points: session.draft.waypoints.map((w, i) => {
            const shape = mates.shapeOf(display, w);
            const selected = session.selected === i;
            const curves = selected ? curvesFor(i) : null;
            const named = curves?.find(
              (c) => c.ref.sketchId === w.curve?.sketchId && c.ref.entityId === w.curve?.entityId,
            );
            return {
              label: `${partName(w.instanceId)} · ${shape ? mates.shapeWord(shape) : w.ref.kind}`,
              selected,
              repicking:
                typeof session.armed === "object" &&
                !!session.armed &&
                "point" in session.armed &&
                session.armed.point === i,
              heading: w.smooth ? "smooth" : w.reverse ? "reverse" : "along",
              // Nothing about a point says which way through it.
              canHead: shape?.kind !== "point",
              anchors: shape ? anchorsOf(shape) : ["center"],
              anchor: w.anchor,
              offset: w.offset ?? {},
              tension: w.tension ?? "",
              curve: curves && {
                label: !w.curve ? null : w.curve.kind === "edge" ? "An edge" : (named?.label ?? "A sketch curve"),
                choices: curves,
                picking: typeof session.armed === "object" && !!session.armed && "curve" in session.armed,
                onChoose: (curve) => editPoint(i, { curve }),
                onPickEdge: () => setSession({ ...session, armed: { curve: i }, message: null }),
              },
              onSelect: () =>
                setSession({
                  ...session,
                  selected: selected ? null : i,
                  // Editing a point: clicks stop adding more.
                  armed: null,
                  message: null,
                }),
              onRepick: () => setSession({ ...session, armed: { point: i }, message: null }),
              onHeading: (h) => editPoint(i, { smooth: h === "smooth", reverse: h === "reverse" }),
              onAnchor: (anchor) => editPoint(i, { anchor }),
              onOffset: (axis, text) => {
                const offset = { ...w.offset, [axis]: text };
                if (!text.trim()) delete offset[axis];
                editPoint(i, { offset: Object.keys(offset).length ? offset : undefined });
              },
              onTension: (tension) => editPoint(i, { tension: tension.trim() ? tension : undefined }),
              onMove: (by) => {
                const to = i + by;
                if (to < 0 || to >= session.draft.waypoints.length) return;
                edit(
                  (p) => {
                    const waypoints = [...p.waypoints];
                    [waypoints[i], waypoints[to]] = [waypoints[to], waypoints[i]];
                    return { ...p, waypoints };
                  },
                  // A point waiting for its new place keeps waiting.
                  { selected: to, armed: armedAfter((k) => (k === i ? to : k === to ? i : k)) },
                );
              },
              onRemove: () =>
                edit((p) => ({ ...p, waypoints: p.waypoints.filter((_, k) => k !== i) }), {
                  selected: null,
                  armed: armedAfter((k) => (k === i ? null : k > i ? k - 1 : k)),
                }),
            };
          }),
          adding: session.armed === "add",
          onAdd: () =>
            setSession({ ...session, armed: session.armed === "add" ? null : "add", selected: null, message: null }),
          closed: !!session.draft.closed,
          onClosed: (closed) =>
            edit((p) => {
              const { closed: _closed, ...rest } = p;
              return closed ? { ...rest, closed: true } : rest;
            }),
          length: solution?.paths.get(session.draft.id)?.curve?.length ?? null,
          // Until there are two points, what's missing is plain to see.
          message: session.message ?? (session.draft.waypoints.length >= 2 ? (problem ?? null) : null),
          canConfirm: session.draft.waypoints.length >= 2 && !problem,
          onConfirm: confirm,
          onCancel: cancel,
        }
      : null;

  /** Every path that shows, and the points of the one being edited or pointed
   *  at in the panel. */
  const ghosts = useMemo<GhostMesh[]>(() => {
    if (!display || !solution) return [];
    const active = session?.draft.id ?? hoveredId;
    return pathsOf(display).flatMap((p) => {
      // Pointing at a hidden path's row doesn't bring it out: the pointer is
      // still there just after its eye was clicked.
      if (p.hidden && p.id !== session?.draft.id) return [];
      const curve = solution.paths.get(p.id)?.curve;
      const out: GhostMesh[] = curve ? [pathGhost(p.id, curve, mates.glyphSize)] : [];
      if (p.id === active)
        for (const w of p.waypoints) {
          const m = worldOf(display, w);
          if (m) out.push({ mesh: connectorGlyph(headed(m, w), mates.glyphSize * 0.6), variant: "fill" });
        }
      return out;
    });
    // worldOf reads what display and solution were worked out from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [display, solution, session?.draft.id, hoveredId, mates.glyphSize]);
  /** For a motion that shows its paths: they follow the parts they go through,
   *  without the points, which wouldn't. */
  const playGhosts = useMemo<GhostMesh[]>(() => {
    if (!display || !solution) return [];
    return pathsOf(display).flatMap((p) => {
      const curve = solution.paths.get(p.id)?.curve;
      return !p.hidden && curve ? [pathGhost(p.id, curve, mates.glyphSize)] : [];
    });
  }, [display, solution, mates.glyphSize]);

  return {
    dialog,
    ghosts,
    playGhosts,
    pick,
    openNew,
    openEdit,
    close,
    editingId: session?.draft.id ?? null,
    hover: setHoveredId,
    remove: (id: string) => {
      if (!assembly) return;
      if (session?.draft.id === id) cancel();
      mates.commit(removePaths(assembly, [id]));
    },
    /** `coalesceKey` merges a run of keystrokes into one undo step. */
    rename: (id: string, name: string) => {
      const p = assembly && pathsOf(assembly).find((x) => x.id === id);
      if (!p) return;
      patchOpen(id, (d) => ({ ...d, name }));
      mates.commit(updatePath(assembly, { ...p, name }), `asm-path-name:${id}`);
    },
    /** `assembly` with a path shown or hidden, for the caller to keep. */
    toggled: (id: string): AssemblyDoc | null => {
      const p = assembly && pathsOf(assembly).find((x) => x.id === id);
      if (!p) return null;
      const flip = ({ hidden: _hidden, ...rest }: AssemblyPath): AssemblyPath =>
        p.hidden ? rest : { ...rest, hidden: true };
      patchOpen(id, flip);
      return updatePath(assembly, flip(p));
    },
  };
}

/** A waypoint's marker, facing the way the path goes through it. */
function headed(m: Mat4, w: PathWaypoint): Mat4 {
  if (!w.reverse || w.smooth) return m;
  // Half a turn about X.
  return multiply(m, [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1]);
}
