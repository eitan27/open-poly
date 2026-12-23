# Open Poly — Architecture & Plan

A local-first, browser-based parametric CAD. This file holds the **decisions, the
gotchas, and what is not built yet**. It is not a changelog — git is the record of
what shipped when.

---

## Stack

| Layer       | Choice                                                                |
| ----------- | --------------------------------------------------------------------- |
| Kernel      | OCCT 8 (`replicad-opencascadejs`), with `replicad`, behind our facade |
| Render      | three.js (plain, not r3f — direct control of picking)                 |
| Constraints | `planegcs` (FreeCAD's GCS, WASM)                                      |
| UI          | React + TypeScript, Vite                                              |
| State       | `useState` + a custom `useHistory` (document is one immutable value)  |
| Storage     | IndexedDB directly (`src/storage/db.ts`), no Dexie                    |
| Concurrency | Kernel + solver in a Web Worker; transfer ArrayBuffers, don't copy    |

**Why a B-rep kernel:** faces/edges/vertices must be first-class selectable
topology — "click this face, fillet that edge" is the whole UX, and mesh/CSG
engines can't give it. OCCT is the only real open-source option.

**Kernel facade:** the app talks only to our `Kernel` interface; replicad and raw
`oc.*` never leak into app code. replicad is an accelerator and a teacher (memory
management, tessellation-with-face-groups), not the load-bearing core — it is
tuned for code-CAD, and topological naming needs OCCT history maps it doesn't
surface. Most of `worker.ts` is now raw `oc.*`.

> OCCT WASM objects are Emscripten-heap objects: every intermediate
> `TopoDS_Shape`/`gp_*` must be `.delete()`d or the heap leaks.

---

## Architecture

**Document = an ordered timeline of features.** Each feature is conceptually
`feature(params, references, variables) -> Shape(s)`. Regeneration replays the
list top to bottom, threading bodies forward; the rollback bar replays to _k_.

**The kernel folds over a running set of bodies** (`worker.ts` `buildBodies`): a
producer adds a body, an in-place modifier (extrude add/remove, chamfer, shell,
transform) rewrites one. **Body id = the id of the feature that created it**, and
in-place modifiers preserve it, so a body keeps its identity through edits.
Deliberately not decoupled into body records — a union should read "Union 1", not
"Box 1".

**Variables** are a document-level symbol table of named expressions, evaluated
topologically before features run. Any numeric parameter or dimension can be an
expression.

**Topological naming** is the genuinely hard problem. Three layers, all shipped:

1. OCCT construction history (`Modified`/`Generated`/`IsDeleted`) threads names
   through prisms, booleans, fillets.
2. Geometric fallback when a name is gone (`kernel/topoMatch.ts`): persistent name
   → suffix-stripped base name → fingerprint (faces: centroid + normal; edges:
   bbox-centre + length). Scale-relative thresholds, so a lost reference errors
   descriptively instead of silently grabbing the wrong face.
3. Every re-match or partial loss surfaces as a per-feature warning → amber ⚠ in
   the timeline. References are stable feature-scoped ids, never raw OCCT indices.

**Selection round-trip:** tessellation tags each triangle group with its face id
and each edge polyline with its edge id; a raycaster hit looks up the tag.

---

## What's left

Roughly ordered by how often a user meets them.

**Folders** — nested folders for documents, locally and in Google Drive, are
built (design: the headers of `src/storage/folders.ts` and
`src/sync/folderSync.ts`). The Documents dialog is a tree, not breadcrumbs, so
a drag can reach any level; each row's Move to… does the same by touch and
keyboard. Export all and each folder's Export save a .zip with folders as
directories; Import… takes several files, a .zip, or a dropped directory,
recreates the folders and points the batch's assemblies at the new copies of
their parts (`src/storage/bundle.ts`). A document's folder is its Drive parent, moved by one PATCH (a shared
manifest file was rejected: every device would conflict on it). Left:

- One pass against REAL Google Drive. The mock can't prove `addParents` /
  `removeParents` on a PATCH from the browser (CORS), that trashing a folder
  cascades to its contents as the mock does, or `'<id>' in parents` listings
  under the `drive.file` scope.
