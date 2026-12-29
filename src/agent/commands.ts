// The command layer: apply a typed Operation to the live document and read the
// document / a scene summary / the selection / a screenshot. Vendor-neutral —
// no MCP, no networking. `applyOperation` routes every mutation through the
// document.ts pure helpers and the host's `setDoc` (the undo setter), so the
// human can Cmd-Z anything the agent does — the agent is "just another input
// device".
//
// Scope: synchronous document mutations + reads, reachable from the dev console
// via `window.__openpoly` (see useAgentBridge). Awaiting kernel regen before a
// mutating op resolves — so the agent knows it actually succeeded — belongs to
// the host's regen coordinator, a layer up; what this layer reports is the
// synchronous resolve errors (bad expressions, missing refs).
import {
  DEFAULT_THREAD_PARAMS,
  DEFAULT_THREAD_SETTINGS,
  matchThread,
  suggestThread,
  type ThreadSettings,
} from "../document/threadFeature";
import { roundWallOfMesh } from "../geom/roundWall";
import { FOLDED_NAMES_NOTE, foldNames } from "./nameRanges";
import { DEFAULT_HOLE_PARAMS, DEFAULT_HOLE_SETTINGS, defaultHolePoints } from "../document/hole";
import { DEFAULT_SCREW_PARAMS, DEFAULT_SCREW_SETTINGS } from "../document/screw";
import {
  bakeGear,
  bakeWorm,
  DEFAULT_GEAR_PARAMS,
  DEFAULT_GEAR_SETTINGS,
  gearSizing,
  isWormType,
  WORM_DEFAULTS,
  WORM_WHEEL_DEFAULTS,
} from "../document/gear";
import { METRIC_SIZES, isMetricSize } from "../geom/metricFasteners";
import {
  addBoolean,
  addDerivedOp,
  addDressUp,
  addExtrude,
  addImport,
  addLoft,
  addMirror,
  addPattern,
  addPlane,
  addRevolve,
  addShell,
  addHole,
  addScrew,
  addThread,
  addGear,
  addSketch,
  addSketchConstraints,
  addSweep,
  addSketchEntities,
  addTransform,
  genId,
  removeSketchConstraint,
  setSketchEntities,
  makeFeature,
  removeFeature,
  deletePart,
  renameFeature,
  resolveDocument,
  setFeatureColor,
  setFeatureHidden,
  setSuppressed,
  setFeatureOpacity,
  setRollbackIndex,
  updateParam,
  setVariableByName,
} from "../document/document";
import { expandPickToChains } from "../geom/edgeChains";
import { edgeLine, faceCentroid, facePlane } from "../geom/meshQuery";
import { nameToday, refsToday } from "../geom/namedIn";
import { applyExtend, applyTrim, planExtend, planTrim } from "../document/trimOps";
import { detectSketchRegions } from "../document/regions";
import { DEFAULT_SOLID_COLOR } from "../document/colors";
import { featureIdOfPart, isBodyFeature, isHideableFeature, partAppearance } from "../document/parts";
import { parseDxfToEntities } from "../document/dxfImport";
import { applyDerived, applyDerivedToSketch } from "../document/derived";
import { evaluateExpression } from "../document/expression";
import { solveSketch } from "../sketch/solver";
import { isVariableExpression } from "../document/dimensionExpr";
import { deriveFaceFrame, planeRefLabel, type SketchPlaneId, type SketchPlaneRef } from "../document/planes";
import type {
  DistanceRef,
  Document,
  EdgeRef,
  ExtrudeProfile,
  FaceRef,
  Feature,
  HolePointRef,
  PatternAxisRef,
  PatternDirRef,
  PointRef,
  PrimitiveFeature,
  RevolveAxis,
  SketchConstraint,
  SketchEntity,
  SketchFeature,
  TransformAxis,
  Vec2,
} from "../document/types";
import { listMeta } from "../storage/db";
import { effectiveParent, folderPath, listFolders } from "../storage/folders";
import { createFolder, moveDocument, moveFolder } from "../storage/folderOps";
import type { MeshedEdges, MeshedFaces, ShapeMeshPayload } from "../kernel/types";
import type { SectionViewState } from "../document/sectionView";
import type { Selection } from "../selection/types";
import type { BodyPoses, PosedPaths, ViewName } from "../viewport/types";
import { assemblySummary, type AssemblyAgentState } from "./assemblySummary";
import {
  planAddRelation,
  planDelete,
  planDuplicate,
  planEditMate,
  planEditRelation,
  planGround,
  planSuppress,
  planInsert,
  planMate,
  planSetMateValue,
  planSetVariable,
} from "./assemblyOps";
import { motionNote, planAddMotion, planAddPath, planEditMotion, planEditPath, playedIn } from "./motionOps";
import { motionAnimator } from "../assembly/timeline";
import type { FrameOf } from "../assembly/path";
import type { AssemblyDoc, Dof, Mat4 } from "../assembly/types";
import { animatableDofs, animator, defaultSpec } from "../assembly/animate";
import { checkInterference } from "../assembly/interference";
import type { Kernel } from "../kernel/types";
import { multiply } from "../assembly/placement";
import { evaluateVariables } from "../document/document";
import { invertRigid, isRotation, type Solution } from "../assembly/solve";
import { relationDriving } from "../assembly/relations";
import type { SourceState } from "../assembly/useAssemblySources";
import {
  expandEntities,
  type ConstraintSpec,
  type DimensionSpec,
  type Operation,
  type DocumentListing,
  type FolderListing,
  type AnimationFrames,
  type MotionFrames,
  type InterferenceFindings,
  type AssemblySummary,
  type OpResult,
  type PlaneRefSpec,
  type ProfileSpec,
  type SceneSummary,
} from "./operations";

/** A regenerated body the agent can read: its id + tessellation (geometry,
 *  named faces/edges). Appearance is derived from the producing feature. */
export interface AgentMesh {
  id: string;
  mesh: ShapeMeshPayload;
}

/** The outcome of a kernel regeneration, delivered to whoever awaited it via
 *  `waitForRegen`: the merged per-feature error map (resolve + kernel), the
 *  non-fatal per-feature warnings (a topological reference re-matched after an
 *  upstream edit, or partially lost), and the ids of the bodies that built.
 *  `timedOut` if regen didn't settle in time. */
export interface RegenSettle {
  errors: Record<string, string>;
  warnings?: Record<string, string>;
  bodyIds?: string[];
  timedOut?: boolean;
}

/** Everything the command layer needs from the live app, exposed via getters so
 *  it always reads the latest committed state (never a stale closure) — mirrors
 *  how Viewport uses refs. Built by useAgentBridge. */
export interface AgentContext {
  getDoc(): Document;
  /** Apply a new document through the undo setter (each agent op = one step). */
  setDoc(next: Document): void;
  getSelection(): Selection[];
  setSelection(sel: Selection[]): void;
  getSectionView(): SectionViewState;
  setSectionView(next: SectionViewState): void;
  /** The latest regenerated bodies — fed synchronously when regen settles, so a
   *  read right after an awaited mutation sees fresh geometry (not stale React
   *  state). */
  getMeshes(): AgentMesh[];
  /** Per-feature resolve + kernel errors (merged), kept fresh on each regen. */
  getErrors(): Record<string, string>;
  /** The kernel's non-fatal notices per feature, as of the last regen. */
  getWarnings(): Record<string, string>;
  /** Resolve after the next kernel regeneration settles — so a mutating op can
   *  report success/errors and a follow-up read/screenshot sees the result. */
  waitForRegen(): Promise<RegenSettle>;
  /** The open assembly with its solution and sources, or null when the open
   *  document is a part. */
  getAssembly(): AssemblyAgentState | null;
  /** Editing the open assembly: through its undo setter, like `setDoc`. */
  assemblyEdit: {
    /** Commit an edit (one undo step). */
    commit(next: AssemblyDoc): void;
    /** A part document as an insert source: its parts and meshes, built
     *  first if it never was on this device. */
    readSource(docId: string): Promise<SourceState>;
    /** Resolve once the open assembly is no longer `before` and every source
     *  has loaded and solved — what a read right after an edit should see. */
    settle(before: AssemblyDoc): Promise<{ timedOut?: boolean }>;
    /** A connector's frame in its part (or why it can't be found), for the
     *  open assembly: what the solver works from. */
    frameOf: FrameOf;
    /** The kernel, for interference checks (null before it's up; absent in
     *  tests that don't need it). */
    kernel?: () => Pick<Kernel, "interfere"> | null;
  };
  /** The viewport API (camera + capturePNG), or null before it mounts. */
  getViewport(): {
    setView(name: ViewName, opts?: { fit?: boolean; through?: readonly BodyPoses[] }): void;
    capturePNG(opts?: { fit?: boolean }): string | null;
    /** Pose bodies by matrix (see ViewportApi.poseBodies); null releases. */
    poseBodies(poses: BodyPoses | null, hidden?: ReadonlySet<string>, paths?: PosedPaths): void;
  } | null;
  /** Multi-document workspace. All mutations run through the
   *  App's switch flow (flush → load → adopt) — NEVER a raw setDoc — so
   *  autosave/undo/meshes stay consistent across the boundary. */
  documents: {
    /** Active document identity (id + display name). `kind` absent = a part. */
    info(): { id: string; name: string; kind?: "assembly" };
    open(id: string): Promise<void>;
    /** Create + open an empty document (name auto-deduped "Untitled N"): a
     *  part unless `kind` says otherwise. */
    create(kind?: "part" | "assembly"): Promise<void>;
    /** Duplicate `id` and open the copy. */
    duplicate(id: string): Promise<void>;
    rename(id: string, name: string): Promise<void>;
  };
}

class OpError extends Error {
  constructor(
    public kind: OpResult["errorKind"],
    message: string,
  ) {
    super(message);
  }
}

const DATUM_ID: Record<"top" | "front" | "right", SketchPlaneId> = {
  top: "plane-top",
  front: "plane-front",
  right: "plane-right",
};

// --- Geometry helpers (read tessellation back for face refs / bboxes) -----

interface FaceGeom {
  faceId: number;
  center: [number, number, number];
  normal: [number, number, number];
  /** Its normal is the same all over, so the two above describe a plane. */
  flat: boolean;
}

/** Centroid + normal of a named face, from its tessellated group; the
 *  normal and flatness come from the triangles, not the smoothed shading
 *  normals (see facePlane). */
function faceGeomByName(faces: MeshedFaces, name: string): FaceGeom | null {
  const g = faces.faceGroups?.find((fg) => fg.name === name);
  if (!g) return null;
  const center = faceCentroid(faces, g.faceId);
  const plane = facePlane(faces, g.faceId);
  if (!center) return null;
  return { faceId: g.faceId, center, normal: plane?.normal ?? [0, 0, 1], flat: plane?.flat ?? false };
}

/** Geometric fingerprint of a named edge from its tessellated polyline — the
 *  bounding-box centre (robust for closed edges, where an endpoint average
 *  degenerates to the seam) + arc length. Stored with a dress-up alongside the
 *  persistent name so the kernel can re-match the edge if an upstream edit
 *  renames it (mirrors `edgeFingerprint` in App.tsx for UI picks). */
function edgeFingerprintByName(edges: MeshedEdges, name: string): EdgeRef {
  const g = edges.edgeGroups?.find((eg) => eg.name === name);
  if (!g || g.count === 0) return { name };
  const { lines } = edges;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let length = 0;
  for (let v = g.start; v < g.start + g.count; v++) {
    const x = lines[v * 3],
      y = lines[v * 3 + 1],
      z = lines[v * 3 + 2];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
    if (v > g.start) {
      length += Math.hypot(x - lines[(v - 1) * 3], y - lines[(v - 1) * 3 + 1], z - lines[(v - 1) * 3 + 2]);
    }
  }
  return { name, mid: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2], length };
}

/** Geometric fingerprint of a named face (centroid + averaged normal), stored
 *  with a Shell alongside the persistent name so the kernel can re-match the
 *  face if an upstream edit renames it — mirrors `edgeFingerprintByName`. */
function faceFingerprintByName(faces: MeshedFaces, name: string): FaceRef {
  const g = faceGeomByName(faces, name);
  return g ? { name, center: g.center, normal: g.normal } : { name };
}

