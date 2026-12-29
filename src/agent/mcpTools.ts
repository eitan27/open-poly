// The MCP face of the command layer, shared by both ways an agent reaches a tab:
// the local stdio server (mcp-server/) registers these tools, and the tab
// advertises the same ones to the hosted relay (relayManifest.ts). One tool per
// Operation and per read query, each input schema taken from the shared zod
// schemas, so neither can drift. Isomorphic: no DOM, no Node, no MCP SDK.
// Conventions restated in the descriptions for the model: millimetres, Z-up.
import { z } from "zod";
import {
  operationSchema,
  readQuerySchema,
  OPERATION_NAMES,
  READ_NAMES,
  type AnimationFrames,
  type MotionFrames,
} from "./operations.ts";
import type { ResultMsg } from "./protocol.ts";

/** `.options` is a heterogeneous union of ZodObjects; treat each as a generic
 *  object so `.omit(...)` is callable. */
const asObject = (s: unknown) => s as z.ZodObject<z.ZodRawShape>;

const UNITS =
  " Conventions: millimetres, world is Z-up. Reference geometry by the stable ids/names from get_scene_summary.";

/** One-line purpose per operation (the convention note is appended). */
const OP_DESCRIPTIONS: Record<string, string> = {
  addPrimitive: "Add a primitive solid body (box | cylinder | sphere); override params with numbers or expressions.",
  addSketch:
    "Add a 2D sketch on a plane (datum top/front/right, a reference plane, or a body face by name). Entities are sugar shapes (rect/circle/polygon/line/arc/spline/point/text) in the plane's (u,v) coords; a spline is an open through-point curve handy as a sweep path; a text entity ({shape:'text', p, value, height, rotation?}) is a run of text you can extrude. Coordinates, radii and angles accept a number OR a variable expression string ('innerRad + clearance') — the sketch reflows when that variable changes. Angles (arc start/end, text rotation) are in DEGREES.",
  addExtrude:
    "Extrude a sketch region, a body face, OR a text entity into a solid. For text use profile {sketchId, textId} — the kernel bakes the glyph wires (counters/holes handled). mode new|add|remove (remove cuts inward by default); extent blind|symmetric|throughAll|upToFace|upToNext. symmetric: `distance` is the TOTAL, half of it each way. throughAll is for remove/cut only and needs a targetId. upToFace stops at the plane of `upTo` ({bodyId, faceName} from get_scene_summary) — distance/flip are ignored and the target face must not be parallel to the extrude direction. upToNext stops at the NEAREST face of the model ahead in the flip-adjusted direction that the profile runs into, conforming to it (a tilted target gives an angled top, not a flat cut; same for upToFace). The next face must FULLY cover the profile — a partial blocker errors. distance ignored; flip reverses the direction; errors if nothing lies ahead that way.",
  addRevolve:
    "Revolve a sketch region OR a planar body face ({bodyId, faceName} — spin a flat face of an existing part; a curved face is rejected) by an angle (default 360; set symmetric:true to span ±angle/2 about the profile plane). The axis is one of: a sketch line {sketchId, entityId} (make it a construction line, region off the axis); a plane {plane:<datum|planeId|bodyFace>} (axis = where it meets the profile plane); a body face {bodyId, faceName} (planar face = that intersection, cylinder/cone face = its own central axis); or a straight body edge {bodyId, edgeName} (the edge itself is the axis line). Get ids/names from get_scene_summary.",
  addMirror:
    "Mirror a 3D body across a plane (datum/reference plane/body face) into a new body; the original is kept. (For mirroring 2D sketch entities, use add_sketch_mirror instead.)",
  addOffset:
    "Offset a single connected chain of sketch edges (lines/arcs, or one circle) by a signed distance, as associative DRIVEN geometry that tracks its sources. sourceIds must form one chain; a closed offset makes a region you can extrude. Output edges show as derived:true in the summary — don't constrain them.",
  addSketchMirror:
    "Mirror sketch entities across a sketch line into associative DRIVEN copies (they track their sources). axisId is a line entity; sourceIds are the entities to reflect. Distinct from add_mirror (which mirrors a whole 3D body across a plane).",
  addSketchPattern:
    "Repeat sketch entities as associative DRIVEN copies: kind 'linear' (count × step dx/dy) or 'circular' (count about a center — an entity point {entityId, at} or raw [u,v]; NO radius input, the seed's distance from the center is the radius). Counts INCLUDE the seed. The idiomatic way to repeat holes/cuts: pattern the profile, then one extrude-remove cuts them all.",
  addPattern:
    "Repeat a 3D body as rigid copies in ONE new compound body (seed kept, like add_mirror): kind 'linear' (dir1 world axis or sketch line + count1/spacing1, optional dir2/count2/spacing2 grid) or 'circular' (axis = world axis / sketch line / cylindrical face {bodyId, faceName} + count; angle default 360 = full circle, else the total sweep, symmetric spreads ±angle/2). Counts INCLUDE the seed; no radius input. For repeated holes prefer add_sketch_pattern + one cut.",
  addSweep:
    "Sweep a sketch region (cross-section) along a path entity (line/arc/spline, possibly in another sketch) into a solid. Get the path entityId from get_scene_summary's sketch entities; the profile is swept from where it was drawn, so sketch it at the path start, perpendicular to the path.",
  addLoft:
    "Loft through 2+ sketch regions (sections, in the given order) into a solid. Put the sections on different planes (e.g. a base datum + an offset plane).",
  addPlane:
    "Add a reference plane. method (default 'offset'): 'offset' = parallel to base at a signed distance; 'midplane' = halfway between base and refB; 'angle' = base hinged on its u/v axis (angleAxis) by angle degrees; 'through' = through exactly 3 world points. base/refB are datum/plane/face refs; 'through' uses points and ignores base.",
  transform:
    "Rigid-move a body (translate + rotate). axis = a world axis 'x'|'y'|'z' (through the body's center), a sketch line {sketchId,entityId}, or a straight body edge {bodyId,edgeName} — an edge axis HINGES the body around it. copy:true keeps the original and emits a moved copy.",
  boolean:
    "Combine two or more bodies (union/subtract/intersect) by id. For subtract, the first operand is the base; subtract also takes `offset` (clearance grown around each tool) and `keepTools`.",
  dressUp:
    "Chamfer or fillet edges of a body, referencing edges by their persistent names from the summary. Pass `faces` instead of (or alongside) `edges` to dress every boundary edge of those faces — the short way to round everything around a face. A chamfer takes an optional angle in degrees (0..90, default 45 = symmetric): size is measured along the reference face and the bevel leaves it at that angle; flip:true measures from the edge's other adjacent face instead.",
  addHole:
    "Drill holes into a body at every POINT entity and CIRCLE centre of a sketch, along the sketch normal (flip reverses), cutting every part they reach — or only targetId when given. holeType simple|counterbore|countersink|tapped; size M2..M12 takes clearance (fit close|normal|loose (ISO 273) or exact = the screw's own diameter), tap-drill, counterbore and countersink sizes from the ISO tables, or size 'custom' with params.diameter etc. extent throughAll (default), upToNext (through the first stretch of material each hole meets, stopping at the gap after it) or blind with params.depth (+ tipAngle, 0 = flat bottom). A metric tapped hole is cosmetic by default (the tap drill only); thread 'modelled' cuts a real ISO thread, grown by params.clearance (default 0.1 mm) so a printed screw fits. Holes are faceted like every round wall.",
  addThread:
    "Cut a custom thread on a round face — the route for 3D-printed fasteners, jar lids and lead screws, where ISO metric pitches are too fine to print. face = {bodyId, faceName} of a rod's side (grooves cut in: make the rod at the thread's major diameter) or a hole's wall (cut outward: make the hole at the minor diameter); which it is, is read off the face, and any strip of a faceted round wall names the whole wall. Always a cut on that body. It starts at the face's open end (a rod's free tip, a hole's mouth; flip = the other end) and runs the whole face unless params.length is given. params.diameter defaults to what the face is ready for (a rod's own Ø; for a hole, the size whose minor Ø is the bore); a rod too thick is turned down, a hole too small is bored out, and too little material only warns (short crests). match = a Thread, tapped Hole or Screw feature id: copies its size, pitch, profile, starts and hand, so the two screw together. profile 'printable' (default: 45° flanks, wide flats, prints upright with no supports) | 'iso' (60°) | 'trapezoid' (~15°, lead screws). params: pitch (default in proportion to the diameter: 1 below Ø5, 1.5 below Ø8, else 2; use 1+ for FDM), starts (default 1; 2–4 for a quick-closing lid), clearance (mm per part, default 0.15 — a rod's thread shrinks, a hole's grows, so a printed pair fits). leftHand, leadIn (default true: a chamfer at the rod's tip / a countersink at the hole's mouth).",
  addGear:
    "Add a parametric involute gear as a body: gearType spur (default), internal (ring gear) or rack (a straight toothed bar, teeth × π × module long; params.rackHeight = back face to pitch line, endMargin = plain bar past the teeth at each end, rotation = the direction it runs; meshWith a spur + placeBeside:true puts its pitch line on the pinion's pitch circle toward params.placeAngle, teeth in mesh, params.slide = tooth pitches along). Lies on `plane` (default Top), centred on its origin or at params.centerX/centerY. Size by params.module (default 2) + params.teeth (default 20), or give params.pitchDiameter (sizeBy is inferred). params.thickness = face width; bore none|round|dflat (boreDiameter, boreFlat); rimWidth for a ring gear; pressureAngle, backlash, profileShift, rootFillet, rotation (deg). meshWith = another gear's id: takes its module and pressure angle; add placeBeside:true to put it at the meshing centre distance toward params.placeAngle (deg) with teeth already in mesh — the reliable way to make a working pair or train. It grows from its plane along the normal (flip = the other way); params.normalOffset moves it along the normal (-thickness/2 centres it on the plane).",
  addScrew:
    "Add metric screws (M2..M12, ISO head sizes) as bodies: head socket|button|flat (countersunk)|hex|set (headless set screw, hex socket in its end)|none (threaded shank only — a stud). Say where with any mix of: holeId (an add_hole feature) — one in every hole, seated on the counterbore floor or flush in the countersink, its size following a metric hole; sketchId — one at every point and circle centre, following them; at: [{plane, x, y}] — fixed spots on a datum, reference plane or planar face (head on it, shank in against its normal; flip reverses). With none, one at Top's origin. params.length is under the head (overall for countersunk). The thread is cosmetic by default (a plain shank, fast); thread 'modelled' gives a real ISO helix with a lead-in chamfer, shrunk by params.clearance (default 0.1 mm) so it 3D-prints and fits a modelled tapped hole.",
  shell:
    "Hollow out a body: remove the named faces (they become openings) and leave a wall of `thickness` around what remains, growing inward. `faces` are persistent face names from the summary; omit/empty for a fully sealed hollow shell (no opening).",
  addConstraint:
    "Add a geometric constraint to a sketch, then re-solve. constraint.kind is horizontal|vertical (one line entity), parallel|perpendicular (two lines), equal (two lines OR two circles/arcs), tangent (line+circle/arc or two circles/arcs), coincident (two points), pointOnLine (a point + a line), or midpoint (a point + a line/arc). Points are {entityId, at} — at 'a'/'b' = line/arc ends, 'c' = circle/arc/point center — or {origin:true}. Rejected (with a message naming the culprits) if it conflicts with / is already implied by existing constraints. Entity ids from get_scene_summary; derived and text entities aren't constrainable.",
  addDimension:
    "Add a dimensional constraint to a sketch, then re-solve. dimension.kind is length (a line, value>0), radius or diameter (a circle/arc, value>0 — the same size stated either way; a circle carries one or the other), angle (two lines, value 0..180 DEGREES), or distance (between two elements a/b — each {on:'point',point} | {on:'line',entity} | {on:'rim',entity}). value accepts a number OR a variable expression ('width/2') — evaluated against the document's variables and, when it names one, the dimension keeps following it (define them with set_variable first for a parametric model). Same conflict/redundancy rejection as add_constraint.",
  removeConstraint:
    "Remove a sketch constraint/dimension by id (from get_scene_summary's sketch constraints) — e.g. to clear an over-constraint before adding a different one.",
  trimEntity:
    "Trim a sketch edge: removes the PIECE of it lying under `at` (a [u,v] point in the sketch plane, projected onto the edge like a click), bounded by where that edge crosses other edges. A piece at one end shortens the edge; a piece in the middle splits it in two; an edge nothing crosses is removed whole; a trimmed circle becomes the arc that's left. Constraints naming a vertex that was cut away are dropped, as is a length dimension the trim invalidated. The idiomatic way to turn rough overlapping construction into a clean closed profile.",
  extendEntity:
    "Extend a sketch edge: grows it from the end nearest `at` ([u,v] in the sketch plane) along its own path until it meets another edge, and RECORDS that meeting (coincident if it lands on the other edge's own end, else point-on) so it survives later solves. Errors when nothing lies ahead of that end. Circles have no end to extend.",
  setParam: 'Set a feature parameter to a number or expression (e.g. width = "plate/2").',
  setVariable:
    "Create or update a named variable (drive dimensions with variables, then reference them in params). On an assembly it sets the assembly's own variables, which mate values, limits, offsets and relation values can name.",
  setAppearance:
    "Set a body's color (0xRRGGBB), opacity (0..1), and/or hidden flag. `hidden` also hides or shows a sketch or a reference plane; what's built on it stays.",
  rename: "Rename a feature/body so later steps and the human can read it.",
  delete:
    "Delete a feature (undoable). On an assembly: delete an instance (with the mates and relations that used it), a mate (with its relations), a relation, a path (with the mates on it) or a motion, by id — what's left stays where it is.",
  deletePart:
    "Delete ONE part — a single screw of a Screw feature, one copy of a pattern — by its body id from get_scene_summary (`<featureId>#<n>` for the 2nd, 3rd…), leaving the feature that made it as it is. Adds a Delete part step to the timeline; delete that step to bring the part back. Use `delete` for a whole feature.",
  setRollback: "Move the timeline rollback bar to an index (features at/after it are not regenerated).",
  select: "Set the viewport selection (so a screenshot highlights what you mean).",
  setSectionView:
    "Cut the model with a plane to see the interior (view-only — no undo, no geometry change). plane (datum/planeId/body face) defaults to the current section plane; offset is a signed distance along its normal; flip picks which half is kept. Turn on, then screenshot to inspect a bore/wall/interior a normal screenshot can't show.",
  importStep: "Import a body from STEP file text.",
  importDxf:
    "Import a DXF drawing as an EDITABLE sketch (not an opaque body like import_step). source is the DXF file text; plane places the sketch (datum/planeId/body face); scale multiplies all coordinates (DXF is unitless — 25.4 if the drawing is in inches, else 1 = mm). Handles LINE/CIRCLE/ARC/POLYLINE(bulges)/SPLINE/TEXT; unsupported types are skipped and reported as a warning. Imported geometry is free (unconstrained).",
  openDocument:
    "Switch the working document to `id` (from list_documents). Resolves after its geometry regenerates; undo history resets. Check get_scene_summary's documentId/documentName before assuming which file you're in.",
  newDocument:
    "Create and open a NEW empty document (optionally named): kind 'part' (default) to model, or 'assembly' to place and mate parts of other documents. The previous document is autosaved.",
  renameDocument: "Rename a document (id defaults to the active one). Display-name only — not an undoable model edit.",
  insertInstance:
    "ASSEMBLY only. Place a part document's parts (all of them, or just `partIds` — the body ids in that document's own get_scene_summary) into the open assembly, as instances: beside what's already there along +X, or with the part's origin at `position`. The assembly's first instance is grounded (fixed); mates then place the rest. `count` (1-100) inserts that many of each part, laid out in a grid so none overlap (with `position`, the grid starts there). Returns createdId (createdIds when several). `name` renames a single inserted instance.",
  duplicateInstance:
    "ASSEMBLY only. Copy instances, `count` of each (default 1), in a grid beside each original — or past everything if that spot is taken: turned as the original is, in its colour, with no mates and not grounded. Returns createdIds; mate the copies as you would new parts.",
  groundInstance:
    "ASSEMBLY only. Fix an instance where it is (grounded: true, the default) so mates place others against it, or free it (grounded: false).",
  addMate:
    "ASSEMBLY only. Join two instances with a mate; b moves to a. Each side names ONE entity of its instance's part from get_scene_summary's parts: {face} | {edge} | {vertex: {edge, end: 'start'|'end'}}, plus optional anchor ('center' default; a round wall also offers 'start'/'end') and offset {x,y,z} (mm in the connector's own frame). type: fastened (no motion), revolute (turns about Z: rz), slider (along Z: tz), cylindrical (tz + rz), planar (slides tx/ty and turns rz on the plane), ball (rx/ry/rz), width (centres b between two faces of a; give face AND face2 on both sides), path (b rides a path from add_path: give pathId and no a; tz = distance along it in mm, or percent of its length with percent: true; orient follow turns b with its connector Z along the travel, keep only moves it — the default for a ball or a vertex). Connector Z is a face's outward normal / an edge's direction / a round wall's axis; by default the two Z axes face each other (two faces touching) — flip:true points them the same way; turns (0-3) rotates b by quarter turns about Z. values set free DOFs (mm / degrees, numbers or variable expressions); limits {min,max} bound them. A mate the solver can't hold returns ok:false with its createdId and the reason — fix the cause or delete it.",
  setMateValue:
    "ASSEMBLY only. Set one free DOF of a mate (dof from get_scene_summary's mate `free` list: mm for t*, degrees for r*), a number or a variable expression (an expression keeps driving it); \"\" resets it to 0. A DOF a relation drives (`drivenBy`) can't take its own value: give a number and its driver is set to what puts it there. Inside a loop group a number drives the loop once (the rest moves as little as it must); if that needs an expression elsewhere in the loop cleared, it fails naming it — ask the user, then retry with clearExpressions: true to replace it with its plain number.",
  editMate:
    'ASSEMBLY only. Change a mate in place, keeping its id, name and the relations that use it — only the fields given change: type, a / b (a whole connector, as in add_mate), flip, turns, name; values merge in ("" clears one) and limits merge in per DOF (null clears one). Changing type drops the values and limits of DOFs the new type lacks (reported in warnings; a relation that used one then reports a problem). To become a width mate, give a and b again with face2. pathId, orient and percent are for a path mate. A mate edited into one the solver can\'t hold returns ok:false with the reason.',
  setSuppressed:
    "ASSEMBLY only. Leave a mate or relation out of the solve while keeping it (suppressed: true, the default), or bring it back (false). Parts a suppressed mate held stay where they are; a relation using a suppressed mate reports why it can't apply. Use it to find which mate over-constrains an assembly: suppress suspects one at a time and watch the problems go, without losing them.",
  editRelation:
    "ASSEMBLY only. Change a relation in place, keeping its id — only the fields given change: type, driver, driven, value, reverse, name. alignTeeth / placeRack / limitToRack (as in add_relation) run only when given true. Ends are checked as in add_relation; one the solver then refuses (a loop, a DOF driven twice) returns ok:false with the reason.",
  addRelation:
    "ASSEMBLY only. Drive one mate's free DOF from another's, linearly: gear (rotation → rotation, value = ratio: driven turns per driver turn, opposite ways as meshed gears turn), rack (rotation ↔ translation, value = pinion radius mm), screw (rotation ↔ translation, value = pitch mm per turn — a cylindrical mate's own rz → tz is a screw). The driven DOF's own value becomes a phase added on top. reverse flips the direction. Between Gear feature parts (two gears, or a spur gear on the turning mate and a rack on the sliding one) omit value and reverse — they come from the teeth — and by default alignTeeth meshes the teeth, and for a rack placeRack moves the rack to the gear's pitch distance (shifting its mate's connector offset, so a plain slider along the rack works) and limitToRack limits the driver to the rack's teeth (unless it has limits); pass false to skip any. The note says what each did. Relations chain (a gear train); a loop of them, or a DOF driven twice, is refused — returned as ok:false with the relation's createdId to delete.",
  addPath:
    "ASSEMBLY only. Make a smooth 3D curve through `waypoints` (2+) for path mates to ride: a ball through a machine, a cable car. Each waypoint names one entity of an instance's part, as a mate's side does ({face}|{edge}|{vertex}, anchor, offset), so the path moves with the parts. The path leaves along the connector's Z (a hole's axis, a face's normal): heading 'along' | 'reverse' picks the way, 'smooth' lines up with the neighbours instead; left out, it's worked out. `tension` (default 1) is how far it holds that direction. `follow` ({edge} or {sketchId, entityId}) runs the stretch to the next waypoint along a curve of the part both are on — the way to trace a tube's own centreline. closed joins the ends. get_scene_summary then gives its length and each waypoint's distance along it. A path that can't be built returns ok:false with its createdId and why.",
  editPath:
    "ASSEMBLY only. Change a path in place, keeping the mates on it: name, closed, hidden (not drawn), or `waypoints`, which replaces the whole list (as in add_path).",
  addMotion:
    "ASSEMBLY only. Save a clip that moves several mates on one clock, for the user to play and export. `seconds` long; mode once|loop (default)|bounce; speed 0.25 = quarter-speed slow motion. Each track is one free DOF of a mate: `keys` [{t, value, ease}] in seconds and the DOF's units (expressions allowed); ease goes from that key to the next: linear (default), in, out, inOut, hold, or gravity — on a path mate only: it falls or rolls along the path and the NEXT key's time is worked out (roll: solid ball (default), hollow ball (a tennis ball), slide); later keys keep their gaps. Instead of keys, `repeat` {mateId, dof, delay} does what another track does, `delay` seconds later (the next ball). `visibility` shows or hides instances at times. A DOF a relation drives can't have a track: key its driver. The note gives gravity's times and any jam. Check with animate_motion.",
  editMotion:
    "ASSEMBLY only. Change a motion in place: name, seconds, mode, speed; `tracks` and `visibility`, when given, replace the whole lists.",
  duplicateDocument:
    "Duplicate a document (id defaults to the active one) and open the copy — a safe sandbox before risky edits.",
  createFolder:
    "Make a folder for filing documents, at the top level or inside `parentId` (an id from list_folders). Returns its id as createdId; a name already used beside it gets ' 2'. Doesn't switch documents.",
  moveDocument:
    "File a document (id defaults to the active one) in a folder (`folderId` from list_folders), or null to take it out to the top level. Doesn't switch documents or change the model.",
  moveFolder:
    "Move a folder, with everything in it, into another folder (`parentId`), or null for the top level. Refused if that is the folder itself or one of its own subfolders.",
};

