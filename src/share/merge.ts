// Bringing a shared document's update into a copy of it (docs/SHARING-PLAN.md):
// a three-way merge of the version the copy was made from (`base`), the copy
// as it is now (`ours`) and the owner's new version (`theirs`).
//
// Documents are JSON, and every list that matters (timeline steps, variables,
// instances, mates, relations) holds objects with ids, so the merge is
// structural rather than textual:
//   - changed on one side only → that side's value;
//   - changed on both, the same way → that value;
//   - changed on both, differently → a CONFLICT, settled by `choose` (default:
//     keep ours, so nothing of the user's is lost without a choice);
//   - a list of objects with ids is merged item by item, by id, keeping new
//     items where their side put them;
//   - a sketch is one unit: its solver moves every point when one dimension
//     changes, so merging two sketches point by point would make nonsense.
// Names that collide once both sides' additions are in one list are numbered
// (features, instances, mates, relations) or, for a variable, which formulas
// name, become a conflict: only one of two variables named `width` can stay.
//
// Pure code, Node-tested.
import { PLANES, type SketchPlaneId } from "../document/planes";
import type { Document } from "../document/types";
import type { AssemblyDoc } from "../assembly/types";

export type Side = "ours" | "theirs";

/** A path into the document: object keys, and `#<id>` for an item of a list
 *  of objects with ids. */
export type Path = readonly string[];

export interface Conflict {
  path: Path;
  base: unknown;
  ours: unknown;
  theirs: unknown;
}

interface Opts {
  atomic: (path: Path, values: unknown[]) => boolean;
  /** Paths whose conflicts settle silently to ours (derived values). */
  quiet: (path: Path) => boolean;
  choose: (c: Conflict) => Side | undefined;
  conflicts: Conflict[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Deep equality of JSON values, key order ignored. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
  }
  return false;
}

const keyed = (v: unknown): v is { id: string }[] => {
  if (v === undefined) return true;
  if (!Array.isArray(v)) return false;
  const ids = new Set<string>();
  for (const x of v) {
    if (!isObj(x) || typeof x.id !== "string" || ids.has(x.id)) return false;
    ids.add(x.id);
  }
  return true;
};

