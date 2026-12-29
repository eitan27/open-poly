// The part documents an open assembly reads from, loaded from IndexedDB.
//
// An assembly draws each instance from its source document's SAVED build (the
// meshes every part record caches), so showing one needs no kernel work at all
// — except for a document that has never been built on this device (it came
// down from Drive and was never opened). That one is built here, through the
// a worker of its own, and the meshes are written back to its record so the next
// open is instant. A build saved by an earlier engine (isOldBuild) is shown at
// once and replaced the same way. The worker's caches are content-keyed, so building another
// document's features beside the open (empty) part model is safe.
//
// References are live: a source edited elsewhere is reloaded when this tab
// next gets the focus (or the user asks).
import { gearGeomOf, type GearGeom } from "./gearMesh";
import { sketchCurves, type SketchCurve } from "./partCurves";
import { useCallback, useEffect, useRef, useState } from "react";
import { migrateDocument } from "../document/document";
import { partAppearance } from "../document/parts";
import { DEFAULT_SOLID_COLOR } from "../document/colors";
import type { Document } from "../document/types";
import { isOldBuild, type ShapeMeshPayload } from "../kernel/types";
import { listMeta, loadDoc, putMeshesIfUnchanged } from "../storage/db";
import { READ_ONLY } from "../share/viewMode";
import { buildKey, CRASHED_BEFORE, partBuildGuard } from "../kernel/buildGuard";

export interface SourcePart {
  partId: string;
  name: string;
  color: number;
  opacity: number;
  mesh: ShapeMeshPayload;
  /** Set when a Gear feature made this part: what a gear relation reads. */
  gear?: GearGeom;
  /** Set instead when a Gear feature made it but its teeth can't be read. */
  gearProblem?: string;
  /** The curves its document's sketches draw, for a path to follow (worked
   *  out when first asked for). */
  curves?: () => SketchCurve[];
}

export type SourceState =
  | { status: "loading" }
  | { status: "building"; name: string }
  | { status: "missing" }
  /** `updatedAt`: the saved version that failed. A newer one is tried again. */
  | { status: "error"; name: string; message: string; updatedAt?: number }
  /** `old`: an earlier engine's build, to be made again once the kernel is up. */
  | { status: "ready"; name: string; updatedAt: number; parts: SourcePart[]; old?: true };

/** Builds a part document's bodies; null until the kernel is up. `guardKey`
 *  (kernel/buildGuard.ts) names the build, so one that stops the page is
 *  skipped the next time instead of crashing it again. */
export type BuildDocument = (
  doc: Document,
  guardKey?: string,
) => Promise<{
  meshes: { id: string; mesh: ShapeMeshPayload }[];
  /** A feature didn't build, so these may be missing a body, or a cut in one. */
  failed?: boolean;
}>;

/** One document's parts, named and coloured as its own Parts list shows them. */
export function sourceParts(doc: Document, meshes: { id: string; mesh: ShapeMeshPayload }[]): SourcePart[] {
  return meshes.map((m) => {
    const look = partAppearance(doc, m.id, DEFAULT_SOLID_COLOR);
    const g = doc.features.some((f) => f.type === "gear") ? gearGeomOf(doc, m.id) : null;
    const gear = g && "problem" in g ? null : g;
    const gearProblem = g && "problem" in g ? g.problem : undefined;
    let curves: SketchCurve[] | undefined;
    return {
      partId: m.id,
      name: look.name,
      color: look.color,
      opacity: look.opacity,
      mesh: m.mesh,
      curves: () => (curves ??= sketchCurves(doc, m.id)),
      ...(gear ? { gear } : {}),
      ...(gearProblem ? { gearProblem } : {}),
    };
  });
}

/** Builds under way, by the version they build (buildKey): the open assembly and
 *  a share link being made can want the same part at once. */
const building = new Map<string, ReturnType<BuildDocument>>();