const READ_TOOLS: Record<string, { tool: string; description: string }> = {
  document: {
    tool: "get_document",
    description:
      "Return the full document JSON (ground truth): a part's features, or an assembly's instances, mates, relations, paths, motions and variables.",
  },
  sceneSummary: {
    tool: "get_scene_summary",
    description:
      "Compact, LLM-first digest: bodies (named faces/edges, bbox), sketches (entities by id+type, regions, constraints by id+type+refs), planes, variables, rollback, selection. Your primary planning input — read it to get the entity id for a revolve axis, region ids, face/edge names, and constraint ids to remove. On an ASSEMBLY (kind: 'assembly') it lists instead: parts (each once, with the face/edge names a mate connector can use), instances (part, grounded, mated, world bbox), mates (type, both connectors, each free DOF with its value — `expression` when one drives it, `drivenBy` a relation id), relations (gear/rack/screw), loop groups, paths (length, each waypoint's place and distance along), motions (tracks and keys), variables, and every problem or ⚠. A big model's summary is long: `sections` returns only the lists you name, and `ids` only those bodies or instances.",
  },
  selection: { tool: "get_selection", description: "Return the current viewport selection." },
  screenshot: {
    tool: "screenshot",
    description:
      "Render the model and return a picture of all of it, from the current angle or a standard `view`. `fit: false` keeps the user's own zoom instead. Use it to verify what you built.",
  },
  animateMate: {
    tool: "animate_mate",
    description:
      "ASSEMBLY only. See a mechanism move: sweep one free DOF of a mate (dof defaults to its first; one a relation drives can't be swept — sweep its driver, and everything it drives moves too) from `from` to `to` and return a screenshot at each of `frames` (2-8, default 4) evenly spaced values, captioned with the value. from/to default to the DOF's limits, else a full turn (rotation) or 20 mm (translation) from where it is. Nothing is saved. A frame where the motion jams (a mate that can't hold there) is captioned with why.",
  },
  animateMotion: {
    tool: "animate_motion",
    description:
      "ASSEMBLY only. See a saved motion play: a screenshot at each of `frames` (2-8, default 6) evenly spaced moments between `from` and `to` seconds (default the whole of it). Nothing is saved. A frame where a mate can't hold is captioned with why.",
  },
  checkInterference: {
    tool: "check_interference",
    description:
      "ASSEMBLY only. Which parts overlap where they are now, by exact solid intersection (volumes in mm³; parts that only touch — a face on a face, gear teeth flank to flank — don't count): `instanceIds` against the rest, else every pair. To check a mechanism through its motion, set_mate_value its driver to a few positions and check at each. Use it after building a mechanism, and before exporting one to print.",
  },
  documents: {
    tool: "list_documents",
    description:
      'All stored documents (id, name, kind part|assembly, edited time, feature/part counts, and for an assembly its instance/mate counts), most-recently-edited first, with the ACTIVE one flagged, and folderId + folderPath (e.g. ["Brackets","V2"]) for one filed in a folder. Entry point for "continue the X document" — find it here, then open_document.',
  },
  folders: {
    tool: "list_folders",
    description:
      "Every folder documents can be filed in: id, name, parentId (null = top level) and path from the top. Ids for create_folder's parentId, move_document and move_folder.",
  },
};