function merge(b: unknown, o: unknown, t: unknown, path: Path, opts: Opts): unknown {
  if (same(o, t)) return o;
  if (same(b, o)) return t;
  if (same(b, t)) return o;
  if (!opts.atomic(path, [b, o, t])) {
    // A list one side doesn't have is an empty one (an assembly drops an
    // empty `relations`): merged item by item, not asked about whole.
    const list = (v: unknown): v is { id: string }[] | undefined => v === undefined || Array.isArray(v);
    if ((Array.isArray(o) || Array.isArray(t)) && list(o) && list(t) && keyed(b) && keyed(o) && keyed(t)) {
      const [ol, tl] = [o ?? [], t ?? []];
      if (ol.length || tl.length) return mergeList((b as { id: string }[] | undefined) ?? [], ol, tl, path, opts);
    }
    if (isObj(o) && isObj(t) && (b === undefined || isObj(b))) {
      const base = (b ?? {}) as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of new Set([...Object.keys(o), ...Object.keys(t), ...Object.keys(base)])) {
        const v = merge(base[k], o[k], t[k], [...path, k], opts);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
  }
  if (opts.quiet(path)) return o;
  const c: Conflict = { path, base: b, ours: o, theirs: t };
  opts.conflicts.push(c);
  return (opts.choose(c) ?? "ours") === "ours" ? o : t;
}

/** The ids of `list` that are also in `among`, in `list`'s order. */
const common = (list: string[], among: Set<string>) => list.filter((id) => among.has(id));

function mergeList(
  b: { id: string }[],
  o: { id: string }[],
  t: { id: string }[],
  path: Path,
  opts: Opts,
): { id: string }[] {
  const bm = new Map(b.map((x) => [x.id, x]));
  const om = new Map(o.map((x) => [x.id, x]));
  const tm = new Map(t.map((x) => [x.id, x]));
  const merged = new Map<string, { id: string }>();
  for (const id of new Set([...om.keys(), ...tm.keys(), ...bm.keys()])) {
    const v = merge(bm.get(id), om.get(id), tm.get(id), [...path, `#${id}`], opts);
    if (v !== undefined) merged.set(id, v as { id: string });
  }
  // Order: theirs, unless ours reordered what was there before (then ours).
  const B = b.map((x) => x.id);
  const O = o.map((x) => x.id);
  const T = t.map((x) => x.id);
  const oursReordered = !same(common(O, new Set(B)), common(B, new Set(O)));
  const [primary, other] = oursReordered ? [O, T] : [T, O];
  const order = primary.filter((id) => merged.has(id));
  // What only the other side has goes after the item before it there.
  for (let i = 0; i < other.length; i++) {
    const id = other[i];
    if (!merged.has(id) || order.includes(id)) continue;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = order.indexOf(other[j]);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    order.splice(at, 0, id);
  }
  // Kept in neither list's order (changed on one side, gone from the other
  // and kept by a choice): at the end.
  for (const id of merged.keys()) if (!order.includes(id)) order.push(id);
  return order.map((id) => merged.get(id)!);
}

/** "Fillet 3" → "Fillet 4", "Bracket <1>" → "Bracket <2>", "Plate" →
 *  "Plate 2": the first such name not in `taken`. */
export function freshName(name: string, taken: ReadonlySet<string>): string {
  const angle = /^(.*)<(\d+)>$/.exec(name);
  const num = /^(.*\D)(\d+)$/.exec(name);
  const [stem, start, fmt] = angle
    ? [angle[1], Number(angle[2]), (s: string, n: number) => `${s}<${n}>`]
    : num
      ? [num[1], Number(num[2]), (s: string, n: number) => `${s}${n}`]
      : [`${name} `, 1, (s: string, n: number) => `${s}${n}`];
  for (let n = start + 1; ; n++) {
    const candidate = fmt(stem, n);
    if (!taken.has(candidate)) return candidate;
  }
}

/** Items the merge brought in from theirs alone whose name another item of the
 *  merged list already has get the next free name. */
function numberClashes<T extends { id: string; name: string }>(merged: T[], base: T[], ours: T[]): T[] {
  const mine = new Set([...base, ...ours].map((x) => x.id));
  const taken = new Set(merged.filter((x) => mine.has(x.id)).map((x) => x.name));
  return merged.map((x) => {
    if (mine.has(x.id)) return x;
    const name = taken.has(x.name) ? freshName(x.name, taken) : x.name;
    taken.add(name);
    return name === x.name ? x : { ...x, name };
  });
}

/** Two variables that would share a name once merged (formulas name them,
 *  so it would be ambiguous): both sides added one called `width`, or one
 *  side renamed a variable to a name the other just gave one. A conflict on
 *  the name, at `<list>/name:<name>`. The side that loses gives the name up:
 *  its variable goes back to the name it had there, or, if it's new, goes. */
function settleVariableClashes(
  merged: { id: string; name: string }[],
  ours: { id: string; name: string }[],
  theirs: { id: string; name: string }[],
  path: Path,
  opts: Opts,
): { id: string; name: string }[] {
  const nameIn = (list: { id: string; name: string }[], id: string) => list.find((v) => v.id === id)?.name;
  let out = merged;
  const names = [...new Set(merged.map((v) => v.name))];
  for (const name of names) {
    const same = out.filter((v) => v.name === name);
    if (same.length < 2) continue;
    // The one the copy calls this, and another the owner calls this.
    const o = same.find((v) => nameIn(ours, v.id) === name);
    const t = same.find((v) => v !== o && nameIn(theirs, v.id) === name);
    if (!o || !t) continue; // a clash one side already had: not this merge's
    const c: Conflict = { path: [...path, `name:${name}`], base: undefined, ours: o, theirs: t };
    opts.conflicts.push(c);
    const [loser, from] = (opts.choose(c) ?? "ours") === "ours" ? [t, ours] : [o, theirs];
    const before = nameIn(from, loser.id);
    out =
      before && before !== name
        ? out.map((v) => (v.id === loser.id ? { ...v, name: before } : v))
        : out.filter((v) => v.id !== loser.id);
  }
  return out;
}

/** The side of a record a merge reads: what a copy stores, and a bundle holds. */
export interface Version {
  name: string;
  doc: Document;
  assembly?: AssemblyDoc;
}

export interface MergeResult extends Version {
  conflicts: Conflict[];
}

const ATOMIC_FEATURES = new Set(["sketch"]);

const atomic = (path: Path, values: unknown[]) =>
  // A sketch (a timeline step of type sketch) merges as a whole.
  (path.length === 3 &&
    path[1] === "features" &&
    values.some((v) => isObj(v) && typeof v.type === "string" && ATOMIC_FEATURES.has(v.type))) ||
  // So does a plane's background image: one side's picture at the size the
  // other calibrated for a different one would be wrong.
  (path.length === 3 && path[1] === "datumImages") ||
  (path.length === 4 && path[1] === "features" && path[3] === "image");

/** An instance's placement is re-solved from its mates on load: two different
 *  solved placements aren't worth asking about. */
const quiet = (path: Path) => path[0] === "assembly" && path[1] === "instances" && path[3] === "transform";

/** Merge one document's three versions. `choose` settles each conflict
 *  (omitted or undefined: ours); the conflicts are listed either way. */
export function mergeVersions(
  base: Version,
  ours: Version,
  theirs: Version,
  choose: (c: Conflict) => Side | undefined = () => undefined,
): MergeResult {
  const opts: Opts = { atomic, quiet, choose, conflicts: [] };
  const name = merge(base.name, ours.name, theirs.name, ["name"], opts) as string;

  const strip = (d: Document) => {
    const { rollbackIndex: _r, ...rest } = d;
    return rest;
  };
  const doc = merge(strip(base.doc), strip(ours.doc), strip(theirs.doc), ["doc"], opts) as Omit<
    Document,
    "rollbackIndex"
  >;
  doc.features = numberClashes(doc.features ?? [], base.doc.features, ours.doc.features);
  doc.variables = settleVariableClashes(
    doc.variables ?? [],
    ours.doc.variables,
    theirs.doc.variables,
    ["doc", "variables"],
    opts,
  ) as Document["variables"];

  // Rolled back in the copy: stay rolled back before the same step.
  const ri = ours.doc.rollbackIndex;
  const before = ri < ours.doc.features.length ? ours.doc.features[ri]?.id : undefined;
  const at = before ? doc.features.findIndex((f) => f.id === before) : -1;
  const merged: Document = { ...doc, rollbackIndex: at >= 0 ? at : doc.features.length } as Document;

  let assembly: AssemblyDoc | undefined;
  if (ours.assembly || theirs.assembly) {
    const empty: AssemblyDoc = { instances: [], mates: [], variables: [] };
    // A copy: merge can hand back ours or theirs itself, which mustn't change.
    const a = {
      ...(merge(
        base.assembly ?? empty,
        ours.assembly ?? empty,
        theirs.assembly ?? empty,
        ["assembly"],
        opts,
      ) as AssemblyDoc),
    };
    const b = base.assembly ?? empty;
    const o = ours.assembly ?? empty;
    a.instances = numberClashes(a.instances ?? [], b.instances, o.instances);
    a.mates = numberClashes(a.mates ?? [], b.mates, o.mates);
    if (a.relations) a.relations = numberClashes(a.relations, b.relations ?? [], o.relations ?? []);
    a.variables = settleVariableClashes(
      a.variables ?? [],
      o.variables,
      (theirs.assembly ?? empty).variables,
      ["assembly", "variables"],
      opts,
    ) as AssemblyDoc["variables"];
    assembly = a;
  }

  return { name, doc: merged, ...(assembly ? { assembly } : {}), conflicts: opts.conflicts };
}

// --- Saying what changed, for the review dialog -----------------------------

/** The thing a path is in: one timeline step, one variable, one instance… —
 *  what the review dialog shows a row for, and lets you choose for. */
export function groupOf(path: Path): string {
  return path[0] === "name" ? "name" : path.slice(0, 3).join("/");
}

export interface Change {
  group: string;
  label: string;
  kind: "added" | "removed" | "changed";
}

const LIST_LABEL: Record<string, string> = {
  features: "",
  variables: "Variable",
  instances: "Instance",
  mates: "Mate",
  relations: "Relation",
};

function labelOf(group: string, ...versions: (Version | undefined)[]): string {
  if (group === "name") return "Document name";
  const [where, list, key] = group.split("/");
  if (list === "parts") return "Part appearance";
  if (list === "datumImages") return key ? `${PLANES[key as SketchPlaneId]?.label ?? key} plane image` : "Plane images";
  if (key?.startsWith("name:")) return `Variable “${key.slice(5)}”`;
  const id = key?.slice(1);
  for (const v of versions) {
    const src = (where === "assembly" ? v?.assembly : v?.doc) as unknown as Record<string, unknown> | undefined;
    const item = (src?.[list] as { id: string; name?: string }[] | undefined)?.find((x) => x.id === id);
    if (item?.name) return LIST_LABEL[list] ? `${LIST_LABEL[list]} “${item.name}”` : item.name;
  }
  return list ?? group;
}

/** What `to` changed from `from`, one entry per thing changed. */
export function changesBetween(from: Version, to: Version): Change[] {
  const out: Change[] = [];
  if (from.name !== to.name) out.push({ group: "name", label: "Document name", kind: "changed" });
  const lists: [string, "doc" | "assembly", string][] = [
    ["features", "doc", "doc/features"],
    ["variables", "doc", "doc/variables"],
    ["instances", "assembly", "assembly/instances"],
    ["mates", "assembly", "assembly/mates"],
    ["relations", "assembly", "assembly/relations"],
    ["variables", "assembly", "assembly/variables"],
  ];
  for (const [list, where, prefix] of lists) {
    const a = ((from[where] as unknown as Record<string, unknown> | undefined)?.[list] ?? []) as { id: string }[];
    const b = ((to[where] as unknown as Record<string, unknown> | undefined)?.[list] ?? []) as { id: string }[];
    const am = new Map(a.map((x) => [x.id, x]));
    const bm = new Map(b.map((x) => [x.id, x]));
    for (const [id, x] of bm) {
      const was = am.get(id);
      const group = `${prefix}/#${id}`;
      if (!was) out.push({ group, label: labelOf(group, to), kind: "added" });
      else if (!same(was, x)) {
        // A placement the solver moved isn't a change anyone made.
        const strip = (v: unknown) => (where === "assembly" && isObj(v) ? { ...v, transform: undefined } : v);
        if (!same(strip(was), strip(x))) out.push({ group, label: labelOf(group, to), kind: "changed" });
      }
    }
    for (const id of am.keys()) {
      if (!bm.has(id)) {
        const group = `${prefix}/#${id}`;
        out.push({ group, label: labelOf(group, from), kind: "removed" });
      }
    }
  }
  if (!same(from.doc.parts ?? {}, to.doc.parts ?? {})) {
    out.push({ group: "doc/parts", label: "Part appearance", kind: "changed" });
  }
  for (const id of Object.keys(PLANES) as SketchPlaneId[]) {
    const [was, is] = [from.doc.datumImages?.[id], to.doc.datumImages?.[id]];
    if (same(was, is)) continue;
    const group = `doc/datumImages/${id}`;
    out.push({ group, label: labelOf(group), kind: !was ? "added" : !is ? "removed" : "changed" });
  }
  return out;
}

/** One row of the review dialog: a thing both sides changed differently. */
export interface ConflictGroup {
  group: string;
  label: string;
  /** What differs, e.g. "radius: 3 (yours) / 5 (theirs)", or how it differs
   *  ("you deleted it; they changed it"). */
  details: string[];
  conflicts: Conflict[];
}

const short = (v: unknown): string | null => {
  if (typeof v === "string") return v.length > 24 ? null : `“${v}”`;
  if (typeof v === "number") return String(Math.round(v * 1e4) / 1e4);
  if (typeof v === "boolean") return v ? "on" : "off";
  return null;
};

export function groupConflicts(conflicts: Conflict[], ours: Version, theirs: Version): ConflictGroup[] {
  const groups = new Map<string, ConflictGroup>();
  for (const c of conflicts) {
    const group = groupOf(c.path);
    let g = groups.get(group);
    if (!g) {
      g = { group, label: labelOf(group, ours, theirs), details: [], conflicts: [] };
      groups.set(group, g);
    }
    g.conflicts.push(c);
    const whole = c.path.length <= 3 || group === "name";
    if (whole && c.ours === undefined) g.details.push("You deleted it; the owner changed it.");
    else if (whole && c.theirs === undefined) g.details.push("The owner deleted it; you changed it.");
    else if (group.includes("/name:")) g.details.push("Yours and the owner's would have the same name.");
    else {
      const field =
        c.path
          .slice(3)
          .filter((s) => !s.startsWith("#") && s !== "params")
          .join(" ") || (group === "name" ? "" : "it");
      const [o, t] = [short(c.ours), short(c.theirs)];
      g.details.push(
        o !== null && t !== null
          ? `${field ? `${field}: ` : ""}${o} (yours) / ${t} (owner's)`
          : `${field === "it" ? "Changed" : `${field}: changed`} by both`,
      );
    }
  }
  return [...groups.values()];
}
