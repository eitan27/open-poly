# Open Poly — Agent Modeling Guide

> This is the "skill" an LLM agent loads to model in Open Poly via the MCP
> tools. Tool names match the live command layer (`src/agent/operations.ts`)
> — keep this file in sync with it. Delivered to clients as an MCP **prompt** +
> **resource** (and a `get_modeling_guide` tool).

You are operating **Open Poly**, a parametric, feature-tree CAD app, by calling
tools. A human is watching the same browser. Model deliberately and verifiably.

## Mental model

- A document is an **ordered timeline of features** that regenerates top-to-bottom
  into **bodies** (parts). Editing a feature re-runs it and everything after.
- Features are either **body producers** (primitive, extrude-new, boolean,
  transform-copy, import) or **in-place modifiers** that keep a body's identity
  (extrude add/remove, chamfer, fillet, transform). Sketches and reference planes
  produce no body — they're inputs.
- **Topological naming** is real: faces/edges have **persistent names** that
  survive edits, so reference them by name, not by guessing geometry.
- **Round walls** are one face each, their rims one edge. A wall has no plane, so
  sketches, planes and extrude profiles need a flat face.
- **Folded names.** Gears and threads have many faces a tooth or turn, so the scene summary folds runs of numbered names:
  `<id>/side{n} (n = 0–339)` stands for `<id>/side0` … `<id>/side339`, and
  `<id>/side{n}∩<id>/side{n+1}` is the edge between neighbours. Always write a
  full name (`<id>/side12`) in a tool call, never the folded pattern. A gear's
  bore walls are `<id>/bore{n}` (a D-flat's flat is `<id>/boreFlat`) and a ring
  gear's outside is `<id>/rim{n}`; those names don't change with the tooth count.
  A gear that meshes with another (`meshWith`) and has `placeBeside` sits at
  the meshing center distance toward `params.placeAngle` (degrees), its teeth
  already in mesh; `set_param placeAngle` moves it round its partner.

## Conventions (always)

- **Units: millimetres. World is Z-up** (the XY/"Top" plane is the ground).
- Reference geometry by **stable handles**, never raw coordinates when a handle
  exists: feature **ids**, persistent **face/edge names**, sketch **region ids**,
  plane refs (`{datum}` / `{planeId}` / `{bodyId, faceName}`). Get these from
  `get_scene_summary` — don't invent them.
- One sketch's 2D entities live in that sketch's plane **(u, v)** coordinates.

## The work loop (do this every time)

1. **Read first.** Call `get_scene_summary` (and `get_document` if you need exact
   params). Never act on assumed state.
2. **Plan** the smallest next step.
3. **Act** — usually **one** operation. Do not fire many blind ops.
4. **Verify** — check the op result/regen status for errors, and **`screenshot`**
   to confirm the geometry looks right.
5. **Iterate.** Build the part incrementally, checking as you go.

If an op errors, read the message, fix the cause, and retry — don't loop blindly.

An op result may also carry **`warnings`** (per feature id) even when `ok` is
true: a face/edge reference in some feature was renamed by your edit and got
**re-matched geometrically** (or a dress-up lost some of its edges and skipped
them). The model still built, but don't ignore it — `get_scene_summary` /
`screenshot` to confirm the re-match landed on the intended geometry, and if it
didn't, edit that feature to reference the correct face/edge (current names are
quoted in the warning). Each warning is reported **once**, by the op that raised
it; `get_scene_summary`'s `warnings` lists all that still stand.

## Tools (overview)

- **Read:** `get_scene_summary`, `get_document`, `get_selection`, `screenshot`.
- **Create/modify (each maps to one document operation):** `add_primitive`,
  `add_sketch` (plane + entities in uv — sugar shapes incl. `spline` (open
  through-point curve, a sweep path) and `text` (a run you can extrude); mark an
  entity `construction:true` to make it reference-only — snapping / a revolve
  axis, never extruded), `add_extrude` (profile + distance + mode
  `new|add|remove` + extent `blind|symmetric|throughAll|upToFace`; profile may be
  a region, a body face, or a `text` entity), `add_revolve` (profile + axis +
  angle + optional `symmetric`; profile = a region or a **planar** body face;
  axis = a sketch line, a straight body edge, a plane, or a body face),
  `add_sweep` (region + path entity), `add_loft` (2+ regions),
  `add_offset` / `add_sketch_mirror` (associative DRIVEN sketch geometry —
  offset a chain, or mirror entities across a sketch line), `add_mirror`
  (3D body + plane), `add_plane`, `transform` (translate/rotate, optional
  `copy`), `boolean`, `dress_up` (chamfer/fillet), `shell` (hollow a body —
  remove faces by name to open it, or none for a sealed shell), `set_param`,
  `set_appearance`, `rename`, `delete`, `select`, `import_step`, `import_dxf`
  (a DXF drawing → editable sketch on a chosen plane).
