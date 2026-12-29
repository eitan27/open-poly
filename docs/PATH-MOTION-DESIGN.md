# Path motion: a ball along a path, and the feature behind it

Written 2026-12-22 as a design. **Phases 0–4 are built** (2026-12-28, branch `feat/path-motion`); §8 lists what was decided on the way and what isn't built.

## Summary

**Recommendation.** Animate the tennis ball as pure kinematics, with no physics. Do it with two small additions to the assembly model.

- **An assembly Path:** a smooth curve through waypoints, where each waypoint is a mate connector on some instance. The curve is rebuilt from the solved poses on every frame. So the hose stretch bends as the head tilts, and the chute and launch stretches tilt with the head, all with no new geometry.
- **A Path mate:** a part's connector rides the curve. Its one free DOF is the distance along the path, stored as `tz`, so Animate, limits, expressions and the existing **rack** relation all work on it unchanged.

With just these two, one Animate of the turntable can play the whole cycle and export through today's MP4/GIF pipeline: a rack relation makes the ball travel the whole path while the turntable indexes 90°. The ball moves at constant speed in that version. Realistic timing comes next: the ball rides the pocket, drops, rolls and is shot out. That needs a **motion timeline** (keyframes over several DOFs, played and exported as one clip), and optionally **gravity-timed segments** (a 1-D roll along the path, not a physics engine). Full rigid-body physics with contact isn't worth building for this.

Phases: 0 sphere connector (S) → 1 Path + Path mate in the tree solver (M) → 2 paths from part curves, and loops (M) → 3 timeline + export (M–L) → 4 gravity segments, visibility keys, several balls (M).

---

## 1. What exists today (grounding)

| Piece               | Where                                                           | What matters for paths                                                                                                                                                                                                                                                             |
| ------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mate types and DOFs | `src/assembly/types.ts`, `MATE_DOFS` in `src/assembly/solve.ts` | Seven types. Each free DOF is one of `tx ty tz rx ry rz`, stored as text that may be an expression of assembly variables.                                                                                                                                                          |
| Tree solve          | `solve()` in `solve.ts`                                         | Exact composition `T_b = T_a · C_a · M(values) · F · C_b⁻¹`. `mateMotion(type, values)` builds `M`.                                                                                                                                                                                |
| Loop solve          | `solveGroup` / `residuals` in `solve.ts`, `lm.ts`               | Each mate becomes residuals (`HELD` translations and rotation terms). A driven DOF adds `valuesForPose(...) − value`.                                                                                                                                                              |
| Relations           | `src/assembly/relations.ts`                                     | Linear: driven = phase + k·driver. A rack is rotation ↔ translation with k = r·π/180 mm per degree. They are applied in dependency order before composition, and the driven DOF becomes `forced`.                                                                                  |
| Connector frames    | `src/assembly/frames.ts`                                        | Read off the part's **cached mesh**, with no kernel. The shapes are plane, cylinder, circle, line and point. A sphere can't anchor a mate (`frames.ts` ~l.230; the tennis guide hit this: "a sphere face can't anchor a mate"). The `offset` on a connector is an expression.      |
| Animate             | `animate.ts`, `useMateAnimation.ts`, `AnimateDialog.tsx`        | Sweeps one DOF via `SolveOptions.drive`. Each frame is seeded from the last (`animator`). Parts are posed through `ViewportApi.poseBodies`, and nothing is written. `groupAnimator` plays several mates at once, each on its own clock. Connector frames are cached once per Play. |
| Pre-check           | `checkSweep` in `animate.ts`                                    | Finds whether the DOF is locked or jams, before play or export.                                                                                                                                                                                                                    |
| Export              | `exportAnimation.ts`                                            | `ExportJob` is already generic: `values: number[]` plus a `draw(value, ctx)` callback. Only the single-mate path calls it (`exportAs` in `useMateAnimation.ts` builds it from one `spec`). Group playback can't be exported today.                                                 |
| Expressions         | `src/document/expression.ts`                                    | `min`, `max`, `floor`, `abs`, trig and more, so piecewise formulas are possible but ugly.                                                                                                                                                                                          |
| Spline maths in JS  | `splineBeziers()` in `src/document/sketchTools.ts`              | A sketch spline's exact cubic-Bézier spans, with no kernel.                                                                                                                                                                                                                        |
| Source documents    | `useAssemblySources.ts`                                         | The assembly loads each source part's mesh **and its Document**, so sketch entities are readable too.                                                                                                                                                                              |
| Agent               | `src/agent/assemblyOps.ts`, `commands.ts`; plan "The agent"     | `add_mate`, `edit_mate`, `set_mate_value`, `add_relation` and others. `animate_mate` returns N screenshots of a sweep.                                                                                                                                                             |

