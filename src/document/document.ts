// Pure helpers for reading and updating the document. Every mutation returns a
// new Document (immutable updates) so React state and undo/redo stay simple.
import { BOOLEAN_OP_LABELS, FEATURE_DEFS } from "./featureDefs";
import { colorForId, newBodyColor, randomSolidColor } from "./colors";
import { clamp } from "../lib/clamp";
import { evaluateExpression, renameIdentifier, RESERVED_NAMES, type Scope } from "./expression";
import {
  angledFrame,
  frameOf,
  midplaneFrame,
  offsetFrame,
  planeIntersectionLine,
  planeThrough3Points,
  uvToWorld,
  type PlaneFrameData,
  type SketchPlaneRef,
} from "./planes";
import { extrudeUsesDistance } from "./extrudeValidation";
import { detectSketchRegions, regionProfileSegments, regionCurves } from "./regions";
import { missingJoints } from "./joints";
import { featureIdOfPart, isBodyFeature, isHideableFeature } from "./parts";
import { assertNever } from "../lib/assertNever";
import { applyDerived, circularPatternAngles, resolvePatternCount } from "./derived";
import { DEFAULT_GEAR_PARAMS, resolveGear, unlinkGear, withoutSharedParams, type GearSettings } from "./gear";
import { DEFAULT_HOLE_PARAMS, resolveHole, type HoleSettings } from "./hole";
import { DEFAULT_THREAD_PARAMS, resolveThread, type ThreadSettings } from "./threadFeature";
import { DEFAULT_SCREW_PARAMS, resolveScrew, screwSize, screwToSave, unlinkScrew, type ScrewSettings } from "./screw";
import type {
  BooleanFeature,
  DerivedOp,
  Document,
  DressUpFeature,
  DressUpTargetSpec,
  FaceRef,
  ExtrudeFeature,
  GearFeature,
  HoleFeature,
  ThreadFaceRef,
  ThreadFeature,
  ScrewFeature,
  ExtrudeProfile,
  Feature,
  FeatureKind,
  ImportFeature,
  LoftFeature,
  MirrorFeature,
  PatternDirRef,
  PatternFeature,
  PlaneFeature,
  PlaneMethod,
  RevolveAxis,
  RevolveFeature,
  RevolveProfile,
  ShellFeature,
  SketchConstraint,
  SketchEntity,
  SketchFeature,
  SweepFeature,
  TransformAxis,
  TransformFeature,
  Variable,
} from "./types";
import type { BooleanOp, ResolvedFeature, ResolvedFrame } from "../kernel/types";
import { sampleArc, splineBeziers } from "./sketchTools";

function uid(): string {
  return crypto.randomUUID();
}

export const genId = uid;

export function createDocument(): Document {
  return { features: [], variables: [], rollbackIndex: 0 };
}

/** The first-load document: one box, so there is something on screen. */
export function seedDocument(): Document {
  return addFeature(createDocument(), "box").doc;
}

/** True for a document nobody has worked on yet: empty (as "New" makes them)
 *  or exactly what `seedDocument` makes, bar ids and colours (random per
 *  seed). It compares against `seedDocument` itself, so changing the seed
 *  changes this too. Sync leaves these on the device. */
export function isStarterDocument(doc: Document): boolean {
  if (doc.variables.length > 0 || Object.keys(doc.parts ?? {}).length > 0) return false;
  if (doc.features.length === 0) return true;
  const seed = seedDocument();
  const bare = (f: Feature) => sortedJson({ ...f, id: "", color: 0 });
  return (
    doc.rollbackIndex === seed.rollbackIndex &&
    doc.features.length === seed.features.length &&
    doc.features.every((f, i) => bare(f) === bare(seed.features[i]))
  );
}

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

/** Backfill fields that were added to a feature type after a document may have
 *  been persisted (IndexedDB / imported `.json`), so older documents stay valid.
 *  Run on load. Uses `in` checks (the static types say the fields are present,
 *  but old stored data may lack them). */
export function migrateDocument(doc: Document): Document {
  let changed = false;
  const features = doc.features.map((feat) => {
    // The static types say these fields exist, but old persisted data may lack
    // them — read through a loose view to test for that.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const f = feat as any;
    // Backfills below pick from the palette by the feature's id, NOT the
    // user's "new body colour" preference: opening an old document isn't
    // creating a body, and repainting its whole history one flat colour would
    // be a nasty surprise. By id, not at random: data that isn't re-saved is
    // migrated again on each load, and must come out the same every time.
    // Transforms gained copy/color/opacity (copy = a body-producing duplicate),
    // and later a uniform `scale` (1 = the translate+rotate-only original).
    if (
      feat.type === "transform" &&
      (f.copy === undefined || f.color === undefined || f.opacity === undefined || f.scale === undefined)
    ) {
      changed = true;
      return {
        ...feat,
        copy: f.copy ?? false,
        color: f.color ?? colorForId(feat.id),
        opacity: f.opacity ?? 1,
        scale: f.scale ?? "1",
      };
    }
    // Gears had One side / Symmetric; now a normal offset says where they
    // start. A symmetric one keeps its place: offset back by half its
    // thickness (forward, flipped), following the thickness if it's an expression.
    if (feat.type === "gear" && "extent" in f) {
      changed = true;
      const { extent, ...rest } = f;
      if (extent !== "symmetric" || rest.params?.normalOffset !== undefined) return rest;
      const t = String(rest.params?.thickness ?? "8").trim();
      const half = /^\d+(\.\d+)?$/.test(t) ? String(Number(t) / 2) : `(${t})/2`;
      return { ...rest, params: { ...rest.params, normalOffset: rest.flip ? half : `-${half}` } };
    }
    // Reference planes gained a color after they first shipped.
    if (feat.type === "plane" && f.color === undefined) {
      changed = true;
      return { ...feat, color: colorForId(feat.id) };
    }
    // Revolve gained a `symmetric` flag (one-sided was the only prior behavior).
    if (feat.type === "revolve" && f.symmetric === undefined) {
      changed = true;
      feat = { ...feat, symmetric: false };
    }
    // Revolve profiles used to be an untagged {sketchId, regionId}; they became a
    // tagged union when planar body faces joined sketch regions as profiles.
    // A dress-up used to hold ONE target inline; picks spanning several bodies
    // meant several features. They're now one feature with a target list.
    if (feat.type === "dressup" && !f.targets && f.targetId) {
      f.targets = [
        {
          targetId: f.targetId,
          edges: f.edges ?? [],
          ...(f.edgeRefs ? { edgeRefs: f.edgeRefs } : {}),
          ...(f.faces?.length ? { faces: f.faces, faceRefs: f.faceRefs } : {}),
        },
      ];
      delete f.targetId;
      delete f.edges;
      delete f.edgeRefs;
      delete f.faces;
      delete f.faceRefs;
      changed = true;
    }
    // An extrude used to hold ONE profile; several profiles meant several
    // features. They're now one feature with a list, so a stored `profile`
    // becomes a one-element `profiles`.
    if (feat.type === "extrude" && !f.profiles && f.profile) {
      f.profiles = [f.profile];
      delete f.profile;
      changed = true;
    }
    if (feat.type === "revolve" && (f.profile as { kind?: string } | undefined)?.kind === undefined) {
      changed = true;
      const prof = f.profile as { sketchId: string; regionId: string };
      return { ...feat, profile: { kind: "sketchRegion" as const, sketchId: prof.sketchId, regionId: prof.regionId } };
    }
    // Sketches drawn before point identity became referential held their corners
    // by coordinate alone — the solver merged whatever sat on the same spot. It
    // no longer does, so those joints are written down now, exactly where the old
    // merge would have made them. (Nothing to do for sketches that already carry
    // them: missingJoints only ever adds what isn't there.)
    if (feat.type === "sketch") {
      // Ids from the sketch's own, not random: data that isn't re-saved is
      // migrated again on each load, and must come out the same every time.
      // Numbered past any joint an earlier load added and saved.
      const used = new Set(feat.constraints.map((c) => c.id));
      let n = 0;
      const nextId = () => {
        let id: string;
        do id = `${feat.id}.joint${++n}`;
        while (used.has(id));
        used.add(id);
        return id;
      };
      const joints = missingJoints(feat.entities, feat.constraints, nextId);
      if (joints.length) {
        changed = true;
        return { ...feat, constraints: [...feat.constraints, ...joints] };
      }
    }
    return feat;
  });
  return changed ? { ...doc, features } : doc;
}

export function makeFeature(kind: FeatureKind, existing: Feature[]): Feature {
  const def = FEATURE_DEFS[kind];
  const ordinal = existing.filter((f) => f.type === "primitive" && f.kind === kind).length + 1;
  const params: Record<string, string> = {};
  for (const p of def.params) params[p.name] = String(p.default);
  return {
    id: uid(),
    type: "primitive",
    kind,
    name: `${def.label} ${ordinal}`,
    suppressed: false,
    params,
    color: newBodyColor(),
    opacity: 1,
  };
}

/** Insert a feature at the rollback point and advance the bar. */
function insertFeature(doc: Document, feature: Feature): { doc: Document; id: string } {
  const features = [...doc.features];
  features.splice(doc.rollbackIndex, 0, feature);
  return {
    doc: { ...doc, features, rollbackIndex: doc.rollbackIndex + 1 },
    id: feature.id,
  };
}