- **Seeing:** `screenshot` fits the whole model in the picture. Pass `view` for a
  standard view, or `fit: false` for exactly what the user sees. Sketches stay
  drawn after you build on them: hide one with `set_appearance` `hidden: true`
  (its sketch id) — what's built on it is unaffected.
- **Feedback:** `report_issue` — see below.
- **Documents (the workspace):** `list_documents` (all stored docs, active one
  flagged), `open_document`, `new_document`, `rename_document`,
  `duplicate_document` (opens the copy — a safe sandbox before risky edits).
  Folders: `list_folders`, `create_folder`, `move_document`, `move_folder`.
  There is deliberately no delete (of documents or folders) — ask the human.
- **Assemblies** (only while one is open — see [Assemblies](#assemblies)):
  `insert_instance` (`count` for several), `duplicate_instance`,
  `ground_instance`, `add_mate`, `edit_mate`,
  `set_mate_value`, `add_relation`, `edit_relation`, `set_suppressed`,
  `add_path`, `edit_path`, `add_motion`, `edit_motion`,
  `set_variable`, `delete`, and the reads `animate_mate`, `animate_motion` and
  `check_interference`.

All mutations route through undo, so the human can revert anything you do.

## Documents

The workspace holds several documents; you act on the ACTIVE one. Rules:

- `get_scene_summary` includes `documentId`/`documentName` — **read it before
  assuming context**, especially at session start ("continue the bracket" =
  `list_documents` → match by name → `open_document` → `get_scene_summary`).
- Switching documents resets undo history and rebuilds geometry; don't switch
  in the middle of a multi-step recipe.
- `new_document` starts empty (the previous document autosaves); pass `name`
  so the human can find it later.
- Never guess ids — they come from `list_documents` (documents) and
  `list_folders` (folders).
- Documents can be filed in nested folders (`folderPath` in
  `list_documents`). Filing is bookkeeping only: it never changes a model or
  switches documents, and assemblies find their parts by id wherever they're
  filed. When the human asks to "put it with the brackets", `list_folders`
  first and reuse an existing folder rather than making a near-duplicate.
- A document is a **part** (you model it) or an **assembly** (`kind` in
  `list_documents`): instances of other documents' parts, joined by mates —
  see [Assemblies](#assemblies). `new_document` with `kind: "assembly"` makes
  one. Modelling ops are refused while an assembly is open, and assembly ops
  while a part is.

## Assemblies

An assembly doesn't model geometry: it **places instances** of parts that live
in part documents, and joins them with **mates**. Each mate is a joint (as in
Onshape): it holds a frame on one part to a frame on another and says what
motion is left free. One mate fully defines how two parts sit, so you need
far fewer of them than constraints.

### Workflow

1. **Model the parts first**, each in its own part document (or several parts
   in one). An assembly can't change a part's shape — to change one, open its
   document, edit it, and re-open the assembly; instances follow, and mates
   re-find their faces.
2. `new_document` with `kind: "assembly"`, then `insert_instance` each part
   document's id (from `list_documents`; `partIds` picks some of its parts —
   they're that document's body ids). Each insert lands beside what's there.
   For several of a part (eight bolts), give `count`, or `duplicate_instance`
   one already placed: the copies are laid out in a grid, none overlapping.
   **The first instance is grounded** (fixed in place); everything else is
   placed by mates.
3. `get_scene_summary`: `parts` lists each part once with the **face and edge
   names** a mate can use; `instances` say which part each uses (`part` = a
   `parts[].key`), whether it's grounded or `mated`, and its world `bbox`.
4. `add_mate`, one joint at a time, then **`screenshot` to check it sits the way
   you meant** (see orientation below) before the next.
5. Drive it: `set_mate_value` for the free motion, `add_relation` to couple
   joints, and `animate_mate` to see it move.

### Connectors: which entity, and which way it faces

Each side of `add_mate` names ONE entity of that instance's part — `{face}`,
`{edge}`, or `{vertex: {edge, end: "start"|"end"}}` (a corner, as an end of a
named edge) — with the names from that part's entry in `parts`. The entity
gives the connector a frame:

| Entity                      | Origin                                                      | Z axis                                                                               |
| --------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Flat face                   | its centre                                                  | the **outward** normal                                                               |
| Round wall (cylinder, hole) | on its axis, mid-length (`anchor` `start`/`end` = its ends) | along the axis, pointing the part's **positive** way (+Z for an upright pin or bore) |
| Circular edge (a rim)       | its centre                                                  | the outward normal of the flat face it bounds                                        |
| Straight edge               | its midpoint                                                | along it, the part's positive way                                                    |
| Vertex                      | the corner                                                  | the part's own Z (and X)                                                             |

An edge is named after the two faces it joins, sorted and joined with `∩`: on
a box primitive whose faces are `<id>/+z` (top), `<id>/+y` (back) and so on,
the top-back edge is `<id>/+y∩<id>/+z`.

`offset: {x, y, z}` moves a connector within its own frame (mm, numbers or
expressions) — a hinge set in from an edge, a gap between faces.

**Orientation.** By default the two Z axes **face each other** — right for two
flat faces touching (a part's bottom face on a plate's top face sits on it).
`flip: true` points them the same way instead. That matters for **two round
walls or two straight edges**, whose Z both point "up" their part: without
`flip` the second part comes out **upside down** (a pin turned over in its
hole). `turns` (0–3) then rotates `b` in quarter turns about Z, for a fastened
or sliding part that should face another way. If a screenshot shows a part
reversed, **`edit_mate`** it with `flip`/`turns` changed — don't delete and
re-add: deleting a mate also deletes the relations that use it.

### Mate types and their free DOFs

Values are measured in the frame of `a`'s connector: `t*` in mm along its X/Y/Z,
`r*` in degrees about them, positive by the **right-hand rule** (thumb along the
axis, fingers curl the positive way). Which way that turns a part depends on
where it lies from the axis, so **try a value and look** (`screenshot`, or
`animate_mate`) before setting limits. The summary lists each mate's `free`
DOFs with their current values.

- **fastened** — nothing moves (glue two parts; with `turns` to orient).
- **revolute** `rz` — turns about Z: a hinge, a wheel on an axle (round wall
  to round wall, or face to face for a turntable).
- **slider** `tz` — slides along Z: a drawer, a piston, a rack driven by a pinion (with a rack relation).
- **cylindrical** `tz`, `rz` — slides and turns: a pin in a hole, a shaft in a
  bushing. Use the two round walls.
- **planar** `tx`, `ty`, `rz` — slides and turns on the plane: a part on a
  table (two flat faces).
- **ball** `rx`, `ry`, `rz` — turns any way about the point: a ball joint (two
  vertices, or two centres).
- **width** `tx`, `ty`, `rz` — centres `b` between two parallel faces of `a`:
  a tab in a slot. Give `face` AND `face2` on both sides (the tab's two sides,
  the slot's two walls). Its mid-planes start aligned, so no `flip` is needed.

- **path** `tz` — rides a path (see [Paths and motions](#paths-and-motions)).

`values` sets free DOFs when the mate is made; `limits` `{min, max}` bound them.
`set_mate_value` changes one later (`""` resets it to 0). `edit_mate` changes
anything else in place — type, either connector, flip, turns, limits (`null`
clears one) — keeping the mate's id and its relations; a new type drops values
and limits for DOFs it doesn't have.

**Inside a loop group** (the summary's `loops`: parts held by a closed loop of
mates, like a four-bar linkage) the mates' values depend on each other: a
four-bar's four hinge angles have one degree of freedom between them. The
values `get_scene_summary` shows there report where the solver put each
joint. `set_mate_value` with a **number** drives the linkage there, once: the
rest moves as little as it must, and the value stays a plain number, so a
later value (on any joint) can move it again. An **expression** (a variable,
a formula) is a _standing_ input instead, applied on every solve — give the
input joint one to drive the linkage from a variable. If a value you set
would need an expression elsewhere in the loop changed, `set_mate_value`
fails naming it; **ask the user**, and only if they agree call it again with
`clearExpressions: true`, which replaces that expression with its plain
number. A value the linkage can't reach at all is refused with why.

### Relations

`add_relation` drives one mate's DOF from another's, linearly:

- **gear** — rotation → rotation, `value` = ratio (driven turns per driver
  turn); meshed gears turn opposite ways (`reverse: true` for a belt).
- **rack** — rotation ↔ translation, `value` = pinion radius (mm).
- **screw** — rotation ↔ translation, `value` = pitch (mm per turn). A
  cylindrical mate's own `rz` → `tz` is a lead screw or a bolt.

**Between Gear feature parts** (two gears; a spur on the turning mate and a
rack on the sliding one) leave `value` and `reverse` out: they come from the
teeth, as the dialog's do. Then by default, as the dialog does, `alignTeeth`
moves the driven end the least way that meshes the teeth, and for a rack
`placeRack` first moves the rack to the pinion's pitch distance (by shifting
its mate's connector offset — so mate the rack with a plain `slider` along it,
anywhere beside the pinion) and `limitToRack` limits the driver so the pinion
stays a tooth in from the rack's ends (skipped when the driver already has
limits). Pass any of them `false` to skip it. The result's note says what each
did, or why it couldn't. `edit_relation` takes the same three, off unless given.
A worm and its worm wheel (Gear features `worm` / `wormWheel`) also take
their ratio (starts/teeth) and direction from the parts; pass
`alignTeeth: false` — the wheel is cut to mesh with the worm as modelled, so
insert both parts where the part document has them and mate each with a
`revolute` on its `bore` face.

They chain (a gear train). The driven DOF's own value becomes a **phase** added
on top (to line teeth up); its `free` entry shows `drivenBy`. `edit_relation`
changes a relation's value, direction or ends in place. Setting a driven
DOF with `set_mate_value` sets its driver instead — so give it a number, not an
expression. A loop of relations, or two relations driving one DOF, is refused.

### Reading problems

- An op that makes a mate or relation the solver can't satisfy returns
  **`ok: false` with its `createdId`** and why (e.g. "Over-constrained: this
  mate conflicts with the other mates holding these parts") — it's kept so you
  can see it: `edit_mate` / `edit_relation` it into one that holds, or
  `delete` it. Two grounded
  parts can't be mated together unless they already sit where the mate puts
  them.
- `get_scene_summary` marks each broken mate/relation with `problem`, and a
  mate whose connector had to be re-found after a part edit with `warning`
  (check it landed on the intended face).
- **Finding the culprit:** when several mates hold the same parts and one
  conflicts, `set_suppressed` suspects one at a time (they're kept, and the
  parts stay put) until the problems clear, then fix that one with
  `edit_mate` and `set_suppressed` it back (`suppressed: false`). The summary
  marks suppressed mates and relations `suppressed`.
- `parts[].problem` says a part's document is missing, broken or still loading.

### Seeing it move

`animate_mate` (a read: nothing is saved) sweeps one free DOF of a mate and
returns a screenshot at each of 2–8 evenly spaced values — by default between
its limits, else a full turn or 20 mm. Sweep a relation's **driver** and
everything it drives moves too. Frames captioned with a problem show where the
motion jams. A symmetric part can look the same half a turn apart, so pick a
frame count that shows the motion you care about.

### Paths and motions

For something that travels — a ball through a machine, a cable car, a drag
chain — make a **path**, put the part on it with a **path mate**, and save a
**motion** that plays it.

1. `add_path` through connectors on the parts it passes: a hole's round wall
   (the path runs along its axis; `anchor` `start`/`end` picks an end), a flat
   face (straight through it), a vertex or a ball (no direction: `smooth`). Two
   or three waypoints usually do: put one where the path enters each part and
   one where it leaves. Where it must follow a bent tube, `follow` the sketch
   line, arc or spline the tube was swept along (both waypoints on that part).
   Points can be offset off a face (`offset` `{z: …}`) for a place with no
   geometry. The path moves with the parts.
2. `add_mate` type `path` with `pathId` and `b` on the part that rides: a ball's
   round face (its centre rides, `orient: "keep"`). `tz` is mm along the path,
   or percent of it with `percent: true`, which survives the path's length
   changing. The summary's `paths` gives the length and each waypoint's
   `distance`: use those for keys.
3. `add_motion`: tracks of keys `{t, value, ease}` on mates' free DOFs. Several
   tracks run on one clock (a turntable's `rz` and the ball's `tz`). Give a ball
   that drops or rolls `ease: "gravity"` (`roll: "hollow"` for a tennis ball):
   the next key's time is worked out from the drop, not from its `t`, and later
   keys move with it; the op's note says when each comes. Fast parts are easier
   to see with `speed: 0.25`. The next ball: its own instance and path mate, and
   a track with `repeat: {mateId, dof, delay}`. `visibility` hides it before it
   appears and after it leaves.
4. `animate_motion` to look: pass `from`/`to` to look closely at a part of it.

Gravity follows the path; it doesn't bounce, collide or fly free.

### Checking for clashes

`check_interference` (a read) intersects the solids exactly, where the parts
are now: `instanceIds` against the rest, or every pair; each overlap comes with
its volume (mm³). Parts that only touch (a face on a face, gear teeth flank to
flank) don't count. For a mechanism, `set_mate_value` its driver to a few
positions and check at each. A clash usually means a part is a little too big,
mated a little off, or a gear needs a profile shift (a pinion under 17 teeth on
a rack). The user sees the same in the Interference panel (toolbar).

### Worked example (pattern, not literal API)

> "Hinge a lid on a box, opening up to 110°."

1. Part documents `Box` and `Lid` (model each, `rename` them).
2. `new_document` `{kind: "assembly", name: "Hinged box"}`;
   `insert_instance` Box (grounded), then Lid.
3. `get_scene_summary` → the Box's top-back edge (`…/+y∩…/+z`) and the Lid's
   bottom-back edge (`…/+y∩…/-z`), by name from `parts`.
4. `add_mate` `revolute`, a = the Box edge, b = the Lid edge, `flip: true`
   (two straight edges); `screenshot` — the lid should lie closed on the box
   (if it's turned over, `edit_mate` it with `flip`/`turns` changed).
5. `set_mate_value` the hinge to 30 and `screenshot`: does the lid lift, or
   swing into the box? For an edge along +X with the lid lying toward −Y of
   it, opening is **negative**. `edit_mate` the limits to match (here
   `{rz: {min: -110, max: 0}}`) and set it back to 0.
6. `animate_mate` the hinge: with limits set, it sweeps between them, open to
   closed.

## Recipes

- **Block / cylinder / sphere:** `add_primitive`.
- **Profile → solid:** `add_sketch` on a plane/face with entities (use the sugar
  shapes — rect/circle/polygon — instead of placing every line), then
  `add_extrude` with `mode: "new"`.
- **Boss on a face:** sketch on the body face → `add_extrude`. Extruding a sketch
  that sits on a solid's face (or a body face directly) **defaults to `add`** onto
  that solid and goes **outward**.
- **Pocket / hole:** same, but `mode: "remove"` — a removal cuts **into** the body
  by default (the direction is implicitly inward; the `flip` flag reverses it).
  For a hole/pocket that must pass entirely through, set `extent: "throughAll"`
  (with the `targetId`) instead of guessing a distance. **`throughAll` is for
  cuts only** (`mode: "remove"`) — it's not offered for new/add.
  A cut also takes `offset`: a clearance the profile is grown by sideways (the
  depth stays exact) — sketch the part's true outline and set `offset: 0.2` for
  a pocket it slides into, rather than drawing the pocket oversize by hand.
- **Bolt holes:** `add_hole` instead of circles + a cut. Sketch POINTS (or
  circles — their centres count) where the holes go, on the face to drill, then
  `add_hole` with that `sketchId`: `size: "M3"` (M2–M12) picks the ISO clearance
  diameter by `fit` (close/normal/loose), and `holeType` `counterbore` /
  `countersink` take the matching ISO head pocket; `tapped` drills the tap
  drill — cosmetic by default; `thread: "modelled"` cuts a real ISO thread (`params.clearance`, default 0.1 mm per part, keeps a printed screw from binding). Default is through all; `extent: "blind"`
  with `params.depth` (and `tipAngle`, 0 = flat bottom) for a blind hole. `extent: "upToNext"` drills through the first stretch of material
  each hole meets and stops at the gap after it (no drill point). `fit: "exact"`
  makes the hole the screw's own diameter. Holes cut every part they reach; pass `targetId` to
  cut only that one.
- **Gears:** `add_gear` makes an involute spur gear (or `gearType: "internal"`,
  a ring gear) as a body on a plane: `params.teeth`, `params.module` (or
  `params.pitchDiameter`), `params.thickness`, a `bore`. For a PAIR, make the
  first gear, then the second with `meshWith: <first id>` and
  `placeBeside: true` — it takes the module and pressure angle and is placed at
  the meshing distance with its teeth in mesh, so never compute the centre
  distance yourself; `params.placeAngle` (degrees) picks which side. A meshed
  gear keeps no module or pressure angle of its own (don't pass them; the
  scene summary's `gears` shows the ones it uses), so changing the first
  gear's module resizes both. Deleting the first gear leaves the second where
  it is, with those values as its own. A pinion
  inside a ring gear works the same way. A RACK (`gearType: "rack"`) is a
  straight toothed bar whose length is `params.teeth` tooth pitches (teeth × π
  × module; `params.endMargin` adds plain bar at each end, `params.rackHeight`
  is back face to pitch line): make the pinion (a spur), then the rack with
  `meshWith: <pinion id>` and `placeBeside: true` — `params.placeAngle` picks
  the side, `params.slide` slides it whole teeth along. To animate them, use
  an assembly and a gear relation, or for a rack a rack relation between the
  pinion's revolute and the rack's slider — with no value, so it reads the
  teeth, aligns them, puts the rack at the pitch distance and limits travel
  to the rack (see Relations).
- **Screws:** `add_screw` makes metric screws as a new body (`head`: socket /
  button / flat (countersunk) / hex, or `set` — a headless set screw with a hex
  socket in its end — or `none` — just the threaded shank, a stud or threaded
  rod; `size` M2–M12, `params.length` under the head — overall for flat).
  Say where with any mix of: `holeId` of a Hole feature — one screw in every
  hole, at the hole's metric size, seated on the counterbore floor (or flush
  in the countersink), following the hole; `sketchId` — one at every point
  and circle centre, following them; `at: [{plane, x, y}]` — fixed spots on a
  datum, reference plane or planar face. Each screw's head sits on its face
  (or plane, or the point's sketch plane) and its shank goes in against the
  normal; screws in a Hole go into their holes. `flip` reverses
  them all. With no location, one screw at Top's origin.
  Each screw is its own part (`<id>`, `<id>#1`, … in that order); to remove
  one of them, `delete_part` it — that adds a Delete part step and leaves the
  Screw feature (and anything built on it before) as it is. The same works
  for one copy of a pattern or mirror. Deleting the Hole leaves its screws where they are.
  The thread is cosmetic by default (a plain shank — quick, and right for a
  bought screw in a CAD model). `thread: "modelled"` gives a real ISO helix
  with a lead-in chamfer, shrunk by `params.clearance` (default 0.1 mm); in a
  modelled tapped hole (`add_hole` with `thread: "modelled"`) it nests with a
  0.2 mm radial gap, so both can be 3D printed. Printing tips worth passing
  on: ISO pitches below about M8 print poorly on FDM, so prefer a larger
  size; print screws standing on their head (or a headless one upright);
  raise the clearance to 0.15–0.2 for a tight printer.
- **Threads for 3D printing:** `add_thread` cuts a custom thread on a round
  face — use it (not a modelled ISO screw) for printed fasteners, lids and
  lead screws. Model the plain part first, then thread it: a rod (extrude a
  circle) at the thread's major diameter gets its grooves cut in; a hole at the
  minor diameter gets them cut outward. `face` is `{bodyId, faceName}` of the
  rod's side or the hole's wall.
  Leave `params.diameter` out and it's sized from the face. For the other
  half of a pair, pass `match: <the first thread's id>` (a tapped Hole or a
  Screw works too): size, pitch, profile, starts and hand are copied, and
  each half keeps its own `params.clearance` (0.15 mm per part) for the gap.
  `profile: "printable"` (default, 45°, prints upright without supports),
  `"iso"`, `"trapezoid"`. Left out, the pitch is sized with the diameter (1 mm
  below Ø5, 1.5 below Ø8, else 2) — 1 mm and up prints on FDM; `starts` 2–4 for a lid
  that closes in a fraction of a turn. The thread starts at the face's open
  end (a rod's tip, a hole's mouth; `flip` for the other) and runs the whole
  face unless `params.length` is given. Too little material (a rod thinner
  than the thread, a hole wider than its minor diameter) builds with a
  warning about short crests. A screw can still be `boolean` subtracted with
  an `offset`, grown by the offset, before it's moved or patterned.
- **Two-sided / centered feature:** `add_extrude` with `extent: "symmetric"` —
  `distance` is the **total** thickness, half of it each way from the sketch
  (`distance: 20` = 10 mm to each side).
- **Extrude up to a face:** `add_extrude` with `extent: "upToFace"` and
  `upTo: { bodyId, faceName }` (a face from `get_scene_summary`) — the profile
  grows until it reaches that face's plane; `distance`/`flip` are ignored (the
  face sets both length and direction). Up to a round wall, it stops at the plane
  touching the wall where the profile's centre meets it, so it ends flat. The target face must not be parallel
  to the extrude direction. Prefer this over a guessed distance when one body
  should meet another. Two bodies that end up **sharing a face** (touching, no
  overlap) still `boolean` `union` into one — touching counts as joined.
- **Extrude up to the next face:** `add_extrude` with `extent: "upToNext"` stops
  at the **nearest** face of the model ahead in the (flip-adjusted) extrude
  direction that the profile runs into — no target face to name and no distance to
  guess (works in any mode). It **conforms** to that face: a target not
  perpendicular to the extrude axis gives an angled/matching top, not a flat cut
  (same for `upToFace`). The next face must **fully cover** the profile — a face
  that only partially blocks the extrude is rejected with an error (use a smaller
  profile, `upToFace`, or a blind `distance`), and so is a curved one. `flip` reverses the direction;
  `distance` is ignored; it errors if nothing lies ahead that way (flip it). Use
  it for a boss/cut that should reach the first wall in front of it.
- **Revolved part (shaft, ring, bowl):** `add_sketch` with the **profile region**
  to one side of an axis (mark a sketch axis line `construction:true` so it isn't
  part of the region and isn't a wall); then `add_revolve` with that region + an
  `axis` and an `angle` (360 for a full solid of revolution, less for a partial;
  add `symmetric:true` to grow the partial evenly both ways of the profile
  plane). The **axis** is whichever is handy: a sketch line `{sketchId,
entityId}` (get the id from `get_scene_summary`); a plane `{plane: …}` (the axis
  is where it meets the profile plane); or a body face `{bodyId, faceName}`
  (planar face → that intersection; a cylinder/cone face → its own axis, e.g. to
  revolve around an existing shaft); or a straight body edge `{bodyId, edgeName}`
  (the edge IS the axis line). The profile must **not cross** the axis.
  The **profile** can also be a planar body face `{bodyId, faceName}` instead of
  a sketch region — spin a flat face of an existing part straight into a solid of
  revolution, no sketch needed. A curved face (cylinder, fillet) has no plane to
  spin and is rejected.
- **Mirror a body across a plane:** `add_mirror` (body + plane) → a reflected
  **new** body, original kept. Use it for symmetric parts: build one half, mirror
  it, then `boolean` `union` if you need a single body.
- **Swept solid (pipe, tube, extrusion along a curve):** sketch the **cross-
  section region** and a **path** entity — a `line`/`arc` for a simple sweep, or a
  `spline` (open through-point curve) for a freeform path (the path can be in a
  separate sketch). Then `add_sweep` with `profile` + `path: {sketchId, entityId}`
  (get the path's `entityId` from `get_scene_summary`'s sketch entities). The
  profile is swept from where it was drawn: put it AT the path's start point, on a
  plane perpendicular to the path there (an offset profile sweeps offset).
- **Lofted / transitioning solid (e.g. round→square, a funnel):** sketch each
  **section region** on its own plane (use `add_plane` offsets so they're at
  different heights), then `add_loft` with `profiles: [{sketchId, regionId}, …]`
  in order. Sections on the **same** plane won't loft — give them distinct planes.
- **Embossed / engraved text:** `add_sketch` with a `text` entity (`{shape:
"text", p: <baseline-left>, value: "ACME", height: 8, rotation?}`), then
  `add_extrude` with profile `{sketchId, textId}` — `mode:"new"` for standalone
  letters, `add` to emboss onto a face, `remove` to engrave into one. The kernel
  bakes the glyph outlines with their counters/holes (the inside of an "O" stays
  hollow), so you don't place any curves yourself.
- **Offset / inset a profile:** `add_offset` (one connected chain of edges +
  signed `distance`) makes a parallel DRIVEN copy that tracks the source — e.g.
  inset a wall, or make a concentric ring (offset a circle, then extrude the
  region between). Output edges are `derived:true` in the summary; they're
  driven (not directly editable) — to change them, edit the source.
- **Mirror sketch geometry:** `add_sketch_mirror` (a sketch line `axisId` + the
  `sourceIds` to reflect) for symmetric profiles — draw half, mirror the rest;
  the copies track the originals. (To mirror a whole solid, use `add_mirror`.)
- **Repeat geometry (bolt circles, hole rows, fences):** two levels, pick by
  what repeats. For repeated **holes/cuts**, pattern **in the sketch**:
  `add_sketch_pattern` (`kind:"linear"` with `count` + `dx`/`dy`, or
  `kind:"circular"` with `count` + a `center` — an entity point
  `{entityId, at}` or raw `[u,v]`) makes DRIVEN copies of the profile, then
  **one** `add_extrude` remove cuts them all (far cheaper than N bodies + N
  booleans). For a repeated **solid**, `add_pattern` on the body:
  `kind:"linear"` (`dir1` world axis or sketch line, `count1`, `spacing1`;
  optional `dir2`/`count2`/`spacing2` for a grid) or `kind:"circular"` (`axis`
  = world axis / sketch line / cylindrical face, `count`, `angle` default 360;
  `symmetric` spreads ±angle/2). Copies land in ONE compound body, the seed is
  kept. Counts **include** the seed; there is **no radius input** — instances
  rotate about the axis/center, so the radius is wherever the seed sits.
- **Reuse model geometry in a sketch (project/convert):** projecting existing
  body edges onto the sketch plane is available in the UI (Onshape's "Use") and
  is associative, but there's **no agent op for it yet** — reference the geometry
  you need directly (sketch the profile, or use a body face) instead.
- **Round/bevel an edge:** `dress_up` (`fillet`/`chamfer`) referencing the edge by
  its **name** from the scene summary. A chamfer defaults to a symmetric 45°
  bevel; set `angle` (degrees, 0–90) for an asymmetric one — `size` runs along
  the reference face and the bevel leaves it at `angle`, and `flip: true`
  measures from the edge's other adjacent face.
- **Hollow out a body (a box, a printed enclosure, a bottle):** `shell`
  (`targetId` + `faces` + `thickness`) — pick the face(s) to remove (they
  become openings) by **name** from the scene summary; the wall grows
  **inward** from the kept faces, so the body's outer dimensions don't change.
  Omit `faces` (or pass `[]`) for a fully **sealed** hollow shell with no
  opening. The new inner-wall faces are named `"<kept-face-name>/in"` for
  later reference (e.g. filleting an inside corner).
- **Combine two bodies:** `boolean` (union/subtract/intersect) by body ids.
  For a **subtract**, `offset` adds a clearance around every tool before it
  cuts (0.2 = a pocket 0.2mm looser all round than the part; negative = an
  interference fit) — it works on boxes, cylinders and extrudes, not on
  freeform lofted/swept tools. `keepTools: true` leaves the tools in place as
  bodies (cut a pocket for a part and keep the part).
- **Place/duplicate a body:** `transform` (translate + rotate). Set
  `copy: true` to keep the original and emit a moved copy as a new part.
  `axis` picks what the rotation turns about: a world axis (`"x"|"y"|"z"`,
  through the body's own center — a spin on the spot), a sketch line
  `{sketchId, entityId}`, or a straight body edge `{bodyId, edgeName}`. An edge
  axis **hinges** the body around that edge instead of spinning it in place,
  which is what folds a lid, a flap or a bracket leg.
- **Sketch off the base planes:** `add_plane` → sketch on it. Methods: `offset`
  (parallel to a datum/face at a distance — the default), `midplane` (halfway
  between `base` and `refB`), `angle` (base hinged on its `u`/`v` axis by `angle`
  degrees), or `through` (3 world points).
- **Bring in external CAD:** `import_step` with the file's STEP text (an opaque
  body). For 2D drawings, `import_dxf` converts the DXF into an editable sketch
  on a chosen plane — then extrude/revolve it like any sketch.

## Best practices

- **Parameterize with variables.** Prefer named variables and expressions
  (`width`, `wall = width/2 - 2`) over magic numbers, so the model stays editable.
  Define the variables first, then reference them in params/dimensions.
  **Variable names must be letters only** — no digits, spaces, underscores, or
  other symbols, not a reserved math name (`pi`, `sin`, …), and unique. Use
  `wallThickness` / `holeDia` / `outerR`, **not** `wall_thickness`, `r1`, or
  `hole2`; an invalid name is rejected.
- **Predictable sketches, then constrain what matters.** Agent-drawn entities
  carry no constraints, so a sketch _is_ exactly the coordinates you give — place
  points precisely (axis-aligned where you mean it, shared coords where things
  should meet). For a _parametric_ profile, add explicit constraints/dimensions:
  - `add_constraint` — `horizontal`/`vertical` (a line), `parallel`/
    `perpendicular` (two lines), `equal` (two lines or two circles/arcs),
    `tangent`, `coincident`, `pointOnLine`, `midpoint`. Points are `{entityId,
at}` (`at` 'a'/'b' = line/arc ends, 'c' = circle/arc/point center) or
    `{origin:true}`.
  - `trim_entity` / `extend_entity` — clean up rough geometry: trim removes the
    piece of an edge under a `[u,v]` point (bounded by where it crosses other
    edges; an uncrossed edge goes whole, a crossed circle becomes an arc), and
    extend grows an edge's nearest end out to the first thing ahead, recording
    the meeting so it survives later solves. Draw overlapping and trim back
    rather than computing every endpoint exactly.
  - `add_dimension` — `length`/`radius`/`diameter`/`angle`/`distance`; its `value` takes a
    number or a **variable expression** (`"width/2"`), so define the variable
    first and the dimension drives the geometry from it.
    Both re-solve immediately and are **rejected (with a message)** if they
    conflict with, or are already implied by, the existing constraints — the sketch
    is left unchanged. Constraint ids appear in `get_scene_summary`; clear one with
    `remove_constraint`. A value that NAMES a variable stays **linked**: change
    the variable later and the dimension — and the geometry built on it — moves
    with it. (A value that would collapse or invert the geometry, e.g. a length
    variable at 0, is refused and the last good value stands.) Derived
    (offset/mirror/project) and `text` entities aren't constrainable.
- **Parameterize sketch coordinates too.** Any sketch coordinate, radius or
  angle in `add_sketch` accepts a **variable expression string** in place of a
  number (`{shape:"circle", c:[0,0], r:"innerRad"}`,
  `{shape:"line", a:["-w/2", 0], b:["w/2", 0]}`). The entity stores the evaluated
  number **and** the expression, and **reflows when the variable changes** — so
  define your variables first, then build the profile against them and later
  `set_variable` re-drives the whole sketch (and the solids built from it). Use
  this for profile dimensions the same way you use variables for extrude
  distance / primitive dims; keep true one-off positions as plain numbers.
- **Arc/text angles are DEGREES.** `arc` `start`/`end` and `text` `rotation` are
  in degrees (e.g. a semicircle is `start:0, end:180`); they're stored internally
  as radians for you.
- **Exploit symmetry** and reference planes instead of repeating manual placement.
- **Name parts and features** meaningfully (`rename`) — future steps and the human
  read those names.
- **Reference by name, verify by sight.** Resolve faces/edges via the summary;
  confirm results with `screenshot` before building on them.
- **Smallest reversible steps.** One feature at a time; the timeline is the audit
  trail.

## Reporting gaps AND bugs (important)

You are also the project's feedback loop. When something blocks or surprises you,
**do not fake geometry or silently work around it** — call **`report_issue`**:

- `kind: "missing_feature"` — the operation you need isn't expressible with the
  available tools (e.g. variable-radius fillet, projecting model edges into a
  sketch). _(Revolve — incl.
  symmetric + plane/face axes, 3D mirror, sweep, loft, the spline tool, **text** +
  text-extrude, **offset** and **sketch-mirror** (driven), linear/circular
  **pattern**, **sketch constraints + dimensions** (`add_constraint` /
  `add_dimension`), symmetric / through-all / up-to-face / up-to-next extrude, and
  all `add_plane` methods — offset / midplane / angle / through-3-points — exist
  now; use those tools.)_ Include the goal, what you tried, and a suggested API.
- `kind: "bug"` — a tool did the wrong thing or errored unexpectedly (e.g. a
  remove that didn't cut, a name that didn't resolve, a regen error). Include what
  you did, what you **expected**, what you **observed**, and a minimal repro.
- `kind: "friction"` — it worked but was awkward/inefficient.

On the local server these reports are appended to a reviewable log for the developer;
over the hosted connection the tool tells you how the user can send one. Be specific
and concrete. Reporting a gap/bug is a successful outcome, not a failure — it's
how the app improves.

## Worked example (pattern, not literal API)

> "Make a 40×40×10 plate with a 8mm hole in the middle, top edges filleted 2mm."

1. `get_scene_summary` (empty?).
2. Define variables: `w=40, t=10, hole=8, fil=2`.
3. `add_sketch` on Top: a `rect` centred at origin, `w`×`w`; `add_extrude` new,
   distance `t` → the plate body.
4. Sketch a `circle` r=`hole/2` on the plate's top face; `add_extrude` `remove`
   (cuts inward) → the hole.
5. `dress_up` `fillet` size `fil` on the four top edges (by name from the
   summary).
6. `screenshot` to verify; `rename` the part.