"Not built yet" in `docs/ASSEMBLY-PLAN.md` already lists "a timeline with keyframes over several mates, which Export would then save as one sequence". This doc fills that in and adds the path.

## 2. The tennis ball, concretely

### 2.1 The path the ball takes in "Ball launcher + feeder v2"

These details come from `~/Developer/tbm/cad/open-poly/OPEN-POLY-MODELING-GUIDE.md`.

1. **Pocket on the turntable.** The disc is Ø240 with 4 pockets at radius 56. It sits on revolute b7994564 ("D shaft turns on riser"), which has no limits. The motor turns at 11 rpm, which is 66°/s, so one ball every ≈1.36 s. The ball rides an arc about the disc axis to `exitAngle` 180, under the keeper (`keeperClear` 70).
2. **Drop** through the exit hole and the spigot (1668b64d), into the **Bucket exit adapter v2**. That part is fixed, and its socket is bent about 30°.
3. **Hose.** In v2 the flexible hose is not modelled. The old hose document (87237055) holds three fixed swept bodies, at 10°, 27.5° and 45°, but their instances were deleted from the assembly on 2026-12-10. The real hose bridges the bucket exit adapter's collar (fixed) and the **swivel chute adapter**. The swivel leans with the tilt through relation 100e3580 (worm → swivel). At 10° the gap is only 1.4 mm vertically; at 45° it is much longer.
4. **Swivel adapter → chute rails** (ChuteLeft/ChuteRight, STEP), which are fixed to the head and enter the nip from behind and above.
5. **Nip** at the pivot, x 0, z ≈ pivotHeight. The ball is squeezed between the wheels on revolutes b87fcdbf and 6e0c29c8, geared 1:1 and counter-rotating by relation 84e6812d.
6. **Launch** along +X, rising at `tiltDeg` (10–45°). The tilt is driven by the worm, mate a57c5ce7, through relation 594cd011.

The path has rigid stretches on parts that move differently (the bucket group is fixed; the swivel leans; the chute and launch line tilt), plus one stretch that changes shape (the hose).

### 2.2 Where the path comes from: waypoints on connectors

Rather than one curve owned by one part, the path is **an ordered list of waypoints, each a `MateConnector`**: an instance, a face or edge ref, an anchor and an offset, exactly as a mate side is stored. A waypoint's frame gives the point (its origin) and the direction of travel (its Z, optionally flipped). Between waypoints the curve is a cubic Hermite segment. Tangent length defaults to the chord length, with a per-waypoint "tension" to override it.

For the ball:

| #   | Waypoint on                       | Connector                                                        | Why                                                                       |
| --- | --------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 1   | Turntable keeper or riser (fixed) | pocket centre at the start angle (offset on the disc-axis frame) | ball at rest in a pocket                                                  |
| 2–3 | same                              | points along the r 56 arc to the exit                            | arc, approximated by Hermite (≤45° per segment is within ~0.1 mm on r 56) |
| 4   | Bucket exit spigot                | bore axis, top                                                   | the drop starts                                                           |
| 5   | Bucket exit adapter v2            | collar end, bore axis                                            | end of the rigid bend                                                     |
| 6   | Swivel chute adapter              | top of its bore, axis                                            | **this one moves with tilt**, so the hose stretch 5→6 re-shapes itself    |
| 7   | Swivel adapter                    | flange (bottom of bore)                                          | through the adapter                                                       |
| 8   | ChuteLeft                         | a frame on the rail centreline near the nip, by offset           | down the chute                                                            |
| 9   | a head post (tilts)               | nip point, Z = launch direction                                  | ball in the nip                                                           |
| 10  | same head post                    | nip + ~1.5 m along the launch direction                          | launch line (straight; a ballistic arc is a later option)                 |

Because each waypoint is placed by the solve, the path is always where the parts are. When the tilt changes (or is animated through the worm), waypoints 6–10 move and the hose stretch between 5 and 6 changes shape. That gives the per-tilt hose shape for free: **the three fixed hose bodies become unnecessary for the animation**. A later "tube along path" display could draw the hose itself (§4.6).

Alternatives considered:

- **A sketch spline or sweep path in one part.** This is exact and convenient for a rigid stretch (the adapter's bend), but one part can't hold a curve that spans parts moving differently. It is good as a _segment source_ (Phase 2), not as the whole path.
- **Edges of a part's mesh** (`MeshedEdges.edgeGroups`, tangent chains via `chainId`). These are available in the assembly today, but a swept tube's edges are its seam and rims, not its centreline. So they rarely give the line a ball follows.
- **Points typed in world coordinates.** Simple, but the path wouldn't follow the tilt.

### 2.3 Kinematics or simulation?

**Kinematics, with the timing scripted.** The motion is known: carried by the pocket, falls, rolls, gets pinched and flies. Simulating it means rigid-body contact against a 544-face STEP adapter, faceted chute rails and a turntable. The tab already times out running `check_interference` on the STEP chutes (tennis guide §2026-12-10), and a physics step needs contact queries hundreds of times a second. Commercial tools hedge here too. SolidWorks says Basic Motion only _approximates_ contact and gravity, and contact is ignored unless you opt in per body. Fusion users report contact sets as "a huge performance hog" that fight joints. Physics would also make the clip non-deterministic and hard to export frame-exactly, and `exportAnimation` renders frames rather than recording them.

What simulation would buy (realistic fall and roll timing) can be had cheaply. A **1-D roll along the path under gravity** (§4.5) uses the path's tangent to get the along-path acceleration `a = g·(t̂·ĝ)·f`, where f = 5/7 for a solid rolling sphere or ≈ 3/5 for a hollow ball. It is integrated once, ahead of time, into a time → distance table. That is still kinematics, deterministic, and cheap.

### 2.4 Synchronising it

**With Phases 0–1 only (no timeline).**

- Add a Path mate on the Tennis ball (`tz` = distance along the path).
- Add a **rack relation** turntable `rz` → ball `tz`, with radius `2·L/π`, where L is the path length. 90° of turntable then moves the ball the whole path. The existing rack k = r·π/180 mm/° (`relationFactor` in `relations.ts`) gives exactly L per 90°.
- Optionally add a **gear relation** turntable → lower wheel, at a large ratio, so the wheels spin in the same clip. 84e6812d already drives the upper wheel from the lower. This changes the model's meaning, so it is a user decision. The alternative is Animate-all, which plays them on separate clocks.
- Then Animate turntable `rz` 0 → 90, loop, and export. The ball's speed is constant, and the pocket ride doesn't match the disc exactly. It is still a single exportable clip from ~1 week of work.

**With the timeline (Phase 3).** These are tracks over one clock of T ≈ 1.4 s per ball (the 4-pocket period):

| Track            | Keys                                                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Turntable `rz`   | linear, 66°/s (11 rpm), whole clip                                                                                                                                                               |
| Ball `tz`        | 0–0.9 s: ride, keyed so s = 56·rad(θ) exactly (matches the pocket); then a "gravity" segment through spigot → hose → chute; then constant speed through the nip; then fast along the launch line |
| Lower wheel `rz` | linear, loop (the upper follows through 84e6812d)                                                                                                                                                |
| Ball visibility  | hidden after it leaves the frame (Phase 4)                                                                                                                                                       |

**Real speeds can't be shown.** At 3–5k rpm the wheels turn 1.7–2.8 revolutions per 30 fps frame (the wagon-wheel effect), and a 25 m/s ball crosses a metre in about 1.2 frames. The clip needs slow motion (a time scale per segment, or simply nominal speeds). This is an open question for the user.

## 3. How other CAD tools do it

| Tool           | Path / curve motion                                                                                                                                                                                                                                                                                                                                                               | Multi-step motion                                                                                                                                                                                                                                                                                     | Physics                                                                                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **SolidWorks** | **Path mate:** a component vertex travels along a path of edges or sketch entities. It can be constrained by distance or percent along the path. Pitch/Yaw "Follow Path" makes one axis tangent; Roll uses an Up vector, which can't be the same axis ([GoEngineer][gse], [SW help][swpm]). A **path mate motor** drives it in a motion study ([SW: motion along a path][swmap]). | **Motion Study, Animation:** keys on a timeline, interpolated; Autokey records a key when you move a part ([SW intro][swintro], [MotionManager tools][swtools]).                                                                                                                                      | **Basic Motion:** gravity, contact, springs, approximate. Contact is ignored unless 3D contact is set ([SW basic motion][swbasic]). Motion Analysis is the heavy option. |
| **Onshape**    | **No path mate.** The current mates list is Fastened, Revolute, Slider, Planar, Cylindrical, Pin slot, Ball, Parallel, Tangent, Width ([Onshape mates][osmates]). A mate connector on a curve sits tangent to it ([Onshape mate connector][osmc]). Users fake curved motion with sketches and tangent mates ([forum][osforum]).                                                   | **Animate** drives one mate (or one DOF) between start and end values, prefilled from its limits, while other mates and relations hold ([Onshape mates][osmates]). Multi-mate keyframing is a long-standing forum request, done today with custom FeatureScript ([forum][osanim1], [forum][osanim2]). | None built in.                                                                                                                                                           |
| **Fusion**     | No path joint. **Motion links** couple joints linearly, like a gear ratio; users ask for non-linear links ([Autodesk tutorial][fusionreal]).                                                                                                                                                                                                                                      | **Motion Study:** pick joints, then set values at steps on a timeline (capped at ~100 steps per forum reports) ([Fusion help][fusionms], [how to animate joints][fusionanim]).                                                                                                                        | **Contact sets:** parts don't pass through each other; widely reported as slow and conflicting with joints ([forum][fusioncs]).                                          |
| **FreeCAD**    | No path joint.                                                                                                                                                                                                                                                                                                                                                                    | **Assembly CreateSimulation** (1.1): each Motion names a joint, a motion type and a **formula of time** (e.g. `1.0*time`), with start and end times, then Generate ([FreeCAD wiki][fcsim]).                                                                                                           | None.                                                                                                                                                                    |

Takeaways for Open Poly:

1. A Path mate is a known, valued primitive (SolidWorks), and **Onshape doesn't have one**, so it would be a differentiator.
2. "One DOF along the path, drivable like any other" is how SolidWorks motors it. Open Poly's relations and Animate already work that way for any DOF.
3. Keyframes on a timeline (SolidWorks, Fusion) and formulas of time (FreeCAD) are the two styles of multi-step motion. Keyframes suit users; formulas suit agents. One model can hold both: keys plus an optional expression track.
4. Contact physics is where every tool gets slow and flaky. Avoid it.

## 4. Proposed features

### 4.1 Assembly Path (new object)

**UI.** Choose **＋ Path** in the assembly panel (a "Paths" section beside Mates and Relations). Pick waypoints in order, using the same picks as a mate connector (face, edge, or vertex, with anchor and offset). Each row has flip-direction and tension settings. You can set the path to Closed. The path draws as a dashed polyline with small direction ticks, and its length shows in the row.

**Data.**

```ts
interface PathWaypoint extends MateConnector {   // instanceId, ref, anchor, offset
  reverse?: boolean;      // travel along −Z of the connector
  tension?: string;       // expression; tangent length = tension × chord (default 1)
}
interface AssemblyPath { id: string; name: string; waypoints: PathWaypoint[]; closed?: boolean; hidden?: boolean }
interface AssemblyDoc { …; paths?: AssemblyPath[] }   // absent when none, like `relations`
```

`migrateAssembly` in `assembly.ts` validates it the way it validates relations.

**Evaluation (pure, new `src/assembly/path.ts`).**

- Waypoint world frames: `placement(instance) · connectorFrame(waypoint)`, using the same `connectorFrame` the solver uses.
- Hermite segments, sampled adaptively (chord error < 0.05 mm) into a polyline with a **cumulative arc-length table**.
- `pointAt(s)` binary-searches the table and interpolates. A closed path wraps s modulo L.
- **Orientation:** a rotation-minimising frame, propagated along the samples by the double-reflection method. Frenet frames flip at inflections, so they are not used. Optionally the frame takes an "up" from a waypoint's X (SolidWorks' Roll control).
- `closest(p, near)` gives the nearest s to a point, used for drag and loop residuals. For a closed path it is unwrapped near the previous s, as `unwrap` does for angles.