function bbox(faces: MeshedFaces): { min: [number, number, number]; max: [number, number, number] } | undefined {
  const v = faces.vertices;
  if (v.length === 0) return undefined;
  let m0 = Infinity,
    m1 = Infinity,
    m2 = Infinity,
    x0 = -Infinity,
    x1 = -Infinity,
    x2 = -Infinity;
  for (let i = 0; i < v.length; i += 3) {
    if (v[i] < m0) m0 = v[i];
    if (v[i] > x0) x0 = v[i];
    if (v[i + 1] < m1) m1 = v[i + 1];
    if (v[i + 1] > x1) x1 = v[i + 1];
    if (v[i + 2] < m2) m2 = v[i + 2];
    if (v[i + 2] > x2) x2 = v[i + 2];
  }
  return { min: [m0, m1, m2], max: [x0, x1, x2] };
}

function bboxCenter(faces: MeshedFaces): [number, number, number] {
  const b = bbox(faces);
  if (!b) return [0, 0, 0];
  return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
}

// --- Reference resolution -------------------------------------------------

/** The operation with its face and edge names as the bodies have them today, so
 *  a name an agent noted when round walls were 96 strips still finds its wall.
 *  The strips of one wall come back as that wall, once. */
function withNamesToday(ctx: AgentContext, op: Operation): Operation {
  const rulesOf = (id: unknown) => ctx.getMeshes().find((m) => m.id === id)?.mesh.retired;
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)]));
    const retired = rulesOf(out.bodyId);
    for (const key of ["faceName", "edgeName"]) {
      if (retired && typeof out[key] === "string") out[key] = nameToday(retired, out[key]);
    }
    return out;
  };
  const next = visit(op) as Operation;
  if (next.op !== "dressUp" && next.op !== "shell") return next;
  const retired = rulesOf(next.targetId);
  if (!retired) return next;
  const today = (names: string[]) => refsToday(retired, names, undefined).names;
  if (next.op === "dressUp") return { ...next, edges: today(next.edges), faces: next.faces && today(next.faces) };
  return { ...next, faces: next.faces && today(next.faces) };
}

function resolvePlaneRef(ctx: AgentContext, spec: PlaneRefSpec): SketchPlaneRef {
  if ("datum" in spec) return { kind: "datum", id: DATUM_ID[spec.datum] };
  if ("planeId" in spec) return { kind: "plane", planeId: spec.planeId };
  // A body face → derive a coordinate frame from its centroid + normal.
  const mesh = ctx.getMeshes().find((m) => m.id === spec.bodyId);
  if (!mesh) throw new OpError("not_found", `No body "${spec.bodyId}" (it may not be regenerated yet).`);
  const fg = faceGeomByName(mesh.mesh.faces, spec.faceName);
  if (!fg) throw new OpError("not_found", `Face "${spec.faceName}" not found on body "${spec.bodyId}".`);
  if (!fg.flat)
    throw new OpError(
      "invalid_op",
      `Face "${spec.faceName}" is curved, so it has no plane — use a flat face, or add_plane where you need one.`,
    );
  return { kind: "face", featureId: spec.bodyId, frame: deriveFaceFrame(fg.center, fg.normal) };
}

function resolveProfile(ctx: AgentContext, spec: ProfileSpec): ExtrudeProfile {
  if ("textId" in spec) {
    const sketch = ctx.getDoc().features.find((f) => f.id === spec.sketchId);
    if (sketch?.type !== "sketch") throw new OpError("not_found", `No sketch "${spec.sketchId}".`);
    const ent = sketch.entities.find((e) => e.id === spec.textId);
    if (!ent) throw new OpError("not_found", `No entity "${spec.textId}" in sketch "${spec.sketchId}".`);
    if (ent.type !== "text") throw new OpError("invalid_op", `Entity "${spec.textId}" is not text.`);
    return { kind: "sketchText", sketchId: spec.sketchId, textId: spec.textId };
  }
  if ("sketchId" in spec) {
    const doc = ctx.getDoc();
    const sketch = doc.features.find((f) => f.id === spec.sketchId);
    if (sketch?.type !== "sketch") throw new OpError("not_found", `No sketch "${spec.sketchId}".`);
    // Detect regions on the DERIVED-APPLIED sketch (offset/mirror/pattern
    // outputs included) — the same view the scene summary shows the agent and
    // resolveDocument bakes profiles from, so a region the summary lists is
    // always accepted here.
    const regions = detectSketchRegions(applyDerived(sketch, resolveDocument(doc).scope).entities);
    if (regions.length === 0)
      throw new OpError("invalid_op", `Sketch "${spec.sketchId}" has no closed region to extrude.`);
    let regionId = spec.regionId;
    if (regionId === undefined) {
      if (regions.length > 1) {
        throw new OpError(
          "invalid_op",
          `Sketch "${spec.sketchId}" has ${regions.length} regions; specify regionId (${regions.map((r) => r.id).join(", ")}).`,
        );
      }
      regionId = regions[0].id;
    } else if (!regions.some((r) => r.id === regionId)) {
      throw new OpError("not_found", `Region "${regionId}" not in sketch "${spec.sketchId}".`);
    }
    return { kind: "sketchRegion", sketchId: spec.sketchId, regionId };
  }
  const mesh = ctx.getMeshes().find((m) => m.id === spec.bodyId);
  if (!mesh) throw new OpError("not_found", `No body "${spec.bodyId}".`);
  const fg = faceGeomByName(mesh.mesh.faces, spec.faceName);
  if (!fg) throw new OpError("not_found", `Face "${spec.faceName}" not found on body "${spec.bodyId}".`);
  // center + normal are the geometric fingerprint the kernel falls back to if
  // an upstream edit renames the face.
  return {
    kind: "bodyFace",
    featureId: spec.bodyId,
    faceId: fg.faceId,
    faceName: spec.faceName,
    center: fg.center,
    normal: fg.normal,
  };
}

/** Resolve an "up to face" target (body id + persistent face name) to the
 *  reference the document model expects: the source body + name + centroid
 *  (read back from the tessellation, like a body-face profile). */
function resolveUpToFace(
  ctx: AgentContext,
  spec: { bodyId: string; faceName: string },
): { featureId: string; faceName: string; center: [number, number, number]; normal?: [number, number, number] } {
  const mesh = ctx.getMeshes().find((m) => m.id === spec.bodyId);
  if (!mesh) throw new OpError("not_found", `No body "${spec.bodyId}" for the up-to-face target.`);
  const fg = faceGeomByName(mesh.mesh.faces, spec.faceName);
  if (!fg) throw new OpError("not_found", `Face "${spec.faceName}" not found on body "${spec.bodyId}".`);
  return { featureId: spec.bodyId, faceName: spec.faceName, center: fg.center, normal: fg.normal };
}

function requireFeature(doc: Document, id: string): Feature {
  const f = doc.features.find((x) => x.id === id);
  if (!f) throw new OpError("not_found", `No feature "${id}".`);
  return f;
}

// --- Sketch constraint/dimension resolution -------------------------------

function requireSketch(doc: Document, id: string): SketchFeature {
  const f = doc.features.find((x) => x.id === id);
  if (!f) throw new OpError("not_found", `No sketch "${id}".`);
  if (f.type !== "sketch") throw new OpError("invalid_op", `Feature "${id}" is not a sketch.`);
  return f;
}

/** Find a constrainable sketch entity by id. Derived (offset/mirror/project)
 *  output isn't editable/constrainable — it's driven by its source — so it's
 *  rejected here like the UI does. */
function requireEntity(sk: SketchFeature, id: string): SketchEntity {
  const e = sk.entities.find((x) => x.id === id);
  if (!e) throw new OpError("not_found", `No entity "${id}" in sketch "${sk.id}".`);
  if (e.derivedFrom) throw new OpError("invalid_op", `Entity "${id}" is derived (driven) — not constrainable.`);
  return e;
}

function requireLine(sk: SketchFeature, id: string, role: string): SketchEntity {
  const e = requireEntity(sk, id);
  if (e.type !== "line") throw new OpError("invalid_op", `${role} "${id}" must be a line (is ${e.type}).`);
  return e;
}

function requireCircular(sk: SketchFeature, id: string, role: string): SketchEntity {
  const e = requireEntity(sk, id);
  if (e.type !== "circle" && e.type !== "arc") {
    throw new OpError("invalid_op", `${role} "${id}" must be a circle or arc (is ${e.type}).`);
  }
  return e;
}

type PointRefSpec = { entityId: string; at: "a" | "b" | "c" } | { origin: true };

/** Map an agent point-ref spec to the document PointRef, validating the vertex
 *  makes sense for the entity ("a"/"b" ends need a line/arc; "c" needs a
 *  circle/arc/point). */
function resolvePointRef(sk: SketchFeature, spec: PointRefSpec): PointRef {
  if ("origin" in spec) return { origin: true };
  const e = requireEntity(sk, spec.entityId);
  const ok =
    spec.at === "c"
      ? e.type === "circle" || e.type === "arc" || e.type === "point"
      : e.type === "line" || e.type === "arc";
  if (!ok) {
    throw new OpError("invalid_op", `Point "${spec.at}" isn't a vertex of ${e.type} "${spec.entityId}".`);
  }
  return { entity: spec.entityId, at: spec.at };
}

/** Map an agent distance-ref spec (one side of a distance dimension) to the
 *  document DistanceRef, validating the referenced entity's kind. */
function resolveDistanceRef(
  sk: SketchFeature,
  spec: { on: "point"; point: PointRefSpec } | { on: "line"; entity: string } | { on: "rim"; entity: string },
): DistanceRef {
  if (spec.on === "point") return { on: "point", ref: resolvePointRef(sk, spec.point) };
  if (spec.on === "line") {
    requireLine(sk, spec.entity, "distance line");
    return { on: "line", entity: spec.entity };
  }
  requireCircular(sk, spec.entity, "distance rim");
  return { on: "rim", entity: spec.entity };
}

/** Build a geometric SketchConstraint from the agent spec, validating that the
 *  referenced entities exist and are compatible with the constraint. */
function buildGeoConstraint(sk: SketchFeature, spec: ConstraintSpec): SketchConstraint {
  const id = genId();
  switch (spec.kind) {
    case "horizontal":
    case "vertical":
      requireLine(sk, spec.entity, "entity");
      return { id, type: spec.kind, entity: spec.entity };
    case "parallel":
    case "perpendicular":
      requireLine(sk, spec.a, "a");
      requireLine(sk, spec.b, "b");
      return { id, type: spec.kind, a: spec.a, b: spec.b };
    case "equal": {
      const a = requireEntity(sk, spec.a);
      const b = requireEntity(sk, spec.b);
      const lineLike = (e: SketchEntity) => e.type === "line";
      const circLike = (e: SketchEntity) => e.type === "circle" || e.type === "arc";
      if (!((lineLike(a) && lineLike(b)) || (circLike(a) && circLike(b)))) {
        throw new OpError("invalid_op", "equal needs two lines (equal length) or two circles/arcs (equal radius).");
      }
      return { id, type: "equal", a: spec.a, b: spec.b };
    }
    case "tangent": {
      const a = requireEntity(sk, spec.a);
      const b = requireEntity(sk, spec.b);
      const circLike = (e: SketchEntity) => e.type === "circle" || e.type === "arc";
      const ok =
        (circLike(a) && circLike(b)) || (a.type === "line" && circLike(b)) || (circLike(a) && b.type === "line");
      if (!ok) throw new OpError("invalid_op", "tangent needs a line + circle/arc, or two circles/arcs.");
      return { id, type: "tangent", a: spec.a, b: spec.b };
    }
    case "coincident":
      return { id, type: "coincident", a: resolvePointRef(sk, spec.a), b: resolvePointRef(sk, spec.b) };
    case "pointOnLine":
      requireLine(sk, spec.line, "line");
      return { id, type: "pointOnLine", point: resolvePointRef(sk, spec.point), line: spec.line };
    case "midpoint": {
      const t = requireEntity(sk, spec.target);
      if (t.type !== "line" && t.type !== "arc") {
        throw new OpError("invalid_op", `midpoint target "${spec.target}" must be a line or arc (is ${t.type}).`);
      }
      return { id, type: "midpoint", point: resolvePointRef(sk, spec.point), target: spec.target };
    }
  }
}

