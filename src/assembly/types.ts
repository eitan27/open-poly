// The assembly document: instances of parts from OTHER documents, placed in
// one space and related by mates. See docs/ASSEMBLY-PLAN.md for the model and
// what is not built yet; this file is the persisted shape only.
//
// An assembly never holds geometry of its own. Each instance names a part of a
// part document (`source`), and its shape is whatever that document's latest
// saved build is — references are live.
import type { Variable } from "../document/types";
import type { Anchor, ConnectorRef } from "./frames";

/** A 4×4 matrix, column-major (three.js `Matrix4.elements` order). */
export type Mat4 = number[];

export interface Instance {
  id: string;
  /** "Bracket <1>" — editable, unique within the assembly. */
  name: string;
  /** `partId` is a part of that document: `<featureId>` or `<featureId>#<n>`
   *  (document/parts.ts). */
  source: { docId: string; partId: string };
  /** Fixed in world space; the roots the mate solver places everything from. */
  grounded?: boolean;
  /** Placement for an instance no mate chain positions. */
  transform: Mat4;
  hidden?: boolean;
  /** Override (0xRRGGBB); absent = the part's own colour. */
  color?: number;
}

export type MateType = "fastened" | "revolute" | "slider" | "cylindrical" | "planar" | "ball" | "width" | "path";

/** A mate's free degrees of freedom, in the frame of its first connector:
 *  translations along and rotations about that frame's axes. */
export type Dof = "tx" | "ty" | "tz" | "rx" | "ry" | "rz";

/** One side of a mate: a frame on an instance's part, found from a face or
 *  edge of it (see frames.ts). */
export interface MateConnector {
  instanceId: string;
  ref: ConnectorRef;
  /** A width mate's second face: the connector is then the plane midway
   *  between `ref` and this (see frames.ts midplaneShape). Other types ignore
   *  it. */
  ref2?: ConnectorRef;
  anchor: Anchor;
  /** Moves the connector within its own frame (mm, as expressions that may
   *  name the assembly's variables): a frame where no face or edge sits, say
   *  a corner set in from a part's edge. Absent = none. */
  offset?: Partial<Record<"x" | "y" | "z", string>>;
}

export interface Mate {
  id: string;
  /** "Revolute 1" — editable. */
  name: string;
  type: MateType;
  /** The two sides. Which is "parent" is the solver's business (it orients
   *  each mate as it reaches it from a grounded instance); values are always
   *  `b` relative to `a`. A path mate's `a` is the path itself: it holds
   *  PATH_SIDE (path.ts), which names no instance, and `b` is the part that
   *  rides it. */
  a: MateConnector;
  b: MateConnector;
  /** One value per free DOF (see MATE_DOFS), as text — millimetres, or
   *  degrees for a rotation. Absent = 0. */
  values?: Partial<Record<Dof, string>>;
  limits?: Partial<Record<Dof, { min?: string; max?: string }>>;
  /** By default the two Z axes face each other (two faces touching); flipped,
   *  they point the same way. A width mate is the other way round: its two
   *  mid-planes point the same way unless flipped. */
  flip?: boolean;
  /** Quarter turns of `b` about Z (0–3), for orienting a fastened part. */
  turns?: number;
  suppressed?: boolean;
  /** Path mates only. The AssemblyPath `b` rides. */
  pathId?: string;
  /** Path mates: "keep" only moves the part along the path; "follow" (absent)
   *  also turns it, its connector's Z along the direction of travel. */
  orient?: "follow" | "keep";
  /** Path mates: the value and its limits are percent of the path's length,
   *  so they survive the path getting longer or shorter. Absent = mm. */
  percent?: boolean;
}

/** A curve of a part, that a stretch of a path runs along. */
export interface PathCurveRef {
  /** `sketch`: the open run of sketch lines, arcs and splines that `entityId`
   *  is part of. `edge`: the chain of edges the named one is part of. */
  kind: "sketch" | "edge";
  sketchId?: string;
  entityId?: string;
  name?: string;
  /** Fingerprint: the middle of the curve, in part coordinates. */
  center?: [number, number, number];
}

