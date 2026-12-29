// A ball's whole way through a machine, on a path and in a saved motion, made
// by the agent's ops: four balls ride a turntable's pockets, drop through a
// hole, roll down a swept tube (the path follows the sketch curves the pockets
// go round and the tube was swept along), and are flung out between two wheels,
// one after the other. Checks the path's shape, gravity's timing, the poses
// against the parts, the Motions list and dialog, and that nothing playing is
// saved. The parts come from fixtures/ball-machine.json, so only one document
// has to build. Set OUT to keep both documents as a zip the Documents dialog
// imports: it's the demo of the feature.
import { readFile } from "node:fs/promises";
import { checker, launch, openPoly } from "./lib/harness.mjs";

const SHOTS = process.env.SHOTS;
const { page, errors, close } = await launch({ width: 1280, height: 760 });
const op = openPoly(page);
const settle = () => op.settle({ iterations: 600, intervalMs: 80 });
const { check, done } = checker();
const must = async (o) => {
  const r = await op.apply(o);
  if (!r.ok) throw new Error(`${o.op}: ${r.error}`);
  return r;
};
const shot = (name) => SHOTS && page.screenshot({ path: `${SHOTS}/motion-${name}.png` });
await settle();

const NIP = [430, -300];
const REACH = -47; // from the frame's middle to the wheels'
const PAN_UP = 37; // from the floor holes' middle to the balls' height
const fixture = JSON.parse(await readFile(new URL("./fixtures/ball-machine.json", import.meta.url), "utf8"));
const {
  arc,
  centreline,
  pan,
  panWall,
  exitHole,
  farHole,
  table,
  axle,
  tube,
  outer,
  plate,
  upper,
  lower,
  wheel,
  hub,
  board,
  eye,
  ball,
} = fixture.ids;
await page.locator(".docs-btn").click();
await page.locator('.docs-dialog input[type="file"]').setInputFiles({
  name: "Ball machine parts.openpoly.json",
  mimeType: "application/json",
  buffer: Buffer.from(
    JSON.stringify({ format: "openpoly-doc", version: 1, name: "Ball machine parts", doc: fixture.doc }),
  ),
});
await page.waitForFunction(() => document.querySelector(".doc-title")?.value === "Ball machine parts", null, {
  timeout: 20000,
});
const built = await settle();
check("the parts build", /up to date/i.test(built), built);
const partsDoc = (await op.scene()).documentId;

// --- The assembly ----------------------------------------------------------------
await must({ op: "newDocument", name: "Ball path demo", kind: "assembly" });
await settle();
const Z = 500;
const insert = async (partId, name, position) =>
  (await must({ op: "insertInstance", documentId: partsDoc, partIds: [partId], name, position })).createdId;
const still = async (partId, name) => {
  const id = await insert(partId, name, [0, 0, Z]);
  await must({ op: "groundInstance", instanceId: id });
  return id;
};
const iPan = await still(pan, "Pan");
const iTube = await still(tube, "Tube");
const iFrame = await still(plate, "Frame");
const iTarget = await still(board, "Target");
const iTable = await insert(table, "Turntable", [0, 0, Z]);
const iTop = await insert(wheel, "Top wheel", [430, 0, Z + 200]);
const iBottom = await insert(wheel, "Bottom wheel", [430, 0, Z - 700]);
const balls = [];
for (let i = 0; i < 4; i++) balls.push(await insert(ball, `Ball ${i + 1}`, [-200, 0, Z + 80 * i]));

let s = await op.scene();
/** A face made by feature `by`: its round wall, or `which`. */
const face = (instanceId, by, which = "side0") => {
  const { faces } = s.parts.find((p) => p.key === s.instances.find((i) => i.id === instanceId).part);
  const f = faces.find((n) => n.startsWith(`${by}/${which}`)) ?? faces.find((n) => n.startsWith(`${by}/`));
  if (!f) throw new Error(`no ${by}/${which} in ${faces.join(" | ")}`);
  return { instanceId, face: f };
};
const mate = async (o) => (await must({ op: "addMate", ...o })).createdId;
const spin = await mate({
  type: "revolute",
  name: "Turntable",
  a: face(iPan, panWall),
  b: face(iTable, axle),
  flip: true,
});
const topSpin = await mate({
  type: "revolute",
  name: "Top wheel",
  a: { ...face(iFrame, upper), offset: { z: REACH } },
  b: face(iTop, hub),
});
const bottomSpin = await mate({
  type: "revolute",
  name: "Bottom wheel",
  a: { ...face(iFrame, lower), offset: { z: REACH } },
  b: face(iBottom, hub),
});
await must({
  op: "addRelation",
  type: "gear",
  name: "Wheels",
  driver: { mateId: topSpin, dof: "rz" },
  driven: { mateId: bottomSpin, dof: "rz" },
  value: 1,
});

