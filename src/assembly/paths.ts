// Pure edits to an assembly's paths, as assembly.ts and relations.ts are for
// its instances, mates and relations.
import { dropOrphanRelations } from "./relations";
import { dropOrphanMotion } from "./motions";
import { fromDistance, toDistance } from "./path";
import { formatValue } from "./solve";
import type { AssemblyDoc, AssemblyPath, PathCurveRef, PathWaypoint } from "./types";

export const pathsOf = (a: AssemblyDoc): AssemblyPath[] => a.paths ?? [];

/** "Path 2": the lowest number not taken. */
export function nextPathName(a: AssemblyDoc): string {
  const used = new Set(pathsOf(a).map((p) => p.name));
  for (let n = 1; ; n++) if (!used.has(`Path ${n}`)) return `Path ${n}`;
}

export function addPath(a: AssemblyDoc, path: AssemblyPath): AssemblyDoc {
  return { ...a, paths: [...pathsOf(a), path] };
}

/** Replace one path (matched by id). Unknown ids leave the assembly as it is. */
export function updatePath(a: AssemblyDoc, path: AssemblyPath): AssemblyDoc {
  if (!pathsOf(a).some((p) => p.id === path.id)) return a;
  return { ...a, paths: pathsOf(a).map((p) => (p.id === path.id ? path : p)) };
}

/** Every path hidden: how a share link's viewer starts (share/boot.ts). */
export function hidePaths(a: AssemblyDoc): AssemblyDoc {
  return a.paths?.length ? { ...a, paths: a.paths.map((p) => ({ ...p, hidden: true })) } : a;
}

/** Remove paths, the mates on them, and what used those mates. */
export function removePaths(a: AssemblyDoc, ids: string[]): AssemblyDoc {
  const drop = new Set(ids);
  const paths = pathsOf(a).filter((p) => !drop.has(p.id));
  const { paths: _paths, ...rest } = a;
  return dropOrphanMotion(
    dropOrphanRelations({
      ...rest,
      mates: a.mates.filter((m) => !(m.type === "path" && drop.has(m.pathId ?? ""))),
      ...(paths.length ? { paths } : {}),
    }),
  );
}

/** A path mate's value as text, from millimetres to percent of its path's
 *  `length` or back. An expression is left as it's written. */
export const inUnit = (text: string, from: boolean | undefined, to: boolean | undefined, length: number): string =>
  text.trim() && Number.isFinite(Number(text)) && !from !== !to
    ? formatValue(fromDistance(toDistance(Number(text), from, length), to, length), false)
    : text;

/** A waypoint with what's off left out, so a saved path says only what's set. */
export function tidyWaypoint(w: PathWaypoint): PathWaypoint {
  const { reverse, smooth, tension, curve, ...rest } = w;
  return {
    ...rest,
    ...(smooth ? { smooth: true } : reverse ? { reverse: true } : {}),
    ...(tension?.trim() && Number(tension) !== 1 ? { tension } : {}),
    ...(curve ? { curve } : {}),
  };
}

const isCurveRef = (c: PathCurveRef | undefined) =>
  c === undefined ||
  (c?.kind === "edge" && typeof c.name === "string") ||
  (c?.kind === "sketch" && typeof c.sketchId === "string" && typeof c.entityId === "string");

/** Whether `raw` is a path as saved. */
export function isPath(raw: unknown): raw is AssemblyPath {
  const p = raw as Partial<AssemblyPath> | null;
  return (
    !!p &&
    typeof p.id === "string" &&
    typeof p.name === "string" &&
    Array.isArray(p.waypoints) &&
    p.waypoints.every(
      (w) =>
        !!w &&
        typeof w.instanceId === "string" &&
        typeof w.ref?.name === "string" &&
        typeof w.anchor === "string" &&
        isCurveRef(w.curve),
    )
  );
}