- The assembly Insert picker shows the tree and search.
- The folder icon shows up to three thumbnails of what's inside.
- Drag a Drive-only document into a folder (a move in Drive, no download).
- Archive: a built-in Archive folder, collapsed and left out of search by
  default, with an Archive action on documents and folders. For clutter: it
  keeps everything on every device, unlike removing documents from one
  (a folder-level "Remove from this device" was built and dropped for this,
  2026-11-30; the per-document one stays, for large imported STEP files).

**Sketching**

- Cancel a sketch edit — edits apply live, no discard-on-Esc (needs
  snapshot-on-entry + restore).
- Constraints not mapped: concentric, symmetric, collinear, fix/lock.
- Splines pass through the solver unconstrained (only line / arc / circle map).
- Project: vertex projection is best-effort (re-projects a stored world point,
  doesn't track the source body); no agent op.

**Holes, screws, threads.** Not done: picking a subset of a hole sketch's points;
inch sizes; nuts and washers; a screw length that fits the stack; partly threaded
shanks; tapered (pipe) threads.

**More gear types.** Gear has spur, ring (internal) and rack. In rough order of
usefulness:

- **A spur choosing a rack as its partner.** Today only the rack picks its pinion.
- **Helical** — spur with a helix angle (and hand). No twisted-extrude in the
  kernel: build as a loft through N rotated copies of the profile, or a sweep
  with an auxiliary twist. Meshing pair needs opposite hands; the normal module
  vs transverse module distinction must be explicit in the dialog.
- **Herringbone** — two mirrored helical halves; very popular for 3D printing
  (self-centring, no axial thrust). Falls out of helical.
- **Planetary set** — a generator rather than a new tooth form: sun + N
  planets + ring with the assembly constraint (sun + ring teeth divisible by N)
  checked, placed as separate parts.
- **Timing pulley (GT2 / HTD)** — not involute; a table-driven tooth profile.
  High demand for printed motion systems.
- **Bevel** — conical geometry; the hardest, and likely blocked on the same
  B-spline-wall question as smooth teeth. Last. (Worm and worm wheel are
  BUILT — `geom/worm.ts`: polygon meshes like threads, so no B-spline wall
  was needed. The worm is a ZA thread; the wheel is throated, each tooth the
  envelope of its worm swept past it slice by slice, and it always sits
  beside its worm. Round bore cut in by boolean. Left: left-hand worms, a
  D-flat bore, a standalone wheel, a hobbed (involute-helicoid) worm, and
  build time, nearly all of it OCCT's per-facet cost. Facet counts follow
  size so every facet stays within 0.05 mm of exact (the wheel's spaces are
  cut 0.05 mm wide for it): a module-1 set builds in about 2 s (worm) and
  2.6 s (30-tooth wheel, ~5,000 facets), a module-3 wheel in about 5 s
  (~17,000).)

**Split (body)** — the largest unbuilt feature. Cut one body into two or more
**independent** parts with a plane, a planar face, or a sketch line/arc/spline;
unlike `boolean subtract` both pieces survive as separately colourable, hideable,
exportable Parts. ("Split Face" is a different op — not this.) Most of the
machinery is already on main because Boolean needed it: `splitPartsPass` /
`explodeToBodies` (`worker.ts`) explode a compound into one body per solid in a
deterministic order (descending volume, ties by bbox min-corner) with the
face-name map partitioned, fragment 0 keeping the feature's id and the rest
minting `<id>~<i>`; `doc.parts` gives per-fragment colour/name/hidden already.
Two kernel paths: a **plane or planar face** is two opposing `Common`s against
half-space boxes sized off `bboxDiagonal` (not a `Cut` — both sides then keep
history-based face naming, zero gap); a **sketch line reduces exactly to a plane**,
while an **arc or spline** does not and this wasm build has no
`BRepAlgoAPI_Splitter`, so facet the curve, inflate it to a ~5e-4 mm blade prismed
along the plane normal, and `Cut` — a sliver under 0.01 mm on a 40 mm part. **Guard
on `countSolids(result) < 2`, never on volume**: a `Cut` that misses the body leaves
it at full volume. Clone Mirror's dialog and its two-step arming; the agent op is
`addSplit` (the `add` prefix is what body producers use). Accepted gaps: an
orphaned fragment ref falls through to `requireBody`'s generic error rather than
`topoMatch`'s scored fallback, and there is no ghost preview.

**Drive sync gaps.** Each pass lists every document (100 quota units) instead of
reading Drive's `changes` API, and view state (section view) stays per-device.

**Codebase structure** — the two boundaries that were scoped and deliberately
not crossed. Both were looked at closely enough to know what stopped them, so
neither is a blind guess. Everything else structural, `App.tsx` and `App.css`
included, has since been done:

- **The Viewport mount effect.** ~2,100 lines built around ~40 refs and local
  three.js objects that the picking, highlighting and event handlers all close
  over directly. The module-level helpers have already been taken out around it
  (`geometryQuery`, `sceneMath`, `materials`, `viewCube`, −596 lines), leaving
  the effect itself alone on purpose: splitting it risks three.js lifecycle and
  ordering bugs — setup order, cleanup order, double-init — that only exhaustive
  interaction testing would catch. Wants the jsdom test setup pointed at the
  viewport first.
- **`kernel/features/`.** `buildBodies`'s dispatch is already split into one
  builder per feature type behind a `BuildContext`, but that left the ~30 shared geometry helpers
  (`prismFromFace`, `booleanNamed`, `dressUpNamed` and its ~700-line supporting
  cast, `revolveFromFace`, `sweepBody`, `loftBody`, `applyTrsf`) where they are:
  they are tightly coupled to each other and to the file's module-level OCCT
  state (`getOC()`, the font and regen caches). Moving the per-feature builders
  without that cluster trades one large file for fragile cross-file coupling.

**Kernel / geometry**

- **Round walls still made of flats.** Sweeps follow their own path (smooth tubes,
  a circle swept as two half-arcs), a loft is exact only when every section is a
  circle, and modelled threads and racks are polygons by nature.
- **Smooth gear flanks.** Tips, roots, fillets, bores and rims are true arcs; an
  involute flank is still 7 chords (`geom/gearProfile.ts`, ~10 µm off at module
  2), about 20 faces a tooth. One spline a flank, or 3 arcs (1.4 µm), would cut
  that. Check boolean speed on a many-toothed gear first.
- Tessellation LOD — no distance/zoom mesh simplification.

**Measuring is passive and shared** (`selection/measure.ts`, `measurePair.ts`,
`ui/MeasurePanel`): whatever is selected is measured in the box at the bottom
right, in a part document and in an assembly alike (an assembly's picks on its
placed meshes, so in assembly space; it has no part document, so sketch picks
measure only in a part). One pick: area and diameter (a face), length or
diameter (an edge), coordinates (a vertex). The diameter of a round face made of flats is
fitted from its outline's corners — the boundary edges across its cluster, so
a fan's hub, points a mesher adds inside and a seam corner's float32 twin
don't skew it — or, in a part, traced to the sketch circle an extrude was
drawn with. Two picks (any of vertex, edge, face, on one part or two): the
true minimum Distance over their triangles and segments, then what their
shapes mean — ΔX/ΔY/ΔZ, Parallel distance or Angle, centre or axis distance,
a point's distance to a line, axis or plane — from the same fits a mate's
connectors use (`frames.ts`). More picks: their count and total area.
Measurements are transient by design: they follow the selection and go with
it, so they're never stale and there's no mode or clutter.

**Performance — two optimizations that measured well alone and badly together.**
The warning is the point; `shelved/viewport-geom-reuse-and-lazy-regen` is deleted.
**Opt A** stamps each mesh with its content hash (`ShapeMeshPayload.key`) and
reuses cached three.js geometry for unchanged bodies instead of rebuilding every
regen (isolated: ~1.5–8 ms CPU and 11–69 MB of GPU re-upload per unchanged body).
**Opt B** paints a document's cached mesh on boot and skips the initial regen.
Built together they made the UI feel slower. Settle both hypotheses before writing
either: **B probably backfires through a cold worker cache** — `meshCache` is keyed
by `b.key` and the on-load regen is what warms it, so skipping it means the first
edit after a reload re-tessellates an 80k-face import from scratch, at a far worse
moment; reload-then-edit is the common flow. **A only pays if `key` is stable
across regens** for unchanged bodies — check the hit rate first, `?perf` logs
`N rebuilt, M reused`, and if `M` is ~0 while editing a heavy document the key
churns and A is all cost. Measure end to end in the browser over those two flows,
not in isolation. For B, prefer warming the cache in the background without
blocking, or persisting the import's built body across reloads, over deferring.

**Features with obvious next increments**

- **Extrude:** taper/draft angle and thin/shell walls — `prismFromFace` builds a
  straight `MakePrism`, so both need new OCCT calls and new params; trim
  up-to-face to a round wall itself rather than the plane touching it; client-side
  face-eligibility check.
- **Transform:** arbitrary point+direction axis; a pivot that re-derives when the
  body changes upstream (baked at creation today).
- **Pattern:** per-instance skip, fuse-with-seed, multi-seed, body-edge
  directions, pattern-of-pattern; drag-to-set spacing in the viewport (both
  levels type it today); re-open a sketch pattern by clicking a generated
  entity (delete + redo today). Sketch patterns cover line/circle/arc/point —
  splines and text are excluded, matching mirror.
- **Planes:** hinge on a picked edge; line+point and two-parallel-edges methods.
- **Sweep/loft:** twist, multiple profiles, guide rails, ruled option.
- **Measure:** picking a whole body measures nothing (no volume, mass or
  overall size), and the minimum distance is skipped for two very large faces
  (over 2M primitive pairs) rather than computed slowly.
- **STEP import:** drag-and-drop onto the viewport. Disjoint solids already split
  into parts, but unnamed — real part names need `STEPCAFControl_Reader`, which
  this wasm build does not expose, so that is a kernel rebuild before it is a
  feature.
- **Export:** image snapshot.

**Known rough edges**

- A failed autosave only `console.warn`s — no banner. Silent data loss if it ever
  happens (IndexedDB failures are rare: private mode, quota).
- Kernel builder/mesh caches evict on document switch, so A→B→A re-solves A.
  Fix: per-doc used-sets, or sweep on "used in the last K regens".
- Sketch inference **hysteresis** (snap stickiness) — the one deferred MVP item.
- **Two dialogs still arm a viewport pick from a `<select>`**: Extrude (Extent →
  "Up to face") and the reference-plane dialog (Method). See the arming gotcha.
- Parts are keyed by lump index, so an upstream edit that removes a lump slides
  the ones after it (colours/names shift by one).

**Agent — robustness**

- **Local server:** token auth (the client sends one, the hub never checks it)
  and multi-tab handling (`wsHub` is last-connected-wins). Reconnection,
  timeouts, queue ordering and the error taxonomy are in.
- **Hosted:** a "newer version available, reload the tab" hint in results,
  progress notifications for long operations, and listings in the agents' own
  directories (Claude's needs a review). Only Claude has been connected for
  real; the steps in `src/ui/agentGuides.tsx` for the others are from their
  documentation.

---

## What exists

**Sketching.** Datum planes + planar faces; line, rect (2-corner/center), circle
(center/3-pt), arc, polygon, spline, text. Construction geometry. Offset, mirror,
project ("use") and pattern as **associative `DerivedOp`s** — regenerated from
their sources, drawn purple, solver-excluded, non-constrainable. Inference guides
with snap capture. Trim/extend. Constraints: H/V, parallel, perpendicular, equal,
tangent, coincident, point-on-line, point-on-circle, midpoint; dimensions for
length, radius, diameter, angle, distance-between. Drawing auto-solves; the origin
is fixed ground; conflicting constraints are rejected with a named banner, never
saved dead.

**Solids.** Extrude (multi-profile, new/add/remove, blind/symmetric/through-all/
up-to-face/up-to-next), revolve, sweep, loft, shell, chamfer/fillet (multi-body),
boolean, transform (translate + rotate about any line + uniform scale), mirror,
linear/circular pattern, reference planes (offset/midplane/angle/3-points),
primitives.

**Model.** Multi-body parts, per-part colour/opacity/hide/isolate, selection
filters, section view, timeline with rollback drag, variables, undo with edit
coalescing.

**I/O.** STEP + STL export per part; STEP + DXF import; `.openpoly.json` document
files; multi-document workspace (dialog, thumbnails, BroadcastChannel multi-tab
warning).

**Offline.** A service worker (`src/sw.ts`, registered in `src/pwa.ts`, built by
vite-plugin-pwa's injectManifest) precaches the shell and both wasm modules, so the
hosted app opens and models offline after one visit, and installs as an app. Pages
are network-first (3 s timeout, never cached), so online loads always get the latest
deploy and the banner's Refresh is a plain reload; the cached copy is only the
offline fallback. A new worker takes over once installed, which is safe only while
the app has no lazily loaded chunks. Persistent storage is requested (not on
Firefox, which would prompt). Checked by `scripts/verify-pwa-offline.mjs`
(`REBUILD=1` for the update path) against a `vite preview` build or a preview URL.

**Agent.** Any MCP client drives the live tab, through the hosted endpoint
(`openpoly.dev/mcp`) or a local stdio server — see below.

---

## Gotchas

Things that cost real time to learn and are not obvious from the code.

**Kernel**

- **A round wall is one face, with no plane.** Its centre is off its surface and its
  "normal" is only the normal somewhere, so code that takes a face must check
  `geomType` first. An extrude up to one stops at the plane touching it where the
  axis meets it (`stopPlane`); up-to-next, sketch planes and extrude profiles
  refuse it. `scripts/verify-round-references.mjs` covers these.
- **Curves come from provenance, never from fitting.** Region detection tags each
  flattened edge with its sketch entity; `geom/exactLoops.ts` turns a run off one
  circle back into that arc. A polygon somebody drew stays a polygon. Chords lie
  inside their circle, so a line can end between the two: it is then ended on
  the circle (`endPassed`).
- **A stored name may be an older document's.** Those number a round wall's faces
  `side0`…`side95`; all of them mean `side0`. Look a STORED name up through
  `kernel/legacyNames.ts` (worker) or `geom/namedIn.ts` (page), not by comparing
  strings.
- **A saved build says which engine drew it** (`BUILD_VERSION`, stamped on every
  mesh by the worker). An assembly shows an older one at once and builds it again
  behind (`readSource`), unless a feature fails in the new one. Raise the number when the same model would be drawn
  differently.
- **Booleans on round walls need a tight tolerance** (`ROUND_FUZZY`, 1e-4 mm).
  Two curved walls can run microns apart over an area: an elbow butted 0.5 mm into
  a collar differs from it by 0.003 mm. At the 0.01 mm that suits flats, OCCT
  calls them one wall and returns nothing, or one body of the two. Such a union is
  also checked by volume, and refused rather than kept if material is missing.
  Use `booleanRetrying`: one attempt can come back empty.
- **Threads are polygon meshes** (`geom/thread.ts`, `geom/screwMesh.ts`), because
  OCCT can't boolean a helical sweep. A screw is one mesh with no booleans; a
  thread cut into a body is one at fuzzy 1e-5, checked, and retried with more
  facets. No vertex may lie on a cutting plane (`PHASE`), or OCCT makes slivers.
- **OCCT writes to its inputs.** Booleans run non-destructively for that reason,
  and merging faces can leave a round face with one edge a full turn off in (u, v):
  right volume, invalid solid, drawn as the rest of the cylinder. `mendRoundFaces`
  repairs it. When a result looks wrong, check `BRepCheck_Analyzer` first.
- **Mesh round walls finely, freeform ones not** (`meshSmoothly`). The 2π/96 step
  that keeps a cylinder smooth took two minutes on one splined part.
- **Some failures only reproduce in the full pipeline**, because of what earlier
  steps did to a shape. A probe on a shape read back from a file can pass.
- Bodies still made of flats (threads, imports) are **smoothed for display only**
  (`smoothMeshNormals` within a crease group + `filterSmoothEdges`); picking,
  measurement and booleans use the solid as it is. `CREASE_DOT` ≈ 22°.
- Up-to-face and up-to-next **conform** to the target: a long prism cut by an
  oriented half-space box at the face's plane.
- A spline's drawn curve and its swept spine share one definition
  (`splineBeziers`), so the solid follows the drawing exactly.

**Interaction**

- **Never arm a viewport pick from a `<select>` option.** On macOS the popup is a
  native menu running its own event loop, and the first canvas click after it
  closes is swallowed — the pick appears to need two clicks, the first doing
  nothing. It reproduces **only in a real browser**: no automation, headless or
  headed, shows it, focused select or not. Transform, Pattern and Mirror arm from
  buttons for this reason.
- **A gizmo must stand down during a pick AND during sketch editing**
  (`tc.enabled = !picking && !activeFrame`). TransformControls' handles are
  invisible donuts and cones several times fatter than what they draw (the rotate
  picker is a full torus around the pivot), so a live gizmo covers the geometry
  the dialog just asked for and swallows the press into a zero-distance drag. The
  section gizmo had the pick half only, which made drawing in ANY sketch
  impossible while section view was on: it claimed the pointerdown, `dragging`
  went true, and every click after the first vanished with no error anywhere.
- **Section view clips per material, and picking must clip itself.** three.js
  clipping is a fragment-shader op the raycaster knows nothing about, so the pick
  path needs its own half-space test (`sectionAllows`) or a click into the
  opening selects the invisible back face. Planes are per-material, never global —
  global also slices the grid, datums, origin marker and view cube. "Off" parks
  the single `THREE.Plane` far away rather than emptying the array, so toggling
  cannot trigger a shader recompile.
- **One control per reference**, in two levels: a chooser for the KIND, revealing
  that kind's detail (X/Y/Z, or a `PickSlot`) — never both at once. Two controls
  that both say "axis" read as two independent choices.
- **Slots that share a click stream must never both be armed.** Extrude's profile
  and up-to-face slots both read the ordinary selection raycaster and `handlePick`
  checks the face first, so both armed meant the face silently ate every click.
- An **armed slot must not look filled** — `PickSlot` owns the three states
  (unarmed / arming / filled) precisely so they can't drift apart again.
- Highlight overlays copy world vertices **out of** body geometry, so anything
  posed by a matrix (a live gizmo drag) must have its overlays moved by the same
  matrix or they hang in the air.
- A **reflection reverses orientation**: a mirrored ghost needs its triangle
  winding flipped, or a double-sided material re-flips the correct normals and
  lights the body inside-out.
- Dialogs are **always enabled** and arm their own picks inside — never gated on a
  pre-selection. Double-click a timeline row to open a feature's one editor; edits
  preview live against a snapshot that Cancel restores.
- A fat `LineGeometry` **does not grow its instance count** via `setPositions` —
  rebuild it fresh when the point count changes, or only the first segment draws.
- Browsers reserve **Cmd/Ctrl+O**; a shortcut bound to it never fires.

**Patterns**

- **Count includes the seed** (6 ⇒ seed + 5 copies), matching Onshape/SolidWorks.
- **There is no radius input**, at either level: instances are rotations of the
  seed about the axis, so the radius is wherever the seed already sits. An
  explicit radius would have to move the seed, which no mainstream CAD does.
- A body circular pattern takes an **axis, not a center point** — a point alone
  doesn't orient a rotation in 3D. (A sketch pattern takes a point, because its
  plane supplies the rest.)
- A pattern feature produces **ONE body — a compound of the copies, seed left
  untouched** (delete it ⇒ back to the seed, like mirror). The pipeline assumes
  one body per feature id, so synthetic per-instance ids would leak everywhere.
  Each copy's names are suffixed `~p{i}` so downstream picks stay unambiguous.
- **Sketch and body patterns don't substitute for each other.** Repeating a CUT
  is a sketch pattern plus one extrude-remove (there is no "pattern this
  feature" here); repeating a filleted part is a body pattern. 40 holes as
  bodies would be 40 solids and 40 booleans.
- Both previews are **mesh clones** — a rigid motion needs no kernel round trip.

**Document / storage**

- **The document title lives on `StoredDoc`/`DocMeta`, not inside `Document`** —
  the parametric model stays pure geometry, and renaming can't be undone away.
- DB v2 splits `meta` from `documents` so the dialog and boot never deserialize
  every document's meshes. `activeDocId` is a localStorage pointer, not
  "most recent", so a refresh reopens the tab's own doc.
- **Undo is cleared on document switch**, by design: a document boundary is a
  history boundary.
- **Drive sync keeps IndexedDB as the working copy** and decides "changed" by a
  content hash of `{name, doc}`, never timestamps, so a regen re-saving
  identical content can't masquerade as an edit. Any case where both sides hold
  different content is a user decision, never last-writer-wins. Links live in
  their own database (`open-poly-sync`), because bumping `open-poly`'s version
  would hang a new tab while an old-build tab holds a connection.
- Validate a record **before** mutating any state — an `adoptRecord` that threw
  after moving `docIdRef` left the app pointing at a broken doc and the next
  autosave overwrote it.

**Build / test**

- **Typecheck with `npm run typecheck` (`tsc -b`), never a bare `tsc --noEmit`** —
  the root tsconfig has `files: []`, so a bare run checks nothing and "passes".
- **A large part of this app is unreachable from `npm test`** — `worker.ts`,
  `src/viewport/` and `App.tsx` have no unit coverage and cannot, so the
  `scripts/verify-*.mjs` Playwright checks are the only thing exercising them.
  They are not in CI and they are wall-clock sensitive: `scripts/README.md` has
  the whole story, and it is worth reading before trusting a red one.

---

## Agent

**Shipped end to end, hosted and local; what's left is under "What's left".**

```
hosted: agent ⟷ (HTTPS MCP) ⟷ Pages Function ⟷ relay (Durable Object) ⟷ (WebSocket) ⟷ browser tab
local:  agent ⟷ (stdio MCP) ⟷ mcp-server (Node, port 7373)            ⟷ (WebSocket) ⟷ browser tab
```

**Two layers, deliberately.** A vendor-neutral command + read API over the
document (`src/agent/`), and adapters on top. MCP is the first adapter; an in-app
chat agent would reuse layer 1 unchanged.

- The **tab connects out** — a browser tab can't be listened to. Locally, the MCP
  server and the WS hub are one Node process (`mcp-server/`).
- **Every mutation routes through `setDoc`**, so the user can Cmd-Z anything the
  agent did: the agent is just another input device.
- **A mutating op awaits the kernel regen** before resolving, so one follow-up
  read sees the result (no polling) and a failed build returns `kernel_error` for
  the agent to self-correct.
- **Serial request queue** — React state is async, so op _N+1_ must observe _N_.
- **References are stable ids from a read**: feature ids, persistent face/edge
  names, plane refs, deterministic region ids. Conventions are **mm, Z-up**,
  stated in every tool description.
- MCP tool input schemas are **derived from the shared zod `Operation` schemas**,
  so the contract can't drift. Tool names are snake_case ↔ camelCase
  discriminators, mapped in `mcpTools.ts`, which both servers share.
- All local server logging on **stderr** — stdout is the JSON-RPC channel.
- `src/agent/modeling-guide.md` is the agent's playbook, shipped as an MCP
  prompt + resource + tool, version-controlled with the tools.
- `report_issue` turns the agent into a feedback generator: when blocked it files
  a structured issue instead of faking geometry. (Hosted, it files nothing and
  points to the 🐞 dialog, so it can't be used to spam GitHub.)
- **No `deleteDocument` op** — destructive, low value; the guide says ask the human.
- **Project has no agent op**: its persistent-edge-name capture + post-rebuild
  reprojection loop doesn't map onto a one-shot document op.

### The hosted endpoint

Setup and routes: `functions/README.md`. Code: `server/agent/`, `relay/`,
`src/agent/`. The model stays in the browser; the relay only passes calls to the
tab and answers back, and stores no document data.

- **A Durable Object per browser** ("pairing"), because the agent's HTTP request
  and the tab's WebSocket must meet in one place, which KV and plain Functions
  can't do. It hibernates while idle. It's a Worker of its own since a Pages
  project can't define one, and its binding is set in the dashboard, not here.
- **The tab advertises its tools** and answers with finished MCP content. So the
  relay knows nothing about individual tools, and every branch preview shares
  the one relay whatever tools it has. The size guard (agents cap results near
  150,000 characters) and screenshot scaling are in the tab too (`relayTools.ts`).
- **OAuth, with the consent page in the app**, so the user gives an agent only
  the address. There are no accounts: approving ties the agent to this browser's
  pairing, a random secret in localStorage.
- **No server key.** Access tokens are random, last an hour, and are checked
  against a hash in the DO. Every call reaches the DO anyway, so signing them
  would save nothing, and this way a disconnect takes effect at once. A token
  carries its pairing id for routing.
- **Registering a client stores nothing**: the `client_id` is the registration,
  encoded.
- **Refresh tokens don't expire**, because a connection lasts until it's
  disconnected. One is retired when its replacement is first used, so an agent
  that lost the answer can ask again. Replaying a retired one ends the grant, and
  so does a second replacement for one token coming into use later than the first.
- **All tabs stay connected and one drives.** A newly opened tab takes over;
  others offer "Use this tab"; when the driver closes, the previous one resumes.
- **An agent can't carry on in another document unawares.** The relay remembers
  which document each of an agent's conversations last worked in and sends its id
  with each call. If another is open, the tab refuses the agent's changes until it
  has read something there. Clients that send no `Mcp-Session-Id` (2026-07-28 has
  none) can't be told apart by conversation, so for them it's per agent.
- **Stop means stop:** cancelling a call, disconnecting its agent or losing the
  tab drops the calls the tab hasn't started. `Mcp-Session-Id` is only a label,
  to tell conversations' calls apart. A 2026-07-28 client cancels by dropping the
  HTTP request, which the runtime doesn't tell a DO (`request.signal` never fires
  there), so an answer that takes over a second is streamed with leading spaces,
  and the stream is cancelled when the agent has gone.

**Threats considered.** Another site opening the tab's WebSocket or posting to
`/mcp`: a foreign `Origin` is refused, and it would need the secret. A leaked
token: never in a URL, an hour's life, and Disconnect kills it. A misleading
consent request: the page shows where the approval goes, in full for app links,
and app links that open a browser are refused. Instructions hidden in a document:
an agent has no way to delete a document, and every change can be undone.
Flooding: a limit per IP at Cloudflare and 10 requests a second per browser.

**Cost (estimated December 2026).** Nothing on Cloudflare's free plan up to
roughly 150 sessions of 300 calls a day. The DO's active time runs out first, as
it waits for the tab. Above the free limits, requests fail until midnight UTC,
and **share links and Drive sync share the Functions limit**, so a busy day could
take them down too. Workers Paid ($5 a month) lifts that; 1,000 sessions a day
would be about $30 a month.

**Stretch:** an in-app chat agent; a per-document "allow agents" switch.

---

## UX principles

- Everything becomes a tree feature; the tree is **editable history**, not a log.
- Mini-dialogs anchored near the work, not buried menus.
- A dialog **or** a viewport banner, never both — the banner is only for the two
  picks with nothing to configure yet (starting a sketch, the section plane).
- A dialog owns the screen: the whole modelling toolbar is inert until it is
  finished or cancelled.
- **One** Esc leaves any dialog or banner. To stop a slot listening without
  leaving, click the slot.
- A picker label is an instruction, so it wraps — never an ellipsis.
- Pre-select then act, **or** act then select — support both.
- Live ghost preview before commit; constraint state by colour (blue under, green
  fully, red over).
- Normal-to camera on sketch entry; hover-highlight everything selectable.
- Non-blocking regen with a subtle status.
