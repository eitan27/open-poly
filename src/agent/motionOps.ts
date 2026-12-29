// The agent's path and motion ops, as assemblyOps.ts is for the rest of an
// assembly: pure functions from the open assembly to the one to commit, or why
// not. A path made here is the one the Path dialog would make from the same
// clicks.
import { keepSolved } from "../assembly/assembly";
import { connectorRefByName, type ConnectorShape } from "../assembly/frames";
import { motionsOf, nextMotionName, putMotion } from "../assembly/motions";
import { curveMiddle, edgeCurveRef } from "../assembly/partCurves";
import { waypointHeading, type FrameOf, type PathCurve } from "../assembly/path";
import { addPath, nextPathName, pathsOf, tidyWaypoint, updatePath } from "../assembly/paths";
import { multiply, type Vec3 } from "../assembly/placement";
import { MATE_DOFS } from "../assembly/solve";
import { checkMotion, playMotion, trackKey } from "../assembly/timeline";
import type {
  AssemblyDoc,
  AssemblyPath,
  Mat4,
  Motion,
  MotionTrack,
  PathCurveRef,
  PathWaypoint,
} from "../assembly/types";
import { evaluateVariables } from "../document/document";
import { connectorOf, fail, partOf, type Planned } from "./assemblyOps";
import type { AssemblyAgentState } from "./assemblySummary";
import type { MotionTrackSpec, Operation, WaypointSpec } from "./operations";

const baseOf = (state: AssemblyAgentState) =>
  state.solution ? keepSolved(state.assembly, state.solution) : state.assembly;

/** The curve a stretch follows, by name, with the fingerprint a pick stores. */
function curveOf(
  state: AssemblyAgentState,
  instanceId: string,
  follow: NonNullable<WaypointSpec["follow"]>,
  n: number,
): Planned<PathCurveRef> {
  const part = partOf(state, instanceId);
  if (!part) return fail(`Point ${n}: its part isn't loaded.`);
  if ("edge" in follow) {
    const g = part.mesh.edges.edgeGroups?.find((e) => e.name === follow.edge);
    return (g && edgeCurveRef(part.mesh, g.edgeId)) ?? fail(`Point ${n}: no edge "${follow.edge}" on its part.`);
  }
  const c = part.curves?.().find((x) => x.sketchId === follow.sketchId && x.entityIds.includes(follow.entityId));
  if (!c)
    return fail(
      `Point ${n}: its part's document has no curve ${follow.sketchId}/${follow.entityId} — a line, arc or spline of one of its sketches.`,
    );
  return { kind: "sketch", ...follow, center: curveMiddle(c.cubics) };
}

function waypointsOf(state: AssemblyAgentState, specs: WaypointSpec[], frameOf: FrameOf): Planned<PathWaypoint[]> {
  const out: { w: PathWaypoint; shape: ConnectorShape["kind"]; at: Mat4 | null; auto: boolean }[] = [];
  for (const [i, spec] of specs.entries()) {
    const c = connectorOf(state, spec, `point ${i + 1}`, false);
    if ("error" in c) return c;
    // Its shape again, for which way through: connectorOf has checked it's there.
    const mesh = partOf(state, spec.instanceId)!.mesh;
    const by =
      spec.face !== undefined
        ? { face: spec.face }
        : spec.edge !== undefined
          ? { edge: spec.edge }
          : { vertex: spec.vertex! };
    const found = connectorRefByName(mesh, by);
    const shape = typeof found === "string" ? "point" : found.shape.kind;
    const f = frameOf(c);
    const place = state.solution?.placements.get(c.instanceId);
    const at = typeof f === "string" || !place ? null : multiply(place, f);
    let curve: PathCurveRef | undefined;
    if (spec.follow) {
      const r = curveOf(state, spec.instanceId, spec.follow, i + 1);
      if ("error" in r) return r;
      curve = r;
    }
    out.push({
      w: { ...c, ...(spec.tension !== undefined ? { tension: spec.tension } : {}), ...(curve ? { curve } : {}) },
      shape,
      at,
      auto: spec.heading === undefined,
    });
  }
  const posOf = (m: Mat4 | null | undefined): Vec3 | null => (m ? [m[12], m[13], m[14]] : null);
  return out.map((p, i) => {
    const h = specs[i].heading;
    let way: Pick<PathWaypoint, "smooth" | "reverse"> =
      h === "smooth" ? { smooth: true } : h === "reverse" ? { reverse: true } : {};
    if (p.auto) {
      way = waypointHeading(p.shape, p.at, posOf(out[i - 1]?.at));
      // The first leads to the second, having none to face away from.
      const next = posOf(out[1]?.at);
      if (i === 0 && !way.smooth && p.at && next) way = { reverse: !waypointHeading(p.shape, p.at, next).reverse };
    }
    return tidyWaypoint({ ...p.w, ...way });
  });
}

