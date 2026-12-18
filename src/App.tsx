import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { KernelClient } from "./kernel/KernelClient";
import { assertNever } from "./lib/assertNever";
import { clamp } from "./lib/clamp";
import { formatRounded3 } from "./lib/format";
import { useUpdateAvailable } from "./useVersionCheck";
import { WhatsNewLine } from "./ui/WhatsNewLine";
import { useWhatsNewSinceLastVisit } from "./useWhatsNew";
import {
  addBoolean,
  addExtrude,
  addFeature,
  addImport,
  addLoft,
  addMirror,
  addPlane,
  addSweep,
  addDerivedOp,
  setDerivedOffsetDistance,
  addSketch,
  addSketchConstraints,
  addSketchEntities,
  addVariable,
  seedDocument,
  genId,
  moveFeature,
  removeFeature,
  deletePart,
  removeSketchConstraint,
  removeSketchEntity,
  removeVariable,
  renameInFeatures,
  renameVariable,
  resolveDocument,
  setFeatureHidden,
  setRollbackIndex,
  setSketchConstraints,
  setSketchEntities,
  setSuppressed,
  setTransform,
  updateBoolean,
  updateExtrude,
  updateMirror,
  updateParam,
  updatePlane,
  updateVariable,
} from "./document/document";
import {
  bodyCenter,
  edgeFingerprint,
  edgeLine,
  edgeNameOf,
  faceCentroid,
  faceNameOf,
  faceNormal,
  reflectionMappers,
  rotationMappers,
  transformMeshPayload,
} from "./geom/meshQuery";
import {
  bodyUnderRegion,
  lineLineIntersection,
  moveSketchPoints,
  rayFromCorner,
  sketchBoundsCenter,
} from "./sketch/sketchGeom";
import {
  dxfScaleOf,
  guessDxfUnits,
  parseDxfToEntities,
  sketchEntitiesBounds,
  type DxfUnitsKey,
} from "./document/dxfImport";
import {
  applyDerivedToSketch,
  applyEntityExprs,
  circularPatternAngles,
  projectedEntityFromPolyline,
  projectedPointEntity,
  resolvePatternCenter,
  resolvePatternCount,
  sameProjectedEntities,
} from "./document/derived";
import { DEFAULT_SOLID_COLOR, hexToColor, setNewBodyColorPreference } from "./document/colors";
import { featureIdOfPart, isSubPart, partAppearance, setPartAppearance } from "./document/parts";
import type {
  DerivedOp,
  ProjectRef,
  Document,
  FaceRef,
  Feature,
  ExtrudeExtent,
  ExtrudeMode,
  ExtrudeProfile,
  FeatureKind,
  UpToFaceRef,
  PatternAxisRef,
  DistanceRef,
  PatternDirRef,
  PlaneFeature,
  PlaneImage,
  PlaneMethod,
  PointRef,
  HolePointRef,
  RevolveProfile,
  SketchConstraint,
  SketchEntity,
  SketchFeature,
  ThreadFaceRef,
  Vec2,
} from "./document/types";
import { measureBetween, resolveSide } from "./sketch/distanceDim";
import {
  planCoincident,
  coincidentEnabled as coincidentIsEnabled,
  type CoincidentCurve,
} from "./sketch/coincidentSelection";
import { pinConstraints } from "./sketch/snapPins";
import type { BooleanOp, MeshedFaces, ShapeMeshPayload } from "./kernel/types";
import { meshBounds } from "./viewport/meshBounds";
import { solveSketch } from "./sketch/solver";
import { isVariableExpression, relinkDimensions, sketchesNeedingRelink } from "./document/dimensionExpr";
import { measureSelection } from "./selection/measure";
import {
  PLANES,
  angledFrame,
  frameOf,
  midplaneFrame,
  offsetFrame,
  planeRefLabel,
  planeResolves,
  planeThrough3Points,
  uvToWorld,
  worldToUv,
  type PlaneFrameData,
  type SketchPlaneId,
  type SketchPlaneRef,
} from "./document/planes";
import { DEFAULT_SECTION_VIEW, type SectionViewState } from "./document/sectionView";
import { evaluateExpression } from "./document/expression";
import { parseNumericField, validatePositiveField } from "./document/numericField";
import { DEFAULT_DATUM_VISIBILITY, type DatumVisibility } from "./document/datumVisibility";
import {
  calibrateImage,
  imageCorners,
  placeImage,
  planeImageError,
  sameModel,
  setDatumImage,
  withoutPictures,
} from "./document/planeImage";
import type { RenderPlaneImage } from "./viewport/planeImageLayer";
import { validateDressUpDialog } from "./document/dressUpValidation";
import { dressUpTargetsFromPicks } from "./document/dressUpTarget";
import { validateShellThickness } from "./document/shellValidation";
import { validateExtrudeDistance, extrudeUsesDistance } from "./document/extrudeValidation";
import { shellBodyFromSelection, toggleShellFace, retargetShell } from "./document/shellTarget";
import { transformAxisLabel, transformAxisLine } from "./document/transformAxis";
import { detectSketchRegions } from "./document/regions";
import { applyExtend, applyTrim, planExtend, planTrim } from "./document/trimOps";
import { extrudeProfilesFromPicks, isExtrudePick, toggleExtrudePick } from "./document/extrudeProfiles";
import { dressUpPickBody, toggleDressUpPick } from "./document/dressUpTarget";
import { FEATURE_DEFS, FEATURE_KINDS, featureTypeLabel } from "./document/featureDefs";
import { DocumentsDialog } from "./ui/DocumentsDialog";
import { DriveDialog, DriveStatusButton } from "./ui/DriveDialog";
import { useDriveSync } from "./sync/useDriveSync";
import { ReportDialog } from "./ui/ReportDialog";
import { SettingsDialog } from "./ui/SettingsDialog";
import { useSettings } from "./settings/useSettings";
import { shortcutHint, shortcutName } from "./settings/shortcuts";
import type { ShortcutId } from "./settings/shortcuts";
import {
  arcFrom3,
  circleFrom3,
  connectedEntityIds,
  detectSingleChain,
  fitProjectedPolyline,
  fittedToEntity,
  loopSegments,
  mirrorEntity,
  offsetChain,
  rectangleCorners,
  rectangleFromCenter,
  regularPolygon,
  rotateEntity,
  translateEntity,
  type ChainEdge,
  type OffsetPrimitive,
} from "./document/sketchTools";
import { useHistory } from "./hooks/useHistory";
import { useShortcutHandler } from "./settings/useShortcutHandler";
import { useSketchSession } from "./hooks/useSketchSession";
import { useTransformSession } from "./hooks/useTransformSession";
import { useDressUpDialog } from "./hooks/useDressUpDialog";
import { useShellDialog } from "./hooks/useShellDialog";
import { usePatternDialog } from "./hooks/usePatternDialog";
import { useRevolveDialog } from "./hooks/useRevolveDialog";
import { useGearDialog } from "./hooks/useGearDialog";
import { useHoleDialog } from "./hooks/useHoleDialog";
import { useThreadDialog } from "./hooks/useThreadDialog";
import { matchThread, threadDims, type ThreadDims } from "./document/threadFeature";
import { roundWallOfMesh, type RoundWall } from "./geom/roundWall";
import { useScrewDialog } from "./hooks/useScrewDialog";
import { ringMesh } from "./hooks/ghostMove";
import {
  holeDims,
  holePlacement,
  holePointAt,
  holeProfile,
  holeTarget,
  sameHolePoint,
  type HoleDims,
} from "./document/hole";
import { screwDims, screwSize, type ScrewDims } from "./document/screw";
import { gearReadout, gearSizing, meshCandidates } from "./document/gear";
import { usePersistedDocuments } from "./hooks/usePersistedDocuments";
import { useAgentBridge } from "./agent/useAgentBridge";
import { READ_ONLY, VIEW_SHARE_ID } from "./share/viewMode";
import { nudgeViewOnly, useViewOnlyHint } from "./share/viewOnlyHint";
import { ReadOnlyDialogsContext } from "./ui/dialogReadOnly";
import { COPY_PARAM, copyBundleIntoWorkspace, takeCopyResult, type CopyResult } from "./share/boot";
import { useShareUpdate } from "./share/useShareUpdate";
import { useViewerUpdate } from "./share/useViewerUpdate";
import { ShareUpdateDialog } from "./share/ShareUpdateDialog";
import { ForkStatusLine } from "./share/ForkStatus";
import type { PendingUpdate } from "./share/updateOps";
import { versionDate } from "./share/update";
import type { BuildCheck } from "./share/buildCheck";
import { ShareDialog } from "./share/ShareDialog";
import { BuildProgress } from "./ui/BuildProgress";
import {
  SHOW_BUILD_PROGRESS_FOR_OWN_DOCUMENTS,
  assemblyProgress,
  partProgress,
  type NamedStep,
} from "./ui/buildProgressModel";
import { makeThumbnail } from "./share/thumbnail";
import { SharedLinksDialog } from "./share/SharedLinksDialog";
import { useShares } from "./share/useShares";
import type { AgentContext, AgentMesh, RegenSettle } from "./agent/commands";
import { settleAssembly } from "./agent/assemblySummary";
import { readSource } from "./assembly/useAssemblySources";
import type { AssemblyAgentState } from "./agent/assemblySummary";
import {
  BodyIcon,
  BooleanIcon,
  BoxIcon,
  ChamferIcon,
  ConstructionIcon,
  CylinderIcon,
  ExtrudeIcon,
  FilletIcon,
  GearIcon,
  HoleIcon,
  HorizontalIcon,
  LoftIcon,
  MirrorIcon,
  OffsetIcon,
  ParallelIcon,
  PatternIcon,
  PlaneIcon,
  RevolveIcon,
  ScrewIcon,
  ShellIcon,
  SketchIcon,
  SphereIcon,
  SweepIcon,
  ThreadIcon,
  TransformIcon,
  VerticalIcon,
} from "./ui/icons";
import { BooleanDialog } from "./ui/BooleanDialog";
import { PatternDialog } from "./ui/PatternDialog";
import { ExtrudeDialog } from "./ui/ExtrudeDialog";
import { ShellDialog } from "./ui/ShellDialog";
import {
  DialogBaselines,
  dialogBusyHint,
  featureShortcutVerdict,
  type OpenFeatureDialog,
} from "./ui/dialogShortcutGuard";
import { DressUpDialog } from "./ui/DressUpDialog";
import { buildDressUpGroups, dressUpCountLabel, groupPickRows, type PickRowSpec } from "./ui/pickRows";
import { DatumPlaneDialog } from "./ui/DatumPlaneDialog";
import { PlaneDialog } from "./ui/PlaneDialog";
import { TransformArmingDialog, TransformDialog } from "./ui/TransformDialog";
import { RevolveDialog } from "./ui/RevolveDialog";
import { GearDialog } from "./ui/GearDialog";
import { HoleDialog } from "./ui/HoleDialog";
import { ThreadDialog } from "./ui/ThreadDialog";
import { ScrewDialog } from "./ui/ScrewDialog";
import { MirrorDialog } from "./ui/MirrorDialog";
import { DxfImportDialog } from "./ui/DxfImportDialog";
import { LoftDialog } from "./ui/LoftDialog";
import { SweepDialog } from "./ui/SweepDialog";
import { PickSlot } from "./ui/PickSlot";
import { DraggableDialog } from "./ui/DraggableDialog";
import { DimensionOverlay, type DimSpec } from "./ui/DimensionOverlay";
import { DimValueInput, type VarOption } from "./ui/DimValueInput";
import { ExprVariables } from "./ui/exprVariables";
import { DraftSizeField } from "./ui/DraftSizeField";
import { draftCursorStore } from "./ui/draftCursorStore";
import { FeatureTree } from "./ui/FeatureTree";
import { EditPanel } from "./ui/EditPanel";
import { OverflowColumn, type ColumnSlot } from "./ui/OverflowColumn";
import { OverflowToolbar } from "./ui/OverflowToolbar";
import type { ToolbarChoice, ToolbarItem, ToolbarRow } from "./ui/toolbarOverflow";
import { ParamEditor } from "./ui/ParamEditor";
import { SolidsList } from "./ui/SolidsList";
import { VariablesSection } from "./ui/VariablesPanel";
import { featureIdOf, sameSelection, type DatumId, type Selection, type SelectionFilter } from "./selection/types";
import { REPO_URL } from "./lib/repo";
import { previewName } from "./lib/site";
import { isUntitled } from "./storage/docNames";
import { listMeta } from "./storage/db";
import { ancestorsOf, listFolders, onFoldersChanged } from "./storage/folders";
import { Viewport } from "./viewport/Viewport";
import type { AssemblyDoc } from "./assembly/types";
import { AssemblyPanel } from "./assembly/AssemblyPanel";
import { InsertDialog } from "./assembly/InsertDialog";
import { MoveDialog } from "./assembly/MoveDialog";
import { AnimateAllDialog, AnimateDialog } from "./assembly/AnimateDialog";
import { AnimateLauncher } from "./assembly/AnimateLauncher";
import { RelationDialog } from "./assembly/RelationDialog";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { DuplicateDialog } from "./assembly/DuplicateDialog";
import { MeasurePanel } from "./ui/MeasurePanel";
import { animatableDofs } from "./assembly/animate";
import { renameInMates, removeInstances, updateInstance, updateMate } from "./assembly/assembly";
import { MateDialog } from "./assembly/MateDialog";
import { useAssemblyWorkspace } from "./assembly/useAssemblyWorkspace";
import { InterferenceIcon, MateIcon } from "./assembly/MateIcon";
import { InterferenceDialog } from "./assembly/InterferenceDialog";
import { MATE_TYPES } from "./assembly/mateTypes";
import type { BuildDocument } from "./assembly/useAssemblySources";
import type {
  ExtrudeGizmo,
  FeatureMesh,
  GhostMesh,
  RevolveAxisPick,
  SketchTool,
  TransformEdit,
  TransformMode,
  ViewName,
  ViewportApi,
  PlacementPick,
} from "./viewport/types";
import "./App.css";

// Non-null on a Pages preview: the branch it was deployed from, shown in the topbar.
const PREVIEW = typeof location !== "undefined" ? previewName(location.hostname) : null;

/** Log each regen's end-to-end round-trip time to the console. Off by default;
 *  enable with `?perf` in the URL to objectively compare responsiveness. */
const PERF_LOG = typeof location !== "undefined" && location.search.includes("perf");

/** The grouped layout's split buttons and the tools in each, first = the face
 *  until another is used (see groupedModelTools). */
const SPLIT_TOOLS = {
  form: ["revolve", "sweep", "loft"],
  cut: ["hole", "thread", "shell"],
  symmetry: ["mirror", "pattern"],
} as const;
/** Which split button each tool lives in: using the tool, by any route and in
 *  either layout, makes it that button's face. */
const TOOL_SPLIT: Record<string, string> = Object.fromEntries(
  Object.entries(SPLIT_TOOLS).flatMap(([slot, ids]) => ids.map((id) => [id, slot])),
);

// DXF has no reliable notion of physical units — imported coordinates are bare
// numbers. We convert to Open Poly's millimetres with a scale the user picks;
// the $INSUNITS header code (when present) preselects the likely source unit.

/** Icons for the Body menu's primitives. */
const PRIMITIVE_ICONS: Record<FeatureKind, ReactNode> = {
  box: <BoxIcon />,
  cylinder: <CylinderIcon />,
  sphere: <SphereIcon />,
};

// The geometric constraints grouped behind the one toolbar button, in flyout
// order. (Dimensional constraints and the construction toggle stay separate.)
type ConstraintKind = "horizontal" | "vertical" | "parallel" | "perpendicular" | "equal" | "coincident" | "tangent";
const CONSTRAINT_ORDER: readonly ConstraintKind[] = [
  "horizontal",
  "vertical",
  "parallel",
  "perpendicular",
  "equal",
  "coincident",
  "tangent",
];
const CONSTRAINT_NAME: Record<ConstraintKind, string> = {
  horizontal: "Horizontal",
  vertical: "Vertical",
  parallel: "Parallel",
  perpendicular: "Perpendicular",
  equal: "Equal",
  coincident: "Coincident",
  tangent: "Tangent",
};

/** Human-readable label for a sketch constraint (for the constraints list). */
const constraintLabel = (c: SketchConstraint): string => {
  switch (c.type) {
    case "horizontal":
      return "Horizontal";
    case "vertical":
      return "Vertical";
    case "parallel":
      return "Parallel";
    case "perpendicular":
      return "Perpendicular";
    case "equal":
      return "Equal";
    case "distance":
      return `Length ${formatRounded3(c.value)}`;
    case "distanceBetween":
      return `Distance ${formatRounded3(c.value)}`;
    case "radius":
      return `Radius ${formatRounded3(c.value)}`;
    case "diameter":
      return `Diameter ${formatRounded3(c.value)}`;
    case "angle":
      return `Angle ${formatRounded3(c.value)}°`;
    case "tangent":
      return "Tangent";
    case "coincident":
      return "origin" in c.a || "origin" in c.b ? "Coincident (origin)" : "Coincident";
    case "pointOnLine":
      return "origin" in c.point ? "On line (origin)" : "Point on line";
    case "pointOnCircle":
      return "Point on circle";
    case "midpoint":
      return "Midpoint";
  }
};

/** The uv position a PointRef resolves to in its sketch, or null if it can't be
 *  resolved (a `{fixed}` external point resolves to its stored uv). Used to drop
 *  a point marker where a constraint acts. */
const pointRefUv = (entities: SketchEntity[], ref: PointRef): Vec2 | null => {
  if ("origin" in ref) return [0, 0];
  if ("fixed" in ref) return ref.fixed;
  const e = entities.find((x) => x.id === ref.entity);
  if (!e) return null;
  if (e.type === "line") return ref.at === "b" ? e.b : e.a;
  if (e.type === "point") return e.p;
  if (e.type === "circle") return e.c;
  if (e.type === "arc") {
    if (ref.at === "c") return e.c;
    const ang = ref.at === "b" ? e.end : e.start;
    return [e.c[0] + e.r * Math.cos(ang), e.c[1] + e.r * Math.sin(ang)];
  }
  return null;
};

/** The sketch entities + points a constraint references, as viewport Selections,
 *  so hovering the constraint in the list lights them up. Entity refs become
 *  `sketchEntity`; point refs become a precise `sketchPoint` marker (plus the
 *  owning line/target entity for context). */
const constraintSelections = (sketchId: string, entities: SketchEntity[], c: SketchConstraint): Selection[] => {
  const ent = (entityId: string): Selection => ({ kind: "sketchEntity", sketchId, entityId });
  const pt = (ref: PointRef): Selection[] => {
    const uv = pointRefUv(entities, ref);
    const out: Selection[] = uv ? [{ kind: "sketchPoint", sketchId, point: uv }] : [];
    if ("entity" in ref) out.push(ent(ref.entity));
    return out;
  };
  const dist = (ref: DistanceRef): Selection[] => (ref.on === "point" ? pt(ref.ref) : [ent(ref.entity)]);
  switch (c.type) {
    case "horizontal":
    case "vertical":
    case "distance":
    case "radius":
    case "diameter":
      return [ent(c.entity)];
    case "parallel":
    case "perpendicular":
    case "equal":
    case "tangent":
    case "angle":
      return [ent(c.a), ent(c.b)];
    case "distanceBetween":
      return [...dist(c.a), ...dist(c.b)];
    case "coincident":
      return [...pt(c.a), ...pt(c.b)];
    case "pointOnLine":
      return [...pt(c.point), ent(c.line)];
    case "pointOnCircle":
      return [...pt(c.point), ent(c.circle)];
    case "midpoint":
      return [...pt(c.point), ent(c.target)];
  }
};

/** True when this face is one facet of a FACETED round wall rather than a plain
 *  flat face. Round walls here are polygonal prisms (the kernel's
 *  facetedCylinderShape, and extruded circles), so what looks and picks like a
 *  cylindrical face is a strip whose tessellation is perfectly planar. The mesh
 *  already groups the whole wall — `clusterId` is what makes one click select
 *  the surface instead of a slice — so the test is that the cluster has several
 *  facets whose normals all share a perpendicular, i.e. they wrap an axis. The
 *  kernel then fits that axis exactly (facetedWallAxis); this is only the
 *  pick-time filter that keeps a genuinely flat face out. */
function isFacetedWall(faces: MeshedFaces, faceId: number): boolean {
  const g = faces.faceGroups?.find((fg) => fg.faceId === faceId);
  if (!g || g.clusterId === undefined) return false;
  const normals: [number, number, number][] = [];
  for (const fg of faces.faceGroups!) {
    if (fg.clusterId !== g.clusterId) continue;
    const n = faceNormal(faces, fg.faceId);
    if (!n) return false; // a curved member: a blend, not a faceted wall
    normals.push(n);
  }
  if (normals.length < 3) return false;
  let axis: [number, number, number] | null = null;
  let best = 0;
  for (let i = 1; i < normals.length; i++) {
    const [a, b] = [normals[0], normals[i]];
    const x: [number, number, number] = [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    const m = Math.hypot(x[0], x[1], x[2]);
    if (m > best) {
      best = m;
      axis = [x[0] / m, x[1] / m, x[2] / m];
    }
  }
  if (!axis || best < 1e-3) return false;
  return normals.every((n) => Math.abs(n[0] * axis![0] + n[1] * axis![1] + n[2] * axis![2]) < 1e-3);
}

/** How a picked mirror plane reads in its slot: datums and reference planes by
 *  name, a body face by the body it belongs to (`planeRefLabel` says only
 *  "Face", which is no help when several bodies are on screen). */
function mirrorPlaneLabel(ref: SketchPlaneRef, doc: Document): string {
  if (ref.kind === "face") return `${doc.features.find((f) => f.id === ref.featureId)?.name ?? "Body"} · face`;
  if (ref.kind === "plane") return doc.features.find((f) => f.id === ref.planeId)?.name ?? "Reference plane";
  return planeRefLabel(ref);
}

/** Where a gear is, as its Location slot names it: the sketch point it's
 *  centred on, the face it's on, or the plane (centred on its origin). */
function gearLocationLabel(plane: SketchPlaneRef, center: HolePointRef | undefined, doc: Document): string {
  if (center && !("uv" in center)) {
    const sk = doc.features.find((f) => f.id === center.sketchId);
    return `${sk?.name ?? "Sketch"} · ${center.at === "point" ? "point" : center.at}`;
  }
  return mirrorPlaneLabel(center && "uv" in center && center.plane ? center.plane : plane, doc);
}

/** A `"datum:<id>"` / `"plane:<featureId>"` dropdown key as a plane reference.
 *  Module scope on purpose: it is pure, and as a `const` inside the component it
 *  sat in the temporal dead zone of the render-time memos that need it. */
const planeKeyToRef = (key: string): SketchPlaneRef =>
  key.startsWith("plane:")
    ? { kind: "plane", planeId: key.slice(6) }
    : { kind: "datum", id: key.slice(6) as SketchPlaneId };

/** Saves a Blob to the user's machine via a throwaway anchor element. */
function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** Strips characters that are awkward in filenames across platforms. */
const safeFilename = (name: string) => name.replace(/[^a-z0-9_-]+/gi, "_");

const DATUM_ROWS: { id: DatumId; kind: string; label: string }[] = [
  { id: "origin", kind: "Point", label: "Origin" },
  { id: "plane-top", kind: "Plane", label: "Top" },
  { id: "plane-front", kind: "Plane", label: "Front" },
  { id: "plane-right", kind: "Plane", label: "Right" },
];

// `name` is the plain-text name the More flyout lists and searches on (the
// label is an icon, the title a full sentence).
// `shortcut` names this tool's row in the shortcut table (src/settings/
// shortcuts.ts) — the keyboard binding and the `sc` hint both come from there,
// so a letter is never typed twice. The `title` sentences still spell their key
// out in prose, which reads better than a glyph mid-sentence.
const SKETCH_TOOLS: {
  tool: SketchTool;
  label: ReactNode;
  name: string;
  title: string;
  shortcut: ShortcutId;
  sc: string;
}[] = [
  {
    tool: "select",
    label: "↖",
    name: "Select",
    title: `Select (${shortcutName("sketch.select")})`,
    shortcut: "sketch.select",
    sc: shortcutHint("sketch.select"),
  },
  {
    tool: "line",
    label: "╱",
    name: "Line",
    title: `Line (${shortcutName("sketch.line")})`,
    shortcut: "sketch.line",
    sc: shortcutHint("sketch.line"),
  },
  {
    tool: "rect-corner",
    label: "▭",
    name: "Rectangle: 2 corners",
    title: `Rectangle: 2 corners (${shortcutName("sketch.rectCorner")})`,
    shortcut: "sketch.rectCorner",
    sc: shortcutHint("sketch.rectCorner"),
  },
  {
    tool: "rect-center",
    label: "⊞",
    name: "Rectangle: center",
    title: `Rectangle: center + corner (${shortcutName("sketch.rectCenter")})`,
    shortcut: "sketch.rectCenter",
    sc: shortcutHint("sketch.rectCenter"),
  },
  {
    tool: "circle-center",
    label: "○",
    name: "Circle: center + radius",
    title: `Circle: center + radius (${shortcutName("sketch.circleCenter")})`,
    shortcut: "sketch.circleCenter",
    sc: shortcutHint("sketch.circleCenter"),
  },
  {
    tool: "circle-3p",
    label: "◔",
    name: "Circle: 3 points",
    title: `Circle: 3 points (${shortcutName("sketch.circle3p")})`,
    shortcut: "sketch.circle3p",
    sc: shortcutHint("sketch.circle3p"),
  },
  {
    tool: "polygon",
    label: "⬢",
    name: "Polygon",
    title: `Regular polygon (${shortcutName("sketch.polygon")})`,
    shortcut: "sketch.polygon",
    sc: shortcutHint("sketch.polygon"),
  },
  {
    tool: "arc-3p",
    label: "⌒",
    name: "Arc",
    title: `Arc: 3 points (${shortcutName("sketch.arc")})`,
    shortcut: "sketch.arc",
    sc: shortcutHint("sketch.arc"),
  },
  {
    tool: "spline",
    label: "∿",
    name: "Spline",
    title: `Spline (${shortcutName("sketch.spline")}): click points, Esc to finish`,
    shortcut: "sketch.spline",
    sc: shortcutHint("sketch.spline"),
  },
  {
    tool: "offset",
    label: <OffsetIcon />,
    name: "Offset",
    title: `Offset (${shortcutName("sketch.offset")}): select a single chain of edges, then drag / type the distance`,
    shortcut: "sketch.offset",
    sc: shortcutHint("sketch.offset"),
  },
  {
    tool: "mirror",
    label: "◫",
    name: "Mirror",
    title: `Mirror (${shortcutName("sketch.mirror")}): select a line to arm the mirror axis, then select entities to mirror; Enter commits, Esc cancels`,
    shortcut: "sketch.mirror",
    sc: shortcutHint("sketch.mirror"),
  },
  {
    tool: "pattern-linear",
    // The same icon the part toolbar's Pattern button wears: patterning is one
    // idea, and it should look like one whether the thing being repeated is a
    // body or a sketch entity.
    label: <PatternIcon size={16} />,
    name: "Linear pattern",
    title: `Linear pattern (${shortcutName("sketch.patternLinear")}): select entities to repeat, set count + step; Enter commits, Esc cancels`,
    shortcut: "sketch.patternLinear",
    sc: shortcutHint("sketch.patternLinear"),
  },
  {
    tool: "pattern-circular",
    label: "⊛",
    name: "Circular pattern",
    title: `Circular pattern (${shortcutName("sketch.patternCircular")}): select the center point, then entities to repeat; Enter commits, Esc cancels`,
    shortcut: "sketch.patternCircular",
    sc: shortcutHint("sketch.patternCircular"),
  },
  {
    tool: "project",
    label: "⧉",
    name: "Project / Convert",
    title: `Project / Convert (${shortcutName("sketch.project")}): click body edges & vertices to project them onto the sketch; Enter commits, Esc cancels`,
    shortcut: "sketch.project",
    sc: shortcutHint("sketch.project"),
  },
  {
    tool: "text",
    label: "T",
    name: "Text",
    title: `Text (${shortcutName("sketch.text")}): click to place, then type the text & height; Enter commits, Esc cancels`,
    shortcut: "sketch.text",
    sc: shortcutHint("sketch.text"),
  },
  {
    tool: "trim",
    label: "\u2702",
    name: "Trim",
    title: `Trim (${shortcutName("sketch.trim")}): click the piece of an edge to remove — it goes as far as the nearest crossings`,
    shortcut: "sketch.trim",
    sc: shortcutHint("sketch.trim"),
  },
  {
    tool: "extend",
    label: "\u21e5",
    name: "Extend",
    title: `Extend (${shortcutName("sketch.extend")}): click near the end of an edge to grow it out to the first thing it meets`,
    shortcut: "sketch.extend",
    sc: shortcutHint("sketch.extend"),
  },
];
const sketchToolMeta = (t: SketchTool) => SKETCH_TOOLS.find((x) => x.tool === t)!;
// The keydown handler's side of the list above: which tool each sketch-tool
// shortcut selects. Derived from `SKETCH_TOOLS`, so a tool's key is declared in
// exactly one place (the shortcut table) and claimed in exactly one place (the
// row above), and the two can't drift apart.
const SKETCH_TOOL_BY_SHORTCUT = new Map<ShortcutId, SketchTool>(SKETCH_TOOLS.map((t) => [t.shortcut, t.tool]));

// The Dimension button's tooltip, shared by the button and its More-flyout row.
const DIMENSION_TITLE = `Dimension (${shortcutName("sketch.dimension")}): a line (length), circle (radius), or two lines (angle) — pick one if none selected`;

// The two circle tools and the two rectangle tools each collapse into a single
// primary button (the last-used variant, clickable to select it) plus a ▸ arrow
// that opens a vertical flyout of the variants — same UX as the grouped
// constraint button. Shortcuts are unchanged: the bare key picks variant[0],
// Shift the second (see SKETCH_KEYS / SKETCH_SHIFT_KEYS).
const SKETCH_GROUPS = {
  rect: {
    name: "Rectangle",
    title: "Rectangle (R = 2 corners, Shift+R = center)",
    variants: ["rect-corner", "rect-center"] as const,
  },
  circle: {
    name: "Circle",
    title: "Circle (C = center + radius, Shift+C = 3 points)",
    variants: ["circle-center", "circle-3p"] as const,
  },
  pattern: {
    name: "Pattern",
    title: "Pattern (X = linear, Shift+X = circular)",
    variants: ["pattern-linear", "pattern-circular"] as const,
  },
  trim: {
    name: "Trim",
    title: "Trim (K = remove a piece, Shift+K = extend to the next edge)",
    variants: ["trim", "extend"] as const,
  },
};
type SketchGroupId = keyof typeof SKETCH_GROUPS;

// Short display names for the variants shown in each group's vertical flyout.
/** Below this (mm) a drawn segment/radius is nothing: a zero-size entity is
 *  invisible AND unpickable, so it can never be selected or deleted again — and
 *  it drags the sketch's degrees of freedom around invisibly. Drawing one is an
 *  easy slip (a double-click, or a second click the snap pulls back onto the
 *  first), so the draw tools refuse instead of committing it. */
const MIN_SEGMENT = 1e-3;

/** Drop keyboard focus from whatever dialog control just armed a viewport pick.
 *
 *  From the moment a pick is armed the VIEWPORT is the input surface, so nothing
 *  in the dialog should still be holding focus — and a focused native control is
 *  worse than untidy: on macOS a `<select>`'s popup is a native menu running its
 *  own event loop, and after choosing from it the first click on the canvas is
 *  swallowed, so the pick appears to need two clicks with the first doing
 *  nothing. The arming controls are plain buttons now (which is the real fix —
 *  see the Transform and Pattern dialogs), and this is the belt to that pair of
 *  braces. */
const releaseFocus = () => (document.activeElement as HTMLElement | null)?.blur?.();

const SKETCH_VARIANT_NAME: Partial<Record<SketchTool, string>> = {
  "rect-corner": "2 corners",
  "rect-center": "Center",
  "circle-center": "Center + radius",
  "circle-3p": "3 points",
  "pattern-linear": "Linear",
  "pattern-circular": "Circular",
  trim: "Trim",
  extend: "Extend",
};
// Left-to-right (top-to-bottom in the vertical bar) order, with the two tool
// pairs replaced by their group flyouts.
const SKETCH_LAYOUT: ({ kind: "tool"; tool: SketchTool } | { kind: "group"; group: SketchGroupId })[] = [
  { kind: "tool", tool: "select" },
  { kind: "tool", tool: "line" },
  { kind: "group", group: "rect" },
  { kind: "group", group: "circle" },
  { kind: "tool", tool: "polygon" },
  { kind: "tool", tool: "arc-3p" },
  { kind: "tool", tool: "spline" },
  { kind: "group", group: "trim" },
  { kind: "tool", tool: "offset" },
  { kind: "tool", tool: "mirror" },
  { kind: "group", group: "pattern" },
  { kind: "tool", tool: "project" },
  { kind: "tool", tool: "text" },
];

/** Turn a raw offset primitive into a committable SketchEntity (fresh id). */
function offsetPrimToEntity(p: OffsetPrimitive, construction: boolean, id = genId()): SketchEntity {
  const base = construction ? { construction: true as const } : {};
  if (p.type === "line") return { type: "line", id, a: p.a, b: p.b, ...base };
  if (p.type === "circle") return { type: "circle", id, c: p.c, r: p.r, ...base };
  return { type: "arc", id, c: p.c, r: p.r, start: p.start, end: p.end, ...base };
}

// Which standard view each of the seven view shortcuts snaps to. The digits
// themselves live in the shortcut table (the on-canvas gizmo handles mouse
// clicks — see Viewport.tsx).
const VIEW_BY_SHORTCUT: Partial<Record<ShortcutId, ViewName>> = {
  "view.top": "top",
  "view.front": "front",
  "view.right": "right",
  "view.back": "back",
  "view.left": "left",
  "view.bottom": "bottom",
  "view.iso": "iso",
};

const NO_PROBLEMS: ReadonlyMap<string, never> = new Map<string, never>();

/** The feature options the extrude dialog's state stands for (create, live
 *  edit and the ghost all build from the same thing). */
function extrudeOptsOf(d: {
  distance: string;
  flip: boolean;
  extent: ExtrudeExtent;
  mode: ExtrudeMode;
  targetId: string | null;
  upTo: UpToFaceRef | null;
  offset: string;
}) {
  return {
    distance: d.distance,
    flip: d.flip,
    extent: d.extent,
    mode: d.mode,
    targetId: d.mode === "new" ? undefined : (d.targetId ?? undefined),
    upTo: d.extent === "upToFace" ? (d.upTo ?? undefined) : undefined,
    offset: d.mode === "remove" ? d.offset : "",
  };
}

/** The history lock for a share link's viewer (see useHistory): it refuses
 *  every edit, whatever reached it. The controls are hidden; this is the net
 *  under anything missed. */
const VIEW_LOCK = READ_ONLY ? { locked: nudgeViewOnly } : {};
/** The only shortcuts a viewer runs (the standard views always do). */
// The viewer's keys that only change what's seen (the standard views 1–7 are
// always allowed); any other binding raises the View only hint.
const VIEW_ONLY_SHORTCUTS = {
  allowed: new Set<ShortcutId>(["app.toggleHints", "view.home"]),
  onBlocked: nudgeViewOnly,
};

/** What to say after Copy to my workspace when names were taken. */
function copyNoteOf(r: CopyResult | null): string | null {
  if (!r?.renamed.length) return null;
  if (r.renamed.length === 1) {
    const [{ from, to }] = r.renamed;
    return `You already had a document named “${from}”, so the copy is named “${to}”.`;
  }
  return `Some names were taken, so the copies are named ${r.renamed.map((x) => `“${x.to}”`).join(", ")}.`;
}

export default function App() {
  const kernelRef = useRef<KernelClient | null>(null);
  const [ready, setReady] = useState(false);

  const {
    state: doc,
    set: setDoc,
    replace: replaceDoc,
    reset: resetDoc,
    undo: undoPart,
    redo: redoPart,
    canUndo: canUndoPart,
    canRedo: canRedoPart,
  } = useHistory<Document>(seedDocument, VIEW_LOCK);
  // The working assembly, when the open document is one (null for a part). It
  // keeps its own undo history; `doc` above is then the record's empty part
  // model, and the part UI — panel, toolbar, modelling shortcuts — stands down.
  const {
    state: assembly,
    set: setAssembly,
    replace: replaceAssembly,
    reset: resetAssembly,
    undo: undoAssembly,
    redo: redoAssembly,
    canUndo: canUndoAssembly,
    canRedo: canRedoAssembly,
  } = useHistory<AssemblyDoc | null>(null, VIEW_LOCK);
  const viewOnlyHint = useViewOnlyHint();
  const isAssembly = assembly !== null;
  const undo = isAssembly ? undoAssembly : undoPart;
  const redo = isAssembly ? redoAssembly : redoPart;
  const canUndo = isAssembly ? canUndoAssembly : canUndoPart;
  const canRedo = isAssembly ? canRedoAssembly : canRedoPart;

  // Resolution (variables + params -> numbers) is synchronous and pure; memoize
  // it so the UI can read evaluated values without re-running the kernel.
  // The document as far as the model goes: the same object while only planes'
  // background images change, so moving one doesn't rebuild every body.
  const modelDocRef = useRef(doc);
  if (!sameModel(modelDocRef.current, doc)) modelDocRef.current = doc;
  const modelDoc = modelDocRef.current;
  const resolved = useMemo(() => resolveDocument(modelDoc), [modelDoc]);
  // Inline title editing in the topbar: null when idle, else the draft text.
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  // Escape has to tell the blur that follows it not to commit. It cannot do so
  // through state: the blur handler reads `titleDraft` from the closure of the
  // render it was created in, and React has not re-rendered yet.
  const titleCancelled = useRef(false);
  const [docsDialogOpen, setDocsDialogOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // User preferences (color theme, new-body color, mouse bindings). Owned here
  // and read by the topbar and the Viewport; persisted to localStorage, NOT to
  // the document — they follow the person, not the model.
  const { settings, update: updateSettings, resolvedTheme } = useSettings();
  // The document builders pick a new body's colour deep in pure code that has no
  // route to React state, so the preference is pushed down to them as module
  // state. Layout effect, not a plain one: a feature can be created in the same
  // commit that applies a settings change (the agent bridge, or an undo landing
  // alongside), and this has to be in place first.
  useLayoutEffect(() => {
    setNewBodyColorPreference(settings.newBodyColor === "random" ? null : hexToColor(settings.newBodyColor));
  }, [settings.newBodyColor]);
  // Left panel visibility. Togglable at any width; on a phone it's an
  // off-canvas drawer over the viewport, so it starts hidden there to keep the
  // 3D view (the point of the app) front and centre.
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window === "undefined" || window.innerWidth > 820);
  // True once a newer build has been deployed — surfaces a "refresh" banner.
  const updateAvailable = useUpdateAvailable();
  // What's new since this browser last loaded the page (shown when no update
  // banner is up: that one already says what's new).
  const sinceLastVisit = useWhatsNewSinceLastVisit();
  const [selection, setSelection] = useState<Selection[]>([]);
  const selectedFeatureIds = useMemo(() => new Set(selection.map(featureIdOf)), [selection]);
  // Which rendered bodies a whole-feature selection should highlight. A body
  // keeps the id of the feature that *created* it; in-place modifiers (Add/Remove
  // extrude, chamfer/fillet) preserve the target's id, so selecting the modifier
  // feature should highlight that target body (not look for a body with the
  // modifier's own id, which doesn't exist).
  const highlightBodyIds = useMemo(() => {
    const ids = new Set<string>();
    for (const s of selection) {
      if (s.kind !== "feature") continue;
      const f = doc.features.find((x) => x.id === s.id);
      if (f?.type === "extrude" && (f.mode === "add" || f.mode === "remove") && f.targetId) ids.add(f.targetId);
      else if (f?.type === "dressup") for (const t of f.targets) ids.add(t.targetId);
      else if (f?.type === "shell") ids.add(f.targetId);
      else if (f?.type === "transform") ids.add(f.copy ? f.id : f.targetId);
      else ids.add(s.id);
    }
    return ids;
  }, [selection, doc]);
  const primaryFeatureId = selection.length ? featureIdOf(selection[selection.length - 1]) : null;
  const selectFeature = (id: string | null) => setSelection(id === null ? [] : [{ kind: "feature", id, whole: true }]);
  /** The Parts panel's selection: one part, not the feature that made it. */
  const selectPart = (id: string | null) => setSelection(id === null ? [] : [{ kind: "feature", id }]);
  // Regular clicks accumulate into the set; clicking a selected element removes
  // it; clicking empty space clears.
  const handlePick = (picked: Selection | null, sketchUv?: Vec2) => {
    // A feature dialog in a viewer is a view: a click mustn't re-pick its inputs.
    if (READ_ONLY && openFeatureDialog) return;
    // Trim / Extend act on the entity under the cursor rather than selecting it.
    // Both re-solve afterwards: trimming drops the constraints that referred to
    // what went (see document/trimOps.ts), and extending adds the joint that
    // makes the new meeting last.
    if (editingSketchId && (sketchTool === "trim" || sketchTool === "extend")) {
      if (picked?.kind !== "sketchEntity" || picked.sketchId !== editingSketchId || !sketchUv) return;
      const base = sketchBaseDocRef.current;
      if (sketchTool === "trim") {
        const plan = planTrim(base, editingSketchId, picked.entityId, sketchUv);
        if (!plan) {
          flashMsg("Trim works on lines, arcs and circles.");
          return;
        }
        void commitSketchEdit(applyTrim(base, editingSketchId, picked.entityId, plan), editingSketchId);
      } else {
        const plan = planExtend(base, editingSketchId, picked.entityId, sketchUv);
        if (!plan) {
          flashMsg("Nothing ahead of that end to extend to.");
          return;
        }
        void commitSketchEdit(applyExtend(base, editingSketchId, picked.entityId, plan), editingSketchId);
      }
      setTrimHover(null);
      setSelection([]);
      return;
    }
    // Up-to-face pick armed (from the extrude dialog): the next clicked body
    // face becomes the extrude's target face. Anything else is ignored and the
    // arming stays live for another try — a miss is a misclick, not a decision
    // to stop picking (same as the mirror face and the shell faces below).
    if (pickingUpFace) {
      if (picked?.kind === "face") {
        const m = meshes.find((x) => x.id === picked.featureId);
        const center = m ? faceCentroid(m.mesh.faces, picked.faceId) : null;
        if (center) {
          const faceName = m ? faceNameOf(m.mesh.faces, picked.faceId) : undefined;
          // normal completes the geometric fingerprint (null for non-planar).
          const normal = (m && faceNormal(m.mesh.faces, picked.faceId)) || undefined;
          setExtrudeDialog((d) => (d ? { ...d, upTo: { featureId: picked.featureId, faceName, center, normal } } : d));
          setPickingUpFace(false);
        }
      }
      return;
    }
    // Hole dialog's Parts slot listening: a clicked part joins (or leaves)
    // the parts it cuts. (Its Location slot takes clicks as placement picks
    // instead — see onHolePlacementPick.)
    if (hole.dialog?.armed === "parts") {
      const fid = picked ? featureIdOfPart(featureIdOf(picked)) : null;
      if (fid && booleanCandidates.some((c) => featureIdOfPart(c.id) === fid)) hole.togglePart(fid);
      else if (picked) flashMsg("Select the parts the holes should cut.");
      return;
    }
    // Through-3-points plane pick armed: read a world point from the clicked
    // vertex or sketch point and append it (up to 3); ignore anything else.
    if (planePick === "point") {
      let wp: [number, number, number] | null = null;
      if (picked?.kind === "vertex") wp = picked.point;
      else if (picked?.kind === "sketchPoint") {
        const sk = doc.features.find((f) => f.id === picked.sketchId);
        if (sk?.type === "sketch") {
          wp = uvToWorld(frameOf(sk.plane, resolved.planeFrames), picked.point[0], picked.point[1]);
        }
      }
      if (wp) {
        setPlaneDialog((d) => (d && d.points.length < 3 ? { ...d, points: [...d.points, wp!] } : d));
      }
      return;
    }
    // Boolean dialog open: a clicked body fills the dialog instead of changing
    // the normal selection. union/intersect toggle a single operand list;
    // subtract routes to the armed slot (base = one part; tools accumulate).
    if (booleanDialog) {
      const id = picked ? featureIdOf(picked) : null;
      if (!id || !booleanCandidates.some((c) => c.id === id)) return;
      setBooleanDialog((d) => {
        if (!d) return d;
        if (d.op === "subtract") {
          const slot = d.armed ?? (d.base ? "tools" : "base");
          if (slot === "base") {
            // Set the base; it can't also be a tool; advance to picking tools.
            return { ...d, base: id, tools: d.tools.filter((t) => t !== id), armed: "tools" };
          }
          if (id === d.base) return d; // the base can't be a tool
          const has = d.tools.includes(id);
          return { ...d, tools: has ? d.tools.filter((t) => t !== id) : [...d.tools, id], armed: "tools" };
        }
        const has = d.operandIds.includes(id);
        return { ...d, operandIds: has ? d.operandIds.filter((x) => x !== id) : [...d.operandIds, id] };
      });
      return;
    }
    // Shell dialog open with a slot armed. Re-picking the BODY takes any click
    // that resolves to a body; arming FACES accumulates clicked faces of the
    // armed body (clicking one again removes it). Neither changes the normal
    // selection — the dialog is the source of truth for what gets shelled.
    if (shell.dialog?.arming === "body") {
      const id = picked ? featureIdOf(picked) : null;
      if (id && bodyIds.has(id)) {
        shell.setDialog((d) => (d ? { ...d, ...retargetShell(d, id), arming: null } : d));
        selectFeature(id);
      }
      return;
    }
    if (shell.dialog?.arming === "faces") {
      // Only faces of the armed body: a face elsewhere would be a name the
      // shell can't resolve. Ignored rather than treated as a re-target, so the
      // arming stays live for another try.
      if (picked?.kind === "face" && picked.featureId === shell.dialog.targetId) {
        const ref = shellFaceRefAt(picked.featureId, picked.faceId);
        if (ref) shell.setDialog((d) => (d ? { ...d, ...toggleShellFace(d, ref.name, ref) } : d));
      }
      return;
    }
    // Pattern dialog open, TARGET body not yet picked: like Revolve's profile,
    // arming it happens via the normal selection raycaster (any click that
    // resolves to a body).
    if (pattern.dialog && pattern.dialog.arming === "target") {
      const id = picked ? featureIdOf(picked) : null;
      if (id && bodyIds.has(id)) {
        pattern.setDialog((d) => (d ? { ...d, targetId: id, arming: null } : d));
        // A circular pattern still needs an axis (a linear one defaults to World
        // X), so the body landing hands the arming straight to that slot.
        if (pattern.dialog.kind === "circular" && !pattern.dialog.axis) pattern.armPick("axis");
      }
      return;
    }
    // Sweep dialog: the profile takes a sketch region, the path a sketch line /
    // arc / spline. Both read the normal selection raycaster, so one click
    // stream fills either slot depending on which is armed; filling the profile
    // hands the arming straight to the path (two clicks, not four).
    if (sweepDialog?.armed) {
      if (sweepDialog.armed === "profile") {
        if (picked?.kind === "sketchFace") {
          const profile = { sketchId: picked.sketchId, regionId: picked.regionId };
          setSweepDialog((d) => (d ? { ...d, profile, armed: d.path ? null : "path" } : d));
        } else if (picked) {
          flashMsg("Select a closed sketch region to sweep.");
        }
        return;
      }
      if (picked?.kind === "sketchEntity") {
        const sk = doc.features.find((f) => f.id === picked.sketchId);
        const e = sk?.type === "sketch" ? sk.entities.find((x) => x.id === picked.entityId) : undefined;
        if (e && (e.type === "line" || e.type === "arc" || e.type === "spline")) {
          const path = { sketchId: picked.sketchId, entityId: picked.entityId };
          setSweepDialog((d) => (d ? { ...d, path, armed: null } : d));
          return;
        }
      }
      if (picked) flashMsg("A sweep path is a single sketch line, arc, or spline.");
      return;
    }
    // Loft dialog: an accumulating slot of sketch regions, in pick order.
    // Clicking a section already in the list removes it.
    if (loftDialog?.arming) {
      if (picked?.kind !== "sketchFace") {
        if (picked) flashMsg("Select the closed sketch regions to loft through.");
        return;
      }
      const { sketchId, regionId } = picked;
      setLoftDialog((d) => {
        if (!d) return d;
        const at = d.sections.findIndex((s) => s.sketchId === sketchId && s.regionId === regionId);
        return {
          ...d,
          sections: at === -1 ? [...d.sections, { sketchId, regionId }] : d.sections.filter((_, i) => i !== at),
        };
      });
      return;
    }
    // Extrude dialog with its profile list armed. Like the dress-up list below,
    // clicks accumulate into the DIALOG rather than the selection, and clicking
    // a listed profile again removes it.
    if (extrudeDialog?.arming) {
      if (!picked || !isExtrudePick(picked)) {
        if (picked) flashMsg("Select a closed sketch region, the edges enclosing one, sketch text, or a planar face.");
        return;
      }
      const picks = toggleExtrudePick(extrudeDialog.picks, picked);
      // Only now is there a profile to infer Mode and Target from — the dialog
      // opened before anything was picked (see extrudeDefaults). A mode or
      // target the user set by hand is never overruled.
      const profiles = extrudeProfilesFromPicks(picks, doc, meshes);
      const defaults = extrudeDialog.modeTouched || profiles.length === 0 ? null : extrudeDefaults(profiles);
      setExtrudeDialog((d) => (d ? { ...d, picks, ...(defaults ?? {}) } : d));
      return;
    }
    // Chamfer/fillet dialog with its edge/face list armed. Clicks accumulate
    // into the DIALOG's list rather than the selection (so empty space can't
    // wipe what's been picked), and clicking a listed edge/face removes it —
    // the toggle rule shared with the boolean tools and the shell's open faces.
    // The arming stays live throughout: dressing a rim is many clicks.
    if (dressUp.dialog?.arming) {
      const op = dressUp.dialog.op;
      if (!picked || (picked.kind !== "edge" && picked.kind !== "face")) {
        if (picked) flashMsg(`Select the body edges or faces to ${op} — nothing else can be dressed.`);
        return;
      }
      // Edges on several bodies are fine: the dialog groups them by body and
      // commits one dress-up each (dressUpTargetsFromPicks), so a chamfer across
      // three parts is one gesture and one undo step.
      dressUp.setDialog((d) => (d ? { ...d, picks: toggleDressUpPick(d.picks, picked) } : d));
      return;
    }
    // Mirror dialog open, BODY not yet picked: same rule as Pattern's target —
    // any click that resolves to a rendered body fills the slot, so clicking a
    // face of the body works as well as clicking the body in the tree.
    if (mirrorDialog && mirrorDialog.arming === "target") {
      const id = picked ? featureIdOf(picked) : null;
      if (id && bodyIds.has(id)) {
        setMirrorDialog((d) => (d ? { ...d, targetId: id, arming: null } : d));
        // With the body in hand the plane is the only thing left to say, so arm
        // it — the same auto-advance Revolve does, and the same one openMirror
        // does when a body was already selected. Without it, filling the body by
        // click leaves the dialog waiting on a button the user has to find.
        if (!mirrorDialog.plane) armMirrorPlane();
      }
      return;
    }
    // Transform armed with no target yet: the next body click picks it and
    // creates+opens the Transform feature directly on the requested mode.
    if (transform.arming) {
      const id = picked ? featureIdOf(picked) : null;
      if (id && bodyIds.has(id)) openTransformOn(id, transform.arming.mode);
      return;
    }
    // Revolve dialog open: arming the PROFILE (a sketch region) happens here via
    // the normal selection raycaster. Arming the AXIS uses picking mode instead
    // (→ handleAxisPick), so one click stream can take a sketch line, a body
    // face, or a datum/reference plane.
    const rd = revolve.dialog;
    if (rd && rd.armed === "profile") {
      // With the profile in hand the dialog's next empty slot takes over the
      // arming, so the axis is already listening for the following click.
      const advance = () => {
        if (!rd.axis) revolve.armAxis();
      };
      if (picked?.kind === "sketchFace") {
        const profile: RevolveProfile = { kind: "sketchRegion", sketchId: picked.sketchId, regionId: picked.regionId };
        revolve.setDialog((d) => (d ? { ...d, profile, armed: null } : d));
        advance();
      } else if (picked?.kind === "face") {
        // A body face is a profile too (same reference as an extrude pulled off
        // a face). Only a PLANAR one: faceNormal is null for anything curved,
        // which has no plane to spin — the arming stays live for another try.
        const m = meshes.find((x) => x.id === picked.featureId);
        const center = m ? faceCentroid(m.mesh.faces, picked.faceId) : null;
        const normal = m ? faceNormal(m.mesh.faces, picked.faceId) : null;
        if (!center || !normal) {
          flashMsg("That face isn't planar — a revolve profile needs a flat face (or a sketch region).");
          return;
        }
        const profile: RevolveProfile = {
          kind: "bodyFace",
          featureId: picked.featureId,
          faceId: picked.faceId,
          faceName: m ? faceNameOf(m.mesh.faces, picked.faceId) : undefined,
          center,
          normal,
        };
        revolve.setDialog((d) => (d ? { ...d, profile, armed: null } : d));
        advance();
      } else if (picked) {
        // Anything else keeps the arming live — but say why nothing happened,
        // instead of leaving the profile button pulsing with nothing to show.
        flashMsg("Select a closed sketch region or a planar body face to revolve.");
      }
      return;
    }
    // Dimension mode armed: the next picked line/circle/arc is the target.
    if (dimPending) {
      const sk = doc.features.find((f) => f.id === editingSketchId);
      const e =
        picked?.kind === "sketchEntity" && picked.sketchId === editingSketchId && sk?.type === "sketch"
          ? sk.entities.find((x) => x.id === picked.entityId)
          : undefined;
      if (e?.type === "line" || e?.type === "circle" || e?.type === "arc") {
        setSelection([picked!]);
        openDimensionFor(e);
      } else {
        setDimPending(false); // clicked empty / non-dimensionable → cancel
      }
      return;
    }
    // Sketch Mirror tool active: the first line clicked arms the mirror axis;
    // each entity clicked afterwards is mirrored across it (re-clicking a
    // mirrored source toggles it off). Clicks here never change the normal
    // selection. Enter commits the previews; Esc cancels (see the key handler).
    if (mirrorSessionRef.current && sketchTool === "mirror") {
      const s = mirrorSessionRef.current;
      const sk = doc.features.find((f) => f.id === editingSketchId);
      const ent =
        picked?.kind === "sketchEntity" && picked.sketchId === editingSketchId && sk?.type === "sketch"
          ? sk.entities.find((x) => x.id === picked.entityId)
          : undefined;
      if (!ent) return; // empty / non-sketch click: keep the session armed
      // Not yet armed: only a line can be the mirror axis. Highlight it (via the
      // normal selection) so the armed axis reads clearly.
      if (!s.axisEntityId) {
        if (ent.type !== "line") {
          flashMsg("Select a line to set the mirror axis.");
          return;
        }
        setMirrorSession({ ...s, axisEntityId: ent.id });
        setSelection([{ kind: "sketchEntity", sketchId: editingSketchId!, entityId: ent.id }]);
        return;
      }
      if (ent.id === s.axisEntityId) return; // the axis can't mirror itself
      const axis = sk?.type === "sketch" ? sk.entities.find((x) => x.id === s.axisEntityId) : undefined;
      if (!axis || axis.type !== "line") return;
      const idx = s.sourceIds.indexOf(ent.id);
      if (idx >= 0) {
        // Toggle this source off: drop its id and its paired preview.
        setMirrorSession({
          ...s,
          sourceIds: s.sourceIds.filter((_, i) => i !== idx),
          previews: s.previews.filter((_, i) => i !== idx),
        });
        return;
      }
      const mirrored = mirrorEntity(ent, axis.a, axis.b, genId());
      setMirrorSession({ ...s, sourceIds: [...s.sourceIds, ent.id], previews: [...s.previews, mirrored] });
      return;
    }
    // Sketch Pattern tool active: clicks accumulate source entities (re-click
    // toggles off). Circular first arms the CENTER: the click's snapped uv
    // resolves to an entity point / the origin when it lands on one (associative
    // PointRef), else a raw uv committed later as a construction point. Clicks
    // never change the normal selection. Enter commits; Esc cancels.
    if (patternSessionRef.current && (sketchTool === "pattern-linear" || sketchTool === "pattern-circular")) {
      const s = patternSessionRef.current;
      const sk = doc.features.find((f) => f.id === editingSketchId);
      if (sk?.type !== "sketch") return;
      if (s.kind === "circular" && !s.center) {
        if (!sketchUv) return;
        // A vertex of DERIVED geometry can't anchor the center (applyDerived
        // only sources hand-authored entities) — fall back to the raw uv.
        const ref = pointRefAt(sketchUv);
        const refDerived = ref && "entity" in ref && sk.entities.find((x) => x.id === ref.entity)?.derivedFrom;
        setPatternSession({ ...s, center: ref && !refDerived ? ref : { at: sketchUv } });
        return;
      }
      const ent =
        picked?.kind === "sketchEntity" && picked.sketchId === editingSketchId
          ? sk.entities.find((x) => x.id === picked.entityId)
          : undefined;
      if (!ent) return; // empty / non-sketch click: keep the session armed
      if (ent.derivedFrom) {
        flashMsg("Derived geometry can't be patterned — pick its source instead.");
        return;
      }
      setPatternSession({
        ...s,
        sourceIds: s.sourceIds.includes(ent.id) ? s.sourceIds.filter((id) => id !== ent.id) : [...s.sourceIds, ent.id],
      });
      return;
    }
    // Project/Convert tool active: clicking an existing body edge or vertex
    // projects it orthographically onto the active sketch plane as a new entity.
    // Each pick is previewed; Enter commits, Esc cancels. Re-clicking a source
    // toggles its projection off. Clicks never change the normal selection.
    if (projectSessionRef.current && sketchTool === "project") {
      const s = projectSessionRef.current;
      const sk = doc.features.find((f) => f.id === editingSketchId);
      if (sk?.type !== "sketch") return;
      const frame = frameOf(sk.plane, resolved.planeFrames);
      let key: string | null = null;
      let entity: SketchEntity | null = null;
      let ref: ProjectRef | null = null;
      if (picked?.kind === "vertex") {
        key = `v:${picked.point.join(",")}`;
        entity = { type: "point", id: genId(), p: worldToUv(frame, picked.point) };
        ref = { kind: "vertex", featureId: picked.featureId, point: picked.point };
      } else if (picked?.kind === "edge") {
        key = `e:${picked.featureId}:${picked.edgeId}`;
        const poly = viewApiRef.current?.getEdgeWorldPolyline(picked.featureId, picked.edgeId);
        if (poly && poly.length >= 2) {
          const fit = fitProjectedPolyline(poly.map((p) => worldToUv(frame, p)));
          if (fit) entity = fittedToEntity(fit, genId());
        }
        // Capture the persistent edge name so the projection re-resolves to the
        // SAME edge after a rebuild (build-local edgeId can renumber).
        const edgeName = viewApiRef.current?.getEdgeName(picked.featureId, picked.edgeId);
        ref = { kind: "edge", featureId: picked.featureId, edgeName, edgeId: picked.edgeId };
      }
      if (!key || !ref) return; // empty space / a face: keep the session armed
      const idx = s.keys.indexOf(key);
      if (idx >= 0) {
        setProjectSession({
          refs: s.refs.filter((_, i) => i !== idx),
          keys: s.keys.filter((_, i) => i !== idx),
          previews: s.previews.filter((_, i) => i !== idx),
        });
        return;
      }
      if (!entity) {
        flashMsg("Couldn't project that edge.");
        return;
      }
      setProjectSession({ refs: [...s.refs, ref], keys: [...s.keys, key], previews: [...s.previews, entity] });
      return;
    }
    if (!picked) {
      setSelection([]);
      return;
    }
    setSelection((prev) => {
      const i = prev.findIndex((s) => sameSelection(s, picked));
      if (i >= 0) return prev.filter((_, j) => j !== i);
      return [...prev, picked];
    });
  };
  // Double-click a sketch entity → select its whole connected chain (every entity
  // transitively sharing an endpoint). Makes offsetting an imported outline of
  // many small edges a single gesture instead of a rubber-band drag.
  const handleSketchEntityDouble = (sketchId: string, entityId: string) => {
    const sk = doc.features.find((f) => f.id === sketchId);
    if (sk?.type !== "sketch") return;
    const ids = connectedEntityIds(entityId, sk.entities);
    setSelection(ids.map((id) => ({ kind: "sketchEntity", sketchId, entityId: id })));
  };
  const [picking, setPicking] = useState(false);
  // What the plane/face pick flow is for: starting a sketch, or the base of a
  // new reference plane.
  const [pickPurpose, setPickPurpose] = useState<
    "sketch" | "plane" | "revolveAxis" | "patternAxis" | "patternDir" | "transformAxis" | "mirrorPlane" | "sectionPlane"
  >("sketch");
  // The reference-plane dialog. `method` chooses the placement; the relevant
  // fields are filled by picks (base/refB planes-or-faces; points) or text inputs.
  const [planeDialog, setPlaneDialog] = useState<{
    method: PlaneMethod;
    base: SketchPlaneRef | null;
    offset: string;
    refB: SketchPlaneRef | null;
    angleAxis: "u" | "v";
    angle: string;
    points: [number, number, number][];
    image: PlaneImage | null;
    editId?: string;
  } | null>(null);
  // The dialog of a standard plane, which only sets its background image. The
  // image is edited in the document itself; `before` is what Cancel puts back.
  const [datumDialog, setDatumDialog] = useState<{ id: SketchPlaneId; before: PlaneImage | null } | null>(null);
  // Sizing the open plane dialog's image: the spots picked on it, then the real
  // distance between them.
  const [imageCal, setImageCal] = useState<{ points: Vec2[]; distance: string; error: string | null } | null>(null);
  // What the next viewport pick fills in the plane dialog (null = not arming a
  // plane pick). "base"/"refB" use plane/face pick mode; "point" reads a vertex /
  // sketch point from a normal click.
  const [planePick, setPlanePick] = useState<"base" | "refB" | "point" | null>(null);
  // The Mirror dialog: the body to mirror + the chosen plane key (see plane keys).
  // Two slots, two picks: the body to mirror, and the plane to mirror it across.
  // The plane is ONE reference covering all three kinds a mirror can use — a
  // datum, a reference plane, or a planar body face — because the viewport's
  // plane-pick stream already resolves all three to a `SketchPlaneRef` (it is
  // what the reference-plane dialog's own slots read). That is why there is no
  // dropdown here: a list of named planes would be a second control for the same
  // job, and an option that armed a pick is the shape whose first canvas click
  // gets swallowed (see the Transform dialog's axis control).
  const [mirrorDialog, setMirrorDialog] = useState<{
    /** Null until a body is armed + clicked (see `arming: "target"`) — the
     *  dialog opens immediately like Pattern, no pre-selection required. */
    targetId: string | null;
    /** A face ref carries a frozen frame snapshot, like a sketch-on-face. */
    plane: SketchPlaneRef | null;
    /** Which slot the next viewport click fills. The plane rides the shared
     *  plane-pick stream (`pickPurpose: "mirrorPlane"`), so it shows as armed
     *  through `picking` rather than through this. */
    arming: "target" | null;
    editId?: string;
  } | null>(null);
  // The body Pattern dialog: repeat `targetId` as a linear run/grid or a
  // circular ring (the copies land in ONE compound body; the seed is kept).
  // Direction/axis references arm the shared axis-pick stream (pickPurpose
  // "patternDir"/"patternAxis"); `arming` says which slot the next pick fills.
  // `dir2on` reveals the optional second direction (a count1×count2 grid).
  // All numeric fields are expression text.
  const [editingSketchId, setEditingSketchId] = useState<string | null>(null);
  const [sketchTool, setSketchToolState] = useState<SketchTool>("line");
  const [draft, setDraft] = useState<Vec2[]>([]);
  // Circle (centre + radius) tool: the size typed into the field that rides the
  // cursor once the centre is down (empty = follow the cursor), and whether it
  // means a radius or a diameter. The kind starts from the "Dimension circles
  // as" setting and Tab flips it; the flip is remembered for the next circle.
  const [circleSizeText, setCircleSizeText] = useState("");
  const [circleSizeKind, setCircleSizeKind] = useState<"radius" | "diameter">(settings.circleDimension);
  useEffect(() => setCircleSizeKind(settings.circleDimension), [settings.circleDimension]);
  const circleSizeActive = sketchTool === "circle-center" && draft.length === 1;
  // A typed size only lives for the circle it was typed for.
  useEffect(() => {
    if (!circleSizeActive) setCircleSizeText("");
  }, [circleSizeActive]);
  // The typed size, evaluated (numbers, expressions and variables all work), or
  // null while it's empty / not yet a positive number — the preview then keeps
  // following the cursor.
  const typedCircleSize = useMemo(() => {
    if (!circleSizeActive || circleSizeText.trim() === "") return null;
    let value = NaN;
    try {
      value = evaluateExpression(circleSizeText, resolved.scope);
    } catch {
      value = NaN;
    }
    if (!Number.isFinite(value) || value <= 0) return null;
    const expr = isVariableExpression(circleSizeText) ? circleSizeText.trim() : undefined;
    return { kind: circleSizeKind, value, expr, r: circleSizeKind === "diameter" ? value / 2 : value };
  }, [circleSizeActive, circleSizeText, circleSizeKind, resolved.scope]);
  // Line tool: the active-sketch entity (if any) that the *current* draft start
  // point landed on, and whether it was that entity's midpoint — so the first
  // segment's start gets a point-on-line / midpoint constraint (the end of each
  // segment is constrained from its own snap).
  const lineStartOnRef = useRef<{ id: string; mid: boolean } | undefined>(undefined);
  // A drawn point that snapped to BODY geometry (a hole rim/centre) pins to that
  // world spot via a coincident-to-`{fixed}` constraint, so the snap LASTS across
  // drags/solves instead of holding only by coincident-coordinate merge. These
  // remember the fixed uv for the line start / circle centre (committed later).
  const lineStartFixedRef = useRef<Vec2 | undefined>(undefined);
  const circleCenterFixedRef = useRef<Vec2 | undefined>(undefined);
  // The body-pin (onFixed) of each accumulated draft click, parallel to `draft` —
  // so a rect/polygon corner snapped to a hole pins at commit time.
  const draftFixedRef = useRef<(Vec2 | undefined)[]>([]);
  // The document the NEXT sketch edit builds on, and a counter identifying the
  // most recent commit. Solving is async (planegcs runs off the main thread), so
  // between a click and its solved result landing, the `doc` a handler closed
  // over is stale: a second click would build on a document that never saw the
  // first one and silently drop it: draw a polyline faster than the ~150ms
  // solve round-trip and whole segments go missing. Every sketch commit writes
  // this ref synchronously so back-to-back edits stack, and stamps the counter
  // so a superseded solve can't overwrite the newer geometry. See
  // commitSketchEdit.
  // Bumped by "/" to toggle the active toolbar's More flyout (the modeling bar
  // while modelling, the sketch column while editing a sketch — they're never
  // both usable at once).
  const [modelMoreRequest, setModelMoreRequest] = useState(0);
  const [sketchMoreRequest, setSketchMoreRequest] = useState(0);
  const sketchBaseDocRef = useRef(doc);
  const sketchCommitSeqRef = useRef(0);
  // Any other source of document change (undo, the agent, loading a document)
  // becomes the new base.
  useEffect(() => {
    sketchBaseDocRef.current = doc;
  }, [doc]);
  // The committed polygon side count (used when drawing). The dialog edits a
  // free-text draft and commits it via Set, so typing isn't fought by live clamping.
  const [polygonSides, setPolygonSides] = useState(6);
  const [polySidesText, setPolySidesText] = useState("6");
  // The polygon "Sides" dialog is a one-shot prompt: it opens when the polygon
  // tool is selected and closes on Set/Cancel, so the next viewport click draws.
  const [polySidesOpen, setPolySidesOpen] = useState(false);
  // When on, newly drawn entities are marked as construction (reference) geometry.
  const [constructionMode, setConstructionMode] = useState(false);
  // The active Offset session: the validated single chain to offset, the live
  // signed distance (expression text), and a uv anchor + unit normal for placing
  // the on-canvas input box and its draggable arrow handle. Null = no offset in
  // progress. See beginOffset / commitOffset.
  const {
    value: offsetSession,
    set: setOffsetSession,
    ref: offsetSessionRef,
  } = useSketchSession<{
    chain: ChainEdge[];
    value: string;
    anchor: Vec2;
    normal: Vec2;
  }>();
  // The active sketch Mirror session (the 2D sketch tool — distinct from the
  // modeling-mode body MirrorFeature). `axisEntityId` is the armed mirror line
  // (null until the user clicks one); `previews` are the live mirrored copies,
  // committed on Enter and discarded on Esc. Null = no mirror in progress.
  const {
    value: mirrorSession,
    set: setMirrorSession,
    ref: mirrorSessionRef,
    commitRef: commitMirrorRef,
  } = useSketchSession<{
    axisEntityId: string | null;
    /** Source entity ids already mirrored (so re-clicking toggles them off). */
    sourceIds: string[];
    previews: SketchEntity[];
  }>();
  // The active Project/Convert session: live previews of existing 3D body
  // edges/vertices projected onto the active sketch plane. `keys` tracks the
  // source pick of each preview (featureId/edgeId or vertex) so re-clicking a
  // source toggles it off. Committed on Enter, discarded on Esc. Null = none.
  const {
    value: projectSession,
    set: setProjectSession,
    ref: projectSessionRef,
    commitRef: commitProjectRef,
  } = useSketchSession<{
    refs: ProjectRef[];
    keys: string[];
    previews: SketchEntity[];
  }>();
  // The active sketch Pattern session (linear or circular — the 2D sketch tools,
  // distinct from the modeling-mode body PatternFeature). Sources accumulate by
  // clicking entities (re-click toggles off); the session seeds from the current
  // selection when the tool is activated. Circular arms a `center` on its first
  // click (an entity-point PointRef when the snapped uv lands on one, else a raw
  // uv committed as a construction point). All numeric fields are expression
  // text. Committed on Enter as a DerivedOp, discarded on Esc. Null = none.
  const {
    value: patternSession,
    set: setPatternSession,
    ref: patternSessionRef,
    commitRef: commitPatternRef,
  } = useSketchSession<{
    kind: "linear" | "circular";
    sourceIds: string[];
    /** TOTAL instances including the seed (expression). */
    count: string;
    /** Linear: per-step uv translation (expressions, mm). */
    dx: string;
    dy: string;
    /** Circular: the rotation center; null until the first click arms it. */
    center: PointRef | { at: Vec2 } | null;
    /** Circular: full circle (equal steps) or a total sweep angle. */
    mode: "full" | "angle";
    angle: string;
    symmetric: boolean;
  }>();
  // Text tool: after clicking the plane to set the anchor, the user types the
  // string + height in a floating box. Live-previewed; committed on Enter,
  // discarded on Esc. Null = no placement in progress.
  // `editId` set ⇒ editing an existing text entity in place (re-edit), else a
  // fresh placement.
  const {
    value: textDraft,
    set: setTextDraft,
    ref: textDraftRef,
  } = useSketchSession<{ anchor: Vec2; value: string; height: string; editId?: string }>();
  // In-progress edit of a committed offset op's distance (keyed by op id). Shown
  // when a single derived offset entity is selected; null = not editing.
  const [offsetEdit, setOffsetEdit] = useState<{ opId: string; value: string } | null>(null);
  const [fullyConstrained, setFullyConstrained] = useState(false);
  // The last solve reported conflicting/redundant (over-)constraints.
  const [solveConflict, setSolveConflict] = useState(false);
  // The constraints-list row the pointer is over, so the viewport lights up the
  // entities/points that constraint acts on.
  const [hoveredConstraintId, setHoveredConstraintId] = useState<string | null>(null);
  // A transient banner over the viewport (a rejected conflicting dimension, an
  // arming click that resolved to the wrong kind of geometry…), auto-dismissed
  // after a few seconds. Not sketch-only — several of the messages below are
  // raised by dialogs armed outside sketch mode.
  const [hudMsg, setHudMsg] = useState<string | null>(null);
  const hudMsgTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashMsg = (text: string) => {
    setHudMsg(text);
    if (hudMsgTimer.current) clearTimeout(hudMsgTimer.current);
    hudMsgTimer.current = setTimeout(() => setHudMsg(null), 4000);
  };
  // Dimension entry: the entity being dimensioned, whether it's a line length or
  // a circle radius, the in-progress text, and the on-screen position (px,
  // canvas-relative) to anchor the input box.
  const [dimInput, setDimInput] = useState<{
    entityId: string;
    /** Second line, for an angle dimension between two lines. */
    entityId2?: string;
    kind: "length" | "radius" | "diameter" | "angle" | "distance";
    /** The two sides of a `distance` dimension (point/line/rim each). */
    refs?: [DistanceRef, DistanceRef];
    /** The constraint being edited (if reopening an existing one), so its
     *  on-canvas label is hidden while the input is open. */
    editId?: string;
    value: string;
    x: number;
    y: number;
  } | null>(null);
  // Armed dimension mode: D was pressed with nothing selected; the next picked
  // line/circle becomes the dimension target.
  const [dimPending, setDimPending] = useState(false);
  // Double-click on a feature WITHOUT a creation dialog (primitive / import /
  // sweep / loft) opens its parameters in the floating EditPanel. null = closed.
  // Features that DO have a creation dialog re-open that dialog in edit mode
  // instead (see the edit* openers).
  const [editParamsId, setEditParamsId] = useState<string | null>(null);
  // Editing an existing feature through its creation dialog applies changes LIVE
  // (so every change is previewed by the real regen), reverting on Cancel. The
  // snapshot is the feature as it was when the dialog opened; `editSeedRef` skips
  // the first (seed) live-sync so opening doesn't write an identical no-op step.
  const editSnapshotRef = useRef<Feature | null>(null);
  const editSeedRef = useRef(false);
  // A signature of the last params a live-sync effect applied. The effects list
  // doc-derived values (e.g. re-picked profiles) in their deps, so a doc change
  // re-runs them; without this guard the restore in cancelEdit would immediately
  // re-apply the stale dialog values (a feedback loop). Skipping re-runs whose
  // params are unchanged breaks that loop and also skips the open-time seed.
  const editSigRef = useRef<string | null>(null);
  // Returns true if this live-sync run should proceed to apply. Seeds/loops skip.
  // `useCallback` with no deps because it touches only refs, and because it being
  // referentially stable is what lets a live-sync effect list it as a dependency
  // honestly instead of silencing the lint rule (see useRevolveDialog).
  const shouldLiveApply = useCallback((sig: string): boolean => {
    if (editSeedRef.current) {
      editSeedRef.current = false;
      editSigRef.current = sig;
      return false;
    }
    if (sig === editSigRef.current) return false;
    editSigRef.current = sig;
    return true;
  }, []);
  // Begin/commit/cancel an in-place dialog edit. Every edit* opener calls
  // beginEdit; each dialog's Confirm calls commitEdit (keep the live changes);
  // each close path calls cancelEdit (a no-op after commit, else revert to the
  // snapshot taken when the dialog opened).
  const beginEdit = (feature: Feature) => {
    editSnapshotRef.current = feature;
    editSeedRef.current = true;
    editSigRef.current = null;
  };
  const commitEdit = () => {
    editSnapshotRef.current = null;
  };
  const cancelEdit = () => {
    const snap = editSnapshotRef.current;
    editSnapshotRef.current = null;
    // Only if the live edit changed it: otherwise there's nothing to revert,
    // and a new document object would be an empty undo step (and, in a share
    // link's viewer, an edit the lock refuses).
    if (snap)
      setDoc((prev) =>
        prev.features.some((f) => f.id === snap.id && f !== snap)
          ? { ...prev, features: prev.features.map((f) => (f.id === snap.id ? snap : f)) }
          : prev,
      );
  };

  // The Revolve dialog owns its own state machine — both slots' arming, the
  // debounced ghost preview, and the live-apply of an in-place edit. Installed
  // here, directly after the edit-session helpers it needs, because three derived
  // values further down read `revolve.dialog` and `revolve.preview`. See
  // useRevolveDialog for why the dependency list is explicit rather than implicit.
  const revolve = useRevolveDialog({
    doc,
    setDoc,
    ready,
    kernelRef,
    picking,
    pickPurpose,
    setPicking,
    setPickPurpose,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
  });
  // The Gear dialog: opens on a default plane with the ghost already showing,
  // and every field edit re-ghosts it (see useGearDialog).
  const gear = useGearDialog({
    doc,
    setDoc,
    ready,
    kernelRef,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
  });
  // The Hole dialog: holes at a sketch's points, ghosted as the drill tools.
  const hole = useHoleDialog({
    doc,
    setDoc,
    ready,
    kernelRef,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
  });
  // The Thread dialog: a custom thread cut on a round face — a rod or a hole.
  const thread = useThreadDialog({
    doc,
    setDoc,
    ready,
    kernelRef,
    scope: resolved.scope,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
  });
  const lastThreadDims = useRef<ThreadDims | null>(null);
  // The Screw dialog: screws in a Hole feature's holes, and at picked spots.
  const screw = useScrewDialog({
    doc,
    setDoc,
    ready,
    kernelRef,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
  });
  const lastScrewDims = useRef<ScrewDims | null>(null);
  /** The Screw dialog's row under the pointer: its screw is lit. */
  const [screwRowHover, setScrewRowHover] = useState<number | null>(null);
  const screwOpen = !!screw.dialog;
  useEffect(() => {
    if (!screwOpen) setScrewRowHover(null);
  }, [screwOpen]);
  /** The Hole dialog's Target row under the pointer: its hole's outline is lit. */
  const [holeRowHover, setHoleRowHover] = useState<number | null>(null);
  /** …and the Subset row under the pointer: that part is lit. */
  const [holePartHover, setHolePartHover] = useState<string | null>(null);
  const holeOpen = !!hole.dialog;
  useEffect(() => {
    if (holeOpen) return;
    setHoleRowHover(null);
    setHolePartHover(null);
  }, [holeOpen]);
  // The last hole settings that resolved, so the dialog's diagram holds still
  // while a field is half-typed rather than blinking out.
  const lastHoleDims = useRef<HoleDims | null>(null);
  // The extrude dialog (anchored at the profile) while choosing parameters.
  // `editId` set ⇒ editing an existing extrude in place (Confirm updates it);
  // else creating from the current profile selection.
  const [extrudeDialog, setExtrudeDialog] = useState<{
    mode: "new" | "add" | "remove";
    distance: string;
    flip: boolean;
    extent: ExtrudeExtent;
    targetId: string | null;
    upTo: UpToFaceRef | null;
    /** Remove only: clearance around the profile (expression; blank = none). */
    offset: string;
    /** The profiles this dialog extrudes — its OWN accumulated picks, not the
     *  viewport selection, so an empty-space click can't wipe them. Resolved by
     *  extrudeProfilesFromPicks (sketch edges only become a profile when,
     *  together, they enclose a region — a property of the whole list). */
    picks: Selection[];
    /** True while the next viewport click adds to (or removes from) `picks`.
     *  Stays live across picks: several profiles extrude in one go. */
    arming: boolean;
    /** Profiles the dialog carries from the feature it is EDITING that no pick
     *  can stand for. An Add extrude consumes the face it grew from, so once
     *  committed that face isn't in the model to be re-picked — but the extrude
     *  still references it, and re-opening must show it as a row you can drop.
     *  Empty while creating. */
    stored: ExtrudeProfile[];
    /** Set once the user picks a Mode or Target by hand, so the host-body
     *  inference that runs when the first profile lands can't overrule them. */
    modeTouched?: boolean;
    x: number;
    y: number;
    editId?: string;
  } | null>(null);
  // True while the extrude dialog's "Select a face" pick is armed: the next
  // body face clicked in the viewport fills the up-to-face target.
  const [pickingUpFace, setPickingUpFace] = useState(false);
  // Live ghost preview of the extrude dialog's current params: one entry per
  // body the regen result represents (every new extrude for "new", or the
  // single chosen target for "add"/"remove") — used to swap those bodies' real
  // meshes out for the translucent previews while the dialog is open.
  const [extrudePreview, setExtrudePreview] = useState<{ bodyId: string; mesh: FeatureMesh["mesh"] }[] | null>(null);
  const [extrudePreviewError, setExtrudePreviewError] = useState<string | null>(null);
  /** The extrude on the table takes material away, so its ghost reads as a
   *  removal rather than an arrival (see ghostMeshes). Only the create-time
   *  ghost is at stake: editing a committed extrude applies to the real model
   *  instead of ghosting. */
  const extrudeCutting = extrudeDialog?.mode === "remove";
  // The Sweep dialog: a profile region + the path to sweep it along. Both are
  // armed by clicking the viewport (like Revolve); `armed` says which slot the
  // next click fills, and filling the profile hands the arming to the path.
  const [sweepDialog, setSweepDialog] = useState<{
    profile: { sketchId: string; regionId: string } | null;
    path: { sketchId: string; entityId: string } | null;
    armed: "profile" | "path" | null;
  } | null>(null);
  // The Loft dialog: the sections to blend through, in order. An accumulating
  // slot — the arming stays live so sections are picked one after another, and
  // clicking a listed section removes it.
  const [loftDialog, setLoftDialog] = useState<{
    sections: { sketchId: string; regionId: string }[];
    arming: boolean;
  } | null>(null);
  // True while a dialog is waiting for a sketch REGION (or the geometry around
  // one) to be clicked. It unlocks two things the plain selection path can't
  // offer: hidden sketches are drawn (a sketch consumed by an earlier feature is
  // hidden, and was therefore unpickable — the arming could never be satisfied),
  // and a region outranks the body geometry in front of it in the picker, so a
  // profile behind a solid stays reachable.
  const armingRevolveProfile = revolve.dialog?.armed === "profile";
  const armingSketchProfile =
    armingRevolveProfile || !!extrudeDialog?.arming || !!sweepDialog?.armed || !!loftDialog?.arming;
  // Arming that rides the NORMAL selection raycaster rather than `picking` mode
  // (which has a banner of its own further down). Each of these still needs the
  // banner — without it the only sign the app is waiting on a click is a small
  // highlighted button inside a dialog.
  //
  // The order below mirrors the click router's own precedence in handlePick, so
  // the banner always names the slot that will actually take the next click.
  // Normally only one can be live (each belongs to a different dialog), but
  // nothing stops a second dialog being opened over the first, and then the two
  // orders must not disagree about who wins.
  // (Removed: `selectionArming` built a viewport banner — "Select the closed
  //  sketch region to sweep", "Select the edges and faces to chamfer" — for
  //  every pick a DIALOG had armed. It duplicated the request the dialog's own
  //  armed slot was already making, in a second place, with a second Cancel
  //  button that only disarmed the slot while the dialog's own Cancel closed
  //  the whole thing. A dialog or a modal, never both: the armed slot is the
  //  single signal now. The pick banner survives only for the two picks that
  //  have no dialog behind them — starting a sketch, and the section plane.)
  // The "New Body" dropdown (box/cylinder/sphere) in the viewport toolbar.
  const [newSolidOpen, setNewSolidOpen] = useState(false);
  // Toggle (via the "?" button in the topbar, or the "?" key) that appends each
  // toolbar button's keyboard shortcut to its label, e.g. "⬆ Extrude (E)".
  // Persisted with the other prefs, so it survives a reload.
  const showShortcuts = settings.showShortcuts;
  const toggleShortcuts = useCallback(
    () => updateSettings((s) => ({ showShortcuts: !s.showShortcuts })),
    [updateSettings],
  );
  const kbd = (sc: string): ReactNode => (showShortcuts ? <span className="kbd-hint">{sc}</span> : null);
  // Collapsed circle/rectangle flyouts: which group (if any) is expanded, and the
  // last-used variant each collapses to. Selecting any tool (button OR shortcut)
  // updates the remembered variant and closes any open flyout.
  const [expandedSketchGroup, setExpandedSketchGroup] = useState<SketchGroupId | null>(null);
  const [circleVariant, setCircleVariant] = useState<SketchTool>("circle-center");
  const [rectVariant, setRectVariant] = useState<SketchTool>("rect-corner");
  const [patternVariant, setPatternVariant] = useState<SketchTool>("pattern-linear");
  const [trimVariant, setTrimVariant] = useState<SketchTool>("trim");
  // Trim/Extend: the entity under the cursor and where, reported by the viewport
  // so the preview can show the exact piece the click would take (or add).
  const [trimHover, setTrimHover] = useState<{ entityId: string; uv: Vec2 } | null>(null);
  // The grouped geometric-constraint button: which constraint the always-visible
  // primary button represents (last one used, like the drawing-tool variants),
  // and whether the ▸ flyout of the others is open.
  const [constraintChoice, setConstraintChoice] = useState<ConstraintKind>("parallel");
  const [constraintFlyoutOpen, setConstraintFlyoutOpen] = useState(false);
  useEffect(() => {
    if (sketchTool === "circle-center" || sketchTool === "circle-3p") setCircleVariant(sketchTool);
    else if (sketchTool === "rect-corner" || sketchTool === "rect-center") setRectVariant(sketchTool);
    else if (sketchTool === "pattern-linear" || sketchTool === "pattern-circular") setPatternVariant(sketchTool);
    else if (sketchTool === "trim" || sketchTool === "extend") setTrimVariant(sketchTool);
    // A stale hover would keep previewing a piece of a tool that's no longer on.
    setTrimHover(null);
    setExpandedSketchGroup(null);
  }, [sketchTool]);
  // Dismiss an open flyout when clicking anything outside a sketch group (the
  // opening click already completed before this listener attaches).
  useEffect(() => {
    if (!expandedSketchGroup) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.(".sketch-group")) setExpandedSketchGroup(null);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [expandedSketchGroup]);
  // Same dismiss-on-outside-click for the constraint flyout.
  useEffect(() => {
    if (!constraintFlyoutOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.(".constraint-group")) setConstraintFlyoutOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [constraintFlyoutOpen]);
  // The Variables section is collapsible (to reclaim panel space). Default:
  // open for a short list (< 5 variables), collapsed for a long one so it
  // doesn't dominate the panel. Set from the loaded doc (see the restore effect)
  // and then left wherever the user puts it.
  const VARS_OPEN_THRESHOLD = 5;
  // Trailing debounce (ms) before a resolved-doc change triggers a kernel regen,
  // so bursts of edits collapse into one rebuild (see the regen effect).
  const REGEN_DEBOUNCE_MS = 60;
  const [variablesOpen, setVariablesOpen] = useState(() => doc.variables.length < VARS_OPEN_THRESHOLD);
  // Timeline and Parts collapse the same way Variables does — open by default,
  // since they're the panel's main content.
  const [timelineOpen, setTimelineOpen] = useState(true);
  const [partsOpen, setPartsOpen] = useState(true);
  // Height of the timeline's own scroll box, dragged via the splitter below it.
  const [timelineHeight, setTimelineHeight] = useState(260);
  const startTimelineResize = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = timelineHeight;
    const move = (ev: globalThis.PointerEvent) => setTimelineHeight(clamp(startHeight + ev.clientY - startY, 80, 600));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  // The viewport <main> — the containing block every floating dialog is
  // positioned in, so its size is what a placement has to fit inside.
  const viewportElRef = useRef<HTMLElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const dxfInputRef = useRef<HTMLInputElement>(null);
  // The "Import ▾" flyout (STEP part / DXF sketch) in the Parts panel.
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const importMenuRef = useRef<HTMLDivElement>(null);
  // The topbar's "New ▾" kind menu (Part / Assembly).
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const newMenuRef = useRef<HTMLDivElement>(null);
  // The DXF placement dialog: raw file text + a live parse preview (counts), plus
  // the chosen destination plane and unit scale. Held open until the user
  // confirms; the sketch is built from `text` re-parsed at the chosen scale.
  const [dxfDialog, setDxfDialog] = useState<{
    fileName: string;
    text: string;
    planeKey: string;
    unitsKey: DxfUnitsKey;
    preview: { total: number; skipped: number };
  } | null>(null);
  const startDimensionRef = useRef<() => void>(() => {});
  const dimPendingRef = useRef(dimPending);
  dimPendingRef.current = dimPending;
  const dimInputRef = useRef(dimInput);
  dimInputRef.current = dimInput;
  const [datumVisibility, setDatumVisibility] = useState<DatumVisibility>(DEFAULT_DATUM_VISIBILITY);
  const viewApiRef = useRef<ViewportApi | null>(null);
  // Section view: pure viewport state — no undo, no timeline.
  // Same bucket as datumVisibility/selFilter above: it changes nothing about the
  // geometry, so it never goes through setDoc. `offset` is measured along the
  // ref's own (unflipped) normal; `flip` picks which half is kept. Persisted to
  // IndexedDB alongside the doc (see storage/db.ts) but outside `doc` itself.
  const [sectionView, setSectionView] = useState<SectionViewState>(DEFAULT_SECTION_VIEW);
  // Camera projection. The viewport boots orthographic (see Viewport.tsx), so this
  // mirrors that default; the toolbar toggle flips it via the viewport API. View-
  // only, like sectionView — not part of the document.
  const [perspective, setPerspective] = useState(false);

  const setSketchTool = (t: SketchTool) => {
    // Activating Text with a single text entity selected re-opens it for editing
    // (pre-filled), instead of starting a fresh placement.
    if (t === "text") {
      const sel = selectedSketchEntities;
      const existing = sel.length === 1 && sel[0].type === "text" ? sel[0] : null;
      setProjectSession(null);
      setOffsetSession(null);
      setMirrorSession(null);
      setPatternSession(null);
      setSketchToolState("text");
      setDraft([]);
      setPolySidesOpen(false);
      setTextDraft(
        existing
          ? { anchor: existing.p, value: existing.value, height: String(existing.height), editId: existing.id }
          : null,
      );
      return;
    }
    setTextDraft(null); // switching tools abandons any in-progress text placement
    // Offset isn't a free-draw tool: it acts on the current selection. Validate
    // it forms a single chain and open the offset session (or flash the error
    // and stay in Select). beginOffset is defined below — a closure, so it's
    // initialised by the time any click/keypress calls this.
    if (t === "offset") {
      setProjectSession(null);
      setPatternSession(null);
      beginOffsetRef.current();
      return;
    }
    setOffsetSession(null);
    // Mirror opens a session that arms an axis on the next line click, then
    // mirrors each subsequently clicked entity. Starting any other tool ends it.
    if (t === "mirror") {
      setProjectSession(null);
      setPatternSession(null);
      setMirrorSession({ axisEntityId: null, sourceIds: [], previews: [] });
      setSketchToolState("mirror");
      setDraft([]);
      setPolySidesOpen(false);
      return;
    }
    setMirrorSession(null);
    // Project/Convert: clicking body edges/vertices projects them onto the plane.
    if (t === "project") {
      setProjectSession({ refs: [], keys: [], previews: [] });
      setPatternSession(null);
      setSketchToolState("project");
      setDraft([]);
      setPolySidesOpen(false);
      return;
    }
    setProjectSession(null);
    // Pattern (linear/circular): a session that accumulates source entities by
    // click, seeded from whatever is already selected (the Select tool toggle-
    // accumulates, so a multi-entity selection is often already there). Only
    // hand-authored entities are eligible — derived ops can't chain. Switching
    // between the two pattern variants keeps the accumulated sources.
    if (t === "pattern-linear" || t === "pattern-circular") {
      const prev = patternSessionRef.current;
      const seed = prev ? prev.sourceIds : selectedSketchEntities.filter((e) => !e.derivedFrom).map((e) => e.id);
      setPatternSession({
        kind: t === "pattern-linear" ? "linear" : "circular",
        sourceIds: seed,
        count: prev?.count ?? (t === "pattern-linear" ? "3" : "6"),
        dx: prev?.dx ?? "10",
        dy: prev?.dy ?? "0",
        center: prev?.center ?? null,
        mode: prev?.mode ?? "full",
        angle: prev?.angle ?? "90",
        symmetric: prev?.symmetric ?? false,
      });
      setSelection([]);
      setSketchToolState(t);
      setDraft([]);
      setPolySidesOpen(false);
      return;
    }
    setPatternSession(null);
    setSketchToolState(t);
    setDraft([]); // starting a new tool abandons any in-progress points
    // Selecting the polygon tool (re)opens its Sides prompt, seeded with the
    // committed count; any other tool dismisses it.
    if (t === "polygon") {
      setPolySidesText(String(polygonSides));
      setPolySidesOpen(true);
    } else setPolySidesOpen(false);
  };
  const beginOffsetRef = useRef<() => void>(() => {});
  // Geometry from the last kernel regen, keyed by feature id. Color/opacity
  // live on the feature and are overlaid in `meshes` below so tweaking them
  // doesn't require re-running the (expensive) kernel regen.
  const [rawMeshes, setRawMeshes] = useState<{ id: string; mesh: FeatureMesh["mesh"] }[]>([]);
  // Bumped once per regen when the FINAL (complete) result lands — not on the
  // progressive per-body updates. Effects that must see the whole rebuilt scene
  // (the associative Project reproject) key off this instead of `rawMeshes`, so
  // they don't fire against a half-streamed model.
  const [regenSettledSeq, setRegenSettledSeq] = useState(0);
  // "The open document has finished drawing" — what the thumbnail capture and
  // the switch-in framing wait for. A part's is its regen settling; an
  // assembly's is its sources having loaded (the empty part model behind it
  // settles too, before anything is drawn, so it mustn't count).
  const [paintSeq, setPaintSeq] = useState(0);
  const paintSeqRef = useRef(paintSeq);
  paintSeqRef.current = paintSeq;
  // The build progress card (ui/BuildProgress.tsx): set when a document opens
  // whose model isn't drawn yet, until it paints (paintSeq passes `atSeq`).
  // While it's set, the kernel's steps are kept in `regenStep` for the card;
  // otherwise they're ignored, so editing never re-renders for them.
  const [loadWatch, setLoadWatch] = useState<{ atSeq: number } | null>(null);
  const loadWatchRef = useRef(loadWatch);
  loadWatchRef.current = loadWatch;
  const [regenStep, setRegenStep] = useState<NamedStep | null>(null);
  useEffect(() => {
    if (regenSettledSeq && !isAssembly) setPaintSeq((s) => s + 1);
    // isAssembly is read, not a trigger: switching kinds isn't a paint.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regenSettledSeq]);

  // Document persistence: IndexedDB boot-restore, debounced autosave, thumbnails,
  // the multi-document actions and the multi-tab guard. Called HERE rather than
  // with the other document state further up because its inputs — the viewport
  // ref, rawMeshes, regenSettledSeq — are declared above this line and nothing
  // between reads what it returns.
  // Every feature dialog's close, set further down once they're all declared.
  const closeDialogsRef = useRef<() => void>(() => {});
  const {
    docIdRef,
    docName,
    setDocName,
    activeId,
    docInOtherTab,
    docRecoveryBanner,
    setDocRecoveryBanner,
    openDocument,
    newDocument,
    duplicateDocument,
    deleteDocument,
    renameDocument,
    exportDocument,
    exportDocuments,
    importDocuments,
    flushSave,
    canReplaceActive,
    adoptExternalRecord,
  } = usePersistedDocuments({
    doc,
    resetDoc,
    assembly,
    resetAssembly,
    rawMeshes,
    setRawMeshes,
    regenSettledSeq: paintSeq,
    sectionView,
    setSectionView,
    datumVisibility,
    setDatumVisibility,
    setSelection,
    viewApiRef,
    // The Variables panel defaults open/collapsed by the incoming document's
    // variable count — a panel concern, so the hook takes it as a callback
    // rather than knowing about VARS_OPEN_THRESHOLD.
    // A dialog belongs to the document it was opened on: switching documents
    // (New, Open, Duplicate) closes it and its ghost.
    onDocumentAdopted: (next, { drawn }) => {
      const watch = !drawn && (READ_ONLY || SHOW_BUILD_PROGRESS_FOR_OWN_DOCUMENTS);
      setLoadWatch(watch ? { atSeq: paintSeqRef.current } : null);
      setRegenStep(null);
      setVariablesOpen(next.variables.length < VARS_OPEN_THRESHOLD);
      closeDialogsRef.current();
    },
    downloadBlob,
    safeFilename,
  });
  // Google Drive sync — hidden entirely where the /api/drive Functions aren't
  // deployed (a static self-host, or `npm run dev` without `npm run dev:api`).
  const drive = useDriveSync({
    // A change signal only: whichever model the open document edits.
    doc: assembly ?? doc,
    docName,
    getActiveId: () => docIdRef.current,
    flushSave,
    canReplaceActive,
    adoptExternalRecord,
    openDocument,
    renameDocument,
    deleteDocument,
  });
  const [driveDialogOpen, setDriveDialogOpen] = useState(false);
  /** The Drive dialog was opened from the Documents list's Review link, so it
   *  offers the way back there. */
  const [driveFromDocs, setDriveFromDocs] = useState(false);
  // However the dialog goes away (closed, Shared links, Drive switched off
  // under it), the next one opened from elsewhere has no way back to offer.
  const driveDialogShown = driveDialogOpen && !!drive.config?.enabled;
  useEffect(() => {
    if (!driveDialogShown) setDriveFromDocs(false);
  }, [driveDialogShown]);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [sharedLinksOpen, setSharedLinksOpen] = useState(false);
  // The account's share links (share/useShares.ts), while sharing is on and
  // Drive is connected: for the Shared links dialog, the Documents dialog's
  // marks, and stopping a deleted document's link.
  // A copy of a share link: a newer version of the link is offered, to merge
  // in (share/useShareUpdate.ts).
  const shareUpdate = useShareUpdate(activeId, !READ_ONLY);
  /** The viewer: the owner has shared a newer version since this page opened. */
  const viewerOutdated = useViewerUpdate(VIEW_SHARE_ID);
  /** The update being reviewed (ShareUpdateDialog). */
  const [reviewing, setReviewing] = useState<PendingUpdate | null>(null);
  const openReview = async () => {
    try {
      const p = await shareUpdate.review();
      if (p) setReviewing(p);
      else setCopyNote("Your copy already has the owner's latest version.");
    } catch (e) {
      setCopyNote(`Couldn't read the owner's new version. ${(e as Error).message}`);
    }
  };
  /** A one-line note about a copy: names it had to number, an undo that
   *  couldn't put everything back. */
  const [copyNote, setCopyNote] = useState<string | null>(() => copyNoteOf(takeCopyResult()));
  /** After an update or its undo: show the open document's new content, and
   *  an open assembly's new parts. */
  const showWritten = (written: { id: string }[]) => {
    const mine = written.find((r) => r.id === docIdRef.current);
    if (mine) adoptExternalRecord(mine as Parameters<typeof adoptExternalRecord>[0]);
    if (isAssembly) refreshSources();
  };
  const shares = useShares(drive.config?.sharing ? drive.api : null);
  // Re-read when the Documents dialog opens, so its marks are current.
  useEffect(() => {
    if (docsDialogOpen) void shares.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docsDialogOpen]);
  /** Delete a document and stop its share link: a link must not outlive its
   *  document. Never held up by Drive (share/useShares.ts): a link that can't
   *  be stopped now is stopped when Drive next answers. The document goes
   *  first, so a delete that fails leaves its link running; it's queued
   *  beforehand, so a page closed mid-way still stops it. */
  const deleteDocumentAndLink = async (id: string, del: (id: string) => Promise<void>) => {
    shares.queue([id]);
    try {
      await del(id);
    } catch (e) {
      shares.unqueue([id]);
      throw e;
    }
    await shares.stopFor([id]);
  };

  // The open document's folder, shown dimmed before its title. Re-read when the
  // document changes, when the Documents dialog closes, when sync changed
  // documents, and on any folder or filing write (the agent's, say:
  // storage/folders.ts announces them).
  const [docFolderPath, setDocFolderPath] = useState<{ id: string; name: string }[]>([]);
  // A breadcrumb folder clicked: Documents opens on it (All, expanded, shown).
  const [docsFocusFolder, setDocsFocusFolder] = useState<string | null>(null);
  const syncRevision = drive.snapshot?.localRevision ?? 0;
  const [foldersRevision, setFoldersRevision] = useState(0);
  useEffect(() => onFoldersChanged(() => setFoldersRevision((n) => n + 1)), []);
  useEffect(() => {
    if (docsDialogOpen || !activeId) return;
    let live = true;
    Promise.all([listMeta(), listFolders()])
      .then(([metas, folders]) => {
        if (!live) return;
        const names = new Map(folders.map((f) => [f.id, f.name]));
        const at = metas.find((m) => m.id === activeId)?.folderId;
        setDocFolderPath(ancestorsOf(folders, at).map((id) => ({ id, name: names.get(id)! })));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [activeId, docsDialogOpen, syncRevision, foldersRevision]);

  // --- The assembly workspace (src/assembly/, docs/ASSEMBLY-PLAN.md) ---------
  // Builds a part document that has never been built on this device, through
  // the same worker (its caches are content-keyed, so this can't disturb the
  // open document's).
  const buildDocument = useMemo<BuildDocument | null>(() => {
    const kernel = kernelRef.current;
    if (!ready || !kernel) return null;
    return async (d) => {
      const { results } = await kernel.regenerate(resolveDocument(d).features, undefined, undefined, (step) => {
        if (loadWatchRef.current)
          setRegenStep({ ...step, name: d.features.find((f) => f.id === step.featureId)?.name });
      });
      if (loadWatchRef.current) setRegenStep(null);
      return results.flatMap((r) => (r.ok ? [{ id: r.id, mesh: r.mesh }] : []));
    };
  }, [ready]);
  /** Build a part model as an update would leave it (share/buildCheck.ts). */
  const checkBuild = useMemo<BuildCheck | null>(() => {
    const kernel = kernelRef.current;
    if (!ready || !kernel) return null;
    return async (d) => {
      const { results } = await kernel.regenerate(resolveDocument(d).features);
      return {
        built: new Set(results.flatMap((r) => (r.ok ? [r.id] : []))),
        failed: results.flatMap((r) => (r.ok ? [] : [{ id: r.id, error: r.error }])),
      };
    };
  }, [ready]);
  // Its state and behaviour live in useAssemblyWorkspace; App reads what to
  // show in the shared Viewport, panel and toolbar from it.
  const {
    asmDrag,
    asmDragMessage,
    asmDragPoses,
    asmDragRotates,
    asmDragTranslates,
    asmFaces,
    asmMode,
    asmMoveFields,
    asmMoveOpen,
    asmMoveTarget,
    asmNow,
    asmSelected,
    asmSelectedSet,
    asmSources,
    asmSourcesSettled,
    refreshSources,
    asmTransformEdit,
    asmVariables,
    asmVariablesOpen,
    animation: mateAnimation,
    openAnimation,
    openAnimationAll,
    exportAssembly,
    duplicating,
    askDuplicate,
    closeDuplicate,
    duplicate,
    relations: mateRelations,
    openRelation,
    interference,
    openInterference,
    assemblyMeshes,
    canMate,
    cancelInstanceMove,
    clearAssemblySelection,
    commitInstanceMove,
    handleAssemblyPick,
    insertOpen,
    insertParts,
    mates,
    openMateDialog,
    previewInstanceMove,
    removeSelectedInstances,
    rotateAxis,
    setAsmSelected,
    setAsmVariablesOpen,
    setInsertOpen,
    setMoveMode,
    setRotateAxis,
  } = useAssemblyWorkspace({
    assembly,
    setAssembly,
    activeId,
    genId,
    buildDocument,
    onPainted: () => setPaintSeq((s) => s + 1),
    viewApi: viewApiRef,
    kernel: kernelRef,
  });
  // An open assembly whose parts are still only in Drive (it came down before
  // they did, or they were taken off this device): bring them down and show
  // them, rather than a list of missing parts. Checked once each time an
  // assembly is opened, after a sync pass has said what Drive holds: a part
  // taken off this device while the assembly is open stays off. The engine
  // keeps asking for what didn't come down (offline, a name clash), and a
  // sync pass that changed documents re-reads the sources.
  const sourcesCheckedFor = useRef<string | null>(null);
  useEffect(() => {
    if (activeId !== sourcesCheckedFor.current) sourcesCheckedFor.current = null;
    if (!isAssembly || !asmSourcesSettled || !activeId || sourcesCheckedFor.current === activeId) return;
    if (!drive.engine || !drive.snapshot?.lastSyncedAt) return;
    sourcesCheckedFor.current = activeId;
    const inDrive = new Set(drive.snapshot.cloudOnly.flatMap((r) => (r.docId ? [r.docId] : [])));
    const want = [...asmSources].filter(([id, s]) => s.status === "missing" && inDrive.has(id)).map(([id]) => id);
    if (!want.length) return;
    drive.engine
      .pullSources(want)
      .then(refreshSources)
      .catch(() => {});
  }, [isAssembly, asmSourcesSettled, asmSources, activeId, drive.engine, drive.snapshot, refreshSources]);
  useEffect(() => {
    if (isAssembly) refreshSources();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncRevision]);
  // Opened a part from an assembly's instance row: a "Back to <assembly>" chip in
  // the top bar takes you straight back, with that instance selected again. It
  // lasts while you're in that part — editing it is the point — and goes the
  // moment you open any other document, the assembly included.
  const [backToAssembly, setBackToAssembly] = useState<{
    assemblyId: string;
    name: string;
    partDocId: string;
    instanceId: string;
  } | null>(null);
  useEffect(() => {
    if (!backToAssembly || activeId === backToAssembly.partDocId) return;
    // Declared after the workspace's own reset-on-switch effect, so this
    // selection lands after it is cleared.
    if (activeId === backToAssembly.assemblyId) setAsmSelected([backToAssembly.instanceId]);
    setBackToAssembly(null);
    // Only a document switch decides; setting the chip (still on the assembly)
    // must not clear it on the spot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);
  // A switch between a part and its assembly in flight: a second click while the
  // first is still saving would race it (whichever document lands last wins,
  // and the way back may not match), so it is ignored.
  const navigating = useRef(false);
  /** Open `docId` from the assembly/part pair, saying why if it can't be. */
  const navigateTo = (docId: string) => {
    if (navigating.current) return;
    navigating.current = true;
    openDocument(docId)
      .catch((err: unknown) => {
        setBackToAssembly(null);
        flashMsg(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        navigating.current = false;
      });
  };
  /** Open an instance's part document, remembering the way back. */
  const openInstanceSource = (docId: string, instanceId: string) => {
    if (navigating.current) return;
    setBackToAssembly({ assemblyId: activeId!, name: docName, partDocId: docId, instanceId });
    navigateTo(docId);
  };
  // The mate hovered in the Move panel's list (the side panel scrolls to it).
  const [revealMateId, setRevealMateId] = useState<string | null>(null);
  /** Open a mate for editing, from its side-panel row or the Move panel's list. */
  const editMate = (id: string) => {
    setAsmSelected([]);
    mateAnimation.close();
    mateRelations.close();
    mates.openEdit(id);
  };
  // The first-connect choice and auth outcomes need the user: bring the dialog
  // up for them. Later issues (conflicts…) only badge the button — they never
  // interrupt modelling.
  const driveOnboarding = !!drive.snapshot?.onboarding;
  const driveNoticeKind = drive.notice?.kind;
  useEffect(() => {
    if (driveOnboarding || driveNoticeKind === "error") setDriveDialogOpen(true);
  }, [driveOnboarding, driveNoticeKind]);
  // When set, only this body is rendered (isolate); others are hidden until exit.
  const [isolatedBodyId, setIsolatedBodyId] = useState<string | null>(null);
  // Which geometry kinds clicking can pick (selection filters).
  const [selFilter, setSelFilter] = useState<SelectionFilter>({ body: true, face: true, edge: true, vertex: true });
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Non-fatal kernel notices per feature id: a topological reference that had
  // to be re-matched geometrically (name churn after an upstream edit) or was
  // partially lost. Shown as an amber badge in the timeline.
  const [warnings, setWarnings] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // Coarse progress while the kernel meshes a huge imported body face-by-face
  // (a long-running import); null when no such mesh is in flight.
  const [meshProgress, setMeshProgress] = useState<{ done: number; total: number } | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  // Agent regen coordinator. The regen effect feeds these refs the
  // instant a regen settles — synchronously, ahead of React's re-render — so an
  // agent op can await regen and a follow-up read/screenshot sees fresh geometry
  // without polling. `agentMeshesRef` mirrors `rawMeshes`; `agentErrorsRef`
  // mirrors the merged error map; `regenWaitersRef` holds one-shot resolvers.
  const agentMeshesRef = useRef<AgentMesh[]>([]);
  const agentErrorsRef = useRef<Record<string, string>>({});
  // Mirrors the kernel's non-fatal per-feature warnings (re-matched/lost
  // topological references) so agent op results can report them.
  const agentWarningsRef = useRef<Record<string, string>>({});
  // Monotonic count of regens that have *started*. A waiter must only resolve on
  // a regen that began after it started waiting — otherwise a regen already in
  // flight (e.g. the slow initial load) would resolve it before the agent's edit
  // is even regenerated.
  const regenStartSeqRef = useRef(0);
  const regenWaitersRef = useRef<{ threshold: number; settle: (s: RegenSettle) => void }[]>([]);
  const waitForRegen = useCallback(
    (timeoutMs = 8000): Promise<RegenSettle> =>
      new Promise((resolve) => {
        let done = false;
        const settle = (s: RegenSettle) => {
          if (!done) {
            done = true;
            resolve(s);
          }
        };
        regenWaitersRef.current.push({ threshold: regenStartSeqRef.current, settle });
        // Never hang: if regen doesn't settle (kernel not ready, a competing
        // edit cancelled it), resolve with whatever errors we last knew.
        setTimeout(
          () => settle({ errors: agentErrorsRef.current, warnings: agentWarningsRef.current, timedOut: true }),
          timeoutMs,
        );
      }),
    [],
  );
  // Boolean dialog. `operandIds` is the operand list for union/intersect; for
  // subtract the operands split into a single `base` + accumulating `tools`, with
  // `armed` saying which subtract slot the next viewport click fills.
  const [booleanDialog, setBooleanDialog] = useState<{
    op: BooleanOp;
    operandIds: string[];
    base: string | null;
    tools: string[];
    armed: "base" | "tools" | null;
    /** Subtract options (see BooleanFeature.offset / keepTools). */
    offset: string;
    keepTools: boolean;
    editId?: string;
  } | null>(null);

  // The Pattern dialog owns its own state machine: three two-level reference
  // slots, each able to hold a world axis or a picked line/face, and switching
  // between those has to cancel an in-flight viewport pick. See usePatternDialog.
  const pattern = usePatternDialog({
    doc,
    setDoc,
    picking,
    pickPurpose,
    setPicking,
    setPickPurpose,
    releaseFocus,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
    scope: resolved.scope,
  });

  // The Shell dialog owns its own state machine. Its commit is asynchronous — it
  // puts the feature in the timeline and reads the result off the real
  // regeneration — which is why a busy flag, a mapped kernel error and a run
  // counter travel with it. See useShellDialog.
  const shell = useShellDialog({
    doc,
    setDoc,
    scope: resolved.scope,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
    waitForRegen,
  });

  // Own the worker's lifecycle here so each mount cycle (incl. StrictMode's
  // mount/unmount/remount) gets a fresh, live kernel rather than a disposed one.
  useEffect(() => {
    const kernel = new KernelClient();
    kernelRef.current = kernel;
    setReady(true);
    return () => {
      kernel.dispose();
      kernelRef.current = null;
      setReady(false);
    };
  }, []);

  // ("New Body" closes on an outside click too, but that dropdown now lives
  // inside <OverflowToolbar>, which owns the listener.)

  // Close the Parts "Import ▾" flyout when clicking outside it.
  useEffect(() => {
    if (!importMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!importMenuRef.current?.contains(e.target as Node)) setImportMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [importMenuOpen]);

  // …and the topbar's "New ▾" menu.
  useEffect(() => {
    if (!newMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!newMenuRef.current?.contains(e.target as Node)) setNewMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [newMenuOpen]);

  // Latest doc/resolved for effects that fire off async kernel builds (the
  // reproject effect runs after a regen and must read the current state, not a
  // closure captured when the effect was registered).
  const docRef = useRef(doc);
  docRef.current = doc;
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;

  // The section-view ref resolved to a concrete frame. Falls back to the
  // default (Front datum) if the ref pointed at a since-deleted reference
  // plane — a datum or a frozen face frame (the common cases) always resolve.
  const sectionFrame = useMemo(() => {
    try {
      return frameOf(sectionView.ref, resolved.planeFrames);
    } catch {
      return frameOf(DEFAULT_SECTION_VIEW.ref);
    }
  }, [sectionView.ref, resolved.planeFrames]);

  // User-created reference planes that resolved to a frame — rendered in the
  // viewport and selectable for sketching / as a base for further planes.
  const userPlanes = useMemo(
    () =>
      doc.features
        .filter((f): f is PlaneFeature => f.type === "plane" && resolved.planeFrames.has(f.id))
        .map((f) => ({
          id: f.id,
          name: f.name,
          frame: resolved.planeFrames.get(f.id)!,
          color: f.color,
          hidden: !!f.hidden,
          image: f.image,
        })),
    [doc, resolved.planeFrames],
  );
  // Hiding a plane is a view toggle: it drops out of the viewport (so it's no
  // longer drawn or pickable) but stays in every plane list, and anything built
  // on it keeps resolving.
  const visibleUserPlanes = useMemo(() => userPlanes.filter((p) => !p.hidden), [userPlanes]);

  // Live ghost of the reference-plane dialog: as soon as the picked inputs
  // define a frame, preview where the new plane will land (pure geometry — the
  // same resolvers `resolvePlanes` uses, no kernel round trip). Create only: an
  // edit live-applies to the real plane, which would double up with a ghost.
  const ghostPlaneFrame = useMemo<PlaneFrameData | null>(() => {
    const d = planeDialog;
    if (!d || d.editId) return null;
    try {
      if (d.method === "through") {
        const [p0, p1, p2] = d.points;
        return d.points.length === 3 ? planeThrough3Points(p0, p1, p2) : null;
      }
      if (!d.base) return null;
      const base = frameOf(d.base, resolved.planeFrames);
      if (d.method === "midplane") return d.refB ? midplaneFrame(base, frameOf(d.refB, resolved.planeFrames)) : null;
      if (d.method === "angle") return angledFrame(base, d.angleAxis, evaluateExpression(d.angle, resolved.scope));
      return offsetFrame(base, evaluateExpression(d.offset, resolved.scope));
    } catch {
      return null; // an unresolved reference or a bad expression — no ghost
    }
  }, [planeDialog, resolved.planeFrames, resolved.scope]);

  /** The plane whose dialog is open, as its image is drawn on it. */
  const dialogPlaneFrame = datumDialog
    ? PLANES[datumDialog.id]
    : planeDialog?.editId
      ? (resolved.planeFrames.get(planeDialog.editId) ?? null)
      : ghostPlaneFrame;
  // Background images: each is shown while its plane is, and always while its
  // plane's dialog is open.
  const sketchDatum = useMemo(() => {
    const s = editingSketchId ? doc.features.find((f) => f.id === editingSketchId) : undefined;
    return s?.type === "sketch" ? (s.plane.kind === "datum" ? s.plane.id : "other") : null;
  }, [doc.features, editingSketchId]);
  const planeImages = useMemo<RenderPlaneImage[]>(() => {
    const out: RenderPlaneImage[] = [];
    const add = (planeId: string, frame: PlaneFrameData, image: PlaneImage | null | undefined) => {
      const at = image && placeImage(image, resolved.scope);
      if (!at) return;
      out.push({
        planeId,
        source: image.source,
        corners: imageCorners(frame, at),
        opacity: image.opacity,
        mirror: !!image.mirror,
        onTop: !!image.onTop,
      });
    };
    for (const id of Object.keys(PLANES) as SketchPlaneId[]) {
      // A sketch hides the standard planes it isn't on.
      const shown = datumVisibility[id] && (!sketchDatum || sketchDatum === id);
      if (shown || datumDialog?.id === id) add(id, PLANES[id], doc.datumImages?.[id]);
    }
    for (const p of userPlanes) if (!p.hidden || planeDialog?.editId === p.id) add(p.id, p.frame, p.image);
    if (planeDialog && !planeDialog.editId && ghostPlaneFrame) add("new", ghostPlaneFrame, planeDialog.image);
    return out;
  }, [
    doc.datumImages,
    userPlanes,
    resolved.scope,
    datumVisibility,
    sketchDatum,
    datumDialog?.id,
    planeDialog,
    ghostPlaneFrame,
  ]);
  const calibration = useMemo(
    () => (imageCal && dialogPlaneFrame ? { frame: dialogPlaneFrame, points: imageCal.points } : null),
    [imageCal, dialogPlaneFrame],
  );

  // Regenerate whenever the resolved document changes — the kernel runs off-thread.
  // A short trailing debounce coalesces bursts (slider drags, multi-step edits)
  // into ONE regen: without it each intermediate `resolved` kicks off a full
  // worker rebuild that the next supersedes — the client drops the stale result,
  // but the worker already spent the time. The delay is negligible next to a
  // heavy regen, and geometry the model already shows stays on screen meanwhile.
  useEffect(() => {
    const kernel = kernelRef.current;
    if (!ready || !kernel) return;
    let cancelled = false;

    const timer = setTimeout(() => {
      setBusy(true);
      // This regen's start ordinal — waiters that began before it resolve on it.
      const myStart = (regenStartSeqRef.current += 1);
      // Captured outcome handed to anyone awaiting this regen (the agent layer).
      let settle: RegenSettle = { errors: { ...resolved.errors } };
      // Optional end-to-end latency measurement (submit → results). Enable with
      // `?perf` in the URL to objectively compare regen responsiveness.
      const perfT0 = PERF_LOG ? performance.now() : 0;

      kernel
        .regenerate(
          resolved.features,
          (r) => {
            // Progressive paint: fold each body into the shown set the moment it's
            // meshed (replace by id, else append) so a heavy rebuild reveals the
            // model piece by piece instead of all at once. The final result below
            // is authoritative and reconciles (drops bodies that no longer exist).
            if (cancelled || !r.ok) return;
            setRawMeshes((prev) => {
              const next = prev.slice();
              const i = next.findIndex((m) => m.id === r.id);
              if (i >= 0) next[i] = { id: r.id, mesh: r.mesh };
              else next.push({ id: r.id, mesh: r.mesh });
              return next;
            });
          },
          (_featureId, done, total) => {
            if (!cancelled) setMeshProgress(done < total ? { done, total } : null);
          },
          (step) => {
            if (cancelled || !loadWatchRef.current) return;
            setRegenStep({ ...step, name: docRef.current.features.find((f) => f.id === step.featureId)?.name });
          },
        )
        .then(({ results, warnings: regenWarnings }) => {
          if (cancelled) return;
          const nextMeshes: { id: string; mesh: FeatureMesh["mesh"] }[] = [];
          const regenErrors: Record<string, string> = { ...resolved.errors };
          for (const r of results) {
            if (r.ok) nextMeshes.push({ id: r.id, mesh: r.mesh });
            else {
              regenErrors[r.id] = r.error;
              // Through the ref: this lands after an async regen, so the current
              // document is what names the feature, not the one this effect captured.
              const name = docRef.current.features.find((f) => f.id === r.id)?.name ?? r.id;
              console.error(`[open-poly] feature "${name}" (${r.id}) failed:`, r.error);
            }
          }
          setRawMeshes(nextMeshes);
          setRegenSettledSeq((s) => s + 1);
          setErrors(regenErrors);
          setWarnings(regenWarnings);
          setFatal(null);
          // Feed the agent refs synchronously (ahead of React's commit).
          agentMeshesRef.current = nextMeshes;
          agentErrorsRef.current = regenErrors;
          agentWarningsRef.current = regenWarnings;
          settle = { errors: regenErrors, warnings: regenWarnings, bodyIds: nextMeshes.map((m) => m.id) };
        })
        .catch((err) => {
          if (cancelled) return;
          console.error("regeneration failed:", err);
          setFatal(String(err?.message ?? err));
          settle = { errors: agentErrorsRef.current, warnings: agentWarningsRef.current };
        })
        .finally(() => {
          if (cancelled) return;
          setBusy(false);
          setMeshProgress(null);
          if (PERF_LOG)
            console.log(
              `[perf] regen round-trip ${(performance.now() - perfT0).toFixed(0)} ms (${resolved.features.length} features)`,
            );
          // Resolve only waiters that began before this regen started; keep the
          // rest pending for a later regen.
          const stillWaiting: typeof regenWaitersRef.current = [];
          for (const w of regenWaitersRef.current) {
            if (myStart > w.threshold) w.settle(settle);
            else stillWaiting.push(w);
          }
          regenWaitersRef.current = stillWaiting;
        });
    }, REGEN_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [resolved, ready]);

  // Associative Project/Convert ("Use"): after every kernel build, re-project each
  // `project` DerivedOp's source body edges/vertices onto its sketch plane and
  // refresh the generated entities, so projected geometry tracks the source body
  // (Onshape/Fusion behaviour). This is IMPURE — it reads the live world-space
  // edge polylines off the rendered bodies, by persistent edge name — so it can't
  // live in pure `applyDerived`. It runs after a regen settles (rawMeshes), once
  // the viewport (a child) has rebuilt its scene, so the edges are current.
  //
  // No infinite loop: we only `setDoc` when the freshly-projected entities DIFFER
  // from the stored ones. A source-body change → the first post-build reproject
  // writes new geometry (changed) → that triggers a regen, but those bodies
  // rebuild identically (a sketch's projected geometry is not an input to them) →
  // the next reproject yields identical geometry (unchanged) → no write → settles.
  // So it converges in at most one extra regen.
  useEffect(() => {
    const view = viewApiRef.current;
    if (!view) return;
    const cur = docRef.current;
    const planeFrames = resolvedRef.current.planeFrames;
    let dangling = false;
    let changed = false;
    const features = cur.features.map((f) => {
      if (f.type !== "sketch") return f;
      const projOps = (f.derived ?? []).filter((o) => o.kind === "project");
      if (projOps.length === 0) return f;
      let frame: PlaneFrameData;
      try {
        frame = frameOf(f.plane, planeFrames);
      } catch {
        return f; // sketch plane not resolvable yet — leave its projections alone
      }
      const projOpIds = new Set(projOps.map((o) => o.id));
      const fresh: SketchEntity[] = [];
      for (const op of projOps) {
        if (op.kind !== "project") continue;
        op.refs.forEach((ref, i) => {
          const id = `${op.id}:${i}`;
          if (ref.kind === "vertex") {
            // Vertices have no stable identity across rebuilds; re-project the
            // stored world point (best-effort — tracks the plane, not the body).
            fresh.push(projectedPointEntity(frame, ref.point, id, op.id));
            return;
          }
          // Resolve the edge by its persistent name (stable across rebuilds);
          // fall back to the build-local id for legacy/unnamed edges.
          const poly =
            (ref.edgeName ? view.getEdgeWorldPolylineByName(ref.featureId, ref.edgeName) : null) ??
            view.getEdgeWorldPolyline(ref.featureId, ref.edgeId);
          if (!poly || poly.length < 2) {
            dangling = true; // source edge gone / topology changed (a dangling projection)
            return;
          }
          const e = projectedEntityFromPolyline(frame, poly, id, op.id);
          if (e) fresh.push(e);
        });
      }
      const old = f.entities.filter((e) => e.derivedFrom && projOpIds.has(e.derivedFrom));
      if (sameProjectedEntities(old, fresh)) return f; // converged — no rewrite
      changed = true;
      const rest = f.entities.filter((e) => !(e.derivedFrom && projOpIds.has(e.derivedFrom)));
      return { ...f, entities: [...rest, ...fresh] };
    });
    // Only warn when a dangling source actually changed the result (avoids
    // re-flashing the same banner on every settled rebuild).
    if (changed && dangling) flashMsg("A projected edge's source is missing.");
    if (changed) setDoc({ ...cur, features });
    // Keyed on the SETTLED regen (not progressive partials) so it reprojects
    // against the complete rebuilt scene, never a half-streamed one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regenSettledSeq]);

  // Overlay each body's current color/opacity from the document onto its
  // cached geometry — so changing appearance is instant, not a regen round-trip.
  const meshes = useMemo<FeatureMesh[]>(
    () =>
      rawMeshes.flatMap((m) => {
        if (isolatedBodyId && m.id !== isolatedBodyId) return []; // isolate mode
        // Resolved per PART: a feature's first body reads the feature's own
        // color/opacity/hidden (as it always did), its 2nd/3rd read `doc.parts`.
        // A body modified in place (add/remove/dressup, or a non-copy transform)
        // keeps the id — and appearance — of its source.
        const look = partAppearance(doc, m.id, DEFAULT_SOLID_COLOR);
        if (look.hidden) return []; // hidden part — don't render or pick
        return [{ id: m.id, mesh: m.mesh, color: look.color, opacity: look.opacity }];
      }),
    [rawMeshes, doc, isolatedBodyId],
  );

  // The Transform gizmo is a SESSION, not a dialog: its inputs are viewport drags,
  // so it carries a per-frame readout kept out of the document and a record of how
  // the session began (Cancel deletes a new transform, reverts a re-opened one).
  // See useTransformSession.
  const transform = useTransformSession({
    doc,
    setDoc,
    picking,
    pickPurpose,
    setPicking,
    setPickPurpose,
    releaseFocus,
    selectFeature,
    setSelection,
  });

  // The Chamfer/Fillet dialog owns its own state machine. Two kernel round trips
  // live in there — a debounced one that validates the size AND carries back the
  // ghost deltas, and an authoritative one on commit. See useDressUpDialog.
  const dressUp = useDressUpDialog({
    doc,
    setDoc,
    scope: resolved.scope,
    meshes,
    ready,
    kernelRef,
    beginEdit,
    commitEdit,
    cancelEdit,
    shouldLiveApply,
    selectFeature,
  });

  /** Is a feature dialog on screen? One place, because three things have to
   *  agree about it, and they drift apart if each works it out for itself:
   *
   *   - every modelling tool is inert while one is open (you finish or cancel,
   *     you don't start a second feature on top of the first). A tool that
   *     disables itself for its OWN dialog only leaves Extrude's dialog with
   *     Revolve, Shell and the rest clickable underneath it;
   *   - the viewport's pick banner stays out of the way, since the dialog's own
   *     armed slot is already asking for the pick;
   *   - Escape closes it, in one press.
   *
   *  `transform.arming` and `transform.editId` count: the transform gizmo is a
   *  dialog by any other name. */
  // The Hole dialog's Location slot: the viewport places points (the sketch
  // Point tool's snapping) on the hole's plane, or the face under the pointer
  // until the first pick fixes it.
  const holePlacing = hole.dialog?.armed === "points";
  const gearPlacing = !!gear.dialog?.locating;
  const screwPlacing = !!screw.dialog?.locating;
  const anyDialogOpen =
    !!planeDialog ||
    !!datumDialog ||
    !!extrudeDialog ||
    !!revolve.dialog ||
    !!gear.dialog ||
    !!hole.dialog ||
    !!screw.dialog ||
    !!thread.dialog ||
    !!sweepDialog ||
    !!loftDialog ||
    !!dressUp.dialog ||
    !!shell.dialog ||
    !!booleanDialog ||
    !!mirrorDialog ||
    !!pattern.dialog ||
    !!transform.editId ||
    !!transform.arming;
  /** Each feature dialog's state as it was when it opened, so the shortcut guard
   *  can tell an untouched dialog (swap it for the one asked for) from one holding
   *  work (refuse the key). See DialogBaselines in src/ui/dialogShortcutGuard.ts. */
  const dialogBaselinesRef = useRef<DialogBaselines | null>(null);
  dialogBaselinesRef.current ??= new DialogBaselines();
  const dialogBaselines = dialogBaselinesRef.current;
  /** The armed "pick a plane for the sketch" mode, which has no dialog but is
   *  what the Sketch shortcut opens, so it takes part in the guard like one. It
   *  holds nothing until the plane is clicked, at which point the sketch opens
   *  and the modeling shortcuts are no longer live at all. */
  const sketchPickOpen = picking && pickPurpose === "sketch" && !anyDialogOpen && !editingSketchId;
  /** Every feature dialog, described for the feature-shortcut guard: its state
   *  (null while closed — the baseline is taken from the first state seen), the
   *  shortcut that opens it, its name in the "finish or cancel it first" hint,
   *  whether it is editing an existing feature, and how to cancel it. The same
   *  set as `anyDialogOpen` plus the sketch pick, in the Escape cascade's order;
   *  only one is ever open, since neither the toolbar nor the keyboard will start
   *  a second. `close` is wrapped because most of the close functions are
   *  declared further down the component. The Transform session's state is the
   *  feature it made (its drag results land there), or an empty object while it
   *  waits for a body, so picking that body counts as touching it. */
  const featureDialogs = (
    [
      {
        key: "plane",
        state: planeDialog,
        shortcut: "model.plane",
        label: "Plane",
        editing: !!planeDialog?.editId,
        close: () => closePlaneDialog(),
      },
      {
        key: "datum",
        // The image is live in the document, so it's what "touched" compares.
        state: datumDialog && { id: datumDialog.id, image: doc.datumImages?.[datumDialog.id] ?? null },
        shortcut: "model.plane",
        label: datumDialog ? `${PLANES[datumDialog.id].label} plane` : "Plane",
        editing: true,
        close: () => closeDatumDialog(),
      },
      {
        key: "revolve",
        state: revolve.dialog,
        shortcut: "model.revolve",
        label: "Revolve",
        editing: !!revolve.dialog?.editId,
        close: () => revolve.close(),
      },
      {
        key: "gear",
        state: gear.dialog,
        shortcut: "model.gear",
        label: "Gear",
        editing: !!gear.dialog?.editId,
        close: () => gear.close(),
      },
      {
        key: "hole",
        state: hole.dialog,
        shortcut: "model.hole",
        label: "Hole",
        editing: !!hole.dialog?.editId,
        close: () => hole.close(),
      },
      {
        key: "screw",
        state: screw.dialog,
        shortcut: "model.screw",
        label: "Screw",
        editing: !!screw.dialog?.editId,
        close: () => screw.close(),
      },
      {
        key: "thread",
        state: thread.dialog,
        shortcut: "model.thread",
        label: "Thread",
        editing: !!thread.dialog?.editId,
        close: () => thread.close(),
      },
      {
        key: "mirror",
        state: mirrorDialog,
        shortcut: "model.mirror",
        label: "Mirror",
        editing: !!mirrorDialog?.editId,
        close: () => closeMirror(),
      },
      {
        key: "pattern",
        state: pattern.dialog,
        shortcut: "model.pattern",
        label: "Pattern",
        editing: !!pattern.dialog?.editId,
        close: () => pattern.close(),
      },
      {
        key: "shell",
        state: shell.dialog,
        shortcut: "model.shell",
        label: "Shell",
        editing: !!shell.dialog?.editId,
        close: () => shell.close(),
      },
      {
        key: "sweep",
        state: sweepDialog,
        shortcut: "model.sweep",
        label: "Sweep",
        editing: false,
        close: () => closeSweep(),
      },
      {
        key: "loft",
        state: loftDialog,
        shortcut: "model.loft",
        label: "Loft",
        editing: false,
        close: () => closeLoft(),
      },
      {
        key: "extrude",
        state: extrudeDialog,
        shortcut: "model.extrude",
        label: "Extrude",
        editing: !!extrudeDialog?.editId,
        close: () => closeExtrudeDialog(),
      },
      {
        key: "dressUp",
        state: dressUp.dialog,
        shortcut: dressUp.dialog?.op === "fillet" ? "model.fillet" : "model.chamfer",
        label: dressUp.dialog?.op === "fillet" ? "Fillet" : "Chamfer",
        editing: !!dressUp.dialog?.editId,
        close: () => dressUp.close(),
      },
      {
        key: "boolean",
        state: booleanDialog,
        shortcut: "model.boolean",
        label: "Boolean",
        editing: !!booleanDialog?.editId,
        close: () => closeBooleanDialog(),
      },
      {
        key: "transform",
        state: transform.editId ? (transform.editing ?? null) : transform.arming ? {} : null,
        shortcut: "model.transform",
        label: "Transform",
        editing: !!transform.editId && !transform.created,
        close: () => (transform.editId ? transform.cancel() : transform.cancelArming()),
      },
      {
        key: "sketchPick",
        state: sketchPickOpen ? {} : null,
        shortcut: "model.sketch",
        label: "Sketch",
        editing: false,
        close: () => setPicking(false),
      },
    ] satisfies (Omit<OpenFeatureDialog, "touched"> & { key: string; state: object | null; close: () => void })[]
  ).map((d) => ({ ...d, touched: dialogBaselines.touched(d.key, d.state) }));
  const openFeatureDialog = featureDialogs.find((d) => d.state) ?? null;

  // The extrude live preview ghosts only the swept *tool* (the changing
  // portion), keyed by fresh ids that aren't among the real bodies — so every
  // existing body stays rendered in its own colour and only the new material
  // reads as cyan. Hence the viewport just shows all real meshes as usual.
  const viewportMeshes = meshes;

  // The Pattern dialog's live validation: null = fields are commit-ready. Used
  // both to gate Create and as the dialog's warning line.

  // Ghost preview of the Pattern dialog: the seed's ALREADY-TESSELLATED mesh
  // cloned once per would-be copy with the instance's rigid motion applied in
  // place — no kernel round trip, exact for rigid motions, updates per
  // keystroke. Mirrors resolveDocument's baking but tolerates half-typed fields
  // (⇒ no ghosts). A face axis only resolves in the worker (a cylinder's axis
  // needs the B-rep), so it previews nothing until Create.

  const patternGhosts = useMemo<GhostMesh[]>(() => {
    const d = pattern.dialog;
    if (!d || pattern.warning) return [];
    const m = meshes.find((x) => x.id === d.targetId);
    if (!m) return [];
    const worldDir = (ref: PatternDirRef): [number, number, number] | null => {
      if ("world" in ref) return ref.world === "x" ? [1, 0, 0] : ref.world === "y" ? [0, 1, 0] : [0, 0, 1];
      const sk = doc.features.find((f) => f.id === ref.sketchId);
      if (sk?.type !== "sketch") return null;
      const e = sk.entities.find((x) => x.id === ref.entityId);
      if (e?.type !== "line") return null;
      const fr = frameOf(sk.plane, resolved.planeFrames);
      const a = uvToWorld(fr, e.a[0], e.a[1]);
      const b = uvToWorld(fr, e.b[0], e.b[1]);
      const v: [number, number, number] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const len = Math.hypot(v[0], v[1], v[2]);
      return len < 1e-9 ? null : [v[0] / len, v[1] / len, v[2] / len];
    };
    const num = (expr: string): number => {
      try {
        return evaluateExpression(expr, resolved.scope);
      } catch {
        return NaN;
      }
    };
    if (d.kind === "linear") {
      const count1 = resolvePatternCount(d.count1, resolved.scope);
      const d1 = worldDir(d.dir1);
      if (count1 === null || !d1) return [];
      const s1 = num(d.spacing1) * (d.flip1 ? -1 : 1);
      let count2 = 1,
        s2 = 0;
      let d2: [number, number, number] = [0, 0, 0];
      if (d.dir2on && d.dir2) {
        const c2 = resolvePatternCount(d.count2, resolved.scope);
        const dir2 = worldDir(d.dir2);
        if (c2 === null || !dir2) return [];
        count2 = c2;
        s2 = num(d.spacing2) * (d.flip2 ? -1 : 1);
        d2 = dir2;
      }
      const out: GhostMesh[] = [];
      for (let j = 0; j < count2; j++) {
        for (let i = 0; i < count1; i++) {
          if (i === 0 && j === 0) continue;
          const off: [number, number, number] = [
            i * s1 * d1[0] + j * s2 * d2[0],
            i * s1 * d1[1] + j * s2 * d2[1],
            i * s1 * d1[2] + j * s2 * d2[2],
          ];
          out.push({
            mesh: transformMeshPayload(
              m.mesh,
              (p) => [p[0] + off[0], p[1] + off[1], p[2] + off[2]],
              (v) => v,
            ),
          });
        }
      }
      return out;
    }
    const axis = d.axis;
    const count = resolvePatternCount(d.count, resolved.scope);
    if (count === null || !axis || "face" in axis) return [];
    const totalDeg = d.mode === "full" ? 360 : num(d.angle);
    if (!Number.isFinite(totalDeg) || Math.abs(totalDeg) < 1e-9) return [];
    let origin: [number, number, number];
    let dir: [number, number, number] | null;
    if ("world" in axis) {
      origin = [0, 0, 0];
      dir = worldDir({ world: axis.world });
    } else {
      const sk = doc.features.find((f) => f.id === axis.sketchId);
      if (sk?.type !== "sketch") return [];
      const e = sk.entities.find((x) => x.id === axis.entityId);
      if (e?.type !== "line") return [];
      const fr = frameOf(sk.plane, resolved.planeFrames);
      origin = uvToWorld(fr, e.a[0], e.a[1]);
      dir = worldDir(axis);
    }
    if (!dir) return [];
    return circularPatternAngles(count, totalDeg, d.mode === "angle" && d.symmetric).map((a) => {
      const { mapPt, mapVec } = rotationMappers(origin, dir!, a);
      return { mesh: transformMeshPayload(m.mesh, mapPt, mapVec) };
    });
  }, [pattern.dialog, pattern.warning, meshes, doc, resolved.planeFrames, resolved.scope]);

  // The mirrored body, previewed before Create — the same trick as the pattern
  // ghosts: reflect the target's own tessellation in place, no kernel round
  // trip, exact (a reflection is rigid up to handedness) and instant on every
  // plane change. A face plane resolves here too, since the dialog already holds
  // the picked face's frame.
  const mirrorGhost = useMemo<GhostMesh[]>(() => {
    const d = mirrorDialog;
    if (!d?.targetId) return [];
    const m = meshes.find((x) => x.id === d.targetId);
    if (!m) return [];
    // Asked, not caught: a try/catch around frameOf here would also swallow a
    // real bug — and did once, leaving the ghost silently missing.
    if (!d.plane || !planeResolves(d.plane, resolved.planeFrames)) return [];
    const frame = frameOf(d.plane, resolved.planeFrames);
    const { mapPt, mapVec } = reflectionMappers(frame.origin, frame.normal);
    return [{ mesh: transformMeshPayload(m.mesh, mapPt, mapVec, true) }];
  }, [mirrorDialog, meshes, resolved.planeFrames]);

  // A gear just created: its ghost stays until the gear itself is drawn, so
  // Create goes straight from one to the other instead of a blank gap while
  // the document regenerates. Cleared once a regen has its body (or its
  // error), or after a few seconds whatever happens.
  const [gearLanding, setGearLanding] = useState<{ id: string; mesh: ShapeMeshPayload } | null>(null);
  const confirmGear = () => {
    const d = gear.dialog;
    if (d && !d.editId && gear.preview) setGearLanding({ id: d.draftId, mesh: gear.preview });
    gear.confirm();
  };
  useEffect(() => {
    if (!gearLanding) return;
    if (rawMeshes.some((m) => m.id === gearLanding.id) || errors[gearLanding.id]) {
      setGearLanding(null);
      return;
    }
    const t = setTimeout(() => setGearLanding(null), 4000);
    return () => clearTimeout(t);
  }, [gearLanding, rawMeshes, errors]);

  // The hovered row's screw, drawn on top in the warm "fill" colour: the
  // ghost's copy at that spot while creating, the part itself while editing.
  const screwRowMesh = useMemo(() => {
    const d = screw.dialog;
    if (!d || screwRowHover === null) return null;
    if (!d.editId) return screw.ghostScrewAt(screwRowHover);
    const id = screwRowHover === 0 ? d.editId : `${d.editId}#${screwRowHover}`;
    return rawMeshes.find((m) => m.id === id)?.mesh ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ghostScrewAt reads refs the preview keeps current
  }, [screw.dialog, screw.preview, screwRowHover, rawMeshes]);
  // The hovered Target row's hole: a ring round its rim (the counterbore's or
  // countersink's, when it has one), on the face it's drilled from — the same
  // whether the hole is a ghost (creating) or already cut (editing).
  const holeRowRing = useMemo(() => {
    const d = hole.dialog;
    const ref = holeRowHover === null ? undefined : d?.settings.points?.[holeRowHover];
    if (!d || !ref) return null;
    try {
      const sketchOf = (id: string) => doc.features.find((f): f is SketchFeature => f.id === id && f.type === "sketch");
      const owner = { plane: d.settings.plane, sketchId: d.sketchId ?? undefined };
      const t = holeTarget(owner, ref, sketchOf, resolved.planeFrames);
      const rim = Math.max(...holeProfile(holeDims(d.settings, resolved.scope)).map((p) => p[0]));
      return ringMesh(t.frame, t.center, rim, Math.max(1, rim * 0.6));
    } catch {
      return null; // a half-typed size: nothing to light
    }
  }, [hole.dialog, holeRowHover, doc, resolved]);
  // An assembly's ghosts: the Mate dialog's connector glyphs, and the
  // Interference panel's overlaps.
  const asmGhosts = useMemo<GhostMesh[]>(
    () => (interference.ghosts.length ? [...mates.glyphs, ...interference.ghosts] : mates.glyphs),
    [mates.glyphs, interference.ghosts],
  );
  const ghostMeshes = useMemo<GhostMesh[]>(
    () => [
      // An extrude previews the swept TOOL, and in Remove mode that tool is the
      // material about to be carved out — the same thing a chamfer's bevel is,
      // so it wears the same "cut" variant rather than the cyan that means new
      // material is arriving. That also gets it drawn without depth testing,
      // which it needs for the same reason the dress-up delta does: a cut's tool
      // lies INSIDE the body it cuts, so a depth-tested ghost of it is invisible
      // exactly when it matters. See GhostMesh.variant.
      ...(extrudePreview
        ? extrudePreview.map((p) => ({ mesh: p.mesh, ...(extrudeCutting ? { variant: "cut" as const } : {}) }))
        : []),
      ...(revolve.preview ? [{ mesh: revolve.preview }] : []),
      ...(gear.preview ? [{ mesh: gear.preview }] : []),
      ...(gearLanding && !gear.preview ? [{ mesh: gearLanding.mesh }] : []),
      // The drill tools are material about to go, like a Remove extrude's.
      ...(hole.preview ? [{ mesh: hole.preview, variant: "cut" as const }] : []),
      ...(screw.preview ? [{ mesh: screw.preview }] : []),
      ...(screwRowMesh ? [{ mesh: screwRowMesh, variant: "fill" as const }] : []),
      ...(holeRowRing ? [{ mesh: holeRowRing, variant: "fill" as const }] : []),
      // A thread's ghost is what it cuts away: the teeth in a hole's wall,
      // the grooves in a rod — red, as a Remove extrude's.
      ...(thread.preview ? [{ mesh: thread.preview, variant: "cut" as const }] : []),
      ...patternGhosts,
      ...mirrorGhost,
      // The chamfer/fillet delta: what the operation fills in and what it carves
      // off, ghosted over the model (see GhostMesh.variant).
      ...(dressUp.preview?.added ?? []).map((mesh) => ({ mesh, variant: "fill" as const })),
      ...(dressUp.preview?.removed ?? []).map((mesh) => ({ mesh, variant: "cut" as const })),
    ],
    [
      extrudePreview,
      extrudeCutting,
      revolve.preview,
      gear.preview,
      gearLanding,
      hole.preview,
      screw.preview,
      screwRowMesh,
      holeRowRing,
      thread.preview,
      patternGhosts,
      mirrorGhost,
      dressUp.preview,
    ],
  );

  // Keep the gear in view while its dialog is open. Place beside, a new size or
  // a new partner can put it off screen — or behind the dialog — so when its
  // ghost (or, editing, the gear itself) changes and isn't fully in view, the
  // camera pans to it and its partner, clear of the dialog. Only on a change
  // to the gear: orbiting away from it is left alone.
  const gearShown =
    gear.preview ?? (gear.dialog?.editId ? meshes.find((m) => m.id === gear.dialog?.editId)?.mesh : undefined);
  const gearPartnerRef = useRef<ShapeMeshPayload | undefined>(undefined);
  const meshWith = gear.dialog?.settings.meshWith;
  gearPartnerRef.current = meshWith ? meshes.find((m) => m.id === meshWith)?.mesh : undefined;
  useEffect(() => {
    const box = gearShown && meshBounds(gearShown);
    if (!box) return;
    const partner = gearPartnerRef.current && meshBounds(gearPartnerRef.current);
    viewApiRef.current?.keepInView(box.min, box.max, {
      avoid: document.querySelector(".gear-dialog"),
      ...(partner ? { with: partner } : {}),
    });
  }, [gearShown]);

  // Feature ids that produced an actual rendered body — what the Solids list
  // shows and what a Boolean can combine (primitives, "new" extrusions,
  // booleans, and add/dressup-targets that kept their id).
  const bodyIds = useMemo(() => new Set(rawMeshes.map((m) => m.id)), [rawMeshes]);
  // Every rendered part, in build order — what the Parts panel lists. A feature
  // that produced several disjoint solids contributes several (see
  // document/parts.ts); most contribute one, whose id IS the feature's.
  const partIds = useMemo(() => rawMeshes.map((m) => m.id), [rawMeshes]);
  /** What the viewport lights: the selection's bodies, plus — while its row
   *  in the Hole dialog's Subset is hovered — every part of that feature. */
  const litBodyIds = useMemo(() => {
    if (!holePartHover) return highlightBodyIds;
    const ids = new Set(highlightBodyIds);
    for (const id of partIds) if (featureIdOfPart(id) === holePartHover) ids.add(id);
    return ids;
  }, [highlightBodyIds, holePartHover, partIds]);

  // Agent command layer: exposes window.__openpoly for console testing
  // and runs the WebSocket bridge to the local MCP hub. `agentStatus` drives the
  // "Agent connected" badge.
  // Multi-document API for the agent. A ref refreshed each
  // render, so the stable AgentContext always calls the latest switch-flow
  // closures (openDocument etc. close over doc/docName/rawMeshes).
  const agentDocApiRef = useRef({
    info: () => ({ id: docIdRef.current!, name: docName, ...(isAssembly ? { kind: "assembly" as const } : {}) }),
    open: openDocument,
    create: newDocument,
    duplicate: duplicateDocument,
    rename: renameDocument,
  });
  // What the agent reads of an open assembly (agent/assemblySummary.ts).
  const agentAssemblyRef = useRef<AssemblyAgentState | null>(null);
  agentAssemblyRef.current = assembly
    ? {
        assembly,
        solution: mates.solution,
        sources: asmSources,
        settled: asmSourcesSettled,
        warnings: mates.warnings,
        selection: asmSelected,
      }
    : null;
  // The agent's assembly edits (agent/assemblyOps.ts): one undo step each,
  // and a wait until the edit has loaded and solved.
  const agentAssemblyEditRef = useRef<AgentContext["assemblyEdit"]>(null!);
  agentAssemblyEditRef.current = {
    commit: (next) => setAssembly(next),
    readSource: (id) => readSource(id, buildDocument),
    settle: (before) => settleAssembly(agentAssemblyRef, before),
    frameOf: (c) => (assembly ? mates.frameFor(assembly)(c) : "No assembly is open."),
    kernel: () => kernelRef.current,
  };
  agentDocApiRef.current = {
    info: () => ({ id: docIdRef.current!, name: docName, ...(isAssembly ? { kind: "assembly" as const } : {}) }),
    open: openDocument,
    create: newDocument,
    duplicate: duplicateDocument,
    rename: renameDocument,
  };

  const { status: agentStatus } = useAgentBridge({
    doc,
    setDoc,
    selection,
    setSelection,
    sectionView,
    setSectionView,
    meshesRef: agentMeshesRef,
    errorsRef: agentErrorsRef,
    waitForRegen,
    viewApiRef,
    docApiRef: agentDocApiRef,
    assemblyRef: agentAssemblyRef,
    assemblyEditRef: agentAssemblyEditRef,
  });

  // Exit isolate if the isolated body disappears (deleted / consumed / regen).
  useEffect(() => {
    if (isolatedBodyId && !bodyIds.has(isolatedBodyId)) setIsolatedBodyId(null);
  }, [bodyIds, isolatedBodyId]);
  const handleIsolate = (id: string) => setIsolatedBodyId((cur) => (cur === id ? null : id));

  // Every rendered PART, not every feature: a feature that split into three
  // solids offers three operands, each combinable on its own.
  const booleanCandidates = useMemo(
    () => partIds.map((id) => ({ id, name: partAppearance(doc, id, DEFAULT_SOLID_COLOR).name })),
    [doc, partIds],
  );

  const editingSketch = useMemo(() => {
    const f = doc.features.find((x) => x.id === editingSketchId);
    return f && f.type === "sketch" ? f : null;
  }, [doc, editingSketchId]);

  /** The modelling toolbar is inert while a sketch is open, a pick is armed, or
   *  any dialog is up — the three "you are in the middle of something" modes.
   *  Declared here rather than beside `anyDialogOpen` because it reads
   *  `editingSketch`, which is a `const` further down the component: hoisting it
   *  up there puts it in the temporal dead zone (see the note on
   *  `planeKeyToRef`, where exactly that was swallowed by a try/catch). */
  const toolsLocked = !!editingSketch || picking || anyDialogOpen;

  // The no-dialog feature whose params panel is open (double-click), if it still
  // exists. The panel closes automatically once the selection moves elsewhere.
  const editParamsFeature = useMemo(
    () => (editParamsId ? (doc.features.find((f) => f.id === editParamsId) ?? null) : null),
    [editParamsId, doc],
  );
  useEffect(() => {
    if (editParamsId && editParamsId !== primaryFeatureId) setEditParamsId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryFeatureId]);

  // Viewport emphasis driven by the constraints-list hover (independent of the
  // pointer): the entities/points the hovered constraint acts on.
  const constraintEmphasis = useMemo<Selection[]>(() => {
    if (!editingSketch || !hoveredConstraintId) return [];
    const c = editingSketch.constraints.find((x) => x.id === hoveredConstraintId);
    return c ? constraintSelections(editingSketch.id, editingSketch.entities, c) : [];
  }, [editingSketch, hoveredConstraintId]);

  // The single dimensionable entity selected inside the active sketch (a line →
  // length, or a circle → radius). Null unless exactly one such entity is held.
  // The sketch entities currently selected in the active sketch, in pick order.
  const selectedSketchEntities = useMemo(() => {
    if (!editingSketch) return [];
    return selection.flatMap((s) =>
      s.kind === "sketchEntity" && s.sketchId === editingSketch.id
        ? (editingSketch.entities.find((x) => x.id === s.entityId) ?? [])
        : [],
    );
  }, [editingSketch, selection]);

  // When exactly one selected sketch entity is a generated offset output, expose
  // its op so the user can re-edit the offset distance after the fact.
  const selectedOffsetOp = useMemo(() => {
    if (!editingSketch || selectedSketchEntities.length !== 1) return null;
    const e = selectedSketchEntities[0];
    if (!e.derivedFrom) return null;
    const op = (editingSketch.derived ?? []).find((o) => o.id === e.derivedFrom);
    return op && op.kind === "offset" ? { op, entity: e } : null;
  }, [editingSketch, selectedSketchEntities]);

  // A single line (length), circle or arc (radius) selected → dimensionable.
  const dimEntity = useMemo(() => {
    if (selectedSketchEntities.length !== 1) return null;
    const e = selectedSketchEntities[0];
    // Derived (offset/mirror) outputs aren't free geometry — the solver ignores
    // them, so they can't carry dimensions/constraints.
    if (e.derivedFrom) return null;
    return e.type === "line" || e.type === "circle" || e.type === "arc" ? e : null;
  }, [selectedSketchEntities]);

  // A single line selected → eligible for the Horizontal/Vertical constraints.
  const oneSelectedLine = dimEntity?.type === "line" ? dimEntity : null;

  // Exactly two lines / two circles selected → eligible for the line-pair
  // constraints (angle/parallel/perpendicular/equal-length) and equal-radius.
  const twoSelectedLines = useMemo(() => {
    const es = selectedSketchEntities;
    return es.length === 2 && es[0].type === "line" && es[1].type === "line"
      ? ([es[0], es[1]] as Extract<SketchEntity, { type: "line" }>[])
      : null;
  }, [selectedSketchEntities]);
  // Exactly two circles/arcs (any mix) selected → eligible for equal-radius.
  const twoRadiusEntities = useMemo(() => {
    const es = selectedSketchEntities;
    const isR = (e: SketchEntity) => e.type === "circle" || e.type === "arc";
    return es.length === 2 && isR(es[0]) && isR(es[1]) ? [es[0], es[1]] : null;
  }, [selectedSketchEntities]);

  // Two entities selected with at least one curve (circle/arc) — eligible for a
  // tangent constraint (any pair except line+line). The solver normalizes order.
  const tangentPair = useMemo(() => {
    const es = selectedSketchEntities;
    if (es.length !== 2) return null;
    const [a, b] = es;
    const ok = (e: SketchEntity) => e.type === "line" || e.type === "circle" || e.type === "arc";
    const curve = (e: SketchEntity) => e.type === "circle" || e.type === "arc";
    if (ok(a) && ok(b) && (curve(a) || curve(b)) && !(a.type === "line" && b.type === "line")) return [a, b];
    return null;
  }, [selectedSketchEntities]);

  // Sketch points (endpoints/centres/origin) currently selected in this sketch.
  const selectedSketchPoints = useMemo<Vec2[]>(() => {
    if (!editingSketch) return [];
    return selection.flatMap((s) => (s.kind === "sketchPoint" && s.sketchId === editingSketch.id ? [s.point] : []));
  }, [editingSketch, selection]);

  // Selected line entities in this sketch (for the point-on-line coincidence).
  // The selected edges a point can be made coincident WITH — a line, or a
  // circle/arc (its rim). Derived geometry isn't constrainable, so it's not one.
  const selectedCoincidentCurves = useMemo<CoincidentCurve[]>(
    () =>
      selectedSketchEntities.flatMap((e) =>
        e.derivedFrom || (e.type !== "line" && e.type !== "circle" && e.type !== "arc")
          ? []
          : [{ id: e.id, kind: e.type === "line" ? ("line" as const) : ("circle" as const) }],
      ),
    [selectedSketchEntities],
  );

  // The active sketch's plane frame (uv → world), for placing on-canvas overlays.
  const dimFrame = useMemo(
    () => (editingSketch ? frameOf(editingSketch.plane, resolved.planeFrames) : null),
    [editingSketch, resolved.planeFrames],
  );

  // On-canvas dimensions for the active sketch: one per length (line), radius
  // (circle), or angle (line–line) constraint, drawn as technical-drawing-style
  // annotations. The dimension currently being edited (its dim-input is open)
  // is dropped so the two don't overlap.
  const ent = (id: string) => editingSketch?.entities.find((x) => x.id === id);
  const dimCentroid = useMemo<Vec2>(() => sketchBoundsCenter(editingSketch?.entities ?? []), [editingSketch]);
  // Variables (well-named, evaluated) offered as autocomplete in the dimension
  // value field — a dimension may be a number, an expression, or a variable.
  const dimVarOptions = useMemo<VarOption[]>(
    () =>
      doc.variables
        .filter((v) => resolved.scope[v.name] !== undefined)
        .map((v) => ({ name: v.name, value: resolved.scope[v.name] })),
    [doc.variables, resolved.scope],
  );
  // The variables every expression field offers as you type (ExprInput): the
  // open document's, a part's or an assembly's.
  const exprVariables = useMemo<VarOption[]>(
    () =>
      assembly
        ? assembly.variables
            .filter((v) => asmVariables.scope[v.name] !== undefined)
            .map((v) => ({ name: v.name, value: asmVariables.scope[v.name] }))
        : dimVarOptions,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assembly?.variables, asmVariables, dimVarOptions],
  );
  const dimSpecs = useMemo<DimSpec[]>(() => {
    if (!editingSketch) return [];
    return editingSketch.constraints.flatMap((c): DimSpec[] => {
      if (c.id === dimInput?.editId) return [];
      if (c.type === "distance") {
        const e = ent(c.entity);
        if (e?.type === "line") return [{ id: c.id, kind: "length", text: formatRounded3(c.value), a: e.a, b: e.b }];
      } else if (c.type === "distanceBetween") {
        const ra = resolveSide(c.a, editingSketch.entities);
        const rb = resolveSide(c.b, editingSketch.entities);
        if (ra && rb) {
          const m = measureBetween(ra, rb);
          if (m) return [{ id: c.id, kind: "distance", text: formatRounded3(c.value), a: m.wa, b: m.wb }];
        }
      } else if (c.type === "radius") {
        const e = ent(c.entity);
        if (e?.type === "circle" || e?.type === "arc")
          return [{ id: c.id, kind: "radius", text: `R${formatRounded3(c.value)}`, c: e.c, r: e.r }];
      } else if (c.type === "diameter") {
        // `e.r` is the geometry's radius; the label carries the typed diameter.
        const e = ent(c.entity);
        if (e?.type === "circle" || e?.type === "arc")
          return [{ id: c.id, kind: "diameter", text: `\u00d8${formatRounded3(c.value)}`, c: e.c, r: e.r }];
      } else if (c.type === "angle") {
        const la = ent(c.a);
        const lb = ent(c.b);
        if (la?.type === "line" && lb?.type === "line") {
          const p = lineLineIntersection(la.a, la.b, lb.a, lb.b);
          if (p) {
            return [
              {
                id: c.id,
                kind: "angle",
                text: `${formatRounded3(c.value)}°`,
                p,
                dir1: rayFromCorner(la, p),
                dir2: rayFromCorner(lb, p),
                isRight: Math.abs(c.value - 90) < 1e-6,
              },
            ];
          }
          const mid = (l: Extract<SketchEntity, { type: "line" }>): Vec2 => [
            (l.a[0] + l.b[0]) / 2,
            (l.a[1] + l.b[1]) / 2,
          ];
          return [{ id: c.id, kind: "free", text: `${formatRounded3(c.value)}°`, a: mid(la), b: mid(lb) }];
        }
      }
      return [];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingSketch, dimInput]);

  // What the selection measures: an assembly's picks on its placed meshes (no
  // part document), or the part document's selection.
  const measure = useMemo(
    () =>
      isAssembly
        ? measureSelection(asmFaces, null, assemblyMeshes)
        : measureSelection(selection, doc, meshes, resolved.scope),
    [isAssembly, asmFaces, assemblyMeshes, selection, doc, meshes, resolved.scope],
  );

  // Every profile an Extrude could consume from the live selection. The
  // resolution itself lives in document/extrudeProfiles.ts — the extrude dialog
  // runs the same function over its OWN accumulated picks, so what the toolbar
  // offers and what the dialog holds can never drift.
  const extrudeProfiles = useMemo(
    (): ExtrudeProfile[] => extrudeProfilesFromPicks(selection, doc, meshes),
    [selection, meshes, doc],
  );

  // What the extrude dialog operates on: its own accumulated picks. Editing
  // (editId set) falls back to the feature's current profile while nothing has
  // been re-picked, so the dialog is never empty and re-picking a region/face
  // replaces what it references.
  const extrudeDialogProfiles = useMemo((): ExtrudeProfile[] => {
    if (!extrudeDialog) return [];
    return [...extrudeDialog.stored, ...extrudeProfilesFromPicks(extrudeDialog.picks, doc, meshes)];
  }, [extrudeDialog, doc, meshes]);

  /** True for a sketch-entity pick that names a text run (which extrudes on its
   *  own) rather than an edge. */
  const sketchEntityIsText = (p: Extract<Selection, { kind: "sketchEntity" }>): boolean => {
    const sk = doc.features.find((f) => f.id === p.sketchId);
    return sk?.type === "sketch" && sk.entities.find((e) => e.id === p.entityId)?.type === "text";
  };

  // Add/Remove need a body per profile — but a body-face profile brings its own
  // (the part it grew from), so the dialog's Target only matters when a profile
  // has no body of its own: a sketch region, or sketch text.
  const extrudeNeedsTarget = useMemo(
    () => extrudeDialogProfiles.some((p) => p.kind !== "bodyFace"),
    [extrudeDialogProfiles],
  );
  const extrudeTargetSatisfied = !extrudeNeedsTarget || !!extrudeDialog?.targetId;

  // The distance field, validated synchronously (empty / unparseable / ≤ 0) the
  // way the dress-up and Shell dialogs validate theirs. `value === null` is the
  // "don't build" signal — it gates Create and the ghost, so a degenerate prism
  // never reaches OCCT (which would surface it as a raw exception).
  const extrudeDistanceCheck = useMemo(
    () =>
      extrudeDialog
        ? validateExtrudeDistance(extrudeDialog.distance, extrudeDialog.extent, resolved.scope)
        : { error: null, value: null },
    [extrudeDialog, resolved.scope],
  );
  const extrudeOffsetError =
    extrudeDialog?.mode === "remove" ? parseNumericField(extrudeDialog.offset, resolved.scope).error : null;
  const extrudeDistanceSatisfied =
    !extrudeDialog || !extrudeUsesDistance(extrudeDialog.extent) || extrudeDistanceCheck.value !== null;

  // World-space anchor for the extrude dialog + gizmo: a body face's centroid,
  // or a sketch region's centroid mapped to 3D. Defaults to the first selected
  // profile; the gizmo passes the dialog's own profile (which falls back to the
  // edited feature's when nothing is selected).
  const profileAnchorWorld = (p: ExtrudeProfile | undefined = extrudeProfiles[0]): [number, number, number] | null => {
    if (!p) return null;
    if (p.kind === "bodyFace") return p.center;
    const sk = doc.features.find((f) => f.id === p.sketchId);
    if (sk?.type !== "sketch") return null;
    if (p.kind === "sketchText") {
      const ent = sk.entities.find((e) => e.id === p.textId);
      if (ent?.type !== "text") return null;
      return uvToWorld(frameOf(sk.plane, resolved.planeFrames), ent.p[0], ent.p[1]);
    }
    const region = detectSketchRegions(sk.entities).find((r) => r.id === p.regionId);
    if (!region || region.outline.length === 0) return null;
    let u = 0,
      v = 0;
    for (const pt of region.outline) {
      u += pt[0];
      v += pt[1];
    }
    const n = region.outline.length;
    return uvToWorld(frameOf(sk.plane, resolved.planeFrames), u / n, v / n);
  };

  // World unit normal of an extrude profile's plane — the direction a positive,
  // unflipped extrude travels: the profile sketch's plane normal, or the picked
  // body face's own (meshed) normal.
  const profileNormalWorld = (p: ExtrudeProfile | undefined): [number, number, number] | null => {
    if (!p) return null;
    if (p.kind === "bodyFace") return p.normal ?? null;
    const sk = doc.features.find((f) => f.id === p.sketchId);
    if (sk?.type !== "sketch") return null;
    return frameOf(sk.plane, resolved.planeFrames).normal;
  };

  // The extrude dialog's distance gizmo: an arrow at the extrusion's tip, along
  // the direction the extrude currently travels — the profile normal signed the
  // way the kernel signs it (a Remove cuts INTO the plane by default). Hidden
  // for extents where the distance is ignored (through-all / up-to-face /
  // up-to-next).
  const extrudeGizmo = useMemo((): ExtrudeGizmo | null => {
    const d = extrudeDialog;
    if (!d || (d.extent !== "blind" && d.extent !== "symmetric")) return null;
    const p = extrudeDialogProfiles[0];
    const origin = profileAnchorWorld(p);
    const n = profileNormalWorld(p);
    if (!origin || !n) return null;
    const sign = (d.mode === "remove" ? !d.flip : d.flip) ? -1 : 1;
    let dist = 0;
    try {
      const v = evaluateExpression(d.distance, resolved.scope);
      if (Number.isFinite(v)) dist = v;
    } catch {
      // Unparseable while typing — the arrow just sits at the profile.
    }
    return {
      origin,
      dir: [n[0] * sign, n[1] * sign, n[2] * sign],
      distance: dist,
      symmetric: d.extent === "symmetric",
    };
    // profileAnchorWorld/profileNormalWorld are plain closures over doc/resolved,
    // both listed below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extrudeDialog, extrudeDialogProfiles, doc, resolved.planeFrames, resolved.scope]);

  // The gizmo's drag stream: a 1 mm-snapped distance, signed along the arrow's
  // current direction. Negative = the drag crossed the profile plane, so flip
  // the feature's direction and keep the magnitude (symmetric spans both sides
  // — there is nothing to flip, only a total). Writing into the dialog state is
  // all it takes: the ghost-preview / live-edit effects react to it exactly as
  // they do to typing in the Distance field.
  const handleExtrudeGizmoDistance = (v: number) => {
    setExtrudeDialog((d) => {
      if (!d) return d;
      if (d.extent === "symmetric") return { ...d, distance: formatRounded3(Math.abs(v)) };
      if (v < 0) return { ...d, flip: !d.flip, distance: formatRounded3(-v) };
      return { ...d, distance: formatRounded3(v) };
    });
  };

  // The solid a sketch-region profile sits on (drawn on its face, or coplanar +
  // overlapping it), if any — so the extrude can default to adding onto it.
  const extrudeHostBody = (p: ExtrudeProfile | undefined): string | null => {
    if (!p || p.kind !== "sketchRegion") return null;
    const sk = doc.features.find((f) => f.id === p.sketchId);
    if (sk?.type !== "sketch") return null;
    // Fast, exact: the sketch was drawn directly on a body face.
    if (sk.plane.kind === "face" && bodyIds.has(sk.plane.featureId)) return sk.plane.featureId;
    // Otherwise: a body whose coplanar face the region overlaps geometrically.
    const region = detectSketchRegions(sk.entities).find((r) => r.id === p.regionId);
    if (!region) return null;
    return bodyUnderRegion(frameOf(sk.plane, resolved.planeFrames), region.outline, meshes);
  };

  // Default mode + target for a set of profiles: add onto the host solid when
  // the profile sits on one —
  //  - a body face -> that face's own body,
  //  - a sketch region drawn on / coplanar+overlapping a solid's face -> that solid.
  // Otherwise a new body (target = first available, for if the user switches mode).
  //
  // Split out of openExtrudeDialog because the dialog now opens with nothing
  // picked: with no profile there is nothing to infer from, so the same
  // inference runs again the moment the first one lands.
  const extrudeDefaults = (profiles: ExtrudeProfile[]) => {
    const first = profiles[0];
    const addTarget = !first
      ? null
      : first.kind === "bodyFace"
        ? bodyIds.has(first.featureId)
          ? first.featureId
          : null
        : extrudeHostBody(first);
    return {
      mode: (addTarget ? "add" : "new") as "new" | "add" | "remove",
      targetId: addTarget ?? booleanCandidates[0]?.id ?? null,
    };
  };

  /** The dialog's profile picks, grouped by where they came from: one group per
   *  PART for face profiles — which is the body each one acts on in Add/Remove —
   *  and one per sketch for regions and text. Each item keeps its index in the
   *  flat pick list so ✕ still removes the right one. */
  const extrudeProfileGroups = useMemo(() => {
    const nameOf = (id: string, fallback: string) =>
      isSubPart(id)
        ? partAppearance(doc, id, DEFAULT_SOLID_COLOR).name
        : (doc.features.find((f) => f.id === id)?.name ?? fallback);
    // The stored rows come first — they're the profiles the edited feature
    // already had — then the live picks, matching extrudeDialogProfiles.
    const specs: PickRowSpec[] = [];
    const push = (id: string, fallback: string, kind: string, onRemove: () => void) =>
      specs.push({ key: id, label: nameOf(id, fallback), kind, onRemove });
    (extrudeDialog?.stored ?? []).forEach((p, i) => {
      const drop = () => setExtrudeDialog((d) => (d ? { ...d, stored: d.stored.filter((_, k) => k !== i) } : d));
      if (p.kind === "bodyFace") push(p.featureId, "Body", "Face", drop);
      else if (p.kind === "sketchRegion") push(p.sketchId, "Sketch", "Region", drop);
      else push(p.sketchId, "Sketch", "Text", drop);
    });
    (extrudeDialog?.picks ?? []).forEach((p, i) => {
      const drop = () => setExtrudeDialog((d) => (d ? { ...d, picks: d.picks.filter((_, k) => k !== i) } : d));
      if (p.kind === "face") push(p.featureId, "Body", "Face", drop);
      else if (p.kind === "sketchFace") push(p.sketchId, "Sketch", "Region", drop);
      else if (p.kind === "sketchEntity") {
        push(p.sketchId, "Sketch", sketchEntityIsText(p) ? "Text" : "Edges", drop);
      }
    });
    return groupPickRows(specs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extrudeDialog?.picks, extrudeDialog?.stored, doc]);

  // Open the Extrude dialog. Always available: the profiles are armed inside it.
  // Anything already selected that an extrude can consume prefills the list (and
  // anchors the dialog beside it); with nothing selected it opens armed.
  const openExtrudeDialog = () => {
    const picks = selection.filter(isExtrudePick);
    const profiles = extrudeProfilesFromPicks(picks, doc, meshes);
    const world = profileAnchorWorld(profiles[0]);
    const s = (world && viewApiRef.current?.worldToScreen(world)) || { x: 240, y: 140 };
    setExtrudeDialog({
      ...extrudeDefaults(profiles),
      distance: "10",
      flip: false,
      extent: "blind",
      upTo: null,
      offset: "",
      picks,
      stored: [],
      arming: profiles.length === 0,
      x: s.x,
      y: s.y,
    });
  };

  const createExtrude = () => {
    if (extrudeDialogProfiles.length === 0 || !extrudeDialog) return;
    // Add/Remove need a body to affect. A body-face profile brings its own (the
    // part it grew from), so only a sketch profile needs the chosen target.
    if (extrudeDialog.mode !== "new" && !extrudeTargetSatisfied) return;
    // Up to face requires a chosen target face.
    if (extrudeDialog.extent === "upToFace" && !extrudeDialog.upTo) return;
    // A blank/garbage/≤ 0 distance is never built (the button is disabled too).
    if (!extrudeDistanceSatisfied || extrudeOffsetError) return;
    const opts = extrudeOptsOf(extrudeDialog);
    // Hide each source sketch once it's been consumed by an extrude. It stays in
    // place and editable — toggle the timeline eye (or edit it) to bring it back.
    const hideSources = (base: Document) =>
      extrudeDialogProfiles.reduce(
        (d, p) => (p.kind === "sketchRegion" || p.kind === "sketchText" ? setSuppressed(d, p.sketchId, true) : d),
        base,
      );
    // ONE feature, however many profiles: the dialog that made it reopens with
    // all of them, and a "new" extrude whose profiles are disjoint simply lands
    // as several parts (see document/parts.ts).
    if (extrudeDialog.editId) {
      setDoc(hideSources(updateExtrude(doc, extrudeDialog.editId, extrudeDialogProfiles, opts)));
      selectFeature(extrudeDialog.editId);
      commitEdit();
      closeExtrudeDialog();
      return;
    }
    const { doc: created } = addExtrude(doc, extrudeDialogProfiles, opts);
    setDoc(hideSources(created));
    selectFeature(null);
    closeExtrudeDialog();
  };

  // Dismiss the extrude dialog, also disarming any pending up-to-face pick.
  // cancelEdit reverts a live in-place edit (no-op after Confirm/commitEdit).
  const closeExtrudeDialog = () => {
    setExtrudeDialog(null);
    setPickingUpFace(false);
    cancelEdit();
  };

  // Live-preview an extrude edit: apply the dialog's current settings to the
  // feature as they change, so the real body updates under the dialog.
  useEffect(() => {
    const d = extrudeDialog;
    if (!d?.editId) return;
    const profile = extrudeDialogProfiles[0];
    if (!profile) return;
    const opts = extrudeOptsOf(d);
    if (!shouldLiveApply(JSON.stringify({ e: d.editId, profile, opts }))) return;
    setDoc((prev) => updateExtrude(prev, d.editId!, profile, opts), `edit:${d.editId}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    extrudeDialog?.editId,
    extrudeDialog?.distance,
    extrudeDialog?.flip,
    extrudeDialog?.extent,
    extrudeDialog?.mode,
    extrudeDialog?.targetId,
    extrudeDialog?.upTo,
    extrudeDialog?.offset,
    extrudeDialogProfiles,
  ]);

  /** The viewport picks that stand for a stored profile list — so re-opening an
   *  extrude shows every profile as its own row, droppable like any other pick,
   *  rather than a note that it references something. A body-face profile only
   *  stores the face's persistent NAME, so its build-local faceId is looked up
   *  on the current mesh; if any profile can't be resolved the whole list is
   *  dropped and the dialog falls back to the feature's own profiles (which are
   *  still what it builds). */
  const picksFromProfiles = (profiles: ExtrudeProfile[]): { picks: Selection[]; stored: ExtrudeProfile[] } => {
    const picks: Selection[] = [];
    const stored: ExtrudeProfile[] = [];
    for (const p of profiles) {
      if (p.kind === "sketchRegion") {
        picks.push({ kind: "sketchFace", sketchId: p.sketchId, regionId: p.regionId });
      } else if (p.kind === "sketchText") {
        picks.push({ kind: "sketchEntity", sketchId: p.sketchId, entityId: p.textId });
      } else {
        const m = rawMeshes.find((x) => x.id === p.featureId);
        const faceId = p.faceName ? m?.mesh.faces.faceGroups?.find((g) => g.name === p.faceName)?.faceId : undefined;
        // The face is gone (an Add extrude consumed it) — keep the profile as a
        // stored row instead of a live pick.
        if (faceId === undefined) stored.push(p);
        else picks.push({ kind: "face", featureId: p.featureId, faceId });
      }
    }
    return { picks, stored };
  };

  // Re-open the extrude dialog to edit an existing extrude in place. Seeds the
  // dialog from the feature's own profiles — every one of them, as pick rows —
  // so the dialog comes back the way it was left; re-picking to any visible
  // region/face/text works through the normal selection.
  const editExtrude = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type !== "extrude") return;
    beginEdit(f);
    selectFeature(id);
    const world = profileAnchorWorld();
    const s = (world && viewApiRef.current?.worldToScreen(world)) || { x: 240, y: 140 };
    setExtrudeDialog({
      mode: f.mode,
      distance: f.distance,
      flip: f.flip,
      extent: f.extent,
      targetId: f.targetId ?? null,
      upTo: f.upTo ?? null,
      offset: f.offset ?? "",
      ...picksFromProfiles(f.profiles),
      arming: false,
      modeTouched: true,
      x: s.x,
      y: s.y,
      editId: id,
    });
  };

  // Live ghost preview of the extrude dialog: mirrors the main regen effect
  // above, but against a throwaway document (current doc + this draft extrude)
  // that's never assigned via `setDoc` — no undo entry, no effect on the real
  // model. Re-runs on every dialog/profile change, same as editing a committed
  // feature's params already does.
  useEffect(() => {
    if (
      !extrudeDialog ||
      // Editing shows the committed feature live (no throwaway ghost — that
      // would double the body); the create-only ghost is for new extrudes.
      extrudeDialog.editId ||
      extrudeDialogProfiles.length === 0 ||
      (extrudeDialog.mode !== "new" && !extrudeTargetSatisfied) ||
      (extrudeDialog.extent === "upToFace" && !extrudeDialog.upTo) ||
      !extrudeDistanceSatisfied
    ) {
      setExtrudePreview(null);
      setExtrudePreviewError(null);
      return;
    }
    const kernel = kernelRef.current;
    if (!ready || !kernel) return;
    let cancelled = false;

    // Build a throwaway doc with every selected profile extruded (mirrors
    // createExtrude), honoring the dialog's extent. Each extrude is regenerated
    // in `previewTool` mode so the kernel emits only the swept tool (the
    // changing portion) — the existing bodies are left untouched and keep their
    // own colour, so only the new material reads as cyan.
    const { doc: previewDoc, id: previewId } = addExtrude(doc, extrudeDialogProfiles, extrudeOptsOf(extrudeDialog));
    const createdIds = [previewId];
    const created = new Set(createdIds);
    const previewResolved = resolveDocument(previewDoc);
    const resolveErr = createdIds.map((id) => previewResolved.errors[id]).find(Boolean);
    if (resolveErr) {
      setExtrudePreview(null);
      setExtrudePreviewError(resolveErr);
      return;
    }
    const features = previewResolved.features.map((rf) =>
      rf.type === "extrude" && created.has(rf.id) ? { ...rf, previewTool: true } : rf,
    );

    kernel
      .regenerate(features)
      .then(({ results }) => {
        if (cancelled) return;
        const previews: { bodyId: string; mesh: FeatureMesh["mesh"] }[] = [];
        let failure: string | null = null;
        for (const id of createdIds) {
          const hit = results.find((r) => r.id === id);
          if (hit?.ok) previews.push({ bodyId: id, mesh: hit.mesh });
          else if (hit && !hit.ok) failure = hit.error;
        }
        if (previews.length > 0) {
          setExtrudePreview(previews);
          setExtrudePreviewError(failure); // partial failure still surfaces
        } else {
          setExtrudePreview(null);
          setExtrudePreviewError(failure ?? "Preview failed.");
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setExtrudePreview(null);
        setExtrudePreviewError(String(err?.message ?? err));
      });

    return () => {
      cancelled = true;
    };
  }, [extrudeDialog, extrudeDialogProfiles, extrudeTargetSatisfied, extrudeDistanceSatisfied, doc, ready]);

  // Whatever edges/faces are already selected prefill the list and place the
  // dialog beside them; the anchor needs the camera, which is the shell's business.
  const openDressUp = (op: "chamfer" | "fillet") => {
    const picks = selection.filter((sel) => sel.kind === "edge" || sel.kind === "face");
    const anchorWorld = dressUpTargetsFromPicks(picks, meshes)[0]?.anchor;
    const at = (anchorWorld && viewApiRef.current?.worldToScreen(anchorWorld)) || undefined;
    dressUp.open(op, picks, at);
  };
  const editDressUp = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type === "dressup") dressUp.edit(f);
  };

  // The single body a Shell would hollow, resolved from the selection. Any pick
  // on a rendered body — the body, or one of its faces/edges/vertices — arms
  // that body, so the tool behaves the same however the user clicked; see
  // shellTarget.ts for why a face pick deliberately does NOT preselect that
  // face as an opening.
  const shellBody = useMemo(() => shellBodyFromSelection(selection, bodyIds), [selection, bodyIds]);

  // Promote the pick to the whole body so what's highlighted matches what the
  // dialog says is armed.
  const openShell = () => {
    if (shellBody) selectFeature(shellBody);
    shell.open(shellBody);
  };
  const editShell = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type === "shell") shell.edit(f);
  };

  /** A clicked body face resolved to the persistent name + geometric
   *  fingerprint a ShellFeature stores. Null for an unnamed face (nothing
   *  stable to reference). */
  const shellFaceRefAt = (featureId: string, faceId: number): FaceRef | null => {
    const m = meshes.find((x) => x.id === featureId);
    if (!m) return null;
    const name = faceNameOf(m.mesh.faces, faceId);
    if (!name) return null;
    return {
      name,
      center: faceCentroid(m.mesh.faces, faceId) ?? undefined,
      normal: faceNormal(m.mesh.faces, faceId) ?? undefined,
    };
  };

  // The single body a Transform would move, resolved from the selection: any
  // pick (feature / face / edge / vertex) on exactly one rendered body. In-place
  // modifiers map to the body they affect (like highlightBodyIds).
  const transformTarget = useMemo(() => {
    const ids = new Set<string>();
    for (const s of selection) {
      let id = featureIdOf(s);
      const f = doc.features.find((x) => x.id === id);
      if (f?.type === "extrude" && (f.mode === "add" || f.mode === "remove") && f.targetId) id = f.targetId;
      else if (f?.type === "dressup" && f.targets.length === 1) id = f.targets[0].targetId;
      else if (f?.type === "shell") id = f.targetId;
      else if (f?.type === "transform" && !f.copy) id = f.targetId;
      ids.add(id);
    }
    const bodies = [...ids].filter((id) => bodyIds.has(id));
    return bodies.length === 1 ? bodies[0] : null;
  }, [selection, doc, bodyIds]);

  // Mirror plane options for the dialog: the three datums + any reference planes.
  // Keys are "datum:<id>" or "plane:<id>"; parsed back to a SketchPlaneRef.

  // Revolve prefills from a selection of a profile + an axis line: a sketch
  // region (which must share its sketch with the axis line — the same-sketch rule
  // is what keeps the pair unambiguous), or a planar body face, whose axis line
  // may live in any sketch since there's no sketch of its own to match.
  const revolveInputs = useMemo(() => {
    let profile: RevolveProfile | null = null;
    let axis: { sketchId: string; entityId: string } | null = null;
    for (const s of selection) {
      if (s.kind === "sketchFace") profile = { kind: "sketchRegion", sketchId: s.sketchId, regionId: s.regionId };
      else if (s.kind === "face") {
        const m = meshes.find((x) => x.id === s.featureId);
        const center = m ? faceCentroid(m.mesh.faces, s.faceId) : null;
        const normal = m ? faceNormal(m.mesh.faces, s.faceId) : null;
        if (center && normal) {
          profile = {
            kind: "bodyFace",
            featureId: s.featureId,
            faceId: s.faceId,
            faceName: m ? faceNameOf(m.mesh.faces, s.faceId) : undefined,
            center,
            normal,
          };
        }
      } else if (s.kind === "sketchEntity") {
        const sk = doc.features.find((f) => f.id === s.sketchId);
        const e = sk?.type === "sketch" ? sk.entities.find((x) => x.id === s.entityId) : undefined;
        if (e?.type === "line") axis = { sketchId: s.sketchId, entityId: s.entityId };
      }
    }
    if (!profile || !axis) return null;
    if (profile.kind === "sketchRegion" && profile.sketchId !== axis.sketchId) return null;
    return { profile, axis };
  }, [selection, doc, meshes]);

  // Open the Revolve dialog. Always available: profile + axis are armed inside
  // the dialog by clicking the viewport. If a profile region + axis line happen
  // to be pre-selected, they prefill the roles; otherwise the profile role is
  // armed and waiting for the first click.
  /** Where a revolve panel should sit: over the profile the user is working on
   *  when its screen position is known, else a fixed spot near the top left. */
  const revolvePanelAt = () => {
    const world = profileAnchorWorld();
    return (world && viewApiRef.current?.worldToScreen(world)) || { x: 240, y: 140 };
  };
  const openRevolve = () => revolve.open(revolveInputs, revolvePanelAt());
  /** Open the Gear dialog. A selected reference plane becomes its plane;
   *  otherwise it starts on the Top datum, ghost showing straight away. */
  const openGear = () => {
    if (gear.dialog) return;
    const sel = selection.length === 1 ? selection[0] : null;
    const picked = sel?.kind === "feature" ? doc.features.find((f) => f.id === sel.id) : undefined;
    gear.open(picked?.type === "plane" ? { kind: "plane", planeId: picked.id } : null);
  };
  /** Open the Hole dialog on the selected sketch (or the newest one with
   *  points) and the selected body (or the sketch's own, or the first). */
  const openHole = () => {
    if (hole.dialog) return;
    let sketchId: string | null = null;
    let bodyId: string | null = null;
    for (const sel of selection) {
      if ("sketchId" in sel && typeof sel.sketchId === "string") sketchId ??= sel.sketchId;
      const fid = featureIdOf(sel);
      const f = doc.features.find((x) => x.id === fid);
      if (f?.type === "sketch") sketchId ??= f.id;
      else if (fid && booleanCandidates.some((c) => c.id === fid)) bodyId ??= fid;
    }
    void bodyId;
    hole.open(sketchId);
  };
  /** A point placed in the viewport for the Hole dialog. It drills from the
   *  face it was placed on (or its sketch's plane), along that face's normal
   *  — each target its own. A snap onto a sketch's own point, centre, end or
   *  midpoint keeps a live link to that entity; anything else is a fixed spot
   *  on the face. A pick on a target already there removes it — or, from the
   *  other face of an edge, re-aims it to drill from this one. */
  // The placement cursor is the hole's own rim: its bore (a tapped hole's
  // thread), at the size the dialog shows now.
  const holeCursor = (() => {
    const d = hole.dialog;
    if (!d) return null;
    let dims: HoleDims | null = lastHoleDims.current;
    try {
      dims = holeDims(d.settings, resolved.scope);
    } catch {
      // keep the last good size
    }
    if (!dims) return null;
    const dia = dims.holeType === "tapped" && dims.threadDiameter ? dims.threadDiameter : dims.diameter;
    // The stub runs the way it drills: into the face, or out when flipped.
    return { radius: dia / 2, stub: Math.max(dia, 3) * (d.settings.flip ? 1 : -1) };
  })();
  // …and a gear's is its pitch circle, the stub its thickness the way it
  // extrudes.
  const gearCursor = (() => {
    const d = gear.dialog;
    if (!d?.locating) return null;
    try {
      const { module, teeth } = gearSizing(doc, { id: d.editId ?? d.draftId, ...d.settings }, resolved.scope);
      const t = evaluateExpression(d.settings.params.thickness, resolved.scope);
      const stub = t * (d.settings.flip ? -1 : 1);
      return { radius: (module * teeth) / 2, stub };
    } catch {
      return null;
    }
  })();
  /** What a placement pick points at: the plane it was made on (the face's,
   *  or the sketch's), and the target there — a snap onto a sketch's point,
   *  centre, end or midpoint as a live link to that entity (when the sketch
   *  lies on this face facing the same way), else a fixed spot on the face. */
  const placementTarget = (
    pick: PlacementPick,
  ): { plane: SketchPlaneRef; ref: HolePointRef; frame: PlaneFrameData } | null => {
    let plane: SketchPlaneRef;
    if (pick.source.kind === "face") plane = { kind: "face", featureId: pick.source.featureId, frame: pick.frame };
    else if (pick.source.kind === "sketch") {
      const sid = pick.source.sketchId;
      const sk = doc.features.find((f) => f.id === sid);
      if (sk?.type !== "sketch") return null;
      plane = sk.plane;
    } else return null;
    const frame = frameOf(plane, resolved.planeFrames);
    const w = pick.world;
    const along = (f: PlaneFrameData, a: number[]) =>
      (w[0] - f.origin[0]) * a[0] + (w[1] - f.origin[1]) * a[1] + (w[2] - f.origin[2]) * a[2];
    const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    for (const sk of doc.features) {
      if (sk.type !== "sketch" || !planeResolves(sk.plane, resolved.planeFrames)) continue;
      const f = frameOf(sk.plane, resolved.planeFrames);
      // A sketch on this face, facing the same way (one on a datum under a
      // downward face would drill the other way).
      if (Math.abs(along(f, f.normal)) > 1e-3 || dot(f.normal, frame.normal) < 1 - 1e-6) continue;
      const ref = holePointAt(sk, [along(f, f.uAxis), along(f, f.vAxis)], 1e-3);
      if (ref) return { plane: sk.plane, ref, frame };
    }
    return { plane, ref: { uv: [along(frame, frame.uAxis), along(frame, frame.vAxis)], plane }, frame };
  };
  /** The gear's Location, picked in the viewport: a point or face spot to
   *  centre it on (that face's or sketch's plane), or a plane — its origin. */
  const onGearPlacementPick = (pick: PlacementPick) => {
    const t = placementTarget(pick);
    if (t) gear.setLocation(t.plane, t.ref);
  };
  const onGearPlanePick = (plane: SketchPlaneRef) => gear.setLocation(plane);
  // …and a screw's is its head, the stub its shank going in (out, flipped).
  const screwCursor = (() => {
    const d = screw.dialog;
    if (!d?.locating) return null;
    try {
      const dims = screwDims(
        d.settings.head,
        screwSize(doc, d.settings),
        evaluateExpression(d.settings.params.length, resolved.scope),
      );
      return { radius: Math.max(dims.headDiameter, dims.d) / 2, stub: dims.length * (d.settings.flip ? 1 : -1) };
    } catch {
      return null;
    }
  })();
  /** The Screw dialog's Locations, picked in the viewport, as a Hole's
   *  targets are: a click on one of a Hole's holes (its centre — the rim's
   *  snap) puts a screw in each of that Hole's holes — or, in the Hole it's
   *  already in, takes that one hole's screw out or puts it back; a click
   *  anywhere else adds a spot there — going into the face (or plane) it was
   *  picked on, the way the cursor shows it — or removes the one already
   *  there. */
  const onScrewPlacementPick = (pick: PlacementPick) => {
    const d = screw.dialog;
    if (!d) return;
    const w = pick.world;
    const near = (q: number[]) => Math.hypot(q[0] - w[0], q[1] - w[1], q[2] - w[2]) < 1e-3;
    const sketchOf = (id: string) => doc.features.find((f): f is SketchFeature => f.id === id && f.type === "sketch");
    const points = d.settings.points ?? [];
    const { holeId, skipHoles } = d.settings;
    for (const h of doc.features) {
      if (h.type !== "hole") continue;
      let holes: { frame: PlaneFrameData; center: [number, number] }[] = [];
      try {
        holes = holePlacement(h, sketchOf, resolved.planeFrames).holes;
      } catch {
        // a Hole that doesn't place has no holes to click
      }
      const i = holes.findIndex((t) => near(uvToWorld(t.frame, t.center[0], t.center[1])));
      if (i < 0) continue;
      if (holeId !== h.id) return screw.setLocations({ holeId: h.id, points });
      if (skipHoles?.includes(i))
        return screw.setLocations({ holeId, skipHoles: skipHoles.filter((k) => k !== i), points });
      return screw.removeLocation({ hole: i, count: holes.length });
    }
    const at = points.findIndex((p) => {
      try {
        const t = holeTarget({}, p, sketchOf, resolved.planeFrames);
        return near(uvToWorld(t.frame, t.center[0], t.center[1]));
      } catch {
        return false;
      }
    });
    if (at >= 0) return screw.removeLocation({ point: at });
    const t = placementTarget(pick);
    if (t)
      screw.setLocations({
        holeId,
        skipHoles,
        points: [...points, t.ref],
      });
  };
  /** A plane picked for a screw: one on its origin (or off again). */
  const onScrewPlanePick = (plane: SketchPlaneRef) => {
    const d = screw.dialog;
    if (!d) return;
    const ref: HolePointRef = { uv: [0, 0], plane };
    const points = d.settings.points ?? [];
    const kept = points.filter((p) => !sameHolePoint(p, ref));
    screw.setLocations({ ...d.settings, points: kept.length < points.length ? kept : [...points, ref] });
  };
  const onHolePlacementPick = (pick: PlacementPick) => {
    const d = hole.dialog;
    if (!d) return;
    const t = placementTarget(pick);
    if (!t) return;
    const { ref, frame } = t;
    const w = pick.world;
    const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const sketchOf = (id: string) => doc.features.find((f): f is SketchFeature => f.id === id && f.type === "sketch");
    const owner = { plane: d.settings.plane, sketchId: d.sketchId ?? undefined };
    const targetOf = (p: HolePointRef) => {
      try {
        return holeTarget(owner, p, sketchOf, resolved.planeFrames);
      } catch {
        return null;
      }
    };
    const pts = d.settings.points ?? [];
    const at = pts.findIndex((p) => {
      const t = targetOf(p);
      const q = t && uvToWorld(t.frame, t.center[0], t.center[1]);
      return !!q && Math.hypot(q[0] - w[0], q[1] - w[1], q[2] - w[2]) < 1e-3;
    });
    if (at < 0) return hole.setPoints([...pts, ref]);
    const sameFace = dot(targetOf(pts[at])!.frame.normal, frame.normal) > 1 - 1e-6;
    hole.setPoints(sameFace ? pts.filter((_, i) => i !== at) : pts.map((p, i) => (i === at ? ref : p)));
  };
  /** The round face a viewport face pick is, for the Thread dialog: its
   *  reference and what its tessellation says it is. Null when it isn't round. */
  const threadFaceOf = (partId: string, faceId: number): { ref: ThreadFaceRef; wall: RoundWall } | null => {
    const m = meshes.find((x) => x.id === partId);
    if (!m) return null;
    const wall = roundWallOfMesh(m.mesh.faces, faceId);
    const center = faceCentroid(m.mesh.faces, faceId);
    if (!wall || !center) return null;
    const faceName = faceNameOf(m.mesh.faces, faceId);
    const normal = faceNormal(m.mesh.faces, faceId) || undefined;
    return { ref: { featureId: partId, faceId, faceName, center, normal }, wall };
  };
  /** Open the Thread dialog: on a selected round face, else listening for one. */
  const openThread = () => {
    if (thread.dialog) return;
    for (const sel of selection) {
      if (sel.kind !== "face") continue;
      const face = threadFaceOf(sel.featureId, sel.faceId);
      if (face) return thread.open(face);
    }
    thread.open();
  };
  /** A viewport click while one of the Thread dialog's slots listens. */
  const handleThreadPick = (pick: RevolveAxisPick) => {
    const d = thread.dialog;
    if (!d?.slot) return;
    // A thread is thousands of facets, so a click on one mostly lands on an
    // edge: for Match, the part is what counts.
    if (d.slot === "match" && pick.kind === "bodyEdge") {
      const match = matchThread(doc, { partId: pick.featureId }, null, d.settings, resolved.scope, d.editId);
      if (match) thread.applyMatch(match);
      else flashMsg("No thread there to match. Pick a Thread, a tapped Hole, a Screw, or a plain rod or hole.");
      return;
    }
    if (pick.kind !== "bodyFace") {
      flashMsg(
        d.slot === "face"
          ? "Pick a round face: a cylindrical face or a hole's wall."
          : "Pick a face of a Thread, a tapped Hole or a Screw, or a plain rod or hole.",
      );
      return;
    }
    const face = threadFaceOf(pick.featureId, pick.faceId);
    if (d.slot === "face") {
      if (!face) {
        flashMsg("That face isn't round. Pick a cylindrical face or a hole's wall.");
        return;
      }
      thread.setFace(face.ref, face.wall);
      return;
    }
    const m = meshes.find((x) => x.id === pick.featureId);
    const faceName = m ? faceNameOf(m.mesh.faces, pick.faceId) : undefined;
    const match = matchThread(
      doc,
      { partId: pick.featureId, faceName },
      face?.wall ?? null,
      d.settings,
      resolved.scope,
      d.editId,
    );
    if (!match) {
      flashMsg("No thread there to match. Pick a Thread, a tapped Hole, a Screw, or a plain rod or hole.");
      return;
    }
    thread.applyMatch(match);
  };
  /** Open the Screw dialog: in the selected Hole feature (else the newest),
   *  or on a selected reference plane. */
  const openScrew = () => {
    if (screw.dialog) return;
    const sel = selection.length === 1 ? selection[0] : null;
    const picked = sel ? doc.features.find((f) => f.id === featureIdOf(sel)) : undefined;
    if (picked?.type === "hole") screw.open(picked.id, null);
    else screw.open(null, picked?.type === "plane" ? { kind: "plane", planeId: picked.id } : null);
  };
  /** Re-open the revolve dialog to edit in place, seeded from the feature. */
  const editRevolve = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type === "revolve") revolve.edit(f, revolvePanelAt());
  };

  // Sweep needs a profile region + a path entity (line / arc / spline). They may
  // be in different sketches (e.g. a circle on Top swept along a spline on Front).
  const sweepInputs = useMemo(() => {
    let profile: { sketchId: string; regionId: string } | null = null;
    let path: { sketchId: string; entityId: string } | null = null;
    for (const s of selection) {
      if (s.kind === "sketchFace") profile = { sketchId: s.sketchId, regionId: s.regionId };
      else if (s.kind === "sketchEntity") {
        const sk = doc.features.find((f) => f.id === s.sketchId);
        const e = sk?.type === "sketch" ? sk.entities.find((x) => x.id === s.entityId) : undefined;
        if (e && (e.type === "line" || e.type === "arc" || e.type === "spline")) {
          path = { sketchId: s.sketchId, entityId: s.entityId };
        }
      }
    }
    return profile && path ? { profile, path } : null;
  }, [selection, doc]);

  // Open the Sweep dialog. Always available: profile and path are armed inside
  // it by clicking the viewport, exactly as Revolve arms its profile and axis. A
  // selection that already describes both prefills them, so the common
  // "pick both, press W" gesture still costs one extra click at most.
  const openSweep = () => {
    const pre = sweepInputs;
    setSweepDialog({
      profile: pre?.profile ?? null,
      path: pre?.path ?? null,
      armed: pre ? null : "profile",
    });
  };
  const closeSweep = () => setSweepDialog(null);
  const createSweep = () => {
    const d = sweepDialog;
    if (!d?.profile || !d.path) return;
    const { doc: next } = addSweep(doc, d.profile, d.path);
    setDoc(next);
    setSweepDialog(null);
    selectFeature(null);
  };

  // Loft needs ≥2 selected regions (sketch faces). Ordered by their sketch's
  // timeline position so the loft direction is predictable (not selection order).
  const loftInputs = useMemo(() => {
    const faces = selection.filter((s): s is Extract<Selection, { kind: "sketchFace" }> => s.kind === "sketchFace");
    if (faces.length < 2 || faces.length !== selection.length) return null;
    const idx = (sketchId: string) => doc.features.findIndex((f) => f.id === sketchId);
    return [...faces]
      .sort((a, b) => idx(a.sketchId) - idx(b.sketchId))
      .map((s) => ({ sketchId: s.sketchId, regionId: s.regionId }));
  }, [selection, doc]);

  /** Delete/Backspace only claim the key when something is selected; with an empty
   *  selection they decline it, so the browser's own behaviour is left alone. */
  const deleteSelectionIfAny = (e: KeyboardEvent) => {
    if (isAssembly) {
      if (asmSelected.length === 0) return false;
      e.preventDefault();
      removeSelectedInstances();
      return;
    }
    if (selection.length === 0) return false;
    e.preventDefault();
    handleDeleteSelection();
  };
  /** Same for reordering: no primary feature, no claim. */
  const moveFeatureIfAny = (e: KeyboardEvent, by: -1 | 1) => {
    if (!primaryFeatureId) return false;
    e.preventDefault();
    setDoc(moveFeature(doc, primaryFeatureId, by));
  };

  // Global keyboard shortcuts. Every binding — which key, which modifier, and which
  // of the two mutually exclusive toolbars it belongs to — lives in the table in
  // src/settings/shortcuts.ts; the ORDER the groups below are tried in lives in
  // useShortcutHandler. This only says what each id *does*. No key letter is here.
  /** What a feature key (or N, the Body menu) means while a feature dialog may
   *  be open: "run" its action — no dialog, or an untouched one just swapped out
   *  — or "handled" (its own dialog's key, or refused with a hint). */
  const guardFeatureKey = (id: ShortcutId): "run" | "handled" => {
    const verdict = featureShortcutVerdict(openFeatureDialog, id);
    if (verdict === "pass") return "run";
    if (verdict === "swap" && openFeatureDialog) {
      openFeatureDialog.close();
      dialogBaselines.forget();
      return "run";
    }
    if (verdict === "block" && openFeatureDialog) flashMsg(dialogBusyHint(openFeatureDialog));
    return "handled";
  };

  useShortcutHandler({
    readOnly: READ_ONLY ? VIEW_ONLY_SHORTCUTS : undefined,
    mode: isAssembly ? "assembly" : editingSketchId ? "sketch" : "modeling",
    picking,
    views: VIEW_BY_SHORTCUT,
    onView: (view) => viewApiRef.current?.setView(view),
    sketchTools: SKETCH_TOOL_BY_SHORTCUT,
    onSketchTool: setSketchTool,
    // Escape means one thing everywhere: get me out. Not two stages — a press to
    // disarm the listening slot and another to close — because the dialogs that open
    // already armed would spend the first press and the ones that don't wouldn't, so
    // the same key would cost a different number of presses per tool. Disarming a
    // slot without closing the dialog is still available by clicking the slot.
    //
    // Each close() already drops its own pick mode (revolve.close and pattern.close
    // clear `picking`/`pickPurpose`, closeMirror calls cancelMirrorPlanePick,
    // closeExtrudeDialog clears pickingUpFace), and a slot armed in dialog state goes
    // with the dialog object.
    onCancel: () => {
      if (isAssembly) {
        if (mateAnimation.mateId || mateAnimation.group) mateAnimation.close();
        else if (mateRelations.dialog) mateRelations.close();
        else if (mates.sessionOpen) mates.close();
        else {
          if (asmMoveOpen) cancelInstanceMove();
          clearAssemblySelection();
        }
        return;
      }
      if (imageCal) setImageCal(null);
      else if (datumDialog) closeDatumDialog();
      else if (offsetSessionRef.current) {
        setOffsetSession(null);
        setSketchToolState("select");
      } else if (mirrorSessionRef.current) {
        setMirrorSession(null);
        setSelection([]);
        setSketchToolState("select");
      } else if (patternSessionRef.current) {
        setPatternSession(null);
        setSelection([]);
        setSketchToolState("select");
      } else if (projectSessionRef.current) {
        setProjectSession(null);
        setSketchToolState("select");
      } else if (sketchTool === "trim" || sketchTool === "extend") {
        setTrimHover(null);
        setSketchToolState("select");
      } else if (textDraftRef.current) setTextDraft(null);
      else if (dimInputRef.current) setDimInput(null);
      else if (dimPendingRef.current) setDimPending(false);
      else if (polySidesOpen) setPolySidesOpen(false);
      else if (planeDialog) closePlaneDialog();
      else if (revolve.dialog) revolve.close();
      else if (gear.dialog) gear.close();
      else if (hole.dialog) hole.close();
      else if (screw.dialog) screw.close();
      else if (thread.dialog?.slot) thread.arm(null);
      else if (thread.dialog) thread.close();
      else if (mirrorDialog) closeMirror();
      else if (pattern.dialog) pattern.close();
      else if (shell.dialog) shell.close();
      else if (sweepDialog) closeSweep();
      else if (loftDialog) closeLoft();
      else if (extrudeDialog) closeExtrudeDialog();
      else if (dressUp.dialog) dressUp.close();
      else if (booleanDialog) closeBooleanDialog();
      else if (transform.editId) transform.cancel();
      else if (transform.arming) transform.cancelArming();
      else if (editParamsId) setEditParamsId(null);
      else if (picking) setPicking(false);
      // Esc finishes an in-progress draft: the spline commits its accumulated points
      // (like ending a polyline); every other tool just abandons the draft.
      // finishSpline() returns false unless the spline tool has ≥2 points, so
      // non-spline drafts fall through to setDraft([]).
      // The circle size field: the first Esc clears what was typed (back to
      // following the cursor), the next drops the centre.
      else if (circleSizeActive && circleSizeText) setCircleSizeText("");
      else if (draft.length > 0) {
        if (!finishSpline()) setDraft([]);
      } else if (editingSketchId) finishSketch();
    },
    withModifier: {
      "app.toggleHints": (e) => {
        // Toggles the keyboard-shortcut hints appended to toolbar labels.
        e.preventDefault();
        toggleShortcuts();
      },
      "app.toolSearch": (e) => {
        // Opens (or closes) the More flyout of whichever toolbar is live, so every
        // tool — including the ones that didn't fit — is a search away.
        e.preventDefault();
        if (editingSketchId) setSketchMoreRequest((n) => n + 1);
        else setModelMoreRequest((n) => n + 1);
      },
      // Turns whichever preview session is running into real entities: the sketch
      // Mirror, the Project/Convert previews, or the Pattern (which commits as a
      // DerivedOp). With none running this declines the key.
      "sketch.commitSession": (e) => {
        const commit =
          (mirrorSessionRef.current && commitMirrorRef) ||
          (projectSessionRef.current && commitProjectRef) ||
          (patternSessionRef.current && commitPatternRef);
        if (!commit) return false;
        e.preventDefault();
        commit.current();
      },
      "app.delete": (e) => deleteSelectionIfAny(e),
      "app.deleteBack": (e) => deleteSelectionIfAny(e),
      "app.undo": (e) => {
        e.preventDefault();
        undo();
      },
      "app.redo": (e) => {
        e.preventDefault();
        redo();
      },
      "app.importStep": (e) => {
        e.preventDefault();
        importInputRef.current?.click();
      },
    },
    sketchActions: {
      "sketch.dimension": (e) => {
        // preventDefault because the dimension dialog autofocuses its input
        // synchronously, and the same keystroke would leak into it.
        e.preventDefault();
        startDimensionRef.current();
      },
      "sketch.construction": () => toggleConstruction(),
      "sketch.perpendicular": () => {
        if (twoSelectedLines) addGeoConstraint("perpendicular", twoSelectedLines[0].id, twoSelectedLines[1].id);
      },
      "sketch.horizontal": () => {
        if (oneSelectedLine) addHVConstraint("horizontal", oneSelectedLine.id);
      },
      "sketch.vertical": () => {
        if (oneSelectedLine) addHVConstraint("vertical", oneSelectedLine.id);
      },
      "sketch.parallel": () => {
        if (twoSelectedLines) addGeoConstraint("parallel", twoSelectedLines[0].id, twoSelectedLines[1].id);
      },
      "sketch.equal": () => {
        const pair = twoSelectedLines ?? twoRadiusEntities;
        if (pair) addGeoConstraint("equal", pair[0].id, pair[1].id);
      },
    },
    whilePicking: {
      "view.home": () => {
        // Iso view zoomed to fit all bodies + visible sketches. Hiding and
        // suppressing live only on the timeline's per-feature eye toggle.
        viewApiRef.current?.homeView();
      },
      "feature.moveUp": (e) => moveFeatureIfAny(e, -1),
      "feature.moveDown": (e) => moveFeatureIfAny(e, 1),
      // New Body works while a pick is armed, but not past an open feature
      // dialog: the toolbar's Body button is disabled then, and the key follows
      // the same guard as the feature keys (swap an untouched dialog, refuse
      // one holding work).
      "model.newBody": () => {
        if (guardFeatureKey("model.newBody") === "run") setNewSolidOpen((o) => !o);
      },
    },
    assemblyActions: {
      "view.home": () => viewApiRef.current?.homeView(),
      "asm.insert": () => {
        if (!mates.sessionOpen) setInsertOpen(true);
      },
      "asm.mate": () => openMateDialog(),
      ...Object.fromEntries(MATE_TYPES.map((t) => [t.key, () => openMateDialog(t.type)])),
    },
    // Each of these opens a dialog (or, for Sketch, arms a pick) unconditionally:
    // what happens when a feature dialog is already open is decided once, by
    // `featureGuard` below, rather than by each binding checking its own dialog
    // only — which is what let three feature keys in a row stack three dialogs.
    modelingActions: {
      "model.sketch": () => {
        setPickPurpose("sketch");
        setPicking(true);
      },
      "model.plane": () => openPlaneDialog(),
      "model.extrude": () => openExtrudeDialog(),
      "model.revolve": () => {
        noteToolUsed("revolve");
        openRevolve();
      },
      "model.sweep": () => {
        noteToolUsed("sweep");
        openSweep();
      },
      "model.loft": () => {
        noteToolUsed("loft");
        openLoft();
      },
      "model.chamfer": () => openDressUp("chamfer"),
      "model.fillet": () => openDressUp("fillet"),
      "model.shell": () => {
        noteToolUsed("shell");
        openShell();
      },
      "model.boolean": () => openBooleanDialog(),
      "model.transform": () => openTransform(),
      "model.mirror": () => {
        noteToolUsed("mirror");
        openMirror();
      },
      "model.pattern": () => {
        noteToolUsed("pattern");
        openPattern();
      },
      "model.gear": () => openGear(),
      "model.hole": () => {
        noteToolUsed("hole");
        openHole();
      },
      "model.screw": () => openScrew(),
      "model.thread": () => {
        noteToolUsed("thread");
        openThread();
      },
    },
    // The keyboard's version of the toolbar going inert while a dialog is up. The
    // open dialog's own key is already satisfied; an untouched new dialog is
    // cancelled (its normal close, so armed picks and live edits are undone) to
    // make way for the one asked for; any other feature key is refused with a
    // hint, so the work in the open dialog is never dropped.
    featureGuard: (id) => {
      const r = guardFeatureKey(id);
      return r === "run" && !openFeatureDialog ? "pass" : r;
    },
  });

  // Open the Loft dialog. Always available: the sections are armed inside it.
  // A selection of 2+ regions prefills them in timeline order (see loftInputs);
  // sections picked in the dialog append in click order instead, which is the
  // order the loft is built in.
  const openLoft = () => {
    setLoftDialog({ sections: loftInputs ?? [], arming: !loftInputs });
  };
  const closeLoft = () => setLoftDialog(null);
  const createLoft = () => {
    const d = loftDialog;
    if (!d || d.sections.length < 2) return;
    const { doc: next } = addLoft(doc, d.sections);
    setDoc(next);
    setLoftDialog(null);
    selectFeature(null);
  };

  // Open the Mirror dialog. Always available: like Pattern, the body is armed
  // inside the dialog by clicking one in the viewport. A single pre-selected
  // body still prefills the role — reaching for Mirror with the thing already
  // picked shouldn't cost a second click.
  const openMirror = () => {
    setMirrorDialog({ targetId: transformTarget, plane: null, arming: transformTarget ? null : "target" });
    // With the body already in hand, the plane is the only thing left to say —
    // so arm it, the way Revolve advances to its next empty slot.
    if (transformTarget) armMirrorPlane();
  };
  /** Arm the Mirror dialog's PLANE slot: the next datum, reference plane or
   *  planar body face clicked becomes the mirror plane. */
  const armMirrorPlane = () => {
    setMirrorDialog((d) => (d ? { ...d, arming: null } : d));
    setPickPurpose("mirrorPlane");
    setPicking(true);
    releaseFocus();
  };
  /** Drop an armed mirror-plane pick (arming the body, or closing the dialog). */
  const cancelMirrorPlanePick = () => {
    if (pickPurpose !== "mirrorPlane") return;
    setPicking(false);
    setPickPurpose("sketch");
  };
  /** Arm the Mirror dialog's BODY slot (optionally clearing what it holds, so ✕
   *  means "pick a different one" rather than stranding the slot empty). Arming
   *  the body cancels an in-flight face pick: the two slots read different click
   *  streams, so without this both stay live and the face takes the click. */
  const armMirrorTarget = (clear = false) => {
    cancelMirrorPlanePick();
    setMirrorDialog((d) => (d ? { ...d, ...(clear ? { targetId: null } : {}), arming: "target" } : d));
  };
  const closeMirror = () => {
    setMirrorDialog(null);
    cancelMirrorPlanePick();
    cancelEdit();
  };
  // Live-preview a mirror edit as the plane choice changes.
  useEffect(() => {
    const d = mirrorDialog;
    if (!d?.editId || !d.targetId) return;
    const ref = d.plane;
    if (!ref) return;
    if (!shouldLiveApply(JSON.stringify({ e: d.editId, t: d.targetId, ref }))) return;
    setDoc((prev) => updateMirror(prev, d.editId!, d.targetId!, ref), `edit:${d.editId}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mirrorDialog?.editId, mirrorDialog?.plane, mirrorDialog?.targetId]);
  const createMirror = () => {
    if (!mirrorDialog?.targetId) return;
    const ref = mirrorDialog.plane;
    if (!ref) return; // no plane picked yet
    if (mirrorDialog.editId) {
      setDoc(updateMirror(doc, mirrorDialog.editId, mirrorDialog.targetId, ref));
      selectFeature(mirrorDialog.editId);
      commitEdit();
      closeMirror();
      return;
    }
    const { doc: next } = addMirror(doc, mirrorDialog.targetId, ref);
    setDoc(next);
    closeMirror();
    selectFeature(null);
  };

  // Re-open the Mirror dialog to edit an existing mirror in place. The mirror
  // plane seeds back to its dialog key (datum / reference plane / picked face).
  const editMirror = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type !== "mirror") return;
    beginEdit(f);
    selectFeature(id);
    setMirrorDialog({ targetId: f.targetId, plane: f.plane, arming: null, editId: id });
  };

  // Re-open the Pattern dialog to edit an existing pattern in place. Seeds every
  // field from the feature; refs (dir/axis) re-pick through the same axis stream.
  // Always available: like Revolve, a body is armed inside the dialog by clicking
  // one in the viewport. A single pre-selected body prefills the target.
  const openPattern = () => pattern.open(transformTarget);

  const editPattern = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type === "pattern") pattern.edit(f);
  };

  // An expression resolved to a number for geometry maths; unparseable (or
  // mid-typing) reads as 0, the same way the gizmo's own resolver treats it.
  const numOrZero = (expr: string) => {
    try {
      const v = evaluateExpression(expr, resolved.scope);
      return Number.isFinite(v) ? v : 0;
    } catch {
      return 0;
    }
  };

  // Where the Transform panel opens: beside the gizmo rather than over it. The
  // gizmo is drawn at the body's pivot and TransformControls sizes its arrows as
  // a constant fraction of the viewport height, so it claims a wide disc around
  // that point — parked at top-centre it lands on the handles of anything near
  // the middle of the view. Pick whichever side of
  // the gizmo has room for the panel, preferring the left; the drag handle still
  // lets the user move it anywhere afterwards.
  const transformPanelPos = (pivot: [number, number, number]) => {
    // .feature-dialog: 190px of content + 10px padding + 1px border a side.
    const PANEL_W = 212;
    const el = viewportElRef.current;
    const g = viewApiRef.current?.worldToScreen(pivot);
    const vw = el?.clientWidth ?? 0;
    const vh = el?.clientHeight ?? 0;
    // Fallback with no gizmo to dodge: top-centre, minus the panel's half width.
    if (!g || vw === 0) return { x: Math.max(12, vw / 2 - PANEL_W / 2), y: 64 };
    const radius = Math.min(0.3 * vh, 260); // the gizmo's on-screen reach, generously
    const left = g.x - radius - 12 - PANEL_W;
    const right = g.x + radius + 12;
    const x = left >= 12 ? left : right + PANEL_W <= vw - 12 ? right : left >= vw - right ? 12 : vw - PANEL_W - 12;
    return { x: Math.max(12, Math.min(x, Math.max(12, vw - PANEL_W - 12))), y: 64 };
  };

  // Create a Transform on `targetId` and open the gizmo directly on `mode`. The
  // pivot (the body's centre) and the panel's screen spot are resolved here because
  // both need the rendered meshes and the camera.
  const openTransformOn = (targetId: string, mode: TransformMode) => {
    const m = rawMeshes.find((x) => x.id === targetId);
    const pivot = m ? bodyCenter(m.mesh.faces) : ([0, 0, 0] as [number, number, number]);
    transform.begin(targetId, mode, pivot, transformPanelPos(pivot));
  };

  // Entry point for the toolbar button, the "T" shortcut, and the Move /
  // Rotate / Scale search rows: with an unambiguous single-body target it
  // creates+opens the Transform immediately on `mode`; otherwise (nothing
  // selected, or a selection spanning more than one body) it clears the
  // selection and arms a body pick for that mode instead — like Pattern's
  // target arming, this doesn't touch `picking`/`pickPurpose` (those drive
  // the separate axis/direction pick stream); the click-router branch above
  // matches on `transform.arming` directly.
  const openTransform = (mode: TransformMode = "translate") => {
    if (transformTarget) {
      openTransformOn(transformTarget, mode);
      return;
    }
    transform.armBody(mode);
  };

  // The transform feature being edited (drives the floating panel's fields).
  const editingTransform = transform.editing;

  // Re-open the gizmo for an existing Transform (from the parameter editor). The
  // panel goes where the gizmo will be: the pivot plus the translation already
  // applied.
  const editTransformFeature = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type !== "transform") return;
    const at = transformPanelPos([
      f.pivot[0] + numOrZero(f.tx),
      f.pivot[1] + numOrZero(f.ty),
      f.pivot[2] + numOrZero(f.tz),
    ]);
    transform.edit(f, at);
  };

  // The live gizmo state: resolve the editing transform's expressions to numbers
  // (the gizmo is numeric) while leaving the document's expression strings intact.
  const transformEdit = useMemo<TransformEdit | null>(() => {
    if (!transform.editId) return null;
    const f = doc.features.find((x) => x.id === transform.editId);
    if (f?.type !== "transform") return null;
    const num = (s: string) => {
      try {
        const v = evaluateExpression(s, resolved.scope);
        return Number.isFinite(v) ? v : 0;
      } catch {
        return 0;
      }
    };
    return {
      featureId: f.id,
      // The body the gizmo visibly moves: a copy is its own body (keyed by the
      // feature); a move-in-place keeps the source body's id.
      bodyId: f.copy ? f.id : f.targetId,
      pivot: f.pivot,
      tx: num(f.tx),
      ty: num(f.ty),
      tz: num(f.tz),
      angle: num(f.angle),
      // The gizmo needs the axis as a world line. A reference that can't be
      // resolved right now (its sketch deleted, its edge renamed away) falls
      // back to world Z through the pivot so the gizmo still stands up — the
      // kernel reports the real error against the feature.
      axis: transformAxisLine(f.axis, f.pivot, doc, resolved.planeFrames, meshes) ?? {
        origin: f.pivot,
        dir: [0, 0, 1],
      },
      // A half-typed / non-positive factor would collapse the gizmo's proxy;
      // fall back to 1 until the field resolves to something buildable.
      scale: num(f.scale) > 0 ? num(f.scale) : 1,
    };
  }, [transform.editId, doc, resolved.scope, resolved.planeFrames, meshes]);

  // The transform feature being edited (drives the floating panel's fields).
  // All visible sketches (so finished sketches stay rendered), each with its frame.
  const renderSketches = useMemo(
    () =>
      doc.features
        .slice(0, doc.rollbackIndex)
        // Hidden (suppressed) sketches aren't drawn — except the one being
        // actively edited, so editing a post-extrude hidden sketch still shows it,
        // and every sketch while Revolve waits for a profile: consuming a sketch
        // hides it, so otherwise the regions you're being asked to click aren't
        // on screen at all.
        .filter(
          (f): f is SketchFeature =>
            f.type === "sketch" && (!f.suppressed || f.id === editingSketchId || armingSketchProfile),
        )
        // Reflow expression-driven coordinates so the on-canvas sketch tracks its
        // variables, matching the solids built from it.
        .map((f) => applyEntityExprs(f, resolved.scope))
        // A sketch whose plane no longer resolves (its reference plane was
        // suppressed or deleted) simply isn't drawn — frameOf would throw, and a
        // throw here takes the whole app down.
        .filter((f) => planeResolves(f.plane, resolved.planeFrames))
        .map((f) => ({
          id: f.id,
          frame: frameOf(f.plane, resolved.planeFrames),
          entities: f.entities,
          regions: detectSketchRegions(f.entities),
        })),
    [doc, editingSketchId, armingSketchProfile, resolved.planeFrames, resolved.scope],
  );

  // Trim/Extend: the piece the click would remove (or the stretch it would add),
  // drawn by the viewport in its own "this is going" colour. Recomputed from the
  // LAST COMMITTED sketch so a still-solving edit can't make the preview lie.
  const trimPreview = useMemo<Vec2[] | null>(() => {
    if (!editingSketchId || !trimHover) return null;
    if (sketchTool !== "trim" && sketchTool !== "extend") return null;
    const base = sketchBaseDocRef.current;
    if (sketchTool === "trim") return planTrim(base, editingSketchId, trimHover.entityId, trimHover.uv)?.span ?? null;
    return planExtend(base, editingSketchId, trimHover.entityId, trimHover.uv)?.span ?? null;
    // `doc` isn't read directly — sketchBaseDocRef is, and it isn't reactive. It's
    // here as the signal that the sketch changed, so the preview is recomputed
    // against the geometry as it now stands (a trim moves the very edges this
    // measures against).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingSketchId, trimHover, sketchTool, doc]);

  // Live dashed preview of the in-progress offset, rebuilt as the distance
  // changes. Marked construction so it routes to the dashed overlay for free.
  const offsetPreview = useMemo<SketchEntity[]>(() => {
    if (!offsetSession) return [];
    try {
      // The eval is INSIDE the try: a partially-typed / non-numeric distance
      // (e.g. "1+" or "o") throws in the parser — that must yield no preview,
      // never crash the render.
      const d = evaluateExpression(offsetSession.value, resolved.scope);
      if (!Number.isFinite(d) || Math.abs(d) < 1e-9) return [];
      return offsetChain(offsetSession.chain, d).map((p, i) => offsetPrimToEntity(p, true, `__offsetpv${i}`));
    } catch {
      return [];
    }
  }, [offsetSession, resolved.scope]);

  // Live dashed preview of the in-progress sketch Pattern: every copy the
  // committed op would generate, recomputed as sources/count/step/center change.
  // Uses the same helpers as applyDerived so preview and commit can't disagree.
  const patternPreview = useMemo<SketchEntity[]>(() => {
    if (!patternSession || !editingSketch) return [];
    const s = patternSession;
    try {
      const byId = new Map(editingSketch.entities.filter((e) => !e.derivedFrom).map((e) => [e.id, e] as const));
      const out: SketchEntity[] = [];
      const count = resolvePatternCount(s.count, resolved.scope);
      if (s.kind === "linear") {
        if (count === null) return [];
        const dx = evaluateExpression(s.dx, resolved.scope);
        const dy = evaluateExpression(s.dy, resolved.scope);
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.hypot(dx, dy) < 1e-9) return [];
        s.sourceIds.forEach((sid, j) => {
          const src = byId.get(sid);
          if (!src) return;
          for (let i = 1; i < count; i++) out.push(translateEntity(src, dx * i, dy * i, `__patpv${j}:${i}`));
        });
        return out;
      }
      const center = s.center ? resolvePatternCenter(s.center, byId) : null;
      if (!center) return [];
      // Mark the armed center so it reads before any sources are clicked.
      out.push({ type: "point", id: "__patpv_center", p: center });
      if (count !== null) {
        const totalDeg = s.mode === "full" ? 360 : evaluateExpression(s.angle, resolved.scope);
        if (Number.isFinite(totalDeg) && Math.abs(totalDeg) > 1e-9) {
          const angles = circularPatternAngles(count, totalDeg, s.mode === "angle" && s.symmetric);
          s.sourceIds.forEach((sid, j) => {
            const src = byId.get(sid);
            if (!src) return;
            angles.forEach((a, i) => out.push(rotateEntity(src, center, a, `__patpv${j}:${i}`)));
          });
        }
      }
      return out;
    } catch {
      // A half-typed expression must yield no preview, never crash the render.
      return [];
    }
  }, [patternSession, editingSketch, resolved.scope]);

  // The sketches handed to the Viewport, plus a transient synthetic sketch
  // carrying the offset preview (on the active sketch's frame) when one is live.
  const renderSketchesWithPreview = useMemo(() => {
    const mirrorPreview = mirrorSession?.previews ?? [];
    const projectPreview = projectSession?.previews ?? [];
    // In-progress text: a live (solid) preview entity so the user sees the glyphs
    // as they type, before committing.
    let textPreview: SketchEntity[] = [];
    if (textDraft && textDraft.value.trim()) {
      // Guard the eval: a half-typed / non-numeric height must not throw and
      // crash this render memo — just skip the preview until it's valid.
      let h = NaN;
      try {
        h = evaluateExpression(textDraft.height, resolved.scope);
      } catch {
        h = NaN;
      }
      if (Number.isFinite(h) && h > 0)
        textPreview = [{ type: "text", id: "__textpv", p: textDraft.anchor, value: textDraft.value, height: h }];
    }
    if (
      (offsetPreview.length === 0 &&
        mirrorPreview.length === 0 &&
        projectPreview.length === 0 &&
        patternPreview.length === 0 &&
        textPreview.length === 0) ||
      !dimFrame
    )
      return renderSketches;
    const extra: typeof renderSketches = [];
    if (textPreview.length > 0)
      extra.push({ id: "__text_preview__", frame: dimFrame, entities: textPreview, regions: [] });
    if (offsetPreview.length > 0)
      extra.push({ id: "__offset_preview__", frame: dimFrame, entities: offsetPreview, regions: [] });
    if (mirrorPreview.length > 0)
      extra.push({
        id: "__mirror_preview__",
        frame: dimFrame,
        // Force construction so the preview routes to the dashed overlay; the
        // committed entities (commitMirror) keep their real construction flag.
        entities: mirrorPreview.map((e) => ({ ...e, construction: true })),
        regions: [],
      });
    if (projectPreview.length > 0)
      extra.push({
        id: "__project_preview__",
        frame: dimFrame,
        entities: projectPreview.map((e) => ({ ...e, construction: true })),
        regions: [],
      });
    if (patternPreview.length > 0)
      extra.push({
        id: "__pattern_preview__",
        frame: dimFrame,
        // Force construction so the preview routes to the dashed overlay; the
        // committed copies keep their sources' real construction flags.
        entities: patternPreview.map((e) => ({ ...e, construction: true })),
        regions: [],
      });
    return [...renderSketches, ...extra];
  }, [
    renderSketches,
    offsetPreview,
    mirrorSession,
    projectSession,
    patternPreview,
    textDraft,
    resolved.scope,
    dimFrame,
  ]);

  const startSketchOn = (ref: SketchPlaneRef, aim?: [number, number, number]) => {
    const { doc: next, id } = addSketch(doc, ref);
    setDoc(next);
    selectFeature(id);
    setPicking(false);
    setEditingSketchId(id);
    setSketchTool("select");
    setFullyConstrained(false);
    // Orient onto the face at the point the user clicked (aim), keeping their
    // current zoom — so the sketch view stays on the geometry they just picked
    // instead of jumping to the plane origin at a fixed far distance.
    viewApiRef.current?.lookAtFrame(frameOf(ref, resolved.planeFrames), aim);
  };

  // Open the reference-plane dialog and arm the base pick (offset is the default
  // method; the dropdown switches to midplane / at-angle / through 3 points).
  const openPlaneDialog = () => {
    setPlaneDialog({
      method: "offset",
      base: null,
      offset: "20",
      refB: null,
      angleAxis: "u",
      angle: "30",
      points: [],
      image: null,
    });
    armPlanePick("base");
  };
  /** Arm one of the plane dialog's pick slots. "base"/"refB" ride the shared
   *  plane/face pick stream; "point" reads a vertex or sketch point off an
   *  ordinary click, so it leaves the normal selection flow running. */
  const armPlanePick = (slot: "base" | "refB" | "point") => {
    setImageCal(null); // one thing listening for clicks at a time
    setPlanePick(slot);
    if (slot === "point") {
      setPicking(false);
    } else {
      setPickPurpose("plane");
      setPicking(true);
    }
  };
  const closePlaneDialog = () => {
    setPlaneDialog(null);
    setImageCal(null);
    setPlanePick(null);
    setPicking(false);
    cancelEdit();
  };

  const openDatumDialog = (id: SketchPlaneId) => {
    if (datumDialog?.id === id) return;
    if (openFeatureDialog) return flashMsg(dialogBusyHint(openFeatureDialog));
    setDatumDialog({ id, before: doc.datumImages?.[id] ?? null });
  };
  /** Done: what's in the document stays. */
  const confirmDatumDialog = () => {
    setDatumDialog(null);
    setImageCal(null);
  };
  /** Cancel: the image goes back to what it was. */
  const closeDatumDialog = () => {
    const d = datumDialog;
    confirmDatumDialog();
    if (d && (doc.datumImages?.[d.id] ?? null) !== d.before) setDoc((prev) => setDatumImage(prev, d.id, d.before));
  };

  const dialogImage = datumDialog ? (doc.datumImages?.[datumDialog.id] ?? null) : (planeDialog?.image ?? null);
  const setDialogImage = (image: PlaneImage | null) => {
    if (datumDialog) setDoc((prev) => setDatumImage(prev, datumDialog.id, image), `edit:${datumDialog.id}`);
    else setPlaneDialog((d) => (d ? { ...d, image } : d));
  };
  const startCalibration = (on: boolean) => {
    setImageCal(on ? { points: [], distance: "", error: null } : null);
    if (!on || !dialogPlaneFrame) return;
    setPlanePick(null);
    setPicking(false);
    // Square on, the spots can be picked precisely.
    const at = dialogImage && placeImage(dialogImage, resolved.scope);
    viewApiRef.current?.lookAtFrame(dialogPlaneFrame, at ? uvToWorld(dialogPlaneFrame, at.u, at.v) : undefined);
  };
  const handleCalibrationPick = (uv: Vec2) => {
    setImageCal((c) => {
      if (!c) return c;
      if (c.points.length !== 1) return { points: [uv], distance: "", error: null }; // a third starts over
      const length = Math.hypot(uv[0] - c.points[0][0], uv[1] - c.points[0][1]);
      // The same spot twice (a double-click) measures nothing: keep waiting.
      return length > 1e-6 ? { points: [c.points[0], uv], distance: formatRounded3(length), error: null } : c;
    });
  };
  const applyCalibration = () => {
    if (!imageCal || imageCal.points.length !== 2 || !dialogImage) return;
    const { value, error } = validatePositiveField(imageCal.distance, resolved.scope, "Distance");
    const next =
      value === null
        ? null
        : calibrateImage(dialogImage, resolved.scope, [imageCal.points[0], imageCal.points[1]], value);
    if (!next) {
      setImageCal({ ...imageCal, error: error ?? "Type the distance between the two points." });
      return;
    }
    setDialogImage(next);
    setImageCal(null);
  };
  /** The Background section of whichever plane dialog is open. */
  const planeImageSection = {
    image: dialogImage,
    error: dialogImage && planeImageError(dialogImage, resolved.scope),
    onChange: setDialogImage,
    calibration: imageCal && { picked: imageCal.points.length, distance: imageCal.distance, error: imageCal.error },
    canCalibrate: !!dialogPlaneFrame && !!dialogImage && !!placeImage(dialogImage, resolved.scope),
    onCalibrate: startCalibration,
    onCalibrateDistance: (distance: string) => setImageCal((c) => (c ? { ...c, distance, error: null } : c)),
    onCalibrateApply: applyCalibration,
  };

  // Live-preview a plane edit (pure geometry — no kernel; the plane frame just
  // re-resolves). Skips incomplete specs so a half-armed re-pick doesn't error.
  useEffect(() => {
    const d = planeDialog;
    if (!d?.editId) return;
    if (d.method === "through" ? d.points.length !== 3 : !d.base) return;
    if (d.method === "midplane" && !d.refB) return;
    const spec = {
      method: d.method,
      base: d.base ?? { kind: "datum" as const, id: "plane-top" },
      offset: d.offset,
      refB: d.refB ?? undefined,
      angleAxis: d.angleAxis,
      angle: d.angle,
      points: d.method === "through" ? d.points : undefined,
      image: d.image,
    };
    if (!shouldLiveApply(JSON.stringify({ e: d.editId, spec }))) return;
    setDoc((prev) => updatePlane(prev, d.editId!, spec), `edit:${d.editId}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    planeDialog?.editId,
    planeDialog?.method,
    planeDialog?.base,
    planeDialog?.offset,
    planeDialog?.refB,
    planeDialog?.angleAxis,
    planeDialog?.angle,
    planeDialog?.points,
    planeDialog?.image,
  ]);

  // The plane/face pick resolved: start a sketch on it, or fill the plane
  // dialog's base / second reference (whichever slot is armed).
  const handlePickRef = (ref: SketchPlaneRef, aim?: [number, number, number], faceId?: number) => {
    if (pickPurpose === "plane") {
      if (planePick === "refB") {
        setPlaneDialog((d) => (d ? { ...d, refB: ref } : d));
        setPicking(false);
        setPlanePick(null);
      } else {
        setPlaneDialog((d) => (d ? { ...d, base: ref } : d));
        // A midplane needs two references, so the first one landing arms the
        // second instead of leaving the dialog waiting on a button.
        if (planeDialog?.method === "midplane" && !planeDialog.refB) armPlanePick("refB");
        else {
          setPicking(false);
          setPlanePick(null);
        }
      }
    } else if (pickPurpose === "mirrorPlane") {
      // A curved face has no plane of its own: what arrives here is the tangent
      // at wherever the pointer landed, which would mirror across something the
      // user never chose. faceNormal is null for exactly those, so the arming
      // stays live for another try — the same guard the face-only pick uses.
      if (ref.kind === "face" && faceId !== undefined) {
        const m = meshes.find((x) => x.id === ref.featureId);
        if (!m || !faceNormal(m.mesh.faces, faceId)) {
          flashMsg("That face isn't flat — a mirror plane needs a planar face, a datum, or a reference plane.");
          return;
        }
      }
      setMirrorDialog((d) => (d ? { ...d, plane: ref } : d));
      setPicking(false);
      setPickPurpose("sketch");
    } else if (pickPurpose === "sectionPlane") {
      setPicking(false);
      setPickPurpose("sketch");
      setSectionView((s) => ({ ...s, ref, offset: 0, flip: false, enabled: true }));
    } else {
      startSketchOn(ref, aim);
    }
  };

  // The revolve "Select axis" arming resolved: fill the dialog's axis role from a
  // sketch line, a body face, or a datum/reference plane (one unified pick path).
  // The Pattern dialog rides the same stream: "patternDir" takes a sketch line
  // only; "patternAxis" a sketch line or a body face (planes are rejected — a
  // pattern has no profile plane to intersect one with).
  const handleAxisPick = (pick: RevolveAxisPick) => {
    if (thread.dialog?.slot) return handleThreadPick(pick);
    if (pickPurpose === "transformAxis") {
      // A transform turns about a LINE, so only the two references that are one
      // count: a sketch line, or a straight body edge. A plane or a face would
      // need a second reference to pin a line down (revolve has the profile
      // plane to intersect with; a transform has nothing), so they're refused
      // with the options that do work rather than silently ignored.
      const id = transform.editId;
      if (!id) return;
      if (pick.kind === "line") {
        const sk = doc.features.find((f) => f.id === pick.sketchId);
        const e = sk?.type === "sketch" ? sk.entities.find((x) => x.id === pick.entityId) : undefined;
        if (e?.type !== "line") {
          flashMsg("The axis must be a straight sketch line (or switch the axis back to Body center).");
          return; // keep the pick armed for another try
        }
        setDoc(setTransform(doc, id, { axis: { sketchId: pick.sketchId, entityId: pick.entityId } }));
      } else if (pick.kind === "bodyEdge") {
        const m = meshes.find((x) => x.id === pick.featureId);
        const edgeName = m ? edgeNameOf(m.mesh.edges, pick.edgeId) : undefined;
        if (!edgeName) {
          flashMsg("That edge can't be referenced — pick another edge or a sketch line.");
          return;
        }
        // Only a straight edge is an axis, and rejecting a curved one HERE (not
        // in the kernel) keeps a bad pick from landing as a broken feature.
        if (!m || !edgeLine(m.mesh.edges, pick.edgeId)) {
          flashMsg("A curved edge isn't an axis. Pick a straight edge or a sketch line.");
          return;
        }
        const fp = edgeFingerprint(m.mesh.edges, pick.edgeId);
        setDoc(
          setTransform(doc, id, {
            axis: {
              edge: { featureId: pick.featureId, edgeId: pick.edgeId, edgeName, mid: fp?.mid, length: fp?.length },
            },
          }),
        );
      } else {
        flashMsg(
          pick.kind === "plane"
            ? "A plane doesn't fix a line on its own — a transform has no profile plane to intersect it with. Pick a sketch line or a straight body edge."
            : "A face has no single axis to swing a body around. Pick a sketch line or a straight body edge.",
        );
        return; // keep the pick armed for another try
      }
      setPicking(false);
      setPickPurpose("sketch");
      return;
    }
    if (pickPurpose === "patternDir" || pickPurpose === "patternAxis") {
      if (pick.kind === "line") {
        const sk = doc.features.find((f) => f.id === pick.sketchId);
        const e = sk?.type === "sketch" ? sk.entities.find((x) => x.id === pick.entityId) : undefined;
        if (e?.type !== "line") {
          flashMsg("Pick a straight sketch line.");
          return;
        }
        const ref = { sketchId: pick.sketchId, entityId: pick.entityId };
        pattern.setDialog((d) =>
          d && d.arming
            ? d.arming === "axis"
              ? { ...d, axis: ref, arming: null }
              : d.arming === "dir2"
                ? { ...d, dir2: ref, arming: null }
                : { ...d, dir1: ref, arming: null }
            : d,
        );
      } else if (pick.kind === "bodyFace" && pickPurpose === "patternAxis") {
        const m = meshes.find((x) => x.id === pick.featureId);
        const center = m ? faceCentroid(m.mesh.faces, pick.faceId) : null;
        if (!center) return;
        const faceName = m ? faceNameOf(m.mesh.faces, pick.faceId) : undefined;
        const normal = (m && faceNormal(m.mesh.faces, pick.faceId)) || undefined;
        // A face is the axis only when it HAS one: a curved surface (faceNormal
        // is null exactly for those) or a faceted round wall, whose strips are
        // planar but wrap an axis all the same. Taking a genuinely flat face
        // here fails later in the kernel, landing the whole feature broken in
        // the timeline instead of the click simply not counting.
        if (normal && !isFacetedWall(m!.mesh.faces, pick.faceId)) {
          flashMsg("A flat face has no axis of its own. Use World X/Y/Z, a sketch line, or a cylindrical face.");
          return; // keep the pick armed for another try
        }
        pattern.setDialog((d) =>
          d && d.arming === "axis"
            ? {
                ...d,
                axis: { face: { featureId: pick.featureId, faceId: pick.faceId, faceName, center, normal } },
                arming: null,
              }
            : d,
        );
      } else {
        // Answer the pick the user actually made: name why THAT thing was
        // rejected, rather than reciting the whole rule ("a body edge only works
        // for a revolve") at someone who clicked a plane — and mention the
        // World X/Y/Z options sitting right above the slot.
        flashMsg(
          pickPurpose === "patternDir"
            ? "The direction must be a sketch line (or use World X/Y/Z)."
            : pick.kind === "plane"
              ? "A plane doesn't fix a line on its own — a pattern has no profile plane to intersect it with. Use World X/Y/Z, a sketch line, or a cylindrical face."
              : "A body edge is a revolve axis, not a pattern axis. Use World X/Y/Z, a sketch line, or a cylindrical face.",
        );
        return; // keep the pick armed for another try
      }
      setPicking(false);
      setPickPurpose("sketch");
      return;
    }
    if (pick.kind === "line") {
      const sk = doc.features.find((f) => f.id === pick.sketchId);
      const e = sk?.type === "sketch" ? sk.entities.find((x) => x.id === pick.entityId) : undefined;
      if (e?.type !== "line") {
        flashMsg("The axis must be a straight sketch line, a body edge, a plane, or a face.");
        return;
      }
      revolve.setDialog((d) => (d ? { ...d, axis: { sketchId: pick.sketchId, entityId: pick.entityId } } : d));
    } else if (pick.kind === "bodyEdge") {
      // A straight body edge is the axis line itself. Stored by persistent name
      // + the mid/length fingerprint, like a dress-up's edges, so it survives an
      // upstream edit that renames it.
      const m = meshes.find((x) => x.id === pick.featureId);
      const edgeName = m ? edgeNameOf(m.mesh.edges, pick.edgeId) : undefined;
      if (!edgeName) {
        flashMsg("That edge can't be referenced — pick another edge, a sketch line, a plane, or a face.");
        return; // keep the pick armed
      }
      const fp = m ? edgeFingerprint(m.mesh.edges, pick.edgeId) : null;
      revolve.setDialog((d) =>
        d
          ? {
              ...d,
              axis: {
                edge: { featureId: pick.featureId, edgeId: pick.edgeId, edgeName, mid: fp?.mid, length: fp?.length },
              },
            }
          : d,
      );
    } else if (pick.kind === "bodyFace") {
      const m = meshes.find((x) => x.id === pick.featureId);
      const center = m ? faceCentroid(m.mesh.faces, pick.faceId) : null;
      if (!center) return;
      const faceName = m ? faceNameOf(m.mesh.faces, pick.faceId) : undefined;
      const normal = (m && faceNormal(m.mesh.faces, pick.faceId)) || undefined;
      revolve.setDialog((d) =>
        d ? { ...d, axis: { face: { featureId: pick.featureId, faceId: pick.faceId, faceName, center, normal } } } : d,
      );
    } else {
      revolve.setDialog((d) => (d ? { ...d, axis: { plane: pick.ref } } : d));
    }
    setPicking(false);
    setPickPurpose("sketch");
    // Same auto-advance the other way round: axis first, so the still-empty
    // profile slot is what the next click fills.
    if (!revolve.dialog?.profile) revolve.setDialog((d) => (d ? { ...d, armed: "profile" } : d));
  };

  const createPlane = () => {
    if (!planeDialog) return;
    const { method, base, offset, refB, angleAxis, angle, points, image } = planeDialog;
    // Each method needs its own inputs filled before it can build a frame.
    if (method === "through") {
      if (points.length !== 3) return;
    } else if (!base) {
      return;
    } else if (method === "midplane" && !refB) {
      return;
    }
    const spec = {
      method,
      base: base ?? { kind: "datum" as const, id: "plane-top" }, // unused for "through"
      offset,
      refB: refB ?? undefined,
      angleAxis,
      angle,
      points: method === "through" ? points : undefined,
      image,
    };
    if (planeDialog.editId) {
      setDoc(updatePlane(doc, planeDialog.editId, spec));
      selectFeature(planeDialog.editId);
      commitEdit();
      closePlaneDialog();
      return;
    }
    const { doc: next } = addPlane(doc, spec);
    setDoc(next);
    selectFeature(null);
    closePlaneDialog();
  };

  // Re-open the reference-plane dialog to edit an existing plane. Seeds the
  // method + refs + params; re-picking base/refB works through the same
  // plane-pick stream as creation (Confirm → updatePlane).
  const editPlane = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type !== "plane") return;
    beginEdit(f);
    selectFeature(id);
    setPlaneDialog({
      method: f.method ?? "offset",
      base: f.base ?? null,
      offset: f.offset,
      refB: f.refB ?? null,
      angleAxis: f.angleAxis ?? "u",
      angle: f.angle ?? "30",
      points: f.points ?? [],
      image: f.image ?? null,
      editId: id,
    });
    setPickPurpose("plane");
    setPlanePick(null); // don't auto-arm a re-pick; the user clicks a slot to re-pick
  };

  const editSketch = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type !== "sketch") return;
    setEditingSketchId(id);
    selectFeature(id);
    setSketchTool("select");
    setFullyConstrained(false);
    viewApiRef.current?.lookAtFrame(frameOf(f.plane, resolved.planeFrames));
  };

  const finishSketch = () => {
    // An empty sketch (no entities drawn) is treated as a cancel — drop it.
    const sk = doc.features.find((f) => f.id === editingSketchId);
    if (sk?.type === "sketch" && sk.entities.length === 0) {
      setDoc(removeFeature(doc, sk.id));
    }
    setEditingSketchId(null);
    setDraft([]);
    setOffsetSession(null);
    setProjectSession(null);
    // Mirror and Pattern hold sessions too, and leaving one behind outranks the
    // key handler: `app.commit` swallows Enter into a commit that immediately
    // bails on `!editingSketch`, and `app.cancel` spends the first Escape
    // clearing the stale session instead of closing whatever is on screen.
    setMirrorSession(null);
    setPatternSession(null);
    setTextDraft(null);
    setSelection([]); // so the next click (e.g. a face to extrude) starts fresh
  };

  // Double-clicking a timeline row (or a body) opens that feature's ONE editor:
  // sketch → sketch canvas; transform → gizmo; every operation with a creation
  // dialog re-opens it populated in edit mode (Confirm updates in place, inputs
  // re-pickable); everything else (primitive / import / sweep / loft) opens its
  // parameters in the floating panel. There's no separate "params-on-select"
  // surface any more — selection just highlights.
  const openFeatureEditor = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (!f) return;
    switch (f.type) {
      case "sketch":
        editSketch(id);
        break;
      case "transform":
        editTransformFeature(id);
        break;
      case "extrude":
        editExtrude(id);
        break;
      case "plane":
        editPlane(id);
        break;
      case "revolve":
        editRevolve(id);
        break;
      case "gear":
        gear.edit(f);
        break;
      case "boolean":
        editBoolean(id);
        break;
      case "mirror":
        editMirror(id);
        break;
      case "pattern":
        editPattern(id);
        break;
      case "dressup":
        editDressUp(id);
        break;
      case "shell":
        editShell(id);
        break;
      // No creation dialog to re-open: the floating parameter panel IS their
      // editor. Listed rather than left to a `default` so that adding a feature
      // kind forces an answer to "does this one have a dialog?" at compile time.
      case "hole":
        hole.edit(f);
        break;
      case "screw":
        screw.edit(f);
        break;
      case "thread":
        thread.edit(f);
        break;
      case "primitive":
      case "import":
      case "sweep":
      case "loft":
      case "deletePart":
        selectFeature(id);
        setEditParamsId(id);
        break;
      default:
        assertNever(f, "feature type");
    }
  };
  // In a viewer a double-click opens the feature's dialog as a view of it
  // (ReadOnlyDialogsContext below). A sketch's editor is sketch mode and a
  // transform's is the gizmo, which have no view yet: those get the hint.
  const handleTreeDoubleClick = (id: string) => {
    const type = doc.features.find((f) => f.id === id)?.type;
    if (READ_ONLY && (type === "sketch" || type === "transform")) nudgeViewOnly();
    else openFeatureEditor(id);
  };

  // A snapped click on the sketch plane (already in uv coords). Drives the
  // multi-click construction tools. `hv` records a horizontal/vertical inference
  // (line tool) so it can be captured as a constraint.
  const handleSketchClick = (
    uv: Vec2,
    hv?: "horizontal" | "vertical",
    on?: { id: string; mid: boolean },
    atVertex?: boolean,
    meanings?: { meaning: "horizontal" | "vertical" | "parallel" | "perpendicular"; refId?: string }[],
    onFixed?: Vec2,
  ) => {
    if (!editingSketchId || sketchTool === "select" || sketchTool === "offset") return;
    const sketchId = editingSketchId;
    // Build on the last committed sketch rather than this render's `doc`, which
    // is stale while the previous click's solve is still running (see
    // sketchBaseDocRef — clicking faster than the solver drops segments).
    const base = sketchBaseDocRef.current;
    // Drawing solves immediately: the constraints captured while drawing (auto
    // H/V, rectangle edges, shared corners) are enforced on the spot, the geometry
    // snaps clean, and the fully-constrained / conflict status stays live — so
    // there's no separate "Solve" step. For the chained line tool, the next
    // segment continues from the *solved* endpoint so the chain stays coincident.
    const applyAndSolve = async (mutated: Document, chainLineId?: string) => {
      const solved = await commitSketchEdit(mutated, sketchId);
      // Superseded by a later click — that one owns the draft/chain now.
      if (chainLineId && solved) {
        const sk = solved.features.find((f) => f.id === sketchId);
        const e = sk?.type === "sketch" ? sk.entities.find((x) => x.id === chainLineId) : undefined;
        if (e?.type === "line") setDraft([e.b]);
      }
    };
    const commit = (entities: SketchEntity[]) => void applyAndSolve(addSketchEntities(base, sketchId, entities));
    // Stamp construction (reference) geometry when that draw-mode is on.
    const mark = <T extends SketchEntity>(e: T): T => (constructionMode ? { ...e, construction: true } : e);
    const lineEntity = (a: Vec2, b: Vec2): SketchEntity => mark({ type: "line", id: genId(), a, b });
    const loopLines = (pts: Vec2[]) => loopSegments(pts).map(([a, b]) => lineEntity(a, b));

    // Body-geometry snaps → lasting coincident-to-{fixed} pins (see snapPins).
    const makePins = (entities: SketchEntity[], p: (Vec2 | undefined)[]) => pinConstraints(entities, p, genId);

    // Commit a rectangle as 4 looped lines plus the implicit horizontal/vertical
    // constraints (each edge is axis-aligned, so it's exactly H or V). Without
    // these a "rectangle" is just four coincident lines, free to shear the
    // moment any later constraint is added. `pins` pins any corner snapped to a body point.
    const commitRect = (pts: Vec2[], pins: (Vec2 | undefined)[] = []) => {
      const segs = loopSegments(pts);
      const lines = segs.map(([a, b]) => lineEntity(a, b));
      let next = addSketchEntities(base, sketchId, lines);
      const cons: SketchConstraint[] = segs.map(([a, b], i) => ({
        id: genId(),
        type: Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? "horizontal" : "vertical",
        entity: lines[i].id,
      }));
      cons.push(...makePins(lines, pins));
      next = addSketchConstraints(next, sketchId, cons);
      void applyAndSolve(next);
    };

    switch (sketchTool) {
      case "line":
        if (draft.length === 0) {
          setDraft([uv]);
          lineStartOnRef.current = on; // remember an entity the start landed on
          lineStartFixedRef.current = onFixed; // …or a body point it pinned to
        } else {
          // Clicking the same point twice would commit a zero-length line —
          // ignore it and keep the chain going (see MIN_SEGMENT).
          if (Math.hypot(uv[0] - draft[0][0], uv[1] - draft[0][1]) < MIN_SEGMENT) break;
          const line = lineEntity(draft[0], uv);
          let next = addSketchEntities(base, sketchId, [line]);
          const cons: SketchConstraint[] = [];
          if (hv) cons.push({ id: genId(), type: hv, entity: line.id });
          else {
            // A parallel/perpendicular inference guide → constrain the drawn
            // segment to its reference line. One direction constraint only (H/V
            // already covered above), and only against a real (non-derived) line
            // still in the sketch, so a stale ref can't over-constrain.
            const dir = meanings?.find((m) => (m.meaning === "parallel" || m.meaning === "perpendicular") && m.refId);
            const sk = base.features.find((f) => f.id === sketchId);
            const ref = sk?.type === "sketch" ? sk.entities.find((x) => x.id === dir?.refId) : undefined;
            if (dir?.refId && ref?.type === "line" && !ref.derivedFrom) {
              cons.push({ id: genId(), type: dir.meaning as "parallel" | "perpendicular", a: line.id, b: dir.refId });
            }
          }
          // Keep an endpoint attached to whatever it was snapped onto: a line's
          // body → point-on-line; a circle's/arc's rim → point-on-circle (so the
          // end rides the rim when the circle is re-dimensioned); a line/arc
          // midpoint → midpoint — so a later dimension can't slide it off.
          const baseSk = base.features.find((f) => f.id === sketchId);
          const targetType = (id: string) =>
            baseSk?.type === "sketch" ? baseSk.entities.find((x) => x.id === id)?.type : undefined;
          const attach = (at: "a" | "b", t: { id: string; mid: boolean }): SketchConstraint => {
            const point = { entity: line.id, at } as const;
            if (t.mid) return { id: genId(), type: "midpoint", point, target: t.id };
            const kind = targetType(t.id);
            return kind === "circle" || kind === "arc"
              ? { id: genId(), type: "pointOnCircle", point, circle: t.id }
              : { id: genId(), type: "pointOnLine", point, line: t.id };
          };
          if (lineStartOnRef.current) cons.push(attach("a", lineStartOnRef.current));
          if (on) cons.push(attach("b", on));
          // A body-geometry snap (hole rim/centre) → pin that endpoint to the spot
          // with a coincident-to-`{fixed}`, so it can't drift on a later drag.
          const pin = (at: "a" | "b", p: Vec2): SketchConstraint => ({
            id: genId(),
            type: "coincident",
            a: { entity: line.id, at },
            b: { fixed: p },
          });
          if (lineStartFixedRef.current) cons.push(pin("a", lineStartFixedRef.current));
          if (onFixed) cons.push(pin("b", onFixed));
          if (cons.length) next = addSketchConstraints(next, sketchId, cons);
          // The chain continues from this end; it's now constrained, so the next
          // segment's start needs no further attachment.
          lineStartOnRef.current = undefined;
          lineStartFixedRef.current = undefined;
          // Landing this endpoint on an existing corner (another entity's endpoint
          // or the origin) closes the polyline — end the chain instead of drawing
          // on from there. Snapping back onto the chain's own point doesn't count.
          if (atVertex) {
            setDraft([]);
            setSketchTool("select"); // chain closed on a corner → back to Select
            void applyAndSolve(next);
          } else {
            setDraft([uv]); // chain optimistically; applyAndSolve resets to the solved endpoint
            void applyAndSolve(next, line.id);
          }
        }
        break;
      case "rect-corner":
        if (draft.length === 0) {
          setDraft([uv]);
          draftFixedRef.current = [onFixed];
        } else {
          if (Math.abs(uv[0] - draft[0][0]) < MIN_SEGMENT || Math.abs(uv[1] - draft[0][1]) < MIN_SEGMENT) break;
          // Both opposite corners (draft[0], uv) are rectangle corners → pin either
          // that snapped to a hole. The other two corners aren't snap targets.
          commitRect(rectangleCorners(draft[0], uv), [draftFixedRef.current[0], onFixed]);
          setDraft([]);
          draftFixedRef.current = [];
        }
        break;
      case "rect-center":
        if (draft.length === 0) {
          setDraft([uv]);
          draftFixedRef.current = [onFixed];
        } else {
          if (Math.abs(uv[0] - draft[0][0]) < MIN_SEGMENT || Math.abs(uv[1] - draft[0][1]) < MIN_SEGMENT) break;
          // Only the corner (uv) is a rectangle vertex; the centre (draft[0]) isn't.
          commitRect(rectangleFromCenter(draft[0], uv), [onFixed]);
          setDraft([]);
          draftFixedRef.current = [];
        }
        break;
      case "circle-center":
        if (draft.length === 0) {
          setDraft([uv]);
          circleCenterFixedRef.current = onFixed; // centre may pin to a hole centre
        } else {
          // A typed size wins over where the click landed (the size field's Enter
          // comes through here too), and lands as a driving R/Ø dimension — the
          // same constraint dimensioning it afterwards would have made, so a
          // typed variable stays linked.
          const typed = typedCircleSize;
          const r = typed ? typed.r : Math.hypot(uv[0] - draft[0][0], uv[1] - draft[0][1]);
          if (r < MIN_SEGMENT) break; // a second click on the centre → no circle
          const circle = mark({ type: "circle" as const, id: genId(), c: draft[0], r });
          let next = addSketchEntities(base, sketchId, [circle]);
          const cons: SketchConstraint[] = [];
          // Pin the centre to the body circle it snapped to (concentric that LASTS).
          if (circleCenterFixedRef.current) {
            cons.push({
              id: genId(),
              type: "coincident",
              a: { entity: circle.id, at: "c" },
              b: { fixed: circleCenterFixedRef.current },
            });
          }
          if (typed) {
            cons.push({
              id: genId(),
              type: typed.kind,
              entity: circle.id,
              value: typed.value,
              ...(typed.expr ? { expr: typed.expr } : {}),
            });
          }
          if (cons.length) next = addSketchConstraints(next, sketchId, cons);
          void applyAndSolve(next);
          circleCenterFixedRef.current = undefined;
          setCircleSizeText("");
          setDraft([]);
        }
        break;
      case "circle-3p":
        if (draft.length < 2) setDraft([...draft, uv]);
        else {
          const c = circleFrom3(draft[0], draft[1], uv);
          if (c) commit([mark({ type: "circle", id: genId(), c: c.center, r: c.r })]);
          setDraft([]);
        }
        break;
      case "polygon":
        if (draft.length === 0) setDraft([uv]);
        else {
          if (Math.hypot(uv[0] - draft[0][0], uv[1] - draft[0][1]) < MIN_SEGMENT) break;
          // The clicked vertex (uv) is a polygon corner → pins if snapped to a
          // hole. The centre (draft[0]) isn't a referenceable vertex, so it can't.
          const polyLines = loopLines(regularPolygon(draft[0], uv, polygonSides));
          let next = addSketchEntities(base, sketchId, polyLines);
          const cons = makePins(polyLines, [onFixed]);
          if (cons.length) next = addSketchConstraints(next, sketchId, cons);
          void applyAndSolve(next);
          setDraft([]);
        }
        break;
      case "arc-3p":
        if (draft.length < 2) setDraft([...draft, uv]);
        else {
          const a = arcFrom3(draft[0], uv, draft[1]); // start, mid(uv), end
          if (a) commit([mark({ type: "arc", id: genId(), c: a.center, r: a.r, start: a.start, end: a.end })]);
          setDraft([]);
        }
        break;
      case "spline":
        // Accumulate control points; the spline is committed on Esc / Finish
        // (see finishSpline) so it can take any number of points.
        setDraft([...draft, uv]);
        break;
      case "text":
        // Click sets/repositions the baseline anchor and opens the floating
        // editor; the string + height are typed there and committed on Enter.
        // Re-positioning keeps any in-progress value/height and edit target.
        setTextDraft({
          anchor: uv,
          value: textDraft?.value ?? "",
          height: textDraft?.height ?? "10",
          editId: textDraft?.editId,
        });
        break;
    }
  };

  // Commit the in-progress text placement as a `text` entity (no solve needed —
  // text isn't a constraint participant). Empty string → cancel.
  const commitText = () => {
    const td = textDraftRef.current;
    if (!editingSketchId || !td) return;
    let h = NaN;
    try {
      h = evaluateExpression(td.height, resolved.scope);
    } catch {
      h = NaN;
    }
    if (!td.value.trim() || !Number.isFinite(h) || h <= 0) {
      setTextDraft(null);
      return;
    }
    if (td.editId) {
      // Re-edit: update the existing text entity in place (preserving its
      // construction flag), so its glyphs / any extrude of it follow.
      const sk = doc.features.find((f) => f.id === editingSketchId);
      if (sk?.type === "sketch") {
        const entities = sk.entities.map((en) =>
          en.id === td.editId && en.type === "text" ? { ...en, p: td.anchor, value: td.value, height: h } : en,
        );
        setDoc(setSketchEntities(doc, editingSketchId, entities));
      }
      setTextDraft(null);
      return;
    }
    const e: SketchEntity = constructionMode
      ? { type: "text", id: genId(), p: td.anchor, value: td.value, height: h, construction: true }
      : { type: "text", id: genId(), p: td.anchor, value: td.value, height: h };
    setDoc(addSketchEntities(doc, editingSketchId, [e]));
    setTextDraft(null);
  };
  const commitTextRef = useRef<() => void>(() => {});
  commitTextRef.current = commitText;

  // Commit the in-progress spline (≥2 points) as a spline entity, then clear the
  // draft. Called from Esc while the spline tool is active (Finish path).
  const finishSpline = () => {
    if (!editingSketchId || sketchTool !== "spline" || draft.length < 2) return false;
    const e: SketchEntity = { type: "spline", id: genId(), points: draft };
    const sketchId = editingSketchId;
    // Same base-not-`doc` rule as the click path: Esc can land while the solve
    // of the last point's click is still in flight.
    const mutated = addSketchEntities(sketchBaseDocRef.current, sketchId, [
      constructionMode ? { ...e, construction: true } : e,
    ]);
    void commitSketchEdit(mutated, sketchId);
    setDraft([]);
    return true;
  };

  // Solve a sketch and fold the new coordinates back in, returning both the
  // updated document and the raw solve result (null if the solve threw or the
  // sketch is gone) so callers can react to conflicts before committing.
  const runSolve = async (
    docArg: Document,
    sketchId: string,
  ): Promise<{ doc: Document; res: Awaited<ReturnType<typeof solveSketch>> | null }> => {
    const sk = docArg.features.find((f) => f.id === sketchId);
    if (sk?.type !== "sketch") return { doc: docArg, res: null };
    try {
      const res = await solveSketch(sk.entities, sk.constraints);
      // Fold the solved (free) geometry back in, then regenerate this sketch's
      // derived entities (offset/mirror) from those solved sources so the editor
      // shows associative geometry updating live.
      const solved = setSketchEntities(docArg, sketchId, res.entities);
      return { doc: applyDerivedToSketch(solved, sketchId, resolved.scope), res };
    } catch (err) {
      console.error("constraint solve failed:", err);
      return { doc: docArg, res: null };
    }
  };

  // Did adding constraint `addedId` introduce a redundancy? Precise when
  // planegcs names the new constraint directly; otherwise compare against a
  // baseline solve without it — a sketch can carry harmless pre-existing
  // redundants (e.g. a trivially-satisfied draw-time attach), and those must
  // not veto every future constraint.
  const introducedRedundancy = async (
    entities: SketchEntity[],
    constraints: SketchConstraint[],
    addedId: string,
    res: NonNullable<Awaited<ReturnType<typeof runSolve>>["res"]>,
  ): Promise<boolean> => {
    if (!res.hasRedundant && res.redundantIds.length === 0) return false;
    if (res.redundantIds.includes(addedId)) return true;
    try {
      const baseline = await solveSketch(
        entities,
        constraints.filter((c) => c.id !== addedId),
      );
      return res.redundantIds.length > baseline.redundantIds.length || (res.hasRedundant && !baseline.hasRedundant);
    } catch {
      return true; // baseline itself unsolvable — blame the addition
    }
  };

  // The labels of the constraints planegcs blames for a conflict (minus the one
  // just added), for a rejection message that names the actual culprits.
  const conflictNames = (
    constraints: SketchConstraint[],
    res: { conflictingIds: string[] },
    addedId: string,
  ): string[] => [
    ...new Set(
      res.conflictingIds
        .filter((id) => id !== addedId)
        .map((id) => constraints.find((c) => c.id === id))
        .filter((c): c is SketchConstraint => !!c)
        .map(constraintLabel),
    ),
  ];

  const solveSketchIn = async (docArg: Document, sketchId: string): Promise<Document> => {
    const { doc: solved, res } = await runSolve(docArg, sketchId);
    if (res) {
      setFullyConstrained(res.dof === 0 && !res.hasConflicts);
      setSolveConflict(res.hasConflicts);
    }
    return solved;
  };

  /**
   * Claim the next sketch commit: `mutated` becomes, synchronously, the document
   * every later edit builds on — solving is async, so by the time it returns the
   * caller's `doc` is long stale. Returns the stamp to hand to finish/abandon.
   */
  const beginSketchEdit = (mutated: Document): number => {
    sketchBaseDocRef.current = mutated;
    return ++sketchCommitSeqRef.current;
  };

  /**
   * Publish a solved commit, unless a newer one has claimed the sketch since.
   * A superseded result is dropped rather than merged: the newer edit was built
   * on top of this mutation and its own solve covers the whole sketch, so the
   * document converges either way.
   */
  const finishSketchEdit = (seq: number, solved: Document): boolean => {
    if (seq !== sketchCommitSeqRef.current) return false;
    sketchBaseDocRef.current = solved;
    setDoc(solved);
    return true;
  };

  /** Give up a claimed commit (a dimension the solver rejected), restoring the
   *  base it was built on — unless a later edit has already claimed the sketch,
   *  in which case that edit's document (which contains this abandoned mutation)
   *  is the one in play and rolling back would drop its work instead. */
  const abandonSketchEdit = (seq: number, previous: Document): void => {
    if (seq === sketchCommitSeqRef.current) sketchBaseDocRef.current = previous;
  };

  /** Ids of the sketch's lines that have collapsed to (near) nothing. A drawn
   *  constraint that COLLAPSES a line is rejected — but one that merely leaves an
   *  already-collapsed line alone must not be, or a single stray zero-length
   *  segment (an easy accidental double-click: invisible, and unselectable
   *  afterwards) would make every dimension in the sketch look unsolvable. */
  const degenerateLineIds = (d: Document, sketchId: string): Set<string> => {
    const sk = d.features.find((f) => f.id === sketchId);
    const out = new Set<string>();
    if (sk?.type === "sketch") {
      for (const e of sk.entities) {
        if (e.type === "line" && Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]) < MIN_SEGMENT) out.add(e.id);
      }
    }
    return out;
  };

  /** claim → solve → publish, for edits that are always accepted. Returns the
   *  solved document, or null if superseded. */
  const commitSketchEdit = async (mutated: Document, sketchId: string): Promise<Document | null> => {
    const seq = beginSketchEdit(mutated);
    const solved = await solveSketchIn(mutated, sketchId);
    return finishSketchEdit(seq, solved) ? solved : null;
  };

  // --- Dimensions follow their variables ------------------------------------
  // A dimension typed as an expression keeps that text beside its number (see
  // document/dimensionExpr.ts). When the variables move, those numbers are
  // stale: re-evaluate them, re-solve the sketches that actually changed, and
  // publish through `replaceDoc` — WITHOUT a new undo step, because this is the
  // variable edit's own consequence and undoing that edit restores the geometry
  // it had before. Runs for every sketch, open or not: a dimension in a closed
  // sketch has to follow its variable too, or the solid built on it won't.
  useEffect(() => {
    const scope = resolvedRef.current.scope;
    const ids = sketchesNeedingRelink(docRef.current.features, scope);
    if (ids.length === 0) return;
    let cancelled = false;
    void (async () => {
      const updates: { id: string; constraints: SketchConstraint[]; entities: SketchEntity[] }[] = [];
      for (const id of ids) {
        const sk = docRef.current.features.find((f) => f.id === id);
        if (sk?.type !== "sketch") continue;
        const constraints = relinkDimensions(sk.constraints, scope);
        if (!constraints) continue;
        try {
          const res = await solveSketch(sk.entities, constraints);
          updates.push({ id, constraints, entities: res.entities });
        } catch {
          // An intermediate the solver can't satisfy (a variable being retyped
          // through an impossible value) leaves that sketch as it was; the next
          // keystroke gets its own pass.
        }
      }
      if (cancelled || updates.length === 0) return;
      replaceDoc((prev) => {
        let next = prev;
        for (const u of updates) {
          // Written through the id, not the captured feature: the solve is async,
          // so anything else the user changed meanwhile survives (and a sketch
          // deleted in the meantime simply isn't found).
          next = setSketchEntities(setSketchConstraints(next, u.id, u.constraints), u.id, u.entities);
          next = applyDerivedToSketch(next, u.id, scope);
        }
        // The sketch-edit machinery builds each commit on this snapshot, so it
        // has to see the relink too — otherwise the next dimension edit would
        // rebuild from the pre-relink values and quietly undo it.
        sketchBaseDocRef.current = next;
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
    // Variables are the only thing that can move an expression-backed dimension;
    // `scope` is a pure function of them, and both are read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.variables]);

  // --- Live sketch dragging -------------------------------------------------
  // Every frame solves from a snapshot of the geometry taken when the drag began
  // (so repeated frames don't accumulate) with the grabbed points relocated to
  // their cursor targets. Only one solve runs at a time; the latest request waits
  // and supersedes any earlier pending one (coalescing fast pointer moves).
  const dragBaseRef = useRef<{
    sketchId: string;
    key: string;
    entities: SketchEntity[];
    constraints: SketchConstraint[];
  } | null>(null);
  const dragActiveRef = useRef(false);
  const dragBusyRef = useRef(false);
  const dragPendingRef = useRef<{ from: Vec2; to: Vec2 }[] | null>(null);
  const dragSeqRef = useRef(0);

  const pumpSketchDrag = async () => {
    dragBusyRef.current = true;
    try {
      // Drain to the latest pending frame — including the final one after the
      // pointer is released — so the committed geometry matches where the drag
      // actually ended, not one frame behind.
      while (dragPendingRef.current) {
        const points = dragPendingRef.current;
        dragPendingRef.current = null;
        const base = dragBaseRef.current;
        if (!base) break;
        const moved = moveSketchPoints(base.entities, points);
        // Pin the grabbed point(s) at the cursor so free neighbours follow them,
        // instead of the solver correcting the grabbed point back along a
        // constrained axis (which made e.g. a vertical line's free end only drag
        // vertically). If pinning over-constrains — a genuinely constrained vertex
        // dragged off its locus, which planegcs may reject by THROWING or by
        // flagging a conflict — fall back to an unpinned solve so the point still
        // slides as far as the constraints allow (never worse than no pin).
        const solveDrag = async (pin: boolean) =>
          solveSketch(moved, base.constraints, pin ? { lockedPoints: points.map((p) => p.to) } : {});
        let res: Awaited<ReturnType<typeof solveSketch>> | null = null;
        try {
          res = await solveDrag(true);
          if (res.hasConflicts) res = null; // pinning was infeasible → fall back
        } catch {
          /* pinning threw → fall back */
        }
        if (!res) {
          try {
            res = await solveDrag(false);
          } catch (err) {
            console.error("drag solve failed:", err);
            continue;
          }
        }
        // Coalesce every frame of one drag into a single undo step (the key is
        // unique per drag, so separate drags stay separate undo steps).
        setDoc((prev) => setSketchEntities(prev, base.sketchId, res.entities), base.key);
        setFullyConstrained(res.dof === 0 && !res.hasConflicts);
        setSolveConflict(res.hasConflicts);
      }
    } finally {
      dragBusyRef.current = false;
    }
  };

  const handleSketchDragMove = (points: { from: Vec2; to: Vec2 }[]) => {
    const sketchId = editingSketchId;
    if (!sketchId) return;
    // Snapshot the pre-drag geometry once, at the start of each drag; every frame
    // re-solves from this base so repeated frames don't accumulate.
    if (!dragActiveRef.current) {
      const sk = doc.features.find((f) => f.id === sketchId);
      if (sk?.type !== "sketch") return;
      dragBaseRef.current = {
        sketchId,
        key: `sketch-drag:${sketchId}:${++dragSeqRef.current}`,
        entities: sk.entities,
        constraints: sk.constraints,
      };
      dragActiveRef.current = true;
    }
    dragPendingRef.current = points;
    if (!dragBusyRef.current) void pumpSketchDrag();
  };

  // Mark the drag finished; the pump keeps the base alive until it has applied
  // the last queued frame, so the released position is the one that's committed.
  const handleSketchDragEnd = () => {
    dragActiveRef.current = false;
  };

  const screenOf = (uv: Vec2) => {
    const frame = frameOf(editingSketch!.plane, resolved.planeFrames);
    return viewApiRef.current?.worldToScreen(uvToWorld(frame, uv[0], uv[1])) ?? { x: 240, y: 120 };
  };

  // Offset: validate the current selection is a single chain and open the
  // session (anchored at the first edge's midpoint, with the right-of-travel
  // normal as the drag axis); otherwise flash the one-chain error.
  const beginOffset = () => {
    if (!editingSketch) return;
    const chain = detectSingleChain(selectedSketchEntities);
    if (!chain) {
      flashMsg("Can only offset a single chain at once.");
      setSketchToolState("select");
      return;
    }
    const e0 = chain[0];
    let anchor: Vec2;
    let normal: Vec2;
    if (e0.type === "line") {
      anchor = [(e0.a[0] + e0.b[0]) / 2, (e0.a[1] + e0.b[1]) / 2];
      const dx = e0.b[0] - e0.a[0],
        dy = e0.b[1] - e0.a[1],
        len = Math.hypot(dx, dy) || 1;
      normal = [dy / len, -dx / len]; // right of travel (positive offset side)
    } else if (e0.type === "arc") {
      const mid = (e0.start + e0.end) / 2;
      anchor = [e0.c[0] + e0.r * Math.cos(mid), e0.c[1] + e0.r * Math.sin(mid)];
      normal = [Math.cos(mid), Math.sin(mid)];
    } else {
      anchor = [e0.c[0] + e0.r, e0.c[1]];
      normal = [1, 0];
    }
    setOffsetSession({ chain, value: "5", anchor, normal });
    setSketchToolState("offset");
  };
  beginOffsetRef.current = beginOffset;

  const cancelOffset = () => {
    setOffsetSession(null);
    setSketchToolState("select");
  };

  const commitOffset = async () => {
    const sess = offsetSession;
    if (!sess || !editingSketch) return;
    let d = NaN;
    try {
      d = evaluateExpression(sess.value, resolved.scope);
    } catch {
      d = NaN;
    }
    // A non-numeric / unparseable distance: flag it and keep the box open so the
    // user can correct it (don't throw, don't silently discard the chain).
    if (!Number.isFinite(d)) {
      flashMsg("Enter a numeric offset distance.");
      return;
    }
    if (Math.abs(d) < 1e-9) {
      cancelOffset();
      return;
    }
    const allConstruction = sess.chain.every((e) => !!e.construction);
    // Commit as an associative DerivedOp (not a static snapshot): the offset
    // re-computes from its source chain whenever they move. solveSketchIn →
    // applyDerived seeds the output entities. `value` is kept as an expression.
    const op: DerivedOp = {
      id: genId(),
      kind: "offset",
      sourceIds: sess.chain.map((e) => e.id),
      distance: sess.value,
      ...(allConstruction ? { construction: true } : {}),
    };
    const sketchId = editingSketch.id;
    // Build on the last committed sketch, not this render's `doc` — see
    // sketchBaseDocRef: a drawn segment may still be solving.
    const next = addDerivedOp(sketchBaseDocRef.current, sketchId, op);
    setOffsetSession(null);
    setSketchToolState("select");
    void commitSketchEdit(next, sketchId);
  };

  // Re-edit a committed offset op's distance: write the new expression and
  // re-solve (which re-runs applyDerived, shifting the offset edges).
  const commitOffsetEdit = async () => {
    if (!offsetEdit || !editingSketch) return;
    const sketchId = editingSketch.id;
    const next = setDerivedOffsetDistance(sketchBaseDocRef.current, sketchId, offsetEdit.opId, offsetEdit.value);
    setOffsetEdit(null);
    void commitSketchEdit(next, sketchId);
  };

  const cancelMirror = () => {
    setMirrorSession(null);
    setSelection([]);
    setSketchToolState("select");
  };

  // Commit the sketch Mirror previews as real entities (mirroring the offset
  // commit path: add the new entities, then re-solve). The previews already
  // carry fresh ids from handlePick, so they commit as-is.
  const commitMirror = async () => {
    const sess = mirrorSession;
    if (!sess || !editingSketch) return;
    if (sess.previews.length === 0 || !sess.axisEntityId || sess.sourceIds.length === 0) {
      cancelMirror();
      return;
    }
    // Commit as an associative DerivedOp: the mirrored copies re-compute from
    // their sources + axis whenever they move (applyDerived runs on solve/regen).
    const op: DerivedOp = {
      id: genId(),
      kind: "mirror",
      axisId: sess.axisEntityId,
      sourceIds: sess.sourceIds,
    };
    const sketchId = editingSketch.id;
    const next = addDerivedOp(sketchBaseDocRef.current, sketchId, op);
    setMirrorSession(null);
    setSelection([]);
    setSketchToolState("select");
    void commitSketchEdit(next, sketchId);
  };
  commitMirrorRef.current = commitMirror;

  const cancelPattern = () => {
    setPatternSession(null);
    setSelection([]);
    setSketchToolState("select");
  };

  // Commit the sketch Pattern as an associative DerivedOp (the copies re-compute
  // from their sources whenever they move — applyDerived runs on solve/regen).
  // A raw-uv circular center first drops a construction point at that spot and
  // references it, so the center stays visible / draggable / dimensionable.
  const commitPattern = async () => {
    const sess = patternSession;
    if (!sess || !editingSketch) return;
    if (sess.sourceIds.length === 0 || (sess.kind === "circular" && !sess.center)) {
      cancelPattern();
      return;
    }
    // Validate the numeric fields like commitOffset: flag and keep the session
    // open so the user can correct them (don't throw, don't silently discard).
    if (resolvePatternCount(sess.count, resolved.scope) === null) {
      flashMsg("Enter an instance count of 2 or more.");
      return;
    }
    if (sess.kind === "linear") {
      let dx = NaN,
        dy = NaN;
      try {
        dx = evaluateExpression(sess.dx, resolved.scope);
        dy = evaluateExpression(sess.dy, resolved.scope);
      } catch {
        /* fall through to the finite check */
      }
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.hypot(dx, dy) < 1e-9) {
        flashMsg("Enter a non-zero numeric step.");
        return;
      }
    } else if (sess.mode === "angle") {
      let a = NaN;
      try {
        a = evaluateExpression(sess.angle, resolved.scope);
      } catch {
        /* as above */
      }
      if (!Number.isFinite(a) || Math.abs(a) < 1e-9) {
        flashMsg("Enter a non-zero numeric angle.");
        return;
      }
    }
    const sketchId = editingSketch.id;
    let next = sketchBaseDocRef.current;
    const opId = genId();
    let op: DerivedOp;
    if (sess.kind === "linear") {
      op = { id: opId, kind: "linearPattern", sourceIds: sess.sourceIds, count: sess.count, dx: sess.dx, dy: sess.dy };
    } else {
      let center = sess.center!;
      if (!("entity" in center) && !("origin" in center) && "at" in center) {
        const pid = genId();
        next = addSketchEntities(next, sketchId, [{ type: "point", id: pid, p: center.at, construction: true }]);
        center = { entity: pid, at: "c" };
      }
      op = {
        id: opId,
        kind: "circularPattern",
        sourceIds: sess.sourceIds,
        center,
        count: sess.count,
        angle: sess.mode === "full" ? "360" : sess.angle,
        symmetric: sess.mode === "angle" && sess.symmetric,
      };
    }
    next = addDerivedOp(next, sketchId, op);
    setPatternSession(null);
    setSelection([]);
    setSketchToolState("select");
    void commitSketchEdit(next, sketchId);
  };
  commitPatternRef.current = commitPattern;

  const cancelProject = () => {
    setProjectSession(null);
    setSketchToolState("select");
  };

  // Commit the Project/Convert previews as an associative `project` DerivedOp:
  // it stores the source edges/vertices (by persistent name) and re-projects them
  // after every kernel build (see the reproject effect), so projected geometry
  // tracks the source body. We seed the op's initial output entities from the
  // live previews (identical geometry, stable `${op.id}:${i}` ids) so there's no
  // flash and the first reproject finds them unchanged.
  const commitProject = async () => {
    const sess = projectSession;
    if (!sess || !editingSketch) return;
    if (sess.refs.length === 0) {
      cancelProject();
      return;
    }
    const sketchId = editingSketch.id;
    const op: DerivedOp = { id: genId(), kind: "project", refs: sess.refs };
    const seeded: SketchEntity[] = sess.previews.map((e, i) => ({
      ...e,
      id: `${op.id}:${i}`,
      derivedFrom: op.id,
    }));
    let next = addDerivedOp(sketchBaseDocRef.current, sketchId, op);
    next = addSketchEntities(next, sketchId, seeded);
    setProjectSession(null);
    setSketchToolState("select");
    void commitSketchEdit(next, sketchId);
  };
  commitProjectRef.current = commitProject;

  // Open the dimension input anchored next to the given entity: a line → length
  // (input next to its midpoint); a circle → whichever measure the "Dimension
  // circles as" setting names (diameter by default, the way a drawing calls out
  // a hole) and an arc → radius, which is the convention for arcs. `editId`/
  // `prefill` are supplied when reopening an existing constraint (its label hides
  // while the input is open, and the input shows the stored value); for a fresh
  // dimension the value is computed from the geometry. `kindOverride` reopens a
  // circular dimension as the kind it was STORED as — the setting is only ever
  // the default for a new one, so changing it never rewrites existing work.
  const openDimensionFor = (
    entity: Extract<SketchEntity, { type: "line" | "circle" | "arc" }>,
    editId?: string,
    prefill?: number,
    /** The expression the dimension was typed as, when it has one — shown in
     *  preference to its evaluation so editing keeps the link. */
    prefillExpr?: string,
    kindOverride?: "radius" | "diameter",
  ) => {
    if (!editingSketch) return;
    const circular = kindOverride ?? (entity.type === "circle" ? settings.circleDimension : "radius");
    const [uv, kind, measured]: [Vec2, "length" | "radius" | "diameter", number] =
      entity.type === "line"
        ? [
            [(entity.a[0] + entity.b[0]) / 2, (entity.a[1] + entity.b[1]) / 2],
            "length",
            Math.hypot(entity.b[0] - entity.a[0], entity.b[1] - entity.a[1]),
          ]
        : [entity.c, circular, circular === "diameter" ? entity.r * 2 : entity.r];
    const s = screenOf(uv);
    setDimPending(false);
    setSelection([{ kind: "sketchEntity", sketchId: editingSketch.id, entityId: entity.id }]);
    setDimInput({
      entityId: entity.id,
      kind,
      editId,
      value: prefillExpr ?? formatRounded3(prefill ?? measured),
      x: s.x,
      y: s.y,
    });
  };

  // Open the angle input between two lines, anchored between their midpoints.
  // Reopening shows the stored value (`prefill`); a fresh angle is computed from
  // the lines' current included angle (which may be the supplement of what a
  // later constraint settles on, so we never recompute over a stored value).
  const openAngleFor = (
    la: Extract<SketchEntity, { type: "line" }>,
    lb: Extract<SketchEntity, { type: "line" }>,
    editId?: string,
    prefill?: number,
    prefillExpr?: string,
  ) => {
    if (!editingSketch) return;
    const mid = (l: typeof la): Vec2 => [(l.a[0] + l.b[0]) / 2, (l.a[1] + l.b[1]) / 2];
    const angOf = (l: typeof la) => Math.atan2(l.b[1] - l.a[1], l.b[0] - l.a[0]);
    // The interior angle at the lines' shared vertex (vectors pointing away from
    // it) — the angle the user actually sees, not the supplement. Falls back to the
    // folded direction angle when the lines don't touch.
    const interiorDeg = (): number => {
      const k = (p: Vec2) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`;
      let shared: Vec2 | null = null;
      for (const p of [la.a, la.b]) for (const q of [lb.a, lb.b]) if (k(p) === k(q)) shared = p;
      if (!shared) {
        const phi = ((Math.abs(angOf(lb) - angOf(la)) * 180) / Math.PI) % 360;
        return phi > 180 ? 360 - phi : phi;
      }
      const away = (l: typeof la): Vec2 => (k(l.a) === k(shared!) ? l.b : l.a);
      const va = [away(la)[0] - shared[0], away(la)[1] - shared[1]];
      const vb = [away(lb)[0] - shared[0], away(lb)[1] - shared[1]];
      const dot = va[0] * vb[0] + va[1] * vb[1];
      const m = Math.hypot(va[0], va[1]) * Math.hypot(vb[0], vb[1]) || 1;
      return (Math.acos(clamp(dot / m, -1, 1)) * 180) / Math.PI;
    };
    const deg = prefill ?? interiorDeg();
    const ma = mid(la);
    const mb = mid(lb);
    const s = screenOf([(ma[0] + mb[0]) / 2, (ma[1] + mb[1]) / 2]);
    setDimPending(false);
    setDimInput({
      entityId: la.id,
      entityId2: lb.id,
      kind: "angle",
      editId,
      value: prefillExpr ?? formatRounded3(deg),
      x: s.x,
      y: s.y,
    });
  };

  // Open the linear-distance input for a pair of sides (point/line/rim each),
  // anchored at the midpoint of the dimension it would draw. `prefill` supplies
  // the stored value when reopening an existing dimension.
  const openDistanceFor = (a: DistanceRef, b: DistanceRef, editId?: string, prefill?: number, prefillExpr?: string) => {
    if (!editingSketch) return;
    const ra = resolveSide(a, editingSketch.entities);
    const rb = resolveSide(b, editingSketch.entities);
    if (!ra || !rb) return;
    const m = measureBetween(ra, rb);
    if (!m) return;
    const s = screenOf([(m.wa[0] + m.wb[0]) / 2, (m.wa[1] + m.wb[1]) / 2]);
    setDimPending(false);
    setDimInput({
      entityId: "",
      kind: "distance",
      refs: [a, b],
      editId,
      value: prefillExpr ?? formatRounded3(prefill ?? Math.abs(m.value)),
      x: s.x,
      y: s.y,
    });
  };

  // D (or the ↔ button): dimension the current selection — a single line/circle
  // (length/radius), a distance between two elements (point/line/rim, incl. two
  // PARALLEL lines), or two non-parallel lines (angle) — else arm "pick one to
  // dimension" mode (forcing the Select tool so clicks pick).
  const startDimension = () => {
    if (!editingSketch) return;
    if (dimEntity) return openDimensionFor(dimEntity);
    const pair = computeDistancePair();
    if (pair) return openDistanceFor(pair[0], pair[1]);
    if (twoSelectedLines) return openAngleFor(twoSelectedLines[0], twoSelectedLines[1]);
    setSketchTool("select");
    setDimPending(true);
  };
  startDimensionRef.current = startDimension;

  // Add one geometric (non-dimensional) constraint and re-solve. Like a
  // dimension, one the solver can't satisfy is rejected (not saved as a dead
  // constraint) and reported by `name` instead of silently freezing the
  // geometry; a redundant (already-implied) one is dropped.
  const commitConstraint = async (constraint: SketchConstraint, name: string) => {
    if (!editingSketch) return;
    const sketchId = editingSketch.id;
    // Build on the last committed sketch (a drawn segment may still be solving)
    // and claim the commit up front, so an edit made while the solve below runs
    // stacks on this constraint instead of overwriting it. A rejection hands the
    // claim back — see abandonSketchEdit.
    const previous = sketchBaseDocRef.current;
    const candidate = addSketchConstraints(previous, sketchId, [constraint]);
    const candidateSk = candidate.features.find((f) => f.id === sketchId);
    if (candidateSk?.type !== "sketch") return;
    const seq = beginSketchEdit(candidate);
    const wasDegenerate = degenerateLineIds(previous, sketchId);
    const reject = (msg: string) => {
      abandonSketchEdit(seq, previous);
      flashMsg(msg);
      setSelection([]);
    };
    const { doc: solved, res } = await runSolve(candidate, sketchId);
    // The solver threw: storing the constraint anyway would silently freeze the
    // sketch (saved but never enforced), so reject it like a failed solve.
    if (!res) {
      reject(`${name} couldn't be solved — not applied.`);
      return;
    }
    // A contradictory geometric constraint (e.g. forcing a horizontal and a
    // vertical line parallel) often isn't flagged as a formal conflict —
    // planegcs "satisfies" it by collapsing a line to zero length. So reject on
    // a conflict, a failed/invalid solve, OR a degenerate (near-zero) entity.
    // Only a line THIS constraint collapsed counts against it.
    const collapsed = [...degenerateLineIds(solved, sketchId)].some((id) => !wasDegenerate.has(id));
    if (res.hasConflicts || res.status >= 2 || collapsed) {
      const culprits = conflictNames(candidateSk.constraints, res, constraint.id);
      reject(
        culprits.length
          ? `${name} conflicts with ${culprits.join(" + ")} — not applied. Edit or remove that constraint (Constraints list) instead.`
          : `${name} conflicts with existing constraints — not applied. Edit or remove the conflicting one instead.`,
      );
      return;
    }
    if (await introducedRedundancy(candidateSk.entities, candidateSk.constraints, constraint.id, res)) {
      reject(`${name} is already implied by existing constraints — not added.`);
      return;
    }
    setFullyConstrained(res.dof === 0 && !res.hasConflicts);
    setSolveConflict(res.hasConflicts);
    finishSketchEdit(seq, solved);
    setSelection([]);
  };

  // Add a geometric constraint between two entities (no-op if an equivalent one
  // already exists, to avoid redundant piles).
  const addGeoConstraint = async (type: "parallel" | "perpendicular" | "equal" | "tangent", a: string, b: string) => {
    if (!editingSketch) return;
    const exists = editingSketch.constraints.some(
      (c) =>
        (c.type === "parallel" || c.type === "perpendicular" || c.type === "equal" || c.type === "tangent") &&
        c.type === type &&
        ((c.a === a && c.b === b) || (c.a === b && c.b === a)),
    );
    if (exists) return;
    const name = { parallel: "Parallel", perpendicular: "Perpendicular", equal: "Equal", tangent: "Tangent" }[type];
    await commitConstraint({ id: genId(), type, a, b }, name);
  };

  // Add a Horizontal/Vertical constraint to a single line (no-op if it already
  // has that exact constraint; the opposite one is caught by commitConstraint's
  // own conflict detection, same as any other contradictory pair).
  const addHVConstraint = async (type: "horizontal" | "vertical", entity: string) => {
    if (!editingSketch) return;
    const exists = editingSketch.constraints.some((c) => c.type === type && c.entity === entity);
    if (exists) return;
    const name = type === "horizontal" ? "Horizontal" : "Vertical";
    await commitConstraint({ id: genId(), type, entity }, name);
  };

  // Resolve a selected sketch point (uv) to a PointRef: an entity's named vertex
  // if one sits there, else the sketch origin.
  const pointRefAt = (uv: Vec2): PointRef | null => {
    if (!editingSketch) return null;
    const near = (p: Vec2) => Math.hypot(p[0] - uv[0], p[1] - uv[1]) < 1e-4;
    for (const e of editingSketch.entities) {
      if (e.type === "line") {
        if (near(e.a)) return { entity: e.id, at: "a" };
        if (near(e.b)) return { entity: e.id, at: "b" };
      } else if (e.type === "circle") {
        if (near(e.c)) return { entity: e.id, at: "c" };
      } else if (e.type === "arc") {
        if (near(e.c)) return { entity: e.id, at: "c" };
        // Arc endpoints ("a" = start angle, "b" = end angle).
        if (near([e.c[0] + e.r * Math.cos(e.start), e.c[1] + e.r * Math.sin(e.start)]))
          return { entity: e.id, at: "a" };
        if (near([e.c[0] + e.r * Math.cos(e.end), e.c[1] + e.r * Math.sin(e.end)])) return { entity: e.id, at: "b" };
      }
    }
    if (Math.hypot(uv[0], uv[1]) < 1e-4) return { origin: true };
    return null;
  };

  const samePointRef = (x: PointRef, y: PointRef): boolean => {
    if ("origin" in x || "origin" in y) return "origin" in x && "origin" in y;
    if ("fixed" in x || "fixed" in y)
      return "fixed" in x && "fixed" in y && x.fixed[0] === y.fixed[0] && x.fixed[1] === y.fixed[1];
    return x.entity === y.entity && x.at === y.at;
  };

  // Selected "points" available to a coincident / point-on-line constraint:
  //  • a sketch vertex (entity endpoint / centre, or the origin) → EDITABLE, the
  //    solver may move it.
  //  • a body/solid vertex → an EXTERNAL fixed reference, projected orthographically
  //    onto the active sketch plane. Immovable, so a coincidence pulls the sketch
  //    geometry onto it. This is what makes "sketch vertex ↔ solid face vertex"
  //    coincidence work: without it a solid vertex is ignored, leaving the
  //    button disabled or a lone sketch point silently anchored to the origin.
  const selectedPointRefs: { ref: PointRef; editable: boolean }[] = editingSketch
    ? selection.flatMap((s): { ref: PointRef; editable: boolean }[] => {
        if (s.kind === "sketchPoint" && s.sketchId === editingSketch.id) {
          const ref = pointRefAt(s.point);
          return ref ? [{ ref, editable: true }] : [];
        }
        if (s.kind === "vertex" && dimFrame) {
          return [{ ref: { fixed: worldToUv(dimFrame, s.point) }, editable: false }];
        }
        return [];
      })
    : [];

  // Resolve the current selection to a pair of distance sides for a linear
  // dimension: a selected point/centre/origin → a `point` side; a selected line →
  // a `line` side (perpendicular distance); a selected circle/arc → a `rim` side
  // (nearest boundary). Returns null unless exactly two sides resolve to a
  // non-degenerate measure — and, for two lines, only when they're PARALLEL (an
  // angle is the right dimension otherwise).
  const computeDistancePair = (): [DistanceRef, DistanceRef] | null => {
    if (!editingSketch) return null;
    const refs: DistanceRef[] = [];
    for (const p of selectedSketchPoints) {
      const pr = pointRefAt(p);
      if (!pr) return null; // a free point that isn't a vertex/centre/origin
      refs.push({ on: "point", ref: pr });
    }
    for (const e of selectedSketchEntities) {
      if (e.derivedFrom) return null; // derived geometry isn't constrainable
      if (e.type === "line") refs.push({ on: "line", entity: e.id });
      else if (e.type === "circle" || e.type === "arc") refs.push({ on: "rim", entity: e.id });
      else return null; // spline/point/text aren't dimensioned this way
    }
    if (refs.length !== 2) return null;
    const [a, b] = refs;
    if (a.on === "line" && b.on === "line") {
      const la = ent(a.entity);
      const lb = ent(b.entity);
      if (la?.type !== "line" || lb?.type !== "line") return null;
      const na = Math.hypot(la.b[0] - la.a[0], la.b[1] - la.a[1]);
      const nb = Math.hypot(lb.b[0] - lb.a[0], lb.b[1] - lb.a[1]);
      const cross = (la.b[0] - la.a[0]) * (lb.b[1] - lb.a[1]) - (la.b[1] - la.a[1]) * (lb.b[0] - lb.a[0]);
      if (na < 1e-9 || nb < 1e-9 || Math.abs(cross) / (na * nb) > 1e-3) return null; // not parallel → angle
    }
    const ra = resolveSide(a, editingSketch.entities);
    const rb = resolveSide(b, editingSketch.entities);
    if (!ra || !rb || !measureBetween(ra, rb)) return null; // degenerate (e.g. point on its own centre)
    return [a, b];
  };

  // Coincident, dispatched on the selection (see planCoincident):
  //  • one point + one edge → the point lies ON that edge: point-on-line for a
  //    line, point-on-circle for a circle/arc rim. Covers "square's edge +
  //    origin" (origin pulled onto it), "point + edge" (point attached), and
  //    "solid vertex + edge" (the edge moves onto the vertex).
  //  • two points → make them coincident — INCLUDING a sketch vertex + a solid
  //    face vertex (the sketch vertex snaps onto the solid's projected vertex).
  //  • one movable sketch vertex → anchor it to the origin.
  const addCoincident = async () => {
    const plan = planCoincident(selectedPointRefs, selectedCoincidentCurves);
    if (!plan) return;
    if (plan.kind === "pointOnLine") {
      const exists = editingSketch?.constraints.some(
        (c) => c.type === "pointOnLine" && c.line === plan.lineId && samePointRef(c.point, plan.point),
      );
      if (exists) return;
      await commitConstraint(
        { id: genId(), type: "pointOnLine", point: plan.point, line: plan.lineId },
        "Point on line",
      );
      return;
    }
    if (plan.kind === "pointOnCircle") {
      const exists = editingSketch?.constraints.some(
        (c) => c.type === "pointOnCircle" && c.circle === plan.circleId && samePointRef(c.point, plan.point),
      );
      if (exists) return;
      await commitConstraint(
        { id: genId(), type: "pointOnCircle", point: plan.point, circle: plan.circleId },
        "Point on circle",
      );
      return;
    }
    const a = plan.kind === "originAnchor" ? plan.point : plan.a;
    const b: PointRef = plan.kind === "originAnchor" ? { origin: true } : plan.b;
    if (samePointRef(a, b)) return;
    const exists = editingSketch?.constraints.some(
      (c) =>
        c.type === "coincident" &&
        ((samePointRef(c.a, a) && samePointRef(c.b, b)) || (samePointRef(c.a, b) && samePointRef(c.b, a))),
    );
    if (exists) return;
    await commitConstraint({ id: genId(), type: "coincident", a, b }, "Coincident");
  };

  // Construction (reference) geometry: with a sketch-entity selection, flip those
  // entities' construction flag; otherwise toggle the draw-mode for new entities.
  const toggleConstruction = () => {
    if (!editingSketch) return;
    if (selectedSketchEntities.length === 0) {
      setConstructionMode((m) => !m);
      return;
    }
    const ids = new Set(selectedSketchEntities.map((e) => e.id));
    const makeConstruction = selectedSketchEntities.some((e) => !e.construction);
    const entities = editingSketch.entities.map((e) => (ids.has(e.id) ? { ...e, construction: makeConstruction } : e));
    setDoc(setSketchEntities(doc, editingSketch.id, entities));
    // Keep the draw-mode button in sync with what the selection just became, so
    // the toolbar reflects the current construction state.
    setConstructionMode(makeConstruction);
  };

  // The seven geometric constraints, keyed for the grouped toolbar button: the
  // icon/kbd node, tooltip, whether the current selection makes it applicable,
  // and the action. `enabled` mirrors each constraint's own selection rule.
  const coincidentEnabled = coincidentIsEnabled(selectedPointRefs, selectedCoincidentCurves);
  // `icon` is the bare glyph (what the More flyout's icon column shows); `node`
  // is the toolbar button's content — the same glyph plus the "?" shortcut hint.
  const constraintDefs: Record<
    ConstraintKind,
    { icon: ReactNode; node: ReactNode; sc?: string; title: string; enabled: boolean; apply: () => void }
  > = {
    horizontal: {
      icon: <HorizontalIcon />,
      node: (
        <>
          <HorizontalIcon />
          {kbd(shortcutHint("sketch.horizontal"))}
        </>
      ),
      sc: shortcutHint("sketch.horizontal"),
      title: `Horizontal (${shortcutName("sketch.horizontal")}) — select a line`,
      enabled: !!oneSelectedLine,
      apply: () => oneSelectedLine && addHVConstraint("horizontal", oneSelectedLine.id),
    },
    vertical: {
      icon: <VerticalIcon />,
      node: (
        <>
          <VerticalIcon />
          {kbd(shortcutHint("sketch.vertical"))}
        </>
      ),
      sc: shortcutHint("sketch.vertical"),
      title: `Vertical (${shortcutName("sketch.vertical")}) — select a line`,
      enabled: !!oneSelectedLine,
      apply: () => oneSelectedLine && addHVConstraint("vertical", oneSelectedLine.id),
    },
    parallel: {
      icon: <ParallelIcon />,
      node: (
        <>
          <ParallelIcon />
          {kbd(shortcutHint("sketch.parallel"))}
        </>
      ),
      sc: shortcutHint("sketch.parallel"),
      title: `Parallel (${shortcutName("sketch.parallel")}) — select two lines`,
      enabled: !!twoSelectedLines,
      apply: () => twoSelectedLines && addGeoConstraint("parallel", twoSelectedLines[0].id, twoSelectedLines[1].id),
    },
    perpendicular: {
      icon: <>⊥</>,
      node: <>⊥{kbd(shortcutHint("sketch.perpendicular"))}</>,
      sc: shortcutHint("sketch.perpendicular"),
      title: `Perpendicular (${shortcutName("sketch.perpendicular")}) — select two lines`,
      enabled: !!twoSelectedLines,
      apply: () =>
        twoSelectedLines && addGeoConstraint("perpendicular", twoSelectedLines[0].id, twoSelectedLines[1].id),
    },
    equal: {
      icon: <>＝</>,
      node: <>＝{kbd(shortcutHint("sketch.equal"))}</>,
      sc: shortcutHint("sketch.equal"),
      title: `Equal (${shortcutName("sketch.equal")}) — select two lines (equal length) or two circles/arcs (equal radius)`,
      enabled: !!(twoSelectedLines || twoRadiusEntities),
      apply: () => {
        const pair = twoSelectedLines ?? twoRadiusEntities;
        if (pair) addGeoConstraint("equal", pair[0].id, pair[1].id);
      },
    },
    coincident: {
      icon: <>⌖</>,
      node: <>⌖</>,
      title:
        "Coincident — two points make them coincident (a sketch vertex snaps onto a solid/body vertex too); a point + an edge puts the point on that edge (a line, or a circle/arc's rim); one point anchors it to the origin",
      enabled: coincidentEnabled,
      apply: addCoincident,
    },
    tangent: {
      icon: <>◯⌐</>,
      node: <>◯⌐</>,
      title: "Tangent — select two curves (circle/arc) or a line and a curve",
      enabled: !!tangentPair,
      apply: () => tangentPair && addGeoConstraint("tangent", tangentPair[0].id, tangentPair[1].id),
    },
  };

  // Remove a single constraint (from the constraints list) and re-solve.
  const deleteConstraint = async (id: string) => {
    if (!editingSketch) return;
    const next = removeSketchConstraint(sketchBaseDocRef.current, editingSketch.id, id);
    await commitSketchEdit(next, editingSketch.id);
  };

  // Reopen the editor for an existing constraint (double-clicking its label).
  const editConstraint = (constraintId: string) => {
    if (!editingSketch) return;
    const c = editingSketch.constraints.find((x) => x.id === constraintId);
    if (!c) return;
    // Seeded with the EXPRESSION where there is one: reopening a dimension typed
    // as `w` should offer `w` to edit, not the 40 it currently works out to —
    // otherwise editing anything about it silently cuts the link.
    if (c.type === "distance" || c.type === "radius" || c.type === "diameter") {
      const e = ent(c.entity);
      if (e?.type === "line" || e?.type === "circle" || e?.type === "arc")
        openDimensionFor(e, c.id, c.value, c.expr, c.type === "diameter" ? "diameter" : "radius");
    } else if (c.type === "distanceBetween") {
      openDistanceFor(c.a, c.b, c.id, c.value, c.expr);
    } else if (c.type === "angle") {
      const la = ent(c.a);
      const lb = ent(c.b);
      if (la?.type === "line" && lb?.type === "line") openAngleFor(la, lb, c.id, c.value, c.expr);
    }
  };

  // Apply the entered value as a `distance` (line), `radius`/`diameter` (circle
  // or arc), or `angle` (line–line) constraint and immediately re-solve. Replaces
  // any prior dimension of the same kind on the same entity/pair.
  const applyDimension = async () => {
    if (!dimInput || !editingSketch) return;
    const sketchId = editingSketch.id;
    const { kind, entityId, entityId2 } = dimInput;
    // Evaluate against the variable scope so a number, expression, or variable
    // name all work. The number is what the solver takes; the TEXT is kept too
    // (below) when it names a variable, which is what keeps the dimension linked.
    let value = NaN;
    try {
      value = evaluateExpression(dimInput.value, resolved.scope);
    } catch {
      value = NaN;
    }
    setDimInput(null);
    // Angles accept 0–180; lengths/radii must be positive.
    if (!Number.isFinite(value) || (kind === "angle" ? value < 0 || value >= 180 : value <= 0)) return;

    const samePair = (a: string, b: string) =>
      (a === entityId && b === entityId2) || (a === entityId2 && b === entityId);
    // Order-independent equality of two distance sides / pairs, so re-dimensioning
    // the same two elements replaces the prior dimension instead of stacking.
    const sameSide = (x: DistanceRef, y: DistanceRef): boolean =>
      x.on !== y.on
        ? false
        : x.on === "point" && y.on === "point"
          ? samePointRef(x.ref, y.ref)
          : (x as { entity: string }).entity === (y as { entity: string }).entity;
    const samePairRefs = (p: [DistanceRef, DistanceRef], q: [DistanceRef, DistanceRef]) =>
      (sameSide(p[0], q[0]) && sameSide(p[1], q[1])) || (sameSide(p[0], q[1]) && sameSide(p[1], q[0]));
    // Filter the constraints of the LAST COMMITTED sketch, not this render's —
    // rebuilding the list from a stale copy would drop anything a still-solving
    // edit added (see sketchBaseDocRef).
    const previous = sketchBaseDocRef.current;
    const baseSk = previous.features.find((f) => f.id === sketchId);
    if (baseSk?.type !== "sketch") return;
    const kept = baseSk.constraints.filter((c) => {
      if (c.id === dimInput.editId) return false; // the one being edited is replaced
      if (kind === "distance")
        return !(c.type === "distanceBetween" && dimInput.refs != null && samePairRefs([c.a, c.b], dimInput.refs));
      if (kind === "angle") return !(c.type === "angle" && samePair(c.a, c.b));
      // A circle carries ONE size dimension: re-dimensioning it as Ø replaces
      // an existing R (and vice versa) rather than stacking two that fight.
      if (kind === "radius" || kind === "diameter")
        return !((c.type === "radius" || c.type === "diameter") && c.entity === entityId);
      return !(c.type === "distance" && c.entity === entityId);
    });
    // Keep the typed text when it names a variable, so the dimension can be
    // re-evaluated when that variable moves. A plainly-numeric dimension stores
    // nothing extra — it could never change.
    const expr = isVariableExpression(dimInput.value) ? { expr: dimInput.value.trim() } : {};
    const added: SketchConstraint =
      kind === "distance"
        ? { id: genId(), type: "distanceBetween", a: dimInput.refs![0], b: dimInput.refs![1], value, ...expr }
        : kind === "angle"
          ? { id: genId(), type: "angle", a: entityId, b: entityId2!, value, ...expr }
          : { id: genId(), type: kind === "length" ? "distance" : kind, entity: entityId, value, ...expr };
    const candidate = setSketchConstraints(previous, sketchId, [...kept, added]);
    const candidateSk = candidate.features.find((f) => f.id === sketchId);
    if (candidateSk?.type !== "sketch") return;
    // Claim the commit before solving so a concurrent edit stacks on this
    // dimension; a rejection below hands the claim back.
    const seq = beginSketchEdit(candidate);
    const wasDegenerate = degenerateLineIds(previous, sketchId);
    const reject = (msg: string) => {
      abandonSketchEdit(seq, previous);
      flashMsg(msg);
      setSelection([]);
    };
    const { doc: solved, res } = await runSolve(candidate, sketchId);
    // A dimension the solver can't satisfy would otherwise be saved as a dead
    // constraint that silently freezes (or wrecks) the geometry. Reject it and tell
    // the user — the sketch is left exactly as it was. As with geometric
    // constraints, an over-constraint shows as `hasConflicts`, but an impossible
    // one (e.g. a second right angle in a triangle) instead fails the solve or
    // collapses a line to zero length, so check those too. A solver THROW must
    // also reject: storing the dimension unsolved would show the new value on the
    // label while the geometry silently stays put.
    if (!res) {
      reject(`That ${kind} couldn't be solved — not applied.`);
      return;
    }
    // Only a line THIS constraint collapsed counts against it.
    const collapsed = [...degenerateLineIds(solved, sketchId)].some((id) => !wasDegenerate.has(id));
    if (res.hasConflicts || res.status >= 2 || collapsed) {
      const culprits = conflictNames(candidateSk.constraints, res, added.id);
      reject(
        culprits.length
          ? `That ${kind} conflicts with ${culprits.join(" + ")} — not applied. Edit or remove that constraint (Constraints list) instead.`
          : `That ${kind} can't be satisfied with the existing constraints — not applied. Edit or remove a conflicting one instead.`,
      );
      return;
    }
    // A dimension on an already-driven length (e.g. the opposite side of a
    // rectangle) solves "fine" but is dead weight: it changes nothing now and
    // makes every later edit of the coupled dimension conflict. Reject it.
    if (await introducedRedundancy(candidateSk.entities, candidateSk.constraints, added.id, res)) {
      reject(
        `That ${kind} is already driven by the existing constraints — not added. Edit the existing dimension instead.`,
      );
      return;
    }
    setFullyConstrained(res.dof === 0 && !res.hasConflicts);
    setSolveConflict(res.hasConflicts);
    finishSketchEdit(seq, solved);
    setSelection([]);
  };

  const errorCount =
    Object.keys(errors).length +
    Object.keys(resolved.variableErrors).length +
    Object.keys(resolved.variableNameErrors).length;
  // Human-readable breakdown of every current error, shown when hovering the
  // status badge (the count alone is a dead end otherwise). Feature errors are
  // labelled by feature name; variable errors by their key.
  const errorDetail = [
    ...Object.entries(errors).map(([id, msg]) => `${doc.features.find((f) => f.id === id)?.name ?? id}: ${msg}`),
    ...Object.entries(resolved.variableErrors).map(([k, msg]) => `Variable ${k}: ${msg}`),
    ...Object.entries(resolved.variableNameErrors).map(([k, msg]) => `Variable name ${k}: ${msg}`),
  ].join("\n");
  // The build progress card: gone once the document paints, or if the kernel
  // failed outright (nothing will paint).
  useEffect(() => {
    if (loadWatch && (paintSeq > loadWatch.atSeq || fatal)) {
      setLoadWatch(null);
      setRegenStep(null);
    }
  }, [loadWatch, paintSeq, fatal]);
  const buildProgressView = !loadWatch
    ? null
    : isAssembly
      ? assemblyProgress(
          [...new Set((assembly?.instances ?? []).map((i) => i.source.docId))].map((id) => {
            const s = asmSources.get(id);
            return {
              name: s && "name" in s ? s.name : undefined,
              ready: !!s && s.status !== "loading" && s.status !== "building",
            };
          }),
          regenStep,
          meshProgress,
        )
      : partProgress(regenStep, meshProgress);

  // How far a long rebuild has got, when the worker reports it. Kept beside the
  // spinner: the glyph says "working", this says "and how far".
  const meshPercent =
    busy && meshProgress ? Math.round((100 * meshProgress.done) / Math.max(1, meshProgress.total)) : null;
  // The sentence. Only the error states still SHOW it (see the chip below), but
  // it stays in the DOM either way — screen readers need it, and the E2E
  // harnesses poll this chip's text to know the app has settled.
  const status = fatal
    ? "kernel error"
    : busy
      ? meshPercent !== null
        ? `processing ${meshPercent}%…`
        : "processing…"
      : errorCount > 0
        ? `${errorCount} error${errorCount > 1 ? "s" : ""}`
        : "up to date";
  const statusClass = fatal || errorCount > 0 ? "err" : busy ? "busy" : "idle";
  const driveOwnsStatus =
    !!drive.config?.enabled && !!drive.config.connected && !!drive.snapshot && statusClass !== "err";

  const handleAdd = (kind: FeatureKind) => {
    const { doc: next, id } = addFeature(doc, kind);
    setDoc(next);
    selectFeature(id);
  };

  // Opens the Boolean dialog, auto-populating operands from whatever solids
  // are already selected (deduped, in selection order). Defaults to union; the
  // base/tools split (for subtract) is seeded from the same list.
  const openBooleanDialog = () => {
    const candidateIds = new Set(booleanCandidates.map((c) => c.id));
    const operandIds = [...new Set(selection.map(featureIdOf))].filter((id) => candidateIds.has(id));
    setBooleanDialog({
      op: "union",
      operandIds,
      base: operandIds[0] ?? null,
      tools: operandIds.slice(1),
      armed: null,
      offset: "",
      keepTools: false,
    });
  };

  // Switch op, converting the operand representation between the flat list
  // (union/intersect) and the base+tools split (subtract) so picks aren't lost.
  const setBooleanOp = (op: BooleanOp) => {
    setBooleanDialog((d) => {
      if (!d) return d;
      const flat = d.op === "subtract" ? [d.base, ...d.tools].filter((x): x is string => !!x) : d.operandIds;
      if (op === "subtract") {
        const base = flat[0] ?? null;
        return { ...d, op, base, tools: flat.slice(1), armed: base ? "tools" : "base" };
      }
      return { ...d, op, operandIds: flat, armed: null };
    });
  };

  // Valid operand list for the current boolean dialog, or null while incomplete.
  const booleanOperands = (d: NonNullable<typeof booleanDialog>): string[] | null =>
    d.op === "subtract"
      ? d.base && d.tools.length >= 1
        ? [d.base, ...d.tools]
        : null
      : d.operandIds.length >= 2
        ? d.operandIds
        : null;
  const booleanOffsetError = booleanDialog ? parseNumericField(booleanDialog.offset, resolved.scope).error : null;
  const booleanOpts = (d: NonNullable<typeof booleanDialog>) => ({ offset: d.offset, keepTools: d.keepTools });
  const closeBooleanDialog = () => {
    setBooleanDialog(null);
    cancelEdit();
  };
  closeDialogsRef.current = () => {
    // An in-place edit's snapshot is the OLD document's feature: drop it, not
    // restore it, so closing doesn't write into the new document.
    editSnapshotRef.current = null;
    if (planeDialog) closePlaneDialog();
    // Like the snapshot above: just closed, never restored into the new document.
    if (datumDialog) confirmDatumDialog();
    if (revolve.dialog) revolve.close();
    if (gear.dialog) gear.close();
    if (hole.dialog) hole.close();
    if (screw.dialog) screw.close();
    if (thread.dialog) thread.close();
    if (mirrorDialog) closeMirror();
    if (pattern.dialog) pattern.close();
    if (shell.dialog) shell.close();
    if (sweepDialog) closeSweep();
    if (loftDialog) closeLoft();
    if (extrudeDialog) closeExtrudeDialog();
    if (dressUp.dialog) dressUp.close();
    if (booleanDialog) closeBooleanDialog();
    if (transform.editId) transform.cancel();
    if (transform.arming) transform.cancelArming();
    setEditParamsId(null);
  };
  // Live-preview a boolean edit as operands/op change.
  useEffect(() => {
    const d = booleanDialog;
    if (!d?.editId) return;
    const operands = booleanOperands(d);
    if (!operands) return;
    if (parseNumericField(d.offset, resolved.scope).error) return;
    const opts = booleanOpts(d);
    if (!shouldLiveApply(JSON.stringify({ e: d.editId, op: d.op, operands, opts }))) return;
    setDoc((prev) => updateBoolean(prev, d.editId!, d.op, operands, opts), `edit:${d.editId}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booleanDialog]);
  const confirmBoolean = () => {
    if (!booleanDialog) return;
    const d = booleanDialog;
    const operands = booleanOperands(d);
    if (!operands || booleanOffsetError) return;
    if (d.editId) {
      setDoc(updateBoolean(doc, d.editId, d.op, operands, booleanOpts(d)));
      selectFeature(d.editId);
      commitEdit();
      closeBooleanDialog();
      return;
    }
    const { doc: next } = addBoolean(doc, d.op, operands, booleanOpts(d));
    setDoc(next);
    selectFeature(null);
    closeBooleanDialog();
  };

  // Re-open the Boolean dialog to edit an existing boolean in place. Seeds the op
  // + operands; clicking bodies re-picks operands exactly as at creation.
  const editBoolean = (id: string) => {
    const f = doc.features.find((x) => x.id === id);
    if (f?.type !== "boolean") return;
    beginEdit(f);
    selectFeature(id);
    setBooleanDialog({
      op: f.op,
      operandIds: f.operands,
      base: f.operands[0] ?? null,
      tools: f.operands.slice(1),
      armed: null,
      offset: f.offset ?? "",
      keepTools: !!f.keepTools,
      editId: id,
    });
  };

  // What the viewport should highlight while a creation dialog owns the click
  // stream. These dialogs keep their own pick lists (so an empty-space click
  // can't wipe them), which means those picks never enter `selection` — and
  // without this they'd be invisible in the viewport, the one place the user is
  // looking. An empty list falls back to the real selection: an edit dialog
  // opens holding nothing and still wants its feature lit up.
  // (Boolean is the exception: whole bodies, coloured by role — booleanHighlight.)
  const dialogPicks = useMemo((): Selection[] | null => {
    const region = (s: { sketchId: string; regionId: string }): Selection => ({
      kind: "sketchFace",
      sketchId: s.sketchId,
      regionId: s.regionId,
    });
    if (extrudeDialog?.picks.length) return extrudeDialog.picks;
    if (dressUp.dialog?.picks.length) return dressUp.dialog.picks;
    if (loftDialog?.sections.length) return loftDialog.sections.map(region);
    if (sweepDialog) {
      const out: Selection[] = [];
      if (sweepDialog.profile) out.push(region(sweepDialog.profile));
      if (sweepDialog.path) {
        out.push({ kind: "sketchEntity", sketchId: sweepDialog.path.sketchId, entityId: sweepDialog.path.entityId });
      }
      return out.length ? out : null;
    }
    if (mirrorDialog?.targetId) return [{ kind: "feature", id: mirrorDialog.targetId }];
    return null;
  }, [extrudeDialog, dressUp.dialog, loftDialog, sweepDialog, mirrorDialog]);

  // Per-operand viewport highlight while the dialog is open, keyed by what the
  // operation does to each body rather than by colour: union → every operand
  // KEPT; subtract → the base kept, the tools CUT (they are about to be taken
  // away, so they wear the same red as a Remove extrude's tool and a chamfer's
  // bevel); intersect → every operand GHOSTED, since the result is none of them
  // and the overlap has to read through. See Viewport's booleanHighlight.
  const booleanHighlight = useMemo(() => {
    const d = booleanDialog;
    const none = () => new Set<string>();
    if (!d) return null;
    if (d.op === "subtract") return { keep: new Set(d.base ? [d.base] : []), ghost: none(), cut: new Set(d.tools) };
    if (d.op === "intersect") return { keep: none(), ghost: new Set(d.operandIds), cut: none() };
    return { keep: new Set(d.operandIds), ghost: none(), cut: none() };
  }, [booleanDialog]);

  /** Delete a part: the feature that made it, when that's all it made; one
   *  part of several (a screw of a Screw feature's, a pattern's copy) with a
   *  Delete part step in the timeline, which leaves the feature and anything
   *  built on it in between as they are. */
  const deletePartOrFeature = (d: Document, partOrFeatureId: string): Document => {
    const fid = featureIdOfPart(partOrFeatureId);
    const several =
      partIds.filter((p) => featureIdOfPart(p) === fid).length > 1 ||
      partOrFeatureId !== fid ||
      d.features.some((f) => f.type === "deletePart" && f.partIds.some((p) => featureIdOfPart(p) === fid));
    return several && d.features.some((f) => f.id === fid) ? deletePart(d, partOrFeatureId).doc : removeFeature(d, fid);
  };
  /** `whole`: the timeline's ✕ — the feature and every part it made, whatever
   *  Delete part steps followed it. The Parts panel's ✕ deletes the part. */
  const handleDelete = (partOrFeatureId: string, whole = false) => {
    const id = featureIdOfPart(partOrFeatureId);
    setDoc(whole ? removeFeature(doc, id) : deletePartOrFeature(doc, partOrFeatureId));
    setSelection((prev) => prev.filter((s) => featureIdOf(s) !== partOrFeatureId));
    if (editingSketchId === id) setEditingSketchId(null);
  };

  // Appearance is written per PART: the feature's own fields for its first body,
  // `doc.parts` for the 2nd/3rd (see document/parts.ts). Same for the name.
  const handleSolidColor = (id: string, color: number) => {
    setDoc(setPartAppearance(doc, id, { color }), `color:${id}`);
    setSelection([]); // deselect so the new color isn't masked by the highlight
  };

  const handleSolidOpacity = (id: string, opacity: number) =>
    setDoc(setPartAppearance(doc, id, { opacity }), `opacity:${id}`);

  // Hiding is a view toggle, so a viewer may: through `replace`, which the
  // viewer's lock lets through (no undo step, and only its throwaway copy).
  const handleSolidHidden = (id: string, hidden: boolean) =>
    (READ_ONLY ? replaceDoc : setDoc)(setPartAppearance(doc, id, { hidden }));

  /** Rename from the Parts panel. A sub-part's name is its own; the first part
   *  renames the feature, which is what the timeline row shows too. */
  const handleSolidRename = (id: string, name: string) => setDoc(setPartAppearance(doc, id, { name }), `rename:${id}`);

  const exportSolid = (id: string, format: "step" | "stl") => {
    const kernel = kernelRef.current;
    // `id` is a result-body id (a rendered mesh). The worker replays the feature
    // list and exports that body from the running model.
    if (!kernel || !rawMeshes.some((m) => m.id === id)) {
      setFatal("Can't export: this solid has no resolved geometry right now.");
      return;
    }
    const name = partAppearance(doc, id, DEFAULT_SOLID_COLOR).name;
    kernel
      .exportBody(resolved.features, id, format)
      .then((blob) => downloadBlob(blob, `${safeFilename(name)}.${format}`))
      .catch((err) => setFatal(String(err?.message ?? err)));
  };

  const handleExportStep = (id: string) => exportSolid(id, "step");
  const handleExportStl = (id: string) => exportSolid(id, "stl");

  // Import a local STEP file as a new part (the kernel parses it on regen).
  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // reset so the same file can be re-imported
    if (!file) return;
    const text = await file.text();
    const base = file.name.replace(/\.(step|stp)$/i, "");
    const { doc: next } = addImport(doc, text, base);
    setDoc(next);
    selectFeature(null); // leave the import deselected — it's usually reference context
  };

  // DXF import: parse into native sketch geometry (unlike STEP, which stays an
  // opaque body). Picking the file opens a placement dialog to choose the plane
  // and unit scale; the sketch is created on confirm.
  const handleDxfFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const text = await file.text();
    let preview = { total: 0, skipped: 0 };
    try {
      const res = parseDxfToEntities(text); // scale-independent counts for preview
      preview = {
        total: res.entities.length,
        skipped: Object.values(res.skipped).reduce((a, b) => a + b, 0),
      };
    } catch {
      flashMsg("Couldn't read that DXF file.");
      return;
    }
    setDxfDialog({
      fileName: file.name,
      text,
      planeKey: "datum:plane-top",
      unitsKey: guessDxfUnits(text) ?? "mm", // preselect from the $INSUNITS header
      preview,
    });
  };

  const confirmDxfImport = () => {
    if (!dxfDialog) return;
    const { entities, skipped } = parseDxfToEntities(dxfDialog.text, { scale: dxfScaleOf(dxfDialog.unitsKey) });
    if (entities.length === 0) {
      flashMsg("No importable geometry found in that DXF.");
      setDxfDialog(null);
      return;
    }
    const ref = planeKeyToRef(dxfDialog.planeKey);
    const { doc: withSketch, id } = addSketch(doc, ref);
    const next = addSketchEntities(withSketch, id, entities);
    setDoc(next);
    selectFeature(id);
    setEditingSketchId(id);
    setSketchTool("select");
    setFullyConstrained(false);
    // Frame the imported geometry, not the plane origin — a DXF's own coordinates
    // often sit far from (0,0), so aiming at the origin leaves the sketch
    // off-screen (the "imported but nothing visible" report).
    const frame = frameOf(ref, resolved.planeFrames);
    const bounds = sketchEntitiesBounds(entities);
    if (bounds) viewApiRef.current?.frameSketchBounds(frame, bounds.min, bounds.max);
    else viewApiRef.current?.lookAtFrame(frame);
    const skippedCount = Object.values(skipped).reduce((a, b) => a + b, 0);
    const skipMsg = skippedCount ? ` (skipped ${skippedCount} unsupported: ${Object.keys(skipped).join(", ")})` : "";
    flashMsg(`Imported ${entities.length} entities from ${dxfDialog.fileName}${skipMsg}.`);
    setDxfDialog(null);
  };

  // Delete key from the viewport: whole bodies/sketches (feature, face, edge,
  // vertex picks) are removed entirely; sketchEntity picks remove just that
  // line/curve. Bare sketchPoint/sketchFace picks have no deletion target.
  const handleDeleteSelection = () => {
    const featureIds = new Set<string>();
    /** Picked as features (a timeline row), not as one of their parts. */
    const whole = new Set(selection.flatMap((s) => (s.kind === "feature" && s.whole ? [s.id] : [])));
    const entityRefs: { sketchId: string; entityId: string }[] = [];
    for (const s of selection) {
      if (s.kind === "feature" || s.kind === "face" || s.kind === "edge" || s.kind === "vertex") {
        featureIds.add(featureIdOf(s));
      } else if (s.kind === "sketchEntity") {
        entityRefs.push({ sketchId: s.sketchId, entityId: s.entityId });
      }
    }
    // Entering sketch edit selects the sketch feature (for the timeline/param
    // highlight), and edge/vertex picks then accumulate on top. While editing,
    // Delete must act on the picked geometry — never wipe the whole sketch out
    // from under the editor. To delete the sketch itself, finish editing first
    // (or use the timeline ✕).
    if (editingSketchId) featureIds.delete(editingSketchId);
    let next = doc;
    for (const { sketchId, entityId } of entityRefs) {
      if (featureIds.has(sketchId)) continue; // whole sketch is already going away
      next = removeSketchEntity(next, sketchId, entityId);
    }
    for (const id of featureIds) {
      // A body picked in the viewport is one PART of its feature.
      next = partIds.includes(id) && !whole.has(id) ? deletePartOrFeature(next, id) : removeFeature(next, id);
    }
    if (next === doc) return;
    setDoc(next);
    setSelection([]);
    if (editingSketchId && featureIds.has(editingSketchId)) setEditingSketchId(null);
    if (entityRefs.length > 0) setFullyConstrained(false);
  };

  // The sketch toolbar as slots: <OverflowColumn> shows as many as fit down the
  // window and moves the rest into its "⋯" flyout. Each slot carries the rows
  // the flyout lists for it — a separator carries none, so it simply drops out
  // when there's no room.
  const sketchToolRow = (tool: SketchTool, extra?: Partial<ToolbarRow>): ToolbarRow => {
    const t = sketchToolMeta(tool);
    return {
      id: `tool:${tool}`,
      itemId: `tool:${tool}`,
      icon: t.label,
      label: t.name,
      shortcut: t.sc,
      title: t.title,
      disabled: false,
      keywords: [],
      onSelect: () => setSketchTool(tool),
      ...extra,
    };
  };
  const sketchSlots: ColumnSlot[] = !editingSketch
    ? []
    : [
        ...SKETCH_LAYOUT.map((slot): ColumnSlot => {
          if (slot.kind === "tool") {
            const t = sketchToolMeta(slot.tool);
            // Offset needs a selected chain of edges — grey it out when
            // nothing is selected.
            const disabled = slot.tool === "offset" && selectedSketchEntities.length === 0;
            return {
              id: `tool:${t.tool}`,
              rows: [sketchToolRow(slot.tool, { disabled })],
              node: (
                <button
                  className={sketchTool === t.tool ? "active" : ""}
                  title={t.title}
                  disabled={disabled}
                  onClick={() => setSketchTool(t.tool)}
                >
                  {t.label}
                  {kbd(t.sc)}
                </button>
              ),
            };
          }
          const g = SKETCH_GROUPS[slot.group];
          const variant =
            slot.group === "circle"
              ? circleVariant
              : slot.group === "rect"
                ? rectVariant
                : slot.group === "trim"
                  ? trimVariant
                  : patternVariant;
          const groupActive = (g.variants as readonly SketchTool[]).includes(sketchTool);
          const expanded = expandedSketchGroup === slot.group;
          const vm = sketchToolMeta(variant);
          return {
            id: `group:${slot.group}`,
            // Both variants are searchable in their own right ("3 points", "center").
            rows: g.variants.map((tv) =>
              sketchToolRow(tv, {
                id: `group:${slot.group}/${tv}`,
                label: `${g.name} ▸ ${SKETCH_VARIANT_NAME[tv] ?? sketchToolMeta(tv).name}`,
              }),
            ),
            node: (
              <div className="sketch-group">
                {/* Primary applies the last-used variant; ▸ opens the vertical
                flyout of variants (to the right of the toolbar). */}
                <button
                  className={"sketch-group-primary" + (groupActive ? " active" : "")}
                  title={vm.title}
                  onClick={() => setSketchTool(variant)}
                >
                  {vm.label}
                  {kbd(vm.sc)}
                </button>
                <button
                  className={"sketch-group-arrow" + (expanded ? " expanded" : "")}
                  title={g.title}
                  aria-expanded={expanded}
                  onClick={() => setExpandedSketchGroup(expanded ? null : slot.group)}
                >
                  ▸
                </button>
                {expanded && (
                  <div className="sketch-flyout">
                    {g.variants.map((tv) => {
                      const t = sketchToolMeta(tv);
                      return (
                        <button
                          key={tv}
                          className={sketchTool === tv ? "active" : ""}
                          title={t.title}
                          onClick={() => setSketchTool(tv)}
                        >
                          <span className="cf-icon">{t.label}</span>
                          <span className="cf-name">
                            {SKETCH_VARIANT_NAME[tv] ?? t.title}
                            {kbd(t.sc)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ),
          };
        }),
        {
          id: "dimension",
          rows: [
            {
              id: "dimension",
              itemId: "dimension",
              icon: "↔",
              label: "Dimension",
              shortcut: shortcutHint("sketch.dimension"),
              title: DIMENSION_TITLE,
              disabled: false,
              keywords: ["length", "radius", "angle", "distance"],
              onSelect: () => startDimension(),
            },
          ],
          node: (
            <button title={DIMENSION_TITLE} className={dimPending ? "active" : ""} onClick={startDimension}>
              ↔{kbd(shortcutHint("sketch.dimension"))}
            </button>
          ),
        },
        { id: "sep1", rows: [], node: <div className="sketch-toolbar-sep" /> },
        {
          id: "constraints",
          rows: CONSTRAINT_ORDER.map((k) => ({
            id: `constraint:${k}`,
            itemId: "constraints",
            icon: constraintDefs[k].icon,
            label: CONSTRAINT_NAME[k],
            shortcut: constraintDefs[k].sc,
            title: constraintDefs[k].title,
            disabled: !constraintDefs[k].enabled,
            keywords: ["constraint"],
            onSelect: () => {
              setConstraintChoice(k);
              constraintDefs[k].apply();
            },
          })),
          node: (
            /* All seven geometric constraints behind one button: the primary
           applies the last-used one; ▸ opens a vertical flyout (to the
           right of the toolbar) of every choice. Disabled choices show
           what selection they need via their tooltip. */
            <div className="constraint-group">
              <button
                className="constraint-primary"
                title={constraintDefs[constraintChoice].title}
                disabled={!constraintDefs[constraintChoice].enabled}
                onClick={() => constraintDefs[constraintChoice].apply()}
              >
                {constraintDefs[constraintChoice].node}
              </button>
              <button
                className={"constraint-arrow" + (constraintFlyoutOpen ? " expanded" : "")}
                title="More constraints"
                aria-expanded={constraintFlyoutOpen}
                onClick={() => setConstraintFlyoutOpen((v) => !v)}
              >
                ▸
              </button>
              {constraintFlyoutOpen && (
                <div className="constraint-flyout">
                  {CONSTRAINT_ORDER.map((k) => {
                    const d = constraintDefs[k];
                    return (
                      <button
                        key={k}
                        className={k === constraintChoice ? "active" : ""}
                        title={d.title}
                        disabled={!d.enabled}
                        onClick={() => {
                          setConstraintChoice(k);
                          setConstraintFlyoutOpen(false);
                          d.apply();
                        }}
                      >
                        <span className="cf-icon">{d.node}</span>
                        <span className="cf-name">{CONSTRAINT_NAME[k]}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ),
        },
        { id: "sep2", rows: [], node: <div className="sketch-toolbar-sep" /> },
        {
          id: "construction",
          rows: [
            {
              id: "construction",
              itemId: "construction",
              icon: <ConstructionIcon />,
              label: "Construction",
              shortcut: shortcutHint("sketch.construction"),
              title: `Construction (${shortcutName("sketch.construction")}): reference geometry — toggle the draw mode, or convert the selection`,
              disabled: false,
              keywords: ["reference", "guide"],
              onSelect: () => toggleConstruction(),
            },
          ],
          node: (
            <button
              title={
                selectedSketchEntities.length > 0
                  ? `Construction (${shortcutName("sketch.construction")}): toggle construction (reference) geometry on the selection`
                  : `Construction (${shortcutName("sketch.construction")}): draw reference geometry (toggle)`
              }
              className={constructionMode ? "active" : ""}
              onClick={toggleConstruction}
            >
              <ConstructionIcon />
              {kbd(shortcutHint("sketch.construction"))}
            </button>
          ),
        },
      ];

  // The modeling toolbar as data: <OverflowToolbar> renders as many of these as
  // fit and collapses the rest into its searchable "More ▾" flyout. `keywords`
  // are the search-only synonyms (they never show in the UI).
  // An open assembly's toolbar: Insert, then a button per mate type (each opens
  // the Mate dialog on that type, or switches the open one).
  const assemblyTools: ToolbarItem[] = [
    {
      id: "insert",
      // ＋ as the Instances list's "＋ Insert", so the two read as one action.
      icon: "＋",
      label: "Insert",
      shortcut: shortcutHint("asm.insert"),
      title: `Insert (${shortcutName("asm.insert")}): place parts from a part document`,
      keywords: ["add", "part", "instance", "place"],
      disabled: mates.sessionOpen,
      onSelect: () => setInsertOpen(true),
    },
    ...MATE_TYPES.map((t): ToolbarItem => ({
      id: `mate-${t.type}`,
      icon: <MateIcon type={t.type} />,
      label: t.label,
      shortcut: shortcutHint(t.key),
      title: `${t.label} mate (${shortcutName(t.key)}): ${t.title}`,
      keywords: ["mate", "joint", "constraint"],
      disabled: !canMate,
      onSelect: () => openMateDialog(t.type),
    })),
    {
      id: "interference",
      icon: <InterferenceIcon />,
      label: "Interference",
      title:
        "Interference: find the parts that overlap, and by how much — the selected parts against the rest, or all of them",
      keywords: ["clash", "collision", "overlap", "intersect", "check"],
      disabled: !assembly?.instances.length,
      onSelect: openInterference,
    },
  ];

  const modelTools: ToolbarItem[] = [
    {
      id: "sketch",
      icon: <SketchIcon />,
      label: "Sketch",
      shortcut: shortcutHint("model.sketch"),
      title: `Sketch (${shortcutName("model.sketch")}): start a sketch — pick a plane or face`,
      keywords: ["draw", "2d", "profile"],
      disabled: toolsLocked,
      onSelect: () => {
        setPickPurpose("sketch");
        setPicking(true);
      },
    },
    {
      id: "body",
      icon: <BodyIcon />,
      label: "Body",
      shortcut: shortcutHint("model.newBody"),
      title: `New Body (${shortcutName("model.newBody")}): create a new solid body`,
      keywords: ["new", "primitive", "solid"],
      disabled: toolsLocked,
      onSelect: () => setNewSolidOpen((o) => !o),
      choices: FEATURE_KINDS.map((kind) => ({
        id: kind,
        label: FEATURE_DEFS[kind].label,
        icon: PRIMITIVE_ICONS[kind],
        onSelect: () => handleAdd(kind),
      })),
      choicesOpen: newSolidOpen,
      onChoicesOpenChange: setNewSolidOpen,
    },
    {
      id: "plane",
      icon: <PlaneIcon />,
      label: "Plane",
      shortcut: shortcutHint("model.plane"),
      title: `Plane (${shortcutName("model.plane")}): create a reference plane (offset, midplane, at-angle, or through 3 points)`,
      keywords: ["datum", "reference", "offset", "midplane"],
      disabled: toolsLocked,
      onSelect: openPlaneDialog,
    },
    {
      id: "extrude",
      icon: <ExtrudeIcon />,
      label: "Extrude",
      shortcut: shortcutHint("model.extrude"),
      title: `Extrude (${shortcutName("model.extrude")}): pull sketch regions and/or planar faces into a solid — pick them in the dialog`,
      keywords: ["pad", "boss", "pocket", "cut", "hole"],
      disabled: toolsLocked,
      onSelect: openExtrudeDialog,
    },
    {
      id: "revolve",
      icon: <RevolveIcon />,
      label: "Revolve",
      shortcut: shortcutHint("model.revolve"),
      title: `Revolve (${shortcutName("model.revolve")}): select a profile (sketch region or planar face) + an axis (edge or plane) in the dialog`,
      keywords: ["lathe", "turn", "axis"],
      disabled: toolsLocked,
      onSelect: openRevolve,
    },
    {
      id: "sweep",
      icon: <SweepIcon />,
      label: "Sweep",
      shortcut: shortcutHint("model.sweep"),
      title: `Sweep (${shortcutName("model.sweep")}): sweep a sketch region along a path — pick the profile and the path in the dialog`,
      keywords: ["path", "rail"],
      disabled: toolsLocked,
      onSelect: openSweep,
    },
    {
      id: "loft",
      icon: <LoftIcon />,
      label: "Loft",
      shortcut: shortcutHint("model.loft"),
      title: `Loft (${shortcutName("model.loft")}): blend through 2+ sketch regions — pick the sections in the dialog`,
      keywords: ["blend", "sections"],
      disabled: toolsLocked,
      onSelect: openLoft,
    },
    {
      id: "chamfer",
      icon: <ChamferIcon />,
      label: "Chamfer",
      shortcut: shortcutHint("model.chamfer"),
      title: `Chamfer (${shortcutName("model.chamfer")}): bevel body edges or faces — pick them in the dialog`,
      keywords: ["bevel", "edge", "face"],
      disabled: toolsLocked,
      onSelect: () => openDressUp("chamfer"),
    },
    {
      id: "fillet",
      icon: <FilletIcon />,
      label: "Fillet",
      shortcut: shortcutHint("model.fillet"),
      title: `Fillet (${shortcutName("model.fillet")}): round body edges or faces — pick them in the dialog`,
      keywords: ["round", "radius", "edge", "face"],
      disabled: toolsLocked,
      onSelect: () => openDressUp("fillet"),
    },
    {
      id: "shell",
      icon: <ShellIcon />,
      label: "Shell",
      shortcut: shortcutHint("model.shell"),
      title: `Shell (${shortcutName("model.shell")}): hollow a body — select it in the dialog; sealed by default, open faces from there too`,
      keywords: ["hollow", "thickness", "wall", "enclosure", "thicken"],
      disabled: toolsLocked,
      onSelect: openShell,
    },
    {
      id: "boolean",
      icon: <BooleanIcon />,
      label: "Boolean",
      shortcut: shortcutHint("model.boolean"),
      title: `Boolean (${shortcutName("model.boolean")}): union / subtract / intersect — pick the parts in the dialog`,
      keywords: ["union", "subtract", "intersect", "combine", "cut"],
      disabled: toolsLocked,
      onSelect: openBooleanDialog,
    },
    {
      id: "transform",
      icon: <TransformIcon />,
      label: "Transform",
      shortcut: shortcutHint("model.transform"),
      title: `Transform (${shortcutName("model.transform")}): move / rotate / scale a body — pick one first, or arm and click it in the viewport`,
      disabled: toolsLocked,
      // The button itself opens the gizmo on Move — its natural default — so it
      // stays a plain one-click action (choicesSearchOnly). The modes exist as
      // their own rows in the "/" flyout, where "rotate" or "resize" should land
      // you straight in the right tab rather than on a generic "Transform".
      onSelect: () => openTransform(),
      choicesSearchOnly: true,
      choices: [
        {
          id: "move",
          label: "Move",
          keywords: ["translate", "position"],
          title: "Move (Transform): move a body",
          onSelect: () => openTransform("translate"),
        },
        {
          id: "rotate",
          label: "Rotate",
          keywords: ["spin", "orient"],
          title: "Rotate (Transform): rotate a body about an axis",
          onSelect: () => openTransform("rotate"),
        },
        {
          id: "scale",
          label: "Scale",
          keywords: ["resize", "size"],
          title: "Scale (Transform): scale a body uniformly",
          onSelect: () => openTransform("scale"),
        },
      ],
    },
    {
      id: "mirror",
      icon: <MirrorIcon />,
      label: "Mirror",
      shortcut: shortcutHint("model.mirror"),
      title: `Mirror (${shortcutName("model.mirror")}): arm a body, then mirror it across a datum, a reference plane, or a body face`,
      keywords: ["reflect", "symmetry"],
      disabled: toolsLocked,
      onSelect: openMirror,
    },
    {
      id: "pattern",
      icon: <PatternIcon />,
      label: "Pattern",
      shortcut: shortcutHint("model.pattern"),
      title: `Pattern (${shortcutName("model.pattern")}): arm a body, then a linear run/grid or a circular ring`,
      keywords: ["array", "linear", "circular", "grid", "repeat"],
      disabled: toolsLocked,
      onSelect: openPattern,
    },
    {
      id: "gear",
      icon: <GearIcon />,
      label: "Gear",
      shortcut: shortcutHint("model.gear"),
      title: `Gear (${shortcutName("model.gear")}): a parametric involute spur or ring gear on a plane — set teeth, size and bore in the dialog`,
      keywords: ["spur", "involute", "teeth", "cog", "ring", "internal", "module"],
      disabled: toolsLocked,
      onSelect: openGear,
    },
    {
      id: "hole",
      icon: <HoleIcon />,
      label: "Hole",
      shortcut: shortcutHint("model.hole"),
      title: `Hole (${shortcutName("model.hole")}): drill simple, counterbored, countersunk or tapped holes at a sketch's points — metric sizes and fits built in`,
      keywords: ["drill", "counterbore", "countersink", "tapped", "thread", "bolt", "screw", "clearance", "tap"],
      disabled: toolsLocked,
      onSelect: openHole,
    },
    {
      id: "screw",
      icon: <ScrewIcon />,
      label: "Screw",
      shortcut: shortcutHint("model.screw"),
      title: `Screw (${shortcutName("model.screw")}): metric socket, button, countersunk or hex screws — one in every hole of a Hole feature, or on a plane`,
      keywords: ["bolt", "fastener", "socket", "cap", "hex", "countersunk", "button", "metric", "iso"],
      disabled: toolsLocked,
      onSelect: openScrew,
    },
    {
      id: "thread",
      icon: <ThreadIcon />,
      label: "Thread",
      shortcut: shortcutHint("model.thread"),
      title: `Thread (${shortcutName("model.thread")}): cut a custom thread on a cylindrical face or a hole's wall — any diameter and pitch, printable 45°, ISO or trapezoid`,
      keywords: [
        "helix",
        "printable",
        "3d print",
        "lid",
        "jar",
        "nut",
        "rod",
        "stud",
        "lead screw",
        "trapezoid",
        "acme",
      ],
      disabled: toolsLocked,
      onSelect: openThread,
    },
  ];

  /** Records that a tool was used, from the bar, its menu, the search flyout or
   *  the keyboard, so its grouped split button shows it on the face next time. */
  const noteToolUsed = (toolId: string) => {
    const slot = TOOL_SPLIT[toolId];
    if (!slot || settings.toolbarFaces[slot] === toolId) return;
    updateSettings((s) => ({ toolbarFaces: { ...s.toolbarFaces, [slot]: toolId } }));
  };

  // The grouped layout (Settings → Toolbar layout): the same tools, regrouped.
  // Gear and Screw make new bodies, so they join Body's menu; the rest share
  // split buttons whose face is the tool used last. Every tool keeps its own
  // shortcut, tooltip and search row.
  const modelTool = (id: string): ToolbarItem => {
    const t = modelTools.find((m) => m.id === id);
    if (!t) throw new Error(`no model tool ${id}`);
    return t;
  };
  const asChoice = (t: ToolbarItem, section: string): ToolbarChoice => ({
    id: t.id,
    label: t.label,
    icon: t.icon,
    shortcut: t.shortcut,
    title: t.title,
    keywords: t.keywords,
    disabled: t.disabled,
    section,
    onSelect: t.onSelect,
  });
  const splitButton = (id: keyof typeof SPLIT_TOOLS, group: string): ToolbarItem => {
    const variants = SPLIT_TOOLS[id].map(modelTool);
    return {
      id,
      group,
      icon: null,
      label: variants[0].label,
      title: variants.map((v) => v.label).join(", "),
      onSelect: variants[0].onSelect,
      variants,
      faceId: settings.toolbarFaces[id],
      onVariantUsed: noteToolUsed,
    };
  };
  const bodyTool = modelTool("body");
  const groupedModelTools: ToolbarItem[] = [
    { ...modelTool("sketch"), group: "create" },
    { ...modelTool("plane"), group: "create" },
    {
      ...bodyTool,
      group: "form",
      choices: [
        ...(bodyTool.choices ?? []).map((c) => ({ ...c, section: "New body" })),
        asChoice(modelTool("gear"), "Generated parts"),
        asChoice(modelTool("screw"), "Generated parts"),
      ],
    },
    { ...modelTool("extrude"), group: "form" },
    splitButton("form", "form"),
    { ...modelTool("fillet"), group: "modify" },
    { ...modelTool("chamfer"), group: "modify" },
    splitButton("cut", "modify"),
    { ...modelTool("boolean"), group: "combine" },
    { ...modelTool("transform"), group: "combine" },
    splitButton("symmetry", "combine"),
  ];
  const grouped = settings.toolbarLayout === "grouped";
  // Classic shows every tool on its own, but a tool used there still becomes
  // its split button's face, so switching to Grouped shows what you last used.
  const classicModelTools: ToolbarItem[] = modelTools.map((t) =>
    TOOL_SPLIT[t.id]
      ? {
          ...t,
          onSelect: () => {
            noteToolUsed(t.id);
            t.onSelect();
          },
        }
      : t,
  );

  /** A sketch feature's display name, for the dialogs that label a picked region
   *  or path by the sketch it came from. "Sketch" rather than the raw id when it
   *  can't be resolved: the slot is describing geometry the user just clicked, so
   *  a uuid there reads as a bug. */
  const sketchName = (id: string) => doc.features.find((f) => f.id === id)?.name ?? "Sketch";

  // The title field shows the draft while editing and the saved name otherwise.
  // A name still at its default is styled as a placeholder rather than a value.
  const titleValue = titleDraft ?? docName;

  return (
    <ExprVariables.Provider value={exprVariables}>
      <ReadOnlyDialogsContext.Provider
        value={
          READ_ONLY
            ? {
                close: () => closeDialogsRef.current(),
                title:
                  openFeatureDialog?.label ?? (editParamsFeature ? featureTypeLabel(editParamsFeature) : "Feature"),
              }
            : null
        }
      >
        <div className="app">
          <header className="topbar">
            <span className="logo">Open Poly</span>
            {PREVIEW && (
              <span
                className="preview-badge"
                title={`Preview deployment of the "${PREVIEW}" branch — not openpoly.dev`}
              >
                preview · {PREVIEW}
              </span>
            )}
            {!READ_ONLY && docFolderPath.length > 0 && (
              // Each folder is its own link: Documents opens on that folder.
              <nav className="doc-folder-path" aria-label="Folder">
                {docFolderPath.map((f) => (
                  <Fragment key={f.id}>
                    <button
                      className="doc-folder-link"
                      title={`Show “${f.name}” in Documents`}
                      onClick={() => {
                        setDocsFocusFolder(f.id);
                        setDocsDialogOpen(true);
                      }}
                    >
                      {f.name}
                    </button>
                    <span className="doc-folder-sep" aria-hidden>
                      ›
                    </span>
                  </Fragment>
                ))}
              </nav>
            )}
            {/* Always a live input, never a button that becomes one: the swap hid the
            affordance behind hover and resized the control under the pointer. */}
            <input
              ref={titleRef}
              className={`doc-title${isUntitled(titleValue) ? " doc-title--unnamed" : ""}`}
              // Content-sized. `size` is in character units, so it tracks the font at
              // any zoom or device pixel ratio where a fixed px width would not; CSS
              // clamps it (300px, or 40vw on a narrow viewport).
              size={Math.min(28, Math.max(8, titleValue.length + 1))}
              value={titleValue}
              aria-label="Document name"
              // A share link's viewer can't rename: it's somebody else's document.
              readOnly={READ_ONLY}
              title={READ_ONLY ? undefined : "Rename document"}
              onChange={(e) => setTitleDraft(e.target.value)}
              onFocus={() => {
                setTitleDraft(docName);
                // A default name is a placeholder, so typing should replace it whole.
                // Deferred: the mouseup after a click collapses a selection made now.
                if (isUntitled(docName)) requestAnimationFrame(() => titleRef.current?.select());
              }}
              onBlur={() => {
                // Commit on blur; an all-whitespace draft, or one Escape abandoned,
                // reverts to the saved name.
                const abandoned = titleCancelled.current;
                titleCancelled.current = false;
                const trimmed = titleDraft?.trim();
                if (!abandoned && trimmed) setDocName(trimmed);
                setTitleDraft(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                else if (e.key === "Escape") {
                  titleCancelled.current = true;
                  e.currentTarget.blur();
                }
              }}
            />
            {/* Right of the part's name, where the eye already is. */}
            {backToAssembly && backToAssembly.partDocId === activeId && (
              <button
                type="button"
                className="text-btn back-to-assembly"
                title={`Back to “${backToAssembly.name}”`}
                onClick={() => navigateTo(backToAssembly.assemblyId)}
              >
                ↖ Back to assembly
              </button>
            )}
            {!READ_ONLY && shareUpdate.fork && (
              // A copy of a share link: where it stands against the original.
              <ForkStatusLine
                fork={shareUpdate.fork}
                onReview={() => void openReview()}
                onCheck={() => void shareUpdate.recheck()}
                onStop={async () => {
                  await flushSave();
                  await shareUpdate.stop();
                }}
              />
            )}
            {READ_ONLY && (
              // A share link's viewer (share/viewMode.ts): nothing to create or
              // open, just the way to take a copy of your own.
              <div className="doc-actions view-actions">
                <span className="view-only-badge" title="You're viewing a shared document. Changes aren't saved.">
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path
                      d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinejoin="round"
                    />
                    <circle cx="8" cy="8" r="2" fill="currentColor" />
                  </svg>
                  View only
                </span>
                <a
                  className="text-btn drive-primary"
                  href={`/?${COPY_PARAM}=${VIEW_SHARE_ID}`}
                  title="Add a copy of this to your own documents in Open Poly, to edit as you like"
                >
                  Copy to my workspace
                </a>
              </div>
            )}
            {!READ_ONLY && (
              <div className="doc-actions">
                {/* Split: the main half keeps what New always did (a part), the ▾
              half picks the kind. */}
                <div className="split-btn" ref={newMenuRef}>
                  <button
                    className="text-btn newdoc-btn"
                    title="Create and open a new empty part document"
                    onClick={() => void newDocument()}
                  >
                    ＋ New
                  </button>
                  <button
                    className="text-btn split-btn-caret"
                    title="Create a new part or assembly"
                    aria-label="Choose what to create"
                    aria-expanded={newMenuOpen}
                    onClick={() => setNewMenuOpen((o) => !o)}
                  >
                    ▾
                  </button>
                  {newMenuOpen && (
                    <div className="mt-menu">
                      <button
                        type="button"
                        title="A document you model parts in"
                        onClick={() => {
                          setNewMenuOpen(false);
                          void newDocument("part");
                        }}
                      >
                        Part
                      </button>
                      <button
                        type="button"
                        title="A document that places parts from other documents and joins them with mates"
                        onClick={() => {
                          setNewMenuOpen(false);
                          void newDocument("assembly");
                        }}
                      >
                        Assembly
                      </button>
                    </div>
                  )}
                </div>
                <button className="text-btn docs-btn" title="Open a document" onClick={() => setDocsDialogOpen(true)}>
                  Open…
                </button>
                {drive.config?.sharing && (
                  <button
                    className="text-btn share-btn"
                    title="Make a link anyone can view this document with"
                    onClick={() => setShareDialogOpen(true)}
                  >
                    Share…
                  </button>
                )}
              </div>
            )}
            {docInOtherTab && (
              <span
                className="tab-warning"
                title="This document is open in another tab — concurrent edits will overwrite each other."
              >
                ⚠ Also open in another tab
              </span>
            )}
            {/* Undo/redo belong to the document, so they stay on the left with it.
            The app-level chrome (?, settings, report) sits at the far right —
            see .topbar-chrome below the status chip. */}
            {!READ_ONLY && (
              <div className="topbar-actions">
                <button className="tool-btn" onClick={undo} disabled={!canUndo} title="Undo (⌘Z)">
                  ↶
                </button>
                <button className="tool-btn" onClick={redo} disabled={!canRedo} title="Redo (⌘⇧Z)">
                  ↷
                </button>
              </div>
            )}
            {/* The right-hand cluster is one group, not three loose children: the
            topbar's own 16px gap is meant to separate sections, and applied
            between the badge, the chip and the buttons it left them adrift. */}
            <div className="topbar-right">
              {!driveOwnsStatus && <DriveStatusButton sync={drive} onClick={() => setDriveDialogOpen(true)} />}
              {agentStatus === "connected" && (
                <span className="agent-badge" title="An LLM agent is connected to this tab">
                  ● Agent connected
                </span>
              )}
              {/* The two everyday states are glanced at, not read, so they're
              glyphs: a spinner while the kernel works, a tick once it's caught
              up. Errors keep their words — those you do read. The sentence
              rides along hidden for screen readers, and as the hover title,
              since a lone tick doesn't say what it's the tick for. */}
              {/* Connected, Drive's indicator takes over the status pill, in its
              place (one cloud, one spinner-or-tick for model + sync); a
              modelling error keeps the plain pill, with words, and Drive goes
              back to its own button. */}
              {driveOwnsStatus && (
                <DriveStatusButton
                  sync={drive}
                  kernel={{ busy: statusClass === "busy", percent: meshPercent, text: status }}
                  onClick={() => setDriveDialogOpen(true)}
                />
              )}
              {!driveOwnsStatus && (
                <span className={`status ${statusClass}`} title={fatal ?? (errorDetail || status)}>
                  {statusClass === "err" ? (
                    status
                  ) : (
                    <>
                      {statusClass === "busy" ? (
                        <span className="status-spinner" aria-hidden />
                      ) : (
                        <span className="status-check" aria-hidden>
                          ✓
                        </span>
                      )}
                      {meshPercent !== null && <span aria-hidden>{meshPercent}%</span>}
                      <span className="sr-only">{status}</span>
                    </>
                  )}
                </span>
              )}
              {/* App-level chrome, parked at the right edge past the status: none of
              it belongs to the document, and mixed in with New/Open/undo on the
              left it read as five unrelated things in a row. Icons only — these
              are recognised, not read, and the labels live in their tooltips. */}
              <div className="topbar-chrome">
                {/* Named, not a bare glyph: a lone "?" beside the gear read as
                "help", not "show me the shortcuts". The key that toggles it
                rides along as a key cap, the same treatment every shortcut
                gets on every other button. */}
                <button
                  className={"tool-btn shortcuts-btn" + (showShortcuts ? " active" : "")}
                  onClick={toggleShortcuts}
                  title={`Show keyboard shortcuts in button labels (${shortcutName("app.toggleHints")})`}
                  aria-pressed={showShortcuts}
                >
                  Keyboard shortcuts<span className="kbd-hint">{shortcutHint("app.toggleHints")}</span>
                </button>
                <button
                  className={"tool-btn settings-btn" + (settingsOpen ? " active" : "")}
                  onClick={() => setSettingsOpen(true)}
                  title="Settings"
                  aria-label="Settings"
                >
                  ⚙
                </button>
                <button
                  className="tool-btn report-btn"
                  onClick={() => setReportOpen(true)}
                  title="Report an issue"
                  aria-label="Report an issue"
                >
                  {/* Drawn rather than an emoji: 🐞 came through in full colour, which
                  made the least-used control the loudest thing in the bar. This
                  is currentColor throughout, so it wears the same grey as the ?
                  and the gear, and the same blue when the button is hovered.
                  The body is filled and the legs kept short — an outlined body
                  with long legs reads as a sunburst at 14px, not a bug. */}
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <g stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" fill="none">
                      {/* Antennae off the head, then three legs a side. */}
                      <path d="M6.8 3.3 5.8 2.2M9.2 3.3l1 -1.1" />
                      <path d="M4.6 7.8 3 7.1M4.4 10.2H2.7M5 12.4 3.7 13.3M11.4 7.8 13 7.1M11.6 10.2h1.7M11 12.4l1.3.9" />
                    </g>
                    <circle cx="8" cy="4.5" r="1.6" fill="currentColor" />
                    <rect x="4.5" y="5.8" width="7" height="7.6" rx="3.5" fill="currentColor" />
                  </svg>
                </button>
                {/* The GitHub mark is the one icon everyone reads as "the source" —
                a generic code or link glyph here would need its tooltip to say
                so. It is an <a>, not a button, so it opens in a tab of its own
                the usual ways (middle-click, modifier-click) and the browser
                can show where it goes. Official octicon path, currentColor like
                its neighbours; the mark is GitHub's trademark, used here to link
                to GitHub, which is what their guidelines allow. */}
                <a
                  className="tool-btn repo-btn"
                  href={REPO_URL}
                  target="_blank"
                  rel="noreferrer"
                  title="Source on GitHub — opens in a new tab"
                  aria-label="Source on GitHub"
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
                    <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
                  </svg>
                </a>
              </div>
            </div>
          </header>
          {updateAvailable && (
            <div className="update-banner">
              {updateAvailable.items.length > 0 ? (
                <WhatsNewLine items={updateAvailable.items} />
              ) : (
                <span>A new version of Open Poly is available.</span>
              )}
              <button className="banner-link" onClick={() => location.reload()}>
                Refresh
              </button>
            </div>
          )}
          {!updateAvailable && sinceLastVisit.items.length > 0 && (
            // Already loaded, so no Refresh: just a way to put it away.
            <div className="update-banner whats-new-banner">
              <WhatsNewLine items={sinceLastVisit.items} />
              <button className="banner-link" onClick={sinceLastVisit.dismiss}>
                Dismiss
              </button>
            </div>
          )}
          {viewOnlyHint.visible && (
            // Something tried to edit a share link's document (viewOnlyHint.ts).
            <div className="update-banner view-only-hint" role="status">
              <span>
                <strong>View only.</strong> Copy it to your workspace to edit.
              </span>
              <a className="banner-link" href={`/?${COPY_PARAM}=${VIEW_SHARE_ID}`}>
                Copy to my workspace
              </a>
              <button className="row-icon" title="Dismiss" aria-label="Dismiss" onClick={viewOnlyHint.dismiss}>
                ✕
              </button>
            </div>
          )}
          {viewerOutdated && (
            <div className="update-banner share-update-banner" role="status">
              <span>The owner has updated this document.</span>
              <button className="banner-link" onClick={() => location.reload()}>
                Reload to see it
              </button>
            </div>
          )}
          {shareUpdate.announce && !reviewing && shareUpdate.fork?.state.kind === "available" && (
            <div className="update-banner share-update-banner" role="status">
              <span>
                The owner of “{shareUpdate.fork.name}” shared a new version (
                {versionDate(shareUpdate.fork.state.sharedAt)}).
              </span>
              <button className="banner-link" onClick={() => void openReview()}>
                Review update
              </button>
              <button className="banner-link" onClick={shareUpdate.notNow}>
                Not now
              </button>
            </div>
          )}
          {shareUpdate.applied && (
            <div className="update-banner share-update-banner" role="status">
              <span>
                “{shareUpdate.applied.name}” is updated to the owner's {versionDate(shareUpdate.applied.sharedAt)}{" "}
                version.
              </span>
              <button
                className="banner-link"
                onClick={async () => {
                  await flushSave();
                  const r = await shareUpdate.undo();
                  if (!r) return;
                  showWritten(r.written);
                  // A document the update added was open: it's gone again.
                  if (docIdRef.current && r.deleted.includes(docIdRef.current) && r.rootId) {
                    await openDocument(r.rootId);
                  }
                  setCopyNote(
                    r.complete
                      ? "Undone. That version won't be offered again; a newer one will."
                      : "Undone, except documents edited since the update, which were left as they are. That version won't be offered again.",
                  );
                }}
              >
                Undo
              </button>
              <button className="banner-link" onClick={shareUpdate.dismissApplied}>
                Dismiss
              </button>
            </div>
          )}
          {copyNote && (
            <div className="update-banner share-update-banner" role="status">
              <span>{copyNote}</span>
              <button className="banner-link" onClick={() => setCopyNote(null)}>
                Dismiss
              </button>
            </div>
          )}
          {docRecoveryBanner && (
            <div className="recovery-banner">
              <span>
                {docRecoveryBanner.kind === "corrupted" ? (
                  <>
                    Couldn't open "{docRecoveryBanner.name}" — it may be corrupted. Use <strong>Export as JSON</strong>{" "}
                    in the{" "}
                    <button
                      className="banner-link"
                      onClick={() => {
                        setDocRecoveryBanner(null);
                        setDocsDialogOpen(true);
                      }}
                    >
                      Documents
                    </button>{" "}
                    menu to save its data, then Delete it.
                  </>
                ) : (
                  <>
                    Couldn't read your last document from local storage.{" "}
                    <button
                      className="banner-link"
                      onClick={() => {
                        setDocRecoveryBanner(null);
                        setDocsDialogOpen(true);
                      }}
                    >
                      Open Documents
                    </button>{" "}
                    to see what's available.
                  </>
                )}
              </span>
              <button className="row-icon" title="Dismiss" onClick={() => setDocRecoveryBanner(null)}>
                ✕
              </button>
            </div>
          )}
          {docsDialogOpen && (
            <DocumentsDialog
              activeId={activeId}
              focusFolder={docsFocusFolder}
              onNew={(kind, folderId) => {
                setDocsDialogOpen(false);
                setDocsFocusFolder(null);
                void newDocument(kind, folderId);
              }}
              onClose={() => {
                setDocsDialogOpen(false);
                setDocsFocusFolder(null);
              }}
              onOpen={openDocument}
              onDuplicate={duplicateDocument}
              onDelete={(id) => deleteDocumentAndLink(id, deleteDocument)}
              onRename={renameDocument}
              onExport={exportDocument}
              onExportMany={exportDocuments}
              onImport={importDocuments}
              drive={
                drive.engine && drive.snapshot
                  ? {
                      states: drive.snapshot.docStates,
                      driveThumbs: drive.snapshot.driveThumbs,
                      cloudOnly: drive.snapshot.cloudOnly,
                      attention: drive.snapshot.issues.length + (drive.snapshot.onboarding ? 1 : 0),
                      offline: drive.snapshot.status === "offline",
                      inDrive: drive.snapshot.inDrive,
                      revision: drive.snapshot.localRevision,
                      onOpenCloud: async (fileId) => openDocument(await drive.engine!.download(fileId)),
                      onTrashCloud: async (fileId) => {
                        const docId = drive.snapshot!.cloudOnly.find((r) => r.fileId === fileId)?.docId;
                        if (!docId) return drive.engine!.trashRemote(fileId);
                        await deleteDocumentAndLink(docId, () => drive.engine!.trashRemote(fileId));
                      },
                      onDeleteEverywhere: (id) => deleteDocumentAndLink(id, (x) => drive.engine!.deleteEverywhere(x)),
                      shared: shares.sharedDocIds,
                      onRemoveFromDevice: (ids) => drive.engine!.removeFromDevice(ids),
                      onUpload: (id) => drive.engine!.upload(id),
                      onReview: () => {
                        setDocsDialogOpen(false);
                        setDriveFromDocs(true);
                        setDriveDialogOpen(true);
                      },
                    }
                  : null
              }
            />
          )}
          {shareDialogOpen && activeId && (
            <ShareDialog
              docId={activeId}
              docName={docName}
              isAssembly={isAssembly}
              drive={drive}
              flushSave={flushSave}
              captureThumbnail={async () => makeThumbnail(viewApiRef.current)}
              onClose={() => {
                setShareDialogOpen(false);
                void shares.refresh();
              }}
              onManage={() => {
                setShareDialogOpen(false);
                setSharedLinksOpen(true);
              }}
            />
          )}
          {reviewing && (
            <ShareUpdateDialog
              pending={reviewing}
              flushSave={flushSave}
              onApplied={(written) => {
                setReviewing(null);
                shareUpdate.markApplied(reviewing);
                showWritten(written);
              }}
              onSeparateCopy={async () => {
                const p = reviewing;
                const name = `${p.parsed.docs.get(p.parsed.root)!.name} (${versionDate(p.parsed.sharedAt)})`;
                const result = await copyBundleIntoWorkspace(p.parsed, p.group[0].shareId, { rootName: name });
                await shareUpdate.skip(p);
                setReviewing(null);
                setCopyNote(copyNoteOf(result));
                await openDocument(result.root);
              }}
              onClose={() => setReviewing(null)}
              checkBuild={checkBuild}
            />
          )}
          {sharedLinksOpen && drive.api && (
            <SharedLinksDialog
              api={drive.api}
              shares={shares}
              cloudDocIds={new Set((drive.snapshot?.cloudOnly ?? []).flatMap((r) => (r.docId ? [r.docId] : [])))}
              activeId={activeId}
              flushSave={flushSave}
              captureThumbnail={async () => makeThumbnail(viewApiRef.current)}
              onOpenDocument={(id) => {
                setSharedLinksOpen(false);
                void openDocument(id);
              }}
              onClose={() => setSharedLinksOpen(false)}
            />
          )}
          {driveDialogOpen && drive.config?.enabled && (
            <DriveDialog
              sync={drive}
              onClose={() => {
                setDriveDialogOpen(false);
                setDriveFromDocs(false);
              }}
              onShowDocuments={() => {
                setDriveDialogOpen(false);
                setDriveFromDocs(false);
                setDocsDialogOpen(true);
              }}
              onBack={
                driveFromDocs
                  ? () => {
                      setDriveDialogOpen(false);
                      setDriveFromDocs(false);
                      setDocsDialogOpen(true);
                    }
                  : undefined
              }
              onShowSharedLinks={
                drive.config?.sharing
                  ? () => {
                      setDriveDialogOpen(false);
                      setSharedLinksOpen(true);
                    }
                  : undefined
              }
            />
          )}
          {settingsOpen && (
            <SettingsDialog settings={settings} onChange={updateSettings} onClose={() => setSettingsOpen(false)} />
          )}
          {reportOpen && (
            <ReportDialog
              onClose={() => setReportOpen(false)}
              version={__BUILD_ID__}
              getDocJson={() => {
                try {
                  return JSON.stringify(withoutPictures(doc));
                } catch {
                  return null;
                }
              }}
              getScreenshot={() => viewApiRef.current?.capturePNG({ plain: true }) ?? null}
            />
          )}
          <div className={"body" + (sidebarOpen ? "" : " sidebar-closed")}>
            {sidebarOpen && (
              // Backdrop only matters when the panel floats over the viewport
              // (mobile drawer); on desktop it's CSS-hidden. Tap to dismiss.
              <div className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} />
            )}
            {/* Collapse/expand tab attached to the panel's right edge; slides to
            the viewport's left edge when the panel is hidden so it's always
            reachable (Onshape-style). */}
            <button
              className={"panel-toggle" + (sidebarOpen ? " open" : "")}
              onClick={() => setSidebarOpen((o) => !o)}
              title={sidebarOpen ? "Hide panel" : "Show panel"}
              aria-pressed={sidebarOpen}
              aria-label="Toggle side panel"
            >
              {sidebarOpen ? "‹" : "›"}
            </button>
            <aside className="panel">
              {assembly ? (
                <>
                  <VariablesSection
                    open={asmVariablesOpen}
                    onToggle={() => setAsmVariablesOpen((o) => !o)}
                    variables={assembly.variables}
                    scope={asmVariables.scope}
                    errors={asmVariables.errors}
                    nameErrors={asmVariables.nameErrors}
                    onAdd={() => setAssembly(addVariable(assembly).doc)}
                    // Through the mates' commit: a mate may name the variable, and
                    // the placements it leads to are kept like any mate edit's.
                    onChange={(id, field, value) =>
                      field === "name"
                        ? mates.commit(renameVariable(assembly, id, value, renameInMates))
                        : mates.commit(updateVariable(assembly, id, field, value), `asm-var:${id}:${field}`)
                    }
                    onDelete={(id) => mates.commit(removeVariable(assembly, id))}
                    readOnly={READ_ONLY}
                  />
                  <AssemblyPanel
                    assembly={assembly}
                    showShortcuts={showShortcuts}
                    sources={asmSources}
                    selectedIds={asmSelectedSet}
                    onSelect={(id, additive) =>
                      setAsmSelected((cur) =>
                        additive ? (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]) : [id],
                      )
                    }
                    onRename={(id, name) => setAssembly(updateInstance(assembly, id, { name }), `asm-name:${id}`)}
                    onToggleGrounded={(id) => {
                      const now = asmNow() ?? assembly;
                      setAssembly(
                        updateInstance(now, id, { grounded: !now.instances.find((i) => i.id === id)?.grounded }),
                      );
                    }}
                    onToggleHidden={(id) =>
                      // A view toggle: a viewer may (see handleSolidHidden).
                      (READ_ONLY ? replaceAssembly : setAssembly)(
                        updateInstance(assembly, id, { hidden: !assembly.instances.find((i) => i.id === id)?.hidden }),
                      )
                    }
                    onColor={(id, color) => setAssembly(updateInstance(assembly, id, { color }), `asm-color:${id}`)}
                    onDelete={(id) => {
                      setAssembly(removeInstances(asmNow() ?? assembly, [id]));
                      setAsmSelected((cur) => cur.filter((x) => x !== id));
                    }}
                    onOpenSource={openInstanceSource}
                    onInsert={() => setInsertOpen(true)}
                    onDuplicate={askDuplicate}
                    onExport={(kind) => {
                      const why = exportAssembly(kind, docName || "Assembly");
                      if (why) flashMsg(why);
                    }}
                    mateProblems={mates.solution?.problems ?? NO_PROBLEMS}
                    mateValues={mates.solution?.values ?? NO_PROBLEMS}
                    mateWarnings={mates.warnings}
                    onHoverMate={mates.hoverMate}
                    drivenIds={mates.solution?.mated ?? NO_PROBLEMS}
                    editingMateId={mates.editingId}
                    onNewMate={() => openMateDialog()}
                    onEditMate={editMate}
                    hoveredMateId={mates.hoveredMateId}
                    revealMateId={revealMateId}
                    visible={sidebarOpen}
                    relationProblems={mates.solution?.relationProblems ?? NO_PROBLEMS}
                    editingRelationId={mateRelations.editingId}
                    relateBlocker={mateRelations.relateBlocker}
                    onNewRelation={() => openRelation()}
                    onEditRelation={(id) => openRelation(id)}
                    onRenameRelation={mateRelations.rename}
                    onRemoveRelation={mateRelations.remove}
                    onAnimateMate={openAnimation}
                    animatingMateId={mateAnimation.mateId}
                    onRenameMate={(id, name) => {
                      const m = assembly.mates.find((x) => x.id === id);
                      if (m) setAssembly(updateMate(assembly, { ...m, name }), `asm-mate-name:${id}`);
                    }}
                    onRemoveMate={mates.remove}
                    onToggleSuppressed={mates.toggleSuppressed}
                    readOnly={READ_ONLY}
                  />
                </>
              ) : (
                <>
                  <VariablesSection
                    open={variablesOpen}
                    onToggle={() => setVariablesOpen((o) => !o)}
                    variables={doc.variables}
                    scope={resolved.scope}
                    errors={resolved.variableErrors}
                    nameErrors={resolved.variableNameErrors}
                    onAdd={() => {
                      const { doc: next } = addVariable(doc);
                      setDoc(next);
                    }}
                    // A rename carries into the expressions that use the variable.
                    onChange={(id, field, value) =>
                      field === "name"
                        ? setDoc(renameVariable(doc, id, value, renameInFeatures))
                        : setDoc(updateVariable(doc, id, field, value), `var:${id}:${field}`)
                    }
                    onDelete={(id) => setDoc(removeVariable(doc, id))}
                    readOnly={READ_ONLY}
                  />
                  <button
                    className="params-heading collapsible"
                    aria-expanded={timelineOpen}
                    onClick={() => setTimelineOpen((o) => !o)}
                  >
                    <span className={"collapse-caret" + (timelineOpen ? " open" : "")}>▶</span>
                    Timeline
                  </button>
                  {timelineOpen && (
                    <>
                      <FeatureTree
                        doc={doc}
                        height={timelineHeight}
                        busy={busy}
                        datums={DATUM_ROWS}
                        datumVisibility={datumVisibility}
                        onToggleDatum={(id) => setDatumVisibility((v) => ({ ...v, [id]: !v[id] }))}
                        onEditDatum={openDatumDialog}
                        selectedIds={selectedFeatureIds}
                        errors={errors}
                        warnings={warnings}
                        onSelect={selectFeature}
                        onDoubleClick={handleTreeDoubleClick}
                        onDelete={(id) => handleDelete(id, true)}
                        onToggleSuppress={(id) =>
                          setDoc(setSuppressed(doc, id, !doc.features.find((f) => f.id === id)?.suppressed))
                        }
                        onToggleHidden={(id, hidden) =>
                          (READ_ONLY ? replaceDoc : setDoc)(setFeatureHidden(doc, id, hidden))
                        }
                        // A scrub commits at every position it passes (so the model
                        // rolls with the bar) but coalesces into ONE undo step; a plain
                        // click on a gutter is its own step, as before. Functional form:
                        // the drag captures this callback once, so it must not close
                        // over a `doc` that goes stale under it.
                        onSetRollback={(index, draggingBar) =>
                          // A viewer may scrub too, to see how it was built.
                          READ_ONLY
                            ? replaceDoc((prev) => setRollbackIndex(prev, index))
                            : setDoc((prev) => setRollbackIndex(prev, index), draggingBar ? "rollback-drag" : undefined)
                        }
                        onMove={(id, delta) => setDoc(moveFeature(doc, id, delta))}
                        readOnly={READ_ONLY}
                      />
                      <div
                        className="panel-splitter"
                        title="Drag to resize the timeline"
                        onPointerDown={startTimelineResize}
                      />
                    </>
                  )}
                  <div className="parts-header">
                    <button
                      className="params-heading collapsible"
                      aria-expanded={partsOpen}
                      onClick={() => setPartsOpen((o) => !o)}
                    >
                      <span className={"collapse-caret" + (partsOpen ? " open" : "")}>▶</span>
                      Parts
                    </button>
                    {!READ_ONLY && (
                      <div className="parts-import" ref={importMenuRef}>
                        <button
                          type="button"
                          title="Import a STEP part or a DXF sketch"
                          onClick={() => setImportMenuOpen((o) => !o)}
                        >
                          ⤓ Import ▾
                        </button>
                        {importMenuOpen && (
                          <div className="mt-menu mt-menu-right">
                            <button
                              type="button"
                              title="Import a STEP file as a new part (⌘I / Ctrl+I)"
                              onClick={() => {
                                setImportMenuOpen(false);
                                importInputRef.current?.click();
                              }}
                            >
                              STEP part…
                            </button>
                            <button
                              type="button"
                              title="Import a DXF drawing as an editable sketch"
                              onClick={() => {
                                setImportMenuOpen(false);
                                dxfInputRef.current?.click();
                              }}
                            >
                              DXF sketch…
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    <input
                      ref={importInputRef}
                      type="file"
                      accept=".step,.stp,.STEP,.STP"
                      style={{ display: "none" }}
                      onChange={handleImportFile}
                    />
                    <input
                      ref={dxfInputRef}
                      type="file"
                      accept=".dxf,.DXF"
                      style={{ display: "none" }}
                      onChange={handleDxfFile}
                    />
                  </div>
                  {partsOpen && (
                    <SolidsList
                      doc={doc}
                      partIds={partIds}
                      selectedIds={selectedFeatureIds}
                      onSelect={selectPart}
                      onRename={handleSolidRename}
                      onDelete={handleDelete}
                      onColorChange={handleSolidColor}
                      onOpacityChange={handleSolidOpacity}
                      onToggleHidden={handleSolidHidden}
                      onExportStep={handleExportStep}
                      onExportStl={handleExportStl}
                      isolatedId={isolatedBodyId}
                      onIsolate={handleIsolate}
                      readOnly={READ_ONLY}
                    />
                  )}
                  {/* Constraints + Parameters used to live here, below Parts, where the
              thing you were editing was easy to miss. They're now the floating
              EditPanel over the viewport (see below). */}
                </>
              )}
            </aside>
            <main className="viewport" ref={viewportElRef}>
              {buildProgressView && <BuildProgress key={activeId ?? ""} view={buildProgressView} />}
              <Viewport
                // An assembly's instances are whole-body picks: the selection is
                // shown as the whole-body highlight, and the gizmo moves the one
                // selected (see asmTransformEdit).
                meshes={isAssembly ? assemblyMeshes : viewportMeshes}
                ghostMeshes={isAssembly ? asmGhosts : ghostMeshes}
                selection={isAssembly ? (mates.picks ?? asmFaces) : (dialogPicks ?? selection)}
                emphasize={constraintEmphasis}
                highlightBodyIds={isAssembly ? asmSelectedSet : litBodyIds}
                booleanHighlight={booleanHighlight}
                onSelect={isAssembly ? handleAssemblyPick : handlePick}
                onHoverPick={isAssembly ? mates.hoverPick : undefined}
                onSketchEntityDouble={handleSketchEntityDouble}
                datumVisibility={datumVisibility}
                userPlanes={visibleUserPlanes}
                planeImages={planeImages}
                calibration={calibration}
                onCalibrationPick={handleCalibrationPick}
                ghostPlane={ghostPlaneFrame}
                // No move gizmo in a viewer: nothing it did would be kept.
                transformEdit={READ_ONLY ? null : isAssembly ? asmTransformEdit : transformEdit}
                transformMode={isAssembly ? asmMode : transform.mode}
                onTransformInput={isAssembly ? commitInstanceMove : transform.applyDrag}
                onTransformPreview={isAssembly ? previewInstanceMove : transform.previewDrag}
                transformDragPoses={isAssembly ? asmDragPoses : undefined}
                extrudeGizmo={extrudeGizmo}
                onExtrudeDistanceChange={handleExtrudeGizmoDistance}
                picking={picking || !!thread.dialog?.slot}
                onPick={handlePickRef}
                axisPick={
                  !!thread.dialog?.slot ||
                  (picking &&
                    (pickPurpose === "revolveAxis" ||
                      pickPurpose === "patternAxis" ||
                      pickPurpose === "patternDir" ||
                      pickPurpose === "transformAxis"))
                }
                onAxisPick={handleAxisPick}
                activeSketch={
                  editingSketch
                    ? { datumId: editingSketch.plane.kind === "datum" ? editingSketch.plane.id : null }
                    : null
                }
                activeSketchFace={
                  editingSketch && editingSketch.plane.kind === "face"
                    ? { bodyId: editingSketch.plane.featureId, frame: editingSketch.plane.frame }
                    : null
                }
                sketchTool={sketchTool}
                placing={(holePlacing || gearPlacing || screwPlacing) && !editingSketchId}
                placementCursor={gearPlacing ? gearCursor : screwPlacing ? screwCursor : holeCursor}
                onPlacementPick={
                  gearPlacing ? onGearPlacementPick : screwPlacing ? onScrewPlacementPick : onHolePlacementPick
                }
                onPlacementPlanePick={gearPlacing ? onGearPlanePick : screwPlacing ? onScrewPlanePick : undefined}
                sketches={renderSketchesWithPreview}
                activeSketchId={editingSketchId}
                sketchFullyConstrained={fullyConstrained}
                draft={draft}
                draftRadius={typedCircleSize?.r ?? null}
                onDraftCursor={draftCursorStore.set}
                polygonSides={polygonSides}
                onSketchClick={handleSketchClick}
                onSketchToolHover={setTrimHover}
                trimPreview={trimPreview}
                onSketchDragMove={handleSketchDragMove}
                onSketchDragEnd={handleSketchDragEnd}
                selectionFilter={selFilter}
                regionPickPriority={armingSketchProfile}
                sectionView={{
                  enabled: sectionView.enabled,
                  frame: sectionFrame,
                  offset: sectionView.offset,
                  flip: sectionView.flip,
                }}
                onSectionOffsetChange={(offset) => setSectionView((s) => ({ ...s, offset }))}
                theme={resolvedTheme}
                mouseMiddle={settings.mouseMiddle}
                mouseRight={settings.mouseRight}
                cameraInertia={settings.cameraInertia}
                apiRef={viewApiRef}
              />
              {isAssembly &&
                assembly &&
                mates.solution &&
                // Its corner is the dialogs': it steps aside while one is open.
                !mateAnimation.mateId &&
                !mateAnimation.group &&
                !asmMoveOpen &&
                !mates.dialog &&
                !mateRelations.dialog &&
                !interference.dialog &&
                !insertOpen &&
                (() => {
                  // The mates whose row has a ▶: free to move, not suppressed,
                  // and holding as solved.
                  const movable = assembly.mates.filter(
                    (m) =>
                      !m.suppressed && !mates.solution!.problems.has(m.id) && animatableDofs(assembly, m).length > 0,
                  );
                  const part = (id: string) => assembly.instances.find((i) => i.id === id)?.name ?? "?";
                  return (
                    <AnimateLauncher
                      mates={movable.map((m) => ({
                        id: m.id,
                        name: m.name,
                        type: m.type,
                        between: `${part(m.a.instanceId)} ↔ ${part(m.b.instanceId)}`,
                      }))}
                      onPlay={(id) => openAnimation(id, { play: true })}
                      onPlayAll={() => openAnimationAll(movable.map((m) => m.id))}
                    />
                  );
                })()}
              {isAssembly &&
                (() => {
                  const m = mateAnimation.mateId
                    ? assembly?.mates.find((x) => x.id === mateAnimation.mateId)
                    : undefined;
                  // Animating changes nothing, so it stays usable in a viewer.
                  return m ? (
                    <ReadOnlyDialogsContext.Provider value={null}>
                      <AnimateDialog mate={m} anim={mateAnimation} dofs={animatableDofs(assembly!, m)} />
                    </ReadOnlyDialogsContext.Provider>
                  ) : mateAnimation.group && assembly ? (
                    <ReadOnlyDialogsContext.Provider value={null}>
                      <AnimateAllDialog mates={assembly.mates} anim={mateAnimation} />
                    </ReadOnlyDialogsContext.Provider>
                  ) : null;
                })()}
              {asmMoveOpen && asmMoveTarget && (
                // In a viewer it is a view of the instance: titled by its name
                // (the app-wide view title names features), and Close deselects.
                <ReadOnlyDialogsContext.Provider
                  value={READ_ONLY ? { close: clearAssemblySelection, title: asmMoveTarget.name } : null}
                >
                  <MoveDialog
                    // A new part is a new panel: nothing hovered carries over.
                    key={asmMoveTarget.id}
                    name={asmMoveTarget.name}
                    grounded={!!asmMoveTarget.grounded}
                    mode={asmMode}
                    axis={rotateAxis}
                    mate={asmDrag ? { name: asmDrag.mate.name, type: asmDrag.mate.type } : null}
                    canTranslate={asmDragTranslates}
                    canRotate={asmDragRotates}
                    message={asmDragMessage}
                    fields={asmMoveFields}
                    onMode={setMoveMode}
                    onAxis={setRotateAxis}
                    onUnground={() =>
                      assembly && setAssembly(updateInstance(assembly, asmMoveTarget.id, { grounded: false }))
                    }
                    onDone={clearAssemblySelection}
                    onCancel={() => {
                      // A viewer can't have moved it (no gizmo, fields refused);
                      // putting it back would only trip the view lock's hint.
                      if (!READ_ONLY) cancelInstanceMove();
                      clearAssemblySelection();
                    }}
                    mates={assembly!.mates
                      .filter((m) => m.a.instanceId === asmMoveTarget.id || m.b.instanceId === asmMoveTarget.id)
                      .map((m) => {
                        const otherId = m.a.instanceId === asmMoveTarget.id ? m.b.instanceId : m.a.instanceId;
                        return {
                          id: m.id,
                          name: m.name,
                          type: m.type,
                          other: assembly!.instances.find((i) => i.id === otherId)?.name ?? "?",
                          problem: mates.solution?.problems.get(m.id),
                          suppressed: !!m.suppressed,
                        };
                      })}
                    onHoverMate={(id) => {
                      mates.hoverMate(id);
                      setRevealMateId(id);
                    }}
                    onEditMate={editMate}
                    sourceName={(() => {
                      const src = asmSources.get(asmMoveTarget.source.docId);
                      return src && "name" in src ? src.name : null;
                    })()}
                    onOpenPart={() => openInstanceSource(asmMoveTarget.source.docId, asmMoveTarget.id)}
                    viewOnly={READ_ONLY}
                  />
                </ReadOnlyDialogsContext.Provider>
              )}
              {mates.dialog && <MateDialog {...mates.dialog} showShortcuts={showShortcuts} />}
              {isAssembly && duplicating && (
                <DuplicateDialog
                  what={
                    duplicating.length > 1
                      ? `${duplicating.length} instances`
                      : (assembly?.instances.find((i) => i.id === duplicating[0])?.name ?? "instance")
                  }
                  onDuplicate={(n) => {
                    duplicate(duplicating, n);
                    closeDuplicate();
                  }}
                  onCancel={closeDuplicate}
                />
              )}
              {isAssembly && mates.confirmRequest && (
                <ConfirmDialog
                  title="Clear an expression?"
                  message={mates.confirmRequest.message}
                  onConfirm={() => mates.resolveConfirm(true)}
                  onCancel={() => mates.resolveConfirm(false)}
                />
              )}
              {isAssembly && mateRelations.dialog && <RelationDialog {...mateRelations.dialog} />}
              {isAssembly && interference.dialog && <InterferenceDialog {...interference.dialog} />}
              {insertOpen && (
                <InsertDialog onClose={() => setInsertOpen(false)} onInsert={insertParts} build={buildDocument} />
              )}
              {!READ_ONLY && (
                <OverflowToolbar
                  key={isAssembly ? "assembly" : "model"}
                  className="model-toolbar"
                  items={isAssembly ? assemblyTools : grouped ? groupedModelTools : classicModelTools}
                  dropLabels={!isAssembly && grouped}
                  showShortcuts={showShortcuts}
                  openRequest={modelMoreRequest}
                />
              )}
              {/* The floating edit panel. It shows in two cases only (never on a
              plain selection — that just highlights): the constraints of the
              sketch being edited, and the parameters of a double-clicked
              no-dialog feature (primitive / import / sweep / loft). Every other
              feature type opens its own creation dialog in edit mode instead. */}
              {(editParamsFeature || (editingSketch && editingSketch.constraints.length > 0)) && (
                <EditPanel
                  title={editParamsFeature ? featureTypeLabel(editParamsFeature) : "Sketch"}
                  targetKey={`${editingSketchId ?? ""}|${editParamsId ?? ""}`}
                  onClose={editParamsFeature ? () => setEditParamsId(null) : undefined}
                >
                  {editingSketch && editingSketch.constraints.length > 0 && (
                    <>
                      <div className="ep-heading">
                        Constraints ({editingSketch.constraints.length})
                        {solveConflict && (
                          <span className="constraint-warn" title="Over-constrained / conflicting">
                            {" "}
                            ⚠ conflict
                          </span>
                        )}
                      </div>
                      <ul className="constraint-list">
                        {editingSketch.constraints.map((c) => (
                          <li
                            key={c.id}
                            className={hoveredConstraintId === c.id ? "cl-hover" : ""}
                            onMouseEnter={() => setHoveredConstraintId(c.id)}
                            onMouseLeave={() => setHoveredConstraintId((id) => (id === c.id ? null : id))}
                          >
                            <span>{constraintLabel(c)}</span>
                            <button className="cl-del" title="Delete constraint" onClick={() => deleteConstraint(c.id)}>
                              ✕
                            </button>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {editParamsFeature && (
                    <>
                      {/* No "Parameters" heading — the title already names the type,
                      matching the creation dialogs (which go straight to fields). */}
                      <ParamEditor
                        feature={editParamsFeature}
                        error={errors[editParamsFeature.id] ?? null}
                        editingSketchId={editingSketchId}
                        onChangeParam={(id, name, value) =>
                          setDoc(updateParam(doc, id, name, value), `param:${id}:${name}`)
                        }
                        onRename={handleSolidRename}
                        onEditSketch={editSketch}
                        onFinishSketch={finishSketch}
                        onEditTransform={editTransformFeature}
                        partName={(id) => partAppearance(doc, id, DEFAULT_SOLID_COLOR).name}
                      />
                    </>
                  )}
                </EditPanel>
              )}
              {editingSketch && (
                <OverflowColumn
                  className="sketch-toolbar"
                  slots={sketchSlots}
                  openRequest={sketchMoreRequest}
                  showShortcuts={showShortcuts}
                  searchPlaceholder="Search sketch tools…"
                />
              )}
              {editingSketch && circleSizeActive && (
                <DraftSizeField
                  center={draft[0]}
                  kind={circleSizeKind}
                  value={circleSizeText}
                  onChange={setCircleSizeText}
                  onToggleKind={() => setCircleSizeKind((k) => (k === "diameter" ? "radius" : "diameter"))}
                  onSubmit={() => {
                    if (typedCircleSize) handleSketchClick(draft[0]);
                  }}
                  variables={dimVarOptions}
                />
              )}
              {dimPending && <div className="dim-hint">Pick a line or circle to dimension · Esc to cancel</div>}
              {dimInput && (
                <DraggableDialog
                  className="dim-input"
                  baseTransform="translate(14px, -130%)"
                  style={{ left: dimInput.x, top: dimInput.y }}
                >
                  <label data-drag-handle>
                    {dimInput.kind === "radius"
                      ? "Radius"
                      : dimInput.kind === "diameter"
                        ? "Diameter"
                        : dimInput.kind === "angle"
                          ? "Angle \u00b0"
                          : dimInput.kind === "distance"
                            ? "Distance"
                            : "Length"}
                  </label>
                  <DimValueInput
                    value={dimInput.value}
                    variables={dimVarOptions}
                    onChange={(v) => setDimInput((d) => (d ? { ...d, value: v } : d))}
                    onSubmit={applyDimension}
                    onCancel={() => setDimInput(null)}
                  />
                  <button onClick={applyDimension}>Set</button>
                  <button className="ghost" onClick={() => setDimInput(null)}>
                    ✕
                  </button>
                </DraggableDialog>
              )}
              {/* Offset tool: a floating distance box (like the dimension input) plus
              a draggable arrow handle anchored on the chain. Dragging the arrow
              changes the signed distance live (cross to the other side → negative);
              the dashed offset preview updates as it moves. Set/Enter commits,
              ✕/Esc cancels. */}
              {editingSketch &&
                offsetSession &&
                (() => {
                  // Guarded: a half-typed / non-numeric distance must not throw here.
                  let raw = NaN;
                  try {
                    raw = evaluateExpression(offsetSession.value, resolved.scope);
                  } catch {
                    raw = NaN;
                  }
                  const dv = Number.isFinite(raw) ? raw : 0;
                  const a0 = screenOf(offsetSession.anchor);
                  const a1 = screenOf([
                    offsetSession.anchor[0] + offsetSession.normal[0],
                    offsetSession.anchor[1] + offsetSession.normal[1],
                  ]);
                  const axisX = a1.x - a0.x,
                    axisY = a1.y - a0.y,
                    axisLen2 = axisX * axisX + axisY * axisY || 1;
                  const handle = screenOf([
                    offsetSession.anchor[0] + offsetSession.normal[0] * dv,
                    offsetSession.anchor[1] + offsetSession.normal[1] * dv,
                  ]);
                  // Point the arrow along the (screen-space) drag axis, flipping 180°
                  // when the offset has gone negative — like the Transform gizmo's
                  // translate handle pointing in the drag direction.
                  const arrowAng = (Math.atan2(axisY, axisX) * 180) / Math.PI + (dv < 0 ? 180 : 0);
                  const onDrag = (ev: React.PointerEvent) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const sx = ev.clientX,
                      sy = ev.clientY,
                      d0 = dv;
                    const move = (m: WindowEventMap["pointermove"]) => {
                      const proj = ((m.clientX - sx) * axisX + (m.clientY - sy) * axisY) / axisLen2;
                      setOffsetSession((s) => (s ? { ...s, value: (d0 + proj).toFixed(2) } : s));
                    };
                    const up = () => {
                      window.removeEventListener("pointermove", move);
                      window.removeEventListener("pointerup", up);
                    };
                    window.addEventListener("pointermove", move);
                    window.addEventListener("pointerup", up);
                  };
                  return (
                    <>
                      <svg
                        className="offset-arrow"
                        onPointerDown={onDrag}
                        width={48}
                        height={18}
                        viewBox="0 0 48 18"
                        style={{
                          left: handle.x,
                          top: handle.y,
                          transform: `translate(-50%, -50%) rotate(${arrowAng}deg)`,
                        }}
                      >
                        <title>Drag to set the offset distance (cross over to flip the side)</title>
                        <line className="offset-arrow-shaft" x1="3" y1="9" x2="31" y2="9" />
                        <path className="offset-arrow-head" d="M30 2.5 L45 9 L30 15.5 Z" />
                      </svg>
                      <DraggableDialog
                        className="dim-input"
                        baseTransform="translate(14px, -130%)"
                        style={{ left: a0.x, top: a0.y }}
                      >
                        <label data-drag-handle>Offset</label>
                        <DimValueInput
                          value={offsetSession.value}
                          variables={dimVarOptions}
                          onChange={(v) => setOffsetSession((s) => (s ? { ...s, value: v } : s))}
                          onSubmit={commitOffset}
                          onCancel={cancelOffset}
                        />
                        <button onClick={commitOffset}>Set</button>
                        <button className="ghost" onClick={cancelOffset}>
                          ✕
                        </button>
                      </DraggableDialog>
                    </>
                  );
                })()}
              {/* Re-edit a committed offset's distance: shown when a single generated
              offset entity is selected. Editing re-runs applyDerived. */}
              {editingSketch &&
                !offsetSession &&
                selectedOffsetOp &&
                (() => {
                  const e = selectedOffsetOp.entity;
                  const uv: Vec2 =
                    e.type === "line"
                      ? [(e.a[0] + e.b[0]) / 2, (e.a[1] + e.b[1]) / 2]
                      : e.type === "circle"
                        ? [e.c[0], e.c[1]]
                        : e.type === "arc"
                          ? [
                              e.c[0] + e.r * Math.cos((e.start + e.end) / 2),
                              e.c[1] + e.r * Math.sin((e.start + e.end) / 2),
                            ]
                          : [0, 0];
                  const a0 = screenOf(uv);
                  const shown =
                    offsetEdit?.opId === selectedOffsetOp.op.id ? offsetEdit.value : selectedOffsetOp.op.distance;
                  return (
                    <DraggableDialog
                      className="dim-input"
                      baseTransform="translate(14px, -130%)"
                      style={{ left: a0.x, top: a0.y }}
                    >
                      <label data-drag-handle>Offset</label>
                      <DimValueInput
                        value={shown}
                        variables={dimVarOptions}
                        onChange={(v) => setOffsetEdit({ opId: selectedOffsetOp.op.id, value: v })}
                        onSubmit={commitOffsetEdit}
                        onCancel={() => setOffsetEdit(null)}
                      />
                      <button onClick={commitOffsetEdit}>Set</button>
                    </DraggableDialog>
                  );
                })()}
              {/* Mirror tool: a floating prompt. Before an axis is armed it asks the
              user to click a line; once armed it shows the live mirrored count and
              Done/Cancel. Enter commits, Esc cancels (see the key handler). */}
              {editingSketch &&
                mirrorSession &&
                (() => {
                  const sk = doc.features.find((f) => f.id === editingSketchId);
                  const axis =
                    mirrorSession.axisEntityId && sk?.type === "sketch"
                      ? sk.entities.find((x) => x.id === mirrorSession.axisEntityId)
                      : undefined;
                  const anchorUv: Vec2 =
                    axis && axis.type === "line" ? [(axis.a[0] + axis.b[0]) / 2, (axis.a[1] + axis.b[1]) / 2] : [0, 0];
                  const a0 = screenOf(anchorUv);
                  return (
                    <DraggableDialog
                      className="dim-input"
                      baseTransform="translate(14px, -130%)"
                      style={{ left: a0.x, top: a0.y }}
                    >
                      <label data-drag-handle>Mirror</label>
                      {!mirrorSession.axisEntityId ? (
                        <span className="dim-status" style={{ padding: "0 6px" }}>
                          Select a line to set the axis
                        </span>
                      ) : (
                        <>
                          <span className="dim-status" style={{ padding: "0 6px" }}>
                            {mirrorSession.previews.length} mirrored — select entities to add
                          </span>
                          {/* The axis is a pick like any other, so it has to be
                          undoable without throwing the session away. Its copies
                          are measured from it, so they go with it. */}
                          <button
                            className="ghost"
                            title="Clear the mirror axis and pick a different line"
                            onClick={() => {
                              setMirrorSession((m) =>
                                m ? { ...m, axisEntityId: null, sourceIds: [], previews: [] } : m,
                              );
                              setSelection([]);
                            }}
                          >
                            Change axis
                          </button>
                        </>
                      )}
                      <button onClick={commitMirror} disabled={mirrorSession.previews.length === 0}>
                        Done
                      </button>
                      <button className="ghost" onClick={cancelMirror}>
                        ✕
                      </button>
                    </DraggableDialog>
                  );
                })()}
              {/* Pattern tool (linear/circular): a fixed floating prompt at the top
              (sources accumulate by clicks anywhere, so there's no single
              anchor). Expression fields for count/step/angle; Done/Enter commits
              the DerivedOp, ✕/Esc discards the session. */}
              {editingSketch &&
                patternSession &&
                (() => {
                  const s = patternSession;
                  const n = s.sourceIds.length;
                  const status =
                    s.kind === "circular" && !s.center
                      ? "Select the center point (a vertex, the origin, or empty space)"
                      : n === 0
                        ? "Select entities to pattern"
                        : `${n} in pattern — select entities to add`;
                  // The center is a pick like any other, so the dialog shows it as a
                  // slot: what it landed on, and ✕ to put it back to listening.
                  const c = s.center;
                  const centerAt = c && ("fixed" in c ? c.fixed : "at" in c && Array.isArray(c.at) ? c.at : null);
                  const centerLabel = !c
                    ? null
                    : "origin" in c
                      ? "Origin"
                      : centerAt
                        ? `(${centerAt[0].toFixed(1)}, ${centerAt[1].toFixed(1)})`
                        : "Sketch point";
                  return (
                    <DraggableDialog
                      className="feature-dialog"
                      style={{ left: "50%", top: 70 }}
                      baseTransform="translateX(-50%)"
                    >
                      <div className="ed-title" data-drag-handle>
                        {s.kind === "linear" ? "Linear pattern" : "Circular pattern"}
                      </div>
                      <div className="ed-hint">{status}</div>
                      {s.kind === "circular" && (
                        <div className="ed-field">
                          <span>Center</span>
                          <PickSlot
                            noun="the center"
                            armed={!s.center}
                            value={centerLabel}
                            clearTitle="Pick a different center"
                            onArm={() => setPatternSession((p) => (p ? { ...p, center: null } : p))}
                          />
                        </div>
                      )}
                      <label className="ed-field">
                        <span>Count</span>
                        <DimValueInput
                          value={s.count}
                          variables={dimVarOptions}
                          onChange={(v) => setPatternSession((p) => (p ? { ...p, count: v } : p))}
                          onSubmit={commitPattern}
                          onCancel={cancelPattern}
                        />
                      </label>
                      {s.kind === "linear" ? (
                        <>
                          <label className="ed-field">
                            <span>ΔX</span>
                            <DimValueInput
                              value={s.dx}
                              variables={dimVarOptions}
                              onChange={(v) => setPatternSession((p) => (p ? { ...p, dx: v } : p))}
                              onSubmit={commitPattern}
                              onCancel={cancelPattern}
                            />
                          </label>
                          <label className="ed-field">
                            <span>ΔY</span>
                            <DimValueInput
                              value={s.dy}
                              variables={dimVarOptions}
                              onChange={(v) => setPatternSession((p) => (p ? { ...p, dy: v } : p))}
                              onSubmit={commitPattern}
                              onCancel={cancelPattern}
                            />
                          </label>
                        </>
                      ) : (
                        <>
                          <div className="ed-modes">
                            <button
                              className={s.mode === "full" ? "active" : ""}
                              title="Full circle: instances at equal 360°/count steps"
                              onClick={() => setPatternSession((p) => (p ? { ...p, mode: "full" } : p))}
                            >
                              Full (360°)
                            </button>
                            <button
                              className={s.mode === "angle" ? "active" : ""}
                              title="Spread the instances across a total sweep angle"
                              onClick={() => setPatternSession((p) => (p ? { ...p, mode: "angle" } : p))}
                            >
                              Angle
                            </button>
                          </div>
                          {s.mode === "angle" && (
                            <>
                              <label className="ed-field">
                                <span>Angle (°)</span>
                                <DimValueInput
                                  value={s.angle}
                                  variables={dimVarOptions}
                                  onChange={(v) => setPatternSession((p) => (p ? { ...p, angle: v } : p))}
                                  onSubmit={commitPattern}
                                  onCancel={cancelPattern}
                                />
                              </label>
                              <label className="ed-field ed-flip" title="Spread ±angle/2 to both sides of the seed">
                                <span>Symmetric</span>
                                <input
                                  type="checkbox"
                                  checked={s.symmetric}
                                  onChange={(ev) =>
                                    setPatternSession((p) => (p ? { ...p, symmetric: ev.target.checked } : p))
                                  }
                                />
                              </label>
                            </>
                          )}
                        </>
                      )}
                      <div className="ed-actions">
                        <button
                          className="ed-primary"
                          onClick={commitPattern}
                          disabled={n === 0 || (s.kind === "circular" && !s.center)}
                        >
                          Done
                        </button>
                        <button onClick={cancelPattern}>Cancel</button>
                      </div>
                    </DraggableDialog>
                  );
                })()}
              {/* Project/Convert tool: a fixed floating prompt. There's no single
              anchor (the user clicks body edges/vertices anywhere), so it sits at
              the top. Done commits the projected previews; ✕/Esc discards them. */}
              {editingSketch && projectSession && (
                <DraggableDialog
                  className="dim-input"
                  style={{ left: "50%", top: 70 }}
                  baseTransform="translateX(-50%)"
                >
                  <label data-drag-handle>Project</label>
                  <span className="dim-status" style={{ padding: "0 6px" }}>
                    {projectSession.previews.length > 0
                      ? `${projectSession.previews.length} projected — select more edges/vertices`
                      : "Select body edges or vertices to project"}
                  </span>
                  <button onClick={commitProject} disabled={projectSession.previews.length === 0}>
                    Done
                  </button>
                  <button className="ghost" onClick={cancelProject}>
                    ✕
                  </button>
                </DraggableDialog>
              )}
              {/* Text tool: once the anchor is clicked, a floating box takes the
              string + height. Enter commits, ✕/Esc cancels. The text is live-
              previewed in the sketch (see renderSketchesWithPreview). */}
              {editingSketch &&
                textDraft &&
                (() => {
                  const a0 = screenOf(textDraft.anchor);
                  return (
                    <DraggableDialog
                      className="dim-input"
                      baseTransform="translate(14px, -130%)"
                      style={{ left: a0.x, top: a0.y }}
                    >
                      <label data-drag-handle>Text</label>
                      <input
                        autoFocus
                        value={textDraft.value}
                        placeholder="Type text…"
                        style={{ width: 120 }}
                        onChange={(ev) => setTextDraft((s) => (s ? { ...s, value: ev.target.value } : s))}
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter") {
                            ev.preventDefault();
                            commitText();
                          }
                        }}
                      />
                      <DimValueInput
                        value={textDraft.height}
                        variables={dimVarOptions}
                        onChange={(v) => setTextDraft((s) => (s ? { ...s, height: v } : s))}
                        onSubmit={commitText}
                        onCancel={() => setTextDraft(null)}
                      />
                      <button onClick={commitText} disabled={!textDraft.value.trim()}>
                        Set
                      </button>
                      <button className="ghost" onClick={() => setTextDraft(null)}>
                        ✕
                      </button>
                    </DraggableDialog>
                  );
                })()}
              {/* Polygon tool: a one-shot floating "Sides" box (like the dimension
              input). The draft is free text; Set (enabled only for an integer in
              3..24) commits the count and closes the box so the next viewport click
              draws. Cancel/✕/Esc just closes it, keeping the previous count. */}
              {editingSketch &&
                sketchTool === "polygon" &&
                polySidesOpen &&
                (() => {
                  const n = Number(polySidesText);
                  const valid = Number.isInteger(n) && n >= 3 && n <= 24;
                  const commit = () => {
                    if (valid) {
                      setPolygonSides(n);
                      setPolySidesOpen(false);
                    }
                  };
                  return (
                    <DraggableDialog
                      className="dim-input"
                      style={{ left: "50%", top: 70 }}
                      baseTransform="translateX(-50%)"
                    >
                      <label data-drag-handle>Sides</label>
                      <input
                        autoFocus
                        value={polySidesText}
                        onChange={(e) => setPolySidesText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commit();
                          else if (e.key === "Escape") setPolySidesOpen(false);
                        }}
                      />
                      <button onClick={commit} disabled={!valid}>
                        Set
                      </button>
                      <button className="ghost" onClick={() => setPolySidesOpen(false)}>
                        ✕
                      </button>
                    </DraggableDialog>
                  );
                })()}
              {dimFrame && dimSpecs.length > 0 && (
                <DimensionOverlay
                  frame={dimFrame}
                  specs={dimSpecs}
                  centroid={dimCentroid}
                  viewApiRef={viewApiRef}
                  onEdit={editConstraint}
                  onDelete={deleteConstraint}
                />
              )}
              {hudMsg && (
                // Nudged below the sketch/pick banner when one is up, so it doesn't
                // land on top of it — they share the top-centre slot.
                <div className={"sketch-msg" + (editingSketch || picking ? " below-banner" : "")} role="alert">
                  ⚠ {hudMsg}
                </div>
              )}
              {/* Named views (Top/Front/Right/…) + iso corners live on the on-canvas
              navigation gizmo (see Viewport.tsx). This small Home button, tucked
              at the gizmo's bottom-right, snaps to the iso view zoomed to fit
              every body in the scene. */}
              <button
                className="view-reset"
                title={`Home — iso view, fit all (${shortcutName("view.home")})`}
                onClick={() => viewApiRef.current?.homeView()}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 10.5 12 3l9 7.5" />
                  <path d="M5 9.5V20h14V9.5" />
                  <path d="M9.5 20v-6h5v6" />
                </svg>
              </button>
              {/* Its key cap hangs just below it — the row to its left is full of
              its peers. Hidden while sketching, where H isn't bound to Home. */}
              {showShortcuts && !editingSketch && (
                <span className="kbd-hint view-reset-kbd" aria-hidden="true">
                  {shortcutHint("view.home")}
                </span>
              )}
              {/* Perspective/orthographic toggle — a peer of Home/Section in the view-
              controls corner. View-only (the camera swap lives in the viewport API);
              the icon shows a box in one-point perspective, filled while active. */}
              <button
                className={"view-reset perspective-toggle" + (perspective ? " active" : "")}
                title={
                  perspective
                    ? "Perspective view: on — click for orthographic"
                    : "Orthographic view — click for perspective"
                }
                aria-pressed={perspective}
                onClick={() => {
                  const next = !perspective;
                  setPerspective(next);
                  viewApiRef.current?.setProjection(next ? "perspective" : "orthographic");
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  {/* Cube seen from a front corner (perspective feel via the asymmetric
                  top). Outer silhouette, then the 3 inner edges from the near
                  top-corner — each ends exactly on a silhouette vertex, so nothing
                  dangles. */}
                  <path d="M4 8 12 5 20 7 20 16 12 21 4 18Z" />
                  <path d="M12 11 4 8M12 11 20 7M12 11 12 21" />
                </svg>
              </button>
              {/* Section view toggle: a peer of Home in the same view-controls corner
              (not a modeling op — no undo, no timeline; see SectionViewState).
              Dragging the plane's own on-canvas handle changes the offset; this
              button only turns the feature on/off. */}
              <button
                className={"view-reset section-view-toggle" + (sectionView.enabled ? " active" : "")}
                title={
                  sectionView.enabled
                    ? "Section view: on — click to turn off"
                    : "Section view: cut through the model to see the interior"
                }
                aria-pressed={sectionView.enabled}
                onClick={() => setSectionView((s) => ({ ...s, enabled: !s.enabled }))}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="5" y="4" width="14" height="16" rx="1" />
                  <path d="M2 12h20" />
                </svg>
              </button>
              {sectionView.enabled && (
                <div className="section-view-panel" title="Section view">
                  <span className="section-view-label">{planeRefLabel(sectionView.ref)}</span>
                  <input
                    type="number"
                    className="section-view-offset"
                    value={sectionView.offset.toFixed(2)}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v)) setSectionView((s) => ({ ...s, offset: v }));
                    }}
                  />
                  <button
                    className={sectionView.flip ? "active" : ""}
                    title="Flip which side is kept"
                    onClick={() => setSectionView((s) => ({ ...s, flip: !s.flip }))}
                  >
                    ⇅ Flip
                  </button>
                  {/* The one arming affordance outside a dialog. It follows the same
                  vocabulary as the pick slots: the label stays "Select …" and a
                  dashed pulse says it's waiting; clicking again calls the pick
                  off. */}
                  <button
                    className={picking && pickPurpose === "sectionPlane" ? "arming" : undefined}
                    title="Pick a different plane or face to cut through"
                    onClick={() => {
                      if (picking && pickPurpose === "sectionPlane") {
                        setPicking(false);
                        setPickPurpose("sketch");
                        return;
                      }
                      setPickPurpose("sectionPlane");
                      setPicking(true);
                    }}
                  >
                    ⌖ Select plane
                  </button>
                </div>
              )}
              {!editingSketch && !picking && (
                <div className="sel-filters" title="Selection filters — what a click can pick">
                  <span className="sel-filters-label">Selection filters</span>
                  <div className="sel-filters-row">
                    {(["body", "face", "edge", "vertex"] as const).map((k) => (
                      <button
                        key={k}
                        className={selFilter[k] ? "active" : ""}
                        onClick={() => setSelFilter((f) => ({ ...f, [k]: !f[k] }))}
                      >
                        {k}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {isolatedBodyId && (
                <div className="isolate-banner">
                  <span>
                    Isolated · <strong>{doc.features.find((f) => f.id === isolatedBodyId)?.name ?? "body"}</strong>
                  </span>
                  <button onClick={() => setIsolatedBodyId(null)}>Exit isolate</button>
                </div>
              )}
              {editingSketch ? (
                <div className="sketch-banner">
                  <span>
                    Editing <strong>{editingSketch.name}</strong> · {planeRefLabel(editingSketch.plane)}
                  </span>
                  <button onClick={finishSketch}>Finish sketch ⏎</button>
                </div>
              ) : picking && !anyDialogOpen ? (
                // A modal OR a dialog, never both. When a dialog armed this pick it
                // is already showing the request — a dashed, pulsing "Select an
                // axis" slot — and the banner just repeated it lower down the
                // screen with a second Cancel button that meant something subtly
                // different. The banner is now only for the picks that have no
                // dialog behind them: starting a sketch, and the section plane.
                <div className="sketch-banner pick">
                  <span>
                    {/* Only the picks with no dialog behind them can reach this
                    banner now — starting a sketch, and the section plane. Every
                    other purpose (revolve/pattern/transform axes, the mirror
                    plane, the reference plane's base) is armed BY a dialog, and
                    that dialog's own slot does the asking. TypeScript proves
                    it: narrow on `!anyDialogOpen` and `planeDialog` is `never`,
                    which is what flagged the dead branches this replaced. */}
                    {pickPurpose === "sectionPlane"
                      ? "Select a plane or planar face to cut the section through"
                      : "Select a plane or planar face for the sketch"}
                  </span>
                  <button
                    onClick={() => {
                      setPicking(false);
                      if (pickPurpose !== "sketch") setPickPurpose("sketch");
                    }}
                  >
                    Cancel (Esc)
                  </button>
                </div>
              ) : null}
              {extrudeDialog && (
                <ExtrudeDialog
                  editing={!!extrudeDialog.editId}
                  x={extrudeDialog.x}
                  y={extrudeDialog.y}
                  groups={extrudeProfileGroups}
                  profileCount={extrudeDialogProfiles.length}
                  arming={extrudeDialog.arming}
                  hasPicks={extrudeDialog.picks.length > 0}
                  mode={extrudeDialog.mode}
                  extent={extrudeDialog.extent}
                  needsTarget={extrudeNeedsTarget}
                  targetId={extrudeDialog.targetId ?? null}
                  targetOptions={booleanCandidates}
                  distance={extrudeDialog.distance}
                  flip={extrudeDialog.flip}
                  upToLabel={
                    extrudeDialog.upTo
                      ? `On ${doc.features.find((f) => f.id === extrudeDialog.upTo!.featureId)?.name ?? "body"}`
                      : null
                  }
                  faceArmed={pickingUpFace}
                  offset={extrudeDialog.offset}
                  onOffsetChange={(offset) => setExtrudeDialog((d) => (d ? { ...d, offset } : d))}
                  message={extrudeDistanceCheck.error ?? extrudeOffsetError ?? extrudePreviewError}
                  confirmDisabled={
                    extrudeDialogProfiles.length === 0 ||
                    !!extrudeOffsetError ||
                    (extrudeDialog.mode !== "new" && !extrudeTargetSatisfied) ||
                    (extrudeDialog.extent === "upToFace" && !extrudeDialog.upTo) ||
                    !extrudeDistanceSatisfied
                  }
                  onToggleArming={() => {
                    // The two slots read the same click stream and the face is checked
                    // first, so asking for profiles has to take the stream back —
                    // otherwise the button lights up and the clicks still go to the face.
                    if (pickingUpFace) setPickingUpFace(false);
                    setExtrudeDialog((d) => (d ? { ...d, arming: !d.arming } : d));
                  }}
                  onModeChange={(mode) =>
                    setExtrudeDialog((d) =>
                      // Through All is only meaningful for a cut (Remove); switching to
                      // New or Add drops it back to Blind.
                      d
                        ? {
                            ...d,
                            mode,
                            modeTouched: true,
                            extent: mode !== "remove" && d.extent === "throughAll" ? "blind" : d.extent,
                          }
                        : d,
                    )
                  }
                  onTargetChange={(targetId) =>
                    setExtrudeDialog((d) => (d ? { ...d, targetId, modeTouched: true } : d))
                  }
                  onExtentChange={(extent) => {
                    // Arming the face pick takes the click stream away from the profile
                    // list (handlePick checks pickingUpFace FIRST), so it must not
                    // happen while the profile slot is still the one with a job to do:
                    // with no profile picked, both slots glowed and the face silently
                    // won every click. The profile comes first, always; the face arms
                    // when the extent asks for it AND there is something to extrude —
                    // and then the profile list stands down so only one slot is live.
                    const armFace = extent === "upToFace" && extrudeDialogProfiles.length > 0;
                    setExtrudeDialog((d) => (d ? { ...d, extent, ...(armFace ? { arming: false } : {}) } : d));
                    setPickingUpFace(armFace);
                    // This is still a <select> arming a viewport pick — the shape whose
                    // first canvas click gets swallowed on macOS (see the Transform
                    // dialog's axis control). It no longer bites on the path people
                    // actually hit, because with no profile yet the dropdown arms
                    // nothing at all; the remaining path is switching the extent AFTER
                    // picking a profile. If it ever resurfaces, this control has to stop
                    // being a <select> the way Transform's, Pattern's and Mirror's did.
                    if (extent === "upToFace") releaseFocus();
                  }}
                  onArmFace={() =>
                    setPickingUpFace((v) => {
                      if (!v) setExtrudeDialog((d) => (d ? { ...d, arming: false } : d));
                      return !v;
                    })
                  }
                  onClearFace={() => {
                    setExtrudeDialog((d) => (d ? { ...d, upTo: null, arming: false } : d));
                    setPickingUpFace(true);
                  }}
                  onDistanceChange={(distance) => setExtrudeDialog((d) => (d ? { ...d, distance } : d))}
                  onFlipChange={(flip) => setExtrudeDialog((d) => (d ? { ...d, flip } : d))}
                  onConfirm={createExtrude}
                  onEscape={() => {
                    if (pickingUpFace) setPickingUpFace(false);
                    else if (extrudeDialog.arming) setExtrudeDialog((d) => (d ? { ...d, arming: false } : d));
                    else closeExtrudeDialog();
                  }}
                  onCancel={closeExtrudeDialog}
                />
              )}
              {dressUp.dialog &&
                (() => {
                  const d = dressUp.dialog;
                  // Synchronous validation (empty / unparseable / ≤ 0) is instant and
                  // kernel-free; the async geometry error (size too big) lives in
                  // `dressUp.error`. Show whichever applies; empty stays silent.
                  const sv = validateDressUpDialog(d, resolved.scope);
                  // Nothing picked yet is not an ERROR — the dialog opened that way
                  // on purpose — so it only holds the primary button, silently.
                  const targets = dressUp.targets;
                  const bodyLabel = (id: string) =>
                    isSubPart(id)
                      ? partAppearance(doc, id, DEFAULT_SOLID_COLOR).name
                      : (doc.features.find((f) => f.id === id)?.name ?? "Body");
                  return (
                    <DressUpDialog
                      op={dressUp.dialog.op}
                      editing={!!dressUp.dialog.editId}
                      x={dressUp.dialog.x}
                      y={dressUp.dialog.y}
                      groups={buildDressUpGroups(
                        dressUp.dialog.stored.map((t, i) => ({
                          targetId: t.targetId,
                          edges: t.edges.length,
                          faces: t.faces?.length ?? 0,
                          onRemove: () =>
                            dressUp.setDialog((d) => (d ? { ...d, stored: d.stored.filter((_, k) => k !== i) } : d)),
                        })),
                        dressUp.dialog.picks.map((p, index) => ({
                          bodyId: dressUpPickBody(p),
                          kind: p.kind === "edge" ? ("edge" as const) : ("face" as const),
                          onRemove: () =>
                            dressUp.setDialog((d) => (d ? { ...d, picks: d.picks.filter((_, k) => k !== index) } : d)),
                        })),
                        bodyLabel,
                      )}
                      bodyCount={targets.length}
                      summary={dressUpCountLabel(targets)}
                      arming={dressUp.dialog.arming}
                      hasPicks={dressUp.dialog.picks.length > 0}
                      size={dressUp.dialog.size}
                      angle={dressUp.dialog.angle}
                      flip={dressUp.dialog.flip}
                      message={sv.value === null ? sv.error : dressUp.error}
                      confirmDisabled={sv.value === null || !!dressUp.error || targets.length === 0}
                      onToggleArming={() => dressUp.setDialog((d) => (d ? { ...d, arming: !d.arming } : d))}
                      onSizeChange={(size) => dressUp.setDialog((d) => (d ? { ...d, size } : d))}
                      onAngleChange={(angle) => dressUp.setDialog((d) => (d ? { ...d, angle } : d))}
                      onFlipChange={(flip) => dressUp.setDialog((d) => (d ? { ...d, flip } : d))}
                      onConfirm={dressUp.confirm}
                      onEscape={() => {
                        if (d.arming) dressUp.setDialog((p) => (p ? { ...p, arming: false } : p));
                        else dressUp.close();
                      }}
                      onCancel={dressUp.close}
                    />
                  );
                })()}
              {shell.dialog &&
                (() => {
                  const d = shell.dialog;
                  // Synchronous validation (empty / unparseable / ≤ 0) is instant and
                  // kernel-free; the async geometry error (thickness too big) lives in
                  // `shell.error`. Show whichever applies; empty stays silent.
                  const sv = validateShellThickness(d.thickness, resolved.scope);
                  // Persistent face names are scoped by the body that owns them
                  // ("<featureId>/-y"), so drop that prefix rather than showing the
                  // user a raw UUID. Anything else (a re-matched or renamed face)
                  // shows as-is.
                  const faceLabel = (n: string) =>
                    d.targetId && n.startsWith(`${d.targetId}/`) ? n.slice(d.targetId.length + 1) : n;
                  return (
                    <ShellDialog
                      editing={!!d.editId && !d.createdId}
                      bodyLabel={d.targetId ? (doc.features.find((f) => f.id === d.targetId)?.name ?? "Body") : null}
                      bodyArmed={d.arming === "body"}
                      faces={d.faces.map((name) => ({ name, label: faceLabel(name) }))}
                      facesArmed={d.arming === "faces"}
                      thickness={d.thickness}
                      message={sv.value === null ? sv.error : shell.error}
                      confirmDisabled={!d.targetId || sv.value === null || !!shell.error}
                      busy={shell.busy}
                      onArmBody={() => shell.setDialog((p) => (p ? { ...p, arming: "body" } : p))}
                      onToggleFaces={() =>
                        shell.setDialog((p) => (p ? { ...p, arming: p.arming === "faces" ? null : "faces" } : p))
                      }
                      onRemoveFace={(name) =>
                        shell.setDialog((p) => {
                          if (!p) return p;
                          const at = p.faces.indexOf(name);
                          // `faces` and `faceRefs` are parallel arrays, so a face has
                          // to leave both at the same index or the fingerprints
                          // silently start describing the wrong names.
                          return at === -1
                            ? p
                            : {
                                ...p,
                                faces: p.faces.filter((_, i) => i !== at),
                                faceRefs: p.faceRefs.filter((_, i) => i !== at),
                              };
                        })
                      }
                      onThicknessChange={(thickness) => shell.setDialog((p) => (p ? { ...p, thickness } : p))}
                      onConfirm={shell.confirm}
                      onEscape={() => {
                        if (d.arming) shell.setDialog((p) => (p ? { ...p, arming: null } : p));
                        else shell.close();
                      }}
                      onCancel={shell.close}
                    />
                  );
                })()}
              {revolve.dialog &&
                (() => {
                  const prof = revolve.dialog.profile;
                  const profileLabel = !prof
                    ? null
                    : prof.kind === "bodyFace"
                      ? (doc.features.find((f) => f.id === prof.featureId)?.name ?? "Body") + " · face"
                      : (doc.features.find((f) => f.id === prof.sketchId)?.name ?? "Region");
                  const ax = revolve.dialog.axis;
                  const axisLabel = !ax
                    ? null
                    : "plane" in ax
                      ? planeRefLabel(ax.plane)
                      : "face" in ax
                        ? (doc.features.find((f) => f.id === ax.face.featureId)?.name ?? "Body") + " · face"
                        : "edge" in ax
                          ? (doc.features.find((f) => f.id === ax.edge.featureId)?.name ?? "Body") + " · edge"
                          : (doc.features.find((f) => f.id === ax.sketchId)?.name ?? "Sketch") + " · line";
                  return (
                    <RevolveDialog
                      editing={!!revolve.dialog.editId}
                      x={revolve.dialog.x}
                      y={revolve.dialog.y}
                      profileLabel={profileLabel}
                      profileArmed={revolve.dialog.armed === "profile"}
                      axisLabel={axisLabel}
                      axisArmed={picking && pickPurpose === "revolveAxis"}
                      mode={revolve.dialog.mode}
                      degrees={revolve.dialog.degrees}
                      symmetric={revolve.dialog.symmetric}
                      previewError={revolve.previewError}
                      onArmProfile={() => revolve.armProfile()}
                      onClearProfile={() => revolve.armProfile(true)}
                      onArmAxis={revolve.armAxis}
                      onClearAxis={() => {
                        revolve.setDialog((d) => (d ? { ...d, axis: null } : d));
                        revolve.armAxis();
                      }}
                      onModeChange={(mode) => revolve.setDialog((d) => (d ? { ...d, mode } : d))}
                      onDegreesChange={(degrees) => revolve.setDialog((d) => (d ? { ...d, degrees } : d))}
                      onSymmetricChange={(symmetric) => revolve.setDialog((d) => (d ? { ...d, symmetric } : d))}
                      onConfirm={revolve.confirm}
                      onCancel={revolve.close}
                    />
                  );
                })()}
              {gear.dialog &&
                (() => {
                  const d = gear.dialog;
                  const draft = { id: d.editId ?? "__gear_draft__", plane: d.plane, ...d.settings };
                  let readout = null;
                  let readoutError: string | null = null;
                  try {
                    readout = gearReadout(doc, draft, resolved.scope, resolved.planeFrames);
                  } catch (err) {
                    readoutError = String((err as Error).message ?? err);
                  }
                  const error = readoutError ?? (d.editId ? (resolved.errors[d.editId] ?? null) : gear.previewError);
                  return (
                    <GearDialog
                      editing={!!d.editId}
                      settings={d.settings}
                      locationLabel={gearLocationLabel(d.plane, d.settings.center, doc)}
                      defaultLocation={d.defaultPlane}
                      locating={d.locating}
                      advanced={d.advanced}
                      meshOptions={meshCandidates(doc, d.editId, d.settings.gearType)}
                      meshName={doc.features.find((f) => f.id === d.settings.meshWith)?.name}
                      readout={readout}
                      error={error?.replace(/^(gear|rack): /, "") ?? null}
                      onArmLocation={gear.armLocation}
                      onChange={gear.update}
                      onSizeBy={gear.setSizeBy}
                      onParam={gear.updateParam}
                      onToggleAdvanced={() => gear.setDialog((g) => (g ? { ...g, advanced: !g.advanced } : g))}
                      onConfirm={confirmGear}
                      onCancel={gear.close}
                    />
                  );
                })()}
              {hole.dialog &&
                (() => {
                  const d = hole.dialog;
                  let dims: HoleDims | null = null;
                  let dimsError: string | null = null;
                  try {
                    dims = holeDims(d.settings, resolved.scope);
                    lastHoleDims.current = dims;
                  } catch (err) {
                    dimsError = String((err as Error).message ?? err);
                  }
                  const error = dimsError ?? (d.editId ? (resolved.errors[d.editId] ?? null) : hole.previewError);
                  return (
                    <HoleDialog
                      editing={!!d.editId}
                      settings={d.settings}
                      armed={d.armed}
                      partOptions={booleanCandidates}
                      dims={dims ?? lastHoleDims.current}
                      error={error?.replace(/^hole: /, "") ?? null}
                      onArm={hole.setArmed}
                      targetLabels={(d.settings.points ?? []).map((p) =>
                        gearLocationLabel({ kind: "datum", id: "plane-top" }, p, doc),
                      )}
                      onRemoveTarget={(i) => hole.setPoints((d.settings.points ?? []).filter((_, k) => k !== i))}
                      onRemovePart={hole.togglePart}
                      onHoverTarget={setHoleRowHover}
                      onHoverPart={setHolePartHover}
                      onAllParts={hole.allParts}
                      onChange={hole.update}
                      onParam={hole.updateParam}
                      onConfirm={hole.confirm}
                      onCancel={hole.close}
                    />
                  );
                })()}
              {screw.dialog &&
                (() => {
                  const d = screw.dialog;
                  // One row per screw, in part order: the Hole's (less any
                  // left out), then each spot.
                  const screwRows: {
                    key: string;
                    label: string;
                    remove: { hole: number; count: number } | { point: number };
                  }[] = [];
                  const inHole = doc.features.find((f) => f.id === d.settings.holeId);
                  if (inHole?.type === "hole") {
                    let count = 0;
                    try {
                      count = holePlacement(
                        inHole,
                        (id) => doc.features.find((f): f is SketchFeature => f.id === id && f.type === "sketch"),
                        resolved.planeFrames,
                      ).holes.length;
                    } catch {
                      // a Hole that doesn't place lists no screws
                    }
                    for (let i = 0; i < count; i++)
                      if (!d.settings.skipHoles?.includes(i))
                        screwRows.push({
                          key: `h${i}`,
                          label: `${inHole.name} · hole ${i + 1}`,
                          remove: { hole: i, count },
                        });
                  }
                  (d.settings.points ?? []).forEach((p, i) =>
                    screwRows.push({
                      key: `p${i}`,
                      label: gearLocationLabel({ kind: "datum", id: "plane-top" }, p, doc),
                      remove: { point: i },
                    }),
                  );
                  const size = screwSize(doc, d.settings);
                  let dims: ScrewDims | null = null;
                  let dimsError: string | null = null;
                  try {
                    dims = screwDims(
                      d.settings.head,
                      size,
                      evaluateExpression(d.settings.params.length, resolved.scope),
                    );
                    lastScrewDims.current = dims;
                  } catch (err) {
                    dimsError = String((err as Error).message ?? err);
                  }
                  const error = dimsError ?? (d.editId ? (resolved.errors[d.editId] ?? null) : screw.previewError);
                  return (
                    <ScrewDialog
                      editing={!!d.editId}
                      settings={d.settings}
                      effectiveSize={size}
                      defaultLocation={!d.settings.holeId && !d.settings.points?.length}
                      locating={d.locating}
                      holeName={doc.features.find((f) => f.id === d.settings.holeId)?.name}
                      rows={screwRows.map(({ key, label }) => ({ key, label }))}
                      onRemoveRow={(i) => screw.removeLocation(screwRows[i].remove)}
                      onHoverRow={setScrewRowHover}
                      dims={dims ?? lastScrewDims.current}
                      clearance={(() => {
                        try {
                          return evaluateExpression(d.settings.params.clearance ?? "0", resolved.scope);
                        } catch {
                          return undefined;
                        }
                      })()}
                      error={error?.replace(/^screw: /, "") ?? null}
                      onArmLocations={screw.armLocations}
                      onClearLocations={screw.clearLocations}
                      onChange={screw.update}
                      onParam={screw.updateParam}
                      onConfirm={screw.confirm}
                      onCancel={screw.close}
                    />
                  );
                })()}
              {thread.dialog &&
                (() => {
                  const d = thread.dialog;
                  let dims: ThreadDims | null = null;
                  let dimsError: string | null = null;
                  try {
                    dims = threadDims(d.settings, resolved.scope, d.side);
                    lastThreadDims.current = dims;
                  } catch (err) {
                    dimsError = String((err as Error).message ?? err);
                  }
                  const error = dimsError ?? (d.editId ? (resolved.errors[d.editId] ?? null) : thread.previewError);
                  const part = d.face ? partAppearance(doc, d.face.featureId, DEFAULT_SOLID_COLOR).name : null;
                  const faceLabel =
                    d.face &&
                    (d.faceDiameter !== null
                      ? `${d.side === "internal" ? "Hole" : "Cylinder"} Ø${Math.round(d.faceDiameter * 100) / 100} · ${part}`
                      : `${d.side === "internal" ? "Hole" : "Cylinder"} · ${part}`);
                  return (
                    <ThreadDialog
                      editing={!!d.editId}
                      settings={d.settings}
                      side={d.side}
                      faceLabel={faceLabel}
                      matched={d.matched}
                      slot={d.slot}
                      dims={dims ?? lastThreadDims.current}
                      error={error?.replace(/^thread: /, "") ?? null}
                      onArm={thread.arm}
                      onClearMatch={thread.clearMatch}
                      onChange={thread.update}
                      onParam={thread.updateParam}
                      onConfirm={thread.confirm}
                      onCancel={thread.close}
                    />
                  );
                })()}
              {sweepDialog && (
                <SweepDialog
                  profileLabel={sweepDialog.profile ? `${sketchName(sweepDialog.profile.sketchId)} · region` : null}
                  pathLabel={sweepDialog.path ? `${sketchName(sweepDialog.path.sketchId)} · path` : null}
                  armed={sweepDialog.armed}
                  onArm={(slot) => setSweepDialog((d) => (d ? { ...d, armed: slot } : d))}
                  onClear={(slot) => setSweepDialog((d) => (d ? { ...d, [slot]: null, armed: slot } : d))}
                  onConfirm={createSweep}
                  onCancel={closeSweep}
                />
              )}
              {loftDialog && (
                <LoftDialog
                  sections={loftDialog.sections.map((s, i) => ({
                    key: `${s.sketchId}/${s.regionId}`,
                    label: `${i + 1}. ${sketchName(s.sketchId)} · region`,
                  }))}
                  arming={loftDialog.arming}
                  onToggleArming={() => setLoftDialog((d) => (d ? { ...d, arming: !d.arming } : d))}
                  onRemoveSection={(i) =>
                    setLoftDialog((d) => (d ? { ...d, sections: d.sections.filter((_, k) => k !== i) } : d))
                  }
                  onConfirm={createLoft}
                  onCancel={closeLoft}
                />
              )}
              {dxfDialog && (
                <DxfImportDialog
                  fileName={dxfDialog.fileName}
                  total={dxfDialog.preview.total}
                  skipped={dxfDialog.preview.skipped}
                  planeKey={dxfDialog.planeKey}
                  planeOptions={[
                    { key: "datum:plane-top", label: "Top" },
                    { key: "datum:plane-front", label: "Front" },
                    { key: "datum:plane-right", label: "Right" },
                    ...userPlanes.map((pl) => ({ key: `plane:${pl.id}`, label: pl.name })),
                  ]}
                  unitsKey={dxfDialog.unitsKey}
                  onPlaneChange={(key) => setDxfDialog((d) => (d ? { ...d, planeKey: key } : d))}
                  onUnitsChange={(key) => setDxfDialog((d) => (d ? { ...d, unitsKey: key } : d))}
                  onConfirm={confirmDxfImport}
                  onCancel={() => setDxfDialog(null)}
                />
              )}
              {datumDialog && (
                <DatumPlaneDialog
                  key={datumDialog.id}
                  label={PLANES[datumDialog.id].label}
                  image={planeImageSection}
                  onConfirm={confirmDatumDialog}
                  onCancel={closeDatumDialog}
                />
              )}
              {planeDialog && (
                <PlaneDialog
                  editing={!!planeDialog.editId}
                  method={planeDialog.method}
                  baseLabel={planeDialog.base ? planeRefLabel(planeDialog.base) : null}
                  baseArmed={planePick === "base"}
                  refBLabel={planeDialog.refB ? planeRefLabel(planeDialog.refB) : null}
                  refBArmed={planePick === "refB"}
                  offset={planeDialog.offset}
                  angleAxis={planeDialog.angleAxis}
                  angle={planeDialog.angle}
                  pointCount={planeDialog.points.length}
                  pointsArmed={planePick === "point"}
                  image={planeImageSection}
                  onMethodChange={(method) => {
                    setPlaneDialog((d) => (d ? { ...d, method } : d));
                    // Arm the first pick the method needs: a plane/face for all but
                    // "through", which collects vertices/sketch points via clicks.
                    armPlanePick(method === "through" ? "point" : "base");
                  }}
                  onArmBase={() => armPlanePick("base")}
                  onClearBase={() => {
                    setPlaneDialog((d) => (d ? { ...d, base: null } : d));
                    armPlanePick("base");
                  }}
                  onArmRefB={() => armPlanePick("refB")}
                  onClearRefB={() => {
                    setPlaneDialog((d) => (d ? { ...d, refB: null } : d));
                    armPlanePick("refB");
                  }}
                  onOffsetChange={(offset) => setPlaneDialog((d) => (d ? { ...d, offset } : d))}
                  onAngleAxisChange={(angleAxis) => setPlaneDialog((d) => (d ? { ...d, angleAxis } : d))}
                  onAngleChange={(angle) => setPlaneDialog((d) => (d ? { ...d, angle } : d))}
                  onArmPoints={() => armPlanePick("point")}
                  onClearPoints={() => {
                    setPlaneDialog((d) => (d ? { ...d, points: [] } : d));
                    armPlanePick("point");
                  }}
                  onConfirm={createPlane}
                  onCancel={closePlaneDialog}
                />
              )}
              {editingTransform && (
                <TransformDialog
                  name={editingTransform.name}
                  at={transform.panelAt ?? null}
                  mode={transform.mode}
                  values={{
                    tx: transform.live ? formatRounded3(transform.live.tx) : editingTransform.tx,
                    ty: transform.live ? formatRounded3(transform.live.ty) : editingTransform.ty,
                    tz: transform.live ? formatRounded3(transform.live.tz) : editingTransform.tz,
                    scale: transform.live ? formatRounded3(transform.live.scale) : editingTransform.scale,
                    angle: transform.live ? formatRounded3(transform.live.angle) : editingTransform.angle,
                  }}
                  pickedAxis={transform.pickedAxis}
                  axisArmed={transform.axisPicking}
                  axisLabel={transformAxisLabel(editingTransform.axis, doc)}
                  worldAxis={typeof editingTransform.axis === "string" ? editingTransform.axis : null}
                  copy={editingTransform.copy}
                  onModeChange={transform.setMode}
                  onParamChange={(field, value) =>
                    setDoc(updateParam(doc, editingTransform.id, field, value), `param:${editingTransform.id}:${field}`)
                  }
                  onUseWorldAxis={() => {
                    transform.cancelAxisPick();
                    // Falling back to a world direction: keep the one the feature
                    // already held, or Z for a feature coming off a picked line
                    // (which has no direction of its own).
                    if (typeof editingTransform.axis !== "string") {
                      setDoc(setTransform(doc, editingTransform.id, { axis: "z" }));
                    }
                  }}
                  onArmAxis={transform.armAxis}
                  onClearAxis={() => {
                    // Back to a world direction, then straight into re-picking — an
                    // empty slot would leave no rotation.
                    setDoc(setTransform(doc, editingTransform.id, { axis: "z" }));
                    transform.armAxis();
                  }}
                  onCopyChange={(copy) => setDoc(updateParam(doc, editingTransform.id, "copy", String(copy)))}
                  onConfirm={transform.finish}
                  onCancel={transform.cancel}
                />
              )}
              {transform.arming && !transform.editing && (
                <TransformArmingDialog
                  at={transform.panelAt ?? null}
                  mode={transform.arming.mode}
                  onModeChange={transform.setArmingMode}
                  onCancel={transform.cancelArming}
                />
              )}
              {measure && <MeasurePanel info={measure} />}
            </main>
          </div>
          {booleanDialog && (
            <BooleanDialog
              op={booleanDialog.op}
              editing={!!booleanDialog.editId}
              candidates={booleanCandidates}
              nameOf={(id) => partAppearance(doc, id, DEFAULT_SOLID_COLOR).name}
              operandIds={booleanDialog.operandIds}
              base={booleanDialog.base}
              tools={booleanDialog.tools}
              armed={booleanDialog.armed}
              offset={booleanDialog.offset}
              keepTools={booleanDialog.keepTools}
              offsetError={booleanOffsetError}
              onOffsetChange={(offset) => setBooleanDialog((d) => (d ? { ...d, offset } : d))}
              onKeepToolsChange={(keepTools) => setBooleanDialog((d) => (d ? { ...d, keepTools } : d))}
              onOpChange={setBooleanOp}
              onArm={(slot) => setBooleanDialog((d) => (d ? { ...d, armed: slot } : d))}
              onRemoveOperand={(id) =>
                setBooleanDialog((d) => (d ? { ...d, operandIds: d.operandIds.filter((x) => x !== id) } : d))
              }
              onClearBase={() => setBooleanDialog((d) => (d ? { ...d, base: null, armed: "base" } : d))}
              onRemoveTool={(id) => setBooleanDialog((d) => (d ? { ...d, tools: d.tools.filter((x) => x !== id) } : d))}
              onConfirm={confirmBoolean}
              onCancel={closeBooleanDialog}
            />
          )}
          {mirrorDialog && (
            <MirrorDialog
              editing={!!mirrorDialog.editId}
              targetLabel={
                mirrorDialog.targetId
                  ? (doc.features.find((f) => f.id === mirrorDialog.targetId)?.name ?? "Body")
                  : null
              }
              targetArmed={mirrorDialog.arming === "target"}
              planeLabel={mirrorDialog.plane ? mirrorPlaneLabel(mirrorDialog.plane, doc) : null}
              planeArmed={picking && pickPurpose === "mirrorPlane"}
              onArmTarget={armMirrorTarget}
              onClearTarget={() => armMirrorTarget(true)}
              onArmPlane={armMirrorPlane}
              onClearPlane={() => {
                setMirrorDialog((d) => (d ? { ...d, plane: null } : d));
                armMirrorPlane();
              }}
              onConfirm={createMirror}
              onCancel={closeMirror}
            />
          )}
          {pattern.dialog &&
            (() => {
              const d = pattern.dialog;
              const nameOf = (id: string, fallback: string) => doc.features.find((f) => f.id === id)?.name ?? fallback;
              /** How a PICKED reference reads in its slot (a world one never gets here
               *  — the X/Y/Z row says which axis it is). */
              const refLabel = (ref: PatternDirRef | PatternAxisRef) =>
                "face" in ref
                  ? nameOf(ref.face.featureId, "Body") + " · face"
                  : "world" in ref
                    ? `World ${ref.world.toUpperCase()}`
                    : nameOf(ref.sketchId, "Sketch") + " · line";
              /** Which KIND of reference a slot currently holds — a world axis, a
               *  picked one, or nothing yet. A slot reads as "picked" while its pick is
               *  merely ARMED too, so the control shows what you're in the middle of
               *  choosing rather than snapping back the moment you arm it. */
              const control = (slot: "dir1" | "dir2" | "axis", ref: PatternDirRef | PatternAxisRef | null) => ({
                kind:
                  d.arming === slot || (ref && !("world" in ref))
                    ? ("picked" as const)
                    : ref
                      ? ("world" as const)
                      : null,
                label: ref && !("world" in ref) ? refLabel(ref) : null,
                armed: picking && d.arming === slot,
                worldAxis: ref && "world" in ref ? ref.world : null,
                onUseWorld: () => pattern.setWorldRef(slot, ref),
                onWorldAxisChange: (ax: "x" | "y" | "z") => pattern.setWorldRef(slot, ref, ax),
                onArmPick: () => pattern.armPick(slot),
                onClearPick: () => pattern.clearRef(slot),
              });
              return (
                <PatternDialog
                  editing={!!d.editId}
                  kind={d.kind}
                  targetLabel={d.targetId ? nameOf(d.targetId, "Body") : null}
                  targetArmed={d.arming === "target"}
                  dir1={control("dir1", d.dir1)}
                  dir2={control("dir2", d.dir2)}
                  axis={control("axis", d.axis)}
                  count1={d.count1}
                  spacing1={d.spacing1}
                  flip1={d.flip1}
                  dir2on={d.dir2on}
                  count2={d.count2}
                  spacing2={d.spacing2}
                  flip2={d.flip2}
                  count={d.count}
                  mode={d.mode}
                  angle={d.angle}
                  symmetric={d.symmetric}
                  axisIsFace={!!d.axis && "face" in d.axis}
                  warning={pattern.warning}
                  confirmDisabled={!!pattern.warning || (d.kind === "circular" && !d.axis)}
                  onKindChange={pattern.setKind}
                  onArmTarget={pattern.armTarget}
                  onFieldChange={(field, value) =>
                    pattern.setDialog((prev) => (prev ? { ...prev, [field]: value } : prev))
                  }
                  onFlagChange={(field, value) =>
                    pattern.setDialog((prev) =>
                      prev
                        ? {
                            ...prev,
                            [field]: value,
                            // Collapsing or opening the second direction drops a ref
                            // pick, but never the BODY arming.
                            ...(field === "dir2on" ? { arming: prev.arming === "target" ? "target" : null } : {}),
                          }
                        : prev,
                    )
                  }
                  onModeChange={(mode) => pattern.setDialog((prev) => (prev ? { ...prev, mode } : prev))}
                  onConfirm={pattern.confirm}
                  onCancel={pattern.close}
                />
              );
            })()}
        </div>
      </ReadOnlyDialogsContext.Provider>
    </ExprVariables.Provider>
  );
}
