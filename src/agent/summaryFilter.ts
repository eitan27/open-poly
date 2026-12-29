// Narrowing a scene summary to what an agent asks for (the sceneSummary read's
// `sections` and `ids`). What identifies the document, its errors and the
// selection always stay.
import { SUMMARY_SECTIONS, type AssemblySummary, type ReadQuery, type SceneSummary } from "./operations";

type Narrow = Pick<Extract<ReadQuery, { read: "sceneSummary" }>, "sections" | "ids">;

export function narrowSummary<T extends SceneSummary | AssemblySummary>(summary: T, { sections, ids }: Narrow): T {
  const out = { ...summary } as Partial<SceneSummary> & Partial<AssemblySummary>;
  if (ids) {
    const wanted = new Set(ids);
    if (out.bodies) out.bodies = out.bodies.filter((b) => wanted.has(b.id));
    if (out.instances) {
      out.instances = out.instances.filter((i) => wanted.has(i.id));
      const parts = new Set(out.instances.map((i) => i.part));
      out.parts = out.parts?.filter((p) => parts.has(p.key));
      out.mates = out.mates?.filter((m) => (!!m.a && wanted.has(m.a.instanceId)) || wanted.has(m.b.instanceId));
    }
  }
  if (sections) {
    for (const s of SUMMARY_SECTIONS) if (!sections.includes(s)) delete out[s];
  }
  return out as T;
}