export function planAddPath(
  state: AssemblyAgentState,
  op: Extract<Operation, { op: "addPath" }>,
  genId: () => string,
  frameOf: FrameOf,
): Planned<{ assembly: AssemblyDoc; id: string }> {
  const waypoints = waypointsOf(state, op.waypoints, frameOf);
  if ("error" in waypoints) return waypoints;
  const id = genId();
  const base = baseOf(state);
  const path: AssemblyPath = {
    id,
    name: op.name ?? nextPathName(base),
    waypoints,
    ...(op.closed ? { closed: true } : {}),
  };
  return { assembly: addPath(base, path), id };
}

export function planEditPath(
  state: AssemblyAgentState,
  op: Extract<Operation, { op: "editPath" }>,
  frameOf: FrameOf,
): Planned<AssemblyDoc> {
  const base = baseOf(state);
  const old = pathsOf(base).find((p) => p.id === op.pathId);
  if (!old) return fail(`No path "${op.pathId}" — ids are in get_scene_summary's paths.`);
  const waypoints = op.waypoints ? waypointsOf(state, op.waypoints, frameOf) : old.waypoints;
  if ("error" in waypoints) return waypoints;
  const { closed: _c, hidden: _h, ...rest } = old;
  return updatePath(base, {
    ...rest,
    name: op.name ?? old.name,
    waypoints,
    ...((op.closed ?? old.closed) ? { closed: true } : {}),
    ...((op.hidden ?? old.hidden) ? { hidden: true } : {}),
  });
}

/** Tracks as saved, or what's wrong with one. */
function tracksOf(a: AssemblyDoc, specs: MotionTrackSpec[]): Planned<MotionTrack[]> {
  const seen = new Set<string>();
  for (const t of specs) {
    const mate = a.mates.find((m) => m.id === t.mateId);
    if (!mate) return fail(`No mate "${t.mateId}" — ids are in get_scene_summary's mates.`);
    if (!MATE_DOFS[mate.type].includes(t.dof))
      return fail(
        `${mate.name} is ${mate.type}: it leaves ${MATE_DOFS[mate.type].join(", ") || "nothing"} free, not ${t.dof}.`,
      );
    if (seen.has(trackKey(t))) return fail(`${mate.name}'s ${t.dof} has two tracks: put the keys in one.`);
    seen.add(trackKey(t));
    if (!!t.repeat === !!t.keys?.length) return fail(`${mate.name}'s ${t.dof} needs either keys or repeat.`);
    if (t.keys?.some((k) => k.ease === "gravity") && mate.type !== "path")
      return fail(`Gravity is only for a path mate's distance along its path; ${mate.name} is ${mate.type}.`);
    if (t.repeat && !specs.some((x) => x.keys?.length && trackKey(x) === trackKey(t.repeat!)))
      return fail(`${mate.name}'s ${t.dof} repeats a track that isn't here, or has no keys of its own.`);
  }
  return specs.map((t) => ({
    mateId: t.mateId,
    dof: t.dof,
    keys: t.keys ?? [],
    ...(t.repeat ? { repeat: t.repeat } : {}),
  }));
}