/** Build a dimensional SketchConstraint, evaluating `value` (number or variable
 *  expression) to a number against the document scope and range-checking it. */
function buildDimension(sk: SketchFeature, spec: DimensionSpec, scope: Record<string, number>): SketchConstraint {
  const id = genId();
  let value: number;
  try {
    value = evaluateExpression(String(spec.value), scope);
  } catch (e) {
    throw new OpError("invalid_op", `Couldn't evaluate value "${spec.value}": ${(e as Error).message}`);
  }
  // A value that NAMES a variable keeps its text, so the dimension re-evaluates
  // when that variable moves — the same link the dimension input records. A
  // plain number stores nothing extra (see document/dimensionExpr.ts).
  const text = String(spec.value);
  const expr = isVariableExpression(text) ? { expr: text.trim() } : {};
  if (!Number.isFinite(value)) throw new OpError("invalid_op", `Value "${spec.value}" isn't a finite number.`);
  const requirePositive = () => {
    if (value <= 0) throw new OpError("invalid_op", `${spec.kind} must be > 0 (got ${value}).`);
  };
  switch (spec.kind) {
    case "length":
      requireLine(sk, spec.entity, "entity");
      requirePositive();
      return { id, type: "distance", entity: spec.entity, value, ...expr };
    case "radius":
      requireCircular(sk, spec.entity, "entity");
      requirePositive();
      return { id, type: "radius", entity: spec.entity, value, ...expr };
    case "diameter":
      requireCircular(sk, spec.entity, "entity");
      requirePositive();
      return { id, type: "diameter", entity: spec.entity, value, ...expr };
    case "angle":
      requireLine(sk, spec.a, "a");
      requireLine(sk, spec.b, "b");
      if (value < 0 || value >= 180)
        throw new OpError("invalid_op", `angle must be in [0, 180) degrees (got ${value}).`);
      return { id, type: "angle", a: spec.a, b: spec.b, value, ...expr };
    case "distance": {
      const a = resolveDistanceRef(sk, spec.a);
      const b = resolveDistanceRef(sk, spec.b);
      requirePositive();
      return { id, type: "distanceBetween", a, b, value, ...expr };
    }
  }
}

/** Add `constraint` to the sketch, re-solve, and either return the solved
 *  document or throw — mirroring the UI's commitConstraint/applyDimension
 *  guardrails so the agent gets the same behaviour: reject a solve throw, a
 *  conflict / failed solve, a collapsed (near-zero) line, or a constraint the
 *  solver flags as already-implied (redundant). */
/** Re-solve a sketch after an edit that changed its geometry (rather than adding
 *  a constraint), and regenerate anything derived from it. Unlike
 *  `addConstraintSolved` there's nothing to reject: a trim removes constraints
 *  rather than adding one, so it can't conflict. */
async function resolvedSketch(doc: Document, sketchId: string, label: string): Promise<Document> {
  const scope = resolveDocument(doc).scope;
  const sk = doc.features.find((f) => f.id === sketchId);
  if (sk?.type !== "sketch") throw new OpError("not_found", `No sketch "${sketchId}".`);
  try {
    const res = await solveSketch(sk.entities, sk.constraints);
    return applyDerivedToSketch(setSketchEntities(doc, sketchId, res.entities), sketchId, scope);
  } catch {
    throw new OpError("invalid_op", `${label} left the sketch unsolvable — not applied.`);
  }
}

async function addConstraintSolved(
  doc: Document,
  sketchId: string,
  constraint: SketchConstraint,
  label: string,
): Promise<Document> {
  const scope = resolveDocument(doc).scope;
  const candidate = addSketchConstraints(doc, sketchId, [constraint]);
  const sk = candidate.features.find((f) => f.id === sketchId);
  if (sk?.type !== "sketch") throw new OpError("not_found", `No sketch "${sketchId}".`);
  let res: Awaited<ReturnType<typeof solveSketch>>;
  try {
    res = await solveSketch(sk.entities, sk.constraints);
  } catch {
    throw new OpError("invalid_op", `${label} couldn't be solved — not applied.`);
  }
  const solved = applyDerivedToSketch(setSketchEntities(candidate, sketchId, res.entities), sketchId, scope);
  const solvedSk = solved.features.find((f) => f.id === sketchId);
  const degenerate =
    solvedSk?.type === "sketch" &&
    solvedSk.entities.some((e) => e.type === "line" && Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]) < 1e-3);
  if (res.hasConflicts || res.status >= 2 || degenerate) {
    const culprits = [
      ...new Set(
        res.conflictingIds
          .filter((cid) => cid !== constraint.id)
          .map((cid) => sk.constraints.find((c) => c.id === cid)?.type)
          .filter((t): t is NonNullable<typeof t> => !!t),
      ),
    ];
    throw new OpError(
      "invalid_op",
      culprits.length
        ? `${label} conflicts with existing constraints (${culprits.join(", ")}) — not applied. Remove one with remove_constraint first.`
        : `${label} can't be satisfied with the existing constraints — not applied.`,
    );
  }
  // planegcs naming the NEW constraint as redundant is precise (unlike a
  // pre-existing redundant), so reject only that case.
  if (res.redundantIds.includes(constraint.id)) {
    throw new OpError("invalid_op", `${label} is already implied by the existing constraints — not added.`);
  }
  return solved;
}

/** The warnings each agent context has been told of. Regens repeat every one
 *  that still stands, which would bury the op at hand in old news. */
const toldWarnings = new WeakMap<AgentContext, Record<string, string>>();

/** Of the warnings standing now, those that are new or changed since the last
 *  result (or all: another document was opened). Undefined when there are none.
 *  One that goes away and comes back is news again. */
function newWarnings(ctx: AgentContext, now: Record<string, string> = {}, all = false) {
  const told = all ? {} : (toldWarnings.get(ctx) ?? {});
  toldWarnings.set(ctx, now);
  const fresh = Object.entries(now).filter(([id, w]) => told[id] !== w);
  return fresh.length ? Object.fromEntries(fresh) : undefined;
}

// --- Apply ----------------------------------------------------------------

/** Apply one Operation. Resolves to a structured result; throws nothing (errors
 *  are returned in `OpResult`). Mutations go through `ctx.setDoc` (undoable) and
 *  then **await the kernel regen** so the result reflects settled geometry (and a
 *  follow-up read/screenshot sees it). */
/** The ops that act on the WORKSPACE (which document is open) rather than on
 *  the open part — the only ones that make sense while an assembly is open. */
const DOCUMENT_OPS: ReadonlySet<Operation["op"]> = new Set([
  "openDocument",
  "newDocument",
  "renameDocument",
  "duplicateDocument",
  "createFolder",
  "moveDocument",
  "moveFolder",
]);

/** The ops that edit an open assembly (agent/assemblyOps.ts). `delete` is
 *  shared: on a part it deletes a feature. */
const ASSEMBLY_OPS: ReadonlySet<Operation["op"]> = new Set([
  "insertInstance",
  "duplicateInstance",
  "groundInstance",
  "addMate",
  "setMateValue",
  "addRelation",
  "editMate",
  "editRelation",
  "setSuppressed",
  "addPath",
  "editPath",
  "addMotion",
  "editMotion",
  "setVariable",
  "delete",
]);
const ASSEMBLY_ONLY: ReadonlySet<Operation["op"]> = new Set([
  "insertInstance",
  "duplicateInstance",
  "groundInstance",
  "addMate",
  "setMateValue",
  "addRelation",
  "editMate",
  "editRelation",
  "setSuppressed",
  "addPath",
  "editPath",
  "addMotion",
  "editMotion",
]);

/** Apply an assembly op: plan it, commit it through the assembly's undo
 *  setter, wait for it to solve, and report what the solver made of it. */
async function applyAssemblyOp(ctx: AgentContext, state: AssemblyAgentState, op: Operation): Promise<OpResult> {
  let next: AssemblyDoc;
  let createdIds: string[] = [];
  /** A note for the result's warnings, against the op's id. */
  let note: string | undefined;
  switch (op.op) {
    case "insertInstance": {
      const source = await ctx.assemblyEdit.readSource(op.documentId);
      const r = planInsert(state, op, source, genId);
      if ("error" in r) throw new OpError(source.status === "missing" ? "not_found" : "invalid_op", r.error);
      next = r.assembly;
      createdIds = r.ids;
      break;
    }
    case "duplicateInstance": {
      const r = planDuplicate(state, op, genId);
      if ("error" in r) throw new OpError(/^No instance/.test(r.error) ? "not_found" : "invalid_op", r.error);
      next = r.assembly;
      createdIds = r.ids;
      break;
    }
    case "groundInstance": {
      const r = planGround(state, op);
      if ("error" in r) throw new OpError("not_found", r.error);
      next = r;
      break;
    }
    case "addMate": {
      const r = planMate(state, op, genId);
      if ("error" in r) throw new OpError("invalid_op", r.error);
      next = r.assembly;
      createdIds = [r.id];
      break;
    }
    case "setMateValue": {
      const r = planSetMateValue(state, op, ctx.assemblyEdit.frameOf);
      if ("error" in r) throw new OpError(/^No mate/.test(r.error) ? "not_found" : "invalid_op", r.error);
      next = r;
      break;
    }
    case "addRelation": {
      const r = planAddRelation(state, op, genId, ctx.assemblyEdit.frameOf);
      if ("error" in r) throw new OpError("invalid_op", r.error);
      next = r.assembly;
      createdIds = [r.id];
      if (r.note) note = r.note;
      break;
    }
    case "editMate": {
      const r = planEditMate(state, op);
      if ("error" in r) throw new OpError(/^No mate/.test(r.error) ? "not_found" : "invalid_op", r.error);
      next = r.assembly;
      if (r.dropped.length)
        note = `A ${op.type} mate has no ${r.dropped.join(", ")}: their values and limits were dropped.`;
      break;
    }
    case "addPath": {
      const r = planAddPath(state, op, genId, ctx.assemblyEdit.frameOf);
      if ("error" in r) throw new OpError("invalid_op", r.error);
      next = r.assembly;
      createdIds = [r.id];
      break;
    }
    case "editPath": {
      const r = planEditPath(state, op, ctx.assemblyEdit.frameOf);
      if ("error" in r) throw new OpError(/^No path/.test(r.error) ? "not_found" : "invalid_op", r.error);
      next = r;
      break;
    }
    case "addMotion": {
      const r = planAddMotion(state, op, genId);
      if ("error" in r) throw new OpError("invalid_op", r.error);
      next = r.assembly;
      createdIds = [r.id];
      break;
    }
    case "editMotion": {
      const r = planEditMotion(state, op);
      if ("error" in r) throw new OpError(/^No motion/.test(r.error) ? "not_found" : "invalid_op", r.error);
      next = r;
      break;
    }
    case "setSuppressed": {
      const r = planSuppress(state, op);
      if ("error" in r) throw new OpError("not_found", r.error);
      next = r;
      break;
    }
    case "editRelation": {
      const r = planEditRelation(state, op, ctx.assemblyEdit.frameOf);
      if ("error" in r) throw new OpError(/^No relation/.test(r.error) ? "not_found" : "invalid_op", r.error);
      next = r.assembly;
      if (r.note) note = r.note;
      break;
    }
    case "setVariable": {
      const r = planSetVariable(state, op);
      if ("error" in r) throw new OpError("invalid_op", r.error);
      next = r.assembly;
      createdIds = [r.id];
      break;
    }
    case "delete": {
      const r = planDelete(state, op.featureId);
      if ("error" in r) throw new OpError("not_found", r.error);
      next = r;
      break;
    }
    default:
      throw new OpError("invalid_op", `${op.op} doesn't apply to an assembly.`);
  }
  ctx.assemblyEdit.commit(next);
  const { timedOut } = await ctx.assemblyEdit.settle(state.assembly);
  const after = ctx.getAssembly();
  const createdId =
    createdIds[0] ??
    (op.op === "groundInstance"
      ? op.instanceId
      : op.op === "setMateValue" || op.op === "editMate"
        ? op.mateId
        : op.op === "editRelation"
          ? op.relationId
          : op.op === "editPath"
            ? op.pathId
            : op.op === "editMotion"
              ? op.motionId
              : op.op === "setSuppressed"
                ? op.id
                : undefined);
  const multi = createdIds.length > 1 ? { createdIds } : {};
  // What the solver says now: every mate's and relation's problem, and each
  // re-found connector; a new mate that doesn't hold is the op's own failure.
  const featureErrors: Record<string, string> = {};
  for (const [id, p] of after?.solution?.problems ?? []) featureErrors[id] = p;
  for (const [id, p] of after?.solution?.relationProblems ?? []) featureErrors[id] = p;
  for (const [id, r] of after?.solution?.paths ?? []) if (r.problem) featureErrors[id] = r.problem;
  const warnings: Record<string, string> = { ...newWarnings(ctx, Object.fromEntries(after?.warnings ?? [])) };
  if ((op.op === "addMotion" || op.op === "editMotion") && after?.solution && createdId)
    note = motionNote(after, createdId, ctx.assemblyEdit.frameOf);
  if (note && createdId) warnings[createdId] = note;
  if (timedOut)
    warnings[createdId ?? "assembly"] = "The assembly didn't finish loading in time; read it again shortly.";
  const extra = {
    ...(Object.keys(featureErrors).length ? { featureErrors } : {}),
    ...(Object.keys(warnings).length ? { warnings } : {}),
  };
  // A mate or relation made or edited into one the solver can't hold.
  const made = ["addMate", "addRelation", "editMate", "editRelation", "addPath", "editPath"].includes(op.op);
  if (made && createdId && featureErrors[createdId])
    return { ok: false, createdId, error: featureErrors[createdId], errorKind: "invalid_op", ...extra };
  return { ok: true, ...(createdId ? { createdId } : {}), ...multi, ...extra };
}

