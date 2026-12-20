// The geometry engine benchmark's page side (bench.html; scripts/bench-kernel.mjs
// drives it). It times how long the engine (OCCT through replicad, in a worker)
// takes to build each part document from scratch, and records what it built,
// so an engine upgrade shows up as "faster/slower" AND as "same/different
// geometry".
//
// Each build gets a fresh worker, as a part in an assembly does on a device
// that never built it (kernel/partBuilds.ts): no cache from an earlier build,
// and the heap afterwards is that part's alone. Engine start-up is timed on
// its own, with an empty build, so it doesn't count against the part.
import { KernelClient } from "../kernel/KernelClient";
import { kernelWasmModule } from "../kernel/wasmModule";
import { migrateDocument, resolveDocument } from "../document/document";
import { planImport, type ImportItem } from "../storage/bundle";
import type { RegenFeatureResult } from "../kernel/types";
import { bounds, meshVolume, type Bounds } from "./meshPrint";

/** A part document the benchmark can build, and the assemblies using it. */
export interface BenchPart {
  id: string;
  name: string;
  features: number;
  usedBy: string[];
}

/** What one body came out as: enough to notice the geometry changing. */
export interface BodyPrint {
  id: string;
  name: string;
  faces: number;
  triangles: number;
  /** From the mesh (mm³), so it moves a little with the tessellation too. */
  volume: number;
  /** [min xyz, max xyz] in mm. */
  bounds: Bounds;
}

export interface BenchBuild {
  id: string;
  /** Fresh worker to engine loaded (an empty build). */
  startupMs: number;
  /** The part's build as the page sees it: send to final answer. */
  wallMs: number;
  /** Inside the worker: the fold over features, then meshing. */
  buildMs: number;
  meshMs: number;
  features: { id: string; type: string; name: string; ms: number }[];
  /** The worker's heap after the build (it only grows: also its peak). */
  heapBytes: number | null;
  bodies: BodyPrint[];
  failed: { id: string; name: string; error: string }[];
}

let items: ImportItem[] = [];

/** A worker that has said nothing for this long is taken for dead. One feature
 *  can keep it busy for a minute or more, so this is well past that. */
const SILENCE_MS = 10 * 60_000;

/** Read a folder export (one .zip, or the .openpoly.json files together, so an
 *  assembly among them finds its parts) served at these URLs. */
async function load(files: { url: string; name: string }[]): Promise<{ parts: BenchPart[]; errors: string[] }> {
  const plan = planImport(
    await Promise.all(
      files.map(async (f) => ({ path: f.name, bytes: new Uint8Array(await (await fetch(f.url)).arrayBuffer()) })),
    ),
  );
  items = plan.items.map((it) => ({ ...it, doc: migrateDocument(it.doc) }));
  const usedBy = new Map<string, string[]>();
  for (const a of items) {
    if (!a.assembly) continue;
    for (const docId of new Set(a.assembly.instances.map((i) => i.source.docId))) {
      usedBy.set(docId, [...(usedBy.get(docId) ?? []), a.name]);
    }
  }
  const parts = items
    .filter((it) => !it.assembly)
    .map((it) => ({
      id: it.originalId ?? it.source,
      name: it.name,
      features: it.doc.features.length,
      usedBy: usedBy.get(it.originalId ?? "") ?? [],
    }));
  const known = new Set(parts.map((p) => p.id));
  const missing = [...usedBy.keys()].filter((id) => !known.has(id));
  return {
    parts,
    errors: [
      ...plan.errors.map((e) => `${e.source}: ${e.message}`),
      ...(missing.length ? [`${missing.length} part document(s) used by an assembly aren't in the export`] : []),
    ],
  };
}

async function build(id: string): Promise<BenchBuild> {
  const item = items.find((it) => (it.originalId ?? it.source) === id);
  if (!item) throw new Error(`no part ${id}`);
  const resolved = resolveDocument(item.doc);
  const features = resolved.features;
  const nameOf = (fid: string) => item.doc.features.find((f) => f.id === fid)?.name ?? fid;
  const kernel = new KernelClient({ module: kernelWasmModule(), idleTimeoutMs: SILENCE_MS });
  try {
    const s0 = performance.now();
    await kernel.regenerate([]);
    const startupMs = performance.now() - s0;
    const t0 = performance.now();
    const out = await kernel.regenerate(features);
    const wallMs = performance.now() - t0;
    const p = out.profile;
    return {
      id,
      startupMs,
      wallMs,
      buildMs: p?.buildMs ?? 0,
      meshMs: p?.meshMs ?? 0,
      features: (p?.features ?? []).map((f) => ({ ...f, name: nameOf(f.id) })),
      heapBytes: out.heapBytes ?? null,
      bodies: out.results.flatMap((r) => (r.ok ? [bodyPrint(r)] : [])),
      // Those that never reached the engine, then those it couldn't build.
      failed: [
        ...Object.entries(resolved.errors).map(([fid, error]) => ({ id: fid, name: nameOf(fid), error })),
        ...out.results.flatMap((r) => (r.ok ? [] : [{ id: r.id, name: nameOf(r.id), error: r.error }])),
      ],
    };
  } finally {
    kernel.dispose();
  }
}

function bodyPrint(r: Extract<RegenFeatureResult, { ok: true }>): BodyPrint {
  const { vertices, triangles, faceGroups } = r.mesh.faces;
  return {
    id: r.id,
    name: r.mesh.name,
    faces: faceGroups?.length ?? 0,
    triangles: triangles.length / 3,
    volume: meshVolume(vertices, triangles),
    bounds: bounds(vertices),
  };
}

declare global {
  interface Window {
    __bench?: { load: typeof load; build: typeof build };
  }
}
window.__bench = { load, build };