const camelToSnake = (s: string) => s.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());

export interface ToolDef {
  /** The MCP tool name. */
  name: string;
  description: string;
  kind: "apply" | "read";
  /** The `op` or `read` name it runs. */
  target: string;
  /** Its arguments: the operation's own schema without `op` / `read`. */
  input: z.ZodObject<z.ZodRawShape>;
}

/** Every Operation, then every read query. */
export const TOOL_DEFS: readonly ToolDef[] = [
  ...operationSchema.options.map((opt, i): ToolDef => {
    const op = OPERATION_NAMES[i];
    return {
      name: camelToSnake(op),
      description: (OP_DESCRIPTIONS[op] ?? `Apply the ${op} operation.`) + UNITS,
      kind: "apply",
      target: op,
      input: asObject(opt).omit({ op: true }),
    };
  }),
  ...readQuerySchema.options.map((opt, i): ToolDef => {
    const read = READ_NAMES[i];
    const meta = READ_TOOLS[read] ?? { tool: camelToSnake(read), description: `Read: ${read}.` };
    return {
      name: meta.tool,
      description: meta.description + (read === "sceneSummary" ? UNITS : ""),
      kind: "read",
      target: read,
      input: asObject(opt).omit({ read: true }),
    };
  }),
];

/** What the bridge sends the tab for a call of `tool`. Its `op` / `read` goes
 *  last: an argument of that name must not turn it into another tool. */