// --- The path: round with a pocket, down the hole and the tube, out to the target -----
const path = (
  await must({
    op: "addPath",
    name: "Ball path",
    waypoints: [
      { ...face(iPan, farHole), offset: { z: PAN_UP }, follow: arc },
      { ...face(iPan, exitHole), offset: { z: PAN_UP } },
      { ...face(iPan, exitHole), offset: { z: PAN_UP - 4 } },
      { ...face(iTube, outer, "start"), follow: centreline },
      face(iTube, outer, "end"),
      face(iTarget, eye),
    ],
  })
).createdId;
s = await op.scene();
const [p] = s.paths;
const near = (a, b, tol = 0.05) => Math.abs(a - b) <= tol;
const [, atExit, , , atTubeEnd] = p.waypoints.map((w) => w.distance);
check("the path goes round half the pocket circle", near(atExit, Math.PI * 56), `${atExit}`);
check(
  "…and ends at the target",
  p.waypoints.at(-1).at.every((v, k) => near(v, [1200, 0, 200][k])) && near(p.length, p.waypoints.at(-1).distance),
);
const boxOf = (name) => s.instances.find((i) => i.name === name).bbox;
const mid = (b) => [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2);
check(
  "the wheels stand either side of it",
  near(mid(boxOf("Top wheel"))[1], 0) && near(mid(boxOf("Bottom wheel"))[1], 0),
);
check("the turntable is on the pan's floor", near(boxOf("Turntable").min[2], 501), `${boxOf("Turntable").min[2]}`);

// The balls ride it. At rest, one in each pocket on the way and one in the tube.
const REST = [0, atExit / 2, atExit, 430];
const rides = [];
for (const [i, id] of balls.entries())
  rides.push(
    await mate({
      type: "path",
      name: `Ball ${i + 1} on path`,
      pathId: path,
      b: { instanceId: id, face: s.parts.find((x) => x.key === s.instances.find((y) => y.id === id).part).faces[0] },
      values: { tz: REST[i] },
    }),
  );
s = await op.scene();
check(
  "a ball only moves, it doesn't turn",
  s.mates.filter((m) => m.type === "path").every((m) => m.orient === "keep"),
);
check(
  "a ball's centre is on the path",
  near(mid(boxOf("Ball 3"))[0], 56) && near(mid(boxOf("Ball 3"))[2], 535 + Z - 500),
);

// --- The motion ------------------------------------------------------------------------
const TURN = 1.36; // s for a quarter turn, at 11 rpm
const seconds = 4 * TURN;
const ride = (gone) => ({
  tracks: [
    {
      mateId: spin,
      dof: "rz",
      keys: [
        { t: 0, value: 0 },
        { t: seconds, value: -360 },
      ],
    },
    {
      mateId: topSpin,
      dof: "rz",
      keys: [
        { t: 0, value: 0 },
        { t: seconds, value: -360 * 40 },
      ],
    },
    {
      mateId: rides[0],
      dof: "tz",
      keys: [
        { t: 0, value: 0 },
        { t: 2 * TURN, value: atExit, ease: "gravity", roll: "hollow" },
        { t: 3.2, value: atTubeEnd },
        { t: 3.31, value: p.length },
      ],
    },
    ...rides.slice(1).map((mateId, i) => ({
      mateId,
      dof: "tz",
      repeat: { mateId: rides[0], dof: "tz", delay: (i + 1) * TURN },
    })),
  ],
  ...(gone ? { visibility: [{ instanceId: balls[0], keys: [{ t: gone, visible: false }] }] } : {}),
});
const made = await must({ op: "addMotion", name: "Four balls", seconds, mode: "loop", speed: 0.5, ...ride() });
s = await op.scene();
const { times } = s.motions[0].tracks[2];
check("gravity times the roll down the tube", times[2] > 3 && times[2] < 3.6, `${times}`);
check("…and what follows keeps its distance", near(times[3] - times[2], 0.11, 1e-3));
check(
  "the note says so, and nothing jams",
  /gravity puts/.test(made.warnings[made.createdId]) && !/jams/.test(made.warnings[made.createdId]),
  made.warnings[made.createdId],
);
await must({ op: "editMotion", motionId: made.createdId, ...ride(times[3]) });

// An eighth of the way between pockets, a ball is still inside its pocket.
await must({ op: "setMateValue", mateId: spin, dof: "rz", value: -22.5 });
for (const [i, v] of [0, atExit / 2].entries())
  await must({ op: "setMateValue", mateId: rides[i], dof: "tz", value: v + atExit / 8 });
