// The scene summary of an open assembly, for the agent: its parts (with the
// face and edge names a mate's connector can use, listed once per part however
// many instances use it), instances, mates with what each leaves free,
// relations, loop groups and problems. Pure: built from the assembly, its
// solution and its sources, so it's testable without the app.
import { FOLDED_NAMES_NOTE, foldNames } from "./nameRanges";
import { evaluateVariables } from "../document/document";
import type { ShapeMeshPayload } from "../kernel/types";
import { dofLabel } from "../assembly/mateTypes";
import { applyPoint } from "../assembly/placement";
import type { FrameOf } from "../assembly/path";
import { playMotion, trackKey } from "../assembly/timeline";
import { relationDriving } from "../assembly/relations";
import { isDriven, MATE_DOFS, type Solution } from "../assembly/solve";
import type { AssemblyDoc, Mat4, MateConnector } from "../assembly/types";
import type { SourceState } from "../assembly/useAssemblySources";
import type { AssemblyConnectorSummary, AssemblySummary } from "./operations";

export interface AssemblyAgentState {
  assembly: AssemblyDoc;
  /** Null until the assembly's sources have loaded enough to solve. */
  solution: Solution | null;
  sources: ReadonlyMap<string, SourceState>;
  /** Every source has loaded (or failed to), so `solution` is final. */
  settled: boolean;
  /** Mates whose connector was re-found by fingerprint, and what to check. */
  warnings: ReadonlyMap<string, string>;
  /** Selected instance ids. */
  selection: string[];
}

export const partKey = (docId: string, partId: string) => `${docId}/${partId}`;

/** Resolve once the assembly `state` reads is no longer `before` and has
 *  settled (every source loaded, so the solve is final), polling, as a render
 *  has to land first. Gives up after `timeoutMs`. */
export async function settleAssembly(
  state: { current: AssemblyAgentState | null },
  before: AssemblyDoc,
  timeoutMs = 30000,
): Promise<{ timedOut?: boolean }> {
  const t0 = Date.now();
  for (;;) {
    const s = state.current;
    if (s && s.assembly !== before && s.settled && s.solution) return {};
    if (Date.now() - t0 > timeoutMs) return { timedOut: true };
    await new Promise((r) => setTimeout(r, 30));
  }
}

/** The distinct names in a mesh's face or edge groups, in order, with long
 *  numbered runs folded (nameRanges.ts). */
const names = (groups: { name?: string }[] | undefined): string[] =>
  foldNames([...new Set((groups ?? []).map((g) => g.name).filter((n): n is string => !!n))]);

/** World bounds of `mesh` placed at `m`: its local box's corners, moved. */
export function placedBoundsOf(mesh: ShapeMeshPayload, m: Mat4): AssemblySummary["instances"][number]["bbox"] {
  const v = mesh.faces.vertices;
  if (!v.length) return undefined;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.length; i += 3)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], v[i + k]);
      hi[k] = Math.max(hi[k], v[i + k]);
    }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const x of [lo[0], hi[0]])
    for (const y of [lo[1], hi[1]])
      for (const z of [lo[2], hi[2]]) {
        const p = applyPoint(m, [x, y, z]);
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k], p[k]);
          max[k] = Math.max(max[k], p[k]);
        }
      }
  const r = (n: number) => Math.round(n * 1000) / 1000;
  return { min: min.map(r) as typeof min, max: max.map(r) as typeof max };
}

const connector = (c: MateConnector): AssemblyConnectorSummary => ({
  instanceId: c.instanceId,
  kind: c.ref.kind,
  name: c.ref.name,
  ...(c.ref2 ? { name2: c.ref2.name } : {}),
  anchor: c.anchor,
  ...(c.offset && Object.keys(c.offset).length ? { offset: c.offset } : {}),
});

const sourceProblem = (s: SourceState | undefined, partId: string): string | undefined => {
  if (!s || s.status === "loading") return "Still loading.";
  if (s.status === "building") return "Still building.";
  if (s.status === "missing") return "Its document was deleted.";
  if (s.status === "error") return s.message;
  return s.parts.some((p) => p.partId === partId) ? undefined : `No longer a part of ${s.name}.`;
};