export function addFeature(doc: Document, kind: FeatureKind): { doc: Document; id: string } {
  return insertFeature(doc, makeFeature(kind, doc.features));
}

export function addSketch(doc: Document, plane: SketchPlaneRef): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "sketch").length + 1;
  const feature: SketchFeature = {
    id: uid(),
    type: "sketch",
    name: `Sketch ${ordinal}`,
    suppressed: false,
    plane,
    entities: [],
    constraints: [],
  };
  return insertFeature(doc, feature);
}

export function addExtrude(
  doc: Document,
  profiles: ExtrudeProfile | ExtrudeProfile[],
  opts: {
    distance?: string;
    flip?: boolean;
    extent?: ExtrudeFeature["extent"];
    mode?: ExtrudeFeature["mode"];
    targetId?: string;
    upTo?: ExtrudeFeature["upTo"];
    offset?: string;
  } = {},
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "extrude").length + 1;
  const feature: ExtrudeFeature = {
    id: uid(),
    type: "extrude",
    name: `Extrude ${ordinal}`,
    suppressed: false,
    profiles: Array.isArray(profiles) ? profiles : [profiles],
    distance: opts.distance ?? "10",
    flip: opts.flip ?? false,
    extent: opts.extent ?? "blind",
    mode: opts.mode ?? "new",
    targetId: opts.targetId,
    upTo: opts.upTo,
    ...(opts.offset?.trim() ? { offset: opts.offset.trim() } : {}),
    color: newBodyColor(),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

/** Boolean results inherit the first operand's color rather than a fresh random
 *  one, so the combined body still reads as "the same object" the user started
 *  from — true for all three ops, not just union. */
function colorOfFeature(doc: Document, id: string): number {
  const f = doc.features.find((x) => x.id === id);
  return isBodyFeature(f) ? f.color : newBodyColor();
}

/** The subtract-only options of a boolean. Stored as given; ignored by the
 *  resolver on union/intersect. */
export interface BooleanOptions {
  offset?: string;
  keepTools?: boolean;
}

/** Drop unset options so a plain boolean doesn't carry `offset: ""` around. */
function booleanOptionFields(opts: BooleanOptions): BooleanOptions {
  return {
    ...(opts.offset?.trim() ? { offset: opts.offset.trim() } : {}),
    ...(opts.keepTools ? { keepTools: true } : {}),
  };
}

export function addBoolean(
  doc: Document,
  op: BooleanOp,
  operands: string[],
  opts: BooleanOptions = {},
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "boolean").length + 1;
  const feature: BooleanFeature = {
    id: uid(),
    type: "boolean",
    name: `${BOOLEAN_OP_LABELS[op]} ${ordinal}`,
    suppressed: false,
    op,
    operands,
    ...booleanOptionFields(opts),
    color: colorOfFeature(doc, operands[0]),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

export function addDressUp(
  doc: Document,
  op: "chamfer" | "fillet",
  targets: DressUpTargetSpec[],
  size = "2",
  angle?: string,
  flip?: boolean,
): { doc: Document; id: string } {
  const targetId = targets[0]?.targetId ?? "";
  const label = op === "chamfer" ? "Chamfer" : "Fillet";
  const ordinal = doc.features.filter((f) => f.type === "dressup" && f.op === op).length + 1;
  // Named after what it dresses — "Chamfer on Box 1", or "Chamfer on 3 parts"
  // when one dress-up spans several — because "Chamfer 1 / Chamfer 2" says
  // nothing about which is which. Falls back to the ordinal when the target
  // isn't a feature in this document, and a suffix keeps a second chamfer on
  // the same body distinct.
  const target = doc.features.find((f) => f.id === targetId);
  const base =
    targets.length > 1
      ? `${label} on ${targets.length} parts`
      : target
        ? `${label} on ${target.name}`
        : `${label} ${ordinal}`;
  const taken = new Set(doc.features.map((f) => f.name));
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
  const feature: DressUpFeature = {
    id: uid(),
    type: "dressup",
    op,
    name,
    suppressed: false,
    targets,
    size,
    // Angle/flip are chamfer-only; a fillet never carries them, and `flip` is
    // stored only when set so the common case stays field-free.
    ...(op === "chamfer" && angle !== undefined ? { angle } : {}),
    ...(op === "chamfer" && flip ? { flip: true } : {}),
  };
  return insertFeature(doc, feature);
}

export function addShell(
  doc: Document,
  targetId: string,
  faces: string[],
  thickness = "2",
  faceRefs?: FaceRef[],
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "shell").length + 1;
  const feature: ShellFeature = {
    id: uid(),
    type: "shell",
    name: `Shell ${ordinal}`,
    suppressed: false,
    targetId,
    faces,
    faceRefs,
    thickness,
  };
  return insertFeature(doc, feature);
}

export function addPlane(
  doc: Document,
  spec: {
    method: PlaneMethod;
    base: SketchPlaneRef;
    offset?: string;
    refB?: SketchPlaneRef;
    angleAxis?: "u" | "v";
    angle?: string;
    points?: [number, number, number][];
  },
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "plane").length + 1;
  const feature: PlaneFeature = {
    id: uid(),
    type: "plane",
    name: `Plane ${ordinal}`,
    suppressed: false,
    method: spec.method,
    base: spec.base,
    offset: spec.offset ?? "20",
    refB: spec.refB,
    angleAxis: spec.angleAxis,
    angle: spec.angle,
    points: spec.points,
    // Random even when the user has pinned a new-body colour: this tints the
    // translucent plane WIDGET, and planes all sharing one colour would make
    // them hard to tell apart in the viewport.
    color: randomSolidColor(),
  };
  return insertFeature(doc, feature);
}