function buildOnce(key: string, start: () => ReturnType<BuildDocument>): ReturnType<BuildDocument> {
  const running = building.get(key);
  if (running) return running;
  const b = start().finally(() => building.delete(key));
  building.set(key, b);
  return b;
}

/** Read one document as a source, building it first if it never was, or if an
 *  earlier engine did. `onBuilding` hears its name as that build starts (for the
 *  progress card); `onOld` gets the earlier build, to show meanwhile. */
export async function readSource(
  docId: string,
  build: BuildDocument | null,
  onBuilding?: (name: string) => void,
  onOld?: (source: SourceState) => void,
): Promise<SourceState> {
  const rec = await loadDoc(docId);
  if (!rec || rec.assembly) return { status: "missing" };
  let doc: Document;
  try {
    doc = migrateDocument(rec.doc);
  } catch {
    return { status: "error", name: rec.name, message: "This document is corrupted.", updatedAt: rec.updatedAt };
  }
  // What's saved. An old build still beats none: it's what shows if a new one
  // can't be made, and then it isn't marked old, so it's not tried on and on.
  const saved: SourceState | null = rec.meshes
    ? { status: "ready", name: rec.name, updatedAt: rec.updatedAt, parts: sourceParts(doc, rec.meshes) }
    : null;
  // A share link shows its parts as they were built when it was made. Else a
  // build an earlier engine made, or one saved before the part's latest edit
  // finished rebuilding, is made again.
  if (saved && (READ_ONLY || (!isOldBuild(rec.meshes!) && !rec.meshesStale))) return saved;
  if (!build) return saved ? { ...saved, old: true } : { status: "building", name: rec.name };
  // A part that stopped the page last time isn't built into the same crash
  // again: it fails alone, and the rest of the assembly still opens.
  const key = buildKey(docId, rec.updatedAt);
  if (await partBuildGuard.crashedBefore(key))
    return saved ?? { status: "error", name: rec.name, message: CRASHED_BEFORE, updatedAt: rec.updatedAt };
  let meshes: { id: string; mesh: ShapeMeshPayload }[];
  if (saved) onOld?.({ ...saved, old: true });
  onBuilding?.(rec.name);
  try {
    const built = await buildOnce(key, () => build(doc, key));
    // The earlier build is whole, as far as anyone knows; this one isn't.
    if (built.failed && saved) return saved;
    meshes = built.meshes;
  } catch (e) {
    if (saved) return saved;
    return {
      status: "error",
      name: rec.name,
      message: String((e as Error)?.message ?? e),
      updatedAt: rec.updatedAt,
    };
  }
  // Saved back only if nothing changed meanwhile; either way these meshes are
  // what the record held when it was read, so they're right to show now.
  await putMeshesIfUnchanged(docId, rec.updatedAt, meshes).catch(() => false);
  return { status: "ready", name: rec.name, updatedAt: rec.updatedAt, parts: sourceParts(doc, meshes) };
}

