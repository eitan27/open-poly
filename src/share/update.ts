// Planning an update of a copy to a newer version of its link (merge.ts does
// each document): which of the copy's documents change and how, which are
// new (a part the owner added), what each side changed, and what both did.
// Pure: the dialog re-plans on every choice; useShareUpdate.ts writes it.
import type { StoredDoc } from "../storage/db";
import { dedupeName } from "../storage/docNames";
import { migrateDocument } from "../document/document";
import type { ParsedBundle } from "./bundle";
import {
  changesBetween,
  groupConflicts,
  mergeVersions,
  same,
  groupOf,
  type Change,
  type ConflictGroup,
  type Side,
  type Version,
} from "./merge";
import type { Origin } from "./origins";

/** A link version, as the update notes name it: "Dec 8, 1:54 PM". */
export const versionDate = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export interface PlannedDoc {
  localId: string;
  sourceId: string;
  root: boolean;
  /** merge: into the copy's document; new: a document the owner added (or
   *  one of the copy's that was deleted here, which comes back). */
  kind: "merge" | "new";
  /** The new version, with ids as in this workspace: the next merge's base. */
  theirs: Version;
  /** What the document becomes. */
  result: Version;
  conflicts: ConflictGroup[];
  /** What the owner changed since the copy's version, and what the copy did. */
  theirChanges: Change[];
  ourChanges: Change[];
  /** `result` differs from the document as it is. */
  changed: boolean;
  /** The name it now has in the owner's terms (Origin.givenName): the
   *  owner's name, as numbered here — or, while the copy keeps a name of its
   *  own, the one it was given before. */
  givenName: string;
  /** Its name was taken by another document, so it got a number: the name it
   *  would have had. */
  wantedName?: string;
}

export interface UpdatePlan {
  docs: PlannedDoc[];
  conflictCount: number;
}

/** The bundle's ids → this workspace's: the copy's documents keep theirs; a
 *  document new in the bundle (or deleted here) gets a fresh id. Made once
 *  per review, so re-planning doesn't hand out new ids. */
export function mapIds(
  group: Origin[],
  parsed: ParsedBundle,
  current: ReadonlyMap<string, StoredDoc>,
  newId: () => string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const o of group) if (current.has(o.docId)) map.set(o.sourceId, o.docId);
  for (const id of parsed.docs.keys()) if (!map.has(id)) map.set(id, newId());
  return map;
}

/** Choices are per document and per thing changed. */
export const choiceKey = (localId: string, group: string) => `${localId}|${group}`;

export function planUpdate(p: {
  group: Origin[];
  parsed: ParsedBundle;
  current: ReadonlyMap<string, StoredDoc>;
  ids: ReadonlyMap<string, string>;
  /** Every document name in the workspace. */
  names: readonly string[];
  choices?: Readonly<Record<string, Side>>;
}): UpdatePlan {
  const { group, parsed, current, ids } = p;
  const bySource = new Map(group.map((o) => [o.sourceId, o]));
  const docs: PlannedDoc[] = [];
  // Names taken by documents this update doesn't rename.
  const taken = [...p.names];
  let conflictCount = 0;
  const order = [parsed.root, ...[...parsed.docs.keys()].filter((id) => id !== parsed.root)];
  for (const sourceId of order) {
    const d = parsed.docs.get(sourceId)!;
    const localId = ids.get(sourceId)!;
    const assembly = d.assembly && {
      ...d.assembly,
      instances: d.assembly.instances.map((inst) => {
        const to = ids.get(inst.source.docId);
        return to ? { ...inst, source: { ...inst.source, docId: to } } : inst;
      }),
    };
    // Brought up to this build's document format, as the copy's own were
    // (and deterministically: share/merge compares the two).
    const theirs: Version = { name: d.name, doc: migrateDocument(d.doc), ...(assembly ? { assembly } : {}) };
    const origin = bySource.get(sourceId);
    const rec = current.get(localId);
    if (!origin || !rec || origin.docId !== localId) {
      const name = dedupeName(theirs.name, taken);
      taken.push(name);
      docs.push({
        localId,
        sourceId,
        root: sourceId === parsed.root,
        kind: "new",
        theirs,
        result: { ...theirs, name },
        conflicts: [],
        theirChanges: [],
        ourChanges: [],
        changed: true,
        givenName: name,
        ...(name !== theirs.name ? { wantedName: theirs.name } : {}),
      });
      continue;
    }
    const ours: Version = { name: rec.name, doc: rec.doc, ...(rec.assembly ? { assembly: rec.assembly } : {}) };
    // Names compare in the owner's terms: a copy still under the name it was
    // given (perhaps numbered here) hasn't been renamed.
    const renamedHere = rec.name !== origin.givenName;
    const oursAsMerged = renamedHere ? ours : { ...ours, name: origin.base.name };
    const merged = mergeVersions(
      origin.base,
      oursAsMerged,
      theirs,
      (c) => p.choices?.[choiceKey(localId, groupOf(c.path))],
    );
    const { conflicts, ...result } = merged;
    if (!renamedHere && result.name === origin.base.name) result.name = rec.name;
    // A new name (the owner's rename) that another document has: numbered.
    let wantedName: string | undefined;
    if (result.name !== ours.name) {
      const others = taken.filter((n) => n !== ours.name);
      const name = dedupeName(result.name, others);
      if (name !== result.name) wantedName = result.name;
      result.name = name;
      taken.push(name);
    }
    const groups = groupConflicts(conflicts, ours, theirs);
    conflictCount += groups.length;
    docs.push({
      localId,
      sourceId,
      root: origin.root,
      kind: "merge",
      theirs,
      result,
      conflicts: groups,
      theirChanges: changesBetween(origin.base, theirs),
      ourChanges: changesBetween(origin.base, ours),
      changed: !same(result, ours),
      // Still the copy's own name: still renamed, so the owner's next rename
      // is a choice again rather than taken.
      givenName: renamedHere && result.name === ours.name ? origin.givenName : result.name,
      ...(wantedName ? { wantedName } : {}),
    });
  }
  return { docs, conflictCount };
}