export const toolPayload = (tool: ToolDef, args: Record<string, unknown>) =>
  tool.kind === "apply" ? { ...args, op: tool.target } : { ...args, read: tool.target };

/** The tools that answer without the tab: the guide, and issue reports. */
export const GUIDE_TOOL = {
  name: "get_modeling_guide",
  description:
    "Return the Open Poly modeling guide: mental model, conventions (mm, Z-up, reference-by-name), the read→plan→one-op→verify loop, recipes, and best practices. Read this first.",
};
export const GUIDE_RESOURCE = {
  name: "modeling-guide",
  uri: "openpoly://modeling-guide",
  title: "Open Poly modeling guide",
  description: "How to model in Open Poly via these tools.",
  mimeType: "text/markdown",
};
export const GUIDE_PROMPT = {
  name: "modeling_guide",
  description: "Load the Open Poly modeling playbook as context.",
};
export const REPORT_TOOL = {
  name: "report_issue",
  description:
    "Report a gap or bug instead of faking geometry or silently working around it. Use when an operation you need isn't expressible (missing_feature), a tool did the wrong thing (bug), or something worked but was awkward (friction). Reporting is a successful outcome.",
  input: z.object({
    kind: z.enum(["missing_feature", "bug", "friction"]),
    goal: z.string().describe("What you were trying to achieve."),
    tried: z.string().optional().describe("What you tried (tools/args)."),
    expected: z.string().optional(),
    observed: z.string().optional(),
    suggested: z.string().optional().describe("A suggested API/behavior."),
  }),
};

