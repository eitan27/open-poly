# Open Poly — Assemblies

Assemblies are documents that place **instances** of parts from other
documents and relate them with **mates**, which can then be driven and
animated. Same rules as `PLAN.md`: this file holds the decisions, the gotchas
and what is not built yet. It is not a changelog: git is the record of what
shipped when.

---

## Model

**Two document kinds.** A record is an assembly iff it has
`StoredDoc.assembly`; there is no separate `kind` field on the record to drift
from it. `doc` stays required and is always an empty `Document` on an
assembly, so the many paths that read `record.doc` need no branch. `DocMeta`
has `kind?: "assembly"` (absent = part) plus `instanceCount`, `mateCount`
and `referencedDocIds`, derived in `metaOf`. **The hazard:** any path that
rebuilds a record from parts (`{ name, doc }`) drops `assembly` and silently
turns the assembly into an empty part. Every such site in the persistence hook
and the sync engine carries it, and tests cover the round trips. A new site
must do the same.

- **Document file:** assembly files are envelope version 2, part files are
  still written as version 1, so a build from before assemblies refuses an
  assembly file ("saved by a newer version") instead of importing it as an
  empty part.
- **Sync hash:** `docHash(name, doc, assembly?)` drops an absent `assembly`, so
  every synced part keeps its old hash. An untouched new assembly counts as
  "blank" and stays local until edited, like a starter part.
- **App:** the assembly's state and behaviour (sources, meshes, mates,
  selection and pre-picks, the Move panel and gizmo, inserting, variables,
  the Animate and Relation dialogs)
  are `useAssemblyWorkspace`; App holds the one Viewport, side panel and
  toolbar both kinds share, and reads what to show in them from it. The
  assembly has its own `useHistory`, and undo/redo route to it.
  While an assembly is open the part UI stands down: the side panel becomes
  `AssemblyPanel`, the model toolbar gives way to the assembly's, shortcuts
  are limited to the assembly mode's, and the agent's part ops are refused:
  only `DOCUMENT_OPS` and `ASSEMBLY_OPS` apply (`agent/commands.ts`; see The
  agent).
- **Variables** are the part document's: the same `Variable` type, the same
  `VariablesSection` / `VariablesPanel`, and the same add/rename/edit/delete
  and evaluation helpers in `document.ts`, which take anything that holds
  `variables`. The section starts collapsed whenever an assembly opens, since
  assemblies use them less than parts do. `solve` evaluates mate values and
  limits against the assembly's variables by default, so the tree, loop
  groups and dragging all see them. Editing one goes through `useMates.commit`
  like a mate edit, so the placements it leads to are kept (delete the mate
  afterwards and the part stays put).
- **Instances, Mates and Relations fold** as Variables does (the same
  `params-heading collapsible` heading). They start open; their ＋ buttons
  open a folded section, so what's added shows.
- **Expression fields autocomplete variable names** (`ExprInput`, a drop-in
  for `<input>`, in parts and assemblies alike): the open document's
  variables come from the `ExprVariables` context App provides, so no dialog
  passes them down; the list is a portal at the field, and while it's open
  Enter/Tab complete and Esc closes only the list. The sketch dimension field
  (`DimValueInput`) is built on it. A new expression field should use it.
- **Renaming a variable renames its uses** (`renameVariable`): the variables'
  own expressions, and a part's feature expressions (`renameInFeatures`, only
  the keys that always hold one, so a name like "box" can't rewrite a kind)
  or an assembly's mate values and limits (`renameInMates`). The name field
  commits on Enter or leaving it, not per keystroke, so the names typed on the
  way don't rewrite anything, and a rename onto an invalid or taken name only
  sets the name. Committing an empty name drops the link: the old references
  stay as they were, flagged, until edited.
- **Thumbnails** are captured on `paintSeq` in App: a part bumps it when its
  regen settles, an assembly when every source has loaded (or failed to).

The persisted shape is `src/assembly/types.ts`:

```ts
interface AssemblyDoc {
  instances: Instance[];
  mates: Mate[];
  variables: Variable[]; // the parts' Variable type; mate values and limits name them
}

interface Instance {
  id: string;
  name: string; // "Bracket <1>", editable
  source: { docId: string; partId: string }; // partId = "<featureId>" or "<featureId>#<n>" (parts.ts)
  grounded?: boolean; // fixed in world space
  transform: Mat4; // its placement; for a mated part, the last solved one
  hidden?: boolean;
  color?: number; // 0xRRGGBB override; absent = the part's own colour
}

interface MateConnector {
  instanceId: string;
  ref: { kind: "face" | "edge" | "vertex"; name: string; center?: Vec3; normal?: Vec3 }; // name + fingerprint
  ref2?: ConnectorRef; // a width mate's second face
  anchor: "center" | "start" | "end"; // where along a cylinder or edge
  offset?: Partial<Record<"x" | "y" | "z", string>>; // moves the frame within itself (mm, expressions)
}

interface Mate {
  id: string;
  name: string;
  type: "fastened" | "revolute" | "slider" | "cylindrical" | "planar" | "ball" | "width";
  a: MateConnector;
  b: MateConnector; // values are always b relative to a
  values?: Partial<Record<Dof, string>>; // one per free DOF, text (mm, degrees); absent = 0
  limits?: Partial<Record<Dof, { min?: string; max?: string }>>;
  flip?: boolean; // Z axes aligned instead of opposed (width: the other way round)
  turns?: number; // quarter turns of b about Z
  suppressed?: boolean;
}
```