### 4.2 Path mate

**UI.** In the Mate dialog, choose a new **Path** type. The first side is a path, chosen from a list, as relations choose mates. The second side is a connector on the moving part. The **Distance (mm)** field takes limits and expressions like any DOF. The orientation choice is _Follow path_ (the connector's Z on the tangent) or _Keep orientation_ (translate only). A ball wants Keep.

**Data.** `MateType` gains `"path"`, with `MATE_DOFS.path = ["tz"]`. Reusing `tz` means:

- `isRotation` is false, so the field is labelled "Distance (mm)" (`dofLabel`).
- Rack and screw relations accept it as the translation end with **no changes** to `relations.ts`.
- `checkSweep`, `animatableDofs`, `defaultSpec` and the agent's `set_mate_value` and `animate_mate` all work unchanged. The default sweep could become 0 → L instead of +20 mm.

The mate stores `pathId` and `orient: "follow" | "keep"`. Its `a` side is unused, so make `a` optional for this type or store the path as `a.instanceId`-less. Validation in `assembly.ts` (`side()`) must allow either form.

**Solver (`solve.ts`).**

- **Tree case (Phase 1).** The follower is placed _after_ the main expansion. Path-mate edges are left out of the first block decomposition. Then, for each path mate whose waypoint instances are all placed: `T_b = P(s) · F · C_b⁻¹`, where `P(s)` is the world frame from `path.ts` (translation only for Keep). Then expand onward from the follower, so parts fastened to the ball follow it. A waypoint on the follower itself, or on anything placed from it, is a cycle, reported in `problems` as "The path runs through the part on it."
- **Limits** clamp s as for any DOF (`mateValues`). For an open path, s outside [0, L] clamps with a problem line "Past the end of the path". A closed path wraps.
- **Loop case (Phase 2).** In `residuals`, a path mate adds `origin_b − P(s*)`, three components, where `s* = closest(origin_b, prevS)`. For Follow it also adds the axis terms against the frame at s*. A driven s adds `(s* − value)` like other driven DOFs. That lets a slider-crank push a part along a curved track. Phase 1 should refuse a path mate inside a loop group, with a clear problem message.
- **Drag (`drag.ts`):** project the dragged pose with `closest()`, which is the path analogue of `valuesForPose`.
- **Caching:** connector frames are cached per Play (`animator`, `checkSweep`), which is still correct because waypoint frames are part-local. Only the world curve is rebuilt per frame. It is cheap: ~10 waypoints, ~1–2k samples.

### 4.3 Path sources from parts (Phase 2)

A path segment can be "follow this part's curve" between two waypoints on the same instance. The curve is either:

- **a sketch entity** in the source Document. This is read through `useAssemblySources` and evaluated with `splineBeziers()` (or as a line or arc) on the sketch's plane. It is stored by sketch and entity id, plus a fingerprint, like connector refs.
- **a tangent edge chain** from the mesh (`edgeGroups` + `chainId`).

Because the source is live, a variable change in the part reshapes the curve on the next load. s is stored as millimetres, so a path that gets shorter can push the ball past the end, which reports as a problem. Offering **percent along the path** (as SolidWorks does) as a second unit avoids that. This is an open question.

### 4.4 Motion timeline (Phase 3)

**UI.** In Animate, add a **Timeline** mode. Rows (tracks) are mate DOFs, including path distances. Each track holds keys (time → value) and a per-key ease (linear, ease-in/out, hold, gravity). Click a track at the playhead to add a key with the current value, or drag the part and press **Key** (SolidWorks' Autokey). The clip has a length, a loop/once setting and a **time scale** for slow motion. Play, Video and GIF work as today.

**Data.** This is persisted, unlike today's Animate spec, so the agent and the user can come back to it.

```ts
interface MotionTrack { mateId: string; dof: Dof; keys: { t: number; value: string; ease?: Ease }[] }
interface Motion { id: string; name: string; seconds: number; mode: AnimateMode; tracks: MotionTrack[] }
interface AssemblyDoc { …; motions?: Motion[] }
```

**Playback.** This generalises `groupAnimator`: at time t each track yields a value, and all of them go into one `solve(…, { drive: [...] })`, seeded from the last frame. That is exactly the mechanism `groupAnimator` already uses with its `specs`. A relation-driven DOF can't have a track (`animatableDofs` already refuses it). A pre-check samples the clip, as `checkSweep` does, and names where it jams.

**Export.** `ExportJob` already takes `values[]` and a `draw(value)` callback. Pass frame _times_ as the values, with `draw(t)` = timeline solve + `poseBodies` + `drawFrame`. This also lets today's Animate-all group be exported, which it can't be now.

**Formula tracks (optional).** A track can be an expression of `time` instead of keys, as FreeCAD does. It is handy for constant speeds ("66*time") and for the agent. The user previously declined "animate an assembly variable"; a formula track is narrower (scoped to one clip, not a document variable), but it is a question for the user.

### 4.5 Gravity segments, visibility, several balls (Phase 4)

- **Gravity ease** on a path-distance key span: integrate `s̈ = f·g·(t̂(s)·ĝ)` from the span's start speed over the path between the two keys' s values. Store the result as a time → s table. The span's duration comes _out_ of the physics, so the key's time becomes derived (shown greyed). Clamp at zero speed, so the ball stalls in a valley and the pre-check reports it. That gives a believable drop and roll for the cost of a few hundred lines.
- **Visibility keys:** hide or show an instance over a time span, so the ball disappears past the end of the launch line or appears in the pocket. This needs a per-frame visibility call beside `poseBodies` in `ViewportApi` (`src/viewport/types.ts`), which has none today.
- **Several balls:** duplicate the ball instance (`duplicate_instance`) onto the same path, each with a track offset by one period. A "repeat with offset" option on a track avoids copying keys by hand. Four balls fill the four pockets.

### 4.6 Later or optional

- **Tube along a path:** draw a swept tube (Ø100 concertina look) along a path stretch as display-only geometry, built in JS from the sample frames, not by the kernel. It replaces the three fixed hose bodies and shows the hose at every tilt.
- **Ballistic launch segment:** a parabola from the nip with v and tiltDeg, as a path segment type.
- **Full physics with contact:** not recommended (§2.3).

### 4.7 Agent / MCP additions

| Tool                                            | Shape                                                                                                                                                                                          |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add_path` / `edit_path`                        | `{ name, waypoints: [{ instanceId, face \| edge \| vertex, anchor, offset, reverse, tension }], closed }`. Connectors are named, not picked, through `connectorRefByName`, as `add_mate` does. |
| `add_mate`                                      | `type: "path"`, `path: <id>`, `b` connector, `orient`                                                                                                                                          |
| `get_scene_summary`                             | Lists paths with length, waypoint names, and the world positions of the start and end. The mate's `tz` reads as distance.                                                                      |
| `animate_mate`                                  | Unchanged; works on a path mate's `tz`.                                                                                                                                                        |
| `add_motion` / `edit_motion` / `animate_motion` | Timeline CRUD. `animate_motion` returns N frames at evenly spaced times, like `animate_mate`.                                                                                                  |
| `delete`                                        | Also deletes a path, and its path mates, the way deleting a mate removes its relations.                                                                                                        |

The modeling guide (`src/agent/modeling-guide.md`) would get a short "a part on a path" recipe.

### 4.8 Edge cases

| Case                                                  | Behaviour                                                                                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Closed path                                           | s wraps modulo L. Animate defaults to a 0 → L loop. Drag unwraps near the previous s.                                         |
| Path through moving parts                             | Fine by design: waypoints are re-read from the solved poses each frame (the swivel, the tilting chute).                       |
| Waypoint on the follower, or on a part placed from it | Cycle, reported as a problem.                                                                                                 |
| Waypoint instance deleted, or its face renamed        | Re-found by fingerprint like a connector (`frames.ts` contract). If missing, the path shows ⚠ and its mates report a problem. |
| Coincident consecutive waypoints                      | Segment skipped. Two identical frames with opposite directions are refused.                                                   |
| Part curve changes with variables                     | Reloaded live. Distance can fall past the end; offer a percent unit.                                                          |
| Follow orientation through a near-cusp                | The RMF stays continuous. A cusp (tangent reverses) is reported, not followed.                                                |
| Follower inside a loop group                          | Phase 1 refuses with a message; Phase 2 adds residuals.                                                                       |
| Relation-driven path distance                         | Allowed (rack/screw from a rotation); Animate offers the driver, as today.                                                    |

## 5. Phased plan

| Phase       | Scope                                                                                                                                                                                                                                | Size              | Value                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------- |
| **0**       | Sphere faces anchor a connector at their centre (`frames.ts` shape `sphere`). Today the ball can't be mated at all.                                                                                                                  | **S**             | Needed for the ball; useful on its own (ball joints)                                  |
| **1**       | `AssemblyPath` (waypoints, Hermite, arc length, RMF), Path mate in the **tree** solver, drag projection, path drawing, Paths panel + Mate dialog type, agent `add_path` / `add_mate path`, tests in `path.test.ts` / `solve.test.ts` | **M** (~1–1.5 wk) | The tennis clip at constant speed via a rack relation, exported with today's pipeline |
| **2**       | Path segments from a part's sketch curve or edge chain; path mates inside loop groups (residuals); percent unit                                                                                                                      | **M**             | Exact curves for rigid stretches; mechanisms on tracks                                |
| **3**       | Timeline (tracks, keys, eases, time scale), persisted `motions`, export of a timeline and of Animate-all, agent motion tools                                                                                                         | **M–L** (~2 wk)   | Realistic, synchronised multi-step clip                                               |
| **4**       | Gravity ease, visibility keys, repeat-with-offset for several balls                                                                                                                                                                  | **M**             | Believable drop/roll; continuous feed                                                 |
| later       | Tube-along-path display, ballistic segment                                                                                                                                                                                           | S–M each          | Shows the hose at every tilt                                                          |
| not planned | Rigid-body physics with contact                                                                                                                                                                                                      | L–XL              | Low; slow and flaky everywhere                                                        |

## 6. Open questions for the user

1. **Speed and slow motion.** At 3–5k rpm the wheels alias and the ball leaves in about a frame. Should the clip use nominal (slowed) speeds, or real speeds with a slow-motion factor per segment?
2. **Phase 1 linking.** Is it OK, for the first clip, to tie the ball (rack) and maybe the wheels (gear) to the turntable with relations? Those relations change the model's meaning until the timeline replaces them.
3. **Distance or percent** along the path, or both? Percent survives the path changing length; distance is what relations want.
4. **Formula-of-time tracks** in the timeline: wanted, given that "animate an assembly variable" was declined before?
5. **Hose:** draw it along the path (tube display, §4.6) and retire the three fixed hose bodies, or keep the hose out of the model?
6. **The launch:** a straight line out of the frame, or a ballistic arc to a landing point?
7. **Several balls:** one ball per cycle, or all four pockets filled?

## 7. Risks

- **Solver ordering.** Placing followers in a post-pass is simple only while the follower is a leaf (or has a tree hanging from it). Mixing paths into loop groups (Phase 2) adds a non-smooth closest-point residual. LM may chatter where the path passes near itself.
- **Waypoint frames come from meshes** (`frames.ts`). Faceted or STEP faces (the swivel adapter, the chute rails) may not give a clean axis. Offsets on a plane connector are the escape hatch, but they're fiddly to set by hand; the agent can compute them.
- **Hermite is an approximation** of the rigid bends (the adapters' 25–30° bends on r 60–120). The error is a few mm unless there are enough waypoints. Fine for a Ø67 ball in a Ø79 bore, but a curve read from a part (Phase 2) is the real fix.
- **Persisted timeline** is a new document surface: migration, undo, Drive sync and share links (`share links carry meshes`) all need to carry it.
- **Performance.** Each frame is a full `solve`. v2 already animates fine, and a path adds microseconds, but very heavy assemblies with many loop groups could drop the frame rate. Export is frame-exact regardless.
- **Scope creep toward physics.** Gravity segments are the line. Anything that needs contact is a different product.

---

## 8. As built

Where: `path.ts` (the curve), `paths.ts` / `motions.ts` (edits and validation), `partCurves.ts` (sketch curves and edge chains of a part), `timeline.ts` (playing a motion, gravity), `usePaths` / `useMotions` and their dialogs, `agent/motionOps.ts`.

Decided:

- A path mate's `a` side is a constant (`PATH_SIDE`) that names no instance; `pathId` names the path. An app from before paths refuses such an assembly instead of opening it wrong. `paths` and `motions` are absent while empty, so other documents are unchanged.
- A waypoint heads along its connector's Z, reversed if that leads back, or is **smooth** (in line with its neighbours), which is what a vertex or a ball starts as.
- The tangent length at a waypoint is chord / cos²(turn / 4), so an even bend is a true arc; `tension` scales it.
- A ball or a vertex starts as **Keep facing** (it only moves); a face or an axis starts as **Turn with it**.
- The value is mm along the path, or percent of its length (`percent`). A relation takes only mm.
- `curve` on a waypoint is the stretch to the next one, both on one part.
- A motion's keys are saved as they're edited, each an undo step. `ease` belongs to the stretch that starts at its key.
- Gravity is worked out by energy along the path as it stands before the motion starts: g × 5/7 for a solid ball, 3/5 for a hollow one, 1 for sliding. It decides when the next key comes; later keys keep their gaps.
- `repeat` does what another track does, some seconds later; its part shows and hides with the first one's times.

**A motion that changes the path's shape** (the tilting head). Track values are distances along the path as it lies at rest. While the motion plays, a part keeps its place between the same two waypoints (`placeOn`), so a longer hose doesn't shift the ball in the chute. Gravity's timing is still worked out once, on the path at rest. The drawn path is rebuilt each frame it moves (`GhostMesh.follow`).

**When a path is drawn.** It's a working line, like a sketch: drawn while modelling unless its eye is off, and left out while anything plays and of a video or GIF. The Motion dialog's **Show paths** (off, not saved) draws it there too. A share link opens with every path hidden in the viewer's own copy (`hidePaths`); its eye shows one, and Copy to my workspace gets the paths as the owner left them.

Not built: a formula of time as a track, drawing a hose along a path, a ballistic arc (the launch is a straight stretch), keying by dragging a part, and collisions.

### Sources

- [gse]: GoEngineer, "SOLIDWORKS Path Mate Explained": https://www.goengineer.com/blog/solidworks-path-mate-explained
- [swpm]: SOLIDWORKS Help, Path Mate: https://help.solidworks.com/2022/English/SolidWorks/sldworks/t_Path_Mate_SWassy.htm
- [swmap]: SOLIDWORKS Help, Motion Along a Path: https://help.solidworks.com/2025/English/SolidWorks/motionstudies/c_Motion_Along_a_Path.htm
- [swintro]: SOLIDWORKS Help, Introduction to Motion Studies: https://help.solidworks.com/2021/English/SolidWorks/motionstudies/c_Introduction_to_Motion_Studies.htm
- [swtools]: SOLIDWORKS Help, MotionManager Tools: https://help.solidworks.com/2021/English/SolidWorks/motionstudies/r_motionmanager_tools.htm
- [swbasic]: SOLIDWORKS Help, Basic Motion overview: https://help.solidworks.com/2014/English/SolidWorks/motionstudies/t_basic_motion_overview.htm
- [osmates]: Onshape Help, Mates: https://cad.onshape.com/help/Content/Assembly/mates.htm
- [osmc]: Onshape Help, Mate Connector: https://cad.onshape.com/help/Content/mateconnector.htm
- [osforum]: Onshape forum, curve-like mate connectors: https://forum.onshape.com/discussion/19893/feature-request-curve-like-mate-connectors-line-circle-arc-etc
- [osanim1]: Onshape forum, animate multiple mates at once: https://forum.onshape.com/discussion/10936/a-simple-concept-to-animate-multi-mates-at-once
- [osanim2]: Onshape forum, motion animation designer proposal: https://forum.onshape.com/discussion/10945/proposal-for-a-first-simple-motion-animation-designer-in-assemblies
- [fusionreal]: Autodesk, "Create realistic motion in assemblies": https://www.autodesk.com/learn/ondemand/tutorial/create-realistic-motion-in-assemblies
- [fusionms]: Fusion Help, Motion studies: https://help.autodesk.com/cloudhelp/ENU/Fusion-Assemble/files/GUID-1B0EEBBF-3923-47E3-BB58-E5955D9EA738.htm
- [fusionanim]: Autodesk support, How to animate joints in Fusion: https://autodesk.com/support/technical/article/How-to-animate-joints-in-Fusion-360
- [fusioncs]: Autodesk forum, Joints, Contact Set, and Motion Study: https://forums.autodesk.com/t5/fusion-design-validate-document/joints-contact-set-and-motion-study/m-p/6610975
- [fcsim]: FreeCAD Wiki, Assembly CreateSimulation: https://wiki.freecad.org/Assembly_CreateSimulation/en

[gse]: https://www.goengineer.com/blog/solidworks-path-mate-explained
[swpm]: https://help.solidworks.com/2022/English/SolidWorks/sldworks/t_Path_Mate_SWassy.htm
[swmap]: https://help.solidworks.com/2025/English/SolidWorks/motionstudies/c_Motion_Along_a_Path.htm
[swintro]: https://help.solidworks.com/2021/English/SolidWorks/motionstudies/c_Introduction_to_Motion_Studies.htm
[swtools]: https://help.solidworks.com/2021/English/SolidWorks/motionstudies/r_motionmanager_tools.htm
[swbasic]: https://help.solidworks.com/2014/English/SolidWorks/motionstudies/t_basic_motion_overview.htm
[osmates]: https://cad.onshape.com/help/Content/Assembly/mates.htm
[osmc]: https://cad.onshape.com/help/Content/mateconnector.htm
[osforum]: https://forum.onshape.com/discussion/19893/feature-request-curve-like-mate-connectors-line-circle-arc-etc
[osanim1]: https://forum.onshape.com/discussion/10936/a-simple-concept-to-animate-multi-mates-at-once
[osanim2]: https://forum.onshape.com/discussion/10945/proposal-for-a-first-simple-motion-animation-designer-in-assemblies
[fusionreal]: https://www.autodesk.com/learn/ondemand/tutorial/create-realistic-motion-in-assemblies
[fusionms]: https://help.autodesk.com/cloudhelp/ENU/Fusion-Assemble/files/GUID-1B0EEBBF-3923-47E3-BB58-E5955D9EA738.htm
[fusionanim]: https://autodesk.com/support/technical/article/How-to-animate-joints-in-Fusion-360
[fusioncs]: https://forums.autodesk.com/t5/fusion-design-validate-document/joints-contact-set-and-motion-study/m-p/6610975
[fcsim]: https://wiki.freecad.org/Assembly_CreateSimulation/en