export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** An MCP `CallToolResult`, as far as Open Poly's tools use it. */
export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export const textResult = (text: string, isError?: boolean): ToolResult => ({
  content: [{ type: "text", text }],
  ...(isError === undefined ? {} : { isError }),
});

/** A `data:` URL as MCP image content. */
function imageContent(url: string): ToolContent {
  const comma = url.indexOf(",");
  return { type: "image", data: url.slice(comma + 1), mimeType: url.slice("data:".length, url.indexOf(";")) };
}

/** A tab's answer to `tool`, as MCP content. `indent` pretty-prints JSON. */
export function toToolResult(tool: ToolDef, res: ResultMsg, indent?: number): ToolResult {
  if (!res.ok) return textResult(res.error?.message ?? "Request failed.", true);
  if (tool.target === "animateMate") {
    const r = res.payload as AnimationFrames;
    const unit = r.dof.startsWith("r") ? "°" : r.percent ? "%" : " mm";
    const content: ToolContent[] = [
      { type: "text", text: `${r.dof} of mate ${r.mateId}, ${r.from}${unit} → ${r.to}${unit}:` },
    ];
    for (const f of r.frames) {
      content.push({ type: "text", text: `${r.dof} = ${f.value}${unit}${f.problem ? ` — ${f.problem}` : ""}` });
      content.push(imageContent(f.image));
    }
    return { content };
  }
  if (tool.target === "animateMotion") {
    const r = res.payload as MotionFrames;
    const content: ToolContent[] = [
      { type: "text", text: [`${r.name}, ${r.from} s → ${r.to} s:`, ...r.problems].join("\n") },
    ];
    for (const f of r.frames) {
      content.push({ type: "text", text: `t = ${f.t} s${f.problem ? ` — ${f.problem}` : ""}` });
      content.push(imageContent(f.image));
    }
    return { content };
  }
  if (tool.target === "screenshot") {
    const url = res.payload as string | null;
    if (typeof url !== "string" || !url.startsWith("data:image/")) {
      return textResult("No viewport available to capture.", true);
    }
    return { content: [imageContent(url)] };
  }
  // Apply results carry their own ok — surface op-level failure as isError so the
  // model self-corrects instead of building on a no-op.
  const payload = res.payload as { ok?: boolean } | null;
  const isError = !!payload && typeof payload === "object" && payload.ok === false;
  return textResult(JSON.stringify(payload, null, indent), isError);
}