export function assemblySummary(
  state: AssemblyAgentState,
  info: { id: string; name: string },
  frameOf?: FrameOf,
): AssemblySummary {
  const { assembly, solution, sources, warnings } = state;
  const resolved = evaluateVariables(assembly.variables);
  const round = (n: number) => Math.round(n * 1000) / 1000;

  const parts: AssemblySummary["parts"] = [];
  const seen = new Set<string>();
  for (const i of assembly.instances) {
    const key = partKey(i.source.docId, i.source.partId);
    if (seen.has(key)) continue;
    seen.add(key);
    const src = sources.get(i.source.docId);
    const part = src?.status === "ready" ? src.parts.find((p) => p.partId === i.source.partId) : undefined;
    const problem = sourceProblem(src, i.source.partId);
    parts.push({
      key,
      documentId: i.source.docId,
      ...(src && "name" in src ? { documentName: src.name } : {}),
      partId: i.source.partId,
      ...(part
        ? { name: part.name, faces: names(part.mesh.faces.faceGroups), edges: names(part.mesh.edges.edgeGroups) }
        : {}),
      ...(problem ? { problem } : {}),
    });
  }

  const instances: AssemblySummary["instances"] = assembly.instances.map((i) => {
    const src = sources.get(i.source.docId);
    const part = src?.status === "ready" ? src.parts.find((p) => p.partId === i.source.partId) : undefined;
    const at = solution?.placements.get(i.id) ?? i.transform;
    return {
      id: i.id,
      name: i.name,
      part: partKey(i.source.docId, i.source.partId),
      ...(i.grounded ? { grounded: true } : {}),
      ...(i.hidden ? { hidden: true } : {}),
      ...(solution?.mated.has(i.id) ? { mated: true } : {}),
      ...(part ? { bbox: placedBoundsOf(part.mesh, at) } : {}),
    };
  });

  const mates: AssemblySummary["mates"] = assembly.mates.map((m) => {
    const values = solution?.values.get(m.id) ?? {};
    const problem = solution?.problems.get(m.id);
    const warning = warnings.get(m.id);
    return {
      id: m.id,
      name: m.name,
      type: m.type,
      ...(m.type === "path"
        ? {
            pathId: m.pathId,
            ...(m.orient === "keep" ? { orient: "keep" } : {}),
            ...(m.percent ? { percent: true } : {}),
          }
        : { a: connector(m.a) }),
      b: connector(m.b),
      ...(m.flip ? { flip: true } : {}),
      ...(m.turns ? { turns: m.turns } : {}),
      free: MATE_DOFS[m.type].map((d) => {
        const lim = m.limits?.[d];
        const rel = relationDriving(assembly, m.id, d);
        return {
          dof: d,
          label: dofLabel(m.type, d, m.percent),
          value: round(values[d] ?? 0),
          ...(isDriven(m, d) ? { expression: m.values![d]!.trim() } : {}),
          ...(rel ? { drivenBy: rel.id } : {}),
          ...(lim?.min?.trim() ? { min: lim.min } : {}),
          ...(lim?.max?.trim() ? { max: lim.max } : {}),
        };
      }),
      ...(m.suppressed ? { suppressed: true } : {}),
      ...(problem ? { problem } : {}),
      ...(!problem && warning ? { warning } : {}),
    };
  });

  const relations: AssemblySummary["relations"] = (assembly.relations ?? []).map((r) => {
    const problem = solution?.relationProblems.get(r.id);
    return {
      id: r.id,
      name: r.name,
      type: r.type,
      driver: r.driver,
      driven: r.driven,
      value: r.value,
      ...(r.reverse ? { reverse: true } : {}),
      ...(r.suppressed ? { suppressed: true } : {}),
      ...(problem ? { problem } : {}),
    };
  });

  const paths: NonNullable<AssemblySummary["paths"]> = (assembly.paths ?? []).map((p) => {
    const r = solution?.paths.get(p.id);
    return {
      id: p.id,
      name: p.name,
      ...(p.closed ? { closed: true } : {}),
      ...(p.hidden ? { hidden: true } : {}),
      ...(r?.curve ? { length: round(r.curve.length) } : {}),
      waypoints: p.waypoints.map((w, i) => {
        const place = solution?.placements.get(w.instanceId);
        const f = frameOf?.(w);
        const at = place && f && typeof f !== "string" ? applyPoint(place, [f[12], f[13], f[14]]) : undefined;
        return {
          ...connector(w),
          heading: w.smooth ? ("smooth" as const) : w.reverse ? ("reverse" as const) : ("along" as const),
          ...(w.tension ? { tension: w.tension } : {}),
          ...(w.curve
            ? {
                follow:
                  w.curve.kind === "edge"
                    ? { edge: w.curve.name! }
                    : { sketchId: w.curve.sketchId!, entityId: w.curve.entityId! },
              }
            : {}),
          ...(at ? { at: at.map(round) as [number, number, number] } : {}),
          ...(at && r?.curve ? { distance: round(r.curve.stations[i]) } : {}),
        };
      }),
      ...(r?.problem ? { problem: r.problem } : {}),
    };
  });

  const motions: NonNullable<AssemblySummary["motions"]> = (assembly.motions ?? []).map((m) => {
    const played = playMotion(assembly, m, resolved.scope, (id) => solution?.paths.get(id)?.curve);
    return {
      ...m,
      tracks: m.tracks.map((t) => {
        const p = played.tracks.get(trackKey(t));
        const problem = solution ? played.problems.get(trackKey(t)) : undefined;
        return {
          ...t,
          ...(!t.repeat && p?.derived.some(Boolean) ? { times: p.times.map(round) } : {}),
          ...(problem ? { problem } : {}),
        };
      }),
    };
  });

  return {
    kind: "assembly",
    documentId: info.id,
    documentName: info.name,
    parts,
    instances,
    mates,
    relations,
    loops: (solution?.loops ?? []).map((l) => ({ instanceIds: [...l.free], mateIds: [...l.mateIds] })),
    ...(paths.length ? { paths } : {}),
    ...(motions.length ? { motions } : {}),
    variables: assembly.variables.map((v) => ({
      name: v.name,
      expression: v.expression,
      value: resolved.scope[v.name],
    })),
    selection: state.selection,
    ...(parts.some((p) => [...(p.faces ?? []), ...(p.edges ?? [])].some((n) => n.includes("{n")))
      ? { nameNote: FOLDED_NAMES_NOTE }
      : {}),
  };
}