const unknownInstance = (a: AssemblyDoc, visibility: Motion["visibility"]) =>
  visibility?.find((v) => !a.instances.some((i) => i.id === v.instanceId))?.instanceId;

export function planAddMotion(
  state: AssemblyAgentState,
  op: Extract<Operation, { op: "addMotion" }>,
  genId: () => string,
): Planned<{ assembly: AssemblyDoc; id: string }> {
  const base = baseOf(state);
  const tracks = tracksOf(base, op.tracks);
  if ("error" in tracks) return tracks;
  const gone = unknownInstance(base, op.visibility);
  if (gone) return fail(`No instance "${gone}" — ids are in get_scene_summary's instances.`);
  const id = genId();
  return {
    id,
    assembly: putMotion(base, {
      id,
      name: op.name ?? nextMotionName(base),
      seconds: op.seconds,
      mode: op.mode ?? "loop",
      ...(op.speed ? { speed: op.speed } : {}),
      tracks,
      ...(op.visibility ? { visibility: op.visibility } : {}),
    }),
  };
}

export function planEditMotion(
  state: AssemblyAgentState,
  op: Extract<Operation, { op: "editMotion" }>,
): Planned<AssemblyDoc> {
  const base = baseOf(state);
  const old = motionsOf(base).find((m) => m.id === op.motionId);
  if (!old) return fail(`No motion "${op.motionId}" — ids are in get_scene_summary's motions.`);
  const tracks = op.tracks ? tracksOf(base, op.tracks) : old.tracks;
  if ("error" in tracks) return tracks;
  const gone = unknownInstance(base, op.visibility);
  if (gone) return fail(`No instance "${gone}" — ids are in get_scene_summary's instances.`);
  return putMotion(base, {
    ...old,
    name: op.name ?? old.name,
    seconds: op.seconds ?? old.seconds,
    mode: op.mode ?? old.mode,
    speed: op.speed ?? old.speed,
    tracks,
    visibility: op.visibility ?? old.visibility,
  });
}

/** A motion worked out against the open assembly. */
export function playedIn(state: AssemblyAgentState, motion: Motion) {
  const scope = evaluateVariables(state.assembly.variables).scope;
  const curves = (id: string): PathCurve | undefined => state.solution?.paths.get(id)?.curve;
  return { scope, played: playMotion(state.assembly, motion, scope, curves) };
}

/** What a motion just saved comes to, for the op's note: tracks that can't
 *  play, when gravity puts each key, and where it jams. */
export function motionNote(state: AssemblyAgentState, motionId: string, frameOf: FrameOf): string | undefined {
  const motion = motionsOf(state.assembly).find((m) => m.id === motionId);
  if (!motion) return undefined;
  const { scope, played } = playedIn(state, motion);
  const nameOf = (mateId: string) => state.assembly.mates.find((m) => m.id === mateId)?.name ?? mateId;
  const notes: string[] = [];
  for (const t of motion.tracks) {
    const p = played.tracks.get(trackKey(t));
    const problem = played.problems.get(trackKey(t));
    if (problem) notes.push(`${nameOf(t.mateId)} ${t.dof}: ${problem}`);
    if (!t.repeat && p?.derived.some(Boolean)) {
      notes.push(
        `${nameOf(t.mateId)} ${t.dof}: gravity puts its keys at ${p.times.map((x) => `${x.toFixed(2)} s`).join(", ")}.`,
      );
      if (p.times.at(-1)! > motion.seconds + 1e-6)
        notes.push(`${nameOf(t.mateId)} is still going when the motion ends at ${motion.seconds} s: make it longer.`);
    }
  }
  const jam = checkMotion(state.assembly, frameOf, motion, played, scope);
  if (jam) notes.push(`It jams at ${jam.t.toFixed(2)} s: ${nameOf(jam.mateId)}: ${jam.problem}`);
  return notes.length ? notes.join(" ") : undefined;
}