/** A point a path goes through: a connector on some instance. The path leaves
 *  it along the connector's Z. */
export interface PathWaypoint extends MateConnector {
  /** Travel along −Z instead. */
  reverse?: boolean;
  /** Ignore the connector's Z: head so the path runs smoothly through the
   *  waypoints either side. */
  smooth?: boolean;
  /** How far the path holds the waypoint's direction: scales its tangent, as
   *  an expression. Absent = 1; 0 leaves it straight for the next waypoint. */
  tension?: string;
  /** The stretch from here to the next waypoint runs along this curve, a part's
   *  own; both waypoints must be on that part. */
  curve?: PathCurveRef;
}

/** A smooth curve through waypoints on the assembly's parts, for a path mate.
 *  It is rebuilt from where the parts are, so it moves and bends with them. */
export interface AssemblyPath {
  id: string;
  /** "Path 1" — editable. */
  name: string;
  waypoints: PathWaypoint[];
  closed?: boolean;
  /** Not drawn; path mates on it still work. */
  hidden?: boolean;
}

/** How a value gets from one key to the next. "gravity" is for the distance
 *  along a path: the part falls or rolls along it, and the time it takes comes
 *  out of that. */
export type Ease = "linear" | "in" | "out" | "inOut" | "hold" | "gravity";

export interface MotionKey {
  /** Seconds from the start of the motion. */
  t: number;
  /** An expression, which may name the assembly's variables. */
  value: string;
  /** From this key to the next. Absent = linear. */
  ease?: Ease;
  /** With a gravity ease: how the part goes, which sets how much of gravity's
   *  pull speeds it along. Absent = "solid". */
  roll?: "solid" | "hollow" | "slide";
}

/** One mate DOF over a motion. */
export interface MotionTrack {
  mateId: string;
  dof: Dof;
  /** In order of time. Empty when it repeats another track. */
  keys: MotionKey[];
  /** Do what `mateId`'s track does, `delay` seconds later — the next ball on
   *  the same path. In a looping motion it wraps round. */
  repeat?: { mateId: string; dof: Dof; delay: number };
}

/** When an instance shows during a motion. */
export interface MotionVisibility {
  instanceId: string;
  /** In order of time; before the first key it shows. */
  keys: { t: number; visible: boolean }[];
}

/** A saved clip: several mates moving on one clock. */
export interface Motion {
  id: string;
  /** "Motion 1" — editable. */
  name: string;
  seconds: number;
  mode: "once" | "loop" | "bounce";
  /** Playback speed: 0.25 is quarter-speed slow motion. Absent = 1. */
  speed?: number;
  tracks: MotionTrack[];
  visibility?: MotionVisibility[];
}

export type RelationType = "gear" | "rack" | "screw";

/** One end of a relation: a free DOF of a mate. */
export interface RelationEnd {
  mateId: string;
  dof: Dof;
}

/** Couples one mate's DOF to another's, linearly: the driven DOF's value is
 *  its own (a phase, so gear teeth can be lined up) plus k times the driver's.
 *  k comes from the type and `value` (relations.ts): a gear's ratio, a rack's
 *  pinion radius, a screw's pitch. */
export interface Relation {
  id: string;
  /** "Gear 1" — editable. */
  name: string;
  type: RelationType;
  driver: RelationEnd;
  driven: RelationEnd;
  /** An expression, which may name the assembly's variables: the ratio
   *  (driven turns per driver turn), the pinion's radius (mm), or the pitch
   *  (mm per turn). */
  value: string;
  /** Turn or move the other way. A gear's default is the way meshed gears
   *  turn: opposite. */
  reverse?: boolean;
  suppressed?: boolean;
}

export interface AssemblyDoc {
  instances: Instance[];
  mates: Mate[];
  variables: Variable[];
  /** Absent in assemblies saved before relations, and while there are none. */
  relations?: Relation[];
  /** Absent likewise. */
  paths?: AssemblyPath[];
  motions?: Motion[];
}