**An instance is one part, not one document.** A part document can produce
several parts (`ext1`, `ext1#1`, … — `parts.ts`). Inserting a document inserts
one instance per ticked part, each independently movable; that's what users
expect when they modelled a gear pair in one file.

**Several at once** (`copies.ts`): each part in the Insert dialog has a count
(the "Instances" column beside "Parts"). A count of 0 is the part left out,
and the tick is the same state: unticking sets 0, ticking sets 1. ▶ on a row
unfolds a picture of the part (`PartPreview`: flat-shaded triangles on a 2D
canvas from the Home corner, not a WebGL context per row, which browsers cap),
and each instance row a ⧉ Duplicate that asks how many copies. Copies are
never stacked (they'd look like one part, and only the top one could be
clicked): they're laid out in a grid of about √n columns, a gap apart. With
every count 1, an insert keeps the document's arrangement, beside what's
placed; with any above 1, each part's copies get a grid, the grids side by
side past what's placed. Duplicates go in a grid beside their original —
past everything, level with it, if that would overlap a part — turned as it
is, in its colour, with no mates and not grounded. The new instances end up
selected, and either is one undo step.

**References are live.** An instance follows the latest saved state of its part
document. Rules that fall out of this:

- **No cycles:** assemblies may only insert _part_ documents.
- **A missing source** (deleted, or not yet synced from Drive) draws nothing;
  its row shows ⚠ with the reason, and its mates are skipped with ⚠.
- **A part that's gone from its document** (a cut split `ext1` into
  `ext1#1`…, or a body was deleted) is the same: an instance resolves by its
  `partId` alone, so one that no longer exists draws nothing and its row says
  "This part no longer exists in …" with ⚠.
- **Deleting a part document an assembly uses** warns and names the assembly,
  found through `referencedDocIds` on the assemblies' metas without loading
  them.

---

## Geometry comes from the cache, not the kernel

Assembly rendering and mating need **no OCCT** in the common case. Each part
document's `StoredDoc.meshes` already has the tessellation plus `faceGroups` /
`edgeGroups` with persistent `name`s and analytic `surface` tags. Each
instance's placement is baked into a copy of its part's mesh (`placement.ts`
`placeMesh`, cached per instance and transform), so the Viewport sees ordinary
world-space bodies: picking, highlights, section view and the gizmo's drag
preview work on them unchanged, in the one Viewport App already mounts.

