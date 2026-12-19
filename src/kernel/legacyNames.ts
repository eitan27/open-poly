// Names saved when round walls were polygons, read as today's faces.
//
// Until the OCCT 8 upgrade the kernel couldn't boolean a true cylinder, so a
// circle was extruded as 96 flat strips, each with a name of its own
// (`<id>/side0` … `side95`), and documents saved those names in chamfers,
// mates and the rest. A round wall is one face now. Which strips it replaces is
// known exactly from the profile (geom/exactLoops wallsOf) — nothing here is a
// geometric guess — so an old name is simply read as the new one. Documents
// aren't rewritten: the old name goes on resolving, through later edits too.
//
// Pure, so it is unit-tested in Node and shared by the worker and the page.
import type { ResolvedFeature, ResolvedProfile } from "./types";
import { wallsOf } from "../geom/exactLoops";
import { CIRCLE_FACETS } from "../geom/circleFacets";
import { stripNameSuffixes } from "./topoMatch";

/** In one scope (a feature id, or `<id>/p1`), the retired local names
 *  `<prefix><from>` … `<prefix><to>` are the face `wall`. */
export interface LegacyWall {
  prefix: string;
  from: number;
  to: number;
  wall: string;
}
export type LegacyNames = Record<string, LegacyWall[]>;

type RegionProfile = Extract<
  Extract<ResolvedFeature, { type: "extrude" }>["profiles"][number],
  { kind: "sketchRegion" }
>;

/** The name each exact curve's wall takes, and the retired names it answers to. */
export function profileWalls(p: RegionProfile): { outline: string[]; holes: string[][]; retired: LegacyWall[] } | null {
  const { curves, edgeNames } = p;
  if (!curves) return null;
  const w = wallsOf(curves.outline, curves.holes);
  const retired: LegacyWall[] = [];
  const nameLoop = (loop: typeof curves.outline, walls: number[], fixed: (string | null)[] | null | undefined) =>
    loop.map((c, i) => {
      const own = fixed?.[c.first];
      if (!own) return `side${walls[i]}`;
      // A named run (a gear's `bore0` … `bore95`) is retired under its own names.
      const n = fixed!.length;
      for (let k = 0; c.count > 1 && k < c.count; k++) {
        const m = /^(.*?)(\d+)$/.exec(fixed![(c.first + k) % n] ?? "");
        if (!m) continue;
        const num = Number(m[2]);
        const last = retired[retired.length - 1];
        if (last && last.wall === own && last.prefix === m[1] && last.to === num - 1) last.to = num;
        else retired.push({ prefix: m[1], from: num, to: num, wall: own });
      }
      return own;
    });
  const outline = nameLoop(curves.outline, w.outline, edgeNames?.outline);
  const holes = curves.holes.map((h, i) => nameLoop(h, w.holes[i], edgeNames?.holes?.[i]));
  for (const [from, to, wall] of w.retired) retired.push({ prefix: "side", from, to, wall: `side${wall}` });
  return { outline, holes, retired };
}

/** Whether a loft runs through whole circles only, and so has one true round
 *  side. Any other mix of sections is still lofted through their outlines. */
export function isRoundLoft(profiles: readonly ResolvedProfile[]): boolean {
  return profiles.every((p) => p.kind === "sketchRegion" && p.curves?.outline[0].kind === "circle");
}

/** Every retired name in a document, by scope. */
export function legacyNamesOf(features: readonly ResolvedFeature[]): LegacyNames {
  const out: LegacyNames = {};
  const add = (scope: string, walls: LegacyWall[]) => {
    if (walls.length) out[scope] = [...(out[scope] ?? []), ...walls];
  };
  for (const f of features) {
    if (f.type === "extrude") {
      f.profiles.forEach((p, i) => {
        if (p.kind !== "sketchRegion") return;
        const walls = profileWalls(p);
        if (walls) add(f.profiles.length > 1 ? `${f.id}/p${i}` : f.id, walls.retired);
      });
    } else if (f.type === "revolve" && f.profile.kind === "sketchRegion") {
      const walls = profileWalls(f.profile);
      if (walls) add(f.id, walls.retired);
    } else if (f.type === "loft" && isRoundLoft(f.profiles)) {
      add(f.id, [{ prefix: "side", from: 1, to: CIRCLE_FACETS - 1, wall: "side0" }]);
    } else if (f.type === "primitive" && f.kind === "cylinder") {
      // Two strips at each axis took a direction's name, the rest `f0`, `f1`…
      add(f.id, [
        { prefix: "f", from: 1, to: CIRCLE_FACETS, wall: "f0" },
        ...["+x", "-x", "+y", "-y"].map((d) => ({ prefix: d, from: -1, to: -1, wall: "f0" })),
      ]);
    } else if (f.type === "screw" && !f.thread) {
      const walls = f.profile.map((_, i) => ({ prefix: `s${i}/`, from: 0, to: CIRCLE_FACETS - 1, wall: `s${i}` }));
      for (let n = 0; n < f.centers.length; n++) add(f.centers.length > 1 ? `${f.id}/n${n}` : f.id, walls);
    } else if (f.type === "hole") {
      const walls = f.profile.map((_, i) => ({ prefix: `s${i}/`, from: 0, to: CIRCLE_FACETS - 1, wall: `s${i}` }));
      for (let h = 0; h < f.centers.length; h++) add(f.centers.length > 1 ? `${f.id}/h${h}` : f.id, walls);
    }
  }
  return out;
}

/** One face name as it is called today; the same string when nothing retired it. */
function currentFace(legacy: LegacyNames, name: string): string {
  for (let cut = name.lastIndexOf("/"); cut > 0; cut = name.lastIndexOf("/", cut - 1)) {
    const walls = legacy[name.slice(0, cut)];
    if (!walls) continue;
    const local = name.slice(cut + 1);
    for (const w of walls) {
      if (!local.startsWith(w.prefix)) continue;
      // What follows the number: split/pattern/shell suffixes (`#1`, `~p2`, `/in`).
      const m =
        w.from < 0
          ? /^()((?:[#~/].*)?)$/.exec(local.slice(w.prefix.length))
          : /^(\d+)((?:[#~/].*)?)$/.exec(local.slice(w.prefix.length));
      if (!m) continue;
      const n = w.from < 0 ? -1 : Number(m[1]);
      if (n < w.from || n > w.to) continue;
      const now = `${name.slice(0, cut)}/${w.wall}${m[2]}`;
      if (now !== name) return now;
    }
  }
  return name;
}

/** A stored face or edge name as it is called today. `seam`: the edge ran
 *  between two strips of what is now one face, so there is no such edge. */
export function currentName(legacy: LegacyNames, name: string): { name: string; converted: boolean; seam: boolean } {
  const parts = name.split("∩");
  const now = parts.map((p) => currentFace(legacy, p));
  const converted = now.some((p, i) => p !== parts[i]);
  if (!converted) return { name, converted: false, seam: false };
  const seam = now.length === 2 && stripNameSuffixes(now[0]) === stripNameSuffixes(now[1]);
  return { name: now.length > 1 ? [...now].sort().join("∩") : now[0], converted, seam };
}