const clash = await op.read({ read: "checkInterference", instanceIds: balls.slice(0, 2) });
check(
  "the balls stay in their pockets as it turns",
  !clash.clashes.some((c) => [c.a.name, c.b.name].some((n) => n === "Turntable" || n === "Pan")),
  JSON.stringify(clash),
);
await must({ op: "setMateValue", mateId: spin, dof: "rz", value: 0 });
for (const i of [0, 1]) await must({ op: "setMateValue", mateId: rides[i], dof: "tz", value: REST[i] });

const before = JSON.stringify(await op.doc());
const stills = await op.read({ read: "animateMotion", motionId: made.createdId, view: "front", frames: 5 });
check(
  "animate_motion returns stills that differ, with no problem",
  new Set(stills.frames.map((f) => f.image)).size === 5 &&
    !stills.problems.length &&
    stills.frames.every((f) => !f.problem),
  JSON.stringify([
    new Set(stills.frames.map((f) => f.image)).size,
    stills.problems,
    stills.frames.map((f) => f.problem ?? null),
  ]),
);

// --- By hand: the lists, and playing it -------------------------------------------------
await page
  .locator(".viewport canvas")
  .first()
  .hover({ position: { x: 500, y: 600 } });
await page.keyboard.press("h");
await page.waitForTimeout(700);
await shot("rest");
await page.locator(".asm-motion-row-item").scrollIntoViewIfNeeded();
await page.locator(".asm-motion-play").first().click();
const canvas = () => page.locator(".viewport canvas").first().screenshot();
await page.waitForTimeout(600);
const a = await canvas();
await shot("playing");
await page.waitForTimeout(500);
check("the row's ▶ plays it", !a.equals(await canvas()));
const folded = () => page.locator(".asm-motion.collapsed").count();
check("…with the panel folded, out of the way", (await folded()) === 1);
await page.locator(".asm-motion-row-item").click({ position: { x: 60, y: 38 } });
check(
  "the motion's row unfolds it, still playing",
  (await folded()) === 0 && (await page.locator(".asm-animate-pause").count()) === 1,
);
check("the dialog opens on it", (await page.locator(".asm-motion").count()) === 1);
check(
  "a lane per track",
  (await page.locator(".asm-motion-lane").count()) >= 6,
  `${await page.locator(".asm-motion-lane").count()}`,
);
await page.locator(".asm-animate-pause, .asm-animate-stop").first().click();
await page.waitForTimeout(200);
await shot("dialog");
await page.locator(".asm-animate-close").click();
await page.waitForTimeout(300);
check("closing puts everything back, and nothing was saved", JSON.stringify(await op.doc()) === before);
// With a motion saved, ▶ Animate plays that, and its list still has every mate at once.
// Which buttons the panel has, frame by frame from the click.
const seen = await page.evaluate(async () => {
  const seen = new Set();
  document.querySelector(".asm-launcher-btn").click();
  for (const end = performance.now() + 700; performance.now() < end;) {
    await new Promise(requestAnimationFrame);
    for (const b of document.querySelectorAll(".asm-motion .ed-actions button")) seen.add(b.textContent.trim());
  }
  return [...seen];
});
check("▶ Animate plays the motion, folded again", (await folded()) === 1);
check("…showing Pause from the start, never Play", seen.includes("❚❚ Pause") && !seen.includes("▶ Play"), seen.join());
await page.locator(".asm-animate-stop").click();
await page.waitForTimeout(200);
const buttons = await page.locator(".asm-motion .ed-actions button").allTextContents();
check("Stop leaves just Play and Close", buttons.map((b) => b.trim()).join() === "▶ Play,Close", buttons.join());
await shot("stopped");
await page.locator(".asm-animate-close").click();
await page.locator(".asm-launcher-more").click();
await shot("launcher");
await page.locator(".asm-launcher-list button", { hasText: "All mates" }).click();
await page.waitForTimeout(400);
check(
  "the list plays all the mates together",
  (await page.locator(".asm-animate").count()) === 1 && (await page.locator(".asm-motion").count()) === 0,
);
await page.locator(".asm-animate-close").click();
check("nothing went wrong in the page", errors.length === 0, errors.join("; "));

if (process.env.OUT) {
  await page.locator(".docs-btn").click();
  const [zip] = await Promise.all([
    page.waitForEvent("download"),
    page.locator(".docs-dialog button", { hasText: "Export all" }).click(),
  ]);
  await zip.saveAs(process.env.OUT);
}
await close();
done();