export function useAssemblySources({
  assemblyId,
  docIds,
  build,
}: {
  /** The open assembly's id (null when a part is open): a new one starts fresh. */
  assemblyId: string | null;
  docIds: string[];
  build: BuildDocument | null;
}): {
  sources: ReadonlyMap<string, SourceState>;
  /** True once every referenced document has loaded, or failed to. */
  settled: boolean;
  /** Re-read every source whose saved version moved on. */
  refresh: () => void;
  /** Try these failed sources again now, as saved, even one that stopped the
   *  page before. */
  retry: (docIds: string[]) => void;
} {
  const [sources, setSources] = useState<ReadonlyMap<string, SourceState>>(new Map());
  // Which assembly `sources` was loaded for. Until the reset below lands, the
  // map still holds the previous assembly's, which must not read as settled.
  const [owner, setOwner] = useState(assemblyId);
  // Mirrors `sources` synchronously, so a pass started in the same commit as a
  // reset (switching assemblies) reads the cleared map, not the last one's.
  const sourcesRef = useRef(sources);
  const update = (fn: (m: Map<string, SourceState>) => void) => {
    const next = new Map(sourcesRef.current);
    fn(next);
    sourcesRef.current = next;
    setSources(next);
  };
  // A load answering for an assembly that's no longer open is dropped.
  const generation = useRef(0);
  const inFlight = useRef(new Set<string>());
  const buildRef = useRef(build);
  buildRef.current = build;
  const buildReady = !!build;
  const [refreshTick, setRefreshTick] = useState(0);
  // Failed sources the user asked to try again: the next pass reads them.
  const retrying = useRef(new Set<string>());

  // A different assembly (or none): forget everything. Declared before the
  // load pass, so it runs first in the same commit.
  useEffect(() => {
    generation.current += 1;
    setOwner(assemblyId);
    sourcesRef.current = new Map();
    setSources(sourcesRef.current);
    inFlight.current.clear();
  }, [assemblyId]);

  const key = docIds.join("|");
  useEffect(() => {
    if (!assemblyId) return;
    const gen = generation.current;
    const want = key ? key.split("|") : [];
    (async () => {
      // Which loaded sources are stale: their saved edit time moved on.
      const metas = new Map((await listMeta().catch(() => [])).map((m) => [m.id, m]));
      for (const id of want) {
        if (inFlight.current.has(id)) continue;
        const cur = sourcesRef.current.get(id);
        const meta = metas.get(id);
        const stale =
          !cur ||
          cur.status === "loading" ||
          (cur.status === "building" && buildReady) ||
          (cur.status === "ready" && cur.old && buildReady) ||
          (cur.status === "ready" && (!meta || meta.updatedAt !== cur.updatedAt)) ||
          (cur.status === "missing" && !!meta) ||
          // A failed one: asked to try again, or a newer version arrived
          // (edited in another tab, synced from Drive).
          (cur.status === "error" &&
            (retrying.current.has(id) || (!!meta && cur.updatedAt !== undefined && meta.updatedAt !== cur.updatedAt)));
        retrying.current.delete(id);
        if (!stale) continue;
        inFlight.current.add(id);
        if (!cur) update((m) => m.set(id, { status: "loading" }));
        readSource(
          id,
          buildRef.current,
          (name) => {
            // A part already on screen stays on screen, old geometry and all,
            // until its rebuild lands: only a first load shows as building.
            if (gen !== generation.current) return;
            if (sourcesRef.current.get(id)?.status === "ready") return;
            update((m) => m.set(id, { status: "building", name }));
          },
          (old) => {
            if (gen !== generation.current) return;
            if (sourcesRef.current.get(id)?.status === "ready") return;
            update((m) => m.set(id, old));
          },
        )
          .then((s) => {
            if (gen === generation.current) update((m) => m.set(id, s));
          })
          .finally(() => {
            if (gen === generation.current) inFlight.current.delete(id);
          });
      }
    })();
    // Passes run when the referenced set changes, the kernel comes up (an
    // unbuilt source can then build), or a refresh is asked for — never because
    // a load landed (`sources` is read through the ref).
  }, [assemblyId, key, buildReady, refreshTick]);

  // Live references: catch up with edits made elsewhere when the tab regains focus.
  const refresh = useCallback(() => setRefreshTick((t) => t + 1), []);
  const retry = useCallback((ids: string[]) => {
    for (const id of ids) {
      const cur = sourcesRef.current.get(id);
      if (cur?.status !== "error") continue;
      if (cur.updatedAt !== undefined) partBuildGuard.forget(buildKey(id, cur.updatedAt));
      retrying.current.add(id);
    }
    setRefreshTick((t) => t + 1);
  }, []);
  useEffect(() => {
    if (!assemblyId) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [assemblyId, refresh]);

  const settled =
    owner === assemblyId &&
    docIds.every((id) => {
      const s = sources.get(id);
      return s && s.status !== "loading" && s.status !== "building";
    });
  return { sources, settled, refresh, retry };
}
