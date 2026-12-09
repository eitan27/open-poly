// Before an update is applied (ShareUpdateDialog): does the merged result
// still build? Every part document the update changes is built as it would
// become, and as it is now, so only what the update would BREAK is reported
// (a step already failing in the copy isn't news). An assembly is checked
// for instances whose part an updated document no longer makes.
// The build itself is the app's kernel, passed in; this is the comparing.
import type { Document } from "../document/types";
import type { StoredDoc } from "../storage/db";
import type { UpdatePlan } from "./update";

export interface BuildOutcome {
  /** The parts (bodies) built, by part id (`<featureId>` or `<featureId>#<n>`). */
  built: ReadonlySet<string>;
  /** The steps that failed, by feature id. */
  failed: { id: string; error: string }[];
}

export type BuildCheck = (doc: Document) => Promise<BuildOutcome>;

/** Per document (by its id here), what the update would break. */
export type BuildProblems = Record<string, string[]>;

const firstLine = (s: string) => s.split("\n")[0].slice(0, 160);

export async function checkPlanBuilds(
  plan: UpdatePlan,
  current: ReadonlyMap<string, StoredDoc>,
  build: BuildCheck,
): Promise<BuildProblems> {
  const problems: BuildProblems = {};
  const add = (id: string, text: string) => (problems[id] ??= []).push(text);
  /** Part documents as they'd be, and as they are, for the assembly check. */
  const after = new Map<string, BuildOutcome>();
  const before = new Map<string, BuildOutcome>();

  for (const d of plan.docs) {
    if (!d.changed || d.result.assembly) continue;
    const next = await build(d.result.doc);
    after.set(d.localId, next);
    const now = current.get(d.localId);
    const prev = now && !now.assembly ? await build(now.doc) : null;
    if (prev) before.set(d.localId, prev);
    const failedBefore = new Set(prev?.failed.map((f) => f.id) ?? []);
    for (const f of next.failed) {
      if (failedBefore.has(f.id)) continue;
      const name = d.result.doc.features.find((x) => x.id === f.id)?.name ?? "A step";
      add(d.localId, `${name} won't build: ${firstLine(f.error)}`);
    }
  }

  const nameOf = (id: string) => plan.docs.find((d) => d.localId === id)?.result.name ?? "its document";
  for (const d of plan.docs) {
    const asm = d.result.assembly;
    if (!asm) continue;
    const had = new Map((current.get(d.localId)?.assembly?.instances ?? []).map((i) => [i.id, i]));
    for (const inst of asm.instances) {
      const next = after.get(inst.source.docId);
      if (!next || next.built.has(inst.source.partId)) continue;
      // Already missing before the update: not this update's doing.
      const prevInst = had.get(inst.id);
      const prev = before.get(inst.source.docId);
      if (prevInst && prevInst.source.partId === inst.source.partId && prev && !prev.built.has(inst.source.partId)) {
        continue;
      }
      add(d.localId, `${inst.name}: its part isn't made by “${nameOf(inst.source.docId)}” any more`);
    }
  }
  return problems;
}
