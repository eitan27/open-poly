// The kernel Web Worker: hosts the heavy OCCT WASM module and replicad so the
// UI thread never blocks on geometry regeneration. It builds each feature in a
// document and returns tessellated meshes (or a per-feature error).

import opencascade from "replicad-opencascadejs";
import opencascadeWasm from "replicad-opencascadejs/wasm?url";
import {
  setOC,
  makeBaseBox,
  makeCylinder,
  makeSphere,
  makeSolid,
  makePolygon,
  draw,
  drawPointsInterpolation,
  assembleWire,
  makeFace,
  makeLine,
  makeThreePointArc,
  Plane,
  castAndDelete,
  getOC,
  localGC,
  Vector,
  HASH_CODE_MAX,
  exportSTEP,
  measureVolume,
  loadFont,
  Blueprint,
  BlueprintSketcher,
  CompoundBlueprint,
  DistanceQuery,
  makeVertex,
} from "replicad";
import type { Shape3D, Face, Edge, Sketch, Point } from "replicad";
import type { Font as OpentypeFont } from "opentype.js";
import { glyphFillPolygons } from "./glyphFill";

import type { KernelRequest, KernelResponse } from "./protocol";
import type {
  BooleanOp,
  ExportFormat,
  ExtrudeExtent,
  FaceSurface,
  FloatBuffer,
  MeshedEdges,
  MeshedFaces,
  RegenFeatureResult,
  RegenProfile,
  RegenStep,
  ProfileSegment,
  ResolvedEdgeRef,
  ResolvedFaceRef,
  ResolvedFeature,
  ThreadResolved,
  ResolvedFrame,
  ResolvedProfile,
  InterferenceDoc,
  InterferencePair,
  InterferenceResult,
} from "./types";
import { BUILD_VERSION, DRESSUP_DELTA_IDS, dressUpDeltaBase } from "./types";
import { builderKey, contentKey } from "./cache";
import { installFastTopology } from "./fastTopology";
import type { LoopCurve } from "../geom/exactLoops";
import { currentName, isRoundLoft, legacyNamesOf, profileWalls, type LegacyNames } from "./legacyNames";
import { segmentsStep, threadDepth, threadMesh, threadSegments } from "../geom/thread";
import { newell, type PolyMesh } from "../geom/polyMesh";
import { hexPrism, screwMesh } from "../geom/screwMesh";
import { wormMesh, wormWheelMesh } from "../geom/worm";
import { sealSlivers, type Sliver, type SliverMesh } from "../geom/sealSlivers";
import { expandToChains, expansionCount } from "../geom/edgeChains";
import { fitRing } from "../geom/ringFit";
import { fitRoundWall, type RoundWall, type WallSample } from "../geom/roundWall";
import {
  chamferLegs,
  chamferTriangle,
  filletCrossSection,
  inFaceDirection,
  isConvexEdge,
  isRightAngle,
  legFits,
  scaleAdd,
  wedgeRunOut,
} from "../geom/chamferWedge";
import {
  stripNameSuffixes,
  matchEdges,
  matchFace,
  matchFaces,
  type EdgeCandidate,
  type FaceCandidate,
  type NamedFaceCandidate,
  type NamedFaceRefFingerprint,
} from "./topoMatch";
import { assertNever } from "../lib/assertNever";
import { clamp } from "../lib/clamp";
import { vunit, vcross, vdot } from "../lib/vec3";
import { insetOutline, padOutline, ringEscapes } from "../geom/loftInset";

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let ocReady: Promise<void> | null = null;
/** A module compiled on the main thread (wasmModule.ts), if the client sent
 *  one in its "init" message before anything else. */
let precompiled: WebAssembly.Module | null = null;
type EmscriptenInit = (opts: {
  locateFile: () => string;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ) => object;
}) => Promise<unknown>;
function ensureOC(): Promise<void> {
  if (!ocReady) {
    // The emscripten factory accepts `locateFile` and `instantiateWasm`
    // overrides (not in its .d.ts). With a precompiled module only the
    // instantiation (a fresh heap) happens here.
    const init = opencascade as unknown as EmscriptenInit;
    const module = precompiled;
    // emscripten's factory never settles if a custom instantiation fails (a
    // phone that can't spare a new heap: "Out of memory: Cannot allocate Wasm
    // memory"), so that failure rejects the load itself, and every request
    // gets an error answer instead of waiting forever.
    let failInstantiate: (reason: unknown) => void = () => {};
    const instantiateFailed = new Promise<never>((_, reject) => (failInstantiate = reject));
    ocReady = Promise.race([
      init({
        locateFile: () => opencascadeWasm,
        ...(module
          ? {
              instantiateWasm: (imports, receive) => {
                WebAssembly.instantiate(module, imports).then(
                  (instance) => receive(instance, module),
                  (err) => failInstantiate(err),
                );
                return {};
              },
            }
          : {}),
      }),
      instantiateFailed,
    ]).then((OC) => {
      setOC(OC as Parameters<typeof setOC>[0]);
      installFastTopology();
    });
  }
  return ocReady;
}

/** The WASM heap's size in bytes. It only ever grows (memory.grow has no
 *  inverse), so this is the high-water mark of everything built here so far. */
function heapBytes(): number | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const memory: WebAssembly.Memory | undefined = (getOC() as any)?.wasmMemory;
    return memory?.buffer.byteLength;
  } catch {
    return undefined;
  }
}

/** Turn a thrown value into a readable message. OCCT's C++ exceptions reach JS
 *  as a `WebAssembly.Exception`, which says nothing by itself: the engine's
 *  `getExceptionMessage` gives the C++ type ("Standard_OutOfMemory") and the
 *  message, if any. The type alone tells running out of memory apart from a
 *  geometry failure (buildGuard's isOutOfMemory). This must never throw. */
function errorMessage(err: unknown): string {
  // `WebAssembly.Exception` isn't in TypeScript's DOM types.
  const WasmException = (WebAssembly as unknown as { Exception?: new (...args: never[]) => object }).Exception;
  if (!WasmException || !(err instanceof WasmException)) return err instanceof Error ? err.message : String(err);
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const oc = getOC() as any;
    const [type, message] = oc.getExceptionMessage(err) as [string, string | undefined];
    oc.decrementExceptionRefcount(err); // frees the C++ exception object
    return message ? `OCCT ${type}: ${message}` : `OCCT ${type}`;
  } catch {
    return "OCCT exception (undecoded)";
  }
}

// The bundled sketch font, loaded into replicad's text system once (lazily, only
// when a document actually extrudes text). Same asset the UI renders glyph
// previews from (`src/document/text.ts`), so the solid matches the preview.
const FONT_URL = `${import.meta.env.BASE_URL}fonts/Inter-Regular.ttf`;
let sketchFont: OpentypeFont | null = null;
let fontReady: Promise<void> | null = null;
function ensureFont(): Promise<void> {
  if (!fontReady) {
    fontReady = fetch(FONT_URL)
      .then((r) => r.arrayBuffer())
      .then((buf) => loadFont(buf))
      .then((font) => {
        sketchFont = font;
      });
  }
  return fontReady;
}

const MESH_OPTS = { tolerance: 0.05, angularTolerance: 30 };
/** The most a cylinder or cone turns between two strips of its mesh: 2π/96, what
 *  round walls looked like (and exported as) when they were 96-sided in the
 *  model itself. For those two only — the same limit on a freeform surface took
 *  one part two minutes to mesh. */
const ROUND_STEP = (2 * Math.PI) / 96;
/** A torus whose tube has at least this radius (mm) is a pipe's elbow, drawn like
 *  the pipe. Below it is a fillet, where that many strips would be wasted. */
const ELBOW_RADIUS = 10;

// Fuzzy tolerance (mm) applied to every boolean. OCCT booleans on thin-walled
// B-spline swept solids (this chute's tube∪scoop) are pathologically slow
// because near-tangent surface intersections are computed at machine precision;
// a small fuzzy value coalesces them and roughly HALVES each boolean's time.
// Must stay well below the smallest real feature. Measured on the chute doc:
//   0     -> booleans 9294/2923/1888ms  (baseline)
//   0.01  -> 4888/1253/998ms, geometry identical  ← chosen
//   0.05  -> BREAKS the ChuteWithScoop subtract (fuzzy > the thin ScoopInner
//            wall gap, so the cut degenerates)
// So 0.01 is the sweet spot: ~45% faster, no geometry change. Don't raise it
// without re-checking every boolean result.
const BOOL_FUZZY = 0.01;

// Fallback tolerances tried, in order, when a boolean comes back DEGENERATE (no
// solid at all). Two near-tangent B-spline surfaces — e.g. an inner offset loft
// held a uniform ~2.4mm inside its outer, the standard way to hollow an organic
// shell — make BRepAlgoAPI return an EMPTY shape at one tolerance and the right
// answer at another. Only ever step DOWN from BOOL_FUZZY: per the note above, a
// fuzzy value larger than the thinnest wall collapses the cut, so raising it
// would trade one silent failure for another.
const BOOL_FUZZY_FALLBACKS = [BOOL_FUZZY, 1e-3, 1e-4, 0] as const;

// The exception to "only step down", for unions. OCCT 8 returns an empty union
// of a round wall and a faceted one of the same radius (a revolved taper meeting
// a faceted bend) at 0.01 and at everything below it, where OCCT 7 managed at
// 0.01; at 0.02 it comes out right. A union can't lose a wall the way a cut can,
// and the result is kept only if its volume is one a union could have.
const UNION_FUZZY_WIDE = 0.02;

// Where a ROUND wall is involved, the tolerance has to be far tighter. Two such
// walls can run side by side within a few microns for a good way and still be
// different surfaces: a bent tube butted into a straight collar with 0.5 mm of
// overlap has its torus and the collar's cylinder 0.003 mm apart. At 0.01 OCCT
// takes them for one wall, and answers with nothing, or with just one of the two
// bodies. (Walls made of flat strips never came that close over an area.)
const ROUND_FUZZY = 1e-4;
const ROUND_FUZZIES = [ROUND_FUZZY, 0, 1e-3, BOOL_FUZZY, UNION_FUZZY_WIDE] as const;

// --- Topological naming (N2: OCCT construction history) ---
// A body carries a name map (face hashCode -> persistent name) built at creation
// and PROPAGATED through every operation via OCCT history (Generated/Modified/
// IsDeleted), so a face keeps its identity across rebuilds and edits. hashCodes
// are only build-local handles; the names are the stable identity.
//
// All geometry is authored directly in millimetres (no unit conversion) since
// that is OpenCascade's default working unit; STEP export declares "mm".
type NamedShape = { shape: Shape3D; names: Map<number, string> };
// `key` is a content hash of everything that produced this body (its feature's
// resolved params + the keys of the bodies it consumed). Two regens yield the
// same key for a body iff its geometry is identical — so it drives the mesh
// cache (skip re-tessellating unchanged bodies).
// `preview` marks a display-only body (a dress-up delta): nothing may reference
// it, so it is meshed for pixels alone — see the mesh loop, which skips the
// naming, surface-classification and clustering passes for it.
type Body = NamedShape & {
  id: string;
  key: string;
  preview?: boolean;
  /** Never split into parts, however many disjoint solids it holds. Set for
   *  the things whose lumps aren't parts in any useful sense: extruded text
   *  (one solid per glyph) and the live preview tool. */
  noSplit?: boolean;
  /** Built facet by facet (a thread, a screw, or a body one was booleaned
   *  into): booleans on it use the tight THREAD_FUZZY, and skip the
   *  coplanar-face merge. */
  faceted?: boolean;
  /** Rebuild this body grown by `d` all round — the boolean clearance offset
   *  for a generated body, whose facets OCCT's offsetter can't follow. Valid
   *  only while the body's key is still `key`: a transform or anything else
   *  that changes the body changes its key, and the offsetter is used again. */
  regrow?: { key: string; build: (d: number) => NamedShape };
  /** A moved copy of a cached screw (screwTemplate): mesh it by moving that
   *  screw's mesh, the way the shape was moved, instead of tessellating it
   *  again. Its faces and edges are the template's, in the same order. */
  meshCopy?: { templateKey: string; o: V3; down: V3; u: V3; prefix: string };
};

/** A cached screw's mesh, and its faces' and edges' build-local ids in
 *  explorer order — a moved copy lists its own in the same order, which is
 *  how a copy's mesh gets its ids. */
type TemplateMesh = { faces: MeshedFaces; edges: MeshedEdges; faceIds: number[]; edgeIds: number[] };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Topo = any; // a raw OCCT TopoDS_Shape (opencascade.js binding)
// OCCT 8 dropped TopoDS_Shape.HashCode; this is the hash replicad's own `hashCode`
// and its mesh groups use, so the two always agree.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hashOf = (t: Topo): number => (getOC() as any).ReplicadShapeHasher.HashCode(t, HASH_CODE_MAX);

/** Drain a TopTools_ListOfShape into an array (destructive; safe to consume). */
function drainList(list: Topo): Topo[] {
  const out: Topo[] = [];
  while (list.Size() > 0) {
    out.push(list.First());
    list.RemoveFirst();
  }
  return out;
}

/** Canonical name for an axis-aligned planar face (box faces): its outward
 *  normal direction, e.g. "+z". Stable across rebuilds and parameter changes. */
function axisFaceName(f: Face): string | null {
  if (f.geomType !== "PLANE") return null;
  const [x, y, z] = f.normalAt().normalized().toTuple();
  const axes: [string, number][] = [
    ["x", x],
    ["y", y],
    ["z", z],
  ];
  const dom = axes.reduce((a, b) => (Math.abs(b[1]) > Math.abs(a[1]) ? b : a));
  if (Math.abs(dom[1]) < 0.999) return null;
  return (dom[1] >= 0 ? "+" : "-") + dom[0];
}

/** Build a primitive solid and name its (axis-aligned) faces, scoped by id. */
function buildPrimitive(feature: Extract<ResolvedFeature, { type: "primitive" }>): NamedShape {
  const p = feature.params;
  let shape: Shape3D;
  switch (feature.kind) {
    case "box":
      shape = makeBaseBox(p.width, p.depth, p.height);
      break;
    case "cylinder":
      shape = makeCylinder(p.radius, p.height);
      break;
    case "sphere":
      shape = makeSphere(p.radius);
      break;
    default:
      // The cast this used to carry defeated the narrowing, so a fourth
      // PrimitiveKind compiled cleanly and failed at runtime instead.
      assertNever(feature.kind, "primitive kind");
  }
  // NB: replicad's 3D translate() deletes the original and returns a new shape.
  shape = shape.translate(p.x ?? 0, p.y ?? 0, p.z ?? 0) as Shape3D;
  // EVERY face gets a name: axis-aligned planar faces a directional one, the
  // rest a stable index (`f0`…). Naming all faces matters because an edge is
  // only referenceable when BOTH its faces are named — without this a cylinder's
  // side face was unnamed, so its rim edges couldn't be chamfered/filleted.
  const names = new Map<number, string>();
  const used = new Set<string>();
  let extra = 0;
  for (const f of shape.faces) {
    const dir = axisFaceName(f);
    const axis = dir ? `${feature.id}/${dir}` : null;
    const nm = axis && !used.has(axis) ? axis : `${feature.id}/f${extra++}`;
    used.add(nm);
    names.set(f.hashCode, nm);
  }
  return { shape, names };
}

/** Parse a STEP file's text into a body, seeding face names so downstream
 *  extrude-on-face / chamfer / the agent can reference them: axis-aligned planar
 *  faces get an axis name (`id/+z`), the rest a stable index name (`id/fN`).
 *  Names are kept unique within the body. (Sync — writes the text straight to
 *  OCCT's in-memory FS, no Blob round-trip.) */
function importStepNamed(source: string, id: string): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const fileName = `${id}.step`;
  oc.FS.writeFile(`/${fileName}`, new TextEncoder().encode(source));
  const reader = new oc.STEPControl_Reader();
  let shape: Shape3D;
  try {
    if (reader.ReadFile(fileName) !== oc.IFSelect_ReturnStatus.IFSelect_RetDone)
      throw new Error("Could not read STEP file");
    const progress = new oc.Message_ProgressRange();
    reader.TransferRoots(progress);
    progress.delete();
    shape = castAndDelete(reader.OneShape()) as Shape3D;
  } finally {
    oc.FS.unlink("/" + fileName);
    reader.delete();
  }
  const names = new Map<number, string>();
  const used = new Set<string>();
  shape.faces.forEach((f, i) => {
    const dir = axisFaceName(f);
    const axis = dir ? `${id}/${dir}` : null;
    const nm = axis && !used.has(axis) ? axis : `${id}/f${i}`;
    used.add(nm);
    names.set(f.hashCode, nm);
  });
  return { shape, names };
}

/** Combine several disjoint named solids into one body as an OCCT compound — no
 *  boolean (so it stays cheap for dozens of glyph lumps). Face hashCodes are
 *  preserved when added to a compound, so the merged name map stays valid. */
function compoundOf(pieces: NamedShape[]): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const comp = new oc.TopoDS_Compound();
  const builder = new oc.TopoDS_Builder();
  builder.MakeCompound(comp);
  const names = new Map<number, string>();
  for (const p of pieces) {
    builder.Add(comp, p.shape.wrapped);
    for (const [h, n] of p.names) names.set(h, n);
  }
  return { shape: castAndDelete(comp) as Shape3D, names };
}

/** The solid content of a shape that carries more than `minVolume` of material,
 *  as a compound — loose faces, shells and wires dropped, and with them the
 *  slivers a boolean between near-coincident solids leaves behind (a dress-up
 *  delta's clip reliably produces a speck or two at the box corners). Returns
 *  null when nothing survives — the usual case for the half of a delta that
 *  doesn't apply, since a convex edge only removes and a concave one only adds.
 *  The result is an independent COPY, so the caller can free the shape it came
 *  from; the name map is dropped, since these bodies are display-only and
 *  nothing may reference their faces. */
function solidsOnly(named: NamedShape, minVolume: number): NamedShape | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const comp = new oc.TopoDS_Compound();
  const builder = new oc.TopoDS_Builder();
  builder.MakeCompound(comp);
  const ex = new oc.TopExp_Explorer(
    named.shape.wrapped,
    oc.TopAbs_ShapeEnum.TopAbs_SOLID,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
  );
  let n = 0;
  for (; ex.More(); ex.Next()) {
    const props = new oc.GProp_GProps();
    oc.BRepGProp.VolumeProperties(ex.Current(), props, false, false, false);
    const volume = Math.abs(props.Mass());
    props.delete();
    if (volume <= minVolume) continue;
    builder.Add(comp, ex.Current());
    n++;
  }
  ex.delete();
  if (n === 0) return null;
  // The compound holds references INTO `named`; copy so it owns its geometry and
  // the caller's cleanup can't pull the ground out from under it.
  const shared: NamedShape = { shape: castAndDelete(comp) as Shape3D, names: new Map() };
  const owned = copyNamed(shared);
  shared.shape.delete();
  return owned;
}

/** Split a shape holding several disjoint solids into one NamedShape per solid,
 *  or null when there is nothing to split (0 or 1 solid). Each lump takes the
 *  part of the name map that names ITS faces, remapped by the copy — so a
 *  chamfer that referenced a face still finds it on whichever part now holds it.
 *  On a successful split the input shape is consumed. */
function splitLumps(named: NamedShape): NamedShape[] | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  // Count first: almost every body is one solid, and copying it only to
  // throw the copy away cost a full geometric copy per body per regen (50 ms
  // for a modelled screw).
  if (countSolids(named.shape) < 2) return null;
  const out: NamedShape[] = [];
  // Each lump is copied inside the loop: TopExp_Explorer.Current() is a
  // reference into the explorer, invalid the moment Next() is called.
  const ex = new oc.TopExp_Explorer(
    named.shape.wrapped,
    oc.TopAbs_ShapeEnum.TopAbs_SOLID,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
  );
  for (; ex.More(); ex.Next()) {
    const shape = castAndDelete(ex.Current()) as Shape3D;
    const names = new Map<number, string>();
    for (const f of shape.faces) {
      const nm = named.names.get(f.hashCode);
      if (nm) names.set(f.hashCode, nm);
    }
    // A sub-shape's faces share their parent's hash codes, so the lookup above
    // works; copyNamed then re-keys them onto the independent copy.
    out.push(copyNamed({ shape, names }));
  }
  ex.delete();
  if (out.length < 2) {
    for (const o of out) o.shape.delete();
    return null;
  }
  named.shape.delete();
  return out;
}

/** Sample an edge into world-space points (a fine polyline), via OCCT's
 *  tangential-deflection discretiser — the same method replicad uses to mesh
 *  edges. A straight edge yields its two ends; a curve, points along it. */
function sampleEdgePoints(edge: Edge, tol = 0.05, angTol = 0.15): V3[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const adaptor = new oc.BRepAdaptor_Curve(edge.wrapped);
  const d = new oc.GCPnts_TangentialDeflection(adaptor, tol, angTol);
  const pts: V3[] = [];
  for (let i = 1; i <= d.NbPoints(); i++) {
    const p = d.Value(i);
    pts.push([p.X(), p.Y(), p.Z()]);
  }
  d.delete();
  adaptor.delete();
  return pts;
}

/** Chain a wire's edges into one ordered ring of world points. Edges aren't
 *  guaranteed to come out in loop order, so segments are stitched by matching
 *  endpoints; the closing duplicate is dropped. */
function chainWirePoints(edges: Edge[]): V3[] {
  const near = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1e-4;
  const segs = edges.map((e) => sampleEdgePoints(e)).filter((s) => s.length >= 2);
  if (segs.length === 0) return [];
  const used = new Array(segs.length).fill(false);
  const ring: V3[] = [...segs[0]];
  used[0] = true;
  for (let n = 1; n < segs.length; n++) {
    const tail = ring[ring.length - 1];
    let found = false;
    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue;
      const s = segs[i];
      if (near(s[0], tail)) {
        ring.push(...s.slice(1));
        used[i] = true;
        found = true;
        break;
      }
      if (near(s[s.length - 1], tail)) {
        ring.push(...s.slice(0, -1).reverse());
        used[i] = true;
        found = true;
        break;
      }
    }
    if (!found) break;
  }
  if (ring.length > 1 && near(ring[0], ring[ring.length - 1])) ring.pop();
  return ring;
}

/** A sketch-style frame for a PLANAR face: the face's own centroid + normal, with
 *  an arbitrary but well-conditioned u/v pair spanning its plane. Lets a body
 *  face stand in for a sketch plane wherever the kernel needs a profile frame —
 *  faceting a profile, and intersecting a plane/face axis with it. */
function planarFaceFrame(origin: V3, normal: V3): ResolvedFrame {
  const n = vunit(normal);
  // A u axis perpendicular to the normal (cross with the world axis least aligned
  // with n, so the cross product is well-conditioned).
  const ax: V3 =
    Math.abs(n[0]) <= Math.abs(n[1]) && Math.abs(n[0]) <= Math.abs(n[2])
      ? [1, 0, 0]
      : Math.abs(n[1]) <= Math.abs(n[2])
        ? [0, 1, 0]
        : [0, 0, 1];
  const uAxis = vunit(vcross(n, ax));
  return { origin, uAxis, vAxis: vcross(n, uAxis), normal: n };
}

/** A body face as a profile to sweep. Straight and circular edges sweep to exact
 *  planes, cylinders and tori, so such a face is used as it is. Any other curve
 *  (a spline, where a round wall meets another) is flattened to a polyline:
 *  booleans against a swept spline are slow and fragile, the polyline's aren't.
 *  `sideName` names the walls of a face with round edges `wall{i}`: they used to
 *  be flattened and numbered `side{i}`, and a saved `side7` mustn't find
 *  whichever wall happens to be the seventh today. */
function bodyProfile(
  face: Face,
  normal: Vector,
): { face: Face; normal: Vector; sideName?: (edge: Edge) => string | undefined } {
  const kinds = new Set(face.edges.map((e) => e.geomType));
  if (kinds.size === 0 || (kinds.size === 1 && kinds.has("LINE"))) return { face, normal };
  if ([...kinds].every((k) => k === "LINE" || k === "CIRCLE")) {
    const index = new Map(face.edges.map((e, i) => [e.hashCode, i]));
    return { face, normal, sideName: (e) => `wall${index.get(e.hashCode) ?? "x"}` };
  }
  const frame = planarFaceFrame(face.center.toTuple() as V3, normal.toTuple() as V3);
  const { origin, uAxis, vAxis, normal: n } = frame;
  const toUv = (p: V3): [number, number] => {
    const d: V3 = [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]];
    return [d[0] * uAxis[0] + d[1] * uAxis[1] + d[2] * uAxis[2], d[0] * vAxis[0] + d[1] * vAxis[1] + d[2] * vAxis[2]];
  };
  const outer = chainWirePoints(face.clone().outerWire().edges).map(toUv);
  if (outer.length < 3) return { face, normal }; // couldn't flatten — keep the exact face
  const holes = face
    .innerWires()
    .map((w) => chainWirePoints(w.edges).map(toUv))
    .filter((r) => r.length >= 3);
  const flat = regionFace({ kind: "sketchRegion", outline: outer, holes, frame }, planeOf(frame));
  return { face: flat, normal: new Vector(n) };
}

/** Extrude a profile face along `dir` and name the result from MakePrism's
 *  history: the two caps (start/end) and one side face per profile edge. */
function prismFromFace(
  profileFace: Face,
  dir: Vector,
  signedDist: number,
  id: string,
  sideName?: (edge: Edge) => string | undefined,
): NamedShape {
  const oc = getOC();
  const vec = dir.normalized().multiply(signedDist);
  const builder = new oc.BRepPrimAPI_MakePrism(profileFace.wrapped, vec.wrapped, false, true);
  const shape = castAndDelete(builder.Shape()) as Shape3D;

  const capHashes = new Map<number, string>();
  capHashes.set(hashOf(builder.FirstShape()), `${id}/start`);
  capHashes.set(hashOf(builder.LastShape()), `${id}/end`);
  const sideByHash = new Map<number, string>();
  profileFace.edges.forEach((e, i) => {
    const name = `${id}/${sideName?.(e) ?? `side${i}`}`;
    for (const g of drainList(builder.Generated(e.wrapped))) sideByHash.set(hashOf(g), name);
  });

  // namesFromHistory gives any face history missed a stable `f{n}` fallback so
  // every face (and therefore every edge) stays referenceable.
  const { names } = namesFromHistory(shape, id, capHashes, sideByHash);
  builder.delete();
  return { shape, names };
}

/** Whether a profile's outer boundary touches the axis line. */
function touchesAxis(profileFace: Face, axisOrigin: number[], axisDir: number[]): boolean {
  const ad = vunit(axisDir as V3);
  const off = (p: V3) => {
    const d: V3 = [p[0] - axisOrigin[0], p[1] - axisOrigin[1], p[2] - axisOrigin[2]];
    const k = vdot(d, ad);
    return Math.hypot(d[0] - k * ad[0], d[1] - k * ad[1], d[2] - k * ad[2]);
  };
  // NB: outerWire() deletes its receiver, so it gets a clone.
  return profileFace
    .clone()
    .outerWire()
    .edges.some((e) => sampleEdgePoints(e).some((p) => off(p) < 1e-4));
}

/** Revolve a profile face around an axis by `angleRad`, naming the result from
 *  MakeRevol's history: the swept side faces (one per profile edge) and, for a
 *  partial revolve, the two caps.
 *
 *  A profile clear of the axis and without holes used to be built as a faceted
 *  loft whose faces were numbered `f{n}` in no meaningful order, and saved names
 *  hold those. Its faces are `wall{i}`/`ring{n}` now, so an old `f12` can't land
 *  on an unrelated face; it is found again by position (see resolveRefs). */
function revolveFromFace(
  profileFace: Face,
  axisOrigin: number[],
  axisDir: number[],
  angleRad: number,
  symmetric: boolean,
  id: string,
  sideName?: (edge: Edge) => string | undefined,
): NamedShape {
  const pieces = splitAtAxis(profileFace, axisOrigin, axisDir, sideName);
  if (pieces) {
    // Each side of the axis is a sound solid of its own; together they are the
    // whole. The first keeps the plain names, so nothing is named twice.
    const solids = pieces.map(({ face, nameOf }, i) => {
      const part = spinFace(face, axisOrigin, axisDir, angleRad, symmetric, id, face.edges.map(nameOf), "ring");
      if (i > 0) for (const [h, name] of part.names) part.names.set(h, `${name}-part${i + 1}`);
      return part;
    });
    const whole = solids.reduce((a, b) => {
      const sum = booleanRetrying("fuse", a, b);
      a.shape.delete();
      b.shape.delete();
      return sum;
    });
    return unifyBody(whole);
  }
  const wasFaceted = profileFace.wires.length === 1 && !touchesAxis(profileFace, axisOrigin, axisDir);
  // Named on the profile as drawn: a symmetric revolve sweeps a rotated copy,
  // whose edges keep their order but not their place.
  const edgeNames = profileFace.edges.map((e, i) => (wasFaceted ? `wall${i}` : (sideName?.(e) ?? `side${i}`)));
  return spinFace(profileFace, axisOrigin, axisDir, angleRad, symmetric, id, edgeNames, wasFaceted ? "ring" : "f");
}

/** A profile the axis runs THROUGH, cut along it into the pieces on either side;
 *  null when it lies on one side (the usual case). OCCT won't spin such a profile
 *  whole: its two sides would sweep through each other. */
function splitAtAxis(
  profileFace: Face,
  axisOrigin: number[],
  axisDir: number[],
  sideName?: (edge: Edge) => string | undefined,
): { face: Face; nameOf: (edge: Edge) => string }[] | null {
  const ad = vunit(axisDir as V3);
  const n = vunit(profileFace.normalAt().toTuple() as V3);
  if (Math.abs(vdot(ad, n)) > 1e-6) return null;
  const across = vcross(ad, n);
  const from = (p: V3): V3 => [p[0] - axisOrigin[0], p[1] - axisOrigin[1], p[2] - axisOrigin[2]];
  let [lo, hi, reach] = [0, 0, 0];
  for (const e of profileFace.edges) {
    for (const p of sampleEdgePoints(e)) {
      const d = from(p);
      lo = Math.min(lo, vdot(d, across));
      hi = Math.max(hi, vdot(d, across));
      reach = Math.max(reach, Math.hypot(...d));
    }
  }
  if (lo > -1e-4 || hi < 1e-4) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const size = 2 * reach + 1;
  const at = (along: number, out: number): V3 => [
    axisOrigin[0] + along * ad[0] + out * across[0],
    axisOrigin[1] + along * ad[1] + out * across[1],
    axisOrigin[2] + along * ad[2] + out * across[2],
  ];
  const pieces: { face: Face; nameOf: (edge: Edge) => string }[] = [];
  for (const side of [size, -size]) {
    const half = makePolygon([at(-size, 0), at(size, 0), at(size, side), at(-size, side)] as Point[]);
    const progress = new oc.Message_ProgressRange();
    const args = new oc.NCollection_List_TopoDS_Shape();
    args.Append(profileFace.wrapped);
    const tools = new oc.NCollection_List_TopoDS_Shape();
    tools.Append(half.wrapped);
    const builder = new oc.BRepAlgoAPI_Common();
    builder.SetArguments(args);
    builder.SetTools(tools);
    builder.SetNonDestructive(true);
    builder.Build(progress);
    const names = new Map<number, string>();
    profileFace.edges.forEach((e, i) => {
      const name = sideName?.(e) ?? `side${i}`;
      const images = drainList(builder.Modified(e.wrapped));
      if (images.length === 0) names.set(e.hashCode, name);
      else for (const img of images) names.set(hashOf(img), name);
    });
    // The cut itself lies on the axis and sweeps nothing.
    const nameOf = (e: Edge) => names.get(e.hashCode) ?? "axis";
    for (const face of (castAndDelete(builder.Shape()) as Shape3D).faces) pieces.push({ face, nameOf });
    for (const o of [builder, args, tools, progress, half]) o.delete();
  }
  return pieces.length > 1 ? pieces : null;
}

/** Sweep one face about the axis, naming the faces its edges sweep by
 *  `edgeNames` and any OCCT doesn't report by `unreported` and a number. */
function spinFace(
  profileFace: Face,
  axisOrigin: number[],
  axisDir: number[],
  angleRad: number,
  symmetric: boolean,
  id: string,
  edgeNames: string[],
  unreported: string,
): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const pnt = new oc.gp_Pnt(axisOrigin[0], axisOrigin[1], axisOrigin[2]);
  const dir = new oc.gp_Dir(axisDir[0], axisDir[1], axisDir[2]);
  const ax1 = new oc.gp_Ax1(pnt, dir);

  // For a symmetric revolve, pre-rotate the profile by −angle/2 about the axis,
  // then sweep +angle, so the solid straddles the profile plane (it spans
  // −angle/2 .. +angle/2 instead of 0 .. +angle). We rebind `face` to the
  // rotated face so the side-naming below keys off the edges that are actually
  // revolved — the transform produces fresh TopoDS_Edges, but the rigid rotation
  // preserves the wire's edge order, so `side{i}` indices stay consistent with
  // the non-symmetric case.
  let face = profileFace;
  let rotated: Face | null = null;
  if (symmetric) {
    const trsf = new oc.gp_Trsf();
    trsf.SetRotation(ax1, -angleRad / 2);
    const xf = new oc.BRepBuilderAPI_Transform(profileFace.wrapped, trsf, true);
    rotated = castAndDelete(xf.Shape()) as Face;
    face = rotated;
    xf.delete();
    trsf.delete();
  }

  const builder = new oc.BRepPrimAPI_MakeRevol(face.wrapped, ax1, angleRad, false);
  const shape = castAndDelete(builder.Shape()) as Shape3D;

  const capHashes = new Map<number, string>();
  try {
    capHashes.set(hashOf(builder.FirstShape()), `${id}/start`);
  } catch {
    /* full revolve: no caps */
  }
  try {
    capHashes.set(hashOf(builder.LastShape()), `${id}/end`);
  } catch {
    /* full revolve: no caps */
  }
  const sideByHash = new Map<number, string>();
  face.edges.forEach((e, i) => {
    for (const g of drainList(builder.Generated(e.wrapped))) sideByHash.set(hashOf(g), `${id}/${edgeNames[i]}`);
  });

  // namesFromHistory gives any face NOT reported by Generated a stable `f{n}`
  // fallback. This matters for a full 360° revolve: OCCT's Generated() reports
  // the swept cylindrical/conical faces but NOT the planar ones (disks/annuli
  // swept by radial profile edges), so without a fallback those faces stay
  // unnamed — and an edge is only nameable when BOTH its faces are named, so
  // their circular edges couldn't be chamfered/filleted.
  const { names } = namesFromHistory(shape, id, capHashes, sideByHash, unreported);
  builder.delete();
  ax1.delete();
  dir.delete();
  pnt.delete();
  rotated?.delete();
  return { shape, names };
}

type RegionProfile = Extract<ResolvedProfile, { kind: "sketchRegion" }>;

type V3 = [number, number, number];
/** Map a frame-local (u,v) point to world. */
function frameToWorld(f: ResolvedFrame, p: [number, number]): [number, number, number] {
  return [
    f.origin[0] + p[0] * f.uAxis[0] + p[1] * f.vAxis[0],
    f.origin[1] + p[0] * f.uAxis[1] + p[1] * f.vAxis[1],
    f.origin[2] + p[0] * f.uAxis[2] + p[1] * f.vAxis[2],
  ];
}

/** Build a replicad Plane whose (x, y) basis is EXACTLY the frame's
 *  (uAxis, vAxis). replicad derives the plane's y as `normal × xDir`, so we pass
 *  `normal = uAxis × vAxis` to guarantee y === vAxis. This matters because the
 *  "front" datum frame is left-handed (its normal = −(uAxis × vAxis)), so passing
 *  `frame.normal` would mirror all built geometry in v relative to how the sketch
 *  renders (`uvToWorld` uses the frame's own uAxis/vAxis). */
function planeOf(f: ResolvedFrame): Plane {
  return new Plane(f.origin, f.uAxis, vcross(f.uAxis as V3, f.vAxis as V3));
}

/** Build a closed profile Drawing for a region. Prefers the exact curve
 *  `segments` (true lines + arcs → a smooth circular/arc cross-section) and
 *  falls back to the faceted polyline `outline`. */
function profileDrawing(profile: RegionProfile) {
  if (profile.segments && profile.segmentStart) {
    let pen = draw().movePointerTo(profile.segmentStart);
    for (const s of profile.segments) {
      pen = s.kind === "line" ? pen.lineTo(s.to) : pen.threePointsArcTo(s.to, s.mid);
    }
    return pen.close();
  }
  const outline = profile.outline;
  if (outline.length < 3) throw new Error("profile needs at least 3 points");
  let pen = draw().movePointerTo(outline[0]);
  for (let i = 1; i < outline.length; i++) pen = pen.lineTo(outline[i]);
  return pen.close();
}

/** A closed polyline ring (uv) as a Drawing — used to subtract region holes. */
function ringDrawing(ring: [number, number][]) {
  const closed = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
  const pts = closed ? ring.slice(0, -1) : ring;
  let pen = draw().movePointerTo(pts[0]);
  for (let i = 1; i < pts.length; i++) pen = pen.lineTo(pts[i]);
  return pen.close();
}

/** The region as a Drawing with its island `holes` cut out — a proper
 *  face-with-holes (frame/annulus) rather than a solid outer outline. Falls
 *  back to the plain outer profile when the region has no holes. */
function regionDrawing(profile: RegionProfile) {
  let d = profileDrawing(profile);
  for (const hole of profile.holes ?? []) {
    if (hole.length >= 3) d = d.cut(ringDrawing(hole));
  }
  return d;
}

/** The single fillable Face for a region, holes included. A plain (hole-free)
 *  Drawing sketches to a Sketch/CompoundSketch with `.face()`; once holes are
 *  cut, `sketchOnPlane` yields a `Sketches` collection whose lone member is the
 *  face-with-holes — unwrap it. */
function regionFace(profile: RegionProfile, plane: Plane): Face {
  if (profile.curves) return exactRegionFace(profile.curves, profile.frame);
  const sk = regionDrawing(profile).sketchOnPlane(plane) as unknown as {
    face?: () => Face;
    sketches?: Array<{ face?: () => Face }>;
  };
  if (typeof sk.face === "function") return sk.face();
  const parts = (sk.sketches ?? []).filter((s) => typeof s.face === "function");
  if (parts.length === 1) return parts[0].face!();
  throw new Error("region profile did not resolve to a single face");
}

/** Which way round exactRegionFace builds a loop (a lone circle: always CCW). */
function loopIsCcw(loop: LoopCurve[]): boolean {
  let area = 0;
  for (const c of loop) {
    if (c.kind === "circle") return true;
    const via = c.kind === "arc" ? [c.from, c.mid, c.to] : [c.from, c.to];
    for (let i = 0; i + 1 < via.length; i++) area += via[i][0] * via[i + 1][1] - via[i + 1][0] * via[i][1];
  }
  return area > 0;
}

/** A region's face from its exact lines, arcs and circles. */
function exactRegionFace(curves: NonNullable<RegionProfile["curves"]>, frame: ResolvedFrame): Face {
  // A hole's wire has to run the other way round from the outline's, or OCCT
  // takes the hole for more material.
  const ccw = loopIsCcw(curves.outline);
  return makeFace(
    exactWire(curves.outline, frame),
    curves.holes.map((h) => {
      const w = exactWire(h, frame);
      return loopIsCcw(h) === ccw ? (castAndDelete(w.wrapped.Reversed()) as typeof w) : w;
    }),
  );
}

/** A loop of exact curves as a wire in its plane. */
function exactWire(loop: LoopCurve[], frame: ResolvedFrame) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const at = (p: [number, number]) => frameToWorld(frame, p);
  return assembleWire(
    loop.map((c) => {
      if (c.kind === "line") return makeLine(at(c.from), at(c.to));
      if (c.kind === "arc") return makeThreePointArc(at(c.from), at(c.mid), at(c.to));
      // Every circle starts at the sketch's u axis, so two walls meant to be
      // the same cylinder have their seams in the same place.
      const o = at(c.c);
      const n = vcross(frame.uAxis as V3, frame.vAxis as V3);
      const [reg, gc] = localGC();
      const axes = reg(
        new oc.gp_Ax2(
          reg(new oc.gp_Pnt(o[0], o[1], o[2])),
          reg(new oc.gp_Dir(n[0], n[1], n[2])),
          reg(new oc.gp_Dir(frame.uAxis[0], frame.uAxis[1], frame.uAxis[2])),
        ),
      );
      const made = reg(new oc.BRepBuilderAPI_MakeEdge(reg(new oc.gp_Circ(axes, c.r))));
      const edge = castAndDelete(made.Edge()) as Edge;
      gc();
      return edge;
    }),
  );
}

/** Names the walls of an exact profile: from a profile edge to the curve it was
 *  built from, by the point half way along it. */
function exactEdgeNamer(profile: RegionProfile): ((edge: Edge) => string | undefined) | undefined {
  const walls = profileWalls(profile);
  if (!walls || !profile.curves) return undefined;
  const { origin, uAxis, vAxis } = profile.frame;
  const named = [
    ...profile.curves.outline.map((c, i) => ({ c, name: walls.outline[i] })),
    ...profile.curves.holes.flatMap((h, k) => h.map((c, i) => ({ c, name: walls.holes[k][i] }))),
  ];
  return (edge) => {
    const p = edge.pointAt(0.5).toTuple() as V3;
    const d: V3 = [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]];
    const u = vdot(d, uAxis as V3);
    const v = vdot(d, vAxis as V3);
    let best: { d: number; name: string } | undefined;
    for (const { c, name } of named) {
      const off =
        c.kind === "circle"
          ? Math.abs(Math.hypot(u - c.c[0], v - c.c[1]) - c.r)
          : c.kind === "arc"
            ? Math.hypot(u - c.mid[0], v - c.mid[1])
            : Math.hypot(u - (c.from[0] + c.to[0]) / 2, v - (c.from[1] + c.to[1]) / 2);
      // A whole circle is its own loop, so only a closed edge can be one.
      if ((c.kind === "circle") !== edge.isClosed) continue;
      if (off < 1e-4 && (!best || off < best.d)) best = { d: off, name };
    }
    return best?.name;
  };
}

/** Resolve `shape`'s faces to a name map, given hash→name maps for the swept
 *  side faces and the start/end caps; anything unmapped gets a stable `f{n}`. */
function namesFromHistory(
  shape: Shape3D,
  id: string,
  caps: Map<number, string>,
  sides: Map<number, string>,
  other = "f",
): NamedShape {
  const names = new Map<number, string>();
  let extra = 0;
  for (const f of shape.faces) {
    const h = f.hashCode;
    if (caps.has(h)) names.set(h, caps.get(h)!);
    else if (sides.has(h)) names.set(h, sides.get(h)!);
    else names.set(h, `${id}/${other}${extra++}`);
  }
  return { shape, names };
}

/** Sweep a profile region along a path (a wire built from baked 2D points: a
 *  B-spline when `smooth`, else a polyline). Built on raw OCCT
 *  `BRepOffsetAPI_MakePipeShell` so the result's faces are named from history:
 *  one side face per profile edge (`Generated`) + the two caps. */
function sweepBody(
  profile: RegionProfile,
  path: Extract<ResolvedFeature, { type: "sweep" }>["path"],
  id: string,
): NamedShape {
  if (path.points.length < 2) throw new Error("sweep: path needs at least 2 points");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  // Spine wire from the path (open drawing → wire). A spline path is rebuilt
  // from its exact cubic-Bézier spans, so the spine is geometrically identical
  // to the curve the sketch shows. An arc fits ONE continuous interpolating
  // spline through its samples (chaining per-segment `smoothSplineTo` has no
  // global view and collapses to a near-polyline). A line stays a polyline.
  const pathPlane = planeOf(path.frame);
  let spineDrawing;
  if (path.beziers && path.beziers.length) {
    let pen = draw().movePointerTo(path.points[0]);
    for (const b of path.beziers) pen = pen.cubicBezierCurveTo(b.end, b.c1, b.c2);
    spineDrawing = pen.done();
  } else if (path.smooth && path.points.length >= 3) {
    spineDrawing = drawPointsInterpolation(path.points);
  } else {
    let pen = draw().movePointerTo(path.points[0]);
    for (let i = 1; i < path.points.length; i++) pen = pen.lineTo(path.points[i]);
    spineDrawing = pen.done();
  }
  const spineWire = (spineDrawing.sketchOnPlane(pathPlane) as unknown as Sketch).wire;

  // The profile is swept from where it was drawn, on its own sketch plane (as
  // Onshape does). Re-placing it at the spine start by its sketch-local (u,v)
  // counted its offset from the sketch origin twice and picked an arbitrary
  // in-plane rotation. MakePipeShell sweeps a profile WIRE (then MakeSolid caps it).
  const profileWire = (profileDrawing(profile).sketchOnPlane(planeOf(profile.frame)) as unknown as Sketch).wire;

  const builder = new oc.BRepOffsetAPI_MakePipeShell(spineWire.wrapped);
  builder.Add(profileWire.wrapped, false, true);
  const progress = new oc.Message_ProgressRange();
  builder.Build(progress);
  builder.MakeSolid();
  const shape = castAndDelete(builder.Shape()) as Shape3D;

  const sides = new Map<number, string>();
  profileWire.edges.forEach((e, i) => {
    for (const g of drainList(builder.Generated(e.wrapped))) sides.set(hashOf(g), `${id}/side${i}`);
  });
  const caps = new Map<number, string>();
  try {
    caps.set(hashOf(builder.FirstShape()), `${id}/start`);
  } catch {
    /* no start cap */
  }
  try {
    caps.set(hashOf(builder.LastShape()), `${id}/end`);
  } catch {
    /* no end cap */
  }

  const res = namesFromHistory(shape, id, caps, sides);
  progress.delete();
  builder.delete();
  return res;
}

/** Loft through 2+ profile regions (in order) into a solid. Built on raw OCCT
 *  `BRepOffsetAPI_ThruSections` so faces are named from history: one lateral
 *  face per section edge (`GeneratedFace`) + the start/end caps. */
function loftBody(profiles: RegionProfile[], id: string, ruled = false): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const round = isRoundLoft(profiles);
  const wires = profiles.map((p) =>
    round
      ? exactWire(p.curves!.outline, p.frame)
      : (profileDrawing(p).sketchOnPlane(planeOf(p.frame)) as unknown as Sketch).wire,
  );
  const builder = new oc.BRepOffsetAPI_ThruSections(true, ruled, 1e-6); // solid
  for (const w of wires) builder.AddWire(w.wrapped);
  const progress = new oc.Message_ProgressRange();
  builder.Build(progress);
  const shape = castAndDelete(builder.Shape()) as Shape3D;

  // Lateral faces: each edge of the first section generates one side face strip.
  const sides = new Map<number, string>();
  wires[0].edges.forEach((e, i) => {
    const gf = builder.GeneratedFace(e.wrapped);
    if (gf && !gf.IsNull()) sides.set(hashOf(gf), `${id}/side${i}`);
  });
  const caps = new Map<number, string>();
  try {
    caps.set(hashOf(builder.FirstShape()), `${id}/start`);
  } catch {
    /* no start cap */
  }
  try {
    caps.set(hashOf(builder.LastShape()), `${id}/end`);
  } catch {
    /* no end cap */
  }

  const res = namesFromHistory(shape, id, caps, sides);
  progress.delete();
  builder.delete();
  return res;
}

/** A region profile's `edgeNames` as a lookup from a built profile-face edge
 *  to its fixed name: by the edge's midpoint in the frame's (u, v), which is
 *  exact for the straight edges a polyline profile is made of. Undefined when
 *  the profile names nothing. */
function profileEdgeNamer(profile: RegionProfile): ((edge: Edge) => string | undefined) | undefined {
  const en = profile.edgeNames;
  if (!en) return undefined;
  const { origin, uAxis, vAxis } = profile.frame;
  const CELL = 1e-3;
  const cell = (u: number, v: number) => `${Math.round(u / CELL)},${Math.round(v / CELL)}`;
  const byCell = new Map<string, { u: number; v: number; name: string }[]>();
  const add = (ring: [number, number][], names: (string | null)[] | null | undefined) => {
    if (!names) return;
    const n =
      ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
        ? ring.length - 1
        : ring.length;
    for (let i = 0; i < n; i++) {
      const name = names[i];
      if (!name) continue;
      const a = ring[i];
      const b = ring[(i + 1) % n];
      const u = (a[0] + b[0]) / 2;
      const v = (a[1] + b[1]) / 2;
      const k = cell(u, v);
      const list = byCell.get(k);
      if (list) list.push({ u, v, name });
      else byCell.set(k, [{ u, v, name }]);
    }
  };
  add(profile.outline, en.outline);
  (profile.holes ?? []).forEach((h, i) => add(h, en.holes?.[i]));
  if (byCell.size === 0) return undefined;
  const toUv = (p: V3): [number, number] => {
    const d: V3 = [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]];
    return [vdot(d, uAxis as V3), vdot(d, vAxis as V3)];
  };
  return (edge) => {
    const a = toUv(edge.startPoint.toTuple() as V3);
    const b = toUv(edge.endPoint.toTuple() as V3);
    const u = (a[0] + b[0]) / 2;
    const v = (a[1] + b[1]) / 2;
    const cu = Math.round(u / CELL);
    const cv = Math.round(v / CELL);
    let best: { d: number; name: string } | undefined;
    for (let du = -1; du <= 1; du++)
      for (let dv = -1; dv <= 1; dv++)
        for (const c of byCell.get(`${cu + du},${cv + dv}`) ?? []) {
          const d = Math.hypot(c.u - u, c.v - v);
          if (d < 1e-5 && (!best || d < best.d)) best = { d, name: c.name };
        }
    return best?.name;
  };
}

/** Resolve a sketch-region profile to the OCCT face it extrudes and the
 *  outward direction (its frame normal). */
function sketchRegionFace(
  profile: Extract<ResolvedFeature, { type: "extrude" }>["profiles"][number] & { kind: "sketchRegion" },
): { face: Face; normal: Vector } {
  const { outline, frame } = profile;
  if (outline.length < 3) throw new Error("extrude: profile needs at least 3 points");
  const face = regionFace(profile, planeOf(frame));
  return { face, normal: new Vector(frame.normal) };
}

/** Build a closed 2D blueprint from a flattened polygon ring (already in the
 *  sketch's u,v convention), dropping the clipper's duplicated closing point. */
function ringToBlueprint(ring: [number, number][]): Blueprint {
  const closed = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
  const pts = closed ? ring.slice(0, -1) : ring;
  const sk = new BlueprintSketcher();
  sk.movePointerTo(pts[0]);
  for (let i = 1; i < pts.length; i++) sk.lineTo(pts[i]);
  return sk.close();
}

/** Bake a text profile to OCCT faces — one per fillable glyph polygon, each
 *  carrying its counters as inner hole wires — plus the sketch-plane normal.
 *  The glyph outlines are resolved in 2D first (`glyphFillPolygons`) so that
 *  overlapping / self-intersecting strokes fill correctly (the stem∩arch of
 *  h/m/n, the crossing strokes of v/w/x/y, the bowl of e, the t crossbar; see
 *  src/kernel/glyphFill.ts for the root cause). Curves become fine polylines.
 *  Each polygon is built at the origin baseline-left, then rotated (CCW about
 *  the anchor) and translated to the entity's u,v anchor — matching the
 *  on-screen preview. Requires `ensureFont()` to have resolved first. */
function sketchTextFaces(
  profile: Extract<ResolvedFeature, { type: "extrude" }>["profiles"][number] & { kind: "sketchText" },
): {
  faces: Face[];
  normal: Vector;
} {
  const { value, height, rotation, anchor, frame } = profile;
  if (!sketchFont) throw new Error("extrude: text font not loaded");
  const path = sketchFont.getPath(value, 0, 0, height);
  // Flatten tolerance scales with text height so facets stay small but the face
  // count stays modest (a denser flatten makes the per-glyph extrude/mesh slow).
  const polygons = glyphFillPolygons(path.commands, Math.max(0.1, height * 0.04));
  const rotationDeg = (rotation * 180) / Math.PI;
  const plane = planeOf(frame);
  const faces: Face[] = [];
  for (const polygon of polygons) {
    const rings = polygon.filter((r) => r.length >= 3); // [outer, ...holes]
    if (rings.length === 0) continue;
    let bps = rings.map(ringToBlueprint);
    if (rotation) bps = bps.map((b) => b.rotate(rotationDeg, [0, 0]));
    bps = bps.map((b) => b.translate(anchor[0], anchor[1]));
    const sketch = bps.length > 1 ? new CompoundBlueprint(bps).sketchOnPlane(plane) : bps[0].sketchOnPlane(plane);
    faces.push(sketch.face());
  }
  if (faces.length === 0) throw new Error("extrude: text produced no glyphs");
  return { faces, normal: new Vector(frame.normal) };
}

/** Characteristic size of a shape: its bounding-box diagonal. Geometric
 *  re-matching judges distances relative to this. */
function bboxDiagonal(shape: Shape3D): number {
  const [min, max] = shape.boundingBox.bounds;
  return Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
}

/** A non-fatal, per-feature notice (reference re-matched / partially lost),
 *  surfaced in the timeline next to the feature. */
type Warn = (msg: string) => void;

/** Resolve a face reference to its OCCT face and outward normal.
 *  Resolution order (the topological-naming strategy):
 *  1. the persistent name (survives most edits via construction history);
 *  2. if the name is gone (an upstream edit split/merged/renamed topology),
 *     a SCORED geometric match against the stored fingerprint (centroid +
 *     normal), rejected when nothing is plausibly the same face — a warning
 *     is emitted on success, a descriptive error thrown on rejection;
 *  3. a legacy ref with no name at all keeps the old unconditional
 *     nearest-centroid behaviour (no fingerprint to judge plausibility by). */
function bodyProfileFace(
  src: Body,
  faceName: string | undefined,
  center: [number, number, number],
  refNormal?: [number, number, number],
  warn?: Warn,
  what = "face",
): { face: Face; normal: Vector } {
  const faces = src.shape.faces;
  if (faces.length === 0) throw new Error(`${what}: source body has no faces`);
  if (faceName) {
    for (const f of faces) {
      if (src.names.get(f.hashCode) === faceName) return { face: f, normal: f.normalAt() };
    }
    const round = roundFaceFor(faceName, { center, normal: refNormal }, faces, (k) => src.names.get(faces[k].hashCode));
    if (round !== null) return { face: faces[round], normal: faces[round].normalAt() };
    // Name gone — geometric fallback with a plausibility threshold.
    const candidates: FaceCandidate[] = faces.map((f) => ({
      center: f.center.toTuple() as [number, number, number],
      normal: f.geomType === "PLANE" ? (f.normalAt().normalized().toTuple() as [number, number, number]) : undefined,
    }));
    const m = matchFace({ center, normal: refNormal }, candidates, bboxDiagonal(src.shape));
    if (!m) {
      throw new Error(
        `${what} "${faceName}" no longer exists on the body and nothing similar was found — edit the feature to re-pick it`,
      );
    }
    const face = faces[m.index];
    const nowName = src.names.get(face.hashCode);
    warn?.(
      `${what} "${faceName}" was renamed by an upstream edit; re-matched geometrically${nowName ? ` (now "${nowName}")` : ""}`,
    );
    return { face, normal: face.normalAt() };
  }
  // Legacy centre-only reference: nearest centroid, as before.
  let best: Face = faces[0];
  let bestDist = Infinity;
  for (const f of faces) {
    const c = f.center.toTuple();
    const d = (c[0] - center[0]) ** 2 + (c[1] - center[1]) ** 2 + (c[2] - center[2]) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = f;
    }
  }
  return { face: best, normal: best.normalAt() };
}

/** The line two planes (each `origin` + `normal`) share, or null if parallel —
 *  same math as `planeIntersectionLine` in document/planes.ts. `origin` is the
 *  foot of the perpendicular from the world origin onto that line. */
function intersectPlanes(o1: V3, n1: V3, o2: V3, n2: V3): { origin: V3; dir: V3 } | null {
  const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const dir = cross(n1, n2);
  const denom = dot(dir, dir);
  if (denom < 1e-12) return null;
  const d1 = dot(n1, o1),
    d2 = dot(n2, o2);
  const t1 = cross(n2, dir),
    t2 = cross(dir, n1);
  const origin: V3 = [
    (d1 * t1[0] + d2 * t2[0]) / denom,
    (d1 * t1[1] + d2 * t2[1]) / denom,
    (d1 * t1[2] + d2 * t2[2]) / denom,
  ];
  return { origin, dir };
}

/** Resolve a body face armed as a revolve axis to a world line (origin + dir):
 *  a planar face → the line where its plane meets the profile plane; a
 *  cylindrical/conical face → that surface's own central axis. A reference saved
 *  to a flat strip of such a wall keeps turning about that strip's line. */
function faceRevolveAxis(
  body: Body,
  faceName: string | undefined,
  center: V3,
  profileFrame: RegionProfile["frame"],
  refNormal?: V3,
  warn?: Warn,
): { origin: V3; dir: V3 } {
  const { face } = bodyProfileFace(body, faceName, center, refNormal, warn, "revolve axis face");
  const strip = savedStrip(face, { center, normal: refNormal });
  const stripLine = strip && intersectPlanes(strip.point, strip.normal, profileFrame.origin, profileFrame.normal);
  if (stripLine) return stripLine;
  const gt = face.geomType;
  if (gt === "CYLINDRE" || gt === "CONE") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const oc = getOC() as any;
    const ad = new oc.BRepAdaptor_Surface(face.wrapped, false);
    const ax1 = gt === "CYLINDRE" ? ad.Cylinder().Axis() : ad.Cone().Axis();
    const loc = ax1.Location();
    const d = ax1.Direction();
    const out = { origin: [loc.X(), loc.Y(), loc.Z()] as V3, dir: [d.X(), d.Y(), d.Z()] as V3 };
    ad.delete();
    return out;
  }
  // Planar (or any other) face: intersect its plane with the profile plane.
  const line = intersectPlanes(
    face.center.toTuple(),
    face.normalAt().toTuple(),
    profileFrame.origin,
    profileFrame.normal,
  );
  if (!line) throw new Error("revolve: axis face is parallel to the profile plane (no intersection line)");
  return line;
}

/** Resolve a body edge armed as a revolve axis to a world line (origin + dir).
 *  The edge must be STRAIGHT — a circular/spline edge isn't a line, so there'd be
 *  no axis to spin about. Re-found by persistent name first, then the stored
 *  mid/length fingerprint, sharing the dress-up resolver so a renamed edge
 *  behaves the same here as it does for a fillet. */
function edgeRevolveAxis(
  body: Body,
  edgeName: string | undefined,
  ref: { mid?: V3; length?: number },
  warn?: Warn,
): { origin: V3; dir: V3 } {
  if (!edgeName) throw new Error("revolve: axis edge has no name — edit the feature to re-pick it");
  const { hits, lost } = resolveDressUpEdges(body, [edgeName], [{ name: edgeName, ...ref }], warn);
  if (lost.length || hits.length === 0) {
    throw new Error(
      `revolve: axis edge "${edgeName}" no longer exists on the body and nothing similar was found — edit the feature to re-pick it`,
    );
  }
  const edge = hits[0];
  if (edge.geomType !== "LINE") throw new Error("revolve: axis edge must be straight (a curved edge isn't an axis)");
  const a = edge.startPoint.toTuple() as V3;
  const b = edge.endPoint.toTuple() as V3;
  const dir: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  if (Math.hypot(dir[0], dir[1], dir[2]) < 1e-9) throw new Error("revolve: axis edge is degenerate (zero length)");
  return { origin: a, dir };
}

/** A prism length, starting anywhere on `face`, guaranteed to clear past every
 *  point of `target` regardless of direction: the distance between the two
 *  shapes' bounding-box centers plus both boxes' half-diagonals, plus a
 *  small margin. Generous on purpose — the boolean op that follows (fuse/cut)
 *  clips the result to the target's actual shape either way, so all this
 *  needs to guarantee is "long enough to fully pass through". */
function throughAllLength(face: Face, target: Shape3D): number {
  const halfDiagonal = (bounds: [[number, number, number], [number, number, number]]) => {
    const [min, max] = bounds;
    return Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2;
  };
  const fb = face.boundingBox;
  const tb = target.boundingBox;
  const centerDist = Math.hypot(fb.center[0] - tb.center[0], fb.center[1] - tb.center[1], fb.center[2] - tb.center[2]);
  return centerDist + halfDiagonal(fb.bounds) + halfDiagonal(tb.bounds) + 1;
}

/** The signed prism length that carries `profileFace` from its plane up to the
 *  plane of `targetFace`, measured along the extrude direction `dir`. Positive
 *  or negative — the target face decides the direction, so "up to face" ignores
 *  the Flip toggle. Throws when the direction is parallel to the target (never
 *  reaches it) or the target passes through the profile (zero travel). */
function upToFaceLength(profileFace: Face, dir: Vector, target: { point: V3; normal: V3 }): number {
  const p = profileFace.center.toTuple();
  const q = target.point;
  const n = dir.normalized().toTuple();
  const m = target.normal;
  const denom = n[0] * m[0] + n[1] * m[1] + n[2] * m[2];
  if (Math.abs(denom) < 1e-7) {
    throw new Error("up to face: the extrude direction is parallel to the target face");
  }
  const t = ((q[0] - p[0]) * m[0] + (q[1] - p[1]) * m[1] + (q[2] - p[2]) * m[2]) / denom;
  if (Math.abs(t) < 1e-6) {
    throw new Error("up to face: the target face passes through the profile");
  }
  return t;
}

type Vec3 = [number, number, number];

/** [min,max] of an axis-aligned box's 8 corners projected onto `axis`. */
function projectBounds(
  bounds: [[number, number, number], [number, number, number]],
  axis: [number, number, number],
): [number, number] {
  const [mn, mx] = bounds;
  let lo = Infinity,
    hi = -Infinity;
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? mx[0] : mn[0];
    const y = i & 2 ? mx[1] : mn[1];
    const z = i & 4 ? mx[2] : mn[2];
    const d = x * axis[0] + y * axis[1] + z * axis[2];
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  return [lo, hi];
}

/** A characteristic length that comfortably exceeds any reach within the current
 *  scene — the profile plus every scanned body's bbox diagonal, plus a margin.
 *  Used to size the "up to" prism/clip box so they surely span the region. */
function bigReach(profileFace: Face, scan: Body[]): number {
  const diag = (b: [[number, number, number], [number, number, number]]) =>
    Math.hypot(b[1][0] - b[0][0], b[1][1] - b[0][1], b[1][2] - b[0][2]);
  let s = diag(profileFace.boundingBox.bounds);
  for (const t of scan) s += diag(t.shape.boundingBox.bounds);
  return s + 100;
}

/** A big box filling the half-space on the +`m` side of the plane through `q`
 *  (|m| = 1). CUTting a prism by it terminates the prism flush with that plane —
 *  conforming even when the plane is tilted relative to the extrude axis. `size`
 *  must exceed the prism's reach beyond the plane and its perpendicular extent. */
function halfSpaceBox(q: Vec3, m: Vec3, size: number): Shape3D {
  // makeBaseBox(2s,2s,s): x,y ∈ [-s,s], z ∈ [0,s] — a slab whose base is the
  // z=0 plane, extending +z. Rotate local +z onto m, then move its base to q.
  let box = makeBaseBox(2 * size, 2 * size, size) as Shape3D;
  const d = clamp(m[2], -1, 1); // cos angle between +z and m
  if (d < 0.999999) {
    let ax: Vec3 = [-m[1], m[0], 0]; // (0,0,1) × m
    const al = Math.hypot(ax[0], ax[1], ax[2]);
    if (al < 1e-9)
      ax = [1, 0, 0]; // m == -z → rotate 180° about x
    else ax = [ax[0] / al, ax[1] / al, ax[2] / al];
    box = box.rotate((Math.acos(d) * 180) / Math.PI, [0, 0, 0], ax) as Shape3D;
  }
  return box.translate(q[0], q[1], q[2]) as Shape3D;
}

/** A clip plane for an "up to" extrude: the target face's plane, with a normal
 *  oriented to point AWAY from the profile (along the travel direction), so a
 *  half-space box on the +normal side cuts the prism flush with the face. */
interface ClipPlane {
  point: Vec3;
  normal: Vec3;
  boxSize: number;
}
function makeClipPlane(
  facePoint: Vec3,
  faceNormal: Vec3,
  extrudeNormal: Vector,
  dirSign: number,
  reach: number,
): ClipPlane {
  const en = extrudeNormal.normalized().toTuple();
  const dir: Vec3 = [en[0] * dirSign, en[1] * dirSign, en[2] * dirSign];
  const fn = vunit(faceNormal);
  const normal: Vec3 = vdot(fn, dir) >= 0 ? fn : [-fn[0], -fn[1], -fn[2]];
  return { point: facePoint, normal, boxSize: reach * 2 };
}

/** Whether sweeping a profile along `n`, up to a plane if there is one, runs into
 *  any of these curved faces. One it only runs alongside (the bore a boss is in)
 *  doesn't count: no part of that faces the sweep. */
function sweepMeets(
  profileFace: Face,
  n: Vec3,
  stop: { point: Vec3; normal: Vec3 } | null,
  reach: number,
  faces: Face[],
): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const dir = new Vector(n);
  let path = prismFromFace(profileFace, dir, reach, "path");
  if (stop) {
    const clip = makeClipPlane(stop.point, stop.normal, dir, 1, reach);
    const box = halfSpaceBox(clip.point, clip.normal, clip.boxSize);
    const trimmed = booleanNamed("cut", path, { shape: box, names: new Map() });
    path.shape.delete();
    box.delete();
    path = trimmed;
  }
  try {
    return faces.some((face) => {
      const [reg, gc] = localGC();
      try {
        const args = reg(new oc.NCollection_List_TopoDS_Shape());
        args.Append(face.wrapped);
        const tools = reg(new oc.NCollection_List_TopoDS_Shape());
        tools.Append(path.shape.wrapped);
        const builder = reg(new oc.BRepAlgoAPI_Common());
        builder.SetArguments(args);
        builder.SetTools(tools);
        builder.SetFuzzyValue(ROUND_FUZZY);
        builder.SetNonDestructive(true);
        builder.Build(reg(new oc.Message_ProgressRange()));
        const inside = reg(castAndDelete(builder.Shape()) as Shape3D);
        return inside.faces.some((piece) => {
          const props = reg(new oc.GProp_GProps());
          oc.BRepGProp.SurfaceProperties(piece.wrapped, props, false, false);
          if (Math.abs(props.Mass()) < 1e-4) return false;
          return piece.edges
            .flatMap((e) => sampleEdgePoints(e))
            .some((q) => Math.abs(vdot(vunit(face.normalAt(q).toTuple() as V3), n)) > 1e-3);
        });
      } finally {
        gc();
      }
    });
  } finally {
    path.shape.delete();
  }
}

/** The plane (a point + normal) of the NEAREST face of the model (`scan` = every
 *  existing body) that `profileFace` meets travelling in the flip-adjusted
 *  direction (`normal` × `sign`) — the "up to next" target. Directional (like
 *  every CAD "up to next"): it only looks AHEAD, so the Flip toggle genuinely
 *  reverses it and flipping toward empty space fails. The nearest face whose
 *  footprint OVERLAPS the profile (in the plane perpendicular to the axis) is the
 *  blocker; it must **fully cover** the profile's cross-section — like every CAD
 *  "up to next", a face that only partially blocks the extrude is ambiguous and
 *  is rejected with an error rather than silently extending the (infinite) face
 *  plane across the uncovered part. The extrude CLIPS its prism at this plane, so
 *  a tilted target face gives a conforming (angled) result. Scans all bodies (not
 *  just the boolean target) so a boss can reach a separate wall. Throws when
 *  nothing lies ahead or the blocker only partially covers. Planar faces only. */
function upToNextFace(profileFace: Face, normal: Vector, sign: number, scan: Body[]): { point: Vec3; normal: Vec3 } {
  const p = profileFace.center.toTuple();
  const nu = normal.normalized().toTuple();
  const n: Vec3 = [nu[0] * sign, nu[1] * sign, nu[2] * sign];
  const EPS = 1e-4; // ignore the profile's own (coincident) start face
  const TOL = 1e-3;
  // Two axes spanning the plane perpendicular to n, for the cross-section test.
  const u = vunit(vcross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const v = vunit(vcross(n, u));
  const pB = profileFace.boundingBox.bounds;
  const [pu0, pu1] = projectBounds(pB, u);
  const [pv0, pv1] = projectBounds(pB, v);
  const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 <= b1 + TOL && b0 <= a1 + TOL;
  const contains = (in0: number, in1: number, out0: number, out1: number) => out0 - TOL <= in0 && in1 <= out1 + TOL;
  let best = Infinity; // nearest OVERLAPPING face ahead (the blocker), covering or not
  let bestFace: { point: Vec3; normal: Vec3 } | null = null;
  let bestCovers = false;
  const curved: Face[] = [];
  for (const t of scan) {
    for (const f of t.shape.faces) {
      if (f.geomType !== "PLANE") {
        curved.push(f);
        continue;
      }
      const m = f.normalAt(f.center).normalized().toTuple() as Vec3;
      const denom = vdot(n, m);
      if (Math.abs(denom) < 1e-7) continue; // axis parallel to this face's plane
      const q = f.center.toTuple() as Vec3;
      const len = ((q[0] - p[0]) * m[0] + (q[1] - p[1]) * m[1] + (q[2] - p[2]) * m[2]) / denom;
      if (len <= EPS || len >= best) continue; // behind / coincident / not closer
      const fB = f.boundingBox.bounds;
      const [fu0, fu1] = projectBounds(fB, u);
      const [fv0, fv1] = projectBounds(fB, v);
      if (!overlaps(pu0, pu1, fu0, fu1) || !overlaps(pv0, pv1, fv0, fv1)) continue; // not in the path
      best = len;
      bestFace = { point: q, normal: m };
      bestCovers = contains(pu0, pu1, fu0, fu1) && contains(pv0, pv1, fv0, fv1);
    }
  }
  // A curved face has no plane to stop at, but one in the way is still the next.
  const square = bestFace !== null && Math.abs(vdot(n, bestFace.normal)) > 0.9999;
  const ahead = curved.filter((f) => {
    const fB = f.boundingBox.bounds;
    const [fu0, fu1] = projectBounds(fB, u);
    const [fv0, fv1] = projectBounds(fB, v);
    const [near, far] = projectBounds(fB, n).map((x) => x - vdot(p, n));
    if (far <= EPS || (square && near >= best - TOL)) return false;
    return overlaps(pu0, pu1, fu0, fu1) && overlaps(pv0, pv1, fv0, fv1);
  });
  if (ahead.length > 0 && sweepMeets(profileFace, n, bestFace, bigReach(profileFace, scan), ahead)) {
    throw new Error(
      'up to next: the next face is curved, so there is no plane to stop at. Use extent "up to face" to stop where the extrude meets it, or a blind distance.',
    );
  }
  if (!bestFace) {
    throw new Error("up to next: no body face lies ahead of the profile in this direction — try Flip direction");
  }
  if (!bestCovers) {
    throw new Error(
      'up to next: the next face only partially covers the profile — it doesn\'t fully block the extrude. Use a smaller profile, extent "up to face", or a blind distance.',
    );
  }
  return bestFace;
}

/** The signed prism length(s) to build for a given extent — one length for
 *  "blind"/"throughAll", two (equal and opposite) for "symmetric" whose union
 *  is fused into the final tool. "throughAll" only has a target to size
 *  against for add/remove; with no target (or "new") it falls back to the
 *  literal blind distance. */
function extrudeLengths(extent: ExtrudeExtent, distance: number, face: Face, targets: Body[]): number[] {
  if (extent === "symmetric") return [distance / 2, -distance / 2];
  if (extent === "throughAll" && targets.length > 0) {
    return [Math.max(...targets.map((t) => throughAllLength(face, t.shape)))];
  }
  return [distance];
}

/** Fuse, cut, or intersect (common) two named shapes, propagating face names
 *  through the boolean's history: a result face inherits its source face's name
 *  (Modified images, or the unchanged passthrough); collisions get a #n suffix. */
function booleanNamed(
  op: "fuse" | "cut" | "common",
  base: NamedShape,
  tool: NamedShape,
  fuzzy = hasRoundFace(base.shape) || hasRoundFace(tool.shape) ? ROUND_FUZZY : BOOL_FUZZY,
): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const progress = new oc.Message_ProgressRange();
  // Low-level construction (empty ctor + SetArguments/SetTools) so we can set a
  // fuzzy value before Build — the (S1,S2,PR) ctor performs the op immediately,
  // leaving no window to configure it. args = base, tools = tool (for cut this
  // is base − tool).
  const builder =
    op === "fuse" ? new oc.BRepAlgoAPI_Fuse() : op === "cut" ? new oc.BRepAlgoAPI_Cut() : new oc.BRepAlgoAPI_Common();
  const args = new oc.NCollection_List_TopoDS_Shape();
  args.Append(base.shape.wrapped);
  const tools = new oc.NCollection_List_TopoDS_Shape();
  tools.Append(tool.shape.wrapped);
  builder.SetArguments(args);
  builder.SetTools(tools);
  if (fuzzy > 0) builder.SetFuzzyValue(fuzzy);
  // Left to itself OCCT writes to the bodies it is given, which can leave one of
  // them invalid for the next thing that uses it.
  builder.SetNonDestructive(true);
  builder.Build(progress);
  const shape = castAndDelete(builder.Shape()) as Shape3D;
  mendRoundFaces(shape);

  const names = new Map<number, string>();
  const used = new Map<string, number>();
  const assign = (h: number, name: string) => {
    const c = used.get(name) ?? 0;
    used.set(name, c + 1);
    names.set(h, c === 0 ? name : `${name}#${c}`);
  };
  for (const input of [base, tool]) {
    for (const f of input.shape.faces) {
      const nm = input.names.get(f.hashCode);
      if (!nm) continue;
      if (builder.IsDeleted(f.wrapped)) continue;
      const images = drainList(builder.Modified(f.wrapped));
      if (images.length === 0)
        names.set(f.hashCode, nm); // unchanged passthrough
      else for (const img of images) assign(hashOf(img), nm);
    }
  }
  builder.delete();
  args.delete();
  tools.delete();
  progress.delete();
  return { shape, names };
}

/** Whether `result` has a volume the union of `a` and `b` could have: at least
 *  the larger of the two, at most their sum. */
function isPossibleUnion(result: NamedShape, a: NamedShape, b: NamedShape): boolean {
  const [v, va, vb] = [result, a, b].map((s) => measureVolume(s.shape));
  return v >= Math.max(va, vb) * (1 - 1e-4) && v <= (va + vb) * (1 + 1e-4);
}

/** `booleanNamed`, retried down BOOL_FUZZY_FALLBACKS while OCCT hands back a
 *  DEGENERATE (solid-less) shape. BRepAlgoAPI is not robust on near-tangent
 *  B-spline pairs: the same cut can yield an empty shape at one fuzzy value and
 *  the correct solid at the next, so one attempt isn't enough. Returns the first
 *  result with a solid in it; if every tolerance degenerates, returns the last
 *  one and lets the caller report the failure. */
function booleanRetrying(
  op: "fuse" | "cut" | "common",
  base: NamedShape,
  tool: NamedShape,
  fuzzies: readonly number[] = BOOL_FUZZY_FALLBACKS,
): NamedShape {
  let last: NamedShape | null = null;
  const usual = fuzzies === BOOL_FUZZY_FALLBACKS;
  const round = usual && (hasRoundFace(base.shape) || hasRoundFace(tool.shape));
  // A union gets one wider try straight after the first (see UNION_FUZZY_WIDE).
  const ladder = round
    ? ROUND_FUZZIES.filter((f) => op === "fuse" || f !== UNION_FUZZY_WIDE)
    : op === "fuse" && usual
      ? [BOOL_FUZZY, UNION_FUZZY_WIDE, ...fuzzies.slice(1)]
      : fuzzies;
  for (const fuzzy of ladder) {
    const next = booleanNamed(op, base, tool, fuzzy);
    const doubtful = op === "fuse" && (round || fuzzy === UNION_FUZZY_WIDE);
    if (countSolids(next.shape) > 0 && (!doubtful || isPossibleUnion(next, base, tool))) {
      if (last) last.shape.delete();
      return next;
    }
    if (last) last.shape.delete();
    last = next;
  }
  // Nothing came out right. A union that has lost material must not pass for one
  // that worked.
  if (round && op === "fuse" && countSolids(last!.shape) > 0) {
    last!.shape.delete();
    throw new Error(UNION_LOST_MATERIAL);
  }
  return last!;
}

const UNION_LOST_MATERIAL =
  "The union couldn't be computed: the bodies' surfaces nearly coincide where they meet. " +
  "Try overlapping them a little more, or a little less.";

/** Whether sweeping a face along `dir` would take it through itself: some of it
 *  faces forwards, and some sideways or back. */
function foldsOver(face: Face, dir: Vector): boolean {
  const d = vunit(dir.toTuple() as V3);
  const along = face.edges
    .flatMap((e) => sampleEdgePoints(e))
    .map((p) => vdot(vunit(face.normalAt(p).toTuple() as V3), d));
  return Math.min(...along) < 0.01;
}

/** Whether a shape has a cylinder, cone, sphere or torus among its faces. */
function hasRoundFace(shape: Shape3D): boolean {
  return shape.faces.some((f) => TURNED_FACES.has(f.geomType));
}

function requireBody(bodies: Body[], id: string): Body {
  const b = bodies.find((x) => x.id === id);
  if (!b) throw new Error("source body not found");
  return b;
}

/** Merge coplanar planar faces (and collinear edges) of a body into single faces
 *  — so an extrude/boolean that leaves a co-planar seam becomes one continuous
 *  face instead of a black seam line. Applied at BUILD time (right where the body
 *  is produced) so the build topology, the selectable/displayed geometry, and any
 *  downstream feature references all stay consistent (e.g. a chamfer hits the
 *  whole merged edge, not half). Names can't come from OCCT history
 *  (BRepTools_History isn't in these bindings), so each unified face inherits the
 *  nearest coplanar original named face — exact for unchanged faces, one of a
 *  merged pair otherwise (deterministic, so stable across rebuilds). Returns null
 *  if the upgrade fails (keep the original body). */
function unifySameDomain(named: NamedShape): NamedShape | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const before = named.shape.faces;
  const curvedBefore = before.filter((f) => f.geomType !== "PLANE");
  /** The original round faces that make up `f`: those lying wholly on it. */
  const partsOf = (f: Face) =>
    curvedBefore.filter((o) => o.geomType === f.geomType && boxesTouch(o, f) && o.edges.every((e) => liesOn(e, f)));
  let shape: Shape3D;
  try {
    const unify = new oc.ShapeUpgrade_UnifySameDomain(named.shape.wrapped, true, true, false);
    unify.Build();
    shape = castAndDelete(unify.Shape()) as Shape3D;
    unify.delete();
  } catch {
    return null;
  }
  // Merging writes to the edges it shares with the ORIGINAL, so when the result
  // can't be mended the original needs the same care before it is handed back.
  if (!mendRoundFaces(shape)) {
    shape.delete();
    mendRoundFaces(named.shape);
    return null;
  }
  const originals: { nm: string; c: Vec3; n: Vec3 }[] = [];
  for (const f of before) {
    const nm = named.names.get(f.hashCode);
    if (nm && f.geomType === "PLANE")
      originals.push({ nm, c: f.center.toTuple() as Vec3, n: vunit(f.normalAt(f.center).toTuple() as Vec3) });
  }
  const names = new Map<number, string>();
  for (const uf of shape.faces) {
    const same = named.names.get(uf.hashCode);
    if (same) {
      names.set(uf.hashCode, same);
      continue;
    }
    if (uf.geomType !== "PLANE") {
      // A round face's centre is off its surface, so it is told by what it is
      // made of: the piece nearest its middle gives the name, as for a flat one.
      const c = uf.center.toTuple() as Vec3;
      const from = partsOf(uf)
        .map((o) => ({ nm: named.names.get(o.hashCode), at: o.center.toTuple() as Vec3 }))
        .filter((o): o is { nm: string; at: Vec3 } => !!o.nm)
        .map((o) => ({ nm: o.nm, d: Math.hypot(o.at[0] - c[0], o.at[1] - c[1], o.at[2] - c[2]) }))
        .sort((a, b) => (Math.abs(a.d - b.d) > 1e-6 ? a.d - b.d : a.nm < b.nm ? -1 : 1));
      if (from.length) names.set(uf.hashCode, from[0].nm);
      continue;
    }
    const n = vunit(uf.normalAt(uf.center).toTuple() as Vec3);
    const c = uf.center.toTuple() as Vec3;
    let best: string | undefined;
    let bestD = Infinity;
    for (const o of originals) {
      if (Math.abs(vdot(o.n, n)) < 0.999) continue; // not coplanar-parallel
      const dd = (o.c[0] - c[0]) ** 2 + (o.c[1] - c[1]) ** 2 + (o.c[2] - c[2]) ** 2;
      if (dd < bestD) {
        bestD = dd;
        best = o.nm;
      }
    }
    if (best) names.set(uf.hashCode, best);
  }
  return { shape, names };
}

/** Whether two faces' boxes come within a hair of each other. */
function boxesTouch(a: Face, b: Face): boolean {
  const [alo, ahi] = a.boundingBox.bounds;
  const [blo, bhi] = b.boundingBox.bounds;
  return [0, 1, 2].every((k) => alo[k] <= bhi[k] + 1e-3 && ahi[k] >= blo[k] - 1e-3);
}

/** Whether an edge runs along a face, inside its outline or on it. */
function liesOn(e: Edge, f: Face): boolean {
  return [0.1, 0.5, 0.9].every((k) => distanceTo(f.wrapped, e.pointAt(k).toTuple() as V3) < 2 * BOOL_FUZZY);
}

/** Repair round faces whose outline has come apart, in place. Joining pieces of a
 *  round wall across its seam can leave one edge a full turn away from the others
 *  in the surface's own (u, v): the solid still measures right, but it is invalid
 *  and the face draws as the rest of the cylinder. False if one can't be mended. */
function mendRoundFaces(shape: Shape3D): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const valid = (f: Face) => {
    const check = new oc.BRepCheck_Analyzer(f.wrapped, true, false);
    const ok = check.IsValid() as boolean;
    check.delete();
    return ok;
  };
  let ok = true;
  for (const f of shape.faces) {
    if (!TURNED_FACES.has(f.geomType) || valid(f)) continue;
    const fix = new oc.ShapeFix_Face(f.wrapped);
    fix.Perform();
    fix.delete();
    if (!valid(f)) ok = false;
  }
  return ok;
}

/** Surfaces that close on themselves, and so have a seam. */
const TURNED_FACES: ReadonlySet<string> = new Set(["CYLINDRE", "CONE", "SPHERE", "TORUS", "REVOLUTION_SURFACE"]);

/** Unify a body's coplanar faces in place: returns the merged NamedShape (and
 *  deletes the original), or the original unchanged if the upgrade failed. */
function unifyBody(named: NamedShape): NamedShape {
  const u = unifySameDomain(named);
  if (!u) return named;
  named.shape.delete();
  return u;
}

/** Analytic surface facts per face, straight from the kernel — the tessellation
 *  can't tell a cylinder from a finely-faceted prism, so a radius has to come
 *  from OCCT. Returns hashCode -> surface, for the faces we can describe
 *  unambiguously (a cylinder, a flat disc, a flat ring with ONE round hole). */
function faceSurfacesFrom(shape: Shape3D): Map<number, FaceSurface> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const out = new Map<number, FaceSurface>();
  // Only ever delete objects WE create. replicad's clone() shares `wrapped`, and
  // outerWire()/innerWires() call this.delete() on it — using them here would free
  // the very shape a downstream boolean still needs. So we go through OCCT
  // directly and scope our own temporaries with localGC.

  /** The radius of a wire that traces exactly one circle, else null. OCCT may
   *  split a circle into several arcs, so accept any number of co-radial ones. */
  const circleRadius = (wire: { edges: Edge[] }): number | null => {
    let r: number | null = null;
    for (const e of wire.edges) {
      if (e.geomType !== "CIRCLE") return null;
      const [reg, gc] = localGC();
      const ad = reg(new oc.BRepAdaptor_Curve(e.wrapped));
      const er = ad.Circle().Radius() as number;
      gc();
      if (r !== null && Math.abs(er - r) > 1e-7) return null; // arcs of different circles
      r = er;
    }
    return r;
  };

  for (const f of shape.faces) {
    if (f.geomType === "CYLINDRE") {
      const [reg, gc] = localGC();
      const ad = reg(new oc.BRepAdaptor_Surface(f.wrapped, true));
      out.set(f.hashCode, { kind: "cylinder", radius: ad.Cylinder().Radius() as number });
      gc();
      continue;
    }
    if (f.geomType !== "PLANE") continue;
    // Split the face's wires into the outer boundary and any holes without the
    // self-deleting helpers: BRepTools.OuterWire gives a fresh handle to compare.
    const [reg, gc] = localGC();
    const outerTopo = reg(oc.BRepTools.OuterWire(f.wrapped));
    const wires = f.wires;
    const outerWire = wires.find((w) => w.wrapped.IsSame(outerTopo));
    const inners = wires.filter((w) => !w.wrapped.IsSame(outerTopo));
    gc();
    if (!outerWire) continue;
    const outer = circleRadius(outerWire);
    if (outer === null) continue;
    if (inners.length === 0) {
      out.set(f.hashCode, { kind: "disc", radius: outer });
    } else if (inners.length === 1) {
      // Several holes, or a non-circular one → no unambiguous inner diameter.
      const inner = circleRadius(inners[0]);
      if (inner !== null) out.set(f.hashCode, { kind: "annulus", radius: outer, innerRadius: inner });
    }
  }
  return out;
}

/** Edge names are DERIVED from face names: an edge is the intersection of two
 *  faces, so its name is the sorted pair of their names (e.g. "id/+x∩id/+z").
 *  Stable wherever both adjacent faces are named. Returns hashCode -> name. */
function edgeNamesFrom(shape: Shape3D, faceNames: Map<number, string>): Map<number, string> {
  const adj = new Map<number, string[]>();
  for (const f of shape.faces) {
    const fn = faceNames.get(f.hashCode);
    if (!fn) continue;
    for (const e of f.edges) {
      const arr = adj.get(e.hashCode) ?? [];
      arr.push(fn);
      adj.set(e.hashCode, arr);
    }
  }
  const names = new Map<number, string>();
  const used = new Map<string, number>();
  for (const [h, fns] of adj) {
    if (fns.length < 2) continue; // need both adjacent faces named
    const base = [...fns].sort().join("∩");
    const c = used.get(base) ?? 0;
    used.set(base, c + 1);
    names.set(h, c === 0 ? base : `${base}#${c}`);
  }
  return names;
}

/** The retired names of the document being built (see legacyNames.ts). */
let legacy: LegacyNames = {};

/** How far `p` is from a face or edge (not its underlying surface or curve). */
function distanceTo(topo: Topo, p: V3): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const [reg, gc] = localGC();
  try {
    const mv = reg(new oc.BRepBuilderAPI_MakeVertex(reg(new oc.gp_Pnt(p[0], p[1], p[2]))));
    const d = reg(new oc.BRepExtrema_DistShapeShape());
    d.LoadS1(topo);
    d.LoadS2(reg(mv.Vertex()));
    d.Perform(reg(new oc.Message_ProgressRange()));
    return d.IsDone() ? d.Value() : Infinity;
  } catch {
    return Infinity;
  } finally {
    gc();
  }
}

/** Where the line through `p` along `dir` first meets a face, going either way:
 *  how far along (signed), the point, and the face's normal there. Null when it
 *  misses it within `reach`. Nearer than 1e-4 mm is `p` itself, not a meeting. */
function lineMeets(face: Face, p: V3, dir: V3, reach: number): { t: number; point: V3; normal: V3 } | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const [reg, gc] = localGC();
  const at = (t: number): V3 => [p[0] + t * dir[0], p[1] + t * dir[1], p[2] + t * dir[2]];
  try {
    let best: number | null = null;
    for (const way of [1, -1]) {
      const line = reg(makeLine(at(way * 1e-4), at(way * reach)));
      const d = reg(new oc.BRepExtrema_DistShapeShape());
      d.LoadS1(line.wrapped);
      d.LoadS2(face.wrapped);
      d.Perform(reg(new oc.Message_ProgressRange()));
      if (!d.IsDone() || d.Value() > 1e-6) continue;
      for (let i = 1; i <= d.NbSolution(); i++) {
        const q = reg(d.PointOnShape1(i));
        const t = vdot([q.X() - p[0], q.Y() - p[1], q.Z() - p[2]], dir);
        if (best === null || Math.abs(t) < Math.abs(best)) best = t;
      }
    }
    if (best === null) return null;
    const point = at(best);
    return { t: best, point, normal: vunit(face.normalAt(point).toTuple() as V3) };
  } finally {
    gc();
  }
}

/** The plane a saved reference meant, when it was to one flat strip of what is
 *  now a round wall: it lies on the wall, with the wall's normal there. Null for
 *  any other reference (a round face's own centre is off its surface). */
function savedStrip(face: Face, ref: { center: V3; normal?: V3 }): { point: V3; normal: V3 } | null {
  if (face.geomType === "PLANE" || !ref.normal || Math.hypot(...ref.normal) < 0.5) return null;
  const n = vunit(ref.normal);
  const [lo, hi] = face.boundingBox.bounds;
  const bow = 1e-3 + 6e-4 * Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  if (distanceTo(face.wrapped, ref.center) > bow) return null;
  const there = vunit(face.normalAt(ref.center).toTuple() as V3);
  return Math.abs(vdot(there, n)) > 0.995 ? { point: ref.center, normal: n } : null;
}

/** The plane an extrude up to this face stops at. A flat face is its own. A round
 *  wall's is the one touching it where the extrude's axis meets it — or, for a
 *  reference saved when the wall was flat strips, that strip's, as it was. */
function stopPlane(
  face: Face,
  normal: Vector,
  ref: { center: V3; normal?: V3 },
  from: Face,
  dir: Vector,
  reach: number,
) {
  if (face.geomType === "PLANE")
    return { point: face.center.toTuple() as V3, normal: normal.normalized().toTuple() as V3 };
  const strip = savedStrip(face, ref);
  if (strip) return strip;
  const hit = lineMeets(face, from.center.toTuple() as V3, vunit(dir.toTuple() as V3), reach);
  if (!hit) throw new Error("up to face: the extrude doesn't meet this curved face — pick one straight ahead of it");
  return hit;
}

/** The one of `indices` nearest `p`; the first, when there's nothing to go by. */
function nearestOf(indices: number[], p: V3 | undefined, topo: (i: number) => Topo): number {
  if (indices.length === 1 || !p) return indices[0];
  const d = indices.map((i) => distanceTo(topo(i), p));
  return indices[d.indexOf(Math.min(...d))];
}

/** Find the round edge a chord saved from a faceted body was part of: by its
 *  name, read as today's, else by lying along it. `null`: not one of those —
 *  match it the ordinary way. `"seam"`: it ran between two strips of one round
 *  wall, and there is no edge there any more. */
function roundEdgeFor(
  name: string,
  ref: { mid?: V3; length?: number } | undefined,
  edges: Edge[],
  nameOf: (i: number) => string | undefined,
): number | "seam" | null {
  const now = currentName(legacy, name);
  if (now.seam) return "seam";
  if (now.converted) {
    const base = stripNameSuffixes(now.name);
    const hits = edges.map((_, i) => i).filter((i) => stripNameSuffixes(nameOf(i) ?? "") === base);
    if (hits.length) return nearestOf(hits, ref?.mid, (i) => edges[i].wrapped);
  }
  if (!ref?.mid || !ref.length) return null;
  // A chord of a 96-sided circle bows 0.8% of its length away from it.
  const tol = 1e-3 + 0.01 * ref.length;
  let best: number | null = null;
  let bestD = tol;
  edges.forEach((e, i) => {
    if (e.geomType === "LINE" || e.length < ref.length! * 0.99) return;
    const [lo, hi] = e.boundingBox.bounds;
    if (ref.mid!.some((c, k) => c < lo[k] - tol || c > hi[k] + tol)) return;
    const d = distanceTo(e.wrapped, ref.mid!);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

/** The same for a face: the round wall a saved flat strip was part of. */
function roundFaceFor(
  name: string,
  ref: { center?: V3; normal?: V3 } | undefined,
  faces: Face[],
  nameOf: (i: number) => string | undefined,
): number | null {
  const now = currentName(legacy, name);
  if (now.converted) {
    const base = stripNameSuffixes(now.name);
    const hits = faces.map((_, i) => i).filter((i) => stripNameSuffixes(nameOf(i) ?? "") === base);
    if (hits.length) return nearestOf(hits, ref?.center, (i) => faces[i].wrapped);
  }
  // Only a strip — flat, so saved with a normal — can have become part of a wall.
  if (!ref?.center || !ref.normal) return null;
  let best: number | null = null;
  let bestD = Infinity;
  faces.forEach((f, i) => {
    if (f.geomType === "PLANE") return;
    const [lo, hi] = f.boundingBox.bounds;
    const size = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    const tol = 1e-3 + 6e-4 * size; // the strips' bow, for a wall this big
    if (ref.center!.some((c, k) => c < lo[k] - tol || c > hi[k] + tol)) return;
    const d = distanceTo(f.wrapped, ref.center!);
    if (d > tol || d >= bestD) return;
    const n = vunit(f.normalAt(ref.center!).toTuple() as V3);
    if (Math.abs(vdot(n, vunit(ref.normal!))) < 0.995) return;
    bestD = d;
    best = i;
  });
  return best;
}

/** Re-resolve a dress-up's stored edge references against the body's current
 *  edges: exact persistent name first; when names churned (an upstream edit
 *  split/merged faces), a suffix-insensitive base-name match, then a geometric
 *  match on the stored fingerprint (bbox-centre + length). Emits a warning for
 *  every re-matched or lost edge; only outright-lost edges are dropped. */
function resolveDressUpEdges(
  target: Body,
  edgeNames: string[],
  edgeRefs: ResolvedEdgeRef[] | undefined,
  warn: Warn | undefined,
): { hits: Edge[]; lost: string[] } {
  const targetEdgeNames = edgeNamesFrom(target.shape, target.names);
  const edges = target.shape.edges;

  // Fast path: every requested name still exists — no fingerprinting needed.
  const byName = new Map<string, number>();
  edges.forEach((e, i) => {
    const nm = targetEdgeNames.get(e.hashCode);
    if (nm !== undefined && !byName.has(nm)) byName.set(nm, i);
  });
  if (edgeNames.every((nm) => byName.has(nm))) {
    return { hits: edgeNames.map((nm) => edges[byName.get(nm)!]), lost: [] };
  }

  // Names from when this body's round walls were faceted: many chords are one
  // edge now, so these are many-to-one, and nothing to warn about.
  const found = new Set<number>();
  const rest: number[] = [];
  edgeNames.forEach((nm, i) => {
    const exact = byName.get(nm);
    const at = exact ?? roundEdgeFor(nm, edgeRefs?.[i], edges, (k) => targetEdgeNames.get(edges[k].hashCode));
    if (at === null) rest.push(i);
    else if (at !== "seam") found.add(at);
  });
  if (rest.length === 0) return { hits: [...found].map((i) => edges[i]), lost: [] };

  // Slow path: build geometric candidates and match the rest one-to-one.
  // An edge already found by name is spoken for.
  const free = edges.map((_, i) => i).filter((i) => !found.has(i));
  const candidates: EdgeCandidate[] = free.map((k) => {
    const e = edges[k];
    let length = 0;
    try {
      length = e.length;
    } catch {
      /* degenerate edge — mid still matches */
    }
    return {
      name: targetEdgeNames.get(e.hashCode),
      mid: e.boundingBox.center as [number, number, number],
      length,
    };
  });
  const refs = rest.map((i) => ({
    name: edgeNames[i],
    mid: edgeRefs?.[i]?.mid,
    length: edgeRefs?.[i]?.length,
  }));
  const matches = matchEdges(refs, candidates, bboxDiagonal(target.shape));

  const lost: string[] = [];
  matches.forEach((m, r) => {
    const i = rest[r];
    if (m.kind === "lost") {
      lost.push(edgeNames[i]);
      return;
    }
    found.add(free[m.index]);
    if (m.kind !== "name") {
      const nowName = candidates[m.index].name;
      warn?.(
        `edge "${edgeNames[i]}" was renamed by an upstream edit; re-matched ` +
          `${m.kind === "base" ? "by base name" : "geometrically"}${nowName ? ` (now "${nowName}")` : ""}`,
      );
    }
  });
  return { hits: [...found].map((i) => edges[i]), lost };
}

/**
 * The boundary edges of every named face — what a face selection means to a
 * chamfer/fillet: dress everything around this face.
 *
 * A picked face is first widened to the smooth SURFACE it belongs to (the same
 * clustering the display shades as one surface, and the same one the viewport
 * highlights on a face pick). That is what makes this useful on round geometry:
 * a faceted wall's 96 facets are one surface, so its boundary is the two rims,
 * not one facet's four sides. Edges INTERNAL to the surface — the facet seams,
 * each shared by two of its faces — are dropped for the same reason; they are
 * artifacts of faceting and dressing them would shred the wall.
 *
 * Returns edges in shape order and deduplicated, so a face and one of its own
 * edges can both be selected without dressing that edge twice.
 */
function faceBoundaryEdgesNamed(
  target: Body,
  faceNames: string[],
  faceRefs: ResolvedFaceRef[] | undefined,
  warn: Warn | undefined,
): { hits: Edge[]; lost: string[] } {
  const clusterOf = faceClustersFrom(target.shape);
  const byHash = new Map(target.shape.faces.map((f) => [f.hashCode, f]));
  const lost: string[] = [];
  const wantedEdges = new Set<number>();

  faceNames.forEach((nm, i) => {
    let face: Face | undefined;
    for (const f of target.shape.faces) {
      if (target.names.get(f.hashCode) === nm) {
        face = f;
        break;
      }
    }
    if (!face) {
      const all = target.shape.faces;
      const round = roundFaceFor(nm, faceRefs?.[i], all, (k) => target.names.get(all[k].hashCode));
      if (round !== null) face = all[round];
    }
    if (!face) {
      // Name gone — same geometric fallback as every other named reference.
      const ref = faceRefs?.[i];
      const candidates: FaceCandidate[] = target.shape.faces.map((f) => ({
        center: f.center.toTuple() as [number, number, number],
        normal: f.geomType === "PLANE" ? (f.normalAt().normalized().toTuple() as [number, number, number]) : undefined,
      }));
      const m = ref?.center
        ? matchFace({ center: ref.center, normal: ref.normal }, candidates, bboxDiagonal(target.shape))
        : null;
      if (!m) {
        lost.push(nm);
        return;
      }
      face = target.shape.faces[m.index];
      warn?.(`face "${nm}" was renamed by an upstream edit; re-matched geometrically`);
    }
    // The whole smooth surface, then its boundary: an edge used by exactly one
    // of the surface's faces. (Facet seams are used by two and drop out.)
    const rep = clusterOf.get(face.hashCode) ?? face.hashCode;
    const surface: Face[] = [];
    for (const [h, r] of clusterOf) {
      if (r !== rep) continue;
      const f = byHash.get(h);
      if (f) surface.push(f);
    }
    if (surface.length === 0) surface.push(face);
    const useCount = new Map<number, number>();
    for (const f of surface) {
      for (const e of f.edges) useCount.set(e.hashCode, (useCount.get(e.hashCode) ?? 0) + 1);
    }
    for (const [h, n] of useCount) if (n === 1) wantedEdges.add(h);
  });

  const hits = target.shape.edges.filter((e) => wantedEdges.has(e.hashCode));
  return { hits, lost };
}

/**
 * True when any two of these edges meet at a shared vertex — i.e. they touch.
 *
 * The boolean fast path sweeps a wedge along each edge independently and stops
 * it at the edge's ends. Where two dressed edges meet, their wedges overlap in
 * the corner and the cut leaves it subdivided rather than mitred: chamfering two
 * adjacent top edges of a box shredded the top face into a grid of slivers and
 * cost it its `+z` name. Mitring a corner is what BRepFilletAPI does properly,
 * so touching selections are handed back to it — the same reasoning as the
 * tangent-chain gate, one step further along the same edge.
 *
 * A closed edge starts and ends at one vertex, so each edge's own endpoints are
 * de-duplicated before looking for collisions with other edges.
 */
function edgesShareAVertex(hits: Edge[]): boolean {
  const vkey = (p: V3) => `${Math.round(p[0] * 1e3)},${Math.round(p[1] * 1e3)},${Math.round(p[2] * 1e3)}`;
  const seen = new Set<string>();
  for (const e of hits) {
    let pts: V3[];
    try {
      pts = sampleEdgePoints(e);
    } catch {
      return true;
    } // unreadable — assume the worst
    if (pts.length < 2) continue;
    const ends = new Set([vkey(pts[0]), vkey(pts[pts.length - 1])]);
    for (const k of ends) {
      if (seen.has(k)) return true;
      seen.add(k);
    }
  }
  return false;
}

/** The reference face for an angled chamfer: one of the (≤2) faces meeting at
 *  `edge`, picked deterministically so the bevel doesn't flip side between
 *  regens. Faces are ordered by their PERSISTENT name (the same names the rest
 *  of the document references), unnamed ones last and broken by hashCode;
 *  `flip` takes the second one. Returns null when the edge has no adjacent face
 *  in `adj` (so the caller can fall back to a symmetric chamfer). */
function chamferRefFace(adj: Map<number, Face[]>, names: Map<number, string>, edge: Edge, flip: boolean): Face | null {
  const faces = adj.get(edge.hashCode);
  if (!faces || faces.length === 0) return null;
  const ordered = [...faces].sort((a, b) => {
    const na = names.get(a.hashCode);
    const nb = names.get(b.hashCode);
    if (na !== nb) {
      if (na === undefined) return 1;
      if (nb === undefined) return -1;
      return na < nb ? -1 : 1;
    }
    return a.hashCode - b.hashCode;
  });
  return ordered[flip && ordered.length > 1 ? 1 : 0];
}

/** A planar face through 3+ coplanar world points, on their own plane. Used for a
 *  chamfer's cross-section triangle; null if the points are collinear. */
function polygonFace(pts: V3[]): Face | null {
  if (pts.length < 3) return null;
  const e1: V3 = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]];
  const e2: V3 = [pts[2][0] - pts[0][0], pts[2][1] - pts[0][1], pts[2][2] - pts[0][2]];
  const nRaw = vcross(e1, e2);
  if (Math.hypot(nRaw[0], nRaw[1], nRaw[2]) < 1e-12) return null;
  const n = vunit(nRaw);
  const u = vunit(e1);
  const frame: ResolvedFrame = { origin: pts[0], uAxis: u, vAxis: vcross(n, u), normal: n };
  const outline: [number, number][] = pts.map((p) => {
    const d: V3 = [p[0] - pts[0][0], p[1] - pts[0][1], p[2] - pts[0][2]];
    return [vdot(d, u), vdot(d, frame.vAxis as V3)];
  });
  return regionFace({ kind: "sketchRegion", outline, frame }, planeOf(frame));
}

/** A fillet's cross-section as a face: two segments out along the faces, closed
 *  by a TRUE arc of radius `r` tangent to both. Built from exact curve segments
 *  rather than a polyline, so the rounded surface really is round rather than a
 *  fan of chords. Null if the points are degenerate. */
/**
 * The cross-section of a revolved ring tool: the corner region to remove, but
 * with its OUTER boundary pushed `margin` clear of both faces.
 *
 * The per-edge wedge can afford a sharp corner, because its two legs lie exactly
 * IN the body's two faces and OCCT's fuzzy boolean copes with coincidence. A
 * revolved tool cannot: its outer surface is a cylinder that would be exactly
 * TANGENT to each of the 96 wall facets, touching at every vertex and nowhere
 * else, and the cut fails outright (StdFail_NotDone). Padding outward turns
 * every contact transversal.
 *
 * Local frame: u along the reference face, v along the other, so the material is
 * the u ≥ 0, v ≥ 0 quadrant and the padding runs into negative u and v — outside
 * the solid, where there is nothing to disturb.
 */
function ringSectionFace(
  op: "chamfer" | "fillet",
  corner: V3,
  towardRef: V3,
  towardOther: V3,
  legs: { ref: number; other: number },
  margin: number,
): Face | null {
  const u = vunit(towardRef);
  const v = vunit(towardOther);
  const n = vcross(u, v);
  if (Math.hypot(n[0], n[1], n[2]) < 1e-12) return null;
  const frame: ResolvedFrame = { origin: corner, uAxis: u, vAxis: v, normal: vunit(n) };
  const m = margin;
  // A fillet takes the whole padded BOX; its round is carved out afterwards by
  // subtracting an analytic torus (see revolvedRingTool). Revolving the arc
  // directly is geometrically right but yields a generic REVOLUTION_SURFACE,
  // which has no fast intersector. A chamfer's bevel closes the box across the
  // corner instead, and a revolved line canonicalises to a CONE by itself.
  const outline: [number, number][] =
    op === "fillet"
      ? [
          [legs.ref, -m],
          [-m, -m],
          [-m, legs.other],
          [legs.ref, legs.other],
        ]
      : [
          [legs.ref, 0],
          [legs.ref, -m],
          [-m, -m],
          [-m, legs.other],
          [0, legs.other],
        ];
  const segments: ProfileSegment[] = outline.slice(1).map((to) => ({ kind: "line" as const, to }));
  segments.push({ kind: "line", to: outline[0] });
  try {
    return regionFace({ kind: "sketchRegion", outline, frame, segmentStart: outline[0], segments }, planeOf(frame));
  } catch {
    return null;
  }
}

function filletFace(onEdge: V3, towardRef: V3, towardOther: V3, r: number): Face | null {
  const cs = filletCrossSection(onEdge, towardRef, towardOther, r);
  if (!cs) return null;
  // A 2D frame on the cross-section's own plane: u along the reference face, v
  // along the other. Both legs are the radius, so the plane is well conditioned.
  const u = vunit(towardRef);
  const v = vunit(towardOther);
  const n = vcross(u, v);
  if (Math.hypot(n[0], n[1], n[2]) < 1e-12) return null;
  const frame: ResolvedFrame = { origin: onEdge, uAxis: u, vAxis: v, normal: vunit(n) };
  const uv = (p: V3): [number, number] => {
    const d: V3 = [p[0] - onEdge[0], p[1] - onEdge[1], p[2] - onEdge[2]];
    return [vdot(d, u), vdot(d, v)];
  };
  // Loop: corner → along the reference face → arc (through arcMid) → back. The
  // `outline` is the faceted fallback; `segments` is what the kernel prefers.
  const corner = uv(cs.corner);
  const endRef = uv(cs.endRef);
  const endOther = uv(cs.endOther);
  const arcMid = uv(cs.arcMid);
  try {
    return regionFace(
      {
        kind: "sketchRegion",
        outline: [corner, endRef, arcMid, endOther],
        frame,
        segmentStart: corner,
        segments: [
          { kind: "line", to: endRef },
          { kind: "arc", mid: arcMid, to: endOther },
        ],
      },
      planeOf(frame),
    );
  } catch {
    return null; // the caller falls back to OCCT
  }
}

/** What a wedge needs to know about the rest of the body to run out past its
 *  edge's ends: the faces at a vertex, and a limit on how far it could usefully go. */
interface WedgeEnds {
  facesAt(vertex: V3): Face[];
  diagonal: number;
}

function wedgeEndsOf(shape: Shape3D, adj: Map<number, Face[]>): WedgeEnds {
  const ends = shape.edges.flatMap((e) => {
    const faces = adj.get(e.hashCode) ?? [];
    return [
      { at: e.startPoint.toTuple() as V3, faces },
      { at: e.endPoint.toTuple() as V3, faces },
    ];
  });
  return {
    facesAt(vertex) {
      const found = new Map<number, Face>();
      for (const { at, faces } of ends) {
        // A fuzzy boolean's edges can disagree about a shared vertex by up to its
        // tolerance, so this can't be an exact match.
        if (Math.hypot(at[0] - vertex[0], at[1] - vertex[1], at[2] - vertex[2]) > BOOL_FUZZY) continue;
        for (const f of faces) found.set(f.hashCode, f);
      }
      return [...found.values()];
    },
    diagonal: bboxDiagonal(shape),
  };
}

/** The solid a chamfer or fillet removes (or adds), for the one configuration
 *  where it can be built exactly by hand: a STRAIGHT edge between two PLANAR faces
 *  meeting at a right angle. `convex` says whether the caller should CUT it away or
 *  FUSE it in. The two differ only in the cross-section — a straight bevel for a
 *  chamfer, an arc tangent to both faces for a fillet; the sweep, the convexity
 *  test, the fit checks and the concave bounding are shared.
 *
 *  Why this exists. BRepFilletAPI must propagate the run-out onto whatever
 *  adjoins the edge's ends. On a round wall made of flats the run-out reaches a
 *  facet boundary as soon as the chamfer is wider than one facet chord, and OCCT
 *  fails. Measured on a 96-gon at r = 18 (chord 1.178mm): builds at 1.17, fails at
 *  1.18; halving the facet count to 48 (chord 2.356) moves the cutoff to between 2
 *  and 3. So the biggest chamfer you could build WAS the facet chord — the rounder
 *  the wall, the smaller the chamfer, which is backwards. A boolean has no run-out
 *  to propagate, so faceting stops mattering.
 *
 *  Returns null for anything it can't do exactly, so the caller falls back. */
function dressUpWedgeFor(
  op: "chamfer" | "fillet",
  edge: Edge,
  adjacent: Face[],
  size: number,
  angleDeg: number,
  flip: boolean,
  id: string,
  ends: WedgeEnds,
): { wedge: NamedShape; convex: boolean; ranOut: boolean } | null {
  if (edge.geomType !== "LINE" || adjacent.length !== 2) return null;
  if (adjacent.some((f) => f.geomType !== "PLANE")) return null;

  let pts: V3[];
  try {
    pts = sampleEdgePoints(edge);
  } catch {
    return null;
  }
  if (pts.length < 2) return null;
  const a = pts[0],
    b = pts[pts.length - 1];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  if (!(len > 1e-9)) return null;
  const along = vunit([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);

  const n1 = faceOutwardNormal(adjacent[0]);
  const n2 = faceOutwardNormal(adjacent[1]);
  if (!n1 || !n2) return null;
  if (!isRightAngle(n1, n2)) return null;

  const mid: V3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
  const t1 = inFaceDirection(along, n1, mid, adjacent[0].center.toTuple() as V3);
  const t2 = inFaceDirection(along, n2, mid, adjacent[1].center.toTuple() as V3);
  if (!t1 || !t2) return null;
  const convex = isConvexEdge(t1, n2);

  // A fillet has no angle: both legs are the radius.
  const legs =
    op === "fillet"
      ? size > 1e-9 && Number.isFinite(size)
        ? { ref: size, other: size }
        : null
      : chamferLegs(size, angleDeg);
  if (!legs) return null;
  const [tRef, tOther] = flip ? [t2, t1] : [t1, t2];
  const [fRef, fOther] = flip ? [adjacent[1], adjacent[0]] : [adjacent[0], adjacent[1]];

  // How far a face reaches from the edge in a direction — the room a leg has.
  const reach = (f: Face, t: V3): number => {
    let far = 0;
    for (const e of f.edges) {
      let ps: V3[];
      try {
        ps = sampleEdgePoints(e);
      } catch {
        continue;
      }
      for (const p of ps) far = Math.max(far, vdot([p[0] - mid[0], p[1] - mid[1], p[2] - mid[2]], t));
    }
    return far;
  };
  if (!legFits(legs.ref, reach(fRef, tRef))) return null;
  if (!legFits(legs.other, reach(fOther, tOther))) return null;

  // Sweep the cross-section triangle along the edge, a hair past both ends so the
  // booleans intersect transversally instead of exactly touching at the endpoints.
  // A convex wedge also runs out past any end whose face slopes away (see
  // wedgeRunOut). A concave one is left alone: it fills a notch, and is bounded by
  // the two faces' extents below.
  const pad = Math.max(len * 1e-3, 1e-4);
  const corners: V3[] = [scaleAdd([0, 0, 0], tRef, legs.ref), scaleAdd([0, 0, 0], tOther, legs.other)];
  const runOutAt = (vertex: V3, alongOut: V3): number | null => {
    if (!convex) return 0;
    const normals: V3[] = [];
    for (const f of ends.facesAt(vertex)) {
      if (f.hashCode === adjacent[0].hashCode || f.hashCode === adjacent[1].hashCode) continue;
      let n: V3 | null;
      try {
        n = f.geomType === "PLANE" ? faceOutwardNormal(f) : vunit(f.normalAt(new Vector(vertex)).toTuple() as V3);
      } catch {
        n = null;
      }
      if (!n) return null;
      normals.push(n);
    }
    const dist = Math.min(wedgeRunOut(alongOut, corners, normals), ends.diagonal);
    return dist > pad ? dist : 0;
  };
  const atStart = runOutAt(a, [-along[0], -along[1], -along[2]]);
  const atEnd = runOutAt(b, along);
  if (atStart === null || atEnd === null) return null;
  const o = scaleAdd(a, along, -(pad + atStart));
  const tri =
    op === "fillet" ? filletFace(o, tRef, tOther, legs.ref) : polygonFace(chamferTriangle(o, tRef, tOther, legs));
  if (!tri) return null;

  let wedge: NamedShape;
  try {
    wedge = prismFromFace(tri, new Vector(along), len + 2 * pad + atStart + atEnd, `${id}/wedge`);
  } catch {
    return null;
  }
  const ranOut = atStart > 0 || atEnd > 0;

  // A tool's names must not leak into the result: leaving the new faces unnamed
  // lets the caller name them `${id}/chamfer`, as the OCCT path does.
  const bare = (s: NamedShape): NamedShape => ({ shape: s.shape, names: new Map() });
  if (convex) return { wedge: bare(wedge), convex, ranOut };

  // Concave: the notch lies OUTSIDE the body, so the body can't bound the wedge.
  // Bound it by the two faces' own extents swept outwards — the notch exists
  // exactly where both faces do. Without this the wedge protrudes past the edge's
  // ends, since a chamfer along a diameter runs off the rim where its
  // cross-section is already outside the cylinder.
  try {
    let bounded = wedge;
    for (let i = 0; i < 2; i++) {
      const sweep = prismFromFace(
        adjacent[i],
        new Vector(i === 0 ? n1 : n2),
        Math.max(legs.ref, legs.other) * 4 + 1,
        `${id}/bound`,
      );
      const next = booleanNamed("common", bounded, sweep);
      if (bounded !== wedge) bounded.shape.delete();
      sweep.shape.delete();
      bounded = next;
    }
    if (bounded.shape.faces.length === 0) {
      bounded.shape.delete();
      wedge.shape.delete();
      return null;
    }
    if (bounded !== wedge) wedge.shape.delete();
    return { wedge: bare(bounded), convex, ranOut };
  } catch {
    return null;
  }
}

/** Name whatever a boolean-built dress-up created and bound it. The faces the
 *  booleans made carry no name (the tools were stripped), so they are the
 *  bevels/rounds — named as the OCCT path names them. `changedBox` bounds just
 *  those faces, which is what keeps the delta preview honest. */
function nameBooleanDressUp(
  acc: NamedShape,
  op: "chamfer" | "fillet",
  id: string,
): NamedShape & { changedBox?: [Vec3, Vec3] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const names = new Map(acc.names);
  const bnd = new oc.Bnd_Box();
  let n = 0;
  for (const f of acc.shape.faces) {
    if (names.has(f.hashCode)) continue;
    names.set(f.hashCode, n === 0 ? `${id}/${op}` : `${id}/${op}#${n}`);
    n++;
    oc.BRepBndLib.Add(f.wrapped, bnd, false);
  }
  let changedBox: [Vec3, Vec3] | undefined;
  if (!bnd.IsVoid()) {
    const lo = bnd.CornerMin(),
      hi = bnd.CornerMax();
    changedBox = [
      [lo.X(), lo.Y(), lo.Z()],
      [hi.X(), hi.Y(), hi.Z()],
    ];
  }
  bnd.delete();
  return { shape: acc.shape, names, changedBox };
}

/**
 * The dress-up tool for a whole faceted circle: the cross-section swept ONCE all
 * the way round, instead of one prism per chord.
 *
 * A 96-chord rim has no good per-chord answer. Sweeping a wedge along each chord
 * leaves the corners between them uncut — a castellated crown of 96 teeth. And
 * `BRepFilletAPI`, handed the 96 edges, returns a top face whose boundary wire
 * SELF-OVERLAPS: each inner edge keeps its full original chord length (measured:
 * perimeter 188.46mm, the circumference of the r=30 rim it came from, on a ring
 * at r=26 where a mitred 96-gon would be 163.3) so consecutive edges cross by
 * 0.29°. That renders correctly and poisons everything built on that face —
 * extruding it carries the bad wire up, and dressing THAT rim is what produced
 * the crown in the wild.
 *
 * Revolving one cross-section has neither problem: the result is a single
 * analytic round/bevel face bounded by true circles.
 *
 * The cross-section is placed at the ring's CIRCUMSCRIBED radius — a chord's
 * midpoint is nearer than its endpoints by the sagitta, so a tool built at the
 * midpoint radius would fall short at each vertex and leave 96 slivers, the
 * crown again in miniature. At the vertex radius the tool covers the corner
 * everywhere and merely cuts ~16µm deeper into the wall mid-chord (r=30, 96
 * facets), far below the faceting error already present.
 *
 * CONVEX rings only. A concave ring is added material rather than removed, so
 * which way the sagitta should err is the opposite question, and the existing
 * paths already handle the concave joints this codebase cares about — see
 * verify-fillet-boolean. Returns null for anything it can't do exactly.
 */
function revolvedRingTool(
  op: "chamfer" | "fillet",
  hits: Edge[],
  adj: Map<number, Face[]>,
  size: number,
  angleDeg: number,
  flip: boolean,
): { tool: NamedShape; sagitta: number } | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;

  // Every chord must be a straight edge between two planar faces, or this is not
  // the faceted-circle shape we think it is.
  const chords: [V3, V3][] = [];
  for (const e of hits) {
    if (e.geomType !== "LINE") return null;
    const fs = adj.get(e.hashCode);
    if (!fs || fs.length !== 2 || fs.some((f) => f.geomType !== "PLANE")) return null;
    let pts: V3[];
    try {
      pts = sampleEdgePoints(e);
    } catch {
      return null;
    }
    if (pts.length < 2) return null;
    chords.push([pts[0], pts[pts.length - 1]]);
  }
  const ring = fitRing(chords);
  if (!ring) return null;

  // Geometry at one representative chord — the ring is uniform, so any will do.
  const rep = hits[0];
  const adjacent = adj.get(rep.hashCode)!;
  const [a, b] = chords[0];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  if (!(len > 1e-9)) return null;
  const along = vunit([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
  const n1 = faceOutwardNormal(adjacent[0]);
  const n2 = faceOutwardNormal(adjacent[1]);
  if (!n1 || !n2 || !isRightAngle(n1, n2)) return null;
  const mid: V3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
  const t1 = inFaceDirection(along, n1, mid, adjacent[0].center.toTuple() as V3);
  const t2 = inFaceDirection(along, n2, mid, adjacent[1].center.toTuple() as V3);
  if (!t1 || !t2) return null;
  if (!isConvexEdge(t1, n2)) return null;

  const legs =
    op === "fillet"
      ? size > 1e-9 && Number.isFinite(size)
        ? { ref: size, other: size }
        : null
      : chamferLegs(size, angleDeg);
  if (!legs) return null;
  const [tRef, tOther] = flip ? [t2, t1] : [t1, t2];
  const [fRef, fOther] = flip ? [adjacent[1], adjacent[0]] : [adjacent[0], adjacent[1]];

  // Both legs must fit on their face, same test as the per-edge wedge.
  const reach = (f: Face, t: V3): number => {
    let far = 0;
    for (const e of f.edges) {
      let ps: V3[];
      try {
        ps = sampleEdgePoints(e);
      } catch {
        continue;
      }
      for (const p of ps) far = Math.max(far, vdot([p[0] - mid[0], p[1] - mid[1], p[2] - mid[2]], t));
    }
    return far;
  };
  if (!legFits(legs.ref, reach(fRef, tRef))) return null;
  if (!legFits(legs.other, reach(fOther, tOther))) return null;

  // Rebuild the cross-section in the AXIAL half-plane through this chord. The
  // chord's own perpendicular plane is tilted off the axis by half a facet, and
  // revolving a profile that isn't axial sweeps a skewed surface.
  const spoke: V3 = [mid[0] - ring.center[0], mid[1] - ring.center[1], mid[2] - ring.center[2]];
  const height = vdot(spoke, ring.axis);
  const radial = vunit([
    spoke[0] - ring.axis[0] * height,
    spoke[1] - ring.axis[1] * height,
    spoke[2] - ring.axis[2] * height,
  ]);
  if (!(Math.hypot(radial[0], radial[1], radial[2]) > 0.5)) return null;
  // The circumferential direction — the component to drop from each leg.
  const around = vunit(vcross(ring.axis, radial));
  const axialize = (t: V3): V3 => {
    const k = vdot(t, around);
    return vunit([t[0] - around[0] * k, t[1] - around[1] * k, t[2] - around[2] * k]);
  };
  const aRef = axialize(tRef);
  const aOther = axialize(tOther);
  if (!(Math.hypot(...aRef) > 0.5) || !(Math.hypot(...aOther) > 0.5)) return null;
  // The corner, moved out to the vertex radius (see the sagitta note above).
  const corner: V3 = [
    ring.center[0] + radial[0] * ring.radius + ring.axis[0] * height,
    ring.center[1] + radial[1] * ring.radius + ring.axis[1] * height,
    ring.center[2] + radial[2] * ring.radius + ring.axis[2] * height,
  ];

  // Clear the wall by more than the sagitta (chord midpoints sit that far inside
  // the vertex radius) and the cap by a hair, so no surface is tangent — but keep
  // it small enough that the tool cannot reach a neighbouring feature.
  //
  // The floor is a comfortable multiple of the boolean's fuzzy value so the
  // OUTER surface can never read as coincident either. A tenth of a millimetre
  // is far too little to reach a neighbouring feature. (What actually decides
  // whether the facets survive intact is the fuzz used for the cut, not this —
  // see the sagitta note at the call site.)
  const sagitta = ring.radius * (1 - Math.cos(Math.PI / ring.segments));
  const margin = Math.max(sagitta * 4, size * 0.02, BOOL_FUZZY * 10);
  const section = ringSectionFace(op, corner, aRef, aOther, legs, margin);
  if (!section) return null;

  try {
    // Analytic MakeRevol, NOT the faceted loft revolveFromFace prefers. The
    // faceted tool carries 480 faces here and made the cut far worse: 1807ms for
    // a fillet and 1223ms for a chamfer, against 1276 and 148 analytically.
    const pnt = new oc.gp_Pnt(ring.center[0], ring.center[1], ring.center[2]);
    const dir = new oc.gp_Dir(ring.axis[0], ring.axis[1], ring.axis[2]);
    const ax1 = new oc.gp_Ax1(pnt, dir);
    const builder = new oc.BRepPrimAPI_MakeRevol(section.wrapped, ax1, 2 * Math.PI, false);
    let shape = castAndDelete(builder.Shape()) as Shape3D;
    builder.delete();
    if (op === "fillet") {
      // Subtract the round as an ANALYTIC torus. OCCT canonicalises a revolved
      // LINE into a cone or cylinder — which is why a chamfer's band comes out
      // CONE and cuts in 148ms — but leaves a revolved arc as a generic
      // REVOLUTION_SURFACE with no fast intersector, and that cut measured
      // 1276ms against the same 96 facets. Built this way the band is a real
      // TORUS, so the intersections stay analytic.
      //
      // The arc's centre sits one radius in along both faces from the corner;
      // revolved, that is a torus of major radius |centre − axis| and minor
      // radius `legs.ref`, coaxial with the ring.
      const ctr: V3 = [
        corner[0] + aRef[0] * legs.ref + aOther[0] * legs.ref,
        corner[1] + aRef[1] * legs.ref + aOther[1] * legs.ref,
        corner[2] + aRef[2] * legs.ref + aOther[2] * legs.ref,
      ];
      const spokeC: V3 = [ctr[0] - ring.center[0], ctr[1] - ring.center[1], ctr[2] - ring.center[2]];
      const hC = vdot(spokeC, ring.axis);
      const major = Math.hypot(
        spokeC[0] - ring.axis[0] * hC,
        spokeC[1] - ring.axis[1] * hC,
        spokeC[2] - ring.axis[2] * hC,
      );
      if (!(major > legs.ref)) {
        shape.delete();
        return null;
      } // torus would self-intersect
      const tp = new oc.gp_Pnt(
        ring.center[0] + ring.axis[0] * hC,
        ring.center[1] + ring.axis[1] * hC,
        ring.center[2] + ring.axis[2] * hC,
      );
      const td = new oc.gp_Dir(ring.axis[0], ring.axis[1], ring.axis[2]);
      const ax2 = new oc.gp_Ax2(tp, td);
      const tb = new oc.BRepPrimAPI_MakeTorus(ax2, major, legs.ref);
      const torus: NamedShape = { shape: castAndDelete(tb.Shape()) as Shape3D, names: new Map() };
      tb.delete();
      const carved = booleanNamed("cut", { shape, names: new Map() }, torus);
      torus.shape.delete();
      shape.delete();
      shape = carved.shape;
    }
    // Unnamed on purpose: the caller names whatever the boolean creates, exactly
    // as it does for the per-edge wedges and the OCCT path.
    return { tool: { shape, names: new Map() }, sagitta };
  } catch {
    return null;
  }
}

/** Chamfer or fillet the named edges of a body, propagating face names through
 *  the operation's history (modified faces keep their names; the new bevel/round
 *  faces are named after the feature). Modifies geometry; returns a NamedShape.
 *  `angle` (chamfer only, degrees) bevels asymmetrically: `size` is measured on
 *  the reference face and the bevel leaves it at `angle`. Undefined — and 45,
 *  which is the same cut — uses OCCT's plain symmetric chamfer instead.
 *  `changedBox` bounds the faces the operation GENERATED (the bevels/rounds) —
 *  i.e. where the shape actually changed. Used to keep the delta preview honest;
 *  see the `previewDelta` branch. */
function dressUpNamed(
  op: "chamfer" | "fillet",
  target: Body,
  edgeNames: string[],
  edgeRefs: ResolvedEdgeRef[] | undefined,
  size: number,
  id: string,
  warn?: Warn,
  angle?: number,
  flip?: boolean,
  faceNames?: string[],
  faceRefs?: ResolvedFaceRef[],
): NamedShape & { changedBox?: [Vec3, Vec3] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const { hits, lost } = resolveDressUpEdges(target, edgeNames, edgeRefs, warn);
  // Selected faces contribute their boundary edges, merged into the same list —
  // from here on a face selection IS an edge selection, so chain expansion, the
  // boolean fast path and the OCCT fallback all behave identically.
  if (faceNames?.length) {
    const fromFaces = faceBoundaryEdgesNamed(target, faceNames, faceRefs, warn);
    const have = new Set(hits.map((e) => e.hashCode));
    for (const e of fromFaces.hits)
      if (!have.has(e.hashCode)) {
        have.add(e.hashCode);
        hits.push(e);
      }
    if (fromFaces.lost.length > 0) {
      warn?.(
        `${fromFaces.lost.length} of ${faceNames.length} faces could not be re-found and were skipped: ` +
          `${fromFaces.lost.join(", ")} — edit the feature to re-pick them`,
      );
    }
  }
  if (hits.length === 0) {
    const what = faceNames?.length && edgeNames.length === 0 ? "faces" : "edges";
    throw new Error(
      `${op}: none of the ${what} could be re-found on the body (an upstream edit changed its shape) — edit the feature to re-pick them`,
    );
  }
  if (lost.length > 0) {
    warn?.(
      `${lost.length} of ${edgeNames.length} edges could not be re-found and were skipped: ${lost.join(", ")} — edit the feature to re-pick them`,
    );
  }

  // A stored edge list is a set of REPRESENTATIVES, not an inventory. Clicking a
  // faceted rim selects its whole tangent chain, but the feature saves the literal
  // segment names it had at the time — so if the wall is later cut into more
  // facets, the same list resolves to only PART of the rim and you get part of a
  // chamfer, silently. Expanding each hit to its chain makes "this rim" mean the
  // rim however finely it is cut. A straight edge is its own singleton and passes
  // through untouched, which is the common case. See geom/edgeChains.
  const chainOf = edgeChainsFrom(target.shape);
  const wanted = expandToChains(
    hits.map((e) => e.hashCode),
    chainOf,
  );
  const added = expansionCount(
    hits.map((e) => e.hashCode),
    wanted,
  );
  if (added > 0) {
    const byHash = new Map(target.shape.edges.map((e) => [e.hashCode, e]));
    hits.length = 0;
    for (const h of wanted) {
      const e = byHash.get(h);
      if (e) hits.push(e);
    }
    warn?.(
      `the stored selection covered ${hits.length - added} of ${hits.length} segments of its edge chain, ` +
        `so ${added} more were included to dress the whole curve — re-pick the edge to store it afresh`,
    );
  }

  // Edge → its (≤2) adjacent faces. Wanted by the angled-chamfer reference pick
  // and by the boolean fast path, so it's built either way.
  const adj = new Map<number, Face[]>();
  for (const f of target.shape.faces) {
    for (const e of f.edges) {
      const arr = adj.get(e.hashCode);
      if (arr) arr.push(f);
      else adj.set(e.hashCode, [f]);
    }
  }

  // A closed faceted circle is dressed with ONE tool swept all the way round —
  // see revolvedRingTool for why neither per-chord wedges nor BRepFilletAPI can
  // do this rim justice. Tried first, since a ring is exactly the tangent chain
  // the per-edge path below refuses.
  //
  // One tool per CHAIN, since a selection can hold several rings at once —
  // picking a cylinder's wall means both of its rims. All-or-nothing, like the
  // per-edge path: if any chain isn't a ring the whole selection falls through,
  // so a mixed pick never gets dressed two different ways.
  {
    const byChain = new Map<number, Edge[]>();
    for (const e of hits) {
      const k = chainOf.get(e.hashCode) ?? e.hashCode;
      const arr = byChain.get(k);
      if (arr) arr.push(e);
      else byChain.set(k, [e]);
    }
    const rings: { tool: NamedShape; sagitta: number }[] = [];
    for (const group of byChain.values()) {
      const r = revolvedRingTool(op, group, adj, size, angle ?? 45, flip ?? false);
      if (!r) break;
      rings.push(r);
    }
    if (rings.length === byChain.size && rings.length > 0) {
      const tools = rings.map((r) => r.tool);
      try {
        const tool = tools.length === 1 ? tools[0] : compoundOf(tools);
        // The round is TANGENT to the ring's circumscribed cylinder, and the
        // faceted wall touches that cylinder only at its vertices — pulling away
        // by the sagitta in between. When the sagitta is under the boolean's
        // fuzzy value the cut cannot tell the two apart and splits every facet in
        // two (measured: r=20 and r=10, whose sagittas are 0.011 and 0.005 against
        // a 0.01 fuzzy, came out at 194 names instead of 99; r=30 and r=50, at
        // 0.016 and 0.027, were already clean). So the fuzz has to fit under the
        // gap it is meant to resolve — the tightest one, with several rings.
        const gap = Math.min(...rings.map((r) => r.sagitta));
        const cut = booleanNamed(
          "cut",
          { shape: target.shape, names: target.names },
          tool,
          Math.min(BOOL_FUZZY, gap / 4),
        );
        if (tool !== tools[0]) tool.shape.delete();
        for (const t of tools) t.shape.delete();
        // No unifySameDomain here, unlike the per-edge path: these cuts leave no
        // coplanar duplicates to merge, and its name transfer matches faces by
        // parallel normals + nearest centre, which happily hands a new round's
        // name to whichever flat face it points at — leaving the round nameless.
        return nameBooleanDressUp(cut, op, id);
      } catch {
        for (const t of tools) {
          try {
            t.shape.delete();
          } catch {
            /* already gone */
          }
        }
      }
    } else {
      for (const r of rings) r.tool.shape.delete();
    }
  }

  // Fast path: when EVERY edge is a straight edge between two perpendicular flat
  // faces, the chamfer or fillet is built as a boolean instead — exact there, and
  // unlike BRepFilletAPI indifferent to how the adjoining round walls are faceted
  // (see dressUpWedgeFor: the facet-chord ceiling). All-or-nothing,
  // and every wedge is derived from the ORIGINAL shape, so no edge has to be
  // re-found on a partially rebuilt body.
  //
  // Only for edges that STAND ALONE, though. A wedge is swept along one edge and
  // stops at its ends, so where the next dressed edge continues smoothly — the
  // chords of a faceted rim — consecutive wedges meet at an angle and leave the
  // corner between them uncut. Dressing a cylinder's whole rim that way came out
  // as a castellated crown, 96 leftover teeth, at every size (measured: 146 faces
  // and 528 edges regardless of radius, which is itself the tell — a real bevel's
  // topology moves with its size). Blending across a chain is what BRepFilletAPI
  // is for, so hand those back. The cases the boolean exists for — a diameter
  // across a cylinder's top, a box edge, a step — are all singletons.
  const chainSize = new Map<number, number>();
  for (const rep of chainOf.values()) chainSize.set(rep, (chainSize.get(rep) ?? 0) + 1);
  const standalone = hits.every((e) => (chainSize.get(chainOf.get(e.hashCode) ?? e.hashCode) ?? 1) === 1);
  if (hits.length > 0 && standalone && !edgesShareAVertex(hits)) {
    const wedges: { wedge: NamedShape; convex: boolean; ranOut: boolean }[] = [];
    const ends = wedgeEndsOf(target.shape, adj);
    let all = true;
    for (const e of hits) {
      const w = dressUpWedgeFor(op, e, adj.get(e.hashCode) ?? [], size, angle ?? 45, flip ?? false, id, ends);
      if (!w) {
        all = false;
        break;
      }
      wedges.push(w);
    }
    if (all && wedges.length === hits.length) {
      try {
        let acc: NamedShape = { shape: target.shape, names: target.names };
        let owns = false;
        for (const kind of ["cut", "fuse"] as const) {
          const inKind = wedges.filter((w) => (kind === "cut") === w.convex);
          const group = inKind.map((w) => w.wedge);
          if (group.length === 0) continue;
          // Wedges that ran out past their edges can overlap each other, even
          // though the edges don't touch, and a boolean's tool mustn't self-overlap.
          // So those are applied one at a time.
          const tools = inKind.some((w) => w.ranOut) ? group : [group.length === 1 ? group[0] : compoundOf(group)];
          for (const tool of tools) {
            const next = booleanNamed(kind, acc, tool);
            if (!group.includes(tool)) tool.shape.delete();
            if (owns) acc.shape.delete();
            acc = next;
            owns = true;
          }
        }
        for (const w of wedges) w.wedge.shape.delete();
        // A concave wedge is bounded by the extents of the two faces it lies
        // between, so its ends land exactly ON whatever the round runs out onto —
        // and a fuse keeps coplanar faces separate, leaving a hairline seam drawn
        // across each of them (measured: a filleted step came out 11 faces instead
        // of 9, one extra per end). Merge them, as the extrude and boolean paths
        // already do. Only when a boolean actually ran: otherwise `acc` still IS
        // the target body and unifyBody would delete it.
        if (owns) acc = unifyBody(acc);
        return nameBooleanDressUp(acc, op, id);
      } catch {
        // Fall through to OCCT below; the wedges are released either way.
        for (const w of wedges) {
          try {
            w.wedge.shape.delete();
          } catch {
            /* already gone */
          }
        }
      }
    } else {
      for (const w of wedges) w.wedge.shape.delete();
    }
  }

  const builder =
    op === "fillet"
      ? new oc.BRepFilletAPI_MakeFillet(target.shape.wrapped, oc.ChFi3d_FilletShape.ChFi3d_Rational)
      : new oc.BRepFilletAPI_MakeChamfer(target.shape.wrapped);

  // An angled chamfer needs a reference face per edge; 45° is exactly the
  // symmetric chamfer, so it keeps the simpler (and better-trodden) Add path.
  const angled = op === "chamfer" && angle !== undefined && Math.abs(angle - 45) > 1e-9;

  const dressed: Topo[] = [];
  for (const e of hits) {
    const ref = angled ? chamferRefFace(adj, target.names, e, flip ?? false) : null;
    if (ref) builder.AddDA(size, (angle! * Math.PI) / 180, e.wrapped, ref.wrapped);
    else builder.Add(size, e.wrapped);
    dressed.push(e.wrapped);
  }
  const progress = new oc.Message_ProgressRange();
  builder.Build(progress);
  const shape = castAndDelete(builder.Shape()) as Shape3D;

  const names = new Map<number, string>();
  const used = new Map<string, number>();
  const assign = (h: number, name: string) => {
    const c = used.get(name) ?? 0;
    used.set(name, c + 1);
    names.set(h, c === 0 ? name : `${name}#${c}`);
  };
  for (const f of target.shape.faces) {
    const nm = target.names.get(f.hashCode);
    if (!nm || builder.IsDeleted(f.wrapped)) continue;
    const images = drainList(builder.Modified(f.wrapped));
    if (images.length === 0) names.set(f.hashCode, nm);
    else for (const img of images) assign(hashOf(img), nm);
  }
  // The new bevel/round faces, generated from each dressed edge. Those faces
  // plus the edges they replaced bound the whole change exactly: everything the
  // operation added or removed lies between an original edge and the face that
  // superseded it.
  const bnd = new oc.Bnd_Box();
  for (const e of dressed) {
    oc.BRepBndLib.Add(e, bnd, false);
    for (const g of drainList(builder.Generated(e))) {
      assign(hashOf(g), `${id}/${op}`);
      oc.BRepBndLib.Add(g, bnd, false);
    }
  }
  let changedBox: [Vec3, Vec3] | undefined;
  if (!bnd.IsVoid()) {
    const lo = bnd.CornerMin();
    const hi = bnd.CornerMax();
    changedBox = [
      [lo.X(), lo.Y(), lo.Z()],
      [hi.X(), hi.Y(), hi.Z()],
    ];
  }
  bnd.delete();
  builder.delete();
  return { shape, names, changedBox };
}

/** An axis-aligned box solid spanning `[lo, hi]` grown by `margin` on every
 *  side. */
function boxFromBounds([lo, hi]: [Vec3, Vec3], margin: number): Shape3D {
  // makeBaseBox is centred in x and y, with its base on the z=0 plane.
  const box = makeBaseBox(
    hi[0] - lo[0] + 2 * margin,
    hi[1] - lo[1] + 2 * margin,
    hi[2] - lo[2] + 2 * margin,
  ) as Shape3D;
  return box.translate((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2] - margin) as Shape3D;
}

/** Re-resolve a Shell's stored face references (the faces to remove) against
 *  the body's current faces — mirrors `resolveDressUpEdges`: exact persistent
 *  name first, then a suffix-insensitive base-name match, then a geometric
 *  match on the stored fingerprint (centroid + normal). Emits a warning for
 *  every re-matched or lost face; only outright-lost faces are dropped. */
function resolveShellFaces(
  target: Body,
  faceNames: string[],
  faceRefs: ResolvedFaceRef[] | undefined,
  warn: Warn | undefined,
): { hits: Face[]; lost: string[] } {
  const faces = target.shape.faces;

  // Fast path: every requested name still exists — no fingerprinting needed.
  const byName = new Map<string, number>();
  faces.forEach((f, i) => {
    const nm = target.names.get(f.hashCode);
    if (nm !== undefined && !byName.has(nm)) byName.set(nm, i);
  });
  if (faceNames.every((nm) => byName.has(nm))) {
    return { hits: faceNames.map((nm) => faces[byName.get(nm)!]), lost: [] };
  }

  const found = new Set<number>();
  const rest: number[] = [];
  faceNames.forEach((nm, i) => {
    const at = byName.get(nm) ?? roundFaceFor(nm, faceRefs?.[i], faces, (k) => target.names.get(faces[k].hashCode));
    if (at === null) rest.push(i);
    else found.add(at);
  });
  if (rest.length === 0) return { hits: [...found].map((i) => faces[i]), lost: [] };

  // Slow path: build geometric candidates and match the rest one-to-one.
  // A face already found by name is spoken for.
  const free = faces.map((_, i) => i).filter((i) => !found.has(i));
  const candidates: NamedFaceCandidate[] = free
    .map((i) => faces[i])
    .map((f) => ({
      name: target.names.get(f.hashCode),
      center: f.center.toTuple() as [number, number, number],
      normal: f.geomType === "PLANE" ? (f.normalAt().normalized().toTuple() as [number, number, number]) : undefined,
    }));
  const refs: NamedFaceRefFingerprint[] = rest.map((i) => ({
    name: faceNames[i],
    center: faceRefs?.[i]?.center,
    normal: faceRefs?.[i]?.normal,
  }));
  const matches = matchFaces(refs, candidates, bboxDiagonal(target.shape));

  const lost: string[] = [];
  matches.forEach((m, r) => {
    const i = rest[r];
    if (m.kind === "lost") {
      lost.push(faceNames[i]);
      return;
    }
    found.add(free[m.index]);
    if (m.kind !== "name") {
      const nowName = candidates[m.index].name;
      warn?.(
        `face "${faceNames[i]}" was renamed by an upstream edit; re-matched ` +
          `${m.kind === "base" ? "by base name" : "geometrically"}${nowName ? ` (now "${nowName}")` : ""}`,
      );
    }
  });
  return { hits: [...found].map((i) => faces[i]), lost };
}

/** Is `result` a believable hollowing of `source`?
 *
 *  Face count alone is not enough, and quietly wasn't: MakeThickSolidByJoin on
 *  a lofted body returns a shape with ONE more face than it started with and a
 *  volume of exactly zero — a solid by topology, empty by geometry. That sailed
 *  through a `faces.length >` test and shipped an invisible body. Volume is the
 *  honest check: hollowing must leave something behind, and must remove
 *  something, so the result sits strictly between empty and the original.
 *
 *  BRepGProp integration isn't free, but it runs once per shell build (not per
 *  operand like a boolean chain), which is worth paying to never emit a
 *  phantom body. */
function isHollowedSolid(result: Shape3D, source: Shape3D): boolean {
  if (countSolids(result) === 0) return false;
  if (result.faces.length <= source.faces.length) return false;
  const srcVol = measureVolume(source);
  const resVol = measureVolume(result);
  // Relative floor, so this reads the same on a 2mm part and a 2m one.
  if (!(resVol > srcVol * 1e-6)) return false;
  return resVol < srcVol;
}

const SHELL_BUILD_FAILED =
  "Shell failed on this geometry — the offset could not be built. This is common on " +
  "freeform lofted surfaces; try a thinner wall, or hollow it by subtracting an inner body.";

/** Hollow out a body: remove the named faces (they become openings) and offset
 *  the remaining wall inward by `thickness`, propagating face names through
 *  the operation's history (kept faces keep their names; each kept face's new
 *  inner-offset face is named `"<name>/in"`). Zero faces makes a fully sealed
 *  hollow shell. Uses OCCT's `BRepOffsetAPI_MakeThickSolid` (the same op
 *  replicad's `.shell()` wraps) directly, since the running-fold model needs
 *  the target's `NamedShape` history, which replicad's high-level API doesn't
 *  expose. Modifies geometry; returns a NamedShape. */
function shellByOffset(target: Body, hits: Face[], thickness: number): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const removedHashes = new Set(hits.map((f) => f.hashCode));
  const facesToRemove = new oc.NCollection_List_TopoDS_Shape();
  for (const f of hits) facesToRemove.Append(f.wrapped);

  const builder = new oc.BRepOffsetAPI_MakeThickSolid();
  const progress = new oc.Message_ProgressRange();

  // A SEALED shell (no openings) cannot go through MakeThickSolidByJoin: that
  // op exists to open a solid along its closing faces, and handed an empty list
  // it does no work and returns the input untouched. Sealed shells therefore
  // produced a silently un-hollowed body until the result guard below started
  // rejecting them outright — and MakeThickSolidBySimple, the obvious
  // replacement, reports not-done for even a plain box in this OCCT build.
  // So build it the way the failure message tells users to: offset the solid
  // inward and subtract that. It's an ordinary boolean, so it also inherits
  // booleanRetrying's tolerance ladder for near-tangent walls.
  if (hits.length === 0) {
    const off = new oc.BRepOffsetAPI_MakeOffsetShape();
    // Everything from here to the cut is OCCT that can fail in ways that read
    // as gibberish to a user — IsDone() false, a null shape that blows up on
    // cast ("This shape has not type, it is null"), or a throw from deep in the
    // offsetter. A freeform loft hits all three. Whatever the mechanism, the
    // answer to the user is the same, so report the one actionable message
    // instead of leaking the internals.
    let cavity: Shape3D;
    try {
      off.PerformByJoin(
        target.shape.wrapped,
        -thickness,
        1e-3,
        oc.BRepOffset_Mode.BRepOffset_Skin,
        false,
        false,
        oc.GeomAbs_JoinType.GeomAbs_Arc,
        false,
        progress,
      );
      if (!off.IsDone()) throw new Error(SHELL_BUILD_FAILED);
      cavity = castAndDelete(off.Shape()) as Shape3D;
      if (cavity.faces.length === 0) throw new Error(SHELL_BUILD_FAILED);
    } catch {
      off.delete();
      builder.delete();
      progress.delete();
      facesToRemove.delete();
      throw new Error(SHELL_BUILD_FAILED);
    }
    // The cavity's walls inherit the identity of the faces they were offset
    // from, so a sealed shell names its inner faces "<face>/in" exactly like
    // the opened-face path does.
    const cavityNames = new Map<number, string>();
    for (const f of target.shape.faces) {
      const nm = target.names.get(f.hashCode);
      if (!nm) continue;
      // MakeOffsetShape reports the offset image under Generated for some
      // faces and Modified for others depending on whether the surface had to
      // be rebuilt, so take both rather than betting on one.
      const images = [...drainList(off.Generated(f.wrapped)), ...drainList(off.Modified(f.wrapped))];
      for (const img of images) cavityNames.set(hashOf(img), `${nm}/in`);
    }
    off.delete();
    builder.delete();
    progress.delete();
    facesToRemove.delete();

    let hollow: NamedShape;
    try {
      hollow = booleanRetrying(
        "cut",
        { shape: target.shape, names: target.names },
        { shape: cavity, names: cavityNames },
      );
    } catch {
      cavity.delete();
      throw new Error(SHELL_BUILD_FAILED);
    }
    cavity.delete();
    // Same degenerate-result guard as the opened path: a cut that collapsed
    // leaves a solid-less, empty or un-hollowed shape, which must not reach the
    // caller as a success.
    if (!isHollowedSolid(hollow.shape, target.shape)) {
      hollow.shape.delete();
      throw new Error(SHELL_BUILD_FAILED);
    }
    return hollow;
  }

  builder.MakeThickSolidByJoin(
    target.shape.wrapped,
    facesToRemove,
    -thickness,
    1e-3,
    oc.BRepOffset_Mode.BRepOffset_Skin,
    false,
    false,
    oc.GeomAbs_JoinType.GeomAbs_Arc,
    false,
    progress,
  );
  const shape = castAndDelete(builder.Shape()) as Shape3D;
  // MakeThickSolidByJoin can "succeed" and hand back a shape with no solid in it
  // (or the untouched input) on geometry it can't offset — freeform lofts with
  // many small spline patches are the usual case. Both look like success to the
  // caller, so check the result really is a hollowed solid rather than emitting a
  // zero-face body downstream.
  if (!isHollowedSolid(shape, target.shape)) {
    shape.delete();
    facesToRemove.delete();
    builder.delete();
    progress.delete();
    throw new Error(SHELL_BUILD_FAILED);
  }

  const names = new Map<number, string>();
  const used = new Map<string, number>();
  const assign = (h: number, name: string) => {
    const c = used.get(name) ?? 0;
    used.set(name, c + 1);
    names.set(h, c === 0 ? name : `${name}#${c}`);
  };
  for (const f of target.shape.faces) {
    // A removed face is skipped unconditionally: MakeThickSolidByJoin doesn't
    // reliably flag its "closing" faces IsDeleted (unlike a boolean/fillet),
    // so trusting IsDeleted here can leak the old name onto a stray hash that
    // happens to collide with an unrelated face in the result.
    if (removedHashes.has(f.hashCode)) continue;
    const nm = target.names.get(f.hashCode);
    if (!nm || builder.IsDeleted(f.wrapped)) continue;
    const images = drainList(builder.Modified(f.wrapped));
    if (images.length === 0) names.set(f.hashCode, nm);
    else for (const img of images) assign(hashOf(img), nm);
  }
  // The new inner-wall faces, generated as the offset image of each face that
  // was kept (an opening has no offset image of its own).
  for (const f of target.shape.faces) {
    if (removedHashes.has(f.hashCode)) continue;
    const nm = target.names.get(f.hashCode);
    if (!nm) continue;
    for (const g of drainList(builder.Generated(f.wrapped))) assign(hashOf(g), `${nm}/in`);
  }
  facesToRemove.delete();
  builder.delete();
  return { shape, names };
}

/** The loft a Shell target came from, when the body is still that loft and
 *  nothing else — see `loftShellSource`. */
type LoftShellSource = { id: string; profiles: RegionProfile[] };

/** How far past an opening the cavity reaches, as a multiple of the wall. The
 *  cut only has to CROSS the outer surface rather than touch it — a coincident
 *  face is the boolean that comes back empty — and reaching too far is free,
 *  since the excess is outside the body and removes nothing. */
const OPENING_OVERSHOOT = 2;

const SHELL_LOFT_FACE_UNSUPPORTED =
  "Shell couldn't work out where one of the picked faces meets this loft's sections, so it can't " +
  "open it. Pick a face of the loft itself — a cap or a side — rather than one of the inner faces " +
  "a previous shell created.";

/** Samples per section edge of the LOFT, when an opening is traced onto the
 *  sections. Every section is subdivided to about this multiple of the largest
 *  section's point count before tracing.
 *
 *  It has to be a multiple, not a match: `ThruSections` splits the sections
 *  against each other, so the loft can carry more side faces than either
 *  section has points — a square lofted to a hexagon has four and six, and
 *  twelve faces. Sampling at the sections' own resolution left most of those
 *  faces with no sample at all, and a pick on one of them traced to nothing. */
const OPENING_TRACE_RESOLUTION = 3;

/** Floor on points per traced section, so a coarse pair of sections still gets
 *  enough samples to tell their loft's faces apart. */
const MIN_TRACED_POINTS = 32;

/** Ceiling on points per refined section, so tracing an opening onto a section
 *  that is already dense can't explode the cavity's face count. */
const MAX_TRACED_POINTS = 400;

const SHELL_LOFT_OPENING_TOO_NARROW =
  "That face is narrower than the wall, so opening it leaves nothing open — the wall closes over " +
  "it from both sides. Use a thinner wall, or pick a larger face.";

/** The fallback's own, actionable failures — everything else it can throw is
 *  OCCT internals and gets mapped to `SHELL_BUILD_FAILED`. */
const SHELL_LOFT_DIAGNOSES = new Set<string>();

const SHELL_LOFT_WHOLE_SIDE =
  "That face is this loft's whole side, so opening it would leave no wall. Pick an end cap instead.";

const SHELL_LOFT_TOO_THICK =
  "That wall is too thick for this loft — insetting a section by it leaves nothing, or breaks it " +
  "into pieces. Try a thinner wall.";

for (const m of [
  SHELL_LOFT_FACE_UNSUPPORTED,
  SHELL_LOFT_TOO_THICK,
  SHELL_LOFT_OPENING_TOO_NARROW,
  SHELL_LOFT_WHOLE_SIDE,
]) {
  SHELL_LOFT_DIAGNOSES.add(m);
}

/** The frame's own normal, taken the way `planeOf` takes it. A frame's stored
 *  `normal` can be the NEGATIVE of `uAxis × vAxis` (the "front" datum is
 *  left-handed), and everything built here has to agree with the plane the
 *  sections are actually built on, not with the stored field. */
function frameAxis(f: ResolvedFrame): V3 {
  return vunit(vcross(f.uAxis as V3, f.vAxis as V3));
}

/** Whether a picked face is one of the loft's two end CAPS, which `loftBody`
 *  names `<id>/start` and `<id>/end`.
 *
 *  Nothing else is decided by name. A side face's name carries the index of the
 *  first section's edge it came from, but that index doesn't survive to the
 *  other sections (see `traceOpenings`), so the side wall is matched by
 *  geometry instead — which also covers the `f{n}` faces whose history
 *  `loftBody` couldn't follow, and any name a boolean has since suffixed. */
function loftFacePart(name: string | undefined, loftId: string): "start" | "end" | null {
  const part = loftNamePart(name, loftId);
  return part === "start" || part === "end" ? part : null;
}

function loftNamePart(name: string | undefined, loftId: string): string | null {
  if (!name || !name.startsWith(`${loftId}/`)) return null;
  // A boolean or re-match can suffix a name with "#n"; the part is unchanged.
  return name.slice(loftId.length + 1).replace(/#\d+$/, "");
}

/** The first section's edge a `<id>/side{i}` face was generated from, or null
 *  for anything else (a cap, an `f{n}` whose history was lost, a stale name). */
function loftSideIndex(name: string | undefined, loftId: string): number | null {
  const m = /^side(\d+)$/.exec(loftNamePart(name, loftId) ?? "");
  return m ? Number(m[1]) : null;
}

/** A big planar face lying in `frame`'s plane, shifted `along` the frame axis
 *  by `offset`, sized to cover `span` in every direction from the plane's
 *  projection of `center`. Used as the tool face for the end trims. */
function planeCoverFace(frame: ResolvedFrame, offset: number, center: V3, span: number): Face {
  const axis = frameAxis(frame);
  const origin: V3 = [
    frame.origin[0] + axis[0] * offset,
    frame.origin[1] + axis[1] * offset,
    frame.origin[2] + axis[2] * offset,
  ];
  const d: V3 = [center[0] - origin[0], center[1] - origin[1], center[2] - origin[2]];
  const cu = vdot(d, frame.uAxis as V3);
  const cv = vdot(d, frame.vAxis as V3);
  const plane = new Plane(origin, frame.uAxis, axis);
  const drawing = draw()
    .movePointerTo([cu - span, cv - span])
    .lineTo([cu + span, cv - span])
    .lineTo([cu + span, cv + span])
    .lineTo([cu - span, cv + span])
    .close();
  return (drawing.sketchOnPlane(plane) as unknown as Sketch).face();
}

/** Subdivide a section's edges until none is longer than `maxLen`, inserting
 *  points ON the existing edges — the polygon is geometrically identical, just
 *  described more finely. Used before an opening is traced onto a section: a
 *  6-point hexagon can't express which sixteenth of itself sits under a face
 *  generated from a 96-point circle, but its subdivision can. */
function refineOutline(outline: [number, number][], maxLen: number, cap: number): [number, number][] {
  const n = outline.length;
  if (!(maxLen > 0) || n < 3) return outline;
  const out: [number, number][] = [];
  for (let i = 0; i < n && out.length < cap; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % n];
    out.push(a);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // The epsilon keeps a section from splitting against ITSELF: `maxLen` comes
    // from the finest section's AVERAGE edge, so that section's own edges divide
    // out at 1.0000000001 and every one of them would split in two, leaving a
    // ring of alternating long and short edges that is harder to erode than the
    // regular one it started as.
    const pieces = Math.min(Math.ceil(len / maxLen - 1e-9), Math.max(1, cap - out.length));
    for (let k = 1; k < pieces; k++) {
      const t = k / pieces;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

/** Which edges of each section lie under `faces` — the opening, traced onto the
 *  sections geometrically rather than by index.
 *
 *  `loftBody` names a side face after edge *i of the FIRST section's wire*, and
 *  that index means nothing on the others: `ThruSections` splits the sections
 *  against each other to make them compatible, so on a loft from a 96-point
 *  circle to a 6-point hexagon, one named side face covers one chord at one end
 *  and a sixteenth of an edge at the other. Matching by index needed every
 *  section to have the same point count, which refused every loft between two
 *  genuinely different profiles — the ordinary case.
 *
 *  So ask the geometry instead: a section edge belongs to an opening when its
 *  midpoint lies ON the picked face. The sections lie exactly on the loft's
 *  surface, so that distance is either ~0 or a whole edge away, and one
 *  `DistanceQuery` per face answers it for every sample. */
function traceOpenings(
  faces: Face[],
  sections: [number, number][][],
  frames: ResolvedFrame[],
  tol: number,
): Set<number>[] {
  const open: Set<number>[] = sections.map(() => new Set<number>());
  for (const face of faces) {
    const query = new DistanceQuery(face);
    try {
      sections.forEach((outline, k) => {
        const n = outline.length;
        for (let i = 0; i < n; i++) {
          const a = outline[i];
          const b = outline[(i + 1) % n];
          const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          const vertex = makeVertex(frameToWorld(frames[k], mid));
          try {
            if (query.distanceTo(vertex) <= tol) open[k].add(i);
          } finally {
            vertex.delete();
          }
        }
      });
    } finally {
      query.delete();
    }
  }
  return open;
}

/** Hollow a LOFTED body by re-lofting its own sections, inset.
 *
 *  OCCT cannot offset a loft's surface inward — `MakeThickSolidByJoin` hands
 *  back a zero-volume solid, `MakeOffsetShape.PerformByJoin` throws on a null
 *  shape, and `PerformBySimple` offsets the wrong way by √2 per side. All three
 *  were measured, and none of them is coming back. What DOES work is building
 *  the cavity where the shape came from: inset each of the loft's sections in
 *  2D by the wall thickness (`insetOutline`), loft the inset sections into a
 *  second body, and subtract it.
 *
 *  THE ENDS are where the interesting decisions are, because a section inset in
 *  its own plane says nothing about the caps:
 *
 *  - A SEALED cap is made by trimming the finished cavity back with a plane
 *    parallel to that end section, `thickness` inside it. Trimming is exact —
 *    the material left between the cap and the cavity is `thickness` measured
 *    along the cap's normal, which is what a wall thickness means there — and,
 *    unlike moving the end section inward, it leaves the interpolated side
 *    surface completely alone. Moving a section reparameterises the whole
 *    B-spline through the sections; on a loft that tapers near an end that can
 *    thin the wall, or turn it inside out.
 *
 *  - An OPEN cap is made by NOT trimming, and instead extending the cavity past
 *    the end with a straight prism raised from the cavity's own end face, so
 *    the subtraction crosses the cap transversally. Extending rather than
 *    prism-cutting the cap outright is what keeps the side wall's rim: the
 *    material to remove is what lies inside the cavity's cross-section, not the
 *    whole footprint of the cap face.
 *
 *  - An OPEN SIDE face is the 2D case, handled inside `insetOutline`: its edge
 *    contributes no wall, and the section is carried out past it.
 *
 *  Returns a NamedShape whose new inner faces all end in `/in`, so they can be
 *  referenced by later features like any other face. */
function shellLoftSections(target: Body, hits: Face[], thickness: number, loft: LoftShellSource): NamedShape {
  const profiles = loft.profiles;
  const overshoot = thickness * OPENING_OVERSHOOT;

  // 1. Which of the loft's own faces are being opened. The two caps are known
  //    by name; everything else is treated as part of the SIDE wall and traced
  //    onto the sections geometrically — including the `f{n}` faces, whose
  //    history `loftBody` cannot follow, but which are ordinary side faces all
  //    the same and must not be refused on that account.
  let openStart = false;
  let openEnd = false;
  const sideFaces: Face[] = [];
  const sideIndices: number[] = [];
  let allIndexed = true;
  for (const f of hits) {
    const name = target.names.get(f.hashCode);
    const part = loftFacePart(name, loft.id);
    if (part === "start") {
      openStart = true;
      continue;
    }
    if (part === "end") {
      openEnd = true;
      continue;
    }
    sideFaces.push(f);
    const idx = loftSideIndex(name, loft.id);
    if (idx === null) allIndexed = false;
    else sideIndices.push(idx);
  }

  // A loft through circles has one side, all the way round: with that open there
  // is no wall left to keep.
  const round = isRoundLoft(profiles);
  if (round && sideFaces.length > 0) throw new Error(SHELL_LOFT_WHOLE_SIDE);

  // 2. Trace those side faces onto the sections. The sections are refined
  //    first, so a coarse one can still follow a face generated from a fine
  //    one; refining inserts points on existing edges, so nothing moves.
  let sections = profiles.map((p) => p.outline);
  let openEdges: Set<number>[] = sections.map(() => new Set<number>());
  // When every section has the same point count and every picked side face
  // carries its `side{i}` name, edge i means the same thing on all of them and
  // the index IS the answer — no sampling, no subdivision, and the sections go
  // to the cavity exactly as the loft used them. That is the case the loft
  // harness covers end to end, so it keeps its own path.
  const n0 = profiles[0].outline.length;
  const uniform = profiles.every((p) => p.outline.length === n0);
  if (sideFaces.length > 0 && allIndexed && uniform && sideIndices.every((i) => i < n0)) {
    openEdges = sections.map(() => new Set(sideIndices));
  } else if (sideFaces.length > 0) {
    const target_ = clamp(
      OPENING_TRACE_RESOLUTION * Math.max(...sections.map((o) => o.length)),
      MIN_TRACED_POINTS,
      MAX_TRACED_POINTS,
    );
    sections = sections.map((o) => {
      let perimeter = 0;
      for (let i = 0; i < o.length; i++) {
        const a = o[i];
        const b = o[(i + 1) % o.length];
        perimeter += Math.hypot(b[0] - a[0], b[1] - a[1]);
      }
      return refineOutline(o, perimeter / target_, MAX_TRACED_POINTS);
    });
    // The sections sit exactly on the loft's surface, so a midpoint is either
    // on the face or a whole edge away from it — the tolerance only has to
    // clear tessellation noise.
    const tol = Math.max(bboxDiagonal(target.shape) * 1e-5, 1e-7);
    openEdges = traceOpenings(
      sideFaces,
      sections,
      profiles.map((p) => p.frame),
      tol,
    );
    // A pick that lands on no section at all isn't a side face of this loft —
    // most likely an inner face left by an earlier shell. Refuse rather than
    // quietly building a sealed shell and looking like nothing happened.
    if (openEdges.every((set) => set.size === 0)) throw new Error(SHELL_LOFT_FACE_UNSUPPORTED);
  }

  // 3. Inset every section in its own plane.
  let escaped = false;
  const insetProfiles: RegionProfile[] = profiles.map((p, k) => {
    const whole = p.curves?.outline[0];
    if (round && whole?.kind === "circle") {
      const r = whole.r - thickness;
      if (!(r > 1e-3)) throw new Error(SHELL_LOFT_TOO_THICK);
      const outline = p.outline.map(([x, y]): [number, number] => [
        whole.c[0] + ((x - whole.c[0]) * r) / whole.r,
        whole.c[1] + ((y - whole.c[1]) * r) / whole.r,
      ]);
      return { kind: "sketchRegion", outline, curves: { outline: [{ ...whole, r }], holes: [] }, frame: p.frame };
    }
    const ring = insetOutline(sections[k], thickness, { openEdges: openEdges[k], overshoot });
    if (!ring) throw new Error(SHELL_LOFT_TOO_THICK);
    if (openEdges[k].size > 0 && ringEscapes(ring, sections[k])) escaped = true;
    // Only the inset OUTLINE survives: `segments`/`holes` describe the source
    // boundary and no longer match it (and loft ignores holes regardless).
    return { kind: "sketchRegion", outline: ring, frame: p.frame };
  });
  // Match the sections' point counts before they are lofted — see padOutline.
  const widest = Math.max(...insetProfiles.map((p) => p.outline.length));
  if (!round) for (const p of insetProfiles) p.outline = padOutline(p.outline, widest);

  // Asking to open a side face doesn't guarantee an opening: the walls either
  // side of it carry on past the lip, and a face narrower than twice the wall
  // is closed over again. Correct, but it builds a shell that looks sealed and
  // reads as "the tool ignored my pick" — so say what happened instead.
  if (sideFaces.length > 0 && !escaped) throw new Error(SHELL_LOFT_OPENING_TOO_NARROW);

  const cavityId = `${loft.id}/cavity`;
  // The cavity's sections can differ far more in point count than the loft's own
  // did — an opening adds a lip and a fan of arc points to one section and
  // nothing to another — and `ThruSections` throws a bare ConstructionError on
  // some of those pairs when it is smoothing through them. RULED costs nothing
  // to try: with two sections it is the same surface, and with more it only
  // straightens the cavity's interpolation between them, which a subtraction
  // tool can afford.
  let cavity: NamedShape;
  try {
    cavity = loftBody(insetProfiles, cavityId);
  } catch {
    cavity = loftBody(insetProfiles, cavityId, true);
  }
  const span = bboxDiagonal(target.shape);
  const bb = target.shape.boundingBox;
  const center: V3 = [
    (bb.bounds[0][0] + bb.bounds[1][0]) / 2,
    (bb.bounds[0][1] + bb.bounds[1][1]) / 2,
    (bb.bounds[0][2] + bb.bounds[1][2]) / 2,
  ];
  bb.delete();

  // 4. The ends. `inward` is the frame axis turned to point at the far end, so
  // the same code serves both caps whichever way their planes happen to face.
  const ends: { frame: ResolvedFrame; section: RegionProfile; open: boolean; away: V3 }[] = [];
  const first = profiles[0].frame;
  const last = profiles[profiles.length - 1].frame;
  const spine: V3 = [
    last.origin[0] - first.origin[0],
    last.origin[1] - first.origin[1],
    last.origin[2] - first.origin[2],
  ];
  for (const [frame, section, open, sign] of [
    [first, insetProfiles[0], openStart, 1],
    [last, insetProfiles[insetProfiles.length - 1], openEnd, -1],
  ] as const) {
    const axis = frameAxis(frame);
    const toward = vdot(axis, spine) * sign >= 0 ? axis : ([-axis[0], -axis[1], -axis[2]] as V3);
    ends.push({ frame, section, open, away: [-toward[0], -toward[1], -toward[2]] });
  }

  try {
    for (const [i, end] of ends.entries()) {
      if (end.open) {
        // Raise a prism from the cavity's own end section, outward past the cap.
        const face = regionFace(end.section, planeOf(end.frame));
        const lip = prismFromFace(face, new Vector(end.away), overshoot, `${cavityId}/lip${i}`);
        face.delete();
        const fused = booleanRetrying("fuse", cavity, lip);
        cavity.shape.delete();
        lip.shape.delete();
        cavity = fused;
      } else {
        // Trim the cavity back to `thickness` inside the cap, leaving the wall.
        const inward = -vdot(end.away, frameAxis(end.frame)) >= 0 ? thickness : -thickness;
        const face = planeCoverFace(end.frame, inward, center, span);
        const slab = prismFromFace(face, new Vector(end.away), span * 2, `${cavityId}/floor${i}`);
        face.delete();
        const trimmed = booleanRetrying("cut", cavity, slab);
        cavity.shape.delete();
        slab.shape.delete();
        cavity = trimmed;
      }
    }
    if (countSolids(cavity.shape) === 0) throw new Error(SHELL_LOFT_TOO_THICK);

    // 5. Every face of the cavity becomes an inner face of the shell, so they
    //    all take the `/in` suffix the offset path uses. They do NOT correspond
    //    one-to-one with the outer `side{i}` faces — an inset ring has its own
    //    edges, having picked up round joins and shed collapsed ones — so they
    //    are named for the cavity, not for the outer face they face.
    const inner = new Map<number, string>();
    for (const [h, nm] of cavity.names) inner.set(h, `${nm}/in`);
    const hollow = booleanRetrying(
      "cut",
      { shape: target.shape, names: target.names },
      { shape: cavity.shape, names: inner },
    );
    if (!isHollowedSolid(hollow.shape, target.shape)) {
      hollow.shape.delete();
      throw new Error(SHELL_BUILD_FAILED);
    }
    return hollow;
  } finally {
    cavity.shape.delete();
  }
}

/** Hollow out a body — see `shellByOffset` for the primary path.
 *
 *  The OCCT offset is tried first, always: on a box, a cylinder or an extrude
 *  it is exact, and it handles openings this module's 2D fallback can't express.
 *  Only when it fails does a LOFTED target fall back to re-lofting its own
 *  sections (`shellLoftSections`), which is the one construction that hollows
 *  freeform loft geometry at all. A failure there reports the fallback's own
 *  message when it has something specific to say — too thick, or a face it
 *  can't open — and otherwise the original build failure. */
function shellNamed(
  target: Body,
  faceNames: string[],
  faceRefs: ResolvedFaceRef[] | undefined,
  thickness: number,
  warn?: Warn,
  loft?: LoftShellSource,
): NamedShape {
  const { hits, lost } = resolveShellFaces(target, faceNames, faceRefs, warn);
  if (faceNames.length > 0 && hits.length === 0) {
    throw new Error(
      "shell: none of the picked faces could be re-found on the body (an upstream edit changed its shape) — edit the feature to re-pick them",
    );
  }
  if (lost.length > 0) {
    warn?.(
      `${lost.length} of ${faceNames.length} faces could not be re-found and were skipped: ${lost.join(", ")} — edit the feature to re-pick them`,
    );
  }
  try {
    return shellByOffset(target, hits, thickness);
  } catch (err) {
    if (!loft) throw err;
    try {
      return shellLoftSections(target, hits, thickness, loft);
    } catch (fallbackErr) {
      // The fallback's own diagnoses say something the user can act on and are
      // passed through. Anything else is OCCT giving up somewhere in the
      // cavity build — a decoded exception name and a heap pointer, which
      // means nothing to anyone — so report the same actionable failure the
      // offset path does rather than leaking it.
      const msg = errorMessage(fallbackErr);
      if (SHELL_LOFT_DIAGNOSES.has(msg)) throw fallbackErr;
      throw new Error(SHELL_BUILD_FAILED);
    }
  }
}

/** Apply a single rigid gp_Trsf to a named shape, propagating face names through
 *  the transform's ModifiedShape map. A rigid motion preserves topology 1:1 —
 *  only hashCodes change — so we re-key the name map by each face's image. */
function applyTrsf(target: NamedShape, trsf: Topo): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const builder = new oc.BRepBuilderAPI_Transform(target.shape.wrapped, trsf, true);
  const shape = castAndDelete(builder.ModifiedShape(target.shape.wrapped)) as Shape3D;
  const names = new Map<number, string>();
  for (const f of target.shape.faces) {
    const nm = target.names.get(f.hashCode);
    if (!nm) continue;
    names.set(hashOf(builder.ModifiedShape(f.wrapped)), nm);
  }
  builder.delete();
  return { shape, names };
}

/** Scale + rotate + translate a body in place, composed in that order (the
 *  uniform scale about `pivot`, the rotation about the axis LINE `axis`, then
 *  the translation). Returns a FRESH NamedShape distinct from `target` (the
 *  caller disposes the original); names pass through unchanged since topology
 *  doesn't — a similarity transform is as topology-preserving as a rigid one. */
function transformNamed(
  target: Body,
  t: Extract<ResolvedFeature, { type: "transform" }>,
  axis: { origin: V3; dir: V3 },
): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  let cur: NamedShape = target;
  let owned = false; // cur.shape is our allocation (not the target's original)
  const step = (trsf: Topo) => {
    const next = applyTrsf(cur, trsf);
    if (owned) cur.shape.delete();
    cur = next;
    owned = true;
    trsf.delete();
  };

  // Scale first, so a scaled body still rotates about (and translates from) the
  // same pivot — matching the viewport gizmo's T · R · S composition.
  if (t.scale !== 1) {
    const center = new oc.gp_Pnt(t.pivot[0], t.pivot[1], t.pivot[2]);
    const sc = new oc.gp_Trsf();
    sc.SetScale(center, t.scale);
    step(sc);
    center.delete();
  }

  if (t.angle !== 0) {
    const [dx, dy, dz] = axis.dir;
    const origin = new oc.gp_Pnt(axis.origin[0], axis.origin[1], axis.origin[2]);
    const dir = new oc.gp_Dir(dx, dy, dz);
    const ax1 = new oc.gp_Ax1(origin, dir);
    const rot = new oc.gp_Trsf();
    rot.SetRotation(ax1, (t.angle * Math.PI) / 180);
    step(rot);
    ax1.delete();
    dir.delete();
    origin.delete();
  }

  // The translation step ALWAYS runs (even at zero) so the result is a fresh
  // shape the caller can swap in before deleting the original target.
  const vec = new oc.gp_Vec(t.tx, t.ty, t.tz);
  const tr = new oc.gp_Trsf();
  tr.SetTranslation(vec);
  step(tr);
  vec.delete();

  return cur; // owned is always true here (translation step ran)
}

/** Repeat a named shape as rigid copies — translations (`offsets`) or rotations
 *  (`angles` about the axis line) — compounded into ONE new body; the seed is
 *  left untouched for the caller. Each copy's face names re-key 1:1 through
 *  applyTrsf and gain a per-instance `~p{i}` suffix, so the compound's name map
 *  stays collision-free and downstream picks (chamfer/up-to-face/boolean) stay
 *  unambiguous — patterns multiply topology, and this is what keeps it named. */
function patternNamed(
  target: NamedShape,
  f: Extract<ResolvedFeature, { type: "pattern" }>,
  axisOrigin?: number[],
  axisDir?: number[],
): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const copies: NamedShape[] = [];
  const suffixed = (s: NamedShape, i: number): NamedShape => ({
    shape: s.shape,
    names: new Map([...s.names].map(([h, n]) => [h, `${n}~p${i}`])),
  });
  if (f.offsets && f.offsets.length > 0) {
    f.offsets.forEach((o, i) => {
      const vec = new oc.gp_Vec(o[0], o[1], o[2]);
      const trsf = new oc.gp_Trsf();
      trsf.SetTranslation(vec);
      copies.push(suffixed(applyTrsf(target, trsf), i + 1));
      trsf.delete();
      vec.delete();
    });
  } else if (f.angles && f.angles.length > 0) {
    if (!axisOrigin || !axisDir) throw new Error("pattern: missing axis");
    const pnt = new oc.gp_Pnt(axisOrigin[0], axisOrigin[1], axisOrigin[2]);
    const dir = new oc.gp_Dir(axisDir[0], axisDir[1], axisDir[2]);
    const ax1 = new oc.gp_Ax1(pnt, dir);
    f.angles.forEach((a, i) => {
      const trsf = new oc.gp_Trsf();
      trsf.SetRotation(ax1, a);
      copies.push(suffixed(applyTrsf(target, trsf), i + 1));
      trsf.delete();
    });
    ax1.delete();
    dir.delete();
    pnt.delete();
  } else {
    throw new Error("pattern: no instances (count must be 2 or more)");
  }
  return compoundOf(copies);
}

/** The axis of a round wall made of flats (a thread, some imports). The
 *  "cylindrical face" under the cursor is then ONE flat strip whose geomType is
 *  PLANE, with no axis of its own to read.
 *
 *  The strip alone can't answer: its plane is parallel to the axis, but every
 *  direction in that plane is. Its smooth CLUSTER can — the same grouping the
 *  viewport shades and picks as one surface (faceClustersFrom), which is the
 *  whole wall. A prism wall pins its axis exactly: each facet plane is parallel
 *  to the axis and the same distance (the apothem) from it, so
 *
 *      n_i · x + a = n_i · p_i        for every facet i
 *
 *  is three unknowns — the axis point x in the cross-section, plus the apothem
 *  a — over as many equations as there are facets. Least squares, so a wall a
 *  boolean has cut down to a few facets still answers, and the residual is the
 *  test of whether this was a round wall at all. No radius needed, and none
 *  assumed: an elliptical or irregular prism fails the residual instead of
 *  quietly patterning about the wrong line.
 *
 *  Returns null for anything that isn't a prism wall (a lone flat face, a
 *  fillet blend, facets that share no perpendicular), leaving the caller to
 *  raise its own error. */
function facetedWallAxis(body: Body, face: Face): { origin: V3; dir: V3 } | null {
  // The cluster walk is over every face of the body; skip it on the same huge
  // bodies the meshing pass skips clustering for.
  if (body.shape.faces.length > PER_FACE_MESH_THRESHOLD) return null;
  const clusterOf = faceClustersFrom(body.shape);
  const rep = clusterOf.get(face.hashCode);
  if (rep === undefined) return null;
  const facets: { n: V3; p: V3 }[] = [];
  for (const f of body.shape.faces) {
    if (clusterOf.get(f.hashCode) !== rep) continue;
    if (f.geomType !== "PLANE") return null; // a blend or a real surface, not facets
    const n = faceOutwardNormal(f);
    if (!n) return null;
    facets.push({ n, p: f.center.toTuple() as V3 });
  }
  if (facets.length < 3) return null; // 3 unknowns; 2 facets can't pin the apothem

  // Direction: perpendicular to every facet normal, so the cross product of the
  // two most independent ones. A cluster whose normals are all parallel (a flat
  // face split in two) collapses here.
  let dir: V3 | null = null;
  let best = 0;
  for (let i = 1; i < facets.length; i++) {
    const x = vcross(facets[0].n, facets[i].n);
    const m = Math.hypot(x[0], x[1], x[2]);
    if (m > best) {
      best = m;
      dir = x;
    }
  }
  if (!dir || best < 1e-3) return null;
  dir = vunit(dir);
  // Every facet must be PARALLEL to that direction, or this is a dome/cone soup
  // rather than a prism wall.
  if (facets.some((f) => Math.abs(vdot(f.n, dir!)) > 1e-4)) return null;

  // Cross-section basis, then the 3x3 normal equations of the least squares.
  const e1 = vunit(facets[0].n);
  const e2 = vunit(vcross(dir, e1));
  let a11 = 0,
    a12 = 0,
    a13 = 0,
    a22 = 0,
    a23 = 0,
    a33 = 0,
    b1 = 0,
    b2 = 0,
    b3 = 0;
  const rows: { m1: number; m2: number; c: number }[] = [];
  for (const f of facets) {
    const m1 = vdot(f.n, e1);
    const m2 = vdot(f.n, e2);
    const c = vdot(f.n, f.p);
    rows.push({ m1, m2, c });
    a11 += m1 * m1;
    a12 += m1 * m2;
    a13 += m1;
    a22 += m2 * m2;
    a23 += m2;
    a33 += 1;
    b1 += m1 * c;
    b2 += m2 * c;
    b3 += c;
  }
  const det = a11 * (a22 * a33 - a23 * a23) - a12 * (a12 * a33 - a23 * a13) + a13 * (a12 * a23 - a22 * a13);
  if (Math.abs(det) < 1e-9) return null; // facets don't span the cross-section
  const solve = (r1: number, r2: number, r3: number) =>
    (r1 * (a22 * a33 - a23 * a23) - a12 * (r2 * a33 - a23 * r3) + a13 * (r2 * a23 - a22 * r3)) / det;
  const q1 = solve(b1, b2, b3);
  const q2 = (a11 * (b2 * a33 - a23 * b3) - b1 * (a12 * a33 - a23 * a13) + a13 * (a12 * b3 - b2 * a13)) / det;
  const apothem = (a11 * (a22 * b3 - b2 * a23) - a12 * (a12 * b3 - b2 * a13) + b1 * (a12 * a23 - a22 * a13)) / det;
  if (!Number.isFinite(q1) || !Number.isFinite(q2) || !Number.isFinite(apothem)) return null;
  if (Math.abs(apothem) < 1e-6) return null; // the "axis" would lie in the wall

  // The residual IS the "is this a round wall" test: a regular prism fits to
  // machine precision, an irregular one does not fit at all.
  const tol = Math.max(1e-4, Math.abs(apothem) * 1e-3);
  if (rows.some((r) => Math.abs(r.m1 * q1 + r.m2 * q2 + apothem - r.c) > tol)) return null;

  // Any point of the line will do; put it at the wall's mid-height so it reads
  // sensibly in a debug dump. The direction's SIGN is arbitrary for a rotation
  // axis (as it is for OCCT's own), so fix it deterministically.
  let t = 0;
  for (const f of facets) t += vdot(f.p, dir);
  t /= facets.length;
  const origin: V3 = [
    q1 * e1[0] + q2 * e2[0] + t * dir[0],
    q1 * e1[1] + q2 * e2[1] + t * dir[1],
    q1 * e1[2] + q2 * e2[2] + t * dir[2],
  ];
  const k = dir.reduce((bi, v, i, arr) => (Math.abs(v) > Math.abs(arr[bi]) ? i : bi), 0);
  if (dir[k] < 0) dir = [-dir[0], -dir[1], -dir[2]];
  return { origin, dir };
}

/** Resolve a body face armed as a circular-pattern axis: a cylindrical/conical
 *  face → that surface's own central axis, or a FACETED round wall's fitted one
 *  (facetedWallAxis). A genuinely flat face is rejected — unlike revolve there
 *  is no profile plane to intersect with. */
function facePatternAxis(
  body: Body,
  faceName: string | undefined,
  center: V3,
  refNormal?: V3,
  warn?: Warn,
): { origin: V3; dir: V3 } {
  const { face } = bodyProfileFace(body, faceName, center, refNormal, warn, "pattern axis face");
  const gt = face.geomType;
  if (gt !== "CYLINDRE" && gt !== "CONE") {
    // Nothing analytic to read — but a round wall HERE is a polygonal prism, so
    // the flat strip that was clicked may still carry an axis. See
    // facetedWallAxis; it returns null for a face that is merely flat.
    const fitted = facetedWallAxis(body, face);
    if (fitted) return fitted;
    throw new Error(
      "pattern: the axis face must be cylindrical or conical, or a faceted round wall (its own axis is the pattern axis)",
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const ad = new oc.BRepAdaptor_Surface(face.wrapped, false);
  const ax1 = gt === "CYLINDRE" ? ad.Cylinder().Axis() : ad.Cone().Axis();
  const loc = ax1.Location();
  const d = ax1.Direction();
  const out = { origin: [loc.X(), loc.Y(), loc.Z()] as V3, dir: [d.X(), d.Y(), d.Z()] as V3 };
  ad.delete();
  return out;
}

/** Mirror a named shape across the plane through `origin` with `normal`. A
 *  reflection is a rigid (topology-preserving) gp_Trsf, so face names re-key 1:1
 *  through applyTrsf, like a transform. */
function mirrorNamed(target: NamedShape, origin: number[], normal: number[], _id: string): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const pnt = new oc.gp_Pnt(origin[0], origin[1], origin[2]);
  const dir = new oc.gp_Dir(normal[0], normal[1], normal[2]);
  const ax2 = new oc.gp_Ax2(pnt, dir); // its XY-plane is the mirror plane
  const trsf = new oc.gp_Trsf();
  trsf.SetMirror(ax2);
  const res = applyTrsf(target, trsf);
  trsf.delete();
  ax2.delete();
  dir.delete();
  pnt.delete();
  return res;
}

// Relative epsilon (vs. the larger operand's volume) for "did this boolean
// actually do anything" — non-overlapping solids that OCCT happily combines
// into a degenerate result are caught and reported instead.
const VOLUME_EPS_REL = 1e-6;
const BOOL_OCC: Record<BooleanOp, "fuse" | "cut" | "common"> = {
  union: "fuse",
  subtract: "cut",
  intersect: "common",
};

/** Number of solids in a shape. A successful union of two bodies — whether they
 *  overlap OR merely touch along a shared face — yields a single connected
 *  solid; two solids that don't meet at all stay as two solids in a compound.
 *  Counting solids therefore distinguishes "joined" from "disjoint" where volume
 *  can't (touching bodies share no volume, so union volume == the sum either way). */
function countSolids(shape: Shape3D): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const exp = new oc.TopExp_Explorer(shape.wrapped, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  let n = 0;
  while (exp.More()) {
    n++;
    exp.Next();
  }
  exp.delete();
  return n;
}

/** Combine operand bodies left-to-right with name propagation, validating that
 *  the solids actually overlap. Returns a fresh NamedShape; the operand bodies'
 *  shapes are left for the caller to dispose (after removing them from the set). */
const BOOLEAN_OFFSET_FAILED =
  "Couldn't offset this tool body for the clearance. The offset works on boxes, cylinders and " +
  "extrudes; freeform (lofted/swept) tools usually can't be offset. Set the offset to 0, or " +
  "build the tool slightly larger instead.";

const BOOLEAN_OFFSET_FACETED =
  "Couldn't offset this tool for the clearance: a screw can only be grown as it was built, before " +
  "it's moved, patterned or cut, and a part with a thread cut on it can't be grown at all. For a " +
  "threaded rod, cut a Thread in the hole instead and match it to the rod's.";

/** A subtract tool grown (or, negative `d`, shrunk) by `d` all round — the
 *  boolean's clearance offset. Uses the same OCCT offsetter Shell does
 *  (`MakeOffsetShape.PerformByJoin`), but with an INTERSECTION join: sharp
 *  corners stay sharp and planar faces stay planar. An arc join would round
 *  every convex edge into an analytic cylinder/torus, which this OCCT build
 *  can't boolean — the very next step. Face names carry over to the offset
 *  images, so the pocket walls are named after the tool faces exactly as an
 *  un-offset cut names them. Throws one actionable message on any failure. */
function offsetToolShape(tool: NamedShape, d: number): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const off = new oc.BRepOffsetAPI_MakeOffsetShape();
  const progress = new oc.Message_ProgressRange();
  let shape: Shape3D;
  try {
    off.PerformByJoin(
      tool.shape.wrapped,
      d,
      1e-3,
      oc.BRepOffset_Mode.BRepOffset_Skin,
      false,
      false,
      oc.GeomAbs_JoinType.GeomAbs_Intersection,
      false,
      progress,
    );
    if (!off.IsDone()) throw new Error(BOOLEAN_OFFSET_FAILED);
    shape = castAndDelete(off.Shape()) as Shape3D;
    if (shape.faces.length === 0) throw new Error(BOOLEAN_OFFSET_FAILED);
  } catch {
    off.delete();
    progress.delete();
    throw new Error(BOOLEAN_OFFSET_FAILED);
  }
  // MakeOffsetShape hands back a closed SHELL for a solid input on some
  // inputs; a boolean needs a solid, so close it up when that happens.
  if (countSolids(shape) === 0) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const solid = makeSolid([shape as any]) as unknown as Shape3D;
      shape = solid;
    } catch {
      off.delete();
      progress.delete();
      shape.delete();
      throw new Error(BOOLEAN_OFFSET_FAILED);
    }
  }
  const names = new Map<number, string>();
  for (const f of tool.shape.faces) {
    const nm = tool.names.get(f.hashCode);
    if (!nm) continue;
    const images = [...drainList(off.Generated(f.wrapped)), ...drainList(off.Modified(f.wrapped))];
    for (const img of images) names.set(hashOf(img), nm);
  }
  off.delete();
  progress.delete();
  // A shrink can collapse a thin tool to nothing (or invert it) and still
  // "succeed"; growing can't, but a zero-volume result is never usable.
  const vol = measureVolume(shape);
  const srcVol = measureVolume(tool.shape);
  if (!(vol > srcVol * 1e-6) || (d > 0 ? vol <= srcVol : vol >= srcVol)) {
    shape.delete();
    throw new Error(BOOLEAN_OFFSET_FAILED);
  }
  return { shape, names };
}

function combineBodies(op: BooleanOp, operandIds: string[], bodies: Body[], toolOffset = 0): NamedShape {
  const ops = operandIds.map((id) => requireBody(bodies, id));
  if (ops.length < 2) throw new Error("A boolean needs at least two operands.");
  const faceted = ops.some((b) => b.faceted);
  let acc: NamedShape = { shape: ops[0].shape, names: ops[0].names };
  // Volume integration (BRepGProp) is expensive on complex solids; a UNION's
  // validity uses countSolids, not volume, so compute volumes lazily and only
  // for subtract/intersect. `accVol` tracks the running result's volume there.
  let accVol = op === "union" ? 0 : measureVolume(acc.shape);
  let accIsIntermediate = false;
  for (let i = 1; i < ops.length; i++) {
    // The clearance offset applies to subtract tools only (the resolver never
    // sends one otherwise). The grown copy is temporary: the tool body itself
    // is left alone, so "keep tools" keeps it at its modelled size.
    let offsetTool: NamedShape | null = null;
    let next: NamedShape;
    try {
      if (op === "subtract" && toolOffset !== 0) {
        const re = ops[i].regrow;
        if (re && re.key === ops[i].key) offsetTool = re.build(toolOffset);
        else if (ops[i].faceted) throw new Error(BOOLEAN_OFFSET_FACETED);
        else offsetTool = offsetToolShape(ops[i], toolOffset);
      }
      // A thread's facets sit a few hundredths apart along its axis, right at
      // BOOL_FUZZY — which snaps them together (see threadBoolean).
      const fuzzies = faceted ? THREAD_FUZZIES : BOOL_FUZZY_FALLBACKS;
      next = booleanRetrying(BOOL_OCC[op], acc, offsetTool ?? ops[i], fuzzies);
    } catch (e) {
      offsetTool?.shape.delete();
      if (accIsIntermediate) acc.shape.delete();
      throw e;
    }
    offsetTool?.shape.delete();
    // A DEGENERATE result (no solids) has to be caught here, before the
    // op-specific tests below: an empty cut has volume 0, so `nextVol >= accVol`
    // is false and it would sail through the "nothing to subtract" guard as if
    // it were a successful large cut — consuming both operands and leaving a
    // zero-face body. Report it instead of silently producing nothing.
    if (countSolids(next.shape) === 0) {
      next.shape.delete();
      if (accIsIntermediate) acc.shape.delete();
      throw new Error(
        "The boolean produced an empty result — the operands are probably tangent or " +
          "near-coincident over some region. Try nudging one operand so the surfaces aren't parallel.",
      );
    }
    // A union is valid when it actually joins the bodies into fewer solids —
    // true for overlapping AND merely-touching (shared-face) bodies, which have
    // no shared volume and so can't be told apart from disjoint by volume alone.
    // Subtract/intersect still go by volume (nothing removed / no common volume).
    let bad: string | false;
    if (op === "union") {
      bad =
        countSolids(next.shape) >= countSolids(acc.shape) + countSolids(ops[i].shape) &&
        "Solids don't touch — union needs bodies that overlap or share a face.";
    } else {
      const toolVol = measureVolume(ops[i].shape);
      const nextVol = measureVolume(next.shape);
      const eps = VOLUME_EPS_REL * Math.max(accVol, toolVol, 1);
      bad =
        op === "subtract"
          ? nextVol >= accVol - eps &&
            // A screw (the only tool that regrows) in a clearance hole: the
            // hole is wider than its thread, so there's nothing to cut — say
            // what makes a threaded hole instead.
            (ops[i].regrow
              ? "The screw doesn't touch the part — a clearance hole is wider than its thread, so nothing is cut. " +
                "For a threaded hole, make the Hole tapped (its tap drill is narrower than the screw) and subtract " +
                "the screw from that, or just turn on the tapped Hole's Include thread."
              : "Solids don't overlap — nothing to subtract.")
          : nextVol <= eps && "Solids don't overlap — no common volume.";
      accVol = nextVol;
    }
    if (bad) {
      next.shape.delete();
      if (accIsIntermediate) acc.shape.delete();
      throw new Error(bad);
    }
    if (accIsIntermediate) acc.shape.delete();
    acc = next;
    accIsIntermediate = true;
  }
  return acc;
}

// --- Incremental regen caches (persist across regenerate calls) ---
// The worker is long-lived, so we keep two caches keyed by content hashes:
//  • builderCache — the canonical OCCT shape of each PURE builder (sweep/loft/
//    revolve/primitive/import; they read only their own resolved params, never
//    other bodies). Rebuilding these (solving a pipe-shell, lofting sections) is
//    the dominant cost; on a cache hit we hand the fold a cheap BRepBuilderAPI_
//    Copy instead of re-solving. The canonical is cache-owned and NEVER given to
//    the fold, so the fold's existing consume/delete logic can't corrupt it.
//  • meshCache — the tessellation of each surviving body, keyed by its content
//    key, so an unchanged body isn't re-meshed.
// Both are swept after each regenerate: entries whose key wasn't used this run
// are disposed (bounded memory; nothing lingers for deleted/edited features).
const builderCache = new Map<string, NamedShape>();
const meshCache = new Map<string, { faces: MeshedFaces; edges: MeshedEdges }>();
//  • dressUpCache — the result of each chamfer/fillet. Unlike a pure builder a
//    dress-up READS another body, but its key folds in that body's own content
//    key, so the key still names the result exactly: same feature over the same
//    input is the same solid. Without this every dress-up in a document was
//    rebuilt on every regeneration, so cost grew linearly with how many the
//    document held — two rim fillets measured 726ms + 682ms on each edit, and
//    only the last one had changed. The stored `warnings` ride along because a
//    cache hit skips the build that would have raised them, and a reference
//    re-matched or partly lost must not go quiet just because it was cached.
const dressUpCache = new Map<string, { result: NamedShape & { changedBox?: [Vec3, Vec3] }; warning?: string }>();

// --- Regen profiling (dev): per-feature build ms + per-body mesh ms, logged
// once per regen. `hit` = the pure-builder canonical was already cached. Set
// REGEN_PROFILE=false to silence. ---
const REGEN_PROFILE = false;
type FeatureTiming = { id: string; type: string; ms: number };

/** Duplicate a named shape (geometry + topology) without re-solving it, by
 *  applying an IDENTITY rigid transform with copy=true — the single OCCT build
 *  doesn't bind BRepBuilderAPI_Copy, but an identity Transform copies all the
 *  same (and re-keys the name map through its history, exactly like applyTrsf).
 *  Cheap relative to rebuilding a swept/lofted body from scratch. */
function copyNamed(src: NamedShape): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const trsf = new oc.gp_Trsf(); // identity
  const res = applyTrsf(src, trsf);
  trsf.delete();
  return res;
}

/** Build a pure builder's shape, reusing the cached canonical when its inputs
 *  are unchanged. Always returns a fresh COPY for the fold to own/consume; the
 *  canonical stays in the cache. `used` collects hit keys for post-run eviction. */
function buildCached(key: string, used: Set<string>, build: () => NamedShape): NamedShape {
  used.add(key);
  let entry = builderCache.get(key);
  if (!entry) {
    entry = build();
    builderCache.set(key, entry);
  }
  return copyNamed(entry);
}

// The running-result model: replay features in order, folding each over a
// running set of bodies. A sketch/face profile becomes a solid; mode "new" adds
// it as its own body, while "add"/"remove" fuse/cut it into target bodies in
// place (preserving their ids). A body's id is the feature that produced (or
// last started) it. Callers either tessellate the survivors (regenerate) or
// export one (exportBody); both must delete the body shapes when done.
/** The loft a Shell can fall back to re-lofting, or undefined.
 *
 *  This only ever applies when the target body IS that loft and nothing has
 *  touched it since — the fallback rebuilds the cavity from the loft's SECTIONS,
 *  so a transform, a dress-up or a boolean in between would put it in the wrong
 *  place or the wrong shape. Comparing the body's content key against the loft's
 *  own builder key is the exact test for that: every modifier re-keys the body
 *  it changes, so a match means nothing has. */
function loftShellSource(target: Body, features: ResolvedFeature[]): LoftShellSource | undefined {
  const loft = features.find((f) => f.id === target.id && f.type === "loft");
  if (loft?.type !== "loft" || target.key !== builderKey(loft)) return undefined;
  const regions = loft.profiles.filter((p): p is RegionProfile => p.kind === "sketchRegion");
  return regions.length >= 2 ? { id: loft.id, profiles: regions } : undefined;
}

/** Turn any body that has come out as several disjoint solids into several
 *  PARTS. Lump 0 keeps the body's id, the rest take `id#1`, `id#2`… — so every
 *  reference already in a document (a chamfer's targetId, a boolean operand)
 *  still names lump 0, and nothing needs migrating.
 *
 *  Runs after every feature, because disconnection can arrive at any point: an
 *  extrude of two separate regions, a cut that severs a bar in two, a pattern's
 *  copies, an imported assembly. `singleSolid` remembers the body keys already
 *  known to hold one solid, so the scan costs one explorer walk per body per
 *  CHANGE rather than per feature. */
function splitPartsPass(bodies: Body[], singleSolid: Set<string>): void {
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i];
    if (b.noSplit || b.preview || singleSolid.has(b.key)) continue;
    const lumps = splitLumps(b);
    if (!lumps) {
      singleSolid.add(b.key);
      continue;
    }
    const taken = new Set(bodies.map((x) => x.id));
    const parts: Body[] = lumps.map((lump, n) => {
      let id = b.id;
      if (n > 0) {
        let k = n;
        while (taken.has(`${b.id}#${k}`)) k++;
        id = `${b.id}#${k}`;
      }
      taken.add(id);
      // Lump 0 needs its own key too: it holds less material than the body the
      // key was computed for, and the mesh cache is keyed by exactly that.
      const key = `${b.key}#${n}`;
      singleSolid.add(key);
      return { ...lump, id, key };
    });
    bodies.splice(i, 1, ...parts);
    i += parts.length - 1;
  }
}

/** The running state a feature build folds into. Passed explicitly rather than
 *  closed over, so each builder below declares exactly which parts of the fold
 *  it touches — the if/else chain this replaced shared all of it implicitly.
 *
 *  `warn` is per-FEATURE (it files its notice under the feature being built), so
 *  a fresh context is made for each iteration, not once for the run. */
interface BuildContext {
  /** The running set of real bodies. Builders push, mutate and consume these. */
  bodies: Body[];
  /** Display-only bodies (dress-up deltas), kept out of `bodies` on purpose. */
  previews: Body[];
  /** Builder-cache keys hit this run, for post-run eviction. */
  used: Set<string>;
  /** Dress-up-cache keys hit this run. */
  usedDressUps: Set<string>;
  /** Current content key of the body under an id (read before mutations). */
  keyOf: (id: string) => string;
  /** File a non-fatal notice against the feature being built. */
  warn: Warn;
  /** The whole resolved list — Shell scans it for the loft it can re-loft. */
  features: ResolvedFeature[];
}

function buildPrimitiveFeature(feature: Extract<ResolvedFeature, { type: "primitive" }>, ctx: BuildContext): void {
  const { bodies, used } = ctx;
  const key = builderKey(feature);
  bodies.push({ id: feature.id, key, ...buildCached(key, used, () => buildPrimitive(feature)) });
}

function buildImportFeature(feature: Extract<ResolvedFeature, { type: "import" }>, ctx: BuildContext): void {
  const { bodies, used } = ctx;
  const key = builderKey(feature);
  bodies.push({
    id: feature.id,
    key,
    ...buildCached(key, used, () => importStepNamed(feature.source, feature.id)),
  });
}

/** A Remove extrude's clearance: the prism `piece` (profile plane through `p0`,
 *  swept `len` along unit `n`) grown sideways by `d` — the profile offset in 2D,
 *  holes shrinking as the outline grows — while its two caps stay put, so the
 *  cut's depth is still exactly what was asked for. Built as a 3D offset of the
 *  prism (which grows the caps too) trimmed back flush with both cap planes;
 *  the trim's new faces take the original `start`/`end` cap names so a sketch
 *  on the pocket floor still resolves. */
function offsetPrismSideways(piece: NamedShape, p0: Vec3, n: Vec3, len: number, d: number): NamedShape {
  const grown = offsetToolShape(piece, d);
  const dir: Vec3 = len >= 0 ? n : [-n[0], -n[1], -n[2]];
  const back: Vec3 = [-dir[0], -dir[1], -dir[2]];
  const far: Vec3 = [p0[0] + n[0] * len, p0[1] + n[1] * len, p0[2] + n[2] * len];
  const bb = grown.shape.boundingBox.bounds;
  const size = Math.hypot(bb[1][0] - bb[0][0], bb[1][1] - bb[0][1], bb[1][2] - bb[0][2]) * 2 + Math.abs(d) * 4 + 10;
  let acc = grown;
  for (const [q, m] of [
    [p0, back],
    [far, dir],
  ] as [Vec3, Vec3][]) {
    const box = halfSpaceBox(q, m, size);
    const cut = booleanNamed("cut", acc, { shape: box, names: new Map() });
    box.delete();
    acc.shape.delete();
    acc = cut;
  }
  // Re-name the trimmed caps from the prism's own, matched by which cap plane
  // the face lies on.
  const capName = (which: "start" | "end") => {
    for (const nm of piece.names.values()) if (nm.endsWith(`/${which}`)) return nm;
    return undefined;
  };
  const startName = capName("start");
  const endName = capName("end");
  const tol = 1e-4 * Math.max(1, Math.abs(len));
  for (const f of acc.shape.faces) {
    if (f.geomType !== "PLANE") continue;
    const c = f.center.toTuple() as Vec3;
    const t = (c[0] - p0[0]) * n[0] + (c[1] - p0[1]) * n[1] + (c[2] - p0[2]) * n[2];
    if (Math.abs(t) < tol && startName) acc.names.set(f.hashCode, startName);
    else if (Math.abs(t - len) < tol && endName) acc.names.set(f.hashCode, endName);
  }
  return acc;
}

function buildExtrudeFeature(feature: Extract<ResolvedFeature, { type: "extrude" }>, ctx: BuildContext): void {
  const { bodies, keyOf, warn } = ctx;
  const { flip, distance, extent, mode } = feature;
  // A "remove" cuts *into* the body, so its natural direction is opposite
  // the profile normal — the Flip toggle then reverses that. New/Add follow
  // the normal outward.
  const dirFlip = mode === "remove" ? !flip : flip;
  // One tool per profile. In "new" they gather into a single body, which
  // splitPartsPass then breaks into one PART per disjoint solid; in
  // add/remove each tool goes into its own target, so extruding faces of
  // two different parts modifies each of them (see targetOf below).
  const newSolids: NamedShape[] = [];
  const newKeys: string[] = [];
  let newNoSplit = false;
  for (let pi = 0; pi < feature.profiles.length; pi++) {
    const profile = feature.profiles[pi];
    // Merge scope. A profile taken from a body face acts on THAT body —
    // the part it grew from — and a sketch profile, which has no body of
    // its own, uses the target the dialog chose. Resolved up front (rather
    // than after building the tool) because extent "throughAll" needs the
    // target's geometry to size the tool.
    const targetId = mode !== "new" ? (profile.kind === "bodyFace" ? profile.sourceId : feature.targetId) : undefined;
    const targets = targetId ? bodies.filter((b) => b.id === targetId) : [];
    // Both of these used to end at the same silent `built.shape.delete()`
    // below — no error, no visible effect — so a cut whose target had gone
    // simply vanished. Fail the feature instead, the way every other
    // missing-body reference does (`requireBody`). A given targetId that
    // names nothing is a DANGLING reference: the target was deleted,
    // suppressed, moved after this extrude, or merged into another body by
    // an earlier boolean. `add` with NO target at all stays the documented
    // fallback (the tool becomes a new body of its own), and the dialog's
    // ghost is exempt — it only ever shows the tool.
    if (!feature.previewTool && targets.length === 0) {
      if (targetId) {
        throw new Error(
          "extrude: the target body no longer exists — it was deleted, suppressed, moved after this extrude, or merged into another body. Re-pick the target.",
        );
      }
      if (mode === "remove") throw new Error("extrude: a Remove needs a target body to cut from.");
    }

    // One profile face for region/body-face; many (one per glyph) for text.
    let faces: Face[];
    let normal: Vector;
    let sideName: ((edge: Edge) => string | undefined) | undefined;
    if (profile.kind === "sketchRegion") {
      const r = sketchRegionFace(profile);
      faces = [r.face];
      normal = r.normal;
      sideName = profile.curves ? exactEdgeNamer(profile) : profileEdgeNamer(profile);
    } else if (profile.kind === "sketchText") {
      const r = sketchTextFaces(profile);
      faces = r.faces;
      normal = r.normal;
    } else {
      const r = bodyProfileFace(
        requireBody(bodies, profile.sourceId),
        profile.faceName,
        profile.center,
        profile.normal,
        warn,
        "profile face",
      );
      // Swept along one direction, a wall that wraps round passes through itself.
      if (
        TURNED_FACES.has(r.face.geomType) &&
        (foldsOver(r.face, r.normal) || currentName(legacy, profile.faceName ?? "").converted)
      )
        throw new Error("extrude: this face is a round wall — extrude a flat face, or sketch the profile instead");
      const bp = bodyProfile(r.face, r.normal);
      faces = [bp.face];
      normal = bp.normal;
      sideName = bp.sideName;
    }
    const face = faces[0]; // representative for through-all / up-to-face sizing

    const sign = dirFlip ? -1 : 1;
    // "Up to face/next" build a deliberately LONG prism and then CUT it flush
    // with the target face's plane (`clip`), so a target that isn't
    // perpendicular to the extrude axis yields a conforming (angled) top
    // rather than a flat approximation. "Up to face" derives its own
    // direction from the chosen face (ignoring Flip); "up to next" uses the
    // Flip-adjusted direction.
    let lengths: number[];
    let clip: ClipPlane | null = null;
    if (extent === "upToFace" && feature.upTo) {
      const upBody = requireBody(bodies, feature.upTo.sourceId);
      const up = bodyProfileFace(
        upBody,
        feature.upTo.faceName,
        feature.upTo.center,
        feature.upTo.normal,
        warn,
        "up-to face",
      );
      const reach = bigReach(face, bodies);
      const stop = stopPlane(up.face, up.normal, feature.upTo, face, normal, reach);
      const t = upToFaceLength(face, normal, stop); // signed, validates reachability
      lengths = [(t >= 0 ? 1 : -1) * reach];
      clip = makeClipPlane(stop.point, stop.normal, normal, t >= 0 ? 1 : -1, reach);
    } else if (extent === "upToNext") {
      // Scan every existing body (the model so far), not just the boolean
      // target, so a boss can stop at a separate wall ahead of it.
      const tgt = upToNextFace(face, normal, sign, bodies);
      const reach = bigReach(face, bodies);
      lengths = [sign * reach];
      clip = makeClipPlane(tgt.point, tgt.normal, normal, sign, reach);
    } else {
      lengths = extrudeLengths(extent, distance, face, targets).map((l) => l * sign);
    }
    // Prism every face (one per glyph for text) at every length (two for
    // symmetric). The symmetric halves of a SINGLE face touch at the profile
    // plane, so they're fused into one solid; distinct glyph faces are
    // disjoint, so they're collected into a COMPOUND rather than boolean-fused
    // (fusing dozens of glyphs is the bottleneck that made long text time out).
    // A lone profile keeps the feature id as its name prefix — so every
    // stored reference into a single-profile extrude still resolves;
    // several profiles scope theirs as `${id}/p{n}`, and text scopes each
    // glyph below that, so no two profiles' faces share a name.
    const prefixBase = feature.profiles.length > 1 ? `${feature.id}/p${pi}` : feature.id;
    const glyphSolids: NamedShape[] = [];
    for (let gi = 0; gi < faces.length; gi++) {
      const prefix = faces.length > 1 ? `${prefixBase}/g${gi}` : prefixBase;
      let glyph: NamedShape | null = null;
      for (const len of lengths) {
        let piece = prismFromFace(faces[gi], normal, len, prefix, sideName);
        // Clearance on a cut: widen the tool before any up-to clip, so the clip
        // still decides where it stops. The ghost shows the widened tool too.
        if (mode === "remove" && feature.offset) {
          const widened = offsetPrismSideways(
            piece,
            faces[gi].center.toTuple() as Vec3,
            normal.normalized().toTuple() as Vec3,
            len,
            feature.offset,
          );
          piece.shape.delete();
          piece = widened;
        }
        // Up to face/next: trim the long prism flush with the target plane.
        if (clip) {
          const box = halfSpaceBox(clip.point, clip.normal, clip.boxSize);
          const trimmed = booleanNamed("cut", piece, { shape: box, names: new Map() });
          piece.shape.delete();
          box.delete();
          piece = trimmed;
        }
        if (glyph === null) {
          glyph = piece;
        } else {
          const fused = booleanRetrying("fuse", glyph, piece);
          glyph.shape.delete();
          piece.shape.delete();
          glyph = fused;
        }
      }
      if (glyph) glyphSolids.push(glyph);
    }
    const built: NamedShape | null =
      glyphSolids.length === 0 ? null : glyphSolids.length === 1 ? glyphSolids[0] : compoundOf(glyphSolids);
    if (built === null) throw new Error("extrude: profile produced no geometry");

    // Content key of the swept tool: the feature (and which profile of it)
    // plus the keys of any bodies it read (a body-face profile / up-to-face
    // target). Result keys fold in the affected target's key so a cut/fuse
    // re-meshes only when it changed.
    const toolInputKeys: string[] = [`p${pi}`];
    if (profile.kind === "bodyFace") toolInputKeys.push(keyOf(profile.sourceId));
    if (extent === "upToFace" && feature.upTo) toolInputKeys.push(keyOf(feature.upTo.sourceId));
    // "Up to next" sizes the tool against the whole model, so fold in every
    // scanned body's key — the ghost/tool must re-solve when any of them moves.
    if (extent === "upToNext") for (const b of bodies) toolInputKeys.push(b.key);
    const toolKey = contentKey(feature, toolInputKeys);

    // Text is one solid per glyph and always disjoint; its letters are not
    // parts, so a compound holding any stays whole (see splitPartsPass).
    if (profile.kind === "sketchText") newNoSplit = true;
    if (feature.previewTool || mode === "new" || targets.length === 0) {
      // previewTool: the live ghost is just the swept tool, leaving every
      // existing body untouched so they keep their own colour.
      // targets.length === 0: only "add" with no target reaches this now
      // (checked just above) — nothing to fuse into, so it becomes a body
      // of its own.
      if (feature.previewTool || mode !== "remove") {
        newSolids.push(built);
        newKeys.push(toolKey);
      } else {
        built.shape.delete();
      }
    } else if (mode === "add") {
      // Fuse the tool into the targets, preserving the first target's id
      // (and propagating names through the boolean history).
      const targetKeys = targets.map((t) => t.key);
      let acc: NamedShape = built;
      for (const t of targets) {
        const next = booleanRetrying("fuse", t, acc);
        acc.shape.delete();
        t.shape.delete();
        acc = next;
      }
      // Merge co-planar faces the fuse left (e.g. stacking a taller section
      // on a body) so there's no black seam line where the tool met the body.
      acc = unifyBody(acc);
      const keepId = targets[0].id;
      const remaining = bodies.filter((b) => !targets.includes(b));
      bodies.length = 0;
      bodies.push(...remaining, { id: keepId, key: contentKey(feature, [toolKey, ...targetKeys]), ...acc });
    } else {
      // remove: cut the tool from each target in place, preserving ids.
      for (const t of targets) {
        // A cut that removes NOTHING used to be entirely silent: OCCT returns
        // the target unchanged (a valid solid, no exception), so the feature
        // built, the badge stayed green, and the agent's op reported ok — the
        // model was believed to have a hole it did not have.
        //
        // The usual cause is direction. A removal sweeps OPPOSITE the profile
        // normal ("into the body"), which is right for a sketch on a face of
        // that body and meaningless for one on a datum plane: Top's normal is
        // +Z wherever the body sits, so the tool dives under a plate built up
        // from Z=0 and meets nothing. Hence `flip`.
        //
        // Fail the feature, like the dangling-target case above and like the
        // boolean feature's own "Solids don't overlap — nothing to subtract."
        // A cut aimed at a body it misses is a modelling mistake in every case
        // we can construct, and the agent cannot see the viewport to notice.
        const before = measureVolume(t.shape);
        const next = unifyBody(booleanRetrying("cut", t, built));
        // Scaled to the TARGET's volume: what a cut removes is bounded by it, so
        // it is the right reference for "is this difference just noise". Using it
        // alone (rather than max(target, tool) as combineBodies does) also saves
        // integrating the tool, which is the expensive half on a complex solid.
        if (measureVolume(next.shape) >= before - VOLUME_EPS_REL * Math.max(before, 1)) {
          next.shape.delete();
          built.shape.delete();
          throw new Error(
            "extrude: this cut removed nothing — the profile doesn't overlap the target body. " +
              "Check the cut direction (Flip), the distance, or use Through All.",
          );
        }
        t.shape.delete();
        t.shape = next.shape;
        t.names = next.names;
        t.key = contentKey(feature, [toolKey, t.key]);
      }
      built.shape.delete();
    }
  }
  // Everything that didn't go into an existing body lands as this feature's
  // own body — one for a single profile, a compound for several, which the
  // split pass turns into one part per disjoint solid.
  if (newSolids.length > 0) {
    const built = newSolids.length === 1 ? newSolids[0] : compoundOf(newSolids);
    bodies.push({
      id: feature.id,
      key: contentKey(feature, newKeys),
      noSplit: newNoSplit || !!feature.previewTool,
      ...built,
    });
  }
}

/** A solid of revolution — one hole's drill tool — from its (radius, depth)
 *  `profile`, closed along the axis. `o` is the centre on the start plane,
 *  `down` the unit drilling direction, `u`/`v` the start plane's axes. Faces are
 *  named `${id}/s{i}` for segment i, `${id}/floor` for a flat end reached at the
 *  axis, and `${id}/top` / `${id}/bottom` for the flat ends a profile that
 *  starts or stops off the axis is closed with. */
function revolvedSolid(o: V3, down: V3, u: V3, v: V3, profile: [number, number][], id: string): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const segs: { a: [number, number]; b: [number, number]; name: string }[] = [];
  const first = profile[0];
  const last = profile[profile.length - 1];
  if (first[0] > 0) segs.push({ a: [0, first[1]], b: first, name: "top" });
  for (let i = 0; i + 1 < profile.length; i++) {
    const [a, b] = [profile[i], profile[i + 1]];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9 || (a[0] === 0 && b[0] === 0)) continue;
    segs.push({ a, b, name: b[0] === 0 && Math.abs(a[1] - b[1]) < 1e-9 ? "floor" : `s${i}` });
  }
  if (last[0] > 0) segs.push({ a: last, b: [0, last[1]], name: "bottom" });
  const at = ([r, z]: [number, number]): V3 => [
    o[0] + down[0] * z + u[0] * r,
    o[1] + down[1] * z + u[1] * r,
    o[2] + down[2] * z + u[2] * r,
  ];
  const outline = [segs[0].a, ...segs.map((s) => s.b)];
  const section = makePolygon(outline.map(at) as Point[]);
  const [reg, gc] = localGC();
  const ax = reg(new oc.gp_Ax1(reg(new oc.gp_Pnt(o[0], o[1], o[2])), reg(new oc.gp_Dir(down[0], down[1], down[2]))));
  const shape = outwardSolid(
    castAndDelete(reg(new oc.BRepPrimAPI_MakeRevol(section.wrapped, ax, 2 * Math.PI, false)).Shape()) as Shape3D,
  );
  gc();
  section.delete();
  // A face is told by the circles round it: (radius, depth) of each, which are
  // its segment's ends. The history doesn't report the flat ones.
  const names = new Map<number, string>();
  let extra = 0;
  for (const f of shape.faces) {
    const rims: [number, number][] = [];
    for (const e of f.edges) {
      if (e.geomType !== "CIRCLE") continue;
      const p = e.pointAt(0).toTuple() as V3;
      const d: V3 = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
      rims.push([Math.hypot(vdot(d, u), vdot(d, v)), vdot(d, down)]);
    }
    const hasRim = (q: [number, number]) =>
      q[0] < 1e-9 || rims.some((r) => Math.hypot(r[0] - q[0], r[1] - q[1]) < 1e-5);
    const seg = segs.find(
      (s) => hasRim(s.a) && hasRim(s.b) && rims.length === (s.a[0] > 1e-9 ? 1 : 0) + (s.b[0] > 1e-9 ? 1 : 0),
    );
    names.set(f.hashCode, `${id}/${seg?.name ?? `x${extra++}`}`);
  }
  return { shape, names };
}

/** The solid with its faces pointing out: a sweep whose profile faces the other
 *  way comes out inside-out, and a boolean then cuts where it should fill. */
function outwardSolid(shape: Shape3D): Shape3D {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const [reg, gc] = localGC();
  const props = reg(new oc.GProp_GProps());
  oc.BRepGProp.VolumeProperties(shape.wrapped, props, false, false, false);
  const inside = props.Mass() < 0;
  gc();
  if (!inside) return shape;
  const out = castAndDelete(shape.wrapped.Reversed()) as Shape3D;
  shape.delete();
  return out;
}

/** A closed polygon mesh (geom/polyMesh.ts) as a solid, built the way an STL
 *  becomes a BRep: one vertex per mesh vertex and one edge per mesh edge, SHARED
 *  by the two faces either side, so the shell is closed by construction and
 *  needs no sewing (sewing thousands of thread facets is what makes the naive
 *  makePolygon + makeSolid route slow) and no booleans. Each face is made on a
 *  plane carrying the mesh's own outward normal, its wires running the mesh's
 *  loops in order — so a hole, wound the other way, comes out a hole.
 *  Local (x, y, z) maps to (u, down × u, down) — right-handed, so a right-hand
 *  thread stays one. Faces are named `${prefix}/${face.name}`. */
function meshSolid(mesh: PolyMesh, o: V3, down: V3, u: V3, prefix: string): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const e2 = vcross(down, u);
  const world = mesh.vertices.map(([x, y, z]): V3 => [
    o[0] + u[0] * x + e2[0] * y + down[0] * z,
    o[1] + u[1] * x + e2[1] * y + down[1] * z,
    o[2] + u[2] * x + e2[2] * y + down[2] * z,
  ]);
  const verts = world.map((p) => {
    const pnt = new oc.gp_Pnt(p[0], p[1], p[2]);
    const mv = new oc.BRepBuilderAPI_MakeVertex(pnt);
    const v = mv.Vertex();
    mv.delete();
    pnt.delete();
    return v;
  });
  // Each edge is made once, low vertex → high; a loop running it the other
  // way takes it reversed, so every wire follows its loop exactly.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const edges = new Map<number, { fwd: any; rev: any }>();
  const nv = verts.length;
  const edgeOf = (a: number, b: number) => {
    const k = a < b ? a * nv + b : b * nv + a;
    let e = edges.get(k);
    if (!e) {
      const me = new oc.BRepBuilderAPI_MakeEdge(verts[Math.min(a, b)], verts[Math.max(a, b)]);
      const fwd = me.Edge();
      me.delete();
      e = { fwd, rev: oc.TopoDS.Edge(fwd.Reversed()) };
      edges.set(k, e);
    }
    return a < b ? e.fwd : e.rev;
  };
  const wireOf = (loop: number[]) => {
    const mw = new oc.BRepBuilderAPI_MakeWire();
    for (let i = 0; i < loop.length; i++) mw.Add(edgeOf(loop[i], loop[(i + 1) % loop.length]));
    const wire = mw.Wire();
    mw.delete();
    return wire;
  };
  const shell = new oc.TopoDS_Shell();
  const builder = new oc.TopoDS_Builder();
  builder.MakeShell(shell);
  for (const face of mesh.faces) {
    const [nx, ny, nz] = newell(world, face.loop);
    const p0 = world[face.loop[0]];
    const pnt = new oc.gp_Pnt(p0[0], p0[1], p0[2]);
    const dir = new oc.gp_Dir(nx, ny, nz);
    const pln = new oc.gp_Pln(pnt, dir);
    const mf = new oc.BRepBuilderAPI_MakeFace(pln, wireOf(face.loop), true);
    for (const h of face.holes ?? []) mf.Add(wireOf(h));
    if (!mf.IsDone()) throw new Error(`${prefix}: a facet could not be built`);
    builder.Add(shell, mf.Face());
    mf.delete();
    pln.delete();
    dir.delete();
    pnt.delete();
  }
  const ms = new oc.BRepBuilderAPI_MakeSolid(shell);
  const solid = castAndDelete(ms.Solid()) as Shape3D;
  ms.delete();
  builder.delete();
  for (const v of verts) v.delete();
  for (const e of edges.values()) {
    e.fwd.delete();
    e.rev.delete();
  }
  // Faces come back in the order they were added.
  const names = new Map<number, string>();
  solid.faces.forEach((f, i) => names.set(f.hashCode, `${prefix}/${mesh.faces[i].name}`));
  if (measureVolume(solid) <= 0) throw new Error(`${prefix}: the solid came out inside-out`);
  return { shape: solid, names };
}

/** A copy of a named solid moved by `d`, its names re-prefixed `from` → `to`
 *  (faces keep their order through a transform, so names follow by index). */
function translatedNamed(src: NamedShape, d: V3, from: string, to: string): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const byIndex = src.shape.faces.map((f) => src.names.get(f.hashCode));
  // Moved by a location, sharing the topology: a copy of a thousand-facet
  // screw costs nothing, where a geometric copy cost as much as building it.
  const vec = new oc.gp_Vec(d[0], d[1], d[2]);
  const trsf = new oc.gp_Trsf();
  trsf.SetTranslation(vec);
  const loc = new oc.TopLoc_Location(trsf);
  const shape = castAndDelete(src.shape.wrapped.Moved(loc, false)) as Shape3D;
  loc.delete();
  trsf.delete();
  vec.delete();
  const names = new Map<number, string>();
  shape.faces.forEach((f, i) => {
    const nm = byIndex[i];
    if (nm) names.set(f.hashCode, nm.startsWith(from) ? to + nm.slice(from.length) : nm);
  });
  return { shape, names };
}

/** The frame point at sketch (u, v). */
const MANY_FLATS = 500;

/** Is this torus a pipe's elbow rather than a fillet (see ELBOW_RADIUS)? */
function isElbow(face: Face): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const surface = new oc.BRepAdaptor_Surface(face.wrapped, false);
  // gp_Torus isn't bound; but the second parameter is the angle round the tube,
  // so the surface moves along it by the tube's radius.
  const along = surface.DN(0, 0, 0, 1);
  const radius = along.Magnitude();
  along.delete();
  surface.delete();
  return radius >= ELBOW_RADIUS;
}

/** replicad's `mesh`, with round walls drawn smoothly (see ROUND_STEP).
 *
 *  A body of flat and round faces is simply meshed at that angle. One with
 *  freeform faces too can't be: its cylinders and cones are meshed first, then
 *  the whole shape at the ordinary angle — which keeps a mesh it finds fine
 *  enough, and carries the rims on into the faces next door — and the result is
 *  read off face by face, since replicad's own reader starts by wiping it.
 *
 *  A body of very many flats (a modelled thread) is meshed one face at a time:
 *  OCCT's mesher keeps its working state for every face it is given until the
 *  last is done, which took 500 MB for a short M3 screw. Straight edges need no
 *  agreeing on between neighbours, so the mesh is the same. */
function meshSmoothly(shape: Shape3D): MeshedFaces {
  const kinds = shape.faces.map((f) => f.geomType);
  const round = shape.faces.map(
    (f, i) => kinds[i] === "CYLINDRE" || kinds[i] === "CONE" || (kinds[i] === "TORUS" && isElbow(f)),
  );
  const manyFlats =
    kinds.length > MANY_FLATS && kinds.every((k) => k === "PLANE") && shape.edges.every((e) => e.geomType === "LINE");
  if (!manyFlats && !round.some(Boolean)) return shape.mesh(MESH_OPTS);
  if (!manyFlats && kinds.every((k, i) => k === "PLANE" || round[i])) {
    return shape.mesh({ tolerance: MESH_OPTS.tolerance, angularTolerance: ROUND_STEP });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  oc.BRepTools.Clean(shape.wrapped, true);
  for (const [i, f] of shape.faces.entries()) {
    // All to the same settings: a face meshed alone to others divides the edges it
    // shares differently, and the mesh cracks along them.
    if (manyFlats || round[i])
      new oc.BRepMesh_IncrementalMesh(f.wrapped, MESH_OPTS.tolerance, false, ROUND_STEP, false).delete();
  }
  if (!manyFlats) {
    new oc.BRepMesh_IncrementalMesh(
      shape.wrapped,
      MESH_OPTS.tolerance,
      false,
      MESH_OPTS.angularTolerance,
      false,
    ).delete();
  }
  const vertices: number[] = [];
  const normals: number[] = [];
  const triangles: number[] = [];
  const faceGroups: { start: number; count: number; faceId: number }[] = [];
  for (const [i, f] of shape.faces.entries()) {
    const tri = faceTriangulation(f.wrapped, vertices.length / 3);
    if (!tri?.trianglesIndexes.length) continue; // patchMissingFaces picks it up
    const base = vertices.length;
    faceGroups.push({ start: triangles.length, count: tri.trianglesIndexes.length, faceId: f.hashCode });
    for (const x of tri.vertices) vertices.push(x);
    for (const x of tri.trianglesIndexes) triangles.push(x);
    if (kinds[i] === "PLANE") {
      for (const x of tri.verticesNormals) normals.push(x);
      continue;
    }
    // A curved face: each corner faces the way its triangles do on average.
    const n = new Array<number>(tri.vertices.length).fill(0);
    const V = tri.vertices;
    for (let k = 0; k < tri.trianglesIndexes.length; k += 3) {
      const c = [0, 1, 2].map((q) => tri.trianglesIndexes[k + q] * 3 - base);
      const at = (q: number, d: number) => V[c[q] + d] - V[c[0] + d];
      const x = vcross([at(1, 0), at(1, 1), at(1, 2)], [at(2, 0), at(2, 1), at(2, 2)]);
      for (const q of c) for (let d = 0; d < 3; d++) n[q + d] += x[d];
    }
    for (let k = 0; k < n.length; k += 3) {
      const m = Math.hypot(n[k], n[k + 1], n[k + 2]) || 1;
      normals.push(n[k] / m, n[k + 1] / m, n[k + 2] / m);
    }
  }
  return { vertices, normals, triangles, faceGroups };
}

/** A mesh as a binary STL file. */
function stlOf(mesh: MeshedFaces): Blob {
  const { vertices: v, triangles: t } = mesh;
  const view = new DataView(new ArrayBuffer(84 + (t.length / 3) * 50));
  view.setUint32(80, t.length / 3, true);
  for (let k = 0, o = 84; k < t.length; k += 3, o += 50) {
    const p = [0, 1, 2].map((q): V3 => [v[t[k + q] * 3], v[t[k + q] * 3 + 1], v[t[k + q] * 3 + 2]]);
    const n = vcross(
      [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]],
      [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]],
    );
    const m = Math.hypot(n[0], n[1], n[2]) || 1;
    [n[0] / m, n[1] / m, n[2] / m, ...p[0], ...p[1], ...p[2]].forEach((x, q) => view.setFloat32(o + q * 4, x, true));
  }
  return new Blob([view.buffer], { type: "application/sla" });
}

/** replicad's `meshEdges`, less a bug: an edge with no polygon on its
 *  face's triangulation (every edge of a copy moved by a location — the
 *  screws after the first, see translatedNamed) is sampled from its curve,
 *  which already carries the location — and replicad then moved it again by
 *  the last face's location, drawing the copy's edges at twice its offset. */
function meshEdgesOf(
  shape: Shape3D,
  { tolerance = 1e-3, angularTolerance = 0.1 }: { tolerance?: number; angularTolerance?: number } = {},
): MeshedEdges {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const lines: number[] = [];
  const edgeGroups: MeshedEdges["edgeGroups"] = [];
  const recorded = new Set<number>();
  const record = (hash: number, pts: number[][]) => {
    const start = lines.length / 3;
    for (let i = 1; i < pts.length; i++) lines.push(...pts[i - 1], ...pts[i]);
    edgeGroups.push({ start, count: lines.length / 3 - start, edgeId: hash });
    recorded.add(hash);
  };
  const faceLoc = new oc.TopLoc_Location();
  try {
    for (const face of shape.faces) {
      const triangulation = oc.BRep_Tool.Triangulation(face.wrapped, faceLoc, 0);
      if (!triangulation) {
        face.delete();
        continue;
      }
      for (const edge of face.edges) {
        const hash = edge.hashCode;
        if (recorded.has(hash)) {
          edge.delete();
          continue;
        }
        const edgeLoc = new oc.TopLoc_Location();
        const polygon = oc.BRep_Tool.PolygonOnTriangulation(edge.wrapped, triangulation, edgeLoc);
        if (polygon) {
          const tr = edgeLoc.Transformation();
          const pts: number[][] = [];
          for (let i = 1; i <= polygon.NbNodes(); i++) {
            const n = triangulation.Node(polygon.Node(i));
            const p = n.Transformed(tr);
            pts.push([p.X(), p.Y(), p.Z()]);
            p.delete();
            n.delete();
          }
          tr.delete();
          record(hash, pts);
          polygon.delete();
        }
        edgeLoc.delete();
        edge.delete();
      }
      triangulation.delete();
      face.delete();
    }
  } finally {
    faceLoc.delete();
  }
  for (const edge of shape.edges) {
    const hash = edge.hashCode;
    if (!recorded.has(hash)) {
      // The curve as the edge sees it: its location is already applied.
      const curve = new oc.BRepAdaptor_Curve(edge.wrapped);
      const tang = new oc.GCPnts_TangentialDeflection(curve, tolerance, angularTolerance);
      const pts: number[][] = [];
      for (let j = 1; j <= tang.NbPoints(); j++) {
        const p = tang.Value(j);
        pts.push([p.X(), p.Y(), p.Z()]);
        p.delete();
      }
      tang.delete();
      curve.delete();
      record(hash, pts);
    }
    edge.delete();
  }
  return { lines, edgeGroups };
}

/** Two frames turned the same way (their origins may differ). */
function sameAxes(a: { uAxis: V3; normal: V3 }, b: { uAxis: V3; normal: V3 }): boolean {
  return a === b || (vdot(a.uAxis, b.uAxis) > 1 - 1e-12 && vdot(a.normal, b.normal) > 1 - 1e-12);
}

function framePoint(frame: { origin: V3; uAxis: V3; vAxis: V3 }, cu: number, cv: number): V3 {
  return [
    frame.origin[0] + frame.uAxis[0] * cu + frame.vAxis[0] * cv,
    frame.origin[1] + frame.uAxis[1] * cu + frame.vAxis[1] * cv,
    frame.origin[2] + frame.uAxis[2] * cu + frame.vAxis[2] * cv,
  ];
}

/** A modelled thread as a solid about the axis through `o` along `down`, its
 *  phase set by `u` (θ = 0) and depth 0 at `o` — the same for a screw and the
 *  tapped hole it sits in, so the two nest. */
function threadSolid(t: ThreadResolved, o: V3, down: V3, u: V3, id: string, segments?: number): NamedShape {
  const m = threadMesh({ ...t, segments });
  let i = 0;
  const mesh: PolyMesh = {
    vertices: m.vertices,
    faces: m.faces.map((f) => ({
      loop: f.loop,
      name: f.kind === "thread" ? `thread${i++}` : f.kind === "start" ? "threadStart" : "threadEnd",
    })),
  };
  return meshSolid(mesh, o, down, u, id);
}

const THREAD_FUZZY = 1e-5;
const THREAD_FUZZIES = [THREAD_FUZZY, 0] as const;

/** Fuse or cut a thread into `base`, checking the result. OCCT's boolean
 *  between a faceted helix and a solid occasionally misses the intersection
 *  outright for one facet density and not another (M4 at 32 facets a turn
 *  fused into two separate lumps; at 48 or 64 it joins), so a result that
 *  fails `ok` is retried finer. `base` is left untouched; null when every
 *  density fails. */
function threadBoolean(
  op: "fuse" | "cut" | "common",
  base: NamedShape,
  tool: (segments?: number) => NamedShape,
  ok: (result: NamedShape) => boolean,
  densities: (number | undefined)[] = [undefined, 48, 64],
): NamedShape | null {
  for (const segments of densities) {
    const t = tool(segments);
    // Tight tolerance, not BOOL_FUZZY: thread facets are a few hundredths of
    // a mm apart along the axis (P/64 between a vertex row and the head's
    // floor), right at the 0.01 fuzz — which snapped rows together, left
    // two-edged sliver faces the mesher drops, and for M4/M5 missed the fuse.
    // All-planar facets need no fuzz to intersect cleanly.
    const r = booleanNamed(op, base, t, THREAD_FUZZY);
    t.shape.delete();
    if (ok(r)) return r;
    r.shape.delete();
  }
  return null;
}

/** Take parts out of the running model. A part that isn't there (already
 *  consumed by a boolean, or its feature changed so it no longer exists) is
 *  noted, not an error: there's nothing left to delete. */
function buildDeletePart(feature: Extract<ResolvedFeature, { type: "deletePart" }>, ctx: BuildContext): void {
  const gone = feature.partIds.filter((id) => !ctx.bodies.some((b) => b.id === id));
  for (let i = ctx.bodies.length - 1; i >= 0; i--) {
    if (!feature.partIds.includes(ctx.bodies[i].id)) continue;
    const [b] = ctx.bodies.splice(i, 1);
    try {
      b.shape.delete();
    } catch {
      /* already released */
    }
  }
  if (gone.length) ctx.warn(`${gone.length === 1 ? "a part it deletes is" : "parts it deletes are"} no longer there`);
}

/** A worm or worm wheel: its mesh (geom/worm.ts) made a solid in its frame,
 *  and the bore cut in as a true round wall, named `bore` — so a mate
 *  connector finds its axis there. */
function buildWormGearFeature(feature: Extract<ResolvedFeature, { type: "wormGear" }>, ctx: BuildContext): void {
  const { bodies, used } = ctx;
  const key = builderKey(feature);
  const id = feature.id;
  const named = buildCached(key, used, () => {
    const mesh = feature.worm ? wormMesh(feature.worm) : wormWheelMesh(feature.wheel!);
    let body = meshSolid(mesh, feature.origin, feature.axis, feature.u, id);
    if (feature.boreDiameter && feature.boreDiameter > 0) {
      // A loop, not a spread: a big wheel has over 100k vertices.
      let z0 = Infinity;
      let z1 = -Infinity;
      for (const p of mesh.vertices) {
        z0 = Math.min(z0, p[2] - 1);
        z1 = Math.max(z1, p[2] + 1);
      }
      const r = feature.boreDiameter / 2;
      const tool = revolvedSolid(
        feature.origin,
        feature.axis,
        feature.u,
        vcross(feature.axis, feature.u),
        [
          [r, z0],
          [r, z1],
        ],
        `${id}@bore`,
      );
      const cut = booleanRetrying("cut", body, tool);
      body.shape.delete();
      tool.shape.delete();
      if (countSolids(cut.shape) === 0) throw new Error(`${id}: the bore could not be cut`);
      for (const [h, n] of cut.names) if (n.startsWith(`${id}@bore/`)) cut.names.set(h, `${id}/bore`);
      body = cut;
    }
    return body;
  });
  bodies.push({ id, key, faceted: true, ...named });
}

function buildScrewFeature(feature: Extract<ResolvedFeature, { type: "screw" }>, ctx: BuildContext): void {
  const { bodies, used } = ctx;
  const key = builderKey(feature);
  used.add(key);
  // One PART per location, in the order the document lists them — `id`,
  // `id#1`, `id#2`… — so a part names its screw (Delete part relies on it),
  // and each is meshed by moving the one screw's mesh (see meshCopy).
  const { key: templateKey, shape: template } = screwTemplate(feature);
  feature.centers.forEach((_, i) => {
    const at = screwPlacement(feature, i);
    bodies.push({
      id: i === 0 ? feature.id : `${feature.id}#${i}`,
      key: `${key}#${i}`,
      faceted: !!feature.thread,
      noSplit: true,
      regrow: {
        key: `${key}#${i}`,
        build: (d) => {
          const grown = grownScrew(feature, d);
          return placedNamed(screwTemplate(grown).shape, at.o, at.down, at.u, SCREW_TEMPLATE_ID, at.prefix);
        },
      },
      meshCopy: { templateKey, ...at },
      ...placedNamed(template, at.o, at.down, at.u, SCREW_TEMPLATE_ID, at.prefix),
    });
  });
}

/** A screw grown by `d` all round, as a clearance tool: every radius out by
 *  `d` (the hex head's flats too, the thread's whole profile), and no socket
 *  — subtracted, a socket would leave a hex post standing in the pocket.
 *  The ends stay put: the head still seats where the screw's does. */
function grownScrew(
  feature: Extract<ResolvedFeature, { type: "screw" }>,
  d: number,
): Extract<ResolvedFeature, { type: "screw" }> {
  return {
    ...feature,
    profile: feature.profile.map(([r, z]) => [r > 1e-9 ? Math.max(1e-3, r + d) : r, z]),
    hexHead: feature.hexHead && { ...feature.hexHead, across: feature.hexHead.across + 2 * d },
    socket: undefined,
    thread: feature.thread && { ...feature.thread, offset: feature.thread.offset + d },
  };
}

/** A second handle on a cached shape, sharing its topology — not the deep
 *  copy buildCached makes. For a modelled screw (thousands of faces) the deep
 *  copy was ~100 ms on EVERY regen, for every screw in the document, though
 *  nothing about them had changed. Safe for a body nothing edits in place:
 *  booleans and transforms build new shapes from it, and a mesh written onto
 *  the shared faces is the same mesh either way. The faces keep their hash
 *  codes, so the names carry straight over. */
function sharedNamed(src: NamedShape): NamedShape {
  const loc = src.shape.wrapped.Location();
  const shape = castAndDelete(src.shape.wrapped.Located(loc, false)) as Shape3D;
  loc.delete();
  return { shape, names: new Map(src.names) };
}

/** One screw of each shape, built once at the origin pointing down −Z (u
 *  along +X), by its shape alone: wherever its copies go, they are moved
 *  copies of it — and their meshes moved copies of its mesh. A modelled
 *  thread is thousands of facets — building and meshing it is the seconds;
 *  moving it is nothing — so a new location, in the dialog or an edit, never
 *  rebuilds one. A few recent shapes are kept (never deleted: a copy shares
 *  their topology). */
const screwTemplates = new Map<string, NamedShape>();
const screwTemplateMeshes = new Map<string, TemplateMesh>();
const SCREW_TEMPLATE_ID = "@screw";

function screwTemplate(feature: Extract<ResolvedFeature, { type: "screw" }>): { key: string; shape: NamedShape } {
  const { profile, hexHead, socket, thread } = feature;
  const key = JSON.stringify({ profile, hexHead, socket, thread });
  let t = screwTemplates.get(key);
  if (t) {
    // Most recent last.
    screwTemplates.delete(key);
  } else {
    t = thread
      ? meshSolid(screwMesh({ profile, hexHead, socket, thread }), [0, 0, 0], [0, 0, -1], [1, 0, 0], SCREW_TEMPLATE_ID)
      : plainScrew(profile, hexHead, socket);
    while (screwTemplates.size >= 6) {
      const old = screwTemplates.keys().next().value!;
      screwTemplates.delete(old);
      screwTemplateMeshes.delete(old);
    }
  }
  screwTemplates.set(key, t);
  return { key, shape: t };
}

/** A screw without a modelled thread: its profile turned about the axis, a hex
 *  head fused on and a socket cut in. Round walls are true ones, named as
 *  geom/screwMesh names them (`s{i}`, `head/…`, `socket/…`). */
function plainScrew(
  profile: [number, number][],
  hexHead: { across: number; z0: number; z1: number } | undefined,
  socket: { across: number; z0: number; z1: number } | undefined,
): NamedShape {
  const down: V3 = [0, 0, -1];
  const u: V3 = [1, 0, 0];
  const id = SCREW_TEMPLATE_ID;
  const hex = (across: number, z0: number, z1: number, name: string) =>
    meshSolid(hexPrism(across, z0, z1, name), [0, 0, 0], down, u, id);
  const turned = profile.slice(hexHead && profile[0][0] === 0 ? 1 : 0).map((p): [number, number] => [...p]);
  // The shank starts inside the head, so the two overlap rather than touch.
  if (hexHead) turned[0] = [turned[0][0], (hexHead.z0 + hexHead.z1) / 2];
  let acc = revolvedSolid([0, 0, 0], down, u, vcross(down, u), turned, id);
  const combine = (op: "fuse" | "cut", tool: NamedShape) => {
    const next = booleanRetrying(op, acc, tool);
    acc.shape.delete();
    tool.shape.delete();
    acc = next;
  };
  if (hexHead) combine("fuse", hex(hexHead.across, hexHead.z0, hexHead.z1, "head"));
  if (socket) {
    const top = hexHead ? hexHead.z0 : profile[0][1];
    const depth = socket.z1 - socket.z0;
    combine("cut", hex(socket.across, top - depth, top + depth, "socket"));
  }
  return acc;
}

/** Where screw `i` of a feature goes: its seat, the way it points, and the
 *  prefix of its face names. Into the plane against its normal, like a hole;
 *  Flip reverses. */
function screwPlacement(
  feature: Extract<ResolvedFeature, { type: "screw" }>,
  i: number,
): { o: V3; down: V3; u: V3; prefix: string } {
  const f = feature.frames?.[i] ?? feature.frame;
  const sg = feature.flip ? 1 : -1;
  return {
    o: framePoint(f, ...feature.centers[i]),
    down: [f.normal[0] * sg, f.normal[1] * sg, f.normal[2] * sg],
    u: f.uAxis,
    prefix: feature.centers.length > 1 ? `${feature.id}/n${i}` : feature.id,
  };
}

/** `src` moved rigidly — sharing its topology, as translatedNamed — so the
 *  origin goes to `o` and the template's axes (+X, −Z) to `u` and `down`;
 *  its face names re-prefixed `from` → `to`. */
function placedNamed(src: NamedShape, o: V3, down: V3, u: V3, from: string, to: string): NamedShape {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const byIndex = src.shape.faces.map((f) => src.names.get(f.hashCode));
  // Template basis (as meshSolid lays it out): X, down×X = −Y, down = −Z.
  // Each maps to u, down×u, down, so the rotation's columns are where +X,
  // +Y, +Z go: u, −(down×u), −down. SetValues takes it row by row.
  const e2 = vcross(down, u);
  const row = (j: number): V3 => [u[j], -e2[j], -down[j]];
  const [r0, r1, r2] = [row(0), row(1), row(2)];
  const trsf = new oc.gp_Trsf();
  trsf.SetValues(r0[0], r0[1], r0[2], o[0], r1[0], r1[1], r1[2], o[1], r2[0], r2[1], r2[2], o[2]);
  const loc = new oc.TopLoc_Location(trsf);
  const shape = castAndDelete(src.shape.wrapped.Moved(loc, false)) as Shape3D;
  loc.delete();
  trsf.delete();
  const names = new Map<number, string>();
  shape.faces.forEach((f, i) => {
    const nm = byIndex[i];
    if (nm) names.set(f.hashCode, nm.startsWith(from) ? to + nm.slice(from.length) : nm);
  });
  return { shape, names };
}

/** The round wall a thread is cut on: the picked face's whole smooth surface
 *  (its cluster, as the viewport picks it — every strip of a faceted
 *  cylinder), fitted by the same code the dialog uses on the tessellation
 *  (geom/roundWall.ts), so the two agree on the axis, radius and side. */
function threadWall(body: Body, face: Face): RoundWall {
  const faces: Face[] = [face];
  if (face.geomType !== "CYLINDRE" && body.shape.faces.length <= PER_FACE_MESH_THRESHOLD) {
    const clusterOf = faceClustersFrom(body.shape);
    const rep = clusterOf.get(face.hashCode);
    if (rep !== undefined) {
      faces.length = 0;
      for (const f of body.shape.faces) if (clusterOf.get(f.hashCode) === rep) faces.push(f);
    }
  }
  const samples: WallSample[] = [];
  const points: V3[] = [];
  for (const f of faces) {
    if (f.geomType === "PLANE") {
      const n = faceOutwardNormal(f);
      if (n) samples.push({ p: f.center.toTuple() as V3, n, w: 1 });
      for (const e of f.edges) points.push(e.startPoint.toTuple() as V3, e.endPoint.toTuple() as V3);
    } else {
      // A real (analytic) surface: sample it — around for the normals, at both
      // ends of its height for the extent.
      for (const u of [0, 0.25, 0.5, 0.75, 1]) {
        for (const v of [0, 0.5, 1]) {
          const p = f.pointOnSurface(u, v).toTuple() as V3;
          points.push(p);
          if (v === 0.5) {
            try {
              const n = vunit(f.normalAt(p).toTuple() as V3);
              samples.push({ p, n, w: 1 });
            } catch {
              /* a singular point: skip it */
            }
          }
        }
      }
    }
  }
  const wall = fitRoundWall(samples, points);
  if (!wall) throw new Error("thread: the face isn't a round wall — pick a cylindrical face or a hole's wall");
  return wall;
}

/** Is `p` inside the solid material of `shape`? For telling a rod's free end
 *  (air beyond it) from the end it grows out of, and a hole's mouth from its
 *  floor. Null when the kernel can't say. Asked of each solid in turn: a
 *  boolean's result is a compound, and OCCT finds nothing inside one of those. */
function insideSolid(shape: Shape3D, p: V3): boolean | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const exp = new oc.TopExp_Explorer(shape.wrapped, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  let said: boolean | null = false;
  for (; exp.More() && said !== true; exp.Next()) {
    const one = insideOneSolid(exp.Current(), p);
    if (one !== false) said = one;
  }
  exp.delete();
  return said;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function insideOneSolid(solid: any, p: V3): boolean | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const pnt = new oc.gp_Pnt(p[0], p[1], p[2]);
  const mv = new oc.BRepBuilderAPI_MakeVertex(pnt);
  const range = new oc.Message_ProgressRange();
  let dist: { IsDone(): boolean; InnerSolution(): boolean; Value(): number; delete(): void } | null = null;
  try {
    // The no-argument constructor: the bindings carry no Extrema_ExtFlag enum
    // to pass the full one.
    dist = new oc.BRepExtrema_DistShapeShape();
    const d = dist as unknown as { LoadS1(s: unknown): void; LoadS2(s: unknown): void; Perform(r: unknown): boolean };
    d.LoadS1(solid);
    d.LoadS2(mv.Vertex());
    d.Perform(range);
    if (!dist!.IsDone()) return null;
    return dist!.InnerSolution() || dist!.Value() < 1e-9;
  } catch {
    return null;
  } finally {
    dist?.delete();
    range.delete();
    mv.delete();
    pnt.delete();
  }
}

/** Where a Thread feature's thread goes on its wall: the end it starts from
 *  (`s`, where the lead-in is), the way into the wall from there, and how far.
 *  It starts at the FREE end — a rod's tip, a hole's mouth, a screw's point —
 *  found by looking past each end, on the axis, for air; with both ends alike
 *  (a through hole, a loose rod), at the upper one. Flip swaps. */
function threadPlacement(
  feature: Extract<ResolvedFeature, { type: "thread" }>,
  body: Body,
  wall: RoundWall,
  warn: Warn,
): ThreadAt {
  const { origin: o, dir, length: wallLength } = wall;
  const end = (t: number): V3 => [o[0] + dir[0] * t, o[1] + dir[1] * t, o[2] + dir[2] * t];
  // How far past each end, along the axis, until air: right away at an open
  // end; a little way past a screw's pointed tip; far, or never, past the
  // head the shank grows out of. The nearer-to-air end is the free one.
  const probe = Math.min(0.05, wallLength / 4);
  const r = wall.radius;
  const steps = [probe, 0.5 * r, r, 2 * r, 4 * r, 8 * r];
  const airPast = (t0: number, sign: number) =>
    steps.find((d) => insideSolid(body.shape, end(t0 + sign * d)) === false) ?? Infinity;
  const lowAir = airPast(0, -1);
  const highAir = airPast(wallLength, 1);
  const openLow = lowAir === probe;
  const openHigh = highAir === probe;
  let fromHigh = highAir <= lowAir;
  if (feature.flip) fromHigh = !fromHigh;
  let length = wallLength;
  if (feature.length !== undefined) {
    if (feature.length > wallLength + 1e-6) {
      warn(`the face is only ${round2(wallLength)} mm long, so the thread is cut along all of it`);
    } else length = feature.length;
  }
  return fromHigh
    ? { s: end(wallLength), inward: [-dir[0], -dir[1], -dir[2]], length, open: openHigh }
    : { s: end(0), inward: dir, length, open: openLow };
}

/** Where a thread goes (threadPlacement). `open`: there's air past the start
 *  end, so the cut may run out past it, and the lead-in has somewhere to go.
 *  Past a closed one — the head above a screw's shank — there's material the
 *  cut must not touch: a sleeve running into the head would sever the shank. */
interface ThreadAt {
  s: V3;
  inward: V3;
  length: number;
  open: boolean;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/** What a Thread feature takes out of its body, built at a given facet
 *  density: on a rod, everything between the rod's wall and the threaded rod
 *  (so a rod a little too thick is turned down to the thread, and a faceted
 *  one loses its corners); in a hole, the thread's cavity, core and all (so a
 *  bore a little too small is drilled out).
 *
 *  Either way the helix is laid out from the START end, pointing out of the
 *  wall there: depth 0 at `s`, θ = 0 along a `u` fixed by that direction. So a
 *  rod and a hole whose threads start at the same spot on the same axis — a
 *  stud flush with the plate it screws into — are in phase, and nest. */
function threadTool(
  feature: Extract<ResolvedFeature, { type: "thread" }>,
  wall: RoundWall,
  at: ThreadAt,
  segments?: number,
): NamedShape {
  const { s, inward, length, open } = at;
  const out: V3 = [-inward[0], -inward[1], -inward[2]];
  const u = vunit(Math.abs(out[0]) < 0.9 ? vcross(out, [1, 0, 0]) : vcross(out, [0, 1, 0]));
  const t = feature.thread;
  if (wall.internal) {
    // Runs a little past an open mouth so the cut opens cleanly.
    return threadSolid(
      { ...t, offset: feature.clearance, z0: -length, z1: open ? Math.min(0.5, t.pitch) : 0, tipChamfer: false },
      s,
      out,
      u,
      feature.id,
      segments,
    );
  }
  // The rod, its tip (the lead-in, at an open end) at `s`, a hair past the
  // sleeve's far end — and, at a closed start, past its near end too — so no
  // face of it lies on the sleeve's.
  const rod = threadSolid(
    {
      ...t,
      offset: -feature.clearance,
      z0: -length - 0.01,
      z1: open ? 0 : 0.01,
      tipChamfer: open && feature.leadIn,
    },
    s,
    out,
    u,
    feature.id,
    segments,
  );
  // The sleeve to take the rod out of: past the wall's corners everywhere
  // (its own flats included — it's a polygon too), and a little past an open
  // tip; flush with a closed end.
  const r = Math.max(wall.radius, t.d / 2) + 0.05;
  const sleeve = revolvedSolid(
    s,
    out,
    u,
    vcross(out, u),
    [
      [0, -length],
      [r, -length],
      [r, open ? 0.5 : 0],
      [0, open ? 0.5 : 0],
    ],
    `${feature.id}/sleeve`,
  );
  const cut = booleanNamed("cut", sleeve, rod, THREAD_FUZZY);
  sleeve.shape.delete();
  rod.shape.delete();
  return cut;
}

/** A Thread feature: a thread cut on a round face — into a rod's side, or a
 *  hole's wall — of the body that face is on. Always a cut. */
function buildThreadFeature(feature: Extract<ResolvedFeature, { type: "thread" }>, ctx: BuildContext): void {
  const { bodies } = ctx;
  const target = feature.previewTool
    ? bodies.find((b) => b.id === feature.face.sourceId)
    : requireBody(bodies, feature.face.sourceId);
  if (!target) throw new Error("thread: the face's part is gone");
  const { face } = bodyProfileFace(
    target,
    feature.face.faceName,
    feature.face.center,
    feature.face.normal,
    ctx.warn,
    "thread face",
  );
  const wall = threadWall(target, face);
  const at = threadPlacement(feature, target, wall, ctx.warn);
  const t = feature.thread;
  const depth = threadDepth(t.pitch, t.profile);

  // Too little material for a whole thread: a rod thinner than its crests, a
  // bore wider than the cavity's root. Built anyway, with the crests short.
  const tol = Math.max(0.02, 0.05 * depth);
  if (!wall.internal) {
    const crest = t.d / 2 - feature.clearance;
    if (wall.radius < crest - tol)
      ctx.warn(
        `the rod is Ø${round2(2 * wall.radius)}, thinner than the thread's Ø${round2(2 * crest)}, so its crests are ${round2(crest - wall.radius)} mm short`,
      );
  } else {
    const root = t.d / 2 + feature.clearance - depth;
    if (wall.radius > root + tol)
      ctx.warn(
        `the hole is Ø${round2(2 * wall.radius)}, wider than the thread's minor Ø${round2(2 * root)}, so its crests are ${round2(wall.radius - root)} mm short`,
      );
  }

  // The dialog's ghost runs the real cut too, under the key the real build
  // will look up: a cut that fails shows in the dialog before Create, and one
  // that works makes Create instant.
  const cacheKey = contentKey({ ...feature, previewTool: undefined }, ["thread", target.key]);
  ctx.usedDressUps.add(cacheKey);
  const hit = dressUpCache.get(cacheKey);
  let next: NamedShape;
  if (hit) next = sharedNamed(hit.result);
  else {
    const before = measureVolume(target.shape);
    const N = threadSegments(t.d / 2, 0.02, t.profile, t.starts);
    const step = segmentsStep(t.profile, t.starts);
    const cut = threadBoolean(
      "cut",
      target,
      (seg) => threadTool(feature, wall, at, seg),
      (r) => {
        const vol = measureVolume(r.shape);
        return vol < before - 1e-3 && vol > 0 && countSolids(r.shape) <= countSolids(target.shape);
      },
      [undefined, N + step, N + 2 * step],
    );
    if (!cut) throw new Error("thread: the cut failed on this face — try a different pitch or length");
    next = cut;
    if (wall.internal && feature.leadIn && at.open) {
      // The lead-in: a 45° countersink at the mouth, from the cavity's crest
      // down to its root — so a printed bolt finds the thread, and the first
      // layer's squish doesn't close the opening.
      const crest = t.d / 2 + feature.clearance;
      const root = crest - depth;
      const u = vunit(Math.abs(at.inward[0]) < 0.9 ? vcross(at.inward, [1, 0, 0]) : vcross(at.inward, [0, 1, 0]));
      const tool = revolvedSolid(
        at.s,
        at.inward,
        u,
        vcross(at.inward, u),
        [
          [0, -1],
          [crest + 1, -1],
          [root, depth],
          [0, depth],
        ],
        `${feature.id}/leadIn`,
      );
      const v0 = measureVolume(next.shape);
      const sunk = booleanNamed("cut", next, tool, THREAD_FUZZY);
      tool.shape.delete();
      const v1 = measureVolume(sunk.shape);
      if (v1 < v0 && v1 > 0 && countSolids(sunk.shape) <= countSolids(next.shape)) {
        next.shape.delete();
        next = sunk;
      } else {
        sunk.shape.delete();
        ctx.warn("the lead-in countersink couldn't be cut; the thread is there without it");
      }
    }
    dressUpCache.set(cacheKey, { result: next });
    next = sharedNamed(next);
  }
  if (feature.previewTool) {
    // The cut above is run only to fail here rather than at Create, and to be
    // cached for it. The ghost is what the thread takes out: the part ∩ the
    // tool — the teeth cut into a hole's wall, the grooves (and any turning
    // down) on a rod — drawn red over the part, as a Remove extrude's is. (Not
    // the part − its threaded self: two solids sharing faces everywhere the
    // thread didn't reach leave zero-thickness flaps there; see the dress-up
    // previews.) The countersink is left out of it.
    const ghostKey = contentKey({ ...feature, previewTool: undefined }, ["threadGhost", target.key]);
    ctx.usedDressUps.add(ghostKey);
    const cached = dressUpCache.get(ghostKey);
    let ghost: NamedShape | null = cached ? sharedNamed(cached.result) : null;
    if (!ghost) {
      const N = threadSegments(t.d / 2, 0.02, t.profile, t.starts);
      const made = threadBoolean(
        "common",
        target,
        (seg) => threadTool(feature, wall, at, seg),
        (r) => measureVolume(r.shape) > 1e-6,
        [undefined, N + segmentsStep(t.profile, t.starts)],
      );
      if (made) {
        dressUpCache.set(ghostKey, { result: made });
        ghost = sharedNamed(made);
      }
    }
    // Should even that fail, the part as it will be stands in: the cut
    // itself worked, so Create will too.
    if (ghost) next.shape.delete();
    bodies.push({
      id: feature.id,
      key: ghost ? ghostKey : contentKey(feature, [target.key]),
      noSplit: true,
      faceted: true,
      ...(ghost ?? next),
    });
    return;
  }
  target.shape.delete();
  target.shape = next.shape;
  target.names = next.names;
  target.key = contentKey(feature, [target.key]);
  target.faceted = true;
}

function buildHoleFeature(feature: Extract<ResolvedFeature, { type: "hole" }>, ctx: BuildContext): void {
  const { bodies } = ctx;
  // The parts to cut: the picked ones, or every real body (narrowed below to
  // the ones the holes reach).
  const picked = !!feature.targets;
  const candidates = picked
    ? feature
        .targets!.map((id) => (feature.previewTool ? bodies.find((b) => b.id === id) : requireBody(bodies, id)))
        .filter((b): b is Body => !!b)
    : bodies.filter((b) => !b.preview && b.id !== feature.id);
  // Like a Remove extrude: into the body is AGAINST the plane normal; Flip
  // reverses it. Each hole starts on its own target's plane.
  const holes = holeAxes(feature);
  let profile = feature.profile;
  if (feature.throughAll) {
    // Push the bore's bottom far enough to clear every candidate from any hole.
    let reach = 10;
    for (const target of candidates) {
      const [mn, mx] = target.shape.boundingBox.bounds;
      const c: V3 = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
      const far = Math.max(...holes.map(({ o }) => Math.hypot(c[0] - o[0], c[1] - o[1], c[2] - o[2])));
      reach = Math.max(reach, 10 + bboxDiagonal(target.shape) + far);
    }
    profile = profile.map(([r, z], i) => [r, i >= profile.length - 2 ? z + reach : z] as [number, number]);
  }
  // Up to next: each hole's own depth, where it leaves the first stretch of
  // material in its way. Each bore ends there (never above the counterbore or
  // countersink over it), so a hole through a plate over a gap stops in the
  // gap instead of carrying on into what's beyond.
  const depths = feature.upToNext ? upToNextDepths(feature, candidates, holes, profile) : null;
  const profileAt = (i: number): [number, number][] => {
    if (!depths) return profile;
    const base = feature.profile;
    return base.map(([r, z], k) => [r, k >= base.length - 2 ? Math.max(z, depths[i]) : z] as [number, number]);
  };
  const tools = holes.map(({ o, down, u, v }, i) => {
    const id = holes.length > 1 ? `${feature.id}/h${i}` : feature.id;
    return revolvedSolid(o, down, u, v, profileAt(i), id);
  });
  // A modelled thread: one cavity per hole, cut after the drill. Built once
  // and copied, like the screws that go in them.
  const threadTool = (segments?: number): NamedShape | null => {
    if (!feature.thread) return null;
    const thread = feature.thread;
    const reach = (i: number) =>
      depths ? profileAt(i).at(-1)![1] : feature.throughAll ? profile[profile.length - 1][1] : thread.z1;
    const ids = (i: number) => (holes.length > 1 ? `${feature.id}/h${i}` : feature.id);
    const h0 = holes[0];
    const first = threadSolid({ ...thread, z1: reach(0) }, h0.o, h0.down, h0.u, ids(0), segments);
    const rods = holes.map((h, i) => {
      if (i === 0) return first;
      // Same length and way: a moved copy of the first (cheap); up to next,
      // or a target on another plane, builds its own.
      if (Math.abs(reach(i) - reach(0)) < 1e-9 && sameAxes(h.frame, h0.frame))
        return translatedNamed(first, [h.o[0] - h0.o[0], h.o[1] - h0.o[1], h.o[2] - h0.o[2]], ids(0), ids(i));
      return threadSolid({ ...thread, z1: reach(i) }, h.o, h.down, h.u, ids(i), segments);
    });
    return rods.length === 1 ? rods[0] : compoundOf(rods);
  };
  // The cut through one part, or null when the holes miss it. The tool is
  // left for the caller (it is reused across parts).
  const cutHoles = (t: Body, tool: NamedShape): NamedShape | null => {
    const before = measureVolume(t.shape);
    let next = unifyBody(booleanRetrying("cut", t, tool));
    if (measureVolume(next.shape) >= before - VOLUME_EPS_REL * Math.max(before, 1)) {
      next.shape.delete();
      return null;
    }
    if (feature.thread) {
      // The cut must take material (the thread's flanks out past the drill);
      // a boolean that missed the helix leaves the volume as it was.
      const drilled = measureVolume(next.shape);
      const threaded = threadBoolean(
        "cut",
        next,
        (seg) => threadTool(seg)!,
        (r) => {
          const v = measureVolume(r.shape);
          return v < drilled - 1e-3 && v > 0 && countSolids(r.shape) <= countSolids(next.shape);
        },
      );
      next.shape.delete();
      if (!threaded) throw new Error("hole: the thread couldn't be cut — try a cosmetic thread");
      next = threaded;
    }
    return next;
  };
  const tool = tools.length === 1 ? tools[0] : compoundOf(tools);
  if (feature.previewTool) {
    // The ghost shows the drills; the thread cavities add nothing to read
    // at ghost scale and cost a lot to mesh.
    bodies.push({ id: feature.id, key: contentKey(feature, []), noSplit: true, ...tool });
    return;
  }
  // A part whose box the holes' box misses can't be cut: skip the boolean.
  const [tmn, tmx] = tool.shape.boundingBox.bounds;
  const boxesMeet = (b: Body) => {
    const [mn, mx] = b.shape.boundingBox.bounds;
    return [0, 1, 2].every((k) => mn[k] <= tmx[k] + 1e-6 && mx[k] >= tmn[k] - 1e-6);
  };
  let cut = 0;
  try {
    for (const t of candidates) {
      if (!picked && !boxesMeet(t)) continue;
      // The cut over this exact input is cached like a dress-up's (same cache
      // and sweep): a modelled thread makes it seconds, and without the cache
      // every later edit anywhere in the document re-cut every hole. A miss
      // is remembered too, so "every part it reaches" doesn't re-test the
      // parts beside the holes on every regen.
      // Up to next depends on every part in the way, not just this one.
      const cacheKey = contentKey(feature, ["hole", t.key, ...(depths ? [depths.join(",")] : [])]);
      ctx.usedDressUps.add(cacheKey);
      if (holeMisses.has(cacheKey)) continue;
      const hit = dressUpCache.get(cacheKey);
      let next: NamedShape;
      if (hit) next = sharedNamed(hit.result);
      else {
        const done = cutHoles(t, tool);
        if (!done) {
          if (picked)
            throw new Error("hole: the holes don't reach a part it should cut — check where they start, and try Flip.");
          if (holeMisses.size > 2000) holeMisses.clear();
          holeMisses.add(cacheKey);
          continue;
        }
        // The cache keeps this one; the fold gets a second handle on it (see
        // sharedNamed) — a deep copy of a threaded body was ~100 ms a regen.
        dressUpCache.set(cacheKey, { result: done });
        next = sharedNamed(done);
      }
      t.shape.delete();
      t.shape = next.shape;
      t.names = next.names;
      t.key = contentKey(feature, [t.key]);
      if (feature.thread) t.faceted = true;
      cut++;
    }
  } finally {
    tool.shape.delete();
  }
  if (cut === 0) throw new Error("hole: the holes don't reach any part — check where they start, and try Flip.");
}

/** Up to next: for each hole, how deep (along `down`, from its start) it must
 *  go to leave the first stretch of material in its way — touching parts
 *  count as one stretch — plus a hair, so the bore breaks out cleanly rather
 *  than ending on the exit face. Found by intersecting a through-all bore with
 *  each part and measuring the pieces along the axis. Cached by the hole and
 *  the parts' content. */
function upToNextDepths(
  feature: Extract<ResolvedFeature, { type: "hole" }>,
  candidates: Body[],
  holes: HoleAxis[],
  reachProfile: [number, number][],
): number[] {
  const key = contentKey(feature, ["upToNext", ...candidates.map((c) => c.key)]);
  const hit = upToNextCache.get(key);
  if (hit) return hit;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const r = reachProfile[reachProfile.length - 2][0];
  const far = reachProfile[reachProfile.length - 1][1];
  const depths: number[] = [];
  holes.forEach(({ o, down, u, v }, i) => {
    // A rotation taking this hole's `down` onto +z, so a piece's bounding box
    // in z is its extent along the hole (exact for any tilt, unlike a world box).
    const trsf = new oc.gp_Trsf();
    const cz = clamp(down[2], -1, 1);
    if (cz < 1 - 1e-12) {
      let ax = vcross(down, [0, 0, 1]);
      if (Math.hypot(...ax) < 1e-9) ax = [1, 0, 0];
      const pnt = new oc.gp_Pnt(0, 0, 0);
      const dir = new oc.gp_Dir(...vunit(ax));
      const ax1 = new oc.gp_Ax1(pnt, dir);
      trsf.SetRotation(ax1, Math.acos(cz));
      ax1.delete();
      dir.delete();
      pnt.delete();
    }
    const loc = new oc.TopLoc_Location(trsf);
    try {
      const o0 = vdot(o, down);
      const probe = revolvedSolid(
        o,
        down,
        u,
        v,
        [
          [0, -1e-3],
          [r, -1e-3],
          [r, far],
          [0, far],
        ],
        "probe",
      );
      const [pmn, pmx] = probe.shape.boundingBox.bounds;
      const spans: [number, number][] = [];
      try {
        for (const b of candidates) {
          const [mn, mx] = b.shape.boundingBox.bounds;
          if (![0, 1, 2].every((k) => mn[k] <= pmx[k] + 1e-6 && mx[k] >= pmn[k] - 1e-6)) continue;
          const common = booleanRetrying("common", b, probe);
          const ex = new oc.TopExp_Explorer(
            common.shape.wrapped,
            oc.TopAbs_ShapeEnum.TopAbs_SOLID,
            oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
          );
          for (; ex.More(); ex.Next()) {
            const moved = castAndDelete(ex.Current().Moved(loc, false)) as Shape3D;
            const [lo, hi] = [moved.boundingBox.bounds[0][2], moved.boundingBox.bounds[1][2]];
            moved.delete();
            if (hi - lo > 1e-6) spans.push([lo - o0, hi - o0]);
          }
          ex.delete();
          common.shape.delete();
        }
      } finally {
        probe.shape.delete();
      }
      spans.sort((a, b) => a[0] - b[0]);
      if (!spans.length)
        throw new Error(
          `hole: up to next — nothing lies ahead of target ${i + 1} to drill through. Try Flip, or another extent.`,
        );
      // The first stretch, carried on through parts that touch it.
      let exit = spans[0][1];
      let k = 1;
      while (k < spans.length && spans[k][0] <= exit + 1e-3) exit = Math.max(exit, spans[k++][1]);
      const gap = k < spans.length ? spans[k][0] - exit : Infinity;
      depths.push(exit + Math.min(0.05, gap / 2));
    } finally {
      loc.delete();
      trsf.delete();
    }
  });
  if (upToNextCache.size > 500) upToNextCache.clear();
  upToNextCache.set(key, depths);
  return depths;
}
const upToNextCache = new Map<string, number[]>();

/** One hole's start and axes, in the world: where it starts, the way it
 *  drills (into its plane, or out with Flip), and its plane's u / v. */
interface HoleAxis {
  frame: ResolvedFrame;
  o: V3;
  down: V3;
  u: V3;
  v: V3;
}

function holeAxes(feature: Extract<ResolvedFeature, { type: "hole" }>): HoleAxis[] {
  const s = feature.flip ? 1 : -1;
  return feature.centers.map(([cu, cv], i) => {
    const frame = feature.frames?.[i] ?? feature.frame;
    const n = frame.normal;
    return {
      frame,
      o: framePoint(frame, cu, cv),
      down: [n[0] * s, n[1] * s, n[2] * s],
      u: frame.uAxis,
      v: frame.vAxis,
    };
  });
}

/** Hole cuts that took nothing, by cache key — so "every part it reaches"
 *  tests a part beside the holes once, not on every regen. Keys are content
 *  hashes, so a stale one is merely unused; the set is dropped when large. */
const holeMisses = new Set<string>();

function buildDressUpFeature(feature: Extract<ResolvedFeature, { type: "dressup" }>, ctx: BuildContext): void {
  const { bodies, previews, usedDressUps, warn } = ctx;
  // Chamfer/fillet modifies each target body in place, keeping its id. One
  // feature can dress several bodies (picks spanning parts); every target
  // carries its own edge names, because a name only means something on the
  // body it came from.
  for (let ti = 0; ti < feature.targets.length; ti++) {
    const spec = feature.targets[ti];
    const target = requireBody(bodies, spec.targetId);
    const beforeKey = target.key;
    // Reuse the cached result when this feature over this input has already
    // been solved. The canonical is cache-owned and never handed to the fold
    // (which consumes and deletes what it is given), so the fold gets a copy
    // — same discipline as buildCached.
    const dressKey = contentKey(feature, [`t${ti}`, beforeKey]);
    usedDressUps.add(dressKey);
    let res: NamedShape & { changedBox?: [Vec3, Vec3] };
    const hit = dressUpCache.get(dressKey);
    if (hit) {
      if (hit.warning) warn(hit.warning);
      res = { ...copyNamed(hit.result), changedBox: hit.result.changedBox };
    } else {
      // Capture whatever this build reports, so a cache hit can replay it.
      let raised: string | undefined;
      const record: Warn = (msg) => {
        raised = raised ? `${raised}; ${msg}` : msg;
        warn(msg);
      };
      res = dressUpNamed(
        feature.op,
        target,
        spec.edges,
        spec.edgeRefs,
        feature.size,
        feature.id,
        record,
        feature.angle,
        feature.flip,
        spec.faces,
        spec.faceRefs,
      );
      dressUpCache.set(dressKey, { result: { ...copyNamed(res), changedBox: res.changedBox }, warning: raised });
    }
    if (feature.previewDelta) {
      // The two halves of the change, as solids the UI can ghost: what the
      // bevel/round carves off (before − after) and what it fills in
      // (after − before). Computed from the SAME pair the fold already has,
      // so the preview can't disagree with the committed result. Each cut is
      // keyed off the pre-dress body key so an unchanged dialog re-uses the
      // cached tessellation instead of re-cutting on every keystroke.
      // Both bodies are first restricted to the region the operation
      // actually changed (`changedBox`). This is not an optimisation.
      // Differencing the FULL bodies differences two solids that share large
      // coincident faces everywhere the dress-up didn't reach, and OCCT
      // hangs a zero-thickness FLAP off the true result there: a
      // back-to-back pair of faces spanning the whole shared face, enclosing
      // no volume. It passes every volume and solid-count test (it belongs
      // to the one real solid) but it tessellates — and a zero-thickness
      // sheet drawn without depth testing paints that entire face.
      //
      // The clip has to come FIRST, on the operands. Trimming the finished
      // difference instead does not work: the flap makes that solid invalid,
      // and intersecting an invalid solid with a box just returns nothing.
      //
      // Clipping can't abolish the effect either, only confine it — wherever
      // a box wall passes through material common to both bodies it makes a
      // fresh coincident pair of its own. The margin is therefore
      // deliberately tiny: the box already contains the delta exactly, so
      // any flap the clip induces lies inside the delta's own footprint,
      // where it is indistinguishable from the delta. Growing the box "to be
      // safe" is precisely wrong — it drags the flap back out into open
      // space where it shows.
      const clipBox = res.changedBox ? boxFromBounds(res.changedBox, Math.max(feature.size * 0.05, 1e-6)) : null;
      const localize = (s: NamedShape) =>
        // Retried: a clip wall can run all but tangent to a round wall, and one
        // try then finds nothing in common.
        clipBox ? booleanRetrying("common", s, { shape: clipBox, names: new Map() }) : s;
      const before: NamedShape = { shape: target.shape, names: target.names };
      const beforeLocal = localize(before);
      const afterLocal = localize(res);
      const deltas: [string, NamedShape, NamedShape][] = [
        [DRESSUP_DELTA_IDS.removed(dressUpDeltaBase(feature.id, ti)), beforeLocal, afterLocal],
        [DRESSUP_DELTA_IDS.added(dressUpDeltaBase(feature.id, ti)), afterLocal, beforeLocal],
      ];
      for (const [id, base, tool] of deltas) {
        const cut = booleanNamed("cut", base, tool);
        // A convex edge yields only "removed", a concave one only "added" —
        // the other cut has no solid content and is dropped, not rendered.
        // The floor is a hundredth of `size` cubed — orders of magnitude
        // below any real bevel or round, and above the free-floating debris
        // a near-coincident boolean leaves behind: specks at the clip box's
        // corners, and the razor slivers thrown off when a dress-up blends a
        // FACETED cylinder into a true one, so that before and after differ
        // by a hair over the whole wall. (Those slivers only get dropped
        // when they come back as separate solids. Fused into the real delta
        // they survive, and can defeat the mesher outright — a dress-up that
        // spans two rings far apart on one faceted boss can still lose its
        // ghost that way. It degrades to no preview, never a wrong one.)
        const delta = solidsOnly(cut, feature.size ** 3 * 1e-2);
        cut.shape.delete();
        if (delta) previews.push({ id, key: contentKey(feature, [beforeKey, id]), preview: true, ...delta });
      }
      if (beforeLocal !== before) beforeLocal.shape.delete();
      if (afterLocal !== res) afterLocal.shape.delete();
      clipBox?.delete();
    }
    target.shape.delete();
    target.shape = res.shape;
    target.names = res.names;
    target.key = contentKey(feature, [`t${ti}`, target.key]);
  }
}

function buildShellFeature(feature: Extract<ResolvedFeature, { type: "shell" }>, ctx: BuildContext): void {
  const { bodies, warn, features } = ctx;
  // Hollow out the target body in place, keeping its id.
  const target = requireBody(bodies, feature.targetId);
  const res = shellNamed(
    target,
    feature.faces,
    feature.faceRefs,
    feature.thickness,
    warn,
    loftShellSource(target, features),
  );
  target.shape.delete();
  target.shape = res.shape;
  target.names = res.names;
  target.key = contentKey(feature, [target.key]);
}

function buildBooleanFeature(feature: Extract<ResolvedFeature, { type: "boolean" }>, ctx: BuildContext): void {
  const { bodies, used, keyOf } = ctx;
  // Combine 2+ existing bodies into one, consuming the operands and
  // keeping the result keyed by this feature's id. Names propagate through
  // the boolean history so the result's faces/edges stay referenceable.
  // CACHED by content key: OCCT booleans on complex solids are by far the
  // dominant regen cost (seconds each), so on unchanged operands we reuse a
  // cheap copy instead of recomputing the fuse/cut. The operands are still
  // built (cheaply) and consumed below; only the boolean itself is skipped.
  const operandKeys = feature.operands.map(keyOf);
  const key = contentKey(feature, operandKeys);
  // Unify inside the cached builder (so it runs only on a cache miss and the
  // merged result is what's stored) — no black seam where operands met.
  // ...except where a faceted body (a thread, a screw) took part: its
  // thousands of facets have no coplanar neighbours to merge, and the pass
  // over them was 1.4 s of a 2 s thread cut.
  const operandBodies = feature.operands.map((id) => requireBody(bodies, id));
  const faceted = operandBodies.some((b) => b.faceted);
  const result = buildCached(key, used, () => {
    const c = combineBodies(feature.op, feature.operands, bodies, feature.offset ?? 0);
    return faceted ? c : unifyBody(c);
  });
  // "Keep tools" consumes only the base: the tools stay in the running set,
  // under their own ids and at their modelled (un-offset) size.
  const operandSet = new Set(feature.keepTools ? feature.operands.slice(0, 1) : feature.operands);
  const remaining: Body[] = [];
  for (const b of bodies) {
    if (operandSet.has(b.id))
      b.shape.delete(); // operand consumed
    else remaining.push(b);
  }
  bodies.length = 0;
  bodies.push(...remaining, { id: feature.id, key, faceted, ...result });
}

function buildTransformFeature(feature: Extract<ResolvedFeature, { type: "transform" }>, ctx: BuildContext): void {
  const { bodies, warn } = ctx;
  const target = requireBody(bodies, feature.targetId);
  // The axis arrives baked unless it is a body EDGE, which only the B-rep
  // can answer — resolved here (by persistent name, with the dress-up
  // fingerprint fallback) and folded into the content key, so moving the
  // edge's own body re-runs this transform instead of serving a stale one.
  const depKeys = [target.key];
  let axis: { origin: V3; dir: V3 };
  if (feature.axisEdge) {
    const axBody = requireBody(bodies, feature.axisEdge.sourceId);
    depKeys.push(axBody.key);
    axis = edgeRevolveAxis(
      axBody,
      feature.axisEdge.edgeName,
      { mid: feature.axisEdge.mid, length: feature.axisEdge.length },
      warn,
    );
  } else {
    if (!feature.axisOrigin || !feature.axisDir) throw new Error("transform: missing rotation axis");
    axis = { origin: feature.axisOrigin, dir: feature.axisDir };
  }
  const key = contentKey(feature, depKeys);
  const res = transformNamed(target, feature, axis);
  if (feature.copy) {
    // Keep the original; add the transformed copy as a NEW body keyed by
    // this feature (transformNamed builds a fresh shape, never consuming
    // the target).
    bodies.push({ id: feature.id, key, faceted: target.faceted, ...res });
  } else {
    // Move the target in place, keeping its id and names.
    target.shape.delete();
    target.shape = res.shape;
    target.names = res.names;
    target.key = key;
  }
}

function buildMirrorFeature(feature: Extract<ResolvedFeature, { type: "mirror" }>, ctx: BuildContext): void {
  const { bodies } = ctx;
  // Reflect the target across the plane; keep the original, add the
  // mirrored body as a NEW body keyed by this feature.
  const src = requireBody(bodies, feature.targetId);
  const res = mirrorNamed(src, feature.origin, feature.normal, feature.id);
  bodies.push({ id: feature.id, key: contentKey(feature, [src.key]), faceted: src.faceted, ...res });
}

function buildPatternFeature(feature: Extract<ResolvedFeature, { type: "pattern" }>, ctx: BuildContext): void {
  const { bodies, used, warn } = ctx;
  // Repeat the target as rigid copies compounded into ONE new body keyed
  // by this feature; the seed body is kept (like mirror). A face axis
  // makes the result depend on that body's geometry, so fold its key in.
  const src = requireBody(bodies, feature.targetId);
  let axisOrigin = feature.axisOrigin as number[] | undefined;
  let axisDir = feature.axisDir as number[] | undefined;
  const depKeys = [src.key];
  if (feature.axisFace) {
    const axBody = requireBody(bodies, feature.axisFace.sourceId);
    depKeys.push(axBody.key);
    const line = facePatternAxis(
      axBody,
      feature.axisFace.faceName,
      feature.axisFace.center,
      feature.axisFace.normal,
      warn,
    );
    axisOrigin = line.origin;
    axisDir = line.dir;
  }
  const key = contentKey(feature, depKeys);
  const res = buildCached(key, used, () => patternNamed(src, feature, axisOrigin, axisDir));
  bodies.push({ id: feature.id, key, faceted: src.faceted, ...res });
}

function buildRevolveFeature(feature: Extract<ResolvedFeature, { type: "revolve" }>, ctx: BuildContext): void {
  const { bodies, used, keyOf, warn } = ctx;
  const profile = feature.profile;
  // The profile is either a baked sketch region or a PLANAR body face. Both
  // reduce to one face + the plane it lies in (`frame`): the face is what
  // gets spun, the frame is what a plane/face axis is intersected with.
  let sideName: ((edge: Edge) => string | undefined) | undefined;
  let profileFace: Face;
  let frame: ResolvedFrame;
  if (profile.kind === "sketchRegion") {
    if (profile.outline.length < 3) throw new Error("revolve: profile needs at least 3 points");
    frame = profile.frame;
    profileFace = regionFace(profile, planeOf(frame));
    sideName = profile.curves ? exactEdgeNamer(profile) : undefined;
  } else if (profile.kind === "bodyFace") {
    const r = bodyProfileFace(
      requireBody(bodies, profile.sourceId),
      profile.faceName,
      profile.center,
      profile.normal,
      warn,
      "revolve profile face",
    );
    // A curved face has no single plane, so there'd be nothing to spin
    // (and no plane for a plane/face axis to meet) — rejected up front
    // rather than producing a self-intersecting solid.
    if (r.face.geomType !== "PLANE") {
      throw new Error(
        "revolve: profile face must be planar — a curved face (cylinder, sphere, fillet) has no plane to spin",
      );
    }
    const bp = bodyProfile(r.face, r.normal);
    profileFace = bp.face;
    sideName = bp.sideName;
    frame = planarFaceFrame(r.face.center.toTuple() as V3, r.normal.toTuple() as V3);
  } else {
    throw new Error("revolve: profile must be a sketch region or a planar body face");
  }
  // A body-face axis is resolved here (needs the built body + profile
  // plane), as is a plane axis whose profile is a body face (the document
  // layer had no profile plane to intersect it with). A sketch-line axis —
  // and a plane axis on a sketch-region profile — arrive pre-baked.
  let axisOrigin = feature.axisOrigin;
  let axisDir = feature.axisDir;
  if (feature.axisFace) {
    const axBody = requireBody(bodies, feature.axisFace.sourceId);
    const line = faceRevolveAxis(
      axBody,
      feature.axisFace.faceName,
      feature.axisFace.center,
      frame,
      feature.axisFace.normal,
      warn,
    );
    axisOrigin = line.origin;
    axisDir = line.dir;
  } else if (feature.axisEdge) {
    const axBody = requireBody(bodies, feature.axisEdge.sourceId);
    const line = edgeRevolveAxis(
      axBody,
      feature.axisEdge.edgeName,
      { mid: feature.axisEdge.mid, length: feature.axisEdge.length },
      warn,
    );
    axisOrigin = line.origin;
    axisDir = line.dir;
  } else if (feature.axisPlane) {
    const line = intersectPlanes(feature.axisPlane.origin, feature.axisPlane.normal, frame.origin, frame.normal);
    if (!line) throw new Error("revolve: axis plane is parallel to the profile plane (no intersection line)");
    axisOrigin = line.origin;
    axisDir = line.dir;
  }
  if (!axisOrigin || !axisDir) throw new Error("revolve: missing axis");
  const ao = axisOrigin,
    ad = axisDir;
  // A body-face profile or axis makes the result depend on that body's
  // geometry, so fold its key in; baked profiles/axes are fully captured by
  // the feature itself.
  const sourceKeys = [
    ...(profile.kind === "bodyFace" ? [keyOf(profile.sourceId)] : []),
    ...(feature.axisFace ? [keyOf(feature.axisFace.sourceId)] : []),
    ...(feature.axisEdge ? [keyOf(feature.axisEdge.sourceId)] : []),
  ];
  const key = sourceKeys.length ? contentKey(feature, sourceKeys) : builderKey(feature);
  const face = profileFace;
  const built = buildCached(key, used, () =>
    revolveFromFace(face, ao, ad, (feature.angle * Math.PI) / 180, feature.symmetric, feature.id, sideName),
  );
  bodies.push({ id: feature.id, key, ...built });
}

function buildSweepFeature(feature: Extract<ResolvedFeature, { type: "sweep" }>, ctx: BuildContext): void {
  const { bodies, used } = ctx;
  if (feature.profile.kind !== "sketchRegion") throw new Error("sweep: profile must be a sketch region");
  const swProfile = feature.profile; // narrowed; used inside the build closure
  const path = feature.path;
  const key = builderKey(feature);
  bodies.push({ id: feature.id, key, ...buildCached(key, used, () => sweepBody(swProfile, path, feature.id)) });
}

function buildLoftFeature(feature: Extract<ResolvedFeature, { type: "loft" }>, ctx: BuildContext): void {
  const { bodies, used } = ctx;
  const regions = feature.profiles.filter((p) => p.kind === "sketchRegion");
  if (regions.length < 2) throw new Error("loft: needs at least 2 sketch-region sections");
  const key = builderKey(feature);
  bodies.push({
    id: feature.id,
    key,
    ...buildCached(key, used, () =>
      loftBody(regions as Extract<ResolvedProfile, { kind: "sketchRegion" }>[], feature.id),
    ),
  });
}

function buildBodies(
  features: ResolvedFeature[],
  used: Set<string> = new Set(),
  usedDressUps: Set<string> = new Set(),
  onStep?: (step: RegenStep) => void,
): {
  bodies: Body[];
  previews: Body[];
  failures: RegenFeatureResult[];
  timings: FeatureTiming[];
  warnings: Record<string, string>;
} {
  legacy = legacyNamesOf(features);
  const bodies: Body[] = [];
  // Display-only bodies (currently just dress-up deltas). Deliberately kept OUT
  // of `bodies` so nothing that scans the running set — an "up to next" extrude,
  // a boolean's operand lookup — can ever see them; the caller meshes them
  // alongside the real bodies and is responsible for deleting them.
  const previews: Body[] = [];
  const failures: RegenFeatureResult[] = [];
  const timings: FeatureTiming[] = [];
  // Non-fatal notices per feature id (references re-matched / partially lost),
  // surfaced in the timeline so a fragile reference is visible, not silent.
  const warnings: Record<string, string> = {};
  // Current content key of the body under a given id (read before mutations).
  const keyOf = (id: string): string => bodies.find((b) => b.id === id)?.key ?? id;
  // Body keys already known to hold exactly one solid — see splitPartsPass.
  const singleSolid = new Set<string>();

  for (const [index, feature] of features.entries()) {
    onStep?.({ phase: "build", index, total: features.length, featureId: feature.id });
    const t0 = performance.now();
    const warn: Warn = (msg) => {
      warnings[feature.id] = warnings[feature.id] ? `${warnings[feature.id]}; ${msg}` : msg;
    };
    const ctx: BuildContext = { bodies, previews, used, usedDressUps, keyOf, warn, features };
    try {
      switch (feature.type) {
        case "primitive":
          buildPrimitiveFeature(feature, ctx);
          break;
        case "import":
          buildImportFeature(feature, ctx);
          break;
        case "extrude":
          buildExtrudeFeature(feature, ctx);
          break;
        case "dressup":
          buildDressUpFeature(feature, ctx);
          break;
        case "shell":
          buildShellFeature(feature, ctx);
          break;
        case "boolean":
          buildBooleanFeature(feature, ctx);
          break;
        case "transform":
          buildTransformFeature(feature, ctx);
          break;
        case "mirror":
          buildMirrorFeature(feature, ctx);
          break;
        case "pattern":
          buildPatternFeature(feature, ctx);
          break;
        case "revolve":
          buildRevolveFeature(feature, ctx);
          break;
        case "sweep":
          buildSweepFeature(feature, ctx);
          break;
        case "loft":
          buildLoftFeature(feature, ctx);
          break;
        case "hole":
          buildHoleFeature(feature, ctx);
          break;
        case "screw":
          buildScrewFeature(feature, ctx);
          break;
        case "wormGear":
          buildWormGearFeature(feature, ctx);
          break;
        case "thread":
          buildThreadFeature(feature, ctx);
          break;
        case "deletePart":
          buildDeletePart(feature, ctx);
          break;
        // Every member of ResolvedFeature is handled above, and the compiler
        // enforces that: this is the dispatch whose failure mode was invisible
        // (a missing case built no geometry and raised nothing), and the one
        // place a new feature kind MUST be wired up.
        default:
          assertNever(feature, "feature type");
      }
    } catch (err) {
      failures.push({ id: feature.id, ok: false, error: errorMessage(err) });
    }
    splitPartsPass(bodies, singleSolid);
    timings.push({ id: feature.id, type: feature.type, ms: performance.now() - t0 });
  }
  return { bodies, previews, failures, timings, warnings };
}

/** Numbers in a mesh above which it travels as typed arrays. A small mesh's
 *  number[] clones across the worker boundary instantly; a big one — a
 *  modelled thread is a few hundred thousand numbers — was cloned element by
 *  element twice per regen and then AGAIN by every autosave's IndexedDB write,
 *  which for a handful of threaded screws froze the page for over a second
 *  after each edit. Typed arrays clone as a memcpy. */
const PACK_MESH_ABOVE = 30_000;

function packLargeMesh(m: { faces: MeshedFaces; edges: MeshedEdges }): { faces: MeshedFaces; edges: MeshedEdges } {
  const { faces, edges } = m;
  const size = faces.vertices.length + faces.triangles.length + (faces.normals?.length ?? 0) + edges.lines.length;
  if (size <= PACK_MESH_ABOVE) return m;
  const f32 = (a: FloatBuffer) => (a instanceof Float32Array ? a : new Float32Array(a));
  return {
    faces: {
      ...faces,
      vertices: f32(faces.vertices),
      triangles: faces.triangles instanceof Uint32Array ? faces.triangles : new Uint32Array(faces.triangles),
      ...(faces.normals ? { normals: f32(faces.normals) } : {}),
    },
    edges: { ...edges, lines: f32(edges.lines) },
  };
}

/** A body's tessellation, with its faces' and edges' names, surfaces and
 *  clusters attached (skipped for a display-only preview body). */
function meshBody(
  b: Body,
  onMeshProgress?: (featureId: string, done: number, total: number) => void,
): { faces: MeshedFaces; edges: MeshedEdges } {
  // Huge bodies (large imported assemblies) mesh per-face so peak memory
  // stays bounded — replicad's whole-shape mesh holds every triangulation at
  // once and exhausts the heap. Normal bodies use the faster one-shot path.
  let faces: MeshedFaces, edges: MeshedEdges;
  // The face/edge adjacency walk, shared by the crease test and the
  // logical-surface clustering below so they can't disagree — and so the
  // walk (an OCCT adaptor per face, another per curved face's edge) is
  // paid for once per body rather than twice.
  let walked: FaceEdgeAdjacency | undefined;
  if (b.names.size > PER_FACE_MESH_THRESHOLD) {
    // Large imported assembly: mesh per-face so peak memory stays bounded
    // (replicad's whole-shape mesh holds every triangulation at once and
    // exhausts the heap). Produce typed arrays — this mesh is millions of
    // triangles and re-transfers to the main thread every regen, so the
    // ArrayBuffer copy (vs per-number structured clone) is a big win here.
    faces = meshFaceByFace(b.shape, referenceMeshOpts(b.shape), (done, total) => onMeshProgress?.(b.id, done, total));
    edges = { lines: [], edgeGroups: [] }; // edges omitted for a reference body
  } else {
    // Normal body: replicad's one-shot mesh (number[]); a big one is
    // repacked into typed arrays below.
    faces = meshSmoothly(b.shape);
    edges = meshEdgesOf(b.shape, MESH_OPTS);
    // Recover any face the one-shot mesh silently dropped, before anything
    // downstream reads the buffers. Runs after meshEdges, which wants the
    // triangulation the whole-shape pass left on the shape. Both outcomes
    // are logged with stable prefixes: a hole in a solid is invisible in
    // any other telemetry, and the verification harness asserts on these.
    const { recovered, lost } = patchMissingFaces(b.shape, faces);
    if (recovered) console.warn(`mesh: recovered ${recovered} dropped face(s) on ${b.id}`);
    if (lost) console.warn(`mesh: UNMESHED ${lost} face(s) on ${b.id} — the body will render with holes`);
    // Display-only smoothing: faceted curved bodies (cylinder/revolve/
    // extruded circle) are genuinely polygonal, so shade their walls smooth
    // and drop the facet seam edges — they READ as round while the kernel
    // keeps booleaning the facets. Sharp features (creases above the
    // threshold) are preserved. Geometry the kernel sees is untouched.
    // Skipped for preview bodies: it walks each edge's adjacent faces with
    // OCCT adaptors, which throws on the slivers a dress-up delta carries,
    // and a translucent ghost gains nothing from smooth shading anyway.
    if (!b.preview) {
      smoothMeshNormals(faces);
      // A face the crease test can't get a normal for drops out of the
      // adjacency walk, and every seam around it is then drawn as a hard
      // crease — a black line down an otherwise smooth wall. Reported for
      // the same reason as a hole: otherwise it's silent.
      const nstats: FaceNormalStats = { fallback: 0, unknown: 0 };
      walked = faceEdgeAdjacency(b.shape, nstats);
      edges = filterSmoothEdges(edges, smoothEdgeHashes(b.shape, nstats, walked));
      if (nstats.fallback) console.warn(`mesh: ${nstats.fallback} face normal(s) via boundary fallback on ${b.id}`);
      if (nstats.unknown)
        console.warn(`mesh: NORMALLESS ${nstats.unknown} face(s) on ${b.id} — their seams draw as creases`);
    }
  }
  // Attach each face's / edge's persistent name (matched by build-local hash)
  // so the app carries stable references across rebuilds. All of it is
  // skipped for a preview body: nothing can reference or pick one, and
  // these passes walk every face with OCCT adaptors — which a dress-up
  // delta, full of slivers where two nearly-identical solids were
  // differenced, is very good at making throw.
  if (faces.faceGroups && !b.preview) {
    // Surface classification walks every face with an OCCT adaptor, so skip
    // it for huge reference bodies (the per-face mesh path) — they're
    // reference-only, and the pass would cost more than it's worth.
    const surfaces = b.names.size > PER_FACE_MESH_THRESHOLD ? null : faceSurfacesFrom(b.shape);
    // Logical-surface clustering (whole-cylinder selection). Skipped for huge
    // reference bodies alongside surface classification — same O(faces) walk.
    const clusters = b.names.size > PER_FACE_MESH_THRESHOLD ? null : faceClustersFrom(b.shape, walked);
    faces.faceGroups = faces.faceGroups.map((g) => ({
      ...g,
      name: b.names.get(g.faceId),
      surface: surfaces?.get(g.faceId),
      clusterId: clusters?.get(g.faceId),
    }));
  }
  if (edges.edgeGroups && !b.preview) {
    const edgeNames = edgeNamesFrom(b.shape, b.names);
    // Chain tangent-continuous chords (whole-circle edge selection); skipped
    // for huge reference bodies alongside the surface/cluster passes.
    const chains = b.names.size > PER_FACE_MESH_THRESHOLD ? null : edgeChainsFrom(b.shape);
    edges.edgeGroups = edges.edgeGroups.map((g) => ({
      ...g,
      name: edgeNames.get(g.edgeId),
      chainId: chains?.get(g.edgeId),
    }));
  }
  return { faces, edges };
}

/** The ids of a shape's faces, and of its edges (first seen, face by face),
 *  in explorer order. */
function topoOrder(shape: Shape3D): { faceIds: number[]; edgeIds: number[] } {
  const faceIds: number[] = [];
  const edgeIds: number[] = [];
  const seen = new Set<number>();
  for (const f of shape.faces) {
    faceIds.push(f.hashCode);
    for (const e of f.edges) {
      const h = e.hashCode;
      if (!seen.has(h)) {
        seen.add(h);
        edgeIds.push(h);
      }
    }
  }
  return { faceIds, edgeIds };
}

/** A screw's mesh as its cached screw's, moved: points and normals carried
 *  by the same rigid motion as the shape (see placedNamed), every face and
 *  edge id swapped for the copy's own (same explorer order), and every name
 *  re-prefixed from the template's to this screw's. */
function copiedMesh(b: Body, at: NonNullable<Body["meshCopy"]>): { faces: MeshedFaces; edges: MeshedEdges } {
  let t = screwTemplateMeshes.get(at.templateKey);
  const template = screwTemplates.get(at.templateKey);
  if (!t) {
    if (!template) return meshBody(b);
    const m = meshBody({ ...template, id: SCREW_TEMPLATE_ID, key: at.templateKey });
    t = { ...m, ...topoOrder(template.shape) };
    screwTemplateMeshes.set(at.templateKey, t);
  }
  const own = topoOrder(b.shape);
  if (own.faceIds.length !== t.faceIds.length || own.edgeIds.length !== t.edgeIds.length) return meshBody(b);
  const faceId = new Map(t.faceIds.map((h, i) => [h, own.faceIds[i]]));
  const edgeId = new Map(t.edgeIds.map((h, i) => [h, own.edgeIds[i]]));
  const rename = (n: string | undefined) => n?.split(`${SCREW_TEMPLATE_ID}/`).join(`${at.prefix}/`);
  // Template (x, y, z) → o + x·u + (−y)·(down×u) + (−z)·down: meshSolid laid
  // the template out with u = +X, down = −Z, so down×u = −Y.
  const e2 = vcross(at.down, at.u);
  const move = (src: ArrayLike<number>, o: V3 | null) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) {
      const x = src[i];
      const y = -src[i + 1];
      const z = -src[i + 2];
      for (let k = 0; k < 3; k++) out[i + k] = (o ? o[k] : 0) + x * at.u[k] + y * e2[k] + z * at.down[k];
    }
    return out;
  };
  return {
    faces: {
      vertices: move(t.faces.vertices, at.o),
      triangles: t.faces.triangles,
      ...(t.faces.normals ? { normals: move(t.faces.normals, null) } : {}),
      ...(t.faces.faceGroups
        ? {
            faceGroups: t.faces.faceGroups.map((g) => {
              const id = faceId.get(g.faceId) ?? g.faceId;
              return {
                ...g,
                faceId: id,
                name: b.names.get(id) ?? rename(g.name),
                ...(g.clusterId !== undefined ? { clusterId: faceId.get(g.clusterId) ?? g.clusterId } : {}),
              };
            }),
          }
        : {}),
    },
    edges: {
      lines: move(t.edges.lines, at.o),
      ...(t.edges.edgeGroups
        ? {
            edgeGroups: t.edges.edgeGroups.map((g) => ({
              ...g,
              edgeId: edgeId.get(g.edgeId) ?? g.edgeId,
              name: rename(g.name),
              ...(g.chainId !== undefined ? { chainId: edgeId.get(g.chainId) ?? g.chainId } : {}),
            })),
          }
        : {}),
    },
  };
}

/** Bodies with more faces than this mesh per-face (see `meshFaceByFace`); below it,
 *  replicad's one-shot whole-shape mesh is faster. Large imported STEP assemblies
 *  (a populated PCB is ~80k faces) are the case this guards against. */
const PER_FACE_MESH_THRESHOLD = 5000;

/** Deflection (mm) for a large body's tessellation, scaled to its size so the
 *  triangle count stays bounded regardless of the model's absolute scale. */
function referenceMeshOpts(shape: Shape3D): { tolerance: number; angularTolerance: number } {
  let diag = 100;
  try {
    const bb = shape.boundingBox;
    diag = Math.hypot(bb.width, bb.height, bb.depth) || diag;
    bb.delete();
  } catch {
    /* fall back to the default diagonal */
  }
  // ~0.5% of the diagonal, clamped to a sane band. An imported assembly is a
  // reference body (you model an enclosure AROUND it, not on it), so it's tuned
  // coarse to keep the triangle count — and thus GPU load and per-regen transfer
  // — low. Raise the factor for lighter/faster, lower it for crisper curves.
  return { tolerance: clamp(diag * 0.005, 0.4, 5), angularTolerance: 0.6 };
}

/** Mesh a shape ONE FACE AT A TIME. replicad's `Shape.mesh()` runs `BRepMesh` over
 *  the whole compound, holding every face's triangulation simultaneously — which
 *  exhausts the (bounded) wasm heap on huge assemblies. Here each face is meshed,
 *  its triangles extracted, then `BRepTools.Clean`-ed to release the triangulation
 *  before the next, so peak memory stays at a single face. A per-face guard skips a
 *  pathological face rather than failing the whole import. Returns replicad's
 *  `MeshedFaces` shape (edges are omitted — a reference body doesn't need them). */
function meshFaceByFace(
  shape: Shape3D,
  opts: { tolerance: number; angularTolerance: number },
  onProgress?: (done: number, total: number) => void,
): MeshedFaces {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const vChunks: number[][] = [],
    nChunks: number[][] = [],
    tChunks: number[][] = [];
  const faceGroups: { start: number; count: number; faceId: number }[] = [];
  let nodeOffset = 0,
    triLen = 0,
    skipped = 0;
  const faces = shape.faces;
  const total = faces.length;
  faces.forEach((face, i) => {
    // Report progress periodically — posting from the worker doesn't block it, and
    // the main thread (idle during our synchronous mesh) can paint a status.
    if (onProgress && i % 2000 === 0) onProgress(i, total);
    try {
      const im = new oc.BRepMesh_IncrementalMesh(face.wrapped, opts.tolerance, false, opts.angularTolerance, false);
      im.delete();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tri = (face as any).triangulation(nodeOffset) as {
        vertices: number[];
        trianglesIndexes: number[];
        verticesNormals: number[];
      } | null;
      if (tri) {
        faceGroups.push({ start: triLen, count: tri.trianglesIndexes.length, faceId: face.hashCode });
        tChunks.push(tri.trianglesIndexes);
        triLen += tri.trianglesIndexes.length;
        vChunks.push(tri.vertices);
        nodeOffset += tri.vertices.length / 3;
        nChunks.push(tri.verticesNormals);
      }
      oc.BRepTools.Clean(face.wrapped, true); // free THIS face's triangulation
    } catch {
      skipped++; // a single un-meshable face shouldn't sink the whole body
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (face as any).delete?.();
  });
  onProgress?.(total, total);
  if (skipped) console.warn(`mesh: skipped ${skipped} un-meshable face(s) of ${faceGroups.length + skipped}`);
  // Concatenate the per-face chunks straight into typed arrays (fill, not `.flat()`
  // — ~4× faster at this scale, and the result transfers to the main thread as a
  // raw ArrayBuffer copy instead of a per-element structured clone).
  const fillF = (chunks: number[][]): Float32Array => {
    const out = new Float32Array(chunks.reduce((s, c) => s + c.length, 0));
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  };
  const triangles = new Uint32Array(triLen);
  {
    let o = 0;
    for (const c of tChunks) {
      triangles.set(c, o);
      o += c.length;
    }
  }
  return { triangles, vertices: fillF(vChunks), normals: fillF(nChunks), faceGroups };
}

/** How faces fared in an adjacency walk: how many needed the boundary fallback
 *  for their normal, and how many yielded none at all. A face with no normal is
 *  invisible to the crease test, so its seams get drawn as hard creases — worth
 *  reporting rather than swallowing. */
type FaceNormalStats = { fallback: number; unknown: number };

/** A face's outward normal. `normalAt(center)` is authoritative but throws on
 *  exactly the faces a boolean over tangent surfaces leaves behind — the centre
 *  of a trimmed face need not lie on it, and a face with inconsistent 2D curves
 *  can't be evaluated at all. Those faces then vanish from every adjacency walk
 *  that skips what it can't evaluate, and their seams get drawn as hard creases:
 *  a black line down an otherwise smooth wall. So fall back first to the
 *  surface's parametric middle (always ON the face's surface), then to Newell's
 *  normal over the boundary ring, which needs only the 3D edges. Null when even
 *  that is degenerate. */
function faceOutwardNormal(f: Face, stats?: FaceNormalStats): V3 | null {
  // A plane's normal is just its axis — no centre of mass to integrate and no
  // point to project, which is most of what the general route costs. Faceted
  // walls make planes the overwhelming majority (a modelled screw is
  // thousands of them).
  const planar = planeFaceNormal(f);
  if (planar) return planar;
  try {
    return vunit(f.normalAt(f.center).normalized().toTuple() as V3);
  } catch {
    /* fall through to the parametric middle */
  }
  // A CLOSED analytic face has its centre of mass OFF the surface — an analytic
  // revolve's cylinder is centred on its own axis — so projecting that centre
  // back onto the surface has no unique solution and `normalAt(center)` throws.
  // The parametric middle is always on the surface, and for such a face it is a
  // faithful sample (a cylinder's normal there is radial, ⟂ to its end caps).
  // Newell over the boundary of a closed face is NOT: its two rim circles are
  // opposed rings that nearly cancel, leaving an axis-aligned normal that reads
  // as tangent to one end cap — which hid that whole rim edge as a facet seam.
  try {
    return vunit(f.normalAt().normalized().toTuple() as V3);
  } catch {
    /* fall through to the boundary */
  }
  if (stats) stats.fallback++;
  try {
    const wires = f.wires;
    if (wires.length === 0) return null;
    const ring = chainWirePoints(wires[0].edges);
    if (ring.length < 3) return null;
    let nx = 0,
      ny = 0,
      nz = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i],
        q = ring[(i + 1) % ring.length];
      nx += (p[1] - q[1]) * (p[2] + q[2]);
      ny += (p[2] - q[2]) * (p[0] + q[0]);
      nz += (p[0] - q[0]) * (p[1] + q[1]);
    }
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12) return null;
    // Newell follows the wire's winding, which is the face's natural normal; a
    // REVERSED face points the other way.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const oc = getOC() as any;
    const flip = f.wrapped.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED;
    const s = (flip ? -1 : 1) / len;
    return [nx * s, ny * s, nz * s];
  } catch {
    if (stats) {
      stats.fallback--;
      stats.unknown++;
    }
    return null;
  }
}

/** A planar face's outward normal from its plane's axis (the adaptor applies
 *  the face's location), reversed with the face; null for any other surface. */
function planeFaceNormal(f: Face): V3 | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ad: any = null;
  try {
    ad = new oc.BRepAdaptor_Surface(f.wrapped, false);
    if (ad.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) return null;
    const pln = ad.Plane();
    const ax = pln.Axis();
    const d = ax.Direction();
    const s = f.wrapped.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED ? -1 : 1;
    const n: V3 = [d.X() * s, d.Y() * s, d.Z() * s];
    d.delete();
    ax.delete();
    pln.delete();
    return n;
  } catch {
    return null;
  } finally {
    ad?.delete();
  }
}

/** Ear-clip a simple 2D polygon into triangles (indices into `poly`). Assumes
 *  counter-clockwise winding and no holes — the caller arranges both. Skips ears
 *  that would be degenerate, and bails out rather than looping forever on input
 *  it can't reduce, returning whatever it managed. */
function earClip(poly: [number, number][]): [number, number, number][] {
  const n = poly.length;
  if (n < 3) return [];
  const idx = poly.map((_, i) => i);
  const cross = (o: number, a: number, b: number) =>
    (poly[a][0] - poly[o][0]) * (poly[b][1] - poly[o][1]) - (poly[a][1] - poly[o][1]) * (poly[b][0] - poly[o][0]);
  const inTriangle = (p: number, a: number, b: number, c: number) => {
    const d1 = cross(a, b, p),
      d2 = cross(b, c, p),
      d3 = cross(c, a, p);
    const neg = d1 < 0 || d2 < 0 || d3 < 0;
    const pos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(neg && pos);
  };
  const out: [number, number, number][] = [];
  let guard = n * n + 16;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const a = idx[(i + idx.length - 1) % idx.length],
        b = idx[i],
        c = idx[(i + 1) % idx.length];
      if (cross(a, b, c) <= 1e-12) continue; // reflex or collinear — not an ear
      let empty = true;
      for (const p of idx) {
        if (p === a || p === b || p === c) continue;
        if (inTriangle(p, a, b, c)) {
          empty = false;
          break;
        }
      }
      if (!empty) continue;
      out.push([a, b, c]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // not a simple polygon; keep what we have
  }
  if (idx.length === 3) out.push([idx[0], idx[1], idx[2]]);
  return out;
}

/** Tessellate a PLANAR face ourselves, from the 3D geometry of its boundary
 *  edges. The last resort for a face OCCT's mesher won't touch.
 *
 *  BRepMesh works in a face's parametric space, so a planar face whose 2D curves
 *  are inconsistent is unmeshable no matter the tolerance — and a boolean
 *  between exactly tangent surfaces (a block as wide as the cylinder it sits on,
 *  a semicircle extruded from a cylinder's own rim) produces precisely that.
 *  The 3D edges are perfectly good, though, so the boundary is chained into a
 *  ring, fitted to its own best-fit plane, and ear-clipped in 2D.
 *
 *  `snap` pulls each boundary point onto a vertex the rest of the mesh already
 *  has there, when one is close enough. That matters for more than tidiness: our
 *  own sampling of the boundary is finer than the mesher's, so an unsnapped patch
 *  meets its neighbours along a slightly different polyline — which shows up as a
 *  notch where the two disagree, and as a shading seam, because the pass that
 *  averages normals across a smooth surface matches vertices by exact position
 *  and so never blends the patch with the wall around it.
 *
 *  Single-wire faces only: a planar face with holes would need the rings bridged,
 *  and every case seen in practice here is a sliver with one boundary. Returns
 *  null if the face isn't planar, has holes, or the ring doesn't close. */
function triangulatePlanarFace(
  face: Face,
  nodeOffset: number,
  snap: (p: V3) => V3 = (p) => p,
): { vertices: number[]; trianglesIndexes: number[]; verticesNormals: number[] } | null {
  if (face.geomType !== "PLANE") return null;
  let wires: { edges: Edge[] }[];
  try {
    wires = face.wires;
  } catch {
    return null;
  }
  if (wires.length !== 1) return null;
  const chained = chainWirePoints(wires[0].edges).map(snap);
  // Snapping can land neighbouring samples on the same existing vertex; collapse
  // the duplicates or ear clipping sees zero-length edges.
  const ring: V3[] = [];
  for (const p of chained) {
    const last = ring[ring.length - 1];
    if (last && Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]) < 1e-9) continue;
    ring.push(p);
  }
  while (ring.length > 1) {
    const a = ring[0],
      b = ring[ring.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) >= 1e-9) break;
    ring.pop();
  }
  if (ring.length < 3) return null;

  const n = faceOutwardNormal(face);
  if (!n) return null; // degenerate: no area to draw

  // A 2D basis in the plane, u chosen against the world axis least aligned with
  // the normal so the cross product is well conditioned.
  const ax: V3 =
    Math.abs(n[0]) < Math.abs(n[1]) && Math.abs(n[0]) < Math.abs(n[2])
      ? [1, 0, 0]
      : Math.abs(n[1]) < Math.abs(n[2])
        ? [0, 1, 0]
        : [0, 0, 1];
  const u = vunit(vcross(ax, n));
  const v = vcross(n, u);
  const o = ring[0];
  const poly2d: [number, number][] = ring.map((p) => {
    const d: V3 = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
    return [vdot(d, u), vdot(d, v)];
  });
  // Ear clipping wants counter-clockwise input; the projection's winding follows
  // from the basis, so measure it rather than assume.
  let area2 = 0;
  for (let i = 0; i < poly2d.length; i++) {
    const a = poly2d[i],
      b = poly2d[(i + 1) % poly2d.length];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  const order = area2 >= 0 ? poly2d.map((_, i) => i) : poly2d.map((_, i) => poly2d.length - 1 - i);
  const tris = earClip(order.map((i) => poly2d[i]));
  if (tris.length === 0) return null;

  const vertices: number[] = [];
  const verticesNormals: number[] = [];
  for (const i of order) {
    vertices.push(ring[i][0], ring[i][1], ring[i][2]);
    verticesNormals.push(n[0], n[1], n[2]);
  }
  const trianglesIndexes: number[] = [];
  for (const [a, b, c] of tris) trianglesIndexes.push(a + nodeOffset, b + nodeOffset, c + nodeOffset);
  return { vertices, trianglesIndexes, verticesNormals };
}

/** A flat face narrower than this (mm) on average is a sliver: less than the
 *  mesh's own tolerance, so its two sides can't be told apart as drawn. */
const SLIVER_WIDTH = MESH_OPTS.tolerance;

/** The flat faces of a body too thin for the mesher (see sealSlivers). */
function sliversOf(shape: Shape3D): Sliver[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const out: Sliver[] = [];
  for (const face of shape.faces) {
    if (face.geomType !== "PLANE") continue;
    const props = new oc.GProp_GProps();
    oc.BRepGProp.SurfaceProperties(face.wrapped, props, false, false);
    const area = Math.abs(props.Mass());
    oc.BRepGProp.LinearProperties(face.wrapped, props, false, false);
    const around = props.Mass();
    props.delete();
    if (!(area < (SLIVER_WIDTH * around) / 2)) continue;
    const normal = faceOutwardNormal(face);
    if (!normal) continue;
    const outlines = face.wires.map(({ edges }) => ({
      // Both ends of each edge: which is the start doesn't follow the outline.
      corners: edges.flatMap((e) => [e.startPoint.toTuple() as V3, e.endPoint.toTuple() as V3]),
      between: edges.flatMap((e) => [0.25, 0.5, 0.75].map((at) => e.pointAt(at).toTuple() as V3)),
    }));
    out.push({ faceId: face.hashCode, outlines, normal });
  }
  return out;
}

/** A repaired copy of a face — pcurves rebuilt from the 3D edges, wires
 *  re-ordered and re-oriented — or null if the fix did nothing useful. OCCT's
 *  mesher works in the face's parametric space, so a face whose 2D curves are
 *  wrong (a boolean along coincident walls is the usual source) is unmeshable
 *  however fine the tolerance, while the 3D geometry it renders from is fine. */
function repairFace(face: Topo): Topo | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  try {
    const fix = new oc.ShapeFix_Face(face);
    fix.SetPrecision(1e-4);
    fix.FixAddPCurveMode = true;
    fix.FixOrientationMode = true;
    fix.Perform();
    const out = fix.Face();
    fix.delete();
    return out ?? null;
  } catch {
    return null;
  }
}

/** The triangulation stored on a face, in the same shape replicad's own
 *  `Face.triangulation()` returns, read straight from OCCT so it can be called
 *  on a bare TopoDS_Face (a repaired copy has no replicad wrapper). Vertices are
 *  transformed by the face's location; indices are offset by `nodeOffset` so
 *  they address a shared vertex buffer. Returns null when the face has none. */
function faceTriangulation(
  face: Topo,
  nodeOffset: number,
): { vertices: number[]; trianglesIndexes: number[]; verticesNormals: number[] } | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const loc = new oc.TopLoc_Location();
  const tri = oc.BRep_Tool.Triangulation(face, loc, 0);
  if (!tri) {
    loc.delete();
    return null;
  }
  const trsf = loc.Transformation();
  const nbNodes = tri.NbNodes();
  const nbTris = tri.NbTriangles();
  const vertices: number[] = [];
  const verticesNormals: number[] = [];
  for (let i = 1; i <= nbNodes; i++) {
    const p = tri.Node(i).Transformed(trsf);
    vertices.push(p.X(), p.Y(), p.Z());
  }
  // Normals come from the surface where OCCT computed them; otherwise fall back
  // to per-face flat shading, which smoothMeshNormals may refine later.
  let haveNormals = false;
  try {
    if (tri.HasNormals()) {
      for (let i = 1; i <= nbNodes; i++) {
        const n = tri.Normal(i).Transformed(trsf);
        verticesNormals.push(n.X(), n.Y(), n.Z());
      }
      haveNormals = true;
    }
  } catch {
    haveNormals = false;
  }
  if (!haveNormals) {
    // Planar faces are the case that lands here; a constant normal is exact.
    let n: V3 = [0, 0, 1];
    try {
      const props = new oc.BRepGProp_Face(face, false);
      const p = new oc.gp_Pnt();
      const vn = new oc.gp_Vec();
      props.Normal(0.5, 0.5, p, vn); // outward: already reversed with the face
      if (vn.Magnitude() > 1e-12) n = vunit([vn.X(), vn.Y(), vn.Z()]);
      vn.delete();
      p.delete();
      props.delete();
    } catch {
      /* keep the +Z fallback */
    }
    for (let i = 0; i < nbNodes; i++) verticesNormals.push(n[0], n[1], n[2]);
  }
  const reversed = face.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED;
  const trianglesIndexes: number[] = [];
  for (let i = 1; i <= nbTris; i++) {
    const t = tri.Triangle(i);
    const a = t.Value(1) - 1 + nodeOffset;
    const b = t.Value(2) - 1 + nodeOffset;
    const c = t.Value(3) - 1 + nodeOffset;
    // A reversed face's triangles wind the other way; emit them so the visible
    // side faces out, or the patch renders as a hole again under backface culling.
    if (reversed) trianglesIndexes.push(a, c, b);
    else trianglesIndexes.push(a, b, c);
  }
  loc.delete();
  return { vertices, trianglesIndexes, verticesNormals };
}

/** Re-mesh, one at a time, any face the whole-shape tessellation produced no
 *  triangles for, appending them to `meshed` in place. Returns how many were
 *  recovered.
 *
 *  OCCT's one-shot BRepMesh gives up on individual faces and says nothing about
 *  it — the shape is valid, the mesher just emits no triangulation for them. The
 *  renderer then draws a hole, and you can see through the solid. It shows up
 *  where a boolean has left slivers along coincident walls (extrude a semicircle
 *  from a cylinder's top and its curved wall lies exactly on the cylinder's) and
 *  a later chamfer re-trims them into shapes the mesher won't take.
 *
 *  Three escalating attempts per face, cheapest first. Meshing it alone often
 *  works, because the tolerances no longer have to suit every face at once, and
 *  tightening them helps again after that — the tolerance only ever goes finer,
 *  so a recovered face is never coarser than the rest of the body. Failing that,
 *  ShapeFix rebuilds the face's 2D curves, which is what's actually broken when a
 *  boolean ran along exactly tangent surfaces. And when even a repaired face is
 *  refused, a planar one is tessellated directly from the 3D geometry of its
 *  boundary, bypassing BRepMesh and its parametric space altogether.
 *
 *  Faces that survive all of that are left out, as before: a hole is bad, but it
 *  beats failing the whole body over one sliver. The caller logs either way. */
function patchMissingFaces(shape: Shape3D, meshed: MeshedFaces): { recovered: number; lost: number } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  // Only the one-shot path is patchable: it yields growable number[]s, and it's
  // the only one that hides a failure (meshFaceByFace already reports skips).
  if (!meshed.faceGroups || !Array.isArray(meshed.vertices) || !Array.isArray(meshed.triangles)) {
    return { recovered: 0, lost: 0 };
  }
  // Hair-thin faces first: strips made of their neighbours' points, which
  // nothing below could match (see sealSlivers). It replaces the mesh's arrays.
  const sealed = sealSlivers(meshed as SliverMesh, sliversOf(shape));
  const faceGroups = meshed.faceGroups;
  const drawn = new Set(faceGroups.map((g) => g.faceId));
  const missing = shape.faces.filter((f) => !drawn.has(f.hashCode) && !sealed.has(f.hashCode));
  if (missing.length === 0) return { recovered: 0, lost: 0 };

  const vertices = meshed.vertices;
  const triangles = meshed.triangles;
  const normals = Array.isArray(meshed.normals) ? meshed.normals : null;

  // A hash grid over the vertices the mesher DID produce, so a hand-tessellated
  // patch can land its boundary exactly on the points its neighbours already use
  // (see triangulatePlanarFace). Built once from the pre-patch buffer; patches
  // don't snap to each other, which keeps the result independent of face order.
  const CELL = 0.2,
    SNAP = 0.05; // mm: grid pitch, and the radius to snap within
  const grid = new Map<string, number[]>();
  const cellKey = (x: number, y: number, z: number) =>
    `${Math.floor(x / CELL)},${Math.floor(y / CELL)},${Math.floor(z / CELL)}`;
  for (let i = 0; i < vertices.length; i += 3) {
    const k = cellKey(vertices[i], vertices[i + 1], vertices[i + 2]);
    const arr = grid.get(k);
    if (arr) arr.push(i);
    else grid.set(k, [i]);
  }
  const snap = (p: V3): V3 => {
    let best = -1,
      bestD = SNAP * SNAP;
    const cx = Math.floor(p[0] / CELL),
      cy = Math.floor(p[1] / CELL),
      cz = Math.floor(p[2] / CELL);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          for (const i of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
            const d = (vertices[i] - p[0]) ** 2 + (vertices[i + 1] - p[1]) ** 2 + (vertices[i + 2] - p[2]) ** 2;
            if (d < bestD) {
              bestD = d;
              best = i;
            }
          }
        }
    return best < 0 ? p : [vertices[best], vertices[best + 1], vertices[best + 2]];
  };

  type Tri = { vertices: number[]; trianglesIndexes: number[]; verticesNormals: number[] };
  const append = (face: Face, tri: Tri) => {
    faceGroups.push({ start: triangles.length, count: tri.trianglesIndexes.length, faceId: face.hashCode });
    for (const t of tri.trianglesIndexes) triangles.push(t);
    for (const v of tri.vertices) vertices.push(v);
    // A body meshed without normals shades flat from geometry; don't invent a
    // partial normal buffer for it, which would shade the patch differently.
    if (normals) for (const n of tri.verticesNormals) normals.push(n);
  };

  let patched = 0;
  for (const face of missing) {
    // Each attempt is a (shape to mesh, tolerance scale) pair, cheapest first.
    // Meshing the face alone often succeeds where the whole-body pass didn't,
    // because the tolerances no longer have to suit every face at once; a finer
    // tolerance helps again after that. Then ShapeFix, which rebuilds the 2D
    // curves that are the actual defect after a boolean along tangent surfaces.
    const attempts: { shape: Topo; scale: number }[] = [];
    for (const scale of [1, 0.25, 0.05]) attempts.push({ shape: face.wrapped, scale });
    const repaired = repairFace(face.wrapped);
    if (repaired) for (const scale of [1, 0.25]) attempts.push({ shape: repaired, scale });

    let done = false;
    for (const { shape: target, scale } of attempts) {
      let tri: Tri | null = null;
      try {
        // Drop whatever the failed whole-shape pass left on this face first, or
        // IncrementalMesh considers it already meshed and does nothing.
        oc.BRepTools.Clean(target, true);
        const im = new oc.BRepMesh_IncrementalMesh(
          target,
          MESH_OPTS.tolerance * scale,
          false,
          MESH_OPTS.angularTolerance * scale,
          false,
        );
        im.delete();
        // Indices come back already offset by the node count we pass, so the
        // face's triangles address our combined vertex buffer directly.
        tri = faceTriangulation(target, vertices.length / 3);
      } catch {
        tri = null; // this attempt failed; try the next
      }
      if (!tri || tri.trianglesIndexes.length === 0) continue;
      append(face, tri);
      done = true;
      break;
    }
    // Last resort: OCCT won't take this face at any tolerance, repaired or not.
    // Tessellate it ourselves from the 3D boundary, bypassing BRepMesh entirely.
    if (!done) {
      try {
        const tri = triangulatePlanarFace(face, vertices.length / 3, snap);
        if (tri && tri.trianglesIndexes.length > 0) {
          append(face, tri);
          done = true;
        }
      } catch {
        /* nothing left to try; the caller reports it */
      }
    }
    if (done) patched++;
  }
  return { recovered: patched, lost: missing.length - patched };
}

// Two faces meeting below this angle read as one smooth surface: their shared
// edge is a facet seam (or a tangent fillet blend), not a real crease. Used to
// smooth shading + hide seam edges so faceted curved bodies (cylinder/revolve/
// extruded circle) DISPLAY as round while the kernel still booleans the facets.
const CREASE_DOT = Math.cos((22 * Math.PI) / 180);

/** A curved face's outward normal WHERE IT MEETS `e`: the face's own 2D curve
 *  for that edge, sampled mid-span, evaluated on `props` (a BRepGProp_Face
 *  loaded with the face, which orients the normal outward). Null when the edge
 *  carries no such curve on this face. */
function faceNormalAtEdge(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  props: any,
  f: Face,
  e: Edge,
): V3 | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let c2d: any = null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    uv: any = null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    p: any = null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vn: any = null;
  try {
    c2d = new oc.BRepAdaptor_Curve2d(e.wrapped, f.wrapped);
    const t = 0.5 * (c2d.FirstParameter() + c2d.LastParameter());
    if (!Number.isFinite(t)) return null;
    uv = c2d.Value(t);
    p = new oc.gp_Pnt();
    vn = new oc.gp_Vec();
    props.Normal(uv.X(), uv.Y(), p, vn);
    const n: V3 = [vn.X(), vn.Y(), vn.Z()];
    return Math.hypot(n[0], n[1], n[2]) > 1e-12 ? vunit(n) : null;
  } catch {
    return null;
  } finally {
    vn?.delete();
    p?.delete();
    uv?.delete();
    c2d?.delete();
  }
}

/** One side of an edge: the face meeting it, and that face's outward normal
 *  THERE (not at the face's centre — see faceEdgeAdjacency). */
type EdgeSide = { h: number; n: V3 };

/** The (≤2) faces meeting along each edge with their outward normals there,
 *  plus every periodic SEAM and the hash of every face walked. The shared input
 *  to both the crease test (smoothEdgeHashes) and the logical-surface clustering
 *  (faceClustersFrom), so the two always agree.
 *
 *  The normals are sampled ON each edge because a CURVED face has no single
 *  normal to speak for it. Sampling one — a cylinder's, at its parametric middle
 *  — and comparing that with each neighbour around a ring puts the junction
 *  inside the crease angle for the arc facing that sample and outside it for the
 *  rest: extruding a cylinder's cap left an arc of the join drawn and the rest
 *  hidden, on a wall that is tangent the whole way round. A PLANE is exempt: its
 *  normal is the same everywhere, so its centre normal is already exact. */
function faceEdgeAdjacency(
  shape: Shape3D,
  stats?: FaceNormalStats,
): { adj: Map<number, EdgeSide[]>; seams: Set<number>; faceHashes: number[] } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const adj = new Map<number, EdgeSide[]>();
  const seams = new Set<number>();
  const faceHashes: number[] = [];
  for (const f of shape.faces) {
    const fh = f.hashCode;
    faceHashes.push(fh);
    const centre = faceOutwardNormal(f, stats);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let props: any = null;
    if (f.geomType !== "PLANE") {
      try {
        props = new oc.BRepGProp_Face(f.wrapped, false);
      } catch {
        props = null; // fall back to the face's centre normal below
      }
    }
    for (const e of f.edges) {
      // A seam is where a periodic surface wraps round and meets itself: an
      // analytic revolve's cylinder, a sphere, a cylindrical hole. It is ONE
      // face on both sides, so the crease test can never see two normals for it
      // (the topology explorer yields each edge once) and it drew as a hard line
      // down an otherwise seamless wall — an "extra edge" back where the revolve
      // started. The surface is continuous through it by construction, and
      // nothing can reference it: an edge is only named when BOTH its faces are.
      try {
        if (oc.BRep_Tool.IsClosed(e.wrapped, f.wrapped)) seams.add(e.hashCode);
      } catch {
        /* not a seam (or no curve on the face to ask about) */
      }
      const n = (props ? faceNormalAtEdge(props, f, e) : null) ?? centre;
      if (!n) continue;
      const arr = adj.get(e.hashCode);
      if (arr) arr.push({ h: fh, n });
      else adj.set(e.hashCode, [{ h: fh, n }]);
    }
    props?.delete();
  }
  return { adj, seams, faceHashes };
}

type FaceEdgeAdjacency = ReturnType<typeof faceEdgeAdjacency>;

/** Edge hashCodes whose two adjacent faces meet below the crease angle (a facet
 *  seam / tangent blend) — plus every periodic seam. */
function smoothEdgeHashes(shape: Shape3D, stats?: FaceNormalStats, walked?: FaceEdgeAdjacency): Set<number> {
  const { adj, seams } = walked ?? faceEdgeAdjacency(shape, stats);
  const smooth = new Set<number>(seams);
  for (const [h, fs] of adj) {
    if (fs.length === 2 && vdot(fs[0].n, fs[1].n) > CREASE_DOT) smooth.add(h);
  }
  return smooth;
}

/** Group faces into LOGICAL surfaces: the connected components of the face graph
 *  whose edges are the "smooth" (sub-crease) seams — i.e. all the flat facets of
 *  one faceted cylinder/revolve/extruded-circle, plus any tangent fillet blend,
 *  collapse into a single cluster, while a box's six faces each stay a singleton.
 *  Returns faceHash -> a stable representative faceHash for its cluster. Same
 *  crease test + adjacency walk as smoothEdgeHashes, so clusters == exactly the
 *  regions the display already shades as one smooth surface. */
function faceClustersFrom(shape: Shape3D, walked?: FaceEdgeAdjacency): Map<number, number> {
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    while (parent.get(x) !== r) {
      const nx = parent.get(x)!;
      parent.set(x, r);
      x = nx;
    }
    return r;
  };
  const union = (a: number, b: number) => {
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const { adj, faceHashes } = walked ?? faceEdgeAdjacency(shape);
  for (const fh of faceHashes) if (!parent.has(fh)) parent.set(fh, fh);
  for (const fs of adj.values()) {
    if (fs.length === 2 && vdot(fs[0].n, fs[1].n) > CREASE_DOT) union(fs[0].h, fs[1].h);
  }
  const out = new Map<number, number>();
  for (const h of parent.keys()) out.set(h, find(h));
  return out;
}

// Two straight segments meeting below this turn angle read as one smooth curve —
// the chords of a faceted circle/arc (a 96-gon turns 3.75°/segment). A real corner
// (box rim = 90°, chamfer = 45°) stays a separate edge.
const CHAIN_DOT = Math.cos((35 * Math.PI) / 180);

/** Group edges into LOGICAL curves: the tangent-continuous chains of straight
 *  segments that approximate one smooth circle/arc (a faceted cylinder's N rim
 *  chords), so a click on any chord selects the whole ring. Returns edgeHash -> a
 *  representative edgeHash for its chain; a sharp-cornered edge is a singleton.
 *  Two edges chain when, at a shared vertex, their tangents-into-the-edge oppose
 *  (dot < −CHAIN_DOT) — i.e. they continue smoothly through it. A prism rim
 *  corner also has the vertical seam edge, but its ⟂ tangent fails the test, so
 *  only the two rim chords chain. */
function edgeChainsFrom(shape: Shape3D): Map<number, number> {
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    while (parent.get(x) !== r) {
      const nx = parent.get(x)!;
      parent.set(x, r);
      x = nx;
    }
    return r;
  };
  const union = (a: number, b: number) => {
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const vkey = (p: V3) => `${Math.round(p[0] * 1e3)},${Math.round(p[1] * 1e3)},${Math.round(p[2] * 1e3)}`;
  // vertex -> the edge-ends there, each with the unit tangent pointing INTO the edge.
  const atVertex = new Map<string, { h: number; tan: V3 }[]>();
  for (const e of shape.edges) {
    const h = e.hashCode;
    if (!parent.has(h)) parent.set(h, h);
    let pts: V3[];
    try {
      pts = sampleEdgePoints(e);
    } catch {
      continue;
    }
    if (pts.length < 2) continue;
    const a = pts[0],
      a2 = pts[1],
      b = pts[pts.length - 1],
      b2 = pts[pts.length - 2];
    const tanA = vunit([a2[0] - a[0], a2[1] - a[1], a2[2] - a[2]]);
    const tanB = vunit([b2[0] - b[0], b2[1] - b[1], b2[2] - b[2]]);
    for (const [p, tan] of [
      [a, tanA],
      [b, tanB],
    ] as [V3, V3][]) {
      const k = vkey(p);
      const arr = atVertex.get(k);
      if (arr) arr.push({ h, tan });
      else atVertex.set(k, [{ h, tan }]);
    }
  }
  for (const arr of atVertex.values()) {
    for (let i = 0; i < arr.length; i++)
      for (let j = i + 1; j < arr.length; j++)
        if (arr[i].h !== arr[j].h && vdot(arr[i].tan, arr[j].tan) < -CHAIN_DOT) union(arr[i].h, arr[j].h);
  }
  const out = new Map<number, number>();
  for (const h of parent.keys()) out.set(h, find(h));
  return out;
}

/** Drop the smooth (facet-seam) edges from a meshed edge set, so only real
 *  feature edges render/pick. `lines` is flat xyz; `edgeGroups` index it by
 *  point. */
function filterSmoothEdges(edges: MeshedEdges, smooth: Set<number>): MeshedEdges {
  if (!edges.edgeGroups || smooth.size === 0) return edges;
  const src = edges.lines;
  const outLines: number[] = [];
  const outGroups: NonNullable<MeshedEdges["edgeGroups"]> = [];
  for (const g of edges.edgeGroups) {
    if (smooth.has(g.edgeId)) continue;
    const startPt = outLines.length / 3;
    for (let i = g.start * 3; i < (g.start + g.count) * 3; i++) outLines.push(src[i]);
    outGroups.push({ ...g, start: startPt });
  }
  return { lines: outLines, edgeGroups: outGroups };
}

/** Smooth a mesh's per-vertex normals so faceted curved walls SHADE as round.
 *  Coincident vertices are clustered by crease angle: normals within a cluster
 *  (a facet seam) are averaged; clusters across a real crease (a box corner, a
 *  cap↔wall rim) stay distinct, keeping sharp features crisp. Mutates in place;
 *  never touches vertices/triangles/faceGroups, so picking + measurement are
 *  unaffected. */
function smoothMeshNormals(faces: MeshedFaces): void {
  const V = faces.vertices,
    N = faces.normals;
  if (!V || !N) return;
  const nv = V.length / 3;
  const groups = new Map<string, number[]>();
  for (let vi = 0; vi < nv; vi++) {
    const k = `${Math.round(V[vi * 3] * 1e4)},${Math.round(V[vi * 3 + 1] * 1e4)},${Math.round(V[vi * 3 + 2] * 1e4)}`;
    const arr = groups.get(k);
    if (arr) arr.push(vi);
    else groups.set(k, [vi]);
  }
  for (const arr of groups.values()) {
    if (arr.length < 2) continue;
    const clusters: { sum: V3; rep: V3; members: number[] }[] = [];
    for (const vi of arr) {
      const n: V3 = [N[vi * 3], N[vi * 3 + 1], N[vi * 3 + 2]];
      let c = clusters.find((cl) => vdot(cl.rep, n) > CREASE_DOT);
      if (!c) {
        c = { sum: [0, 0, 0], rep: n, members: [] };
        clusters.push(c);
      }
      c.sum[0] += n[0];
      c.sum[1] += n[1];
      c.sum[2] += n[2];
      c.members.push(vi);
    }
    if (clusters.length < 2 && arr.length < 3) continue;
    for (const c of clusters) {
      const L = Math.hypot(c.sum[0], c.sum[1], c.sum[2]) || 1;
      const a: V3 = [c.sum[0] / L, c.sum[1] / L, c.sum[2] / L];
      for (const vi of c.members) {
        N[vi * 3] = a[0];
        N[vi * 3 + 1] = a[1];
        N[vi * 3 + 2] = a[2];
      }
    }
  }
}

function regenerate(
  features: ResolvedFeature[],
  emit?: (result: RegenFeatureResult) => void,
  onMeshProgress?: (featureId: string, done: number, total: number) => void,
  onStep?: (step: RegenStep) => void,
): { results: RegenFeatureResult[]; warnings: Record<string, string>; profile: RegenProfile } {
  const buildT0 = performance.now();
  const usedBuilders = new Set<string>();
  const usedDressUps = new Set<string>();
  const { bodies, previews, failures, timings, warnings } = buildBodies(features, usedBuilders, usedDressUps, onStep);
  const buildMs = performance.now() - buildT0;
  const meshTimings: { id: string; ms: number; hit: boolean }[] = [];
  const usedMeshes = new Set<string>();
  // Preview bodies tessellate on exactly the same path as real ones (they're
  // ordinary solids); they differ only in that no feature can reference them.
  const toMesh = [...bodies, ...previews];
  const meshes: RegenFeatureResult[] = toMesh.map((b, index) => {
    onStep?.({ phase: "mesh", index, total: toMesh.length, featureId: b.id });
    let result: RegenFeatureResult;
    const mt0 = performance.now();
    const meshHit = meshCache.has(b.key);
    try {
      // Reuse a cached tessellation when this body's content is unchanged; its
      // faceGroups' build-local faceIds only need to be internally consistent
      // with the mesh being rendered (picking resolves to persistent names), so
      // the cached mesh stays valid even though the rebuilt body has fresh hashes.
      usedMeshes.add(b.key);
      let cached = meshCache.get(b.key);
      if (!cached) {
        cached = packLargeMesh(b.meshCopy ? copiedMesh(b, b.meshCopy) : meshBody(b, onMeshProgress));
        meshCache.set(b.key, cached);
      }
      result = {
        id: b.id,
        ok: true,
        mesh: {
          name: b.id,
          faces: cached.faces,
          edges: cached.edges,
          ...(Object.keys(legacy).length ? { retired: legacy } : {}),
          build: BUILD_VERSION,
        },
      };
    } catch (err) {
      result = { id: b.id, ok: false, error: errorMessage(err) };
    } finally {
      // A feature that threw part-way may have freed a body's shape and left the
      // dangling entry in `bodies` (its own error is already recorded). Freeing
      // it again would throw out of the mesh pass and turn one bad feature into a
      // dead regeneration, so the cleanup tolerates it.
      try {
        b.shape.delete();
      } catch {
        /* already released by a failed feature */
      }
    }
    meshTimings.push({ id: b.id, ms: performance.now() - mt0, hit: meshHit });
    // Stream this body the instant it's ready so the main thread can paint it
    // without waiting for the rest of the fold (the final message is complete).
    emit?.(result);
    return result;
  });

  // Sweep both caches: drop entries not touched this run (edited/removed
  // features) so memory stays bounded and stale geometry never lingers.
  for (const k of builderCache.keys()) {
    if (!usedBuilders.has(k)) {
      builderCache.get(k)!.shape.delete();
      builderCache.delete(k);
    }
  }
  // Same sweep for dress-ups, and it is what makes UNDO safe to cache through:
  // undo replays an earlier document, so the entries belonging to the undone
  // state go untouched this run and are disposed here. (Correctness never
  // depended on it — a content key names its own result — but the geometry
  // would otherwise sit in memory for a state no longer reachable.)
  for (const k of dressUpCache.keys()) {
    if (!usedDressUps.has(k)) {
      dressUpCache.get(k)!.result.shape.delete();
      dressUpCache.delete(k);
    }
  }
  for (const k of meshCache.keys()) if (!usedMeshes.has(k)) meshCache.delete(k);

  const meshMs = meshTimings.reduce((s, m) => s + m.ms, 0);
  if (REGEN_PROFILE) {
    const short = (s: string) => s.slice(0, 8);
    const topBuild = timings
      .filter((t) => t.ms >= 1)
      .sort((a, b) => b.ms - a.ms)
      .map((t) => `${short(t.id)}:${t.type}=${t.ms.toFixed(0)}`);
    const topMesh = meshTimings
      .filter((m) => m.ms >= 1)
      .sort((a, b) => b.ms - a.ms)
      .map((m) => `${short(m.id)}${m.hit ? "*" : ""}=${m.ms.toFixed(0)}`);
    console.log(
      `[regen] total=${(buildMs + meshMs).toFixed(0)}ms build=${buildMs.toFixed(0)} mesh=${meshMs.toFixed(0)} ` +
        `(bodies=${bodies.length}) | build: ${topBuild.join(" ")} | mesh: ${topMesh.join(" ")} ` +
        `(build ms<10 = cache reuse; mesh * = cache hit)`,
    );
  }

  return {
    results: [...meshes, ...failures],
    warnings,
    profile: { buildMs, meshMs, features: timings, meshes: meshTimings },
  };
}

// Export one result body: run the same fold, pick the body whose id matches,
// and serialise it. (Exporting a single feature standalone would be wrong now —
// extrude/add/remove only make sense within the running model.)
function exportBody(features: ResolvedFeature[], bodyId: string, format: ExportFormat): Blob {
  const { bodies, previews } = buildBodies(features);
  try {
    const target = bodies.find((b) => b.id === bodyId);
    if (!target) throw new Error("export: body not found");
    // STEP declares its unit explicitly; STL coordinates are already mm. STL
    // uses the viewport's tessellation quality (replicad's 1e-3 default makes
    // far larger files than useful for curved shapes).
    if (format === "step") return exportSTEP([{ shape: target.shape, name: bodyId }], { unit: "mm" });
    // As drawn, with any face the mesher dropped put back: a hole in an STL
    // is a print that fails.
    const mesh = meshSmoothly(target.shape);
    patchMissingFaces(target.shape, mesh);
    return stlOf(mesh);
  } finally {
    for (const b of [...bodies, ...previews]) b.shape.delete();
  }
}

// ---- Interference (assemblies) ---------------------------------------------
// Each part document's solids, built once per version and kept: a check over
// an animation runs many frames against the same parts.
const interferenceSolids = new Map<string, { version: string; bodies: Map<string, Shape3D> }>();
const INTERFERENCE_DOCS_KEPT = 24;
/** Shared volume below this (mm³) is parts touching, not overlapping. */
const INTERFERENCE_MIN_VOLUME = 1e-3;

function interferenceBodies(d: InterferenceDoc): Map<string, Shape3D> {
  const kept = interferenceSolids.get(d.docId);
  if (kept && kept.version === d.version) {
    // Most recently used last.
    interferenceSolids.delete(d.docId);
    interferenceSolids.set(d.docId, kept);
    return kept.bodies;
  }
  if (kept) for (const s of kept.bodies.values()) s.delete();
  interferenceSolids.delete(d.docId);
  const { bodies, previews } = buildBodies(d.features);
  for (const p of previews) p.shape.delete();
  const map = new Map(bodies.map((b) => [b.id, b.shape]));
  interferenceSolids.set(d.docId, { version: d.version, bodies: map });
  while (interferenceSolids.size > INTERFERENCE_DOCS_KEPT) {
    const [oldest, v] = interferenceSolids.entries().next().value!;
    for (const s of v.bodies.values()) s.delete();
    interferenceSolids.delete(oldest);
  }
  return map;
}

function movedBy(shape: Shape3D, m: number[]): Shape3D {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const trsf = new oc.gp_Trsf();
  trsf.SetValues(m[0], m[4], m[8], m[12], m[1], m[5], m[9], m[13], m[2], m[6], m[10], m[14]);
  const loc = new oc.TopLoc_Location(trsf);
  const moved = castAndDelete(shape.wrapped.Moved(loc, false)) as Shape3D;
  loc.delete();
  trsf.delete();
  return moved;
}

function solidVolume(shape: Shape3D): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const props = new oc.GProp_GProps();
  oc.BRepGProp.VolumeProperties(shape.wrapped, props, false, false, false);
  const v = Math.abs(props.Mass());
  props.delete();
  return v;
}

function interfere(docs: InterferenceDoc[], frames: InterferencePair[][], withMesh: boolean): InterferenceResult[][] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const oc = getOC() as any;
  const byDoc = new Map(docs.map((d) => [d.docId, d]));
  const round = new Map<Shape3D, boolean>();
  const isRound = (s: Shape3D) => {
    if (!round.has(s)) round.set(s, hasRoundFace(s));
    return round.get(s)!;
  };
  const bodyOf = (docId: string, bodyId: string): Shape3D | string => {
    const d = byDoc.get(docId);
    if (!d) return "Its part wasn't sent.";
    const b = interferenceBodies(d).get(bodyId);
    return b ?? "Its part didn't build.";
  };
  return frames.map((pairs) =>
    pairs.map((pair): InterferenceResult => {
      const a = bodyOf(pair.a.docId, pair.a.bodyId);
      const b = bodyOf(pair.b.docId, pair.b.bodyId);
      if (typeof a === "string") return { volume: 0, error: a };
      if (typeof b === "string") return { volume: 0, error: b };
      const ma = movedBy(a, pair.a.transform);
      const mb = movedBy(b, pair.b.transform);
      const progress = new oc.Message_ProgressRange();
      const builder = new oc.BRepAlgoAPI_Common();
      const args = new oc.NCollection_List_TopoDS_Shape();
      args.Append(ma.wrapped);
      const tools = new oc.NCollection_List_TopoDS_Shape();
      tools.Append(mb.wrapped);
      builder.SetArguments(args);
      builder.SetTools(tools);
      // As booleanNamed has them, and for its reasons. The solids are kept for
      // the next check, so nothing may write to them.
      builder.SetFuzzyValue(isRound(a) || isRound(b) ? ROUND_FUZZY : BOOL_FUZZY);
      builder.SetNonDestructive(true);
      let common: Shape3D | null = null;
      try {
        builder.Build(progress);
        if (builder.HasErrors()) return { volume: 0, error: "The kernel couldn't intersect them." };
        common = castAndDelete(builder.Shape()) as Shape3D;
        const volume = solidVolume(common);
        if (volume < INTERFERENCE_MIN_VOLUME) return { volume: 0 };
        if (!withMesh) return { volume };
        const m = common.mesh(MESH_OPTS);
        const edges = meshEdgesOf(common, MESH_OPTS);
        return {
          volume,
          mesh: {
            name: "interference",
            faces: {
              vertices: new Float32Array(m.vertices),
              triangles: new Uint32Array(m.triangles),
              ...(m.normals ? { normals: new Float32Array(m.normals) } : {}),
            },
            edges: { lines: new Float32Array(edges.lines) },
          },
        };
      } catch (e) {
        return { volume: 0, error: errorMessage(e) };
      } finally {
        common?.delete();
        builder.delete();
        args.delete();
        tools.delete();
        progress.delete();
        ma.delete();
        mb.delete();
      }
    }),
  );
}

ctx.onmessage = async (event: MessageEvent<KernelRequest>) => {
  const req = event.data;
  if (req.op === "init") {
    // Must arrive before the first real request (KernelClient sends it from
    // its constructor), so it's set before ensureOC first runs.
    if (!ocReady) precompiled = req.module;
    // Start instantiating now, so it overlaps the first request's journey,
    // and say how big a fresh engine is once it's up (memoryReadout.ts).
    void ensureOC().then(
      () => ctx.postMessage({ id: req.id, ok: true, op: "ready", heapBytes: heapBytes() } as KernelResponse),
      () => undefined,
    );
    return;
  }
  try {
    await ensureOC();
    // Load the text font only when a feature actually bakes text (keeps the
    // 340 KB asset off the critical path for text-free documents).
    if (
      "features" in req &&
      req.features.some((f) => f.type === "extrude" && f.profiles.some((p) => p.kind === "sketchText"))
    ) {
      await ensureFont();
    }
    let res: KernelResponse;
    switch (req.op) {
      case "regenerate": {
        const { results, warnings, profile } = regenerate(
          req.features,
          (result) => ctx.postMessage({ id: req.id, ok: true, op: "regenerate-progress", result }),
          (featureId, done, total) =>
            ctx.postMessage({ id: req.id, ok: true, op: "mesh-progress", featureId, done, total }),
          (step) => ctx.postMessage({ id: req.id, ok: true, op: "regen-step", ...step, heapBytes: heapBytes() }),
        );
        res = { id: req.id, ok: true, op: "regenerate", results, warnings, heapBytes: heapBytes(), profile };
        break;
      }
      case "export":
        res = {
          id: req.id,
          ok: true,
          op: "export",
          blob: exportBody(req.features, req.bodyId, req.format),
          heapBytes: heapBytes(),
        };
        break;
      case "interfere":
        if (
          req.docs.some((d) =>
            d.features.some((f) => f.type === "extrude" && f.profiles.some((p) => p.kind === "sketchText")),
          )
        )
          await ensureFont();
        res = {
          id: req.id,
          ok: true,
          op: "interfere",
          results: interfere(req.docs, req.frames, req.withMesh),
          heapBytes: heapBytes(),
        };
        break;
      default:
        throw new Error(`Unknown kernel op: ${(req as { op: string }).op}`);
    }
    ctx.postMessage(res);
  } catch (err) {
    ctx.postMessage({ id: req.id, ok: false, error: errorMessage(err) } as KernelResponse);
  }
};