- **Unbuilt sources** (`DocMeta.unbuilt`: came from Drive, never opened) are
  regenerated in the same kernel worker in the background and their meshes
  written back with `putMeshesIfUnchanged`, which writes only if the record's
  `updatedAt` hasn't moved since it was read. The worker's caches are
  content-keyed, and the open model (an assembly's empty part) has nothing to
  clobber.
- **Staleness:** sources are re-checked against `listMeta` on window focus and
  visibility, and only those whose `updatedAt` moved are re-read
  (`useAssemblySources`).
- **Connector frames come from the mesh, not the kernel.** Threads, some imports
  and parts saved by an older build have round walls made of flats, so `frames.ts`
  fits what people mate from the tessellation:
  - a flat face → area-weighted centroid + normal;
  - a facet cluster → the axis perpendicular to every facet normal, and a
    circle fit to its vertices. A cluster that also holds tangent flats (a
    slot's round end, a fillet) is grown out from the picked facet, and only a
    narrow facet (< 20° of arc) may stand for the wall;
  - a rim (one circular edge, or a chain of chords) → a circle, with Z taken from the flat face it bounds;
  - a straight edge → its midpoint and direction.

  So any saved mesh can be mated as it is, with no rebuild.

**Not built: per-instance matrices.** Every instance's mesh is baked where
the solver puts it. Animation doesn't need more: it poses the baked meshes by
matrix (see Motion). Geometry shared between instances of one part, with an
optional `matrix` on `FeatureMesh`, would save memory and the re-bake after an
edit, but nothing is slow enough yet to need it.

---

## Mates

**A mate is a joint, not a constraint.** This is Onshape's model, not
SolidWorks': each mate holds two frames together and says which motions are
left free, so one Fastened mate makes a rigid joint (in the constraint model
it takes three, each removing some freedom). Mates between the same parts
still combine, through the loop solver (see "Solver"), so three planar mates
holding a box into a corner also work.

**Every mate joins two frames**, inferred from the face, edge or vertex
picked. Z is the face normal, cylinder axis or edge direction; X is world X
projected onto the plane, in part coordinates, so it doesn't flip between
rebuilds. By default the two Z axes are opposed, so two faces touch. **Flip**
aligns them and **Rotate 90°** adds quarter turns about Z. A cylinder or edge
offers Middle / Start / End, shown by a ghost marker (ring and Z arrow, drawn
through parts).

**A vertex** has no name of its own, so it's stored as the end of a named
edge it meets, nearest its fingerprint, and its frame takes the part's own
axes (as Onshape's vertex connectors do): one Fastened mate between two
corners, flipped, seats one box in another's corner the way both were
modelled. **An offset** on a connector moves its frame within itself (mm along
its own X/Y/Z, expressions that may name variables), set per side in the Mate
dialog (`connectorMatrix`). Offsets live on connectors, not on the mate, so
there's one place to look.

Connectors are stored by **persistent face/edge name + fingerprint**, so they
survive part edits the way chamfer refs do. One re-found only by its
fingerprint (its name gone after an edit) still works, with an amber ⚠ badge
on the mate saying to check it (`connectorWarnings`), as a timeline feature
flags a re-matched reference. The fingerprint is where the face was when it
was picked, so a renamed face that has also moved isn't re-found: the mate
shows ⚠ as broken until it's re-picked.

| Mate        | Free DOFs  | Typical use             |
| ----------- | ---------- | ----------------------- |
| Fastened    | —          | bolted together         |
| Revolute    | rz         | hinge, wheel on axle    |
| Slider      | tz         | drawer, piston          |
| Cylindrical | rz, tz     | shaft in bushing        |
| Planar      | tx, ty, rz | part sliding on a table |
| Ball        | rx, ry, rz | ball joint              |
| Width       | tx, ty, rz | tab centred in a slot   |

DOFs are in the frame of `a`'s connector. Ball uses a rotation vector, not
Euler angles, so motion through it can't gimbal-lock.

**Width** takes two parallel faces on each part. Each pair's connector is the
plane midway between them (`midplaneShape`: normal made canonical so pick
order doesn't matter, origin at the midpoint of the two face centroids),
stored as `ref` + `ref2`. It solves as Planar between the two mid-planes,
except that by default they point the same way (a tab sits in its slot the
way up both were modelled) and Flip turns it over. Paired with a second mate
on the same parts (Width + Planar for a tab in a slot) it goes to the loop
solver.

**Making mates** (`useMates`, `MateDialog`). The assembly toolbar has a
button per mate type (keys F R S C P B W, M for the last used), so the dialog
shows its type as one button opening a menu of all seven.
A custom menu, not a `<select>`: on macOS a select's native popup swallows the
next click on the canvas, which here is the first face pick.

- **Where it could anchor.** While a slot listens, the face, edge or vertex
  under the pointer shows its candidate connector points (`candidatePoints`):
  a face's centre (a cylinder's middle and ends) and its corners, an edge's
  middle and ends, a vertex itself. Small opaque markers on top of everything
  (the "marker" ghost); the one a click takes, the entity's centre or the
  vertex, is larger. A click near a corner already picks the vertex, so the
  markers show what's there rather than snap. The view's hover clears when
  the pointer leaves it, so nothing stays lit under a dialog.
- **Picking first.** With no dialog open, clicked faces and edges gather as a
  selection, as in a part document (click one again to drop it; empty space
  or Esc clears them), while the part clicked last keeps the move gizmo. With
  two or more gathered the gizmo is hidden, or its arrows cover the next face.
  Opening a mate fills its slots from them, grouped by part with the part that
  has more picks first. **All or nothing:** if any pick can't go in a slot
  (two faces of one part, more faces than the mate takes, a face nothing
  anchors to, Width without two parallel faces a part), none are used and the
  dialog opens empty with a note. Three faces can start a Width mate.
- **Turned to fit.** When a new mate's slots fill, or its type changes, and it
  would be over-constrained the way it faces (flush ends default to
  touching), the dialog tries Flip and, for Fastened and Slider, the quarter
  turns, and keeps the first that holds. Silently, with nothing to point at
  (the mate never existed the other way round); the Flip button shows as
  pressed. A Flip pressed afterwards is respected.
- **The mates list** reads "A ↔ B · values" (`mateValuesText`: "15 mm",
  "x 3 mm · y 4 mm · 30°", or "lift = 25 mm" when an expression sets it).
  Hovering a row shows its connectors in the view, as the open dialog does;
  clicking it edits.
- **One after another.** Once a new mate is complete and holds, clicking
  another face makes it and starts the next (same type) from that face; the
  title counts them and Cancel reads Close. Create makes the mate and closes.

---

## Solver

**A hybrid: exact composition for the tree, numeric for loops**
(`src/assembly/solve.ts`, `lm.ts`; pure TypeScript, no DOM or kernel).
Plain open chains, which are most assemblies, stay exact and instant; only
the parts a loop joins are solved numerically. Special-casing combinations of
mates on one pair (Planar + perpendicular Planar → Slider, …) was rejected:
closed linkages need the numeric solver anyway.

1. The mate graph gets a WORLD node with an edge to each grounded instance,
   so two grounded instances joined by mates are a loop like any other.
2. It's split into biconnected blocks (Tarjan, on the multigraph, so two
   mates between one pair are a block of their own).
3. Walking out from WORLD (then from the first instance of each ungrounded
   group, at its stored transform), a block that is **one mate** places its
   far end by composition, `T_b = T_a · C_a · M(values) · F · C_b⁻¹` (`C` the
   connector frames, `M` the motion from the DOF values, `F` the face-to-face
   turn plus quarter turns), reversed when reached from `b`.
4. A block with **more than one mate** is a **loop group**, solved
   numerically, anchored at the instance the walk reached it from (and any
   grounded instances in it). Whatever hangs off it is composed again.

**The numeric part.** Each mate becomes residuals that vanish exactly when it
holds: the relative motion `(T_a·C_a)⁻¹ · T_b·C_b·F⁻¹` must have no
translation or rotation in the directions its type forbids (`HELD`).
Rotations use matrix-column differences (zero only at the right orientation,
not at a half turn), scaled by the group's size so they weigh like mm.
Levenberg–Marquardt (numeric Jacobian, dense Cholesky, damping λ·I) solves for
a small motion of each free part about the middle of its connectors. λ·I
takes no step in directions the mates leave free, so the answer is the one
nearest the start, and the start is **where the parts are** (their stored
placements, carried along with the anchor): that's what keeps a linkage on
its branch (elbow up stays up). If that start doesn't converge, the group is
retried from a tree composition of its mates' stored values.

- **Values inside a loop group**, as stored, only report where the mate is:
  they're read back from the solved poses, and `keepSolved` writes them into
  the mates on every commit, so deleting a mate that turns the loop back into
  a tree doesn't make anything jump. An **expression** drives instead: it
  becomes a residual, which is how a crank angle on a variable turns a
  four-bar. Limits are one-sided residuals, active only when crossed.
- **A typed value drives once** (`loopInput.ts`): a number typed into a mate
  in a loop group (the Mate dialog, the agent's `set_mate_value`) drives one
  solve (`SolveOptions.drive`) with every free part held softly where it is
  (`hold`), so the group moves as little as it can and an earlier entry is
  overridden only where the loop forces it. The result is stored as plain
  numbers, so the next entry or drag can move the group again. An expression
  is a standing input: one that leaves the value nowhere to go is named (the
  fewest that must go: one if one will do) and cleared — replaced by its
  plain number — only after the user's Continue (`ConfirmDialog`) or the
  agent's `clearExpressions: true`. A value the group can't reach even with
  every expression cleared is refused with the solver's reason, asking
  nothing. A relation is never cleared: a value one drives is set through
  its driver, as anywhere.
- **Conflicts.** Redundant but consistent mates solve to zero and raise
  nothing. If a group can't be satisfied, the latest mate in list order whose
  removal lets the rest hold is flagged "Over-constrained", and the group is
  shown solved without it; if no single mate explains it, every mate left
  unsatisfied is flagged.
- **Cost.** A satisfied group costs one residual evaluation. LM stops once the
  cost stops falling, and the conflict search uses one start per try, since it
  reruns on every solve while a conflict stands.
- **Keeping placements:** every edit that changes what mates hold (add, edit
  or delete a mate, ground, remove an instance) stores the solved placements
  as the instances' own (`keepSolved`), so a part whose mate is deleted stays
  put.

---

## Moving parts

**Dragging a tree-mated part** moves it along its mate's free DOFs: the drag
is projected onto the mate's motion (`valuesForPose`) and written as its
values, clamped to its limits. A revolute (and a planar or cylindrical part in
Rotate mode) gets the rotate gizmo on the mate's own axis; a ball turns about
world X/Y/Z through its centre. A fastened part has no gizmo, and a part a
tree mate positions moves only through that mate. A value that is an
expression is a standing input: a drag that needs it changed shows the move
as if it were cleared, and on release asks before clearing it (the same
`ConfirmDialog` as a typed value). Inside a loop group, the expressions that
held the part back are the ones named. Cancel puts the part back
(`ViewportApi.releaseDragPins`). Revolute values unwrap past ±180° from the
previous value.

**What else moves** follows Onshape's rule (`drag.ts`): each part mated to the
dragged one stays where it is wherever its mate allows, and only the motion
that mate forbids carries it along, live during the drag. Dragging a base
along a planar mate's plane, or turning it about the plane's normal, slides it
under the part on top; lifting it carries that part up. Parts further along
keep their mates' values and follow their own neighbour; a neighbour whose
value is an expression is carried, not rewritten. Each drag frame re-solves
the assembly with the drag applied, and the preview uses the same rounded
values the release commits, so letting go never jumps.

**Dragging inside a loop group:** the part gets the free gizmo, and the group
is re-solved with a soft pull toward the drag and a far weaker pull holding
each other part where it was (`SolveOptions.goals`), then once more with the
mates alone so they hold exactly. A four-bar's coupler drags the crank and
rocker round as far as their hinges allow. An anchor that nothing holds (not
grounded, not placed by a mate further back) is free in that solve too, so
dragging either of two parts locked together moves both. Pulls are squared,
so a stay 100× weaker than the drag counts 10⁴× less: the lag is under
0.01 mm.

**The Move panel** (`MoveDialog`, `moveReadout.ts`) reads out live while the
gizmo is dragged (1 mm / 5° snap, as in modelling) and takes typed values on
Enter or leaving the field; Esc cancels. A part one tree mate positions shows
that mate's own values (Distance, Angle, Offset, Turn), and typing one sets
the mate. Any other part shows Move X/Y/Z or Angle about the chosen axis: how
far it has moved since it was selected, measured from where the solver
actually put it, so a part in a loop reads what its mates let it do. Typing
one moves it by the difference, through the same path as a drag.

**Suppressing** a mate or relation (the toggle on its row, as the timeline's
for features) leaves it out of the solve and keeps it; its row dims and reads
"suppressed", and parts it held stay where they were.

**A grounded part has no gizmo:** it stays where it is until it's
ungrounded, as in Onshape.

**Not built:** Onshape's "stay where your mate allows" applies one step out
from a tree-dragged part only; parts hanging off a loop group follow their
mates' values.

---

## Motion

**Animate** (▶ on a mate's row, `AnimateDialog`, `useMateAnimation`,
`animate.ts`) sweeps one free DOF from a value to another in a time, once,
looping or bouncing. It starts between the DOF's limits when both are set,
else from where it is: a full turn for a rotation (looping), 20 mm for a
translation (bouncing).

- **Nothing is written to the document.** Each frame is a `solve` with
  `SolveOptions.drive` setting the DOF, and the parts are posed through
  `ViewportApi.poseBodies`: a matrix per part, from where its mesh was baked to
  where the frame puts it, as a gizmo drag poses bodies. No mesh is re-baked and
  React doesn't re-render per frame; only the readout updates, ten times a
  second. Stop, Close, or any edit to the assembly releases the poses. A
  finished Once holds its last frame until then.
- **A driven DOF drives a loop.** Inside a loop group a plain-number value
  only reports where its parts are (see Solver), so `drive` counts as an
  expression would, and animating a four-bar's crank turns the linkage. Each
  frame is seeded from the one before (`animator`), so a loop stays on the
  branch it's on. Limits don't clamp `drive`: the sweep was chosen with them in
  view, and a sweep past them is what the user typed.
- **Connector frames are fitted once per Play**, cached by connector:
  nothing that moves them can change while the dialog is open.
- **The view is the dialog's** while it's open: picks are ignored, and the
  selection, the Move panel and the Mate dialog are closed. Opening a Mate
  dialog or editing a mate closes it, as Esc does.
- **The sweep is tried before it plays** (`checkSweep`, off the event, on
  opening and on any change to the DOF, From/To or the assembly), counting
  only problems the assembly doesn't have at rest. **Locked** — a nudge of
  1° / 0.2 mm either way from where it stands fails — disables Play, Video and
  GIF, and the dialog says so on opening, naming the mates whose suppressing
  alone frees it (found by trying each, up to 40). **Jams** — it moves, but a
  sample along From→To fails — keeps Play (seeing where it stops is useful)
  and disables export, saying where. Export also stops on its own at a frame
  the mates can't hold, rather than saving parts pulled apart.
- If a frame leaves a mate the solver can't satisfy, the animation stops there
  and says which.
- **Export** (Video / GIF in the dialog, `exportAnimation.ts`) saves one cycle:
  once from end to end, a loop's sweep, a bounce there and back. Frames are
  rendered, not recorded off the screen, so a slow machine drops none: each
  is the same per-frame solve, posed through `poseBodies` and drawn through
  `ViewportApi.drawFrame` (the view as it is, highlights off) onto a hidden
  canvas. Video: 30 fps, 1280 wide, through `captureStream` and a
  `MediaRecorder` paced in real time. **MP4 (H.264) first** where it records
  (Chrome, Edge, Safari), as that's what plays on a Mac, an iPhone, in Keynote
  / PowerPoint and in mail; WebM only where it doesn't (Firefox). H.264 is
  named outright (`VIDEO_TYPES`): a bare `video/mp4` can be VP9 in Chrome. GIF: 20 fps, 640 wide, each frame quantized to its own palette by
  `gifenc`; a Once GIF plays once, the others repeat. Like Stop, it lets go of
  the poses when it's done; Cancel stops it with nothing saved.

**Relations** (`relations.ts`, the Relations section under Mates,
`RelationDialog`, `useRelations`) couple one mate's free DOF to another's,
linearly: the driven value is its own stored value plus k times the driver's.

| Type              | Ends                   | k (driven per driver unit) |
| ----------------- | ---------------------- | -------------------------- |
| Gear              | rotation → rotation    | −ratio                     |
| Rack (and pinion) | rotation ↔ translation | r·π/180 mm per degree      |
| Screw             | rotation ↔ translation | pitch/360 mm per degree    |

A translation driving a rotation uses 1/k; Reverse negates k.

- **The driven DOF's own value is a phase,** not where it is: it lines gear
  teeth up. So `keepSolved` never writes a loop's reading back onto a
  relation-driven DOF, and the Move panel's field for one reads the solved
  value, not the stored one.
- **Gear parts** (`gearMesh.ts`): a part a Gear feature made carries its
  teeth, type, centre, axis and tooth direction (`SourcePart.gear`; none if a
  Transform moved it). When both ends of a gear relation turn gear parts, the
  dialog fills the ratio (`12/24`) and Reverse, and **Align teeth** (on for a
  new relation, off when editing) turns the driven gear the least way that
  puts its teeth in the driver's spaces. Reverse is measured, not inferred
  from the gear types: each mate is nudged a degree to see which way its gear
  turns in the world, since a flipped axle turns the other way for the same
  angle. It refuses, with why, gears not at meshing distance, with different
  modules, non-parallel or concentric. Not on the agent's ops yet.
- **Rack parts:** a rack's `GearGeom` has `rack.run`, its `center` a point on
  its pitch line mid-space. A Rack relation whose turning end moves a spur
  gear's part and whose sliding end moves a rack's fills the radius (the
  pinion's pitch radius) and Reverse (nudged, as for gears: the pinion a
  degree, the rack a millimetre along the way its pitch point moves), and
  Align teeth moves the driven end — the rack sliding, or the pinion turning
  — the least way into mesh (`rackMesh`). Phases write at the DOF's own
  precision (0.01°, 0.001 mm). Before aligning, "Move the rack to the gear"
  (`placeRack`, rackPlace.ts) shifts a connector offset of the mate holding
  the rack — measured per offset axis by nudging and solving, so any mate
  and either side works — until its pitch line is at the pinion's pitch
  distance; "Limit travel to the rack" (`rackTravelLimits`) sets the
  driver's limits so the pinion stays a tooth pitch in from either end. The
  agent's add_relation does all of it by default between gear parts.
- **Interference** (interference.ts, the worker's `interfere` op): pairs whose
  world boxes overlap go to the kernel, which intersects the two solids
  exactly (fuzzy 0.01) and measures the common volume; under 0.001 mm³ is
  touching. The worker keeps each part document's solids per save, so a
  repeat check rebuilds nothing. Overlaps draw as "cut" ghosts (removal red,
  on top). Agent: `check_interference`. A check over a motion (Animate,
  sampled every ~2°) was built and removed: gear-on-rack booleans cost
  ~0.5 s a position, far too slow for a sweep.
- **A relation starts from the pose on screen** (`phaseToCurrentPose`): adding
  one, or switching it back on, sets the driven DOF's phase to where it is
  minus k times the driver, so nothing moves. Without it a relation switched
  off to line gear teeth up snapped them back on re-enable (the phase was
  never touched, only the driven part's pose). Editing a relation's value
  keeps the phase, so the driven part does move then.
- **Solving:** every mate's own values are evaluated first (with Animate's
  `drive`), then relations in dependency order, so a gear train works in
  whatever order its relations were made. A relation-driven DOF is `forced`,
  which drives a loop group as an expression would. A cycle of relations, a
  DOF driven twice (the second relation is refused), a driven DOF that's an
  expression, mismatched DOF kinds or a zero or bad value each leave the
  relation out with a ⚠ in its row (`Solution.relationProblems`). Limits don't
  clamp a driven DOF: its driver's do.
- **Moving a driven part moves its driver** (`routeToDriver`, followed back to
  the root of a train): a drag or a typed value sets the root to what puts the
  driven DOF there, so turning either of two gears turns both. A drag routes
  only a driven DOF it actually changed, so a screw within one cylindrical
  mate turns when it's turned. A root that's an expression refuses, saying so.
- **Animate doesn't offer a relation-driven DOF**; animating its driver turns
  it, and a mate with nothing else free has no ▶.
- Removing a mate (or an instance) removes the relations that used it.
  `migrateAssembly` keeps and validates them. An assembly with none has no
  `relations` field, so it's saved and hashed without one.
- **＋ Relation is off until one can be made** (`relationBlocker`), and the
  empty list says what's missing: two mates that turn (a gear), one that
  turns and another that slides (a rack, a screw), or one cylindrical mate on
  its own (a screw on its own turn and slide). Fastened, suppressed and
  slider-only sets can't make one.
- The dialog chooses mates from lists, not picks in the view: a relation joins
  mates, which the view doesn't show. Its problem line is a solve of the
  assembly with the draft added, so it says what the solver would.

### Paths and motions

A **path** is a smooth curve through connectors on the parts, rebuilt from where they are at every solve; a **path mate** puts a part on it, with the distance along as its one free DOF. A **motion** is a saved clip: tracks of keys on several mates, on one clock, with gravity along a path, repeats and hiding. The design, and what was decided building it, is in [PATH-MOTION-DESIGN.md](PATH-MOTION-DESIGN.md).

## Export

**Export ▾** in the Instances header (`exportAssembly.ts`) saves the assembly
three ways, all from the meshes it shows — each visible instance's part mesh
at its solved placement; hidden instances are left out:

- **3MF, assembled, parts kept separate** (the one to print or view the whole
  thing): each instance its own named object, coloured, with its placement
  baked into its vertices rather than left as a build-item transform, so
  every slicer shows the assembly as built. Vertices are welded (to 1e-5 mm)
  so each mesh is closed: a face-by-face tessellation repeats each edge's
  corners, and 3MF wants every edge shared by two triangles.
- **STL, one file, assembled:** every instance merged into one binary STL,
  for tools that only take STL. It can't be told apart again.
- **STL, each part once, zipped:** one STL per distinct part in its own
  coordinates, named with how many the assembly uses (`Bolt ×8.stl`), for
  making the parts — as a part document's Parts list exports each part on its
  own.

Zips (3MF is one) are written with `fflate`. Assembly STEP isn't offered: it
needs the kernel's XCAF (see Not built yet).

## Measure

The part document's passive measure box works in an assembly too: its
picked faces, edges and vertices are measured on the placed meshes, so in
assembly space, and two picks on different parts give the gap between them
(see PLAN.md, "Measuring is passive and shared").

## The agent

The agent reads an open assembly through the same tools as a part
(`agent/assemblySummary.ts`, wired through `AgentContext.getAssembly`):

- **`get_scene_summary`** returns an `AssemblySummary` (`kind: "assembly"`):
  each part once, with the face and edge names a connector can use (so three
  instances don't list them three times), then instances
  by part key with grounding, whether a mate places them and a world bbox;
  mates with both connectors and every free DOF's solved value, marked
  `expression` when one drives it and `drivenBy` when a relation does;
  relations; loop groups; variables; the selection; and each problem or ⚠.
  `readSceneSummary` picks it or the part summary (`getSceneSummary`).
- **`get_document`** returns the `AssemblyDoc`, not the empty part model an
  assembly record carries.
- **`list_documents`** adds `instanceCount` and `mateCount` for an assembly;
  **`new_document`** takes `kind: "assembly"`.
- **Editing** (`agent/assemblyOps.ts`, pure, then `applyAssemblyOp` in
  `commands.ts`): `insert_instance` (a part document's parts, all or by id,
  `count` of each, laid out as the Insert dialog does — `insertLayout` — or
  from a `position`), `duplicate_instance`, `ground_instance`, `add_mate`, `edit_mate`, `set_mate_value`,
  `add_relation`, `edit_relation`, `set_suppressed`, `set_variable` (the
  assembly's own; `setVariableByName` is shared with parts) and `delete` of
  an instance, mate or relation. Each is one step on the assembly's own undo
  history (`AgentContext.assemblyEdit.commit` is `setAssembly`), so Ctrl+Z
  undoes it, and each waits (`settle`) until the edit has rendered and every
  source has loaded and solved, so the result and a read after it see the
  solve.
- **A connector is named, not picked:** a face, an edge, or a vertex as the
  start or end of a named edge, from the summary's `parts`.
  `connectorRefByName` stores the same ref and fingerprint a click would, so
  an agent's mate is re-found after a part edit exactly as a hand-made one is.
  A width mate takes `face2` on each side.
- **A mate the solver can't hold is the op's failure** (`ok: false`, with its
  `createdId` and the reason), as a part feature that fails to build is: it
  stays, so the agent can see it and `delete` it. A relation the solver
  refuses (a cycle, a DOF driven twice) likewise; ends of the wrong kind are
  refused before anything is made.
- **`animate_mate`** is a read, not an op: it sweeps one free DOF of a mate
  and returns a screenshot at each of a few evenly spaced values (2–8,
  default 4), from/to defaulting as the Animate dialog's do. Each frame is
  `animator`'s solve, posed through `poseBodies` and captured, then released,
  so nothing is written and the view is left as it was. A sweep of whole
  turns stops a step short, so its last frame doesn't repeat its first. The
  MCP server returns the frames as images, each captioned with its value and,
  where the motion jams, the mate that can't hold. A DOF a relation drives is
  refused, naming the driver to sweep instead.
- **Edits are in place** (`edit_mate`, `edit_relation`): only the fields given
  change, and the id, name and relations stay — deleting a mate to re-add it
  would delete its relations too. Values merge in (`""` clears one), limits
  merge per DOF (`null` clears one). A new type drops the values and limits of
  DOFs it lacks (a warning names them; a relation that used one reports a
  problem), keeps a width mate's second faces only while it's a width mate,
  and to become one needs both sides given again with `face2`. Edits are
  checked as adds are, and one the solver can't hold is the op's failure.
- **`set_mate_value` is the Move panel's typed value** (`setMateValue` in
  `relations.ts`, shared by both): a DOF a relation drives sets its driver to
  what puts it there, so it takes a number, not an expression.
- **`set_suppressed`** leaves a mate or relation out of the solve, kept, as
  each row's suppress toggle does (`setSuppressed` in `assembly.ts`, from
  keepSolved, so what it held stays put). A relation whose mate is suppressed
  says so. For the agent it's how to find the mate that over-constrains an
  assembly without losing it.
- Part modelling ops are refused while an assembly is open, and assembly ops
  while a part is, each naming what does work.
- **The modeling guide** (`src/agent/modeling-guide.md`, Assemblies) teaches
  the workflow, the connector frames and orientation (two round walls or two
  straight edges need `flip` to stay the same way up), the DOFs per type with
  the right-hand rule, plain numbers vs expressions in a loop, relations,
  problems and `animate_mate`. Its worked example — a lid hinged on a box,
  opening negative — is a test in `assemblyOps.test.ts`, so it stays true.

## Not built yet

**Motion.**

- A relation between DOFs in one loop group whose driver only reports (a
  plain number) uses the driver's stored value, which `keepSolved` keeps
  current, rather than being one more residual solved with the loop.
- Later: a timeline with keyframes over several mates, which Export would then
  save as one sequence.

**Smaller gaps.**

- Drive-only documents appear on the Open dialog's All tab only, since their
  kind isn't known until downloaded. The kind in the Drive file's
  `appProperties` would fix it.

**Later, roughly in order:** sub-assemblies (need a cycle check at insert) ·
exploded views · BOM · STEP assembly export/import (needs the XCAF rebuild that
also unblocks `feat/step-assembly-split`) · in-context part editing · version
pinning (parts have no versions yet).

---

## Testing

- Unit tests in `src/assembly/`: `solve.test.ts` (composition per mate type,
  order independence, limits), `loops.test.ts` (box in a corner by three
  planars, Width + Planar, a four-bar turned a full revolution and dragged by
  its coupler, a slider-crank, conflicts, locked parts dragged from either
  side, a box seated in a corner by one Fastened mate on vertices),
  `drag.test.ts`, `copies.test.ts` (grids, the arrangement kept for single
  inserts, duplicates beside or past what's placed), `exportAssembly.test.ts` (welding to a closed mesh, binary
  STL, the 3MF package, part files and their names), `exportAnimation.test.ts` (each mode's frame values, frame
  sizes), `loopInput.test.ts` (a typed value driving a four-bar, a later entry
  overriding an earlier, an expression named and cleared, an unreachable
  value, a drag past an expression), `relations.test.ts` (factors, gear
  trains, rack, a screw
  in one cylindrical mate, refusals, routing, dragging either gear, save and
  load), `animate.test.ts` (timing, default sweeps, a four-bar's crank
  turned a full revolution by `drive`), `frames.test.ts` (connector fitting,
  vertices, offsets and candidate points on synthetic meshes, no OCCT in
  Node), `variables.test.ts` (mate values and limits naming variables, in the
  tree, a loop and a drag), `assembly.test.ts` (including
  `connectorWarnings`), `mateTypes.test.ts` (`mateValuesText`),
  `moveReadout.test.ts`. The agent's assembly summary is
  `src/agent/assemblySummary.test.ts`; its edits, through `applyOperation` on
  a solved in-memory assembly, `src/agent/assemblyOps.test.ts`. Renaming
  variables through their uses is `src/document/renameVariable.test.ts`; the
  mate count is in `src/storage/db.test.ts`.
- Browser checks in `scripts/verify-assembly-*.mjs` (`a0`, `a1`, `a2`, `drag`,
  `width`, `loops`, `move`, `variables`, `pin`, `vertex`, `animate`,
  `relations`, `loop-input`, `export`, `measure`, `insert-many`,
  `animate-blocked`), and `verify-agent-assembly-read.mjs` and
  `verify-agent-assembly-edit.mjs` for the agent, against `npm run dev`. Set
  `PW_EXE` to use a pre-installed Chromium (scripts on
  `scripts/lib/harness.mjs` read `CHROMIUM_PATH` instead). `pin` is the one
  Cylindrical mate between real round parts (a cylinder primitive in an extruded-circle
  hole), through a rebuild of the block. `verify-all` doesn't run them.
- **A document switch lands a few hundred ms after its click**, while the
  status still reads "up to date" from before it, and the Insert dialog's
  list loads after it opens. A check must wait for both (`switchVia` and its
  kin in each script), or under load it acts on the previous document or
  reads an empty list.
- **Run browser checks one at a time, and don't edit `src/` while they run.**
  They share one dev server, whose hot reload swaps the page under a running
  check (it then hangs or fails for no reason of its own); run in parallel,
  the load brings out timing races the checks otherwise miss.