export async function applyOperation(ctx: AgentContext, given: Operation): Promise<OpResult> {
  try {
    const op = withNamesToday(ctx, given);
    const asm = ctx.documents.info().kind === "assembly" ? ctx.getAssembly() : null;
    if (asm && ASSEMBLY_OPS.has(op.op)) return await applyAssemblyOp(ctx, asm, op);
    if (ctx.documents.info().kind === "assembly" && !DOCUMENT_OPS.has(op.op)) {
      throw new OpError(
        "invalid_op",
        `The open document is an assembly: ${op.op} models a part. On an assembly use insert_instance, duplicate_instance, ground_instance, add_mate, edit_mate, set_mate_value, add_relation, edit_relation, set_suppressed, set_variable and delete (an instance, mate or relation), read it with get_scene_summary and screenshot, and switch documents with the document tools.`,
      );
    }
    if (ASSEMBLY_ONLY.has(op.op))
      throw new OpError(
        "invalid_op",
        `${op.op} works on an assembly; the open document is a part. Open or create an assembly first.`,
      );
    const doc = ctx.getDoc();
    let next: Document;
    let createdId: string | undefined;
    // A non-fatal note the op wants surfaced against the feature it created
    // (e.g. DXF entity types that were skipped) — merged into the result's
    // warnings at the tail, keyed by createdId.
    let opWarning: string | undefined;

    switch (op.op) {
      case "addPrimitive": {
        // makeFeature seeds the kind's default params; apply overrides + name.
        let feature = makeFeature(op.kind, doc.features) as PrimitiveFeature;
        if (op.params) feature = { ...feature, params: { ...feature.params, ...op.params } };
        if (op.name) feature = { ...feature, name: op.name };
        const features = [...doc.features];
        features.splice(doc.rollbackIndex, 0, feature);
        next = { ...doc, features, rollbackIndex: doc.rollbackIndex + 1 };
        createdId = feature.id;
        break;
      }
      case "addSketch": {
        const plane = resolvePlaneRef(ctx, op.plane);
        const r = addSketch(doc, plane);
        // Pass the current variable scope so expression coordinates ("innerRad")
        // get correct initial numbers; the exprs overlay reflows them on regen.
        const scope = resolveDocument(doc).scope;
        let d = addSketchEntities(r.doc, r.id, expandEntities(op.entities, scope));
        if (op.name) d = renameFeature(d, r.id, op.name);
        next = d;
        createdId = r.id;
        break;
      }
      case "addConstraint": {
        const sk = requireSketch(doc, op.sketchId);
        const constraint = buildGeoConstraint(sk, op.constraint);
        next = await addConstraintSolved(doc, op.sketchId, constraint, op.constraint.kind);
        createdId = constraint.id;
        break;
      }
      case "addDimension": {
        const sk = requireSketch(doc, op.sketchId);
        const constraint = buildDimension(sk, op.dimension, resolveDocument(doc).scope);
        next = await addConstraintSolved(doc, op.sketchId, constraint, op.dimension.kind);
        createdId = constraint.id;
        break;
      }
      case "trimEntity": {
        const sk = requireSketch(doc, op.sketchId);
        if (!sk.entities.some((e) => e.id === op.entityId))
          throw new OpError("not_found", `No entity "${op.entityId}" in sketch "${op.sketchId}".`);
        const plan = planTrim(doc, op.sketchId, op.entityId, op.at);
        if (!plan) throw new OpError("invalid_op", "Trim works on lines, arcs and circles.");
        next = await resolvedSketch(applyTrim(doc, op.sketchId, op.entityId, plan), op.sketchId, "trim");
        createdId = op.entityId;
        break;
      }
      case "extendEntity": {
        const sk = requireSketch(doc, op.sketchId);
        if (!sk.entities.some((e) => e.id === op.entityId))
          throw new OpError("not_found", `No entity "${op.entityId}" in sketch "${op.sketchId}".`);
        const plan = planExtend(doc, op.sketchId, op.entityId, op.at);
        if (!plan) throw new OpError("invalid_op", "Nothing lies ahead of that end to extend to.");
        next = await resolvedSketch(applyExtend(doc, op.sketchId, op.entityId, plan), op.sketchId, "extend");
        createdId = op.entityId;
        break;
      }
      case "removeConstraint": {
        const sk = requireSketch(doc, op.sketchId);
        if (!sk.constraints.some((c) => c.id === op.constraintId)) {
          throw new OpError("not_found", `No constraint "${op.constraintId}" in sketch "${op.sketchId}".`);
        }
        next = removeSketchConstraint(doc, op.sketchId, op.constraintId);
        createdId = op.constraintId;
        break;
      }
      case "addExtrude": {
        const profile = resolveProfile(ctx, op.profile);
        if (op.extent === "upToFace" && !op.upTo) {
          throw new OpError("invalid_op", 'extent "upToFace" requires `upTo` (the target face).');
        }
        const upTo = op.extent === "upToFace" && op.upTo ? resolveUpToFace(ctx, op.upTo) : undefined;
        if (op.offset !== undefined && op.mode !== "remove") {
          throw new OpError("invalid_op", 'extrude: `offset` (clearance) only applies to mode "remove".');
        }
        const r = addExtrude(doc, profile, {
          offset: op.offset,
          distance: op.distance,
          flip: op.flip,
          extent: op.extent,
          mode: op.mode,
          targetId: op.targetId,
          upTo,
        });
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addRevolve": {
        // Validate the profile (so the agent gets a clear error, not a kernel
        // failure). A region or a planar body face; the axis is one of: a sketch
        // line, a plane, or a body face.
        const prof = resolveProfile(ctx, op.profile);
        if (prof.kind !== "sketchRegion" && prof.kind !== "bodyFace") {
          throw new OpError("invalid_op", "revolve profile must be a sketch region or a planar body face.");
        }
        let axis: RevolveAxis;
        // Bind to a const so the `in`-narrowing survives the .find() closures.
        const ax = op.axis;
        if ("entityId" in ax) {
          const axisSketch = requireFeature(doc, ax.sketchId);
          if (axisSketch.type !== "sketch") throw new OpError("not_found", `Axis "${ax.sketchId}" is not a sketch.`);
          const axisEnt = axisSketch.entities.find((e) => e.id === ax.entityId);
          if (!axisEnt) throw new OpError("not_found", `No entity "${ax.entityId}" in sketch "${ax.sketchId}".`);
          if (axisEnt.type !== "line") throw new OpError("invalid_op", "revolve axis must be a line entity.");
          axis = { sketchId: ax.sketchId, entityId: ax.entityId };
        } else if ("plane" in ax) {
          axis = { plane: resolvePlaneRef(ctx, ax.plane) };
        } else if ("edgeName" in ax) {
          const mesh = ctx.getMeshes().find((m) => m.id === ax.bodyId);
          if (!mesh) throw new OpError("not_found", `No body "${ax.bodyId}" for the revolve axis.`);
          const g = mesh.mesh.edges.edgeGroups?.find((eg) => eg.name === ax.edgeName);
          if (!g) throw new OpError("not_found", `Edge "${ax.edgeName}" not found on body "${ax.bodyId}".`);
          const fp = edgeFingerprintByName(mesh.mesh.edges, ax.edgeName);
          axis = {
            edge: { featureId: ax.bodyId, edgeName: ax.edgeName, edgeId: g.edgeId, mid: fp.mid, length: fp.length },
          };
        } else {
          const mesh = ctx.getMeshes().find((m) => m.id === ax.bodyId);
          if (!mesh) throw new OpError("not_found", `No body "${ax.bodyId}" for the revolve axis.`);
          const fg = faceGeomByName(mesh.mesh.faces, ax.faceName);
          if (!fg) throw new OpError("not_found", `Face "${ax.faceName}" not found on body "${ax.bodyId}".`);
          axis = {
            face: {
              featureId: ax.bodyId,
              faceName: ax.faceName,
              faceId: fg.faceId,
              center: fg.center,
              normal: fg.normal,
            },
          };
        }
        const r = addRevolve(doc, prof, axis, op.angle, op.symmetric);
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addMirror": {
        requireFeature(doc, op.targetId);
        const plane = resolvePlaneRef(ctx, op.plane);
        const r = addMirror(doc, op.targetId, plane);
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addSweep": {
        const prof = resolveProfile(ctx, op.profile);
        if (prof.kind !== "sketchRegion") throw new OpError("invalid_op", "sweep profile must be a sketch region.");
        const pathSketch = requireFeature(doc, op.path.sketchId);
        if (pathSketch.type !== "sketch") throw new OpError("not_found", `Path "${op.path.sketchId}" is not a sketch.`);
        const pathEnt = pathSketch.entities.find((e) => e.id === op.path.entityId);
        if (!pathEnt)
          throw new OpError("not_found", `No entity "${op.path.entityId}" in sketch "${op.path.sketchId}".`);
        if (pathEnt.type !== "line" && pathEnt.type !== "arc" && pathEnt.type !== "spline") {
          throw new OpError("invalid_op", "sweep path must be a line, arc, or spline entity.");
        }
        const r = addSweep(doc, { sketchId: prof.sketchId, regionId: prof.regionId }, op.path);
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addLoft": {
        const sections = op.profiles.map((p) => {
          const rp = resolveProfile(ctx, p);
          if (rp.kind !== "sketchRegion") throw new OpError("invalid_op", "loft sections must be sketch regions.");
          return { sketchId: rp.sketchId, regionId: rp.regionId };
        });
        const r = addLoft(doc, sections);
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addOffset": {
        const sketch = requireFeature(doc, op.sketchId);
        if (sketch.type !== "sketch") throw new OpError("invalid_op", `"${op.sketchId}" is not a sketch.`);
        for (const id of op.sourceIds) {
          const e = sketch.entities.find((x) => x.id === id);
          if (!e) throw new OpError("not_found", `No entity "${id}" in sketch "${op.sketchId}".`);
          if (e.type !== "line" && e.type !== "arc" && e.type !== "circle") {
            throw new OpError("invalid_op", `Offset sources must be lines/arcs/circles; "${id}" is a ${e.type}.`);
          }
        }
        const opId = genId();
        next = addDerivedOp(doc, op.sketchId, {
          id: opId,
          kind: "offset",
          sourceIds: op.sourceIds,
          distance: op.distance,
          ...(op.construction ? { construction: true } : {}),
        });
        createdId = opId;
        break;
      }
      case "addSketchMirror": {
        const sketch = requireFeature(doc, op.sketchId);
        if (sketch.type !== "sketch") throw new OpError("invalid_op", `"${op.sketchId}" is not a sketch.`);
        const axis = sketch.entities.find((e) => e.id === op.axisId);
        if (!axis) throw new OpError("not_found", `No entity "${op.axisId}" in sketch "${op.sketchId}".`);
        if (axis.type !== "line") throw new OpError("invalid_op", "the mirror axis must be a line entity.");
        for (const id of op.sourceIds) {
          if (!sketch.entities.some((x) => x.id === id))
            throw new OpError("not_found", `No entity "${id}" in sketch "${op.sketchId}".`);
        }
        const opId = genId();
        next = addDerivedOp(doc, op.sketchId, { id: opId, kind: "mirror", axisId: op.axisId, sourceIds: op.sourceIds });
        createdId = opId;
        break;
      }
      case "addSketchPattern": {
        const sketch = requireFeature(doc, op.sketchId);
        if (sketch.type !== "sketch") throw new OpError("invalid_op", `"${op.sketchId}" is not a sketch.`);
        for (const id of op.sourceIds) {
          const e = sketch.entities.find((x) => x.id === id);
          if (!e) throw new OpError("not_found", `No entity "${id}" in sketch "${op.sketchId}".`);
          if (e.derivedFrom)
            throw new OpError("invalid_op", `"${id}" is derived geometry — pattern its source instead.`);
        }
        const opId = genId();
        if (op.kind === "linear") {
          if (op.dx === undefined && op.dy === undefined) {
            throw new OpError("invalid_op", "a linear sketch pattern needs a step (dx and/or dy).");
          }
          next = addDerivedOp(doc, op.sketchId, {
            id: opId,
            kind: "linearPattern",
            sourceIds: op.sourceIds,
            count: String(op.count),
            dx: String(op.dx ?? 0),
            dy: String(op.dy ?? 0),
          });
        } else {
          if (!op.center) throw new OpError("invalid_op", "a circular sketch pattern needs a center.");
          let center: PointRef | { at: Vec2 };
          if (Array.isArray(op.center)) {
            center = { at: op.center };
          } else {
            const ce = sketch.entities.find((x) => x.id === (op.center as { entityId: string }).entityId);
            if (!ce)
              throw new OpError(
                "not_found",
                `No entity "${(op.center as { entityId: string }).entityId}" in sketch "${op.sketchId}".`,
              );
            if (ce.derivedFrom) throw new OpError("invalid_op", "the center can't be derived geometry.");
            center = { entity: ce.id, at: (op.center as { at?: "a" | "b" | "c" }).at ?? "c" };
          }
          next = addDerivedOp(doc, op.sketchId, {
            id: opId,
            kind: "circularPattern",
            sourceIds: op.sourceIds,
            center,
            count: String(op.count),
            angle: String(op.angle ?? 360),
            symmetric: op.symmetric ?? false,
          });
        }
        createdId = opId;
        break;
      }
      case "addPattern": {
        requireFeature(doc, op.targetId);
        const dirRef = (d: { world: "x" | "y" | "z" } | { sketchId: string; entityId: string }): PatternDirRef => {
          if ("world" in d) return d;
          const sk = requireFeature(doc, d.sketchId);
          if (sk.type !== "sketch") throw new OpError("not_found", `"${d.sketchId}" is not a sketch.`);
          const e = sk.entities.find((x) => x.id === d.entityId);
          if (!e) throw new OpError("not_found", `No entity "${d.entityId}" in sketch "${d.sketchId}".`);
          if (e.type !== "line") throw new OpError("invalid_op", "a pattern direction/axis entity must be a line.");
          return { sketchId: d.sketchId, entityId: d.entityId };
        };
        let r;
        if (op.kind === "linear") {
          if (!op.dir1) throw new OpError("invalid_op", "a linear pattern needs dir1.");
          if (op.count1 === undefined || op.spacing1 === undefined) {
            throw new OpError("invalid_op", "a linear pattern needs count1 and spacing1.");
          }
          if (op.dir2 && (op.count2 === undefined || op.spacing2 === undefined)) {
            throw new OpError("invalid_op", "a second direction needs count2 and spacing2.");
          }
          r = addPattern(doc, op.targetId, {
            kind: "linear",
            dir1: dirRef(op.dir1),
            count1: String(op.count1),
            spacing1: String(op.spacing1),
            flip1: op.flip1 ?? false,
            ...(op.dir2
              ? {
                  dir2: dirRef(op.dir2),
                  count2: String(op.count2),
                  spacing2: String(op.spacing2),
                  flip2: op.flip2 ?? false,
                }
              : {}),
          });
        } else {
          if (!op.axis) throw new OpError("invalid_op", "a circular pattern needs an axis.");
          if (op.count === undefined) throw new OpError("invalid_op", "a circular pattern needs a count.");
          let axis: PatternAxisRef;
          if ("bodyId" in op.axis) {
            const mesh = ctx.getMeshes().find((m) => m.id === (op.axis as { bodyId: string }).bodyId);
            if (!mesh)
              throw new OpError(
                "not_found",
                `No body "${(op.axis as { bodyId: string }).bodyId}" for the pattern axis.`,
              );
            const fg = faceGeomByName(mesh.mesh.faces, (op.axis as { faceName: string }).faceName);
            if (!fg)
              throw new OpError(
                "not_found",
                `Face "${(op.axis as { faceName: string }).faceName}" not found on body "${(op.axis as { bodyId: string }).bodyId}".`,
              );
            axis = {
              face: {
                featureId: (op.axis as { bodyId: string }).bodyId,
                faceName: (op.axis as { faceName: string }).faceName,
                faceId: fg.faceId,
                center: fg.center,
                normal: fg.normal,
              },
            };
          } else {
            axis = dirRef(op.axis);
          }
          r = addPattern(doc, op.targetId, {
            kind: "circular",
            axis,
            count: String(op.count),
            angle: String(op.angle ?? 360),
            symmetric: op.symmetric ?? false,
          });
        }
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addPlane": {
        const method = op.method ?? "offset";
        let r;
        if (method === "through") {
          if (!op.points || op.points.length !== 3) {
            throw new OpError("invalid_op", "addPlane 'through' needs exactly 3 points.");
          }
          // `base` is unused for through-geometry; pass a datum to satisfy the shape.
          r = addPlane(doc, { method, base: { kind: "datum", id: "plane-top" }, points: op.points });
        } else {
          if (!op.base) throw new OpError("invalid_op", `addPlane '${method}' needs a base.`);
          const base = resolvePlaneRef(ctx, op.base);
          if (method === "midplane") {
            if (!op.refB) throw new OpError("invalid_op", "addPlane 'midplane' needs a second reference (refB).");
            r = addPlane(doc, { method, base, refB: resolvePlaneRef(ctx, op.refB) });
          } else if (method === "angle") {
            r = addPlane(doc, { method, base, angleAxis: op.angleAxis ?? "u", angle: op.angle ?? "30" });
          } else {
            r = addPlane(doc, { method: "offset", base, offset: op.offset ?? "20" });
          }
        }
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "transform": {
        requireFeature(doc, op.targetId);
        const mesh = ctx.getMeshes().find((m) => m.id === op.targetId);
        const pivot = mesh ? bboxCenter(mesh.mesh.faces) : ([0, 0, 0] as [number, number, number]);
        // A world axis is taken as-is; the two reference axes are validated here
        // (sketch line present and straight, edge present and straight) so a bad
        // reference is an error the agent can act on rather than a broken
        // feature sitting in the timeline.
        let axis: TransformAxis | undefined;
        const tax = op.axis;
        if (typeof tax === "string" || tax === undefined) {
          axis = tax;
        } else if ("entityId" in tax) {
          const axisSketch = requireFeature(doc, tax.sketchId);
          if (axisSketch.type !== "sketch") throw new OpError("not_found", `Axis "${tax.sketchId}" is not a sketch.`);
          const axisEnt = axisSketch.entities.find((e) => e.id === tax.entityId);
          if (!axisEnt) throw new OpError("not_found", `No entity "${tax.entityId}" in sketch "${tax.sketchId}".`);
          if (axisEnt.type !== "line") throw new OpError("invalid_op", "transform axis must be a line entity.");
          axis = { sketchId: tax.sketchId, entityId: tax.entityId };
        } else {
          const axMesh = ctx.getMeshes().find((m) => m.id === tax.bodyId);
          if (!axMesh) throw new OpError("not_found", `No body "${tax.bodyId}" for the rotation axis.`);
          const g = axMesh.mesh.edges.edgeGroups?.find((eg) => eg.name === tax.edgeName);
          if (!g) throw new OpError("not_found", `Edge "${tax.edgeName}" not found on body "${tax.bodyId}".`);
          if (!edgeLine(axMesh.mesh.edges, g.edgeId)) {
            throw new OpError("invalid_op", `Edge "${tax.edgeName}" is curved — a rotation axis must be straight.`);
          }
          const fp = edgeFingerprintByName(axMesh.mesh.edges, tax.edgeName);
          axis = {
            edge: { featureId: tax.bodyId, edgeName: tax.edgeName, edgeId: g.edgeId, mid: fp.mid, length: fp.length },
          };
        }
        const r = addTransform(doc, op.targetId, pivot, {
          tx: op.tx,
          ty: op.ty,
          tz: op.tz,
          angle: op.angle,
          axis,
          copy: op.copy,
        });
        next = r.doc;
        createdId = r.id;
        break;
      }
      case "boolean": {
        for (const id of op.operands) requireFeature(doc, id);
        if ((op.offset !== undefined || op.keepTools) && op.kind !== "subtract") {
          throw new Error("boolean: offset and keepTools only apply to subtract.");
        }
        const r = addBoolean(doc, op.kind, op.operands, {
          offset: op.offset === undefined ? undefined : String(op.offset),
          keepTools: op.keepTools,
        });
        next = r.doc;
        createdId = r.id;
        break;
      }
      case "dressUp": {
        requireFeature(doc, op.targetId);
        if (op.edges.length === 0 && !op.faces?.length) {
          throw new Error("dressUp needs at least one edge or face.");
        }
        const mesh = ctx.getMeshes().find((m) => m.id === op.targetId);
        // Naming one chord of a faceted rim means the rim: the kernel expands a
        // partial chain at build time anyway, and says so ("the stored selection
        // covered 1 of 96 segments … re-pick the edge to store it afresh"). That
        // notice exists for a selection gone stale after an upstream edit, so
        // raising it on every agent dress-up was noise — and the stored list was
        // a lossy record of what actually got dressed. Expanding here changes no
        // geometry; it just writes down the whole curve, as UI picks now do.
        const groups = mesh?.mesh.edges.edgeGroups ?? [];
        const idOf = new Map(groups.filter((g) => g.name).map((g) => [g.name!, g.edgeId]));
        const picked = op.edges.map((nm) => idOf.get(nm)).filter((id): id is number => id !== undefined);
        const nameOf = new Map(groups.filter((g) => g.name).map((g) => [g.edgeId, g.name!]));
        const expanded =
          picked.length === op.edges.length
            ? expandPickToChains(groups, picked)
                .map((id) => nameOf.get(id)!)
                .filter(Boolean)
            : op.edges; // a name the mesh doesn't know — pass the request through untouched
        // Bake geometric fingerprints (from the target's tessellation) so the
        // kernel can re-match each edge if a later upstream edit renames it. A
        // name the mesh doesn't know stays a bare name-only ref.
        const edgeRefs = mesh ? expanded.map((nm) => edgeFingerprintByName(mesh.mesh.edges, nm)) : undefined;
        // Faces get the same treatment: a centroid/normal fingerprint beside the
        // name, so a renamed face can still be re-matched geometrically.
        const faceRefs =
          mesh && op.faces
            ? op.faces.map((nm) => {
                const g = faceGeomByName(mesh.mesh.faces, nm);
                return g ? { name: nm, center: g.center, normal: g.normal } : { name: nm };
              })
            : undefined;
        // The agent dresses one body per call; the feature can hold several
        // (the UI picks across parts), so it goes in as a one-target list.
        const r = addDressUp(
          doc,
          op.kind,
          [
            {
              targetId: op.targetId,
              edges: expanded,
              edgeRefs,
              ...(op.faces?.length ? { faces: op.faces, faceRefs } : {}),
            },
          ],
          op.size,
          op.angle,
          op.flip,
        );
        next = r.doc;
        createdId = r.id;
        break;
      }
      case "addGear": {
        if (op.meshWith) {
          const partner = requireFeature(doc, op.meshWith);
          if (partner.type !== "gear") throw new OpError("invalid_op", "addGear: meshWith must name a Gear feature.");
        } else if (op.placeBeside) {
          throw new OpError("invalid_op", "addGear: placeBeside needs meshWith (the gear to sit beside).");
        }
        if (op.gearType === "rack" && (op.sizeBy === "pitchDiameter" || op.params?.pitchDiameter !== undefined))
          throw new OpError("invalid_op", "addGear: a rack has no pitch diameter — size it by params.module.");
        const unknown = Object.keys(op.params ?? {}).filter((k) => !(k in DEFAULT_GEAR_PARAMS));
        if (unknown.length) throw new OpError("invalid_op", `addGear: unknown params ${unknown.join(", ")}.`);
        // Giving only a pitch diameter means "size it by that".
        const sizeBy =
          op.sizeBy ??
          (op.params?.pitchDiameter !== undefined && op.params?.module === undefined ? "pitchDiameter" : "module");
        const plane: SketchPlaneRef = op.plane ? resolvePlaneRef(ctx, op.plane) : { kind: "datum", id: "plane-top" };
        const wormType = op.gearType === "worm" || op.gearType === "wormWheel";
        if (op.gearType === "wormWheel" && !op.meshWith)
          throw new OpError("invalid_op", "addGear: a wormWheel needs meshWith (the worm it meshes with).");
        if (op.gearType === "worm" && op.meshWith)
          throw new OpError("invalid_op", "addGear: a worm sets its own size — give its wheel meshWith instead.");
        if (wormType && sizeBy === "pitchDiameter")
          throw new OpError("invalid_op", "addGear: a worm is sized by params.module (and params.wormDiameter).");
        const r = addGear(doc, plane, {
          ...DEFAULT_GEAR_SETTINGS,
          gearType: op.gearType ?? DEFAULT_GEAR_SETTINGS.gearType,
          sizeBy,
          ...(op.meshWith ? { meshWith: op.meshWith } : {}),
          ...(op.meshWith && (op.placeBeside || op.gearType === "wormWheel") ? { placeBeside: true } : {}),
          bore: op.bore ?? DEFAULT_GEAR_SETTINGS.bore,
          flip: op.flip ?? false,
          params: {
            ...DEFAULT_GEAR_PARAMS,
            ...(op.gearType === "worm" ? WORM_DEFAULTS : op.gearType === "wormWheel" ? WORM_WHEEL_DEFAULTS : {}),
            // The old extent "symmetric": centred on the plane.
            ...(op.extent === "symmetric" && op.params?.normalOffset === undefined
              ? {
                  normalOffset: `${op.flip ? "" : "-"}(${op.params?.thickness ?? (op.gearType === "worm" ? WORM_DEFAULTS.thickness : op.gearType === "wormWheel" ? WORM_WHEEL_DEFAULTS.thickness : DEFAULT_GEAR_PARAMS.thickness)})/2`,
                }
              : {}),
            ...op.params,
          },
        });
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addScrew": {
        if (op.holeId) {
          const h = requireFeature(doc, op.holeId);
          if (h.type !== "hole") throw new OpError("invalid_op", "addScrew: holeId must name a Hole feature.");
        }
        const points: HolePointRef[] = [];
        if (op.sketchId) {
          const sk = requireSketch(doc, op.sketchId);
          const pts = defaultHolePoints(sk).map((p) => ({ ...p, sketchId: sk.id }));
          if (!pts.length)
            throw new OpError("invalid_op", "addScrew: the sketch has no point or circle to put a screw at.");
          points.push(...pts);
        }
        for (const a of op.at ?? []) {
          const plane: SketchPlaneRef = a.plane ? resolvePlaneRef(ctx, a.plane) : { kind: "datum", id: "plane-top" };
          points.push({ uv: [a.x, a.y], plane });
        }
        if (op.size && !isMetricSize(op.size)) {
          throw new OpError("invalid_op", `addScrew: unknown size "${op.size}" — use ${METRIC_SIZES.join(", ")}.`);
        }
        const unknown = Object.keys(op.params ?? {}).filter((k) => !(k in DEFAULT_SCREW_PARAMS));
        if (unknown.length) throw new OpError("invalid_op", `addScrew: unknown params ${unknown.join(", ")}.`);
        const r = addScrew(doc, {
          head: op.head ?? DEFAULT_SCREW_SETTINGS.head,
          thread: op.thread ?? DEFAULT_SCREW_SETTINGS.thread,
          size: op.size ?? DEFAULT_SCREW_SETTINGS.size,
          ...(op.holeId ? { holeId: op.holeId } : {}),
          ...(points.length ? { points } : {}),
          flip: op.flip ?? false,
          params: { ...DEFAULT_SCREW_PARAMS, ...op.params },
        });
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addThread": {
        const mesh = ctx.getMeshes().find((m) => m.id === op.face.bodyId);
        if (!mesh) throw new OpError("not_found", `No body "${op.face.bodyId}" (it may not be regenerated yet).`);
        const fg = faceGeomByName(mesh.mesh.faces, op.face.faceName);
        if (!fg) throw new OpError("not_found", `Face "${op.face.faceName}" not found on body "${op.face.bodyId}".`);
        const wall = roundWallOfMesh(mesh.mesh.faces, fg.faceId);
        if (!wall)
          throw new OpError(
            "invalid_op",
            `addThread: "${op.face.faceName}" isn't round — pick a cylindrical face or a hole's wall.`,
          );
        const unknown = Object.keys(op.params ?? {}).filter((k) => !(k in DEFAULT_THREAD_PARAMS));
        if (unknown.length) throw new OpError("invalid_op", `addThread: unknown params ${unknown.join(", ")}.`);
        const given = Object.fromEntries(Object.entries(op.params ?? {}).map(([k, v]) => [k, String(v)]));
        let settings: ThreadSettings = {
          profile: op.profile ?? DEFAULT_THREAD_SETTINGS.profile,
          leftHand: op.leftHand ?? false,
          leadIn: op.leadIn ?? DEFAULT_THREAD_SETTINGS.leadIn,
          flip: op.flip ?? false,
          fullLength: op.params?.length === undefined,
          params: { ...DEFAULT_THREAD_PARAMS, ...given },
        };
        const scope = resolveDocument(doc).scope;
        if (op.match) {
          requireFeature(doc, op.match);
          const m = matchThread(doc, { partId: op.match }, null, settings, scope);
          if (!m)
            throw new OpError(
              "invalid_op",
              `addThread: "${op.match}" has no thread to match (a Thread, tapped Hole or Screw).`,
            );
          settings = { ...settings, ...m.patch, params: { ...settings.params, ...m.patch.params, ...given } };
        } else if (given.diameter === undefined) {
          const sug = suggestThread(wall, settings, scope, given.pitch !== undefined);
          settings = {
            ...settings,
            params: { ...settings.params, diameter: sug.diameter, pitch: given.pitch ?? sug.pitch },
          };
        }
        const r = addThread(
          doc,
          {
            featureId: op.face.bodyId,
            faceId: fg.faceId,
            faceName: op.face.faceName,
            center: fg.center,
            normal: fg.normal,
          },
          wall.internal ? "internal" : "external",
          settings,
        );
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "addHole": {
        requireSketch(doc, op.sketchId);
        // A target narrows the cut to that part; without one the holes cut
        // every part they reach.
        if (op.targetId) requireFeature(doc, op.targetId);
        const targetId = op.targetId;
        if (op.size && op.size !== "custom" && !isMetricSize(op.size)) {
          throw new OpError(
            "invalid_op",
            `addHole: unknown size "${op.size}" — use ${METRIC_SIZES.join(", ")} or "custom".`,
          );
        }
        const unknown = Object.keys(op.params ?? {}).filter((k) => !(k in DEFAULT_HOLE_PARAMS));
        if (unknown.length) throw new OpError("invalid_op", `addHole: unknown params ${unknown.join(", ")}.`);
        const r = addHole(doc, op.sketchId, targetId, {
          holeType: op.holeType ?? DEFAULT_HOLE_SETTINGS.holeType,
          thread: op.thread ?? DEFAULT_HOLE_SETTINGS.thread,
          size: op.size ?? DEFAULT_HOLE_SETTINGS.size,
          fit: op.fit ?? DEFAULT_HOLE_SETTINGS.fit,
          // The agent's documented default: a bolt hole goes through.
          extent: op.extent ?? "throughAll",
          flip: op.flip ?? false,
          params: { ...DEFAULT_HOLE_PARAMS, ...op.params },
        });
        next = op.name ? renameFeature(r.doc, r.id, op.name) : r.doc;
        createdId = r.id;
        break;
      }
      case "shell": {
        requireFeature(doc, op.targetId);
        // Bake geometric fingerprints for the named faces (from the target's
        // tessellation) so the kernel can re-match them if a later upstream
        // edit renames the faces. A name the mesh doesn't know stays a
        // bare name-only ref — the kernel will report it properly.
        const faces = op.faces ?? [];
        const mesh = ctx.getMeshes().find((m) => m.id === op.targetId);
        const faceRefs = mesh ? faces.map((nm) => faceFingerprintByName(mesh.mesh.faces, nm)) : undefined;
        const r = addShell(doc, op.targetId, faces, op.thickness, faceRefs);
        next = r.doc;
        createdId = r.id;
        break;
      }
      case "setParam": {
        requireFeature(doc, op.featureId);
        next = updateParam(doc, op.featureId, op.name, op.value);
        break;
      }
      case "setVariable": {
        const r = setVariableByName(doc, op.name, op.expression);
        if ("error" in r) throw new OpError("invalid_op", r.error);
        next = r.doc;
        createdId = r.id;
        break;
      }
      case "setAppearance": {
        const f = requireFeature(doc, op.featureId);
        const looks = op.color !== undefined || op.opacity !== undefined;
        const canHide = f.type === "sketch" || isHideableFeature(f);
        if ((looks && !isBodyFeature(f)) || (op.hidden !== undefined && !canHide)) {
          const why = canHide ? "can be hidden, but has no color or opacity" : "has no look of its own";
          throw new OpError(
            "invalid_op",
            `"${f.name}" (${f.type}) ${why}. For a body, use its id from get_scene_summary.`,
          );
        }
        let d = doc;
        if (op.color !== undefined) d = setFeatureColor(d, op.featureId, op.color);
        if (op.opacity !== undefined) d = setFeatureOpacity(d, op.featureId, op.opacity);
        if (op.hidden !== undefined) {
          // A sketch's eye in the timeline is its suppressed flag; what's built
          // on it still resolves.
          const hide = f.type === "sketch" ? setSuppressed : setFeatureHidden;
          d = hide(d, op.featureId, op.hidden);
        }
        next = d;
        break;
      }
      case "rename": {
        requireFeature(doc, op.featureId);
        next = renameFeature(doc, op.featureId, op.name);
        break;
      }
      case "delete": {
        requireFeature(doc, op.featureId);
        next = removeFeature(doc, op.featureId);
        break;
      }
      case "deletePart": {
        const fid = featureIdOfPart(op.partId);
        requireFeature(doc, fid);
        if (!ctx.getMeshes().some((m) => m.id === op.partId))
          throw new OpError(
            "not_found",
            `deletePart: no part "${op.partId}" in the model — use a body id from get_scene_summary.`,
          );
        const r = deletePart(doc, op.partId);
        next = r.doc;
        createdId = r.id;
        break;
      }
      case "setRollback": {
        next = setRollbackIndex(doc, op.index);
        break;
      }
      case "select": {
        ctx.setSelection(op.refs as Selection[]);
        return { ok: true };
      }
      case "setSectionView": {
        const cur = ctx.getSectionView();
        ctx.setSectionView({
          enabled: op.enabled,
          ref: op.plane ? resolvePlaneRef(ctx, op.plane) : cur.ref,
          offset: op.offset ?? cur.offset,
          flip: op.flip ?? cur.flip,
        });
        return { ok: true };
      }
      case "importStep": {
        const r = addImport(doc, op.source, op.name);
        next = r.doc;
        createdId = r.id;
        break;
      }
      case "importDxf": {
        const plane = resolvePlaneRef(ctx, op.plane);
        let parsed;
        try {
          parsed = parseDxfToEntities(op.source, { scale: op.scale });
        } catch (e) {
          throw new OpError("invalid_op", `Couldn't parse the DXF: ${(e as Error).message}`);
        }
        if (parsed.entities.length === 0) {
          throw new OpError(
            "invalid_op",
            "No importable geometry found in the DXF (LINE/CIRCLE/ARC/POLYLINE/SPLINE/TEXT).",
          );
        }
        const r = addSketch(doc, plane);
        let d = addSketchEntities(r.doc, r.id, parsed.entities);
        if (op.name) d = renameFeature(d, r.id, op.name);
        next = d;
        createdId = r.id;
        const skipped = Object.entries(parsed.skipped);
        if (skipped.length) {
          const n = skipped.reduce((a, [, c]) => a + c, 0);
          opWarning = `Skipped ${n} unsupported DXF ${n === 1 ? "entity" : "entities"}: ${skipped.map(([t, c]) => `${t}×${c}`).join(", ")}.`;
        }
        break;
      }
      // --- Multi-document ops: these switch/mutate the WORKSPACE, not `doc`,
      // so they bypass the shared setDoc tail and settle their own regen.
      // Routed to applyAssemblyOp above while an assembly is open.
      case "insertInstance":
      case "duplicateInstance":
      case "groundInstance":
      case "addMate":
      case "setMateValue":
      case "addRelation":
      case "editMate":
      case "editRelation":
      case "setSuppressed":
      case "addPath":
      case "editPath":
      case "addMotion":
      case "editMotion":
        throw new OpError("invalid_op", `${op.op} works on an assembly.`);
      case "openDocument": {
        if (op.id === ctx.documents.info().id) return { ok: true, createdId: op.id };
        if (!(await listMeta()).some((m) => m.id === op.id)) {
          throw new OpError("not_found", `No document "${op.id}" — get ids from list_documents.`);
        }
        await ctx.documents.open(op.id);
        const { errors, warnings } = await ctx.waitForRegen();
        return {
          ok: true,
          createdId: op.id,
          featureErrors: Object.keys(errors).length ? errors : undefined,
          warnings: newWarnings(ctx, warnings, true),
        };
      }
      case "newDocument": {
        await ctx.documents.create(op.kind ?? "part");
        const id = ctx.documents.info().id;
        if (op.name) await ctx.documents.rename(id, op.name);
        await ctx.waitForRegen(); // empty doc — settles immediately
        return { ok: true, createdId: id };
      }
      case "renameDocument": {
        const id = op.id ?? ctx.documents.info().id;
        // The ACTIVE doc is exempt from the existence check: a brand-new doc
        // may not have autosaved yet (600 ms debounce), and its rename lands
        // through the app state either way.
        if (id !== ctx.documents.info().id && !(await listMeta()).some((m) => m.id === id)) {
          throw new OpError("not_found", `No document "${id}".`);
        }
        await ctx.documents.rename(id, op.name);
        return { ok: true, createdId: id };
      }
      case "duplicateDocument": {
        const id = op.id ?? ctx.documents.info().id;
        // Active doc exempt (see renameDocument) — App flushes it before copying.
        if (id !== ctx.documents.info().id && !(await listMeta()).some((m) => m.id === id)) {
          throw new OpError("not_found", `No document "${id}".`);
        }
        await ctx.documents.duplicate(id);
        const { errors, warnings } = await ctx.waitForRegen();
        return {
          ok: true,
          createdId: ctx.documents.info().id, // the copy is now active
          featureErrors: Object.keys(errors).length ? errors : undefined,
          warnings: newWarnings(ctx, warnings, true),
        };
      }
      // Folders: filing only — none of these touches the open document.
      case "createFolder": {
        if (op.parentId && !(await listFolders()).some((f) => f.id === op.parentId)) {
          throw new OpError("not_found", `No folder "${op.parentId}" — get ids from list_folders.`);
        }
        const folder = await createFolder(op.name, op.parentId ?? null);
        return { ok: true, createdId: folder.id };
      }
      case "moveDocument": {
        const id = op.id ?? ctx.documents.info().id;
        if (op.folderId && !(await listFolders()).some((f) => f.id === op.folderId)) {
          throw new OpError("not_found", `No folder "${op.folderId}" — get ids from list_folders.`);
        }
        // moveDoc ignores a document with no saved row yet, so (unlike rename)
        // the active document gets no exemption: one that hasn't autosaved
        // yet can't move.
        if (!(await listMeta()).some((m) => m.id === id)) {
          throw new OpError(
            "not_found",
            id === ctx.documents.info().id
              ? "The open document hasn't been saved yet — try again in a second."
              : `No document "${id}".`,
          );
        }
        await moveDocument(id, op.folderId);
        return { ok: true, createdId: id };
      }
      case "moveFolder": {
        const folders = await listFolders();
        if (!folders.some((f) => f.id === op.id)) throw new OpError("not_found", `No folder "${op.id}".`);
        if (op.parentId && !folders.some((f) => f.id === op.parentId)) {
          throw new OpError("not_found", `No folder "${op.parentId}" — get ids from list_folders.`);
        }
        try {
          await moveFolder(op.id, op.parentId);
        } catch (err) {
          throw new OpError("invalid_op", String((err as Error).message));
        }
        return { ok: true, createdId: op.id };
      }
    }

    ctx.setDoc(next);
    if (createdId) ctx.setSelection([]);
    // Wait for the worker to regenerate, then report what actually happened —
    // resolve (expression/reference) AND kernel (build) errors, merged, plus
    // non-fatal warnings (topological references re-matched / partially lost
    // after this edit) so the agent can verify a re-match landed right.
    const { errors, warnings: regenWarnings } = await ctx.waitForRegen();
    let warnings = newWarnings(ctx, regenWarnings);
    // Fold in an op-level note (e.g. skipped DXF entities) against its feature.
    if (opWarning && createdId) warnings = { ...(warnings ?? {}), [createdId]: opWarning };
    // If the feature this op created failed to build, surface it as the op's
    // own failure so the agent self-corrects instead of building on nothing.
    if (createdId && errors[createdId]) {
      return {
        ok: false,
        createdId,
        error: errors[createdId],
        errorKind: "kernel_error",
        featureErrors: errors,
        warnings,
      };
    }
    const featureErrors = Object.keys(errors).length ? errors : undefined;
    return { ok: true, createdId, featureErrors, warnings };
  } catch (err) {
    if (err instanceof OpError) return { ok: false, error: err.message, errorKind: err.kind };
    return { ok: false, error: String((err as Error)?.message ?? err), errorKind: "invalid_op" };
  }
}

// --- Reads ----------------------------------------------------------------

/** The open document's ground truth: a part's Document, or an assembly's
 *  AssemblyDoc (instances, mates, relations, variables). An instance's stored
 *  transform is only where the solver starts it from, so a mated one carries
 *  where the mates put it now — as drawn, and as get_scene_summary's bboxes
 *  say — not a pose from before the last mate edit. */
export function getDocument(ctx: AgentContext): Document | AssemblyDoc {
  const state = ctx.getAssembly();
  if (!state) return ctx.getDoc();
  const placed = state.solution?.placements;
  if (!placed) return state.assembly;
  return {
    ...state.assembly,
    instances: state.assembly.instances.map((i) => {
      const m = placed.get(i.id);
      return m ? { ...i, transform: Array.from(m) } : i;
    }),
  };
}

export function getSelection(ctx: AgentContext): Selection[] {
  return ctx.getSelection();
}

/** The distinct names in a mesh's face or edge groups, in order, with long
 *  numbered runs folded (nameRanges.ts). */
const uniqueNames = (groups?: { name?: string }[]): string[] =>
  groups ? foldNames([...new Set(groups.map((g) => g.name).filter((n): n is string => !!n))]) : [];

/** Compact, LLM-first digest — the agent's primary planning input. Small and
 *  semantic (named faces/edges, region ids, variables), not raw geometry. */
/** The entity ids a constraint touches (a point ref → its entity id, or the
 *  literal "origin"), for the scene summary. */
function pointRefId(r: PointRef): string {
  if ("origin" in r) return "origin";
  if ("fixed" in r) return "fixed";
  return r.entity;
}
function distanceRefIds(r: DistanceRef): string[] {
  return r.on === "point" ? [pointRefId(r.ref)] : [r.entity];
}
function constraintRefIds(c: SketchConstraint): string[] {
  switch (c.type) {
    case "horizontal":
    case "vertical":
    case "distance":
    case "radius":
    case "diameter":
      return [c.entity];
    case "parallel":
    case "perpendicular":
    case "equal":
    case "angle":
    case "tangent":
      return [c.a, c.b];
    case "distanceBetween":
      return [...distanceRefIds(c.a), ...distanceRefIds(c.b)];
    case "coincident":
      return [pointRefId(c.a), pointRefId(c.b)];
    case "pointOnLine":
      return [pointRefId(c.point), c.line];
    case "pointOnCircle":
      return [pointRefId(c.point), c.circle];
    case "midpoint":
      return [pointRefId(c.point), c.target];
  }
}

/** The open document's summary — what the get_scene_summary read returns: an
 *  assembly's (assemblySummary.ts) or a part's (getSceneSummary). */
export function readSceneSummary(ctx: AgentContext): SceneSummary | AssemblySummary {
  const a = ctx.getAssembly();
  return a ? assemblySummary(a, ctx.documents.info(), ctx.assemblyEdit.frameOf) : getSceneSummary(ctx);
}

/** A part document's summary. */
export function getSceneSummary(ctx: AgentContext): SceneSummary {
  const doc = ctx.getDoc();
  const meshes = ctx.getMeshes();
  const errors = ctx.getErrors();
  const warnings = ctx.getWarnings();
  const resolved = resolveDocument(doc);

  const featureById = new Map(doc.features.map((f) => [f.id, f]));
  const bodies: SceneSummary["bodies"] = meshes.map((m) => {
    // A body is a PART: usually the feature that made it, but a feature whose
    // result came out disconnected owns several (`<featureId>#n`), each with
    // its own name and colour (see document/parts.ts).
    const f = featureById.get(featureIdOfPart(m.id));
    const look = partAppearance(doc, m.id, DEFAULT_SOLID_COLOR);
    const mesh: ShapeMeshPayload = m.mesh;
    return {
      id: m.id,
      name: look.name,
      kind: f ? (f.type === "primitive" ? f.kind : f.type) : "body",
      bbox: bbox(mesh.faces),
      color: look.owned ? look.color : undefined,
      hidden: look.hidden || undefined,
      faces: uniqueNames(mesh.faces.faceGroups),
      edges: uniqueNames(mesh.edges.edgeGroups),
    };
  });

  const sketches: SceneSummary["sketches"] = doc.features
    .filter((f) => f.type === "sketch")
    .map((f) => {
      const s = f as Extract<Feature, { type: "sketch" }>;
      // Apply derived geometry (offset/mirror) so the agent SEES the generated
      // edges + any region they close — otherwise it couldn't reference/extrude
      // them. (Project outputs are already stored on `entities`.)
      const ds = applyDerived(s, resolved.scope);
      return {
        id: s.id,
        name: s.name,
        plane: planeRefLabel(s.plane),
        ...(s.suppressed ? { hidden: true } : {}),
        entityCount: ds.entities.length,
        entities: ds.entities.map((e) => ({
          id: e.id,
          type: e.type,
          ...(e.construction ? { construction: true } : {}),
          ...(e.derivedFrom ? { derived: true } : {}),
        })),
        regions: detectSketchRegions(ds.entities).map((r) => ({ id: r.id, area: r.area })),
        constraints: s.constraints.map((c) => ({
          id: c.id,
          type: c.type,
          refs: constraintRefIds(c),
          ...("value" in c ? { value: c.value } : {}),
        })),
      };
    });

  const planes: SceneSummary["planes"] = doc.features
    .filter((f) => f.type === "plane")
    .map((f) => ({ id: f.id, name: f.name, ...(f.hidden ? { hidden: true } : {}) }));

  const variables: SceneSummary["variables"] = doc.variables.map((v) => ({
    name: v.name,
    expression: v.expression,
    value: resolved.scope[v.name],
  }));

  // A gear's sizing as built — a meshed gear's comes from its partner.
  const gears: NonNullable<SceneSummary["gears"]> = doc.features.flatMap((f): NonNullable<SceneSummary["gears"]> => {
    if (f.type !== "gear") return [];
    try {
      const r6 = (n: number) => Number(n.toFixed(6));
      if (isWormType(f.gearType)) {
        const w = bakeWorm(doc, f, resolved.scope, resolved.planeFrames);
        return [
          {
            id: f.id,
            name: f.name,
            gearType: f.gearType,
            teeth: w.wheel?.teeth ?? w.worm.starts,
            module: r6(w.worm.module),
            pitchDiameter: r6(w.wheelDims?.pitchDiameter ?? w.worm.pitchDiameter),
            pressureAngle: r6(w.worm.pressureAngle),
            ...(w.wheelDims ? { centerDistance: r6(w.wheelDims.centerDistance) } : {}),
            ...(f.meshWith ? { meshWith: f.meshWith } : {}),
          },
        ];
      }
      const s = gearSizing(doc, f, resolved.scope);
      let size: { pitchDiameter: number } | { length: number } = { pitchDiameter: r6(s.module * s.teeth) };
      if (f.gearType === "rack") {
        const b = bakeGear(doc, f, resolved.scope, resolved.planeFrames).outline;
        size = { length: r6("rack" in b ? b.rack.length : 0) };
      }
      return [
        {
          id: f.id,
          name: f.name,
          ...(f.gearType !== "spur" ? { gearType: f.gearType } : {}),
          teeth: s.teeth,
          module: r6(s.module),
          ...size,
          pressureAngle: r6(s.pressureAngle),
          ...(f.meshWith ? { meshWith: f.meshWith } : {}),
        },
      ];
    } catch {
      return []; // its error is in `errors`
    }
  });

  const docInfo = ctx.documents.info();
  return {
    documentId: docInfo.id,
    documentName: docInfo.name,
    bodies,
    sketches,
    planes,
    variables,
    ...(gears.length ? { gears } : {}),
    rollbackIndex: doc.rollbackIndex,
    featureCount: doc.features.length,
    selection: ctx.getSelection(),
    errors,
    ...(Object.keys(warnings).length ? { warnings } : {}),
    ...(bodies.some((b) => [...b.faces, ...b.edges].some((n) => n.includes("{n")))
      ? { nameNote: FOLDED_NAMES_NOTE }
      : {}),
  };
}

/** All stored documents' metadata (most-recently-edited first), with the
 *  active one flagged — the agent's entry point for "continue yesterday's X". */
export async function listDocuments(ctx: AgentContext): Promise<DocumentListing[]> {
  const activeId = ctx.documents.info().id;
  const [metas, folders] = await Promise.all([listMeta(), listFolders()]);
  const byId = new Map(folders.map((f) => [f.id, f]));
  return metas.map((m) => ({
    id: m.id,
    name: m.name,
    updatedAt: m.updatedAt,
    kind: m.kind ?? "part",
    featureCount: m.featureCount,
    partCount: m.partCount,
    ...(m.kind === "assembly" ? { instanceCount: m.instanceCount ?? 0, mateCount: m.mateCount ?? 0 } : {}),
    active: m.id === activeId,
    ...(effectiveParent(m.folderId, byId) ? { folderId: m.folderId, folderPath: folderPath(folders, m.folderId) } : {}),
  }));
}

/** Every folder, with its path from the top (the `folders` read). */
export async function listFolderTree(): Promise<FolderListing[]> {
  const folders = await listFolders();
  const byId = new Map(folders.map((f) => [f.id, f]));
  return folders.map((f) => ({
    id: f.id,
    name: f.name,
    parentId: effectiveParent(f.parentId, byId),
    path: folderPath(folders, f.id),
  }));
}

/** Capture the viewport as a PNG data URL, optionally snapping to a view first.
 *  Returns null if the viewport isn't mounted. */
export function screenshot(ctx: AgentContext, opts: { view?: ViewName; fit?: boolean } = {}): string | null {
  const vp = ctx.getViewport();
  if (!vp) return null;
  const { view, fit } = opts;
  if (view) vp.setView(view, { fit });
  return vp.capturePNG({ fit });
}

/** Which parts overlap (the checkInterference read), where they are now:
 *  `instanceIds` against the rest, or every pair. Volumes in mm³; parts that
 *  only touch don't count. Throws with a reason. */
export async function checkInterferenceRead(
  ctx: AgentContext,
  q: { instanceIds?: string[] },
): Promise<InterferenceFindings> {
  const state = ctx.getAssembly();
  if (!state) throw new Error("check_interference works on an assembly; the open document is a part.");
  const { assembly, solution, sources } = state;
  if (!solution || !state.settled) throw new Error("The assembly is still loading; try again shortly.");
  const kernel = ctx.assemblyEdit.kernel?.();
  if (!kernel) throw new Error("The geometry kernel isn't ready yet; try again shortly.");
  const name = (id: string) => assembly.instances.find((i) => i.id === id)?.name ?? id;
  const part = (id: string) => ({ id, name: name(id) });
  for (const id of q.instanceIds ?? [])
    if (!assembly.instances.some((i) => i.id === id))
      throw new Error(`No instance "${id}" — ids are in get_scene_summary's instances.`);
  const r = await checkInterference(
    kernel,
    assembly,
    sources,
    solution.placements,
    new Set(q.instanceIds ?? []),
    false,
  );
  if (typeof r === "string") throw new Error(r);
  return {
    clashes: r.clashes.map((c) => ({ a: part(c.a), b: part(c.b), volume: Math.round(c.volume * 1000) / 1000 })),
    pairsChecked: r.checked,
    ...(r.errors.length ? { errors: r.errors.map((e) => ({ a: part(e.a), b: part(e.b), error: e.error })) } : {}),
  };
}

/** A saved motion as stills (the animateMotion read), solved and posed as the
 *  Motion dialog plays it. Nothing is written. */
export function animateMotion(
  ctx: AgentContext,
  q: { motionId: string; from?: number; to?: number; frames?: number; view?: ViewName },
): MotionFrames {
  const state = ctx.getAssembly();
  if (!state) throw new Error("animate_motion works on an assembly; the open document is a part.");
  const vp = ctx.getViewport();
  if (!vp) throw new Error("No viewport to capture.");
  const { assembly, solution } = state;
  if (!solution) throw new Error("The assembly is still loading; try again shortly.");
  const motion = assembly.motions?.find((m) => m.id === q.motionId);
  if (!motion) throw new Error(`No motion "${q.motionId}" — ids are in get_scene_summary's motions.`);
  const from = Math.min(q.from ?? 0, motion.seconds);
  const to = Math.min(q.to ?? motion.seconds, motion.seconds);
  if (to <= from) throw new Error(`from must be before to, within the motion's ${motion.seconds} s.`);
  const n = q.frames ?? 6;
  // A whole loop's last frame is its first again.
  const step = (to - from) / (motion.mode === "loop" && to - from === motion.seconds ? n : n - 1);
  const { scope, played } = playedIn(state, motion);
  const run = motionAnimator(assembly, ctx.assemblyEdit.frameOf, played, scope);
  const sweep = Array.from({ length: n }, (_, i) => {
    const t = from + step * i;
    const { solution: s, hidden } = run.at(t);
    const fresh = [...s.problems].find(([id]) => !solution.problems.has(id));
    return { t, hidden, paths: s.paths, poses: posesFrom(solution, s), problem: fresh?.[1] };
  });
  if (q.view) vp.setView(q.view, { fit: true, through: sweep.map((s) => s.poses) });
  const nameOf = (key: string) => {
    const [mateId, dof] = key.split(":");
    return `${assembly.mates.find((m) => m.id === mateId)?.name ?? mateId} ${dof}`;
  };
  const frames: MotionFrames["frames"] = [];
  try {
    for (const { t, poses, hidden, paths, problem } of sweep) {
      vp.poseBodies(poses, hidden, paths);
      const image = vp.capturePNG();
      if (!image) throw new Error("No viewport to capture.");
      frames.push({ t: Math.round(t * 1000) / 1000, image, ...(problem ? { problem } : {}) });
    }
  } finally {
    vp.poseBodies(null);
  }
  return {
    motionId: motion.id,
    name: motion.name,
    from,
    to,
    problems: [...played.problems].map(([key, p]) => `${nameOf(key)}: ${p}`),
    frames,
  };
}

/** Each part posed by its motion from where its mesh is baked. */
function posesFrom(baked: Solution, s: Solution): Map<string, Mat4> {
  const poses = new Map<string, Mat4>();
  for (const [id, p] of s.placements) {
    const was = baked.placements.get(id);
    if (was) poses.set(id, multiply(p, invertRigid(was)));
  }
  return poses;
}

/** Sweep a mate's DOF and screenshot it at evenly spaced values (the
 *  animateMate read): each frame is a solve with the DOF driven, as the
 *  Animate dialog's are, posed by matrix and captured, then released, so
 *  nothing is written. A full turn's last frame would repeat its first, so a
 *  sweep of whole turns stops a step short of it. Throws with a reason. */
export function animateMate(
  ctx: AgentContext,
  q: { mateId: string; dof?: Dof; from?: number; to?: number; frames?: number; view?: ViewName },
): AnimationFrames {
  const state = ctx.getAssembly();
  if (!state) throw new Error("animate_mate works on an assembly; the open document is a part.");
  const vp = ctx.getViewport();
  if (!vp) throw new Error("No viewport to capture.");
  const { assembly, solution } = state;
  if (!solution) throw new Error("The assembly is still loading; try again shortly.");
  const mate = assembly.mates.find((m) => m.id === q.mateId);
  if (!mate) throw new Error(`No mate "${q.mateId}" — ids are in get_scene_summary's mates.`);
  const dofs = animatableDofs(assembly, mate);
  const dof = q.dof ?? dofs[0];
  if (!dof) {
    const driven = relationDriving(assembly, mate.id, mate.type === "fastened" ? "rz" : (q.dof ?? "rz"));
    throw new Error(
      mate.type === "fastened"
        ? `${mate.name} is fastened: nothing moves.`
        : `${mate.name}'s free DOFs are driven by relations${driven ? ` (${driven.name})` : ""}: animate the driver.`,
    );
  }
  if (!dofs.includes(dof)) {
    const r = relationDriving(assembly, mate.id, dof);
    throw new Error(
      r
        ? `${mate.name}'s ${dof} is driven by ${r.name}: animate its driver (${r.driver.mateId} ${r.driver.dof}).`
        : `${mate.name} is ${mate.type}: it leaves ${dofs.join(", ")} free, not ${dof}.`,
    );
  }
  const scope = evaluateVariables(assembly.variables).scope;
  const curve = mate.pathId ? solution.paths.get(mate.pathId)?.curve : undefined;
  const spec = defaultSpec(mate, dof, solution.values.get(mate.id)?.[dof] ?? 0, scope, curve);
  const from = q.from ?? spec.from;
  const to = q.to ?? spec.to;
  const n = q.frames ?? 4;
  const span = to - from;
  const wholeTurns = isRotation(dof) && span !== 0 && Math.abs(span) % 360 < 1e-9;
  const step = span / (wholeTurns ? n : n - 1);
  const values = Array.from({ length: n }, (_, i) => from + step * i);
  const run = animator(assembly, ctx.assemblyEdit.frameOf, { mateId: mate.id, dof });
  const sweep = values.map((value) => {
    const s = run.at(value);
    const poses = posesFrom(solution, s);
    const fresh = [...s.problems].find(([id]) => !solution.problems.has(id));
    return { value, poses, paths: s.paths, problem: fresh?.[1] };
  });
  // One view for the whole motion, so no part moves out of the picture.
  if (q.view) vp.setView(q.view, { fit: true, through: sweep.map((s) => s.poses) });
  const frames: AnimationFrames["frames"] = [];
  try {
    for (const { value, poses, paths, problem } of sweep) {
      vp.poseBodies(poses, undefined, paths);
      const image = vp.capturePNG();
      if (!image) throw new Error("No viewport to capture.");
      frames.push({ value: Math.round(value * 1000) / 1000, image, ...(problem ? { problem } : {}) });
    }
  } finally {
    vp.poseBodies(null);
  }
  return { mateId: mate.id, dof, ...(mate.percent ? { percent: true } : {}), from, to, frames };
}
