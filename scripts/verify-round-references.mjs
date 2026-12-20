// Round walls are ONE curved face. This checks what else takes a face or meets
// one: extents, profiles, sketch planes, dress-ups by face, unions of walls
// that all but coincide, revolves either side of the axis, and saved references
// to a strip of the 96-sided walls there used to be. Volumes are the kernel's
// meshes', against the sums done by hand. NB if the local open-poly MCP hub is
// running, this headless tab connects to it and can take the bridge from your
// own tab; reload yours after.
import { launch, openPoly, checker } from "./lib/harness.mjs";

const { page, close } = await launch();
const op = openPoly(page);
const { check, done } = checker();
const near = (a, b, rel = 0.006) => Math.abs(a - b) <= rel * Math.abs(b);

/** Try an op; its error message if it was refused. */
const attempt = (o) =>
  op.apply(o).then(
    (r) => (r?.ok === false ? { refused: r.error } : { r }),
    (e) => ({ refused: String(e.message ?? e) }),
  );
/** Build `doc` (the open document, changed by `edit`) in a kernel of its own. */
const build = async (edit = "") => {
  await op.settle();
  const features = (await op.doc()).features.map((f) => f.id);
  return page.evaluate(
    async ({ features, edit }) => {
      const load = (p) => import(/* @vite-ignore */ p);
      const [db, docs, { KernelClient }, print] = await Promise.all(
        [
          "/src/storage/db.ts",
          "/src/document/document.ts",
          "/src/kernel/KernelClient.ts",
          "/src/bench/meshPrint.ts",
        ].map(load),
      );
      let rec;
      for (let i = 0; i < 200; i++) {
        rec = await db.loadDoc(db.getActiveDocId());
        if (rec && rec.doc.features.map((f) => f.id).join() === features.join()) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const doc = structuredClone(rec.doc);
      if (edit) new Function("doc", edit)(doc);
      const kernel = new KernelClient();
      try {
        const out = await kernel.regenerate(docs.resolveDocument(doc).features);
        const ok = out.results.filter((r) => r.ok);
        return {
          bodies: ok.map((r) => ({
            id: r.id,
            volume: print.meshVolume(r.mesh.faces.vertices, r.mesh.faces.triangles),
            faces: r.mesh.faces.faceGroups.length,
          })),
          errors: out.results.filter((r) => !r.ok).map((r) => r.error),
          warnings: JSON.stringify(out.warnings instanceof Map ? [...out.warnings] : (out.warnings ?? null)),
        };
      } finally {
        kernel.dispose();
      }
    },
    { features, edit },
  );
};
const fresh = () => op.applySettled({ op: "newDocument" });
const sketch = async (plane, ...entities) => {
  await op.applySettled({ op: "addSketch", plane, entities });
  return (await op.scene()).sketches.at(-1);
};
const say = (r) => JSON.stringify(r).slice(0, 260);
const box = (width, depth, height, x, y, z) =>
  op.applySettled({ op: "addPrimitive", kind: "box", params: { width, depth, height, x, y, z } });
const PI = Math.PI;

// --- Up to next, with round walls about ---------------------------------------
await fresh();
await box(40, 40, 4, 0, 0, 30);
const plateZ = (await op.bodies())[0].bbox.min[2];
await op.applySettled({ op: "addPrimitive", kind: "cylinder", params: { radius: 5, height: 20, x: 100 } });
let sk = await sketch({ datum: "top" }, { shape: "circle", c: [0, 0], r: 3 });
await attempt({ op: "addExtrude", profile: { sketchId: sk.id }, distance: 1, extent: "upToNext", mode: "new" });
let r = await build();
check(
  "up to next stops at the plate, a cylinder elsewhere or not",
  !r.errors.length && near(r.bodies.at(-1)?.volume, PI * 9 * plateZ),
  say(r),
);

// What's in the way is judged over the whole profile, not down its middle.
for (const [label, rod, shapes, blocked] of [
  ["a rod off to one side", { x: 7, z: 20 }, [{ shape: "rect", center: [0, 0], w: 20, h: 20 }], true],
  ["a rod clear of the profile", { x: 14, z: 20 }, [{ shape: "rect", center: [0, 0], w: 20, h: 20 }], false],
  ["a rod behind the plate", { x: 0, z: 70 }, [{ shape: "rect", center: [0, 0], w: 20, h: 20 }], false],
  [
    "a rod down the middle of a ring",
    { x: 0, z: 20 },
    [
      { shape: "circle", c: [0, 0], r: 12 },
      { shape: "circle", c: [0, 0], r: 8 },
    ],
    true,
  ],
]) {
  await fresh();
  await box(60, 60, 4, 0, 0, 50);
  sk = await sketch({ datum: "front" }, { shape: "circle", c: [rod.x, rod.z], r: 3 });
  await attempt({
    op: "addExtrude",
    profile: { sketchId: sk.id },
    distance: 60,
    extent: "symmetric",
    mode: "new",
  });
  sk = await sketch({ datum: "top" }, ...shapes);
  const region = [...sk.regions].sort((x, y) => x.area - y.area).at(-1);
  await attempt({
    op: "addExtrude",
    profile: { sketchId: sk.id, regionId: region.id },
    distance: 1,
    extent: "upToNext",
    mode: "new",
  });
  r = await build();
  check(
    `up to next, ${label}: ${blocked ? "refused" : "builds"}`,
    blocked ? r.errors.some((e) => /curved/.test(e)) : !r.errors.length && r.bodies.length === 3,
    say(r),
  );
}
// A boss in a pocket of its own radius runs along the pocket's wall.
await fresh();
await box(40, 40, 20, 0, 0, 0);
const block = (await op.bodies())[0];
await op.applySettled({ op: "addPlane", base: { datum: "top" }, offset: block.bbox.max[2] });
let top = (await op.doc()).features.find((f) => f.type === "plane");
sk = await sketch({ planeId: top.id }, { shape: "circle", c: [0, 0], r: 5 });
await attempt({ op: "addExtrude", profile: { sketchId: sk.id }, distance: 8, mode: "remove", targetId: block.id });
sk = await sketch({ planeId: top.id }, { shape: "circle", c: [0, 0], r: 5 });
await attempt({
  op: "addExtrude",
  profile: { sketchId: sk.id },
  distance: 1,
  extent: "upToNext",
  mode: "new",
  flip: true,
});
r = await build();
check("up to next fills a pocket to its floor", !r.errors.length && near(r.bodies.at(-1)?.volume, PI * 25 * 8), say(r));

// --- Up to a round face --------------------------------------------------------
await fresh();
await op.applySettled({ op: "addPrimitive", kind: "cylinder", params: { radius: 10, height: 40 } });
let cyl = (await op.bodies())[0];
const mid = (cyl.bbox.min[2] + cyl.bbox.max[2]) / 2;
sk = await sketch({ datum: "right" }, { shape: "circle", c: [0, mid], r: 1 });
const wall = cyl.faces.find((n) => /side|wall/.test(n)) ?? cyl.faces[0];
await op.applySettled({ op: "addPlane", base: { datum: "right" }, offset: 30 }).catch(() => {});
const plane = (await op.doc()).features.find((f) => f.type === "plane");
sk = await sketch({ planeId: plane?.id }, { shape: "circle", c: [0, mid], r: 1 });
await attempt({
  op: "addExtrude",
  profile: { sketchId: sk.id },
  distance: 1,
  extent: "upToFace",
  upTo: { bodyId: cyl.id, faceName: wall },
  mode: "new",
});
r = await build();
check(
  "up to a cylinder stops at its wall",
  !r.errors.length && near(r.bodies.at(-1)?.volume, PI * 20, 0.01),
  `${wall} ${say(r)}`,
);
// As an old document has it: a strip facing 30° round from the profile.
const strip = `const f = doc.features.at(-1); const a = ${PI / 6};
  f.upTo = { ...f.upTo, faceName: "gone", center: [10 * Math.cos(a), 10 * Math.sin(a), ${mid}], normal: [Math.cos(a), Math.sin(a), 0] };`;
r = await build(strip);
// The plane of that strip crosses the profile's axis at x = 10 / cos 30°.
check(
  "a saved strip keeps its own plane",
  !r.errors.length && near(r.bodies.at(-1)?.volume, PI * (30 - 10 / Math.cos(PI / 6)), 0.01),
  say(r),
);

// --- A round wall as a profile, and to sketch on ---------------------------------
let t = await attempt({ op: "addExtrude", profile: { bodyId: cyl.id, faceName: wall }, distance: 5, mode: "new" });
r = t.refused ? { errors: [t.refused] } : await build();
check(
  "a round wall isn't extruded",
  r.errors.some((e) => /flat|curved|round/i.test(e)),
  say(r),
);
t = await attempt({
  op: "addSketch",
  plane: { bodyId: cyl.id, faceName: wall },
  entities: [{ shape: "circle", c: [0, 0], r: 1 }],
});
check("a round wall isn't sketched on", /flat|curved|round/i.test(t.refused ?? ""), say(t));

// --- Dressing a cylinder by its wall ---------------------------------------------
for (const [kind, extra, want] of [
  ["fillet", {}, null],
  ["chamfer", { angle: 30 }, null],
]) {
  await fresh();
  await op.applySettled({ op: "addPrimitive", kind: "cylinder", params: { radius: 10, height: 40 } });
  cyl = (await op.bodies())[0];
  const side = cyl.faces.find((n) => /side|wall/.test(n)) ?? cyl.faces[0];
  t = await attempt({ op: "dressUp", kind, targetId: cyl.id, edges: [], faces: [side], size: 2, ...extra });
  r = await build();
  const v = r.bodies[0]?.volume;
  check(
    `a ${kind} by the round wall dresses both rims`,
    !r.errors.length && v < PI * 4000 * 0.995 && v > PI * 4000 * 0.9 && r.bodies[0].faces === 5,
    `${want ?? ""}${t.refused ?? ""} ${say(r)}`,
  );
}

// --- Revolves either side of the axis --------------------------------------------
for (const sign of [1, -1]) {
  await fresh();
  await box(60, 60, 20, 0, 0, 0);
  const slab = (await op.bodies())[0];
  const z0 = slab.bbox.min[2];
  sk = await sketch(
    { datum: "front" },
    { shape: "rect", center: [sign * 12, z0 + 10], w: 8, h: 6 },
    { shape: "line", a: [0, -50], b: [0, 50], construction: true },
  );
  const axis = sk.entities.find((e) => e.construction).id;
  await attempt({ op: "addRevolve", profile: { sketchId: sk.id }, axis: { sketchId: sk.id, entityId: axis } });
  r = await build();
  const ring = 2 * PI * 12 * 48;
  check(
    `a revolve on the ${sign > 0 ? "right" : "left"} of its axis is the right way out`,
    !r.errors.length && near(r.bodies.at(-1)?.volume, ring),
    say(r),
  );
  const made = (await op.bodies()).at(-1).id;
  await attempt({ op: "boolean", kind: "subtract", operands: [slab.id, made] });
  r = await build();
  check("…and cuts what it should", !r.errors.length && near(r.bodies[0]?.volume, 72000 - ring), say(r));
}

// --- A revolve about a round wall ------------------------------------------------------
await fresh();
await op.applySettled({ op: "addPrimitive", kind: "cylinder", params: { radius: 10, height: 40 } });
cyl = (await op.bodies())[0];
const level = (cyl.bbox.min[2] + cyl.bbox.max[2]) / 2;
sk = await sketch({ datum: "front" }, { shape: "rect", center: [30, level], w: 4, h: 4 });
await attempt({
  op: "addRevolve",
  profile: { sketchId: sk.id },
  axis: { bodyId: cyl.id, faceName: cyl.faces.find((n) => /f0$|side/.test(n)) },
});
r = await build();
check("a revolve about a cylinder turns about its axis", near(r.bodies.at(-1)?.volume, 2 * PI * 30 * 16), say(r));
r = await build(`const f = doc.features.at(-1); const key = Object.keys(f).find((k) => f[k]?.face);
  f[key].face = { ...f[key].face, center: [10, 0, ${level}], normal: [1, 0, 0] };`);
check(
  "…and one saved about a strip of it still turns about that strip",
  !r.errors.length && near(r.bodies.at(-1)?.volume, 2 * PI * 20 * 16),
  say(r),
);

// --- Walls that all but coincide ---------------------------------------------------
for (const [label, dr] of [
  ["the same", 0],
  ["3 µm wider", 0.003],
  ["8 µm wider", 0.008],
  ["3 µm narrower", -0.003],
]) {
  for (const mode of ["add", "remove"]) {
    await fresh();
    await op.applySettled({ op: "addPrimitive", kind: "cylinder", params: { radius: 10, height: 40 } });
    cyl = (await op.bodies())[0];
    const half = (cyl.bbox.min[2] + cyl.bbox.max[2]) / 2;
    await op.applySettled({ op: "addPlane", base: { datum: "top" }, offset: half });
    const p = (await op.doc()).features.find((f) => f.type === "plane");
    sk = await sketch({ planeId: p.id }, { shape: "circle", c: [0, 0], r: 10 + dr });
    t = await attempt({
      op: "addExtrude",
      profile: { sketchId: sk.id },
      distance: 30,
      mode,
      targetId: cyl.id,
      flip: false,
    });
    r = await build();
    const want = mode === "add" ? PI * 100 * 50 : PI * 100 * 20;
    // Either it's right or it says it couldn't: never a body gone quietly.
    const right = near(r.bodies[0]?.volume ?? 0, want);
    check(
      `${mode}: a boss ${label} than the wall it runs along`,
      right || r.errors.length > 0,
      `${t.refused ?? ""} ${say(r)}`,
    );
  }
}

// --- Interference of round parts --------------------------------------------------------
const shared = await page.evaluate(async () => {
  const load = (p) => import(/* @vite-ignore */ p);
  const { KernelClient } = await load("/src/kernel/KernelClient.ts");
  const docs = await load("/src/document/document.ts");
  const db = await load("/src/storage/db.ts");
  const rec = await db.loadDoc(db.getActiveDocId());
  const features = docs.resolveDocument(rec.doc).features.slice(0, 1); // the cylinder alone
  const at = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
  const pair = (x, y, z) => ({
    a: { docId: "c", bodyId: features[0].id, transform: at(0, 0, 0) },
    b: { docId: "c", bodyId: features[0].id, transform: at(x, y, z) },
  });
  const kernel = new KernelClient();
  try {
    const poses = [pair(0, 0, 0), pair(0, 0, 30), pair(0.002, 0, 30), pair(10, 0, 0), pair(20, 0, 0), pair(0, 0, 30)];
    return (await kernel.interfere([{ docId: "c", version: "1", features }], [poses], false))[0];
  } finally {
    kernel.dispose();
  }
});
const lens = 40 * (200 * Math.acos(0.5) - 5 * Math.sqrt(300));
for (const [i, want] of [PI * 4000, PI * 1000, PI * 1000, lens, 0, PI * 1000].entries())
  check(
    `interference ${i + 1}`,
    !shared[i].error && (want ? near(shared[i].volume, want, 0.001) : shared[i].volume < 0.01),
    `${say(shared[i])} want ${want.toFixed(1)}`,
  );

// --- A line that all but reaches a circle ---------------------------------------------
await fresh();
sk = await sketch(
  { datum: "top" },
  { shape: "circle", c: [0, 0], r: 20 },
  { shape: "line", a: [-18.73, 7], b: [18.73, 7] },
);
const areas = sk.regions.map((x) => x.area).sort((a, b) => a - b);
check(
  "a chord ending microns off its circle still splits it in two",
  areas.length === 2 && near(areas[0] + areas[1], PI * 400, 0.002),
  JSON.stringify(areas),
);
const cap = 400 * Math.acos(7 / 20) - 7 * Math.sqrt(400 - 49);
for (const [i, reg] of [...sk.regions].sort((a, b) => a.area - b.area).entries()) {
  await attempt({ op: "addExtrude", profile: { sketchId: sk.id, regionId: reg.id }, distance: 10, mode: "new" });
  r = await build();
  check(
    `…and its ${i ? "larger" : "smaller"} part extrudes`,
    !r.errors.length && r.bodies.at(-1)?.faces === 4 && near(r.bodies.at(-1)?.volume, 10 * (i ? PI * 400 - cap : cap)),
    say(r),
  );
}

// --- A rim projected when it was 96 chords -----------------------------------------------
await fresh();
sk = await sketch({ datum: "top" }, { shape: "circle", c: [0, 0], r: 10 });
await op.applySettled({ op: "addExtrude", profile: { sketchId: sk.id }, distance: 20, mode: "new" });
await sketch({ datum: "top" }, { shape: "point", p: [40, 40] });
await op.settle();
await page.evaluate(async () => {
  const db = await import(/* @vite-ignore */ "/src/storage/db.ts");
  const id = db.getActiveDocId();
  let rec;
  do {
    await new Promise((ok) => setTimeout(ok, 100));
    rec = await db.loadDoc(id);
  } while (rec?.doc.features.length !== 3);
  const [, boss, sketch] = rec.doc.features;
  const refs = Array.from({ length: 96 }, (_, i) => ({
    kind: "edge",
    featureId: boss.id,
    edgeId: 100000 + i,
    edgeName: `${boss.id}/end∩${boss.id}/side${i}`,
  }));
  sketch.derived = [{ id: "rim", kind: "project", refs }];
  await db.putDoc({ ...rec, updatedAt: Date.now() });
});
await page.reload();
await page.waitForFunction(() => window.__openpoly);
await op.settle();
const projected = async () =>
  (await op.doc()).features
    .at(-1)
    .entities.filter((e) => e.derivedFrom === "rim")
    .map((e) => [e.type, e.r]);
let rims = [];
for (let i = 0; i < 100 && rims.length === 0; i++) {
  await page.waitForTimeout(100);
  rims = await projected();
}
await op.settle();
rims = await projected();
check(
  "an old rim projects as one circle",
  rims.length === 1 && rims[0][0] === "circle" && near(rims[0][1], 10, 0.001),
  JSON.stringify(rims),
);

await close();
done();