export function addTransform(
  doc: Document,
  targetId: string,
  pivot: [number, number, number],
  opts: {
    tx?: string;
    ty?: string;
    tz?: string;
    angle?: string;
    axis?: TransformAxis;
    scale?: string;
    copy?: boolean;
  } = {},
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "transform").length + 1;
  const feature: TransformFeature = {
    id: uid(),
    type: "transform",
    name: `Transform ${ordinal}`,
    suppressed: false,
    targetId,
    tx: opts.tx ?? "0",
    ty: opts.ty ?? "0",
    tz: opts.tz ?? "0",
    angle: opts.angle ?? "0",
    axis: opts.axis ?? "z",
    scale: opts.scale ?? "1",
    pivot,
    copy: opts.copy ?? false,
    color: newBodyColor(),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

/** Unit direction of a world axis name. */
function worldAxisDir(a: "x" | "y" | "z"): [number, number, number] {
  return a === "x" ? [1, 0, 0] : a === "y" ? [0, 1, 0] : [0, 0, 1];
}

/** The world line a sketch LINE entity draws — the reference revolve, pattern
 *  and transform all accept for an axis (and pattern for a direction). `label`
 *  is the feature-and-role prefix its errors read with ("pattern: direction"),
 *  so a bad reference names the slot the user actually filled. */
function sketchLineAxis(
  doc: Document,
  planeFrames: Map<string, ResolvedFrame>,
  sketchId: string,
  entityId: string,
  label: string,
): { axisOrigin: [number, number, number]; axisDir: [number, number, number] } {
  const sketch = doc.features.find((x) => x.id === sketchId);
  if (sketch?.type !== "sketch") throw new Error(`${label} sketch not found`);
  const ent = sketch.entities.find((e) => e.id === entityId);
  if (ent?.type !== "line") throw new Error(`${label} must be a line`);
  const frame = frameOf(sketch.plane, planeFrames);
  const a = uvToWorld(frame, ent.a[0], ent.a[1]);
  const b = uvToWorld(frame, ent.b[0], ent.b[1]);
  const dir: [number, number, number] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  if (Math.hypot(dir[0], dir[1], dir[2]) < 1e-9) throw new Error(`${label} line is degenerate`);
  return { axisOrigin: a, axisDir: dir };
}

/** Patch a transform feature's fields (the gizmo writes numeric drags back here
 *  as strings; the dialog edits expressions). No-op for non-transform features. */
export function setTransform(
  doc: Document,
  id: string,
  patch: Partial<Pick<TransformFeature, "tx" | "ty" | "tz" | "angle" | "axis" | "scale" | "copy">>,
): Document {
  return mapFeature(doc, id, (f) => (f.type === "transform" ? { ...f, ...patch } : f));
}

/** Revolve a sketch region (or a planar body face) around an axis line into a
 *  solid body. */
export function addRevolve(
  doc: Document,
  profile: RevolveProfile,
  axis: RevolveAxis,
  angle = "360",
  symmetric = false,
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "revolve").length + 1;
  const feature: RevolveFeature = {
    id: uid(),
    type: "revolve",
    name: `Revolve ${ordinal}`,
    suppressed: false,
    profile,
    axis,
    angle,
    symmetric,
    color: newBodyColor(),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

/** Mirror a body across a plane, producing a new reflected body (original kept). */
export function addMirror(doc: Document, targetId: string, plane: SketchPlaneRef): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "mirror").length + 1;
  const feature: MirrorFeature = {
    id: uid(),
    type: "mirror",
    name: `Mirror ${ordinal}`,
    suppressed: false,
    targetId,
    plane,
    color: colorOfFeature(doc, targetId),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

/** Repeat a body as rigid copies (linear run/grid or circular ring) compounded
 *  into one new body; the seed is kept. Pass the per-kind fields pre-filled —
 *  the dialog/agent owns defaults. */
export function addPattern(
  doc: Document,
  targetId: string,
  fields: Omit<PatternFeature, "id" | "type" | "name" | "suppressed" | "targetId" | "color" | "opacity">,
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "pattern").length + 1;
  const feature: PatternFeature = {
    id: uid(),
    type: "pattern",
    name: `Pattern ${ordinal}`,
    suppressed: false,
    targetId,
    ...fields,
    color: colorOfFeature(doc, targetId),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

/** Sweep a sketch region along a path entity (line/arc/spline) into a solid. */
export function addSweep(
  doc: Document,
  profile: { sketchId: string; regionId: string },
  path: { sketchId: string; entityId: string },
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "sweep").length + 1;
  const feature: SweepFeature = {
    id: uid(),
    type: "sweep",
    name: `Sweep ${ordinal}`,
    suppressed: false,
    profile,
    path,
    color: newBodyColor(),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

/** Loft through two or more sketch regions (timeline order) into a solid. */
export function addLoft(
  doc: Document,
  profiles: { sketchId: string; regionId: string }[],
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "loft").length + 1;
  const feature: LoftFeature = {
    id: uid(),
    type: "loft",
    name: `Loft ${ordinal}`,
    suppressed: false,
    profiles,
    color: newBodyColor(),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

/** A parametric gear on a plane (see document/gear.ts). */
/** `id`: the dialog's draft id, so the gear Create adds is the very one its
 *  ghost built — the kernel's cache keys on the feature, id included, so the
 *  body is already built and meshed when it lands. */
export function addGear(
  doc: Document,
  plane: SketchPlaneRef,
  settings: GearSettings,
  id: string = uid(),
): { doc: Document; id: string } {
  // Racks, worms and worm wheels count apart from gears: "Rack 1" beside "Gear 1".
  const kind = (t: GearSettings["gearType"]) => (t === "internal" ? "spur" : t);
  const ordinal =
    doc.features.filter((f) => f.type === "gear" && kind(f.gearType) === kind(settings.gearType)).length + 1;
  const noun = { spur: "Gear", rack: "Rack", worm: "Worm", wormWheel: "Worm wheel" }[kind(settings.gearType)];
  const feature: GearFeature = {
    id,
    type: "gear",
    name: `${noun} ${ordinal}`,
    suppressed: false,
    plane,
    ...settings,
    params: gearParamsToSave(settings),
    color: newBodyColor(),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

export function updateGear(doc: Document, id: string, plane: SketchPlaneRef, settings: GearSettings): Document {
  return mapFeature(doc, id, (f) =>
    f.type === "gear" ? { ...f, plane, ...settings, params: gearParamsToSave(settings) } : f,
  );
}

/** A meshed gear keeps no module, pitch diameter or pressure angle of its own
 *  (its partner's are used; see unlinkGear for when it gets them back). */
const gearParamsToSave = (s: GearSettings) => (s.meshWith ? withoutSharedParams(s.params) : { ...s.params });

/** Holes at every point of `sketchId`, cut from `targetId` (see document/hole.ts). */
/** A sketch of `doc` by id, or undefined. */
const sketchIn =
  (doc: Document) =>
  (id: string): SketchFeature | undefined => {
    const f = doc.features.find((x) => x.id === id);
    return f?.type === "sketch" ? f : undefined;
  };

export function addHole(
  doc: Document,
  sketchId: string | undefined,
  targetId: string | undefined,
  settings: HoleSettings,
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "hole").length + 1;
  const feature: HoleFeature = {
    id: uid(),
    type: "hole",
    name: `Hole ${ordinal}`,
    suppressed: false,
    sketchId,
    targetId,
    ...settings,
    params: { ...settings.params },
  };
  return insertFeature(doc, feature);
}

export function updateHole(
  doc: Document,
  id: string,
  sketchId: string | undefined,
  targetId: string | undefined,
  settings: HoleSettings,
): Document {
  // Plane, points and scope are written outright: absent means "none"/"all",
  // not "leave as it was".
  return mapFeature(doc, id, (f) =>
    f.type === "hole"
      ? {
          ...f,
          sketchId,
          targetId,
          ...settings,
          plane: settings.plane,
          points: settings.points,
          scope: settings.scope,
          params: { ...settings.params },
        }
      : f,
  );
}

/** Screws in each hole of `settings.holeId` and at each of its `points` (see
 *  document/screw.ts). */
export function addScrew(doc: Document, settings: ScrewSettings): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "screw").length + 1;
  const feature: ScrewFeature = {
    id: uid(),
    type: "screw",
    name: `Screw ${ordinal}`,
    suppressed: false,
    ...screwToSave(doc, settings),
    params: { ...settings.params },
    // Steel grey, rather than a random body colour: a fastener should read as one.
    color: 0x9aa3ad,
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

export function updateScrew(doc: Document, id: string, settings: ScrewSettings): Document {
  return mapFeature(doc, id, (f) => {
    if (f.type !== "screw") return f;
    const { holeId: _h, skipHoles: _k, points: _p, size: _s, ...rest } = f;
    return { ...rest, ...screwToSave(doc, settings), params: { ...settings.params } };
  });
}

/** Take one part out of the model from here on (DeletePartFeature), leaving
 *  the feature that made it as it is. A Delete part just before the insertion
 *  point takes it too, rather than a second one stacking up. */
export function deletePart(doc: Document, partId: string): { doc: Document; id: string } {
  const prev = doc.features[doc.rollbackIndex - 1];
  if (prev?.type === "deletePart") {
    if (prev.partIds.includes(partId)) return { doc, id: prev.id };
    return {
      doc: {
        ...doc,
        features: doc.features.map((f) => (f === prev ? { ...prev, partIds: [...prev.partIds, partId] } : f)),
      },
      id: prev.id,
    };
  }
  const ordinal = doc.features.filter((f) => f.type === "deletePart").length + 1;
  return insertFeature(doc, {
    id: uid(),
    type: "deletePart",
    name: `Delete part ${ordinal}`,
    suppressed: false,
    partIds: [partId],
  });
}

/** A thread cut on a round face — a rod's side or a hole's bore — see
 *  document/threadFeature.ts. */
export function addThread(
  doc: Document,
  face: ThreadFaceRef,
  side: ThreadFeature["side"],
  settings: ThreadSettings,
): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "thread").length + 1;
  const feature: ThreadFeature = {
    id: uid(),
    type: "thread",
    name: `Thread ${ordinal}`,
    suppressed: false,
    face,
    side,
    ...settings,
    params: { ...settings.params },
  };
  return insertFeature(doc, feature);
}

export function updateThread(
  doc: Document,
  id: string,
  face: ThreadFaceRef,
  side: ThreadFeature["side"],
  settings: ThreadSettings,
): Document {
  return mapFeature(doc, id, (f) =>
    f.type === "thread" ? { ...f, face, side, ...settings, params: { ...settings.params } } : f,
  );
}

export function addImport(doc: Document, source: string, name?: string): { doc: Document; id: string } {
  const ordinal = doc.features.filter((f) => f.type === "import").length + 1;
  const feature: ImportFeature = {
    id: uid(),
    type: "import",
    format: "step",
    name: name && name.trim() ? name.trim() : `Import ${ordinal}`,
    suppressed: false,
    source,
    color: newBodyColor(),
    opacity: 1,
  };
  return insertFeature(doc, feature);
}

// --- In-place feature edits (double-click re-opens a feature's creation dialog;
//     Confirm routes here instead of add*). Each preserves the feature's
//     identity (id, name, suppressed) + appearance (color/opacity/hidden) and its
//     timeline position, swapping only the inputs/params. ---

/** `f` with its clearance `offset` replaced (undefined = unchanged, blank =
 *  removed), never leaving `offset: ""` on the feature. */
function withOffset<T extends { offset?: string }>(f: T, offset: string | undefined): T {
  if (offset === undefined) return f;

  const { offset: _old, ...rest } = f;
  return (offset.trim() ? { ...rest, offset: offset.trim() } : rest) as T;
}

export function updateExtrude(
  doc: Document,
  id: string,
  profiles: ExtrudeProfile | ExtrudeProfile[],
  opts: {
    distance?: string;
    flip?: boolean;
    extent?: ExtrudeFeature["extent"];
    mode?: ExtrudeFeature["mode"];
    targetId?: string;
    upTo?: ExtrudeFeature["upTo"];
    /** Undefined leaves the stored offset alone; "" clears it. */
    offset?: string;
  } = {},
): Document {
  return mapFeature(doc, id, (f) =>
    f.type === "extrude"
      ? {
          ...withOffset(f, opts.offset),
          profiles: Array.isArray(profiles) ? profiles : [profiles],
          distance: opts.distance ?? f.distance,
          flip: opts.flip ?? f.flip,
          extent: opts.extent ?? f.extent,
          mode: opts.mode ?? f.mode,
          targetId: opts.targetId,
          upTo: opts.upTo,
        }
      : f,
  );
}

export function updateBoolean(
  doc: Document,
  id: string,
  op: BooleanOp,
  operands: string[],
  opts?: BooleanOptions,
): Document {
  return mapFeature(doc, id, (f) => {
    if (f.type !== "boolean") return f;
    if (!opts) return { ...f, op, operands };

    const { offset: _o, keepTools: _k, ...rest } = f;
    return { ...rest, op, operands, ...booleanOptionFields(opts) };
  });
}

export function updateDressUp(
  doc: Document,
  id: string,
  spec: {
    op: "chamfer" | "fillet";
    targets: DressUpTargetSpec[];
    size: string;
    angle?: string;
    flip?: boolean;
  },
): Document {
  return mapFeature(doc, id, (f) =>
    f.type === "dressup"
      ? {
          ...f,
          op: spec.op,
          // Re-picking replaces the whole selection, so this must REPLACE the
          // target list rather than merge into it — an edge (or a whole body)
          // dropped in the dialog has to stop being dressed.
          targets: spec.targets,
          size: spec.size,
          // Switching to a fillet drops the chamfer-only angle rather than
          // leaving a stale one to reappear if it's switched back.
          angle: spec.op === "chamfer" ? spec.angle : undefined,
          flip: spec.op === "chamfer" && spec.flip ? true : undefined,
        }
      : f,
  );
}

export function updateShell(
  doc: Document,
  id: string,
  spec: { targetId: string; faces: string[]; thickness: string; faceRefs?: FaceRef[] },
): Document {
  return mapFeature(doc, id, (f) =>
    f.type === "shell"
      ? { ...f, targetId: spec.targetId, faces: spec.faces, faceRefs: spec.faceRefs, thickness: spec.thickness }
      : f,
  );
}

export function updatePlane(
  doc: Document,
  id: string,
  spec: {
    method: PlaneMethod;
    base: SketchPlaneRef;
    offset?: string;
    refB?: SketchPlaneRef;
    angleAxis?: "u" | "v";
    angle?: string;
    points?: [number, number, number][];
  },
): Document {
  return mapFeature(doc, id, (f) =>
    f.type === "plane"
      ? {
          ...f,
          method: spec.method,
          base: spec.base,
          offset: spec.offset ?? f.offset,
          refB: spec.refB,
          angleAxis: spec.angleAxis,
          angle: spec.angle,
          points: spec.points,
        }
      : f,
  );
}

export function updateRevolve(
  doc: Document,
  id: string,
  profile: RevolveProfile,
  axis: RevolveAxis,
  angle: string,
  symmetric: boolean,
): Document {
  return mapFeature(doc, id, (f) => (f.type === "revolve" ? { ...f, profile, axis, angle, symmetric } : f));
}

export function updateMirror(doc: Document, id: string, targetId: string, plane: SketchPlaneRef): Document {
  return mapFeature(doc, id, (f) => (f.type === "mirror" ? { ...f, targetId, plane } : f));
}

export function updatePattern(
  doc: Document,
  id: string,
  targetId: string,
  fields: Omit<PatternFeature, "id" | "type" | "name" | "suppressed" | "targetId" | "color" | "opacity">,
): Document {
  return mapFeature(doc, id, (f) => (f.type === "pattern" ? { ...f, targetId, ...fields } : f));
}

/** Resolve every (active) reference-plane feature to a concrete frame, keyed by
 *  plane feature id. Processed in document order so a plane may be based on an
 *  earlier plane. Pure geometry — no kernel needed. */
export function resolvePlanes(doc: Document, scope: Scope): Map<string, PlaneFrameData> {
  const planes = new Map<string, PlaneFrameData>();
  for (const f of doc.features) {
    if (f.type !== "plane" || f.suppressed) continue;
    try {
      const method = f.method ?? "offset";
      if (method === "midplane" && f.refB) {
        planes.set(f.id, midplaneFrame(frameOf(f.base, planes), frameOf(f.refB, planes)));
      } else if (method === "angle") {
        planes.set(
          f.id,
          angledFrame(frameOf(f.base, planes), f.angleAxis ?? "u", evaluateExpression(f.angle ?? "0", scope)),
        );
      } else if (method === "through" && f.points?.length === 3) {
        const fr = planeThrough3Points(f.points[0], f.points[1], f.points[2]);
        if (fr) planes.set(f.id, fr);
      } else {
        // offset (and the fallback for any incomplete spec)
        planes.set(f.id, offsetFrame(frameOf(f.base, planes), evaluateExpression(f.offset, scope)));
      }
    } catch {
      // a reference is unresolved (suppressed/missing) — skip this plane
    }
  }
  return planes;
}

function mapSketch(doc: Document, id: string, fn: (s: SketchFeature) => SketchFeature): Document {
  return {
    ...doc,
    features: doc.features.map((f) => (f.id === id && f.type === "sketch" ? fn(f) : f)),
  };
}

export function addSketchEntity(doc: Document, sketchId: string, entity: SketchEntity): Document {
  return mapSketch(doc, sketchId, (s) => ({ ...s, entities: [...s.entities, entity] }));
}

/** Append entities to a sketch, recording the joints they arrive with.
 *
 *  New geometry usually lands ON existing geometry — the next segment of a
 *  polyline, a rectangle's four corners, an arc drawn off a line's end. The
 *  solver identifies points by which vertex they ARE, not where they sit, so
 *  those joints have to be constraints or the shape comes apart on the next
 *  solve. Deriving them here covers every producer at once, including the
 *  agent's `add_sketch`. (See document/joints.ts.) */
export function addSketchEntities(doc: Document, sketchId: string, entities: SketchEntity[]): Document {
  return mapSketch(doc, sketchId, (s) => {
    const all = [...s.entities, ...entities];
    return { ...s, entities: all, constraints: [...s.constraints, ...missingJoints(all, s.constraints, genId)] };
  });
}

export function setSketchEntities(doc: Document, sketchId: string, entities: SketchEntity[]): Document {
  return mapSketch(doc, sketchId, (s) => ({ ...s, entities }));
}

export function addSketchConstraints(doc: Document, sketchId: string, constraints: SketchConstraint[]): Document {
  if (constraints.length === 0) return doc;
  return mapSketch(doc, sketchId, (s) => ({
    ...s,
    constraints: [...s.constraints, ...constraints],
  }));
}

export function setSketchConstraints(doc: Document, sketchId: string, constraints: SketchConstraint[]): Document {
  return mapSketch(doc, sketchId, (s) => ({ ...s, constraints }));
}

export function removeSketchConstraint(doc: Document, sketchId: string, constraintId: string): Document {
  return mapSketch(doc, sketchId, (s) => ({
    ...s,
    constraints: s.constraints.filter((c) => c.id !== constraintId),
  }));
}

function constraintRefsEntity(c: SketchConstraint, entityId: string): boolean {
  switch (c.type) {
    case "parallel":
    case "perpendicular":
    case "equal":
    case "angle":
    case "tangent":
      return c.a === entityId || c.b === entityId;
    case "coincident": {
      const refs = (r: typeof c.a) => "entity" in r && r.entity === entityId;
      return refs(c.a) || refs(c.b);
    }
    case "pointOnLine":
      return c.line === entityId || ("entity" in c.point && c.point.entity === entityId);
    case "pointOnCircle":
      return c.circle === entityId || ("entity" in c.point && c.point.entity === entityId);
    case "midpoint":
      return c.target === entityId || ("entity" in c.point && c.point.entity === entityId);
    case "distanceBetween": {
      const refs = (r: typeof c.a) =>
        r.on === "point" ? "entity" in r.ref && r.ref.entity === entityId : r.entity === entityId;
      return refs(c.a) || refs(c.b);
    }
    case "horizontal":
    case "vertical":
    case "distance":
    case "radius":
    case "diameter":
      return c.entity === entityId;
  }
}

/** Append an associative derived-geometry op (offset/mirror) to a sketch. Its
 *  output entities are seeded by the next `applyDerived` (run on solve/regen). */
export function addDerivedOp(doc: Document, sketchId: string, op: DerivedOp): Document {
  return mapSketch(doc, sketchId, (s) => ({ ...s, derived: [...(s.derived ?? []), op] }));
}

/** Edit an offset op's distance expression after the fact (re-evaluated by the
 *  next `applyDerived`, so the offset edges shift to the new distance). */
export function setDerivedOffsetDistance(doc: Document, sketchId: string, opId: string, distance: string): Document {
  return mapSketch(doc, sketchId, (s) => ({
    ...s,
    derived: (s.derived ?? []).map((o) => (o.id === opId && o.kind === "offset" ? { ...o, distance } : o)),
  }));
}

export function removeSketchEntity(doc: Document, sketchId: string, entityId: string): Document {
  return mapSketch(doc, sketchId, (s) => {
    const ent = s.entities.find((e) => e.id === entityId);
    // Deleting a generated (derived) entity removes its whole op — and with it
    // every sibling output that op produced.
    if (ent?.derivedFrom) {
      const opId = ent.derivedFrom;
      return {
        ...s,
        derived: (s.derived ?? []).filter((o) => o.id !== opId),
        entities: s.entities.filter((e) => e.derivedFrom !== opId),
      };
    }
    // Deleting a source entity also drops any derived op that referenced it (its
    // outputs would be meaningless), plus those outputs and the entity's own
    // constraints.
    const deadOpIds = new Set(
      (s.derived ?? [])
        .filter(
          (o) =>
            o.kind === "offset"
              ? o.sourceIds.includes(entityId)
              : o.kind === "mirror"
                ? o.axisId === entityId || o.sourceIds.includes(entityId)
                : o.kind === "linearPattern"
                  ? o.sourceIds.includes(entityId)
                  : o.kind === "circularPattern"
                    ? o.sourceIds.includes(entityId) || ("entity" in o.center && o.center.entity === entityId)
                    : false, // project ops reference body edges, not sketch entities
        )
        .map((o) => o.id),
    );
    return {
      ...s,
      derived: (s.derived ?? []).filter((o) => !deadOpIds.has(o.id)),
      entities: s.entities.filter((e) => e.id !== entityId && !(e.derivedFrom && deadOpIds.has(e.derivedFrom))),
      constraints: s.constraints.filter((c) => !constraintRefsEntity(c, entityId)),
    };
  });
}

export function removeFeature(doc: Document, id: string): Document {
  const idx = doc.features.findIndex((f) => f.id === id);
  if (idx === -1) return doc;
  // Gears meshed with this one carry on without it: each keeps the module,
  // pressure angle — and, placed beside it, the spot and tooth phase — it has
  // now, as values of its own (worked out before the partner goes).
  const followers = doc.features.filter((f) => f.type === "gear" && f.meshWith === id);
  let unlinked = new Map<string, Feature>();
  if (followers.length) {
    const r = resolveDocument(doc);
    unlinked = new Map(
      followers.map((g) => {
        const gear = g as GearFeature;
        const patch = unlinkGear(doc, gear, r.scope, r.planeFrames);
        // One that no longer resolves anyway still drops the dangling link,
        // with the defaults for what it has no value of its own for.
        const fallback = {
          ...gear,
          meshWith: undefined,
          placeBeside: undefined,
          params: { ...DEFAULT_GEAR_PARAMS, ...gear.params },
        };
        return [g.id, patch ? { ...gear, ...patch } : fallback];
      }),
    );
  }
  // Screws in this Hole stay where they are, each hole's screw a fixed spot,
  // keeping the size they had.
  const inHole = doc.features.filter((f) => f.type === "screw" && f.holeId === id);
  if (inHole.length) {
    const r = resolveDocument(doc);
    for (const f of inHole) {
      const screw = f as ScrewFeature;
      const { holeId: _h, skipHoles: _k, ...rest } = screw;
      unlinked.set(
        f.id,
        unlinkScrew(doc, screw, id, r.scope, r.planeFrames) ?? { ...rest, size: screwSize(doc, screw) },
      );
    }
  }
  // Delete part steps forget its parts — a step left with none goes too.
  const gone = new Set([id]);
  for (const f of doc.features) {
    if (f.type !== "deletePart" || !f.partIds.some((p) => featureIdOfPart(p) === id)) continue;
    const partIds = f.partIds.filter((p) => featureIdOfPart(p) !== id);
    if (partIds.length) unlinked.set(f.id, { ...f, partIds });
    else gone.add(f.id);
  }
  const features = doc.features.filter((f) => !gone.has(f.id)).map((f) => unlinked.get(f.id) ?? f);
  const before = doc.features.slice(0, doc.rollbackIndex).filter((f) => gone.has(f.id)).length;
  const rollbackIndex = Math.min(doc.rollbackIndex - before, features.length);
  return { ...doc, features, rollbackIndex };
}

/** Swap a feature with its neighbour in the timeline (delta -1 = up, +1 = down). */
export function moveFeature(doc: Document, id: string, delta: -1 | 1): Document {
  const idx = doc.features.findIndex((f) => f.id === id);
  const j = idx + delta;
  if (idx < 0 || j < 0 || j >= doc.features.length) return doc;
  const features = [...doc.features];
  [features[idx], features[j]] = [features[j], features[idx]];
  return { ...doc, features };
}

function mapFeature(doc: Document, id: string, fn: (f: Feature) => Feature): Document {
  return { ...doc, features: doc.features.map((f) => (f.id === id ? fn(f) : f)) };
}

export function updateParam(doc: Document, id: string, name: string, value: string): Document {
  return mapFeature(doc, id, (f) => {
    if (f.type === "primitive") return { ...f, params: { ...f.params, [name]: value } };
    if (f.type === "extrude") {
      if (name === "distance") return { ...f, distance: value };
      if (name === "flip") return { ...f, flip: value === "true" };
      if (
        name === "extent" &&
        (value === "blind" ||
          value === "symmetric" ||
          value === "throughAll" ||
          value === "upToFace" ||
          value === "upToNext")
      ) {
        return { ...f, extent: value };
      }
      if (name === "offset") return { ...f, offset: value };
      if (name === "mode" && (value === "new" || value === "add" || value === "remove")) {
        // Through All is only meaningful for a cut (Remove); leaving New/Add reverts it.
        const extent = value !== "remove" && f.extent === "throughAll" ? "blind" : f.extent;
        return { ...f, mode: value, extent };
      }
    }
    if (f.type === "dressup") {
      if (name === "size") return { ...f, size: value };
      // Angle/flip only mean anything on a chamfer; a fillet ignores them.
      if (name === "angle" && f.op === "chamfer") return { ...f, angle: value };
      if (name === "flip" && f.op === "chamfer") return { ...f, flip: value === "true" };
    }
    if (f.type === "shell" && name === "thickness") return { ...f, thickness: value };
    if (f.type === "boolean" && name === "offset") return { ...f, offset: value };
    if (f.type === "boolean" && name === "keepTools") return { ...f, keepTools: value === "true" };
    if (f.type === "revolve" && name === "angle") return { ...f, angle: value };
    if (f.type === "gear" && name in DEFAULT_GEAR_PARAMS) return { ...f, params: { ...f.params, [name]: value } };
    if (f.type === "hole" && name in DEFAULT_HOLE_PARAMS) return { ...f, params: { ...f.params, [name]: value } };
    if (f.type === "screw" && name in DEFAULT_SCREW_PARAMS) return { ...f, params: { ...f.params, [name]: value } };
    if (f.type === "deletePart" && name === "restore") return { ...f, partIds: f.partIds.filter((p) => p !== value) };
    if (f.type === "thread" && name in DEFAULT_THREAD_PARAMS) return { ...f, params: { ...f.params, [name]: value } };
    if (f.type === "plane" && name === "offset") return { ...f, offset: value };
    if (f.type === "plane" && name === "angle") return { ...f, angle: value };
    if (f.type === "transform") {
      if (name === "tx" || name === "ty" || name === "tz" || name === "angle" || name === "scale") {
        return { ...f, [name]: value };
      }
      if (name === "axis" && (value === "x" || value === "y" || value === "z")) {
        return { ...f, axis: value };
      }
      if (name === "copy") return { ...f, copy: value === "true" };
    }
    if (f.type === "pattern") {
      if (
        name === "count1" ||
        name === "spacing1" ||
        name === "count2" ||
        name === "spacing2" ||
        name === "count" ||
        name === "angle"
      ) {
        return { ...f, [name]: value };
      }
      if (name === "flip1" || name === "flip2" || name === "symmetric") {
        return { ...f, [name]: value === "true" };
      }
    }
    return f;
  });
}

export function setSuppressed(doc: Document, id: string, suppressed: boolean): Document {
  return mapFeature(doc, id, (f) => ({ ...f, suppressed }));
}

export function renameFeature(doc: Document, id: string, name: string): Document {
  return mapFeature(doc, id, (f) => ({ ...f, name }));
}

export function setFeatureColor(doc: Document, id: string, color: number): Document {
  return mapFeature(doc, id, (f) => (isBodyFeature(f) ? { ...f, color } : f));
}

export function setFeatureOpacity(doc: Document, id: string, opacity: number): Document {
  return mapFeature(doc, id, (f) => (isBodyFeature(f) ? { ...f, opacity: clamp(opacity, 0, 1) } : f));
}

/** Hide/show a part or reference plane — a view toggle (skips rendering),
 *  distinct from suppress: the feature stays in the model, so anything built on
 *  it still resolves. */
export function setFeatureHidden(doc: Document, id: string, hidden: boolean): Document {
  return mapFeature(doc, id, (f) => (isHideableFeature(f) ? { ...f, hidden } : f));
}

export function setRollbackIndex(doc: Document, index: number): Document {
  const next = clamp(index, 0, doc.features.length);
  // Same place ⇒ the same document, so scrubbing the bar across a position it
  // already sits at (or releasing a drag where it started) adds no undo step.
  return next === doc.rollbackIndex ? doc : { ...doc, rollbackIndex: next };
}

// --- Variables ------------------------------------------------------------

/** The n-th letters-only name (0→a … 25→z, 26→aa …). Variable names can't
 *  contain digits, so we can't fall back to `var1`-style numbering. */
function letterName(n: number): string {
  let s = "";
  let k = n + 1;
  while (k > 0) {
    k--;
    s = String.fromCharCode(97 + (k % 26)) + s;
    k = Math.floor(k / 26);
  }
  return s;
}

// The variable operations work on anything that holds variables: a part
// document, or an assembly (AssemblyDoc), whose Variables panel is the same.
type WithVariables = { variables: Variable[] };

export function addVariable<T extends WithVariables>(doc: T): { doc: T; id: string } {
  const used = new Set(doc.variables.map((v) => v.name));
  let i = 0;
  while (used.has(letterName(i)) || RESERVED_NAMES.has(letterName(i))) i++;
  const id = uid();
  const variable = { id, name: letterName(i), expression: "0" };
  return { doc: { ...doc, variables: [...doc.variables, variable] }, id };
}

/** Validate a variable's name. Names may contain letters only (no digits,
 *  spaces, or symbols), must be non-empty, can't collide with a built-in
 *  constant/function, and must be unique. Returns one error message per
 *  offending variable id (keyed for the panel to flag the name field). */
/** Set the variable `name` to `expression`, making it if there's none: what
 *  the agent's set_variable does, on a part or an assembly. A new name is
 *  checked up front (letters only, not reserved, unique), so a bad one is an
 *  error rather than a variable silently left out of scope. */
export function setVariableByName<T extends WithVariables>(
  doc: T,
  name: string,
  expression: string,
): { doc: T; id: string } | { error: string } {
  const existing = doc.variables.find((v) => v.name === name);
  if (existing) return { doc: updateVariable(doc, existing.id, "expression", expression), id: existing.id };
  const nameError = validateVariableNames([...doc.variables, { id: "__candidate__", name, expression }])[
    "__candidate__"
  ];
  if (nameError)
    return {
      error: `Invalid variable name "${name}": ${nameError}. Variable names must be letters only — no digits, spaces, underscores, or reserved math names (pi, sin, …).`,
    };
  const r = addVariable(doc);
  return { doc: updateVariable(updateVariable(r.doc, r.id, "name", name), r.id, "expression", expression), id: r.id };
}

export function validateVariableNames(variables: Variable[]): Record<string, string> {
  const errors: Record<string, string> = {};
  const firstByName = new Map<string, string>();
  for (const v of variables) {
    const name = v.name;
    if (name.trim() === "") errors[v.id] = "Name can't be empty";
    else if (/\s/.test(name)) errors[v.id] = "Name can't contain spaces";
    else if (/[0-9]/.test(name)) errors[v.id] = "Name can't contain numbers";
    else if (!/^[A-Za-z]+$/.test(name)) errors[v.id] = "Name can't contain special characters";
    else if (RESERVED_NAMES.has(name)) errors[v.id] = `"${name}" is a reserved name`;
    else if (firstByName.has(name)) errors[v.id] = `Duplicate variable name "${name}"`;
    if (!firstByName.has(name)) firstByName.set(name, v.id);
  }
  return errors;
}

export function updateVariable<T extends WithVariables>(
  doc: T,
  id: string,
  field: "name" | "expression",
  value: string,
): T {
  return {
    ...doc,
    variables: doc.variables.map((v) => (v.id === id ? { ...v, [field]: value } : v)),
  };
}

/** Rename variable `id` to `name`, and the expressions that use it with it:
 *  the variables' own, and whatever `rewriteRest` rewrites (a part's features,
 *  see `renameInFeatures`; an assembly's mates). Only when both names are valid
 *  and `name` isn't another variable's: a rename to an empty, malformed or
 *  taken name just sets the name (flagged in the panel), as before, so a
 *  half-typed name can't rewrite anything. */
export function renameVariable<T extends WithVariables>(
  doc: T,
  id: string,
  name: string,
  rewriteRest: (doc: T, rename: (expr: string) => string) => T = (d) => d,
): T {
  const v = doc.variables.find((x) => x.id === id);
  if (!v || v.name === name) return doc;
  const old = v.name;
  const renamed = updateVariable(doc, id, "name", name);
  // validateVariableNames flags only the LATER of two same-named variables,
  // so "taken" is checked directly: renaming onto another's name must not
  // rewrite references to point at it.
  const taken = doc.variables.some((x) => x.id !== id && x.name === name);
  const oldValid = !validateVariableNames(doc.variables)[id];
  if (!oldValid || taken || validateVariableNames(renamed.variables)[id]) return renamed;
  const rename = (expr: string) => renameIdentifier(expr, old, name);
  const withVars = {
    ...renamed,
    variables: renamed.variables.map((x) => ({ ...x, expression: rename(x.expression) })),
  };
  return rewriteRest(withVars, rename);
}

/** The keys under which a part document stores expressions: every one holds
 *  an expression string wherever it appears (`params` and `exprs` are records
 *  of them). Anything else — names, ids, kinds, a sketch text's `value` — is
 *  never touched, so a variable named like a kind ("box") can't rewrite it. */
const EXPRESSION_KEYS = new Set([
  "expression",
  "expr",
  "distance",
  "count",
  "count1",
  "count2",
  "spacing1",
  "spacing2",
  "dx",
  "dy",
  "angle",
  "size",
  "thickness",
  "offset",
  "tx",
  "ty",
  "tz",
  "scale",
]);
const EXPRESSION_RECORDS = new Set(["params", "exprs"]);

/** A part document's features with every expression passed through `rename`
 *  (see EXPRESSION_KEYS). For `renameVariable`. */
export function renameInFeatures(doc: Document, rename: (expr: string) => string): Document {
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key && EXPRESSION_KEYS.has(key) ? rename(value) : value;
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (EXPRESSION_RECORDS.has(k) && v && typeof v === "object" && !Array.isArray(v))
          out[k] = Object.fromEntries(
            Object.entries(v).map(([pk, pv]) => [pk, typeof pv === "string" ? rename(pv) : pv]),
          );
        else out[k] = walk(v, k);
      }
      return out;
    }
    return value;
  };
  return { ...doc, features: walk(doc.features) as Document["features"] };
}

export function removeVariable<T extends WithVariables>(doc: T, id: string): T {
  return { ...doc, variables: doc.variables.filter((v) => v.id !== id) };
}

// --- Resolution -----------------------------------------------------------

export interface ResolveResult {
  features: ResolvedFeature[];
  /** featureId -> error message for features that failed to evaluate. */
  errors: Record<string, string>;
  /** Evaluated variable values, available to the UI. */
  scope: Scope;
  /** variableId -> error message (cycle / unknown reference / bad expression). */
  variableErrors: Record<string, string>;
  /** variableId -> error message for an invalid variable *name*. */
  variableNameErrors: Record<string, string>;
  /** Reference-plane frames (planeId -> frame), for rendering + sketch placement. */
  planeFrames: Map<string, PlaneFrameData>;
}

/** Evaluate variables in dependency order via fixpoint iteration; whatever can't
 *  resolve after no further progress is a cycle or an undefined reference.
 *  A part document's and an assembly's variables alike. */
export function evaluateVariables(variables: Variable[]): {
  scope: Scope;
  errors: Record<string, string>;
} {
  const scope: Scope = {};
  const errors: Record<string, string> = {};
  // Only well-named variables enter scope; an invalid name is flagged on the
  // name field separately (variableNameErrors) and isn't evaluated.
  const nameErrors = validateVariableNames(variables);
  let remaining = variables.filter((v) => !nameErrors[v.id]);

  let progressed = true;
  while (remaining.length > 0 && progressed) {
    progressed = false;
    const next: typeof remaining = [];
    for (const v of remaining) {
      try {
        scope[v.name] = evaluateExpression(v.expression, scope);
        progressed = true;
      } catch {
        next.push(v); // maybe an as-yet-unresolved dependency; retry next round
      }
    }
    remaining = next;
  }
  // Surface the real error for anything still unresolved.
  for (const v of remaining) {
    try {
      evaluateExpression(v.expression, scope);
    } catch (err) {
      errors[v.id] = String((err as Error).message ?? err);
    }
  }
  return { scope, errors };
}

/** Resolve the active (non-suppressed, pre-rollback) features to numeric params. */
export function resolveDocument(doc: Document): ResolveResult {
  const { scope, errors: variableErrors } = evaluateVariables(doc.variables);
  const variableNameErrors = validateVariableNames(doc.variables);
  const planeFrames = resolvePlanes(doc, scope);

  // Regenerate every sketch's derived geometry (offset/mirror) from its current
  // sources BEFORE region/profile detection, so extrude/revolve/sweep/loft see
  // up-to-date offset & mirror entities. `dDoc` is `doc` with derived sketches
  // applied; the per-feature lookups below read sketch geometry from it.
  const dDoc: Document = {
    ...doc,
    features: doc.features.map((f) => (f.type === "sketch" ? applyDerived(f, scope) : f)),
  };

  const active = doc.features.slice(0, doc.rollbackIndex).filter((f) => !f.suppressed);

  const features: ResolvedFeature[] = [];
  const errors: Record<string, string> = {};

  for (const f of active) {
    try {
      if (f.type === "primitive") {
        const params: Record<string, number> = {};
        for (const [name, expr] of Object.entries(f.params)) {
          params[name] = evaluateExpression(expr, scope);
        }
        features.push({ id: f.id, type: "primitive", kind: f.kind, params });
      } else if (f.type === "extrude") {
        const extent = f.extent ?? "blind";
        const distance = evaluateExpression(f.distance, scope);
        // A zero or negative distance builds a degenerate prism (OCCT surfaces
        // that as a raw exception, which means nothing to a user), so it's
        // rejected here — on the resolve path every route into the document
        // shares: the dialog, an agent op, and a param edit. Extents that
        // derive their own length ignore the field and aren't checked.
        if (extrudeUsesDistance(extent) && !(distance > 0))
          throw new Error("extrude: distance must be greater than zero.");
        // Every profile is lowered; the worker builds one tool per profile and,
        // for add/remove, sends each into the body it came from.
        const profiles = f.profiles.map((prof) => {
          let profile;
          if (prof.kind === "sketchRegion") {
            // Bake the sketch region's outline + plane frame so the kernel sees
            // only numbers.
            const sketch = dDoc.features.find((x) => x.id === prof.sketchId);
            if (sketch?.type !== "sketch") throw new Error("extrude: profile sketch not found");
            const region = detectSketchRegions(sketch.entities).find((r) => r.id === prof.regionId);
            if (!region) throw new Error("extrude: profile region not found");
            profile = {
              kind: "sketchRegion" as const,
              outline: region.outline,
              holes: region.holes,
              curves: regionCurves(region, sketch.entities),
              frame: frameOf(sketch.plane, planeFrames),
            };
          } else if (prof.kind === "sketchText") {
            // Bake the text entity's value/height/rotation/anchor + plane frame; the
            // worker re-builds the glyph wires (with counters/holes) and extrudes.
            const sketch = dDoc.features.find((x) => x.id === prof.sketchId);
            if (sketch?.type !== "sketch") throw new Error("extrude: text sketch not found");
            const ent = sketch.entities.find((e) => e.id === prof.textId);
            if (ent?.type !== "text") throw new Error("extrude: text entity not found");
            if (!ent.value.trim()) throw new Error("extrude: text is empty");
            profile = {
              kind: "sketchText" as const,
              value: ent.value,
              height: ent.height,
              rotation: ent.rotation ?? 0,
              anchor: ent.p,
              frame: frameOf(sketch.plane, planeFrames),
            };
          } else {
            // A body face: pass the source + persistent name (+ geometric
            // fingerprint); the worker re-finds the face against the running set.
            profile = {
              kind: "bodyFace" as const,
              sourceId: prof.featureId,
              faceName: prof.faceName,
              center: prof.center,
              normal: prof.normal,
            };
          }
          return profile;
        });
        // `?? "blind"` guards documents persisted before this field existed.
        // For "up to face", pass the target face reference (source body id +
        // persistent name + centroid fallback); the worker re-finds it.
        const upTo =
          f.extent === "upToFace" && f.upTo
            ? { sourceId: f.upTo.featureId, faceName: f.upTo.faceName, center: f.upTo.center, normal: f.upTo.normal }
            : undefined;
        const cutOffset = f.mode === "remove" && f.offset?.trim() ? evaluateExpression(f.offset, scope) : 0;
        features.push({
          id: f.id,
          type: "extrude",
          profiles,
          distance,
          flip: f.flip,
          extent,
          mode: f.mode,
          targetId: f.targetId,
          upTo,
          // Left off unless set on a Remove, so every other extrude keeps the
          // content key it had before the field existed.
          ...(cutOffset !== 0 ? { offset: cutOffset } : {}),
        });
      } else if (f.type === "dressup") {
        // A chamfer angle is optional (and fillets have none): leave it off the
        // resolved feature entirely when unset, so an unangled chamfer keeps the
        // same kernel content key it had before the field existed.
        const angled = f.op === "chamfer" && f.angle !== undefined && f.angle.trim() !== "";
        const angle = angled ? evaluateExpression(f.angle!, scope) : undefined;
        // OCCT can only cut a bevel that leaves both adjacent faces.
        if (angle !== undefined && (angle <= 0 || angle >= 90)) {
          throw new Error("Chamfer angle must be between 0 and 90°.");
        }
        features.push({
          id: f.id,
          type: "dressup",
          op: f.op,
          targets: f.targets.map((t) => ({
            targetId: t.targetId,
            edges: t.edges,
            edgeRefs: t.edgeRefs,
            // Omitted entirely when unused, so an edge-only dress-up keeps the
            // same kernel content key it had before faces were selectable.
            ...(t.faces?.length ? { faces: t.faces, faceRefs: t.faceRefs } : {}),
          })),
          size: evaluateExpression(f.size, scope),
          ...(angle !== undefined ? { angle } : {}),
          ...(angle !== undefined && f.flip ? { flip: true } : {}),
        });
      } else if (f.type === "shell") {
        features.push({
          id: f.id,
          type: "shell",
          targetId: f.targetId,
          faces: f.faces,
          faceRefs: f.faceRefs,
          thickness: evaluateExpression(f.thickness, scope),
        });
      } else if (f.type === "boolean") {
        if (f.operands.length < 2) throw new Error("A boolean needs at least two operands.");
        // Offset and keep-tools only mean something on a subtract; they're left
        // off the resolved feature otherwise (and when unset), so a boolean
        // keeps the kernel content key it had before these fields existed.
        const sub = f.op === "subtract";
        const offset = sub && f.offset?.trim() ? evaluateExpression(f.offset, scope) : 0;
        features.push({
          id: f.id,
          type: "boolean",
          op: f.op,
          operands: f.operands,
          ...(offset !== 0 ? { offset } : {}),
          ...(sub && f.keepTools ? { keepTools: true } : {}),
        });
      } else if (f.type === "transform") {
        // A zero or negative factor would collapse or invert the body (OCCT
        // happily builds either), so it's rejected here rather than baked.
        const scale = evaluateExpression(f.scale, scope);
        if (!(scale > 0)) throw new Error("transform: scale must be greater than zero.");
        // Bake the rotation axis to a world line. A world axis runs through the
        // pivot (so "rotate about Z" still spins the body on the spot); a sketch
        // line is its own line; a body edge lives in the B-rep, so it's carried
        // through for the worker exactly as revolve carries its edge axis.
        const ax = f.axis;
        let axisPart:
          | { axisOrigin: [number, number, number]; axisDir: [number, number, number] }
          | {
              axisEdge: { sourceId: string; edgeName?: string; mid?: [number, number, number]; length?: number };
            };
        if (typeof ax === "string") {
          axisPart = { axisOrigin: f.pivot, axisDir: worldAxisDir(ax) };
        } else if ("edge" in ax) {
          axisPart = {
            axisEdge: {
              sourceId: ax.edge.featureId,
              edgeName: ax.edge.edgeName,
              mid: ax.edge.mid,
              length: ax.edge.length,
            },
          };
        } else {
          axisPart = sketchLineAxis(dDoc, planeFrames, ax.sketchId, ax.entityId, "transform");
        }
        features.push({
          id: f.id,
          type: "transform",
          targetId: f.targetId,
          tx: evaluateExpression(f.tx, scope),
          ty: evaluateExpression(f.ty, scope),
          tz: evaluateExpression(f.tz, scope),
          angle: evaluateExpression(f.angle, scope),
          ...axisPart,
          scale,
          pivot: f.pivot,
          copy: f.copy,
        });
      } else if (f.type === "mirror") {
        // Bake the mirror plane to a point + normal the kernel can reflect about.
        const frame = frameOf(f.plane, planeFrames);
        features.push({ id: f.id, type: "mirror", targetId: f.targetId, origin: frame.origin, normal: frame.normal });
      } else if (f.type === "pattern") {
        // Bake every copy's rigid motion so the kernel just loops: linear →
        // world offsets (spacing × direction, grid = both counts crossed);
        // circular → rotation angles about a world line (or a body-face axis
        // carried through for the worker to resolve). Counts/angles share the
        // sketch pattern's helpers so the two levels can't disagree.
        const worldDir = (d: PatternDirRef): [number, number, number] => {
          if ("world" in d) return worldAxisDir(d.world);
          // Spacing is measured along this, so unlike an axis it has to be unit.
          const v = sketchLineAxis(dDoc, planeFrames, d.sketchId, d.entityId, "pattern: direction").axisDir;
          const len = Math.hypot(v[0], v[1], v[2]);
          return [v[0] / len, v[1] / len, v[2] / len];
        };
        if (f.kind === "linear") {
          if (!f.dir1) throw new Error("pattern: missing direction");
          const count1 = resolvePatternCount(f.count1 ?? "", scope);
          if (count1 === null) throw new Error("pattern: count must be 2 or more");
          const s1 = evaluateExpression(f.spacing1 ?? "0", scope) * (f.flip1 ? -1 : 1);
          if (!Number.isFinite(s1) || Math.abs(s1) < 1e-9) throw new Error("pattern: spacing must be non-zero");
          const d1 = worldDir(f.dir1);
          // The second direction is optional; without it the grid is 1×count1.
          let count2 = 1;
          let s2 = 0;
          let d2: [number, number, number] = [0, 0, 0];
          if (f.dir2) {
            const c2 = resolvePatternCount(f.count2 ?? "", scope);
            if (c2 === null) throw new Error("pattern: second count must be 2 or more");
            s2 = evaluateExpression(f.spacing2 ?? "0", scope) * (f.flip2 ? -1 : 1);
            if (!Number.isFinite(s2) || Math.abs(s2) < 1e-9)
              throw new Error("pattern: second spacing must be non-zero");
            count2 = c2;
            d2 = worldDir(f.dir2);
          }
          const offsets: [number, number, number][] = [];
          for (let j = 0; j < count2; j++) {
            for (let i = 0; i < count1; i++) {
              if (i === 0 && j === 0) continue; // the seed
              offsets.push([
                i * s1 * d1[0] + j * s2 * d2[0],
                i * s1 * d1[1] + j * s2 * d2[1],
                i * s1 * d1[2] + j * s2 * d2[2],
              ]);
            }
          }
          features.push({ id: f.id, type: "pattern", targetId: f.targetId, offsets });
        } else {
          if (!f.axis) throw new Error("pattern: missing axis");
          const count = resolvePatternCount(f.count ?? "", scope);
          if (count === null) throw new Error("pattern: count must be 2 or more");
          const totalDeg = evaluateExpression(f.angle ?? "360", scope);
          if (!Number.isFinite(totalDeg) || Math.abs(totalDeg) < 1e-9)
            throw new Error("pattern: angle must be non-zero");
          const angles = circularPatternAngles(count, totalDeg, f.symmetric);
          const axis = f.axis;
          if ("face" in axis) {
            features.push({
              id: f.id,
              type: "pattern",
              targetId: f.targetId,
              angles,
              axisFace: {
                sourceId: axis.face.featureId,
                faceName: axis.face.faceName,
                center: axis.face.center,
                normal: axis.face.normal,
              },
            });
          } else if ("world" in axis) {
            features.push({
              id: f.id,
              type: "pattern",
              targetId: f.targetId,
              angles,
              axisOrigin: [0, 0, 0],
              axisDir: worldDir({ world: axis.world }),
            });
          } else {
            features.push({
              id: f.id,
              type: "pattern",
              targetId: f.targetId,
              angles,
              ...sketchLineAxis(dDoc, planeFrames, axis.sketchId, axis.entityId, "pattern: axis"),
            });
          }
        }
      } else if (f.type === "revolve") {
        const angle = evaluateExpression(f.angle, scope);
        // A sketch-region profile bakes to an outline + its plane frame here; a
        // body-face profile is carried through as a reference (the B-rep lives in
        // the worker), so its plane — and with it the axis intersection below —
        // is only known there.
        const prof = f.profile;
        let revProfile: Extract<ResolvedFeature, { type: "revolve" }>["profile"];
        let frame: ResolvedFrame | null = null;
        if (prof.kind === "sketchRegion") {
          const sketch = dDoc.features.find((x) => x.id === prof.sketchId);
          if (sketch?.type !== "sketch") throw new Error("revolve: profile sketch not found");
          const region = detectSketchRegions(sketch.entities).find((r) => r.id === prof.regionId);
          if (!region) throw new Error("revolve: profile region not found");
          frame = frameOf(sketch.plane, planeFrames);
          revProfile = {
            kind: "sketchRegion",
            outline: region.outline,
            holes: region.holes,
            curves: regionCurves(region, sketch.entities),
            frame,
          };
        } else {
          revProfile = {
            kind: "bodyFace",
            sourceId: prof.featureId,
            faceName: prof.faceName,
            center: prof.center,
            normal: prof.normal,
          };
        }
        // Bake the axis. A sketch line (its two endpoints) resolves to a world
        // line whatever the profile is. A plane needs the PROFILE plane to
        // intersect with: known here for a sketch region, deferred to the worker
        // (as `axisPlane`) for a body face. A body-face axis is always deferred —
        // it can't be resolved without kernel geometry.
        const axis = f.axis;
        let axisPart:
          | { axisOrigin: [number, number, number]; axisDir: [number, number, number] }
          | { axisPlane: ResolvedFrame }
          | {
              axisEdge: { sourceId: string; edgeName?: string; mid?: [number, number, number]; length?: number };
            }
          | {
              axisFace: {
                sourceId: string;
                faceName?: string;
                center: [number, number, number];
                normal?: [number, number, number];
              };
            };
        if ("edge" in axis) {
          // A straight body edge IS the axis line, but its endpoints live in the
          // B-rep — carried through for the worker to read.
          axisPart = {
            axisEdge: {
              sourceId: axis.edge.featureId,
              edgeName: axis.edge.edgeName,
              mid: axis.edge.mid,
              length: axis.edge.length,
            },
          };
        } else if ("face" in axis) {
          axisPart = {
            axisFace: {
              sourceId: axis.face.featureId,
              faceName: axis.face.faceName,
              center: axis.face.center,
              normal: axis.face.normal,
            },
          };
        } else if ("plane" in axis) {
          const axisFrame = frameOf(axis.plane, planeFrames);
          if (!frame) {
            axisPart = { axisPlane: axisFrame };
          } else {
            const line = planeIntersectionLine(axisFrame, frame);
            if (!line) throw new Error("revolve: axis plane is parallel to the profile plane (no intersection line)");
            axisPart = { axisOrigin: line.origin, axisDir: line.dir };
          }
        } else {
          axisPart = sketchLineAxis(dDoc, planeFrames, axis.sketchId, axis.entityId, "revolve: axis");
        }
        features.push({
          id: f.id,
          type: "revolve",
          profile: revProfile,
          angle,
          symmetric: f.symmetric ?? false,
          ...axisPart,
        });
      } else if (f.type === "sweep") {
        const sketch = dDoc.features.find((x) => x.id === f.profile.sketchId);
        if (sketch?.type !== "sketch") throw new Error("sweep: profile sketch not found");
        const region = detectSketchRegions(sketch.entities).find((r) => r.id === f.profile.regionId);
        if (!region) throw new Error("sweep: profile region not found");
        const frame = frameOf(sketch.plane, planeFrames);
        // Bake the path entity to 2D points (+ a smooth flag) in its own frame.
        const pathSketch = dDoc.features.find((x) => x.id === f.path.sketchId);
        if (pathSketch?.type !== "sketch") throw new Error("sweep: path sketch not found");
        const pe = pathSketch.entities.find((e) => e.id === f.path.entityId);
        if (!pe) throw new Error("sweep: path entity not found");
        let points: [number, number][];
        let smooth = false;
        // A spline path carries its exact cubic-Bézier spans (the SAME curve the
        // sketch draws — see `splineBeziers`), so the spine matches the sketch
        // exactly. An arc is sampled + `smooth` (kernel fits a B-spline); a line
        // is a plain polyline.
        let beziers: { c1: [number, number]; c2: [number, number]; end: [number, number] }[] | undefined;
        if (pe.type === "line") points = [pe.a, pe.b];
        else if (pe.type === "arc") {
          points = sampleArc(pe.c, pe.r, pe.start, pe.end, 32);
          smooth = true;
        } else if (pe.type === "spline") {
          const { start, spans } = splineBeziers(pe.points);
          points = [start, ...spans.map((s) => s.end)];
          beziers = spans;
          smooth = true;
        } else throw new Error("sweep: path must be a line, arc, or spline");
        if (points.length < 2) throw new Error("sweep: path needs at least 2 points");
        // Prefer exact boundary curves so a circular/arc cross-section sweeps as
        // a smooth tube, not a faceted polygon; fall back to the polyline outline.
        const curves = regionProfileSegments(region, sketch.entities);
        features.push({
          id: f.id,
          type: "sweep",
          profile: {
            kind: "sketchRegion",
            outline: region.outline,
            frame,
            ...(curves && { segmentStart: curves.start, segments: curves.segments }),
          },
          path: { points, smooth, beziers, frame: frameOf(pathSketch.plane, planeFrames) },
        });
      } else if (f.type === "loft") {
        if (f.profiles.length < 2) throw new Error("loft: needs at least 2 sections");
        const profiles = f.profiles.map((p) => {
          const sketch = dDoc.features.find((x) => x.id === p.sketchId);
          if (sketch?.type !== "sketch") throw new Error("loft: section sketch not found");
          const region = detectSketchRegions(sketch.entities).find((r) => r.id === p.regionId);
          if (!region) throw new Error("loft: section region not found");
          return {
            kind: "sketchRegion" as const,
            outline: region.outline,
            curves: regionCurves({ ...region, holes: undefined }, sketch.entities),
            frame: frameOf(sketch.plane, planeFrames),
          };
        });
        features.push({ id: f.id, type: "loft", profiles });
      } else if (f.type === "import") {
        features.push({ id: f.id, type: "import", source: f.source });
      } else if (f.type === "gear") {
        features.push(resolveGear(dDoc, f, scope, planeFrames));
      } else if (f.type === "screw") {
        features.push(resolveScrew(dDoc, f, scope, planeFrames));
      } else if (f.type === "hole") {
        features.push(resolveHole(f, sketchIn(dDoc), scope, planeFrames));
      } else if (f.type === "thread") {
        features.push(resolveThread(f, scope));
      } else if (f.type === "deletePart") {
        features.push({ id: f.id, type: "deletePart", partIds: f.partIds });
      } else if (f.type === "sketch" || f.type === "plane") {
        // No body of their own. A sketch is consumed by the features built on it
        // (and its derived geometry was applied into `dDoc` above); a plane is
        // resolved by `resolvePlanes` before this loop, into `planeFrames`.
      } else {
        // A feature kind that reaches neither branch would never be resolved, so
        // it would never reach the worker and never build — the timeline would
        // show it doing nothing, with no error anywhere. This is that bug's
        // compile-time end; the throw itself is caught below and surfaces as the
        // feature's own error, which is the right place for it to show up.
        assertNever(f, "feature type");
      }
    } catch (err) {
      errors[f.id] = String((err as Error).message ?? err);
    }
  }

  return { features, errors, scope, variableErrors, variableNameErrors, planeFrames };
}
