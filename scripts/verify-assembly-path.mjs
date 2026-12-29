// Making a path, a mate on it and a motion by hand, with clicks: the Path mate
// (T) offers a new path, whose points are picked on two boards; back in the
// mate dialog a ball is put on it; the ball is dragged along; the path is
// edited, and undone; then a motion is made of the ball, with gravity, and
// played, scrubbed and closed. Parts are two of fixtures/ball-machine.json's.
import { readFile } from "node:fs/promises";
import { checker, clickWorld, launch, openPoly, pathPixels } from "./lib/harness.mjs";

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
const shot = (name) => SHOTS && page.screenshot({ path: `${SHOTS}/path-${name}.png` });
await settle();

const { ids, doc } = JSON.parse(await readFile(new URL("./fixtures/ball-machine.json", import.meta.url), "utf8"));
const eyeSketch = doc.features.find((f) => f.id === ids.eye).profiles[0].sketchId;
const features = doc.features.filter((f) => [ids.board, eyeSketch, ids.eye, ids.ball].includes(f.id));
await page.locator(".docs-btn").click();
await page.locator('.docs-dialog input[type="file"]').setInputFiles({
  name: "Path parts.openpoly.json",
  mimeType: "application/json",
  buffer: Buffer.from(
    JSON.stringify({
      format: "openpoly-doc",
      version: 1,
      name: "Path parts",
      doc: { ...doc, features, rollbackIndex: features.length },
    }),
  ),
});
await page.waitForFunction(() => document.querySelector(".doc-title")?.value === "Path parts", null, {
  timeout: 20000,
});
await settle();
const partsDoc = (await op.scene()).documentId;
await must({ op: "newDocument", name: "Path by hand", kind: "assembly" });
await settle();
// The board's hole is at (1200, 0, -300) in its part, and faces along X.
const insert = async (partId, name, position) =>
  (await must({ op: "insertInstance", documentId: partsDoc, partIds: [partId], name, position })).createdId;
const first = await insert(ids.board, "High", [-1200, 0, 700]);
const second = await insert(ids.board, "Low", [-800, 0, 500]);
await must({ op: "groundInstance", instanceId: second });
const ball = await insert(ids.ball, "Ball", [100, -250, 300]);
await page
  .locator(".viewport canvas")
  .first()
  .hover({ position: { x: 500, y: 650 } });
await page.keyboard.press("h");
await page.waitForTimeout(700);

const asm = async () => (await op.doc()).assembly ?? (await op.doc());
const near = (a, b, tol = 0.05) => Math.abs(a - b) <= tol;
const ballAt = async () => {
  const b = (await op.scene()).instances.find((i) => i.id === ball).bbox;
  return [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2);
};
const click = (p) => clickWorld(page, p, { settleMs: 300 });

// --- A path mate, by way of a new path ---------------------------------------------
await page.keyboard.press("t");
await page.locator(".asm-mate").waitFor();
check("T opens a Path mate", /Path/.test(await page.locator(".asm-mate-type-btn").first().textContent()));
await page.locator(".asm-mate-new-path").click();
await page.locator(".asm-path").waitFor();
check("with no path yet, it makes one", (await page.locator(".asm-path-point-name").count()) === 0);
await click([4, -75, 470]); // the +X face of each board, below the hole's corner
await click([404, -75, 270]);
check("two clicks make two points", (await page.locator(".asm-path-point-name").count()) === 2);
const length = parseFloat((await page.locator(".asm-path-length").textContent()).replace(/[^\d.]/g, ""));
check("…and a curve a little longer than straight across", length > 447 && length < 520, `${length} mm`);
await shot("making");
await page.locator(".asm-path .ed-primary").click();
await page.waitForTimeout(300);
check("then the mate dialog is back, on it", /Path 1/.test((await page.locator(".asm-mate").textContent()) ?? ""));
await click([100 + 33.5 * 0.577, -250 - 33.5 * 0.577, 300 + 33.5 * 0.577]);
await shot("mating");
await page.locator(".asm-mate .ed-primary").click();
await page.waitForTimeout(400);
let a = await asm();
check(
  "the ball is on the path, facing the way it did",
  a.paths?.length === 1 &&
    a.mates[0]?.type === "path" &&
    a.mates[0].pathId === a.paths[0].id &&
    a.mates[0].orient === "keep" &&
    a.mates[0].b.instanceId === ball,
  JSON.stringify(a.mates),
);
let at = await ballAt();
check(
  "…at its start, in the high board's hole",
  near(at[0], 4, 0.2) && near(at[2], 400, 0.2),
  at.map(Math.round).join(),
);
if (await page.locator(".asm-mate").count()) await page.keyboard.press("Escape");
await page.waitForTimeout(200);
check("Esc closes the dialog", (await page.locator(".asm-mate").count()) === 0);

// --- Dragging it along: its gizmo's one arrow points along the path -------------------
await click([4 + 20, -15, 400 + 22]);
await page.locator(".asm-move").waitFor();
await page.waitForTimeout(300);
await shot("gizmo");
{
  const box = await page.locator(".viewport canvas").first().boundingBox();
  const px = async (p) => {
    const s = await page.evaluate((q) => window.__openpoly.worldToScreen(q), p);
    return [box.x + s.x, box.y + s.y];
  };
  const [c, along] = [await px([4, 0, 400]), await px([204, 0, 400])];
  const l = Math.hypot(along[0] - c[0], along[1] - c[1]);
  const u = [(along[0] - c[0]) / l, (along[1] - c[1]) / l];
  const on = (d) => [c[0] + u[0] * d, c[1] + u[1] * d];
  await page.mouse.move(...on(60));
  await page.waitForTimeout(100);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(...on(60 + (l * i) / 8));
  await page.mouse.up();
  await page.waitForTimeout(400);
}
at = await ballAt();
check("a drag slides it along the path", at[0] > 100 && at[0] < 330 && near(at[1], 0, 0.1), at.map(Math.round).join());
await shot("dragged");
await page.keyboard.press("Escape");
await page.waitForTimeout(200);

// --- Its eye ---------------------------------------------------------------------------
await page.locator(".asm-path-row").scrollIntoViewIfNeeded();
check("the path is drawn", (await pathPixels(page)) > 50, `${await pathPixels(page)}`);
await page.locator('.asm-path-row button[title="Hide"]').click();
await page.waitForTimeout(250);
check("its eye hides it at once, with the pointer still there", (await pathPixels(page)) === 0);
await page.locator('.asm-path-row button[title="Show"]').click();
await page.waitForTimeout(250);
check("…and shows it again", (await pathPixels(page)) > 50);
await page.mouse.move(700, 5);

// --- Editing the path ----------------------------------------------------------------
await page.locator(".asm-path-row").scrollIntoViewIfNeeded();
await page.locator(".asm-path-row").click({ position: { x: 60, y: 38 } });
await page.locator(".asm-path").waitFor();
await page.locator(".asm-path-point-name").nth(1).click();
await page.locator(".asm-path-settings button", { hasText: "Smooth" }).click();
await page.waitForTimeout(200);
await shot("editing");
await page.locator(".asm-path .ed-primary").click();
await page.waitForTimeout(300);
a = await asm();
check("a point is made smooth", a.paths[0].waypoints[1].smooth === true);
await page.keyboard.press("ControlOrMeta+z");
await page.waitForTimeout(300);
check("one undo takes that back", !(await asm()).paths[0].waypoints[1].smooth);

// --- What the panel does to the path that's open ---------------------------------------
const openPathRow = async () => {
  await page.locator(".asm-path-row").scrollIntoViewIfNeeded();
  await page.locator(".asm-path-row").click({ position: { x: 60, y: 38 } });
  await page.locator(".asm-path").waitFor();
};
await openPathRow();
await page.locator(".asm-path-row .solid-name").fill("Chute");
await page.locator('.asm-path-row button[title="Hide"]').click();
await page.locator(".asm-path .ed-primary").click();
await page.waitForTimeout(300);
a = await asm();
check("a rename and the eye outlast the dialog's Done", a.paths[0].name === "Chute" && a.paths[0].hidden === true);
await page.locator('.asm-path-row button[title="Show"]').click();
await openPathRow();
await page.locator(".asm-path-point-name").nth(1).click();
await page.locator(".asm-path-settings button", { hasText: "Re-pick" }).click();
await page.locator('.asm-path button[title="Remove this point"]').nth(1).click();
await click([404, -75, 270]);
check(
  "removing the point being re-picked stops the pick",
  errors.length === 0 && (await page.locator(".asm-path-point-name").count()) === 1,
  errors.join("; "),
);
await page.keyboard.press("Escape");
await openPathRow();
await page.locator('.asm-path-row button[title*="elete"]').click();
await page.waitForTimeout(300);
check("deleting the open path closes its dialog", (await page.locator(".asm-path").count()) === 0);
await page.keyboard.press("ControlOrMeta+z");
await page.waitForTimeout(300);
check("…and undo brings it back", (await asm()).paths?.length === 1);

// --- A motion ------------------------------------------------------------------------
await page.locator(".asm-new-motion").scrollIntoViewIfNeeded();
await page.locator(".asm-new-motion").click();
await page.locator(".asm-motion").waitFor();
if (!(await page.locator(".asm-motion-lane").count())) {
  await page.locator(".asm-motion-add-track button").first().click();
  await page.locator(".asm-motion-add-track .asm-mate-types button").first().click();
}
if (!(await page.locator(".asm-motion-keys").count())) await page.locator(".asm-motion-row-name").first().click();
await shot("motion-new");
let motion = (await asm()).motions[0];
check("a new motion's track runs the length of the path", motion.tracks[0].keys.length === 2, JSON.stringify(motion));
await page.locator(".asm-motion-ease button").first().click();
await page.locator(".asm-motion-ease .asm-mate-types button", { hasText: "Gravity" }).click();
await page.waitForTimeout(300);
motion = (await asm()).motions[0];
check("its stretch can be gravity's", motion.tracks[0].keys[0].ease === "gravity");
check("…whose end can't be dragged", (await page.locator(".asm-motion-dot.derived").count()) === 1);
const landing = parseFloat(await page.locator(".asm-motion-at input").nth(1).inputValue());
check("…and comes when the ball gets there", landing > 0.3 && landing < 1.5, `${landing} s`);
await shot("motion-gravity");
// A key halfway down goes between the two, though the second's own time is later.
await page.locator('.asm-motion-clock input[type="range"]').fill(String(Math.round(landing * 50) / 100));
await page.waitForTimeout(200);
await page.locator(".asm-motion-keys .asm-motion-add-key").click();
await page.waitForTimeout(300);
const keyed = (await asm()).motions[0].tracks[0].keys.map((k) => Number(k.value));
check(
  "a key added in the drop is between its ends",
  keyed.length === 3 && keyed[0] < keyed[1] && keyed[1] < keyed[2],
  keyed.join(),
);
await page.keyboard.press("ControlOrMeta+z");
await page.waitForTimeout(300);
// The row's ▶ on the motion that's open already plays it.
await page.locator(".asm-motion-play").first().click();
await page.waitForTimeout(300);
check("▶ on the open motion plays it", (await page.locator(".asm-animate-pause").count()) === 1);
await page.locator(".asm-animate-stop").click();
// An edit while it's exported is for the next export: this one still finishes.
await page.locator(".asm-export-gif").click();
await page.locator(".asm-export-progress").waitFor();
const [gif] = await Promise.all([
  page.waitForEvent("download", { timeout: 60000 }),
  page.locator('[aria-label="Key 2 value"]').fill("100"),
]);
check("an export outlasts an edit", /gif$/.test(gif.suggestedFilename()));
await page.keyboard.press("Escape");
await page.locator(".asm-motion").waitFor({ state: "detached" });
await page.keyboard.press("ControlOrMeta+z");
await page.waitForTimeout(400);
await page.locator(".asm-motion-row-item").click({ position: { x: 60, y: 38 } });
await page.locator(".asm-motion").waitFor();
const undoable = JSON.stringify(await asm());
check("…and undo takes the edit back", Number((await asm()).motions[0].tracks[0].keys[1].value) > 400);
await page.locator(".asm-animate-play").click();
await page.waitForTimeout(landing * 300);
// A path and the mate on it read apart by their icons.
{
  const art = (row) => page.locator(`${row} .mate-icon`).first().innerHTML();
  check("a path's icon isn't the Path mate's", (await art(".asm-path-row")) !== (await art(".asm-mate-row")));
}
await shot("named-apart");
const canvas = () => page.locator(".viewport canvas").first().screenshot({ clip: undefined });
const f1 = await canvas();
await page.waitForTimeout(250);
{
  const size = () => page.locator(".asm-motion").boundingBox();
  const open = await size();
  await page.locator(".asm-motion .asm-animate-fold").click();
  const folded = await size();
  await shot("motion-folded");
  const tops = await page.locator(".asm-motion .ed-actions button").evaluateAll((b) => b.map((x) => x.offsetTop));
  check(
    "folded, it narrows to its buttons, on one line",
    folded.width < 250 && folded.width < open.width && folded.height < 110 && new Set(tops).size === 1,
    JSON.stringify([open, folded]),
  );
  await page.locator(".asm-motion .asm-animate-fold").click();
}
check("Play moves the ball", !f1.equals(await canvas()));
check("…without the path", (await pathPixels(page)) === 0);
await page.locator(".asm-motion-show-paths").check();
await page.waitForTimeout(250);
check("Show paths draws it while it plays", (await pathPixels(page)) > 50);
await shot("motion-show-paths");
await page.locator(".asm-motion-show-paths").uncheck();
await page.keyboard.press("Escape");
await page.waitForTimeout(300);
check("playing saved nothing", JSON.stringify(await asm()) === undoable);
if (await page.locator(".asm-motion").count()) await page.locator(".asm-animate-close").click();
await page.waitForTimeout(200);

// --- Taking the path away ---------------------------------------------------------------
await page.locator(".asm-path-row").hover();
await page.locator('.asm-path-row button[title*="elete"]').first().click();
await page.waitForTimeout(400);
a = await asm();
check("deleting the path takes its mate, not the ball", !a.paths && a.mates.length === 0 && a.instances.length === 3);
await page.keyboard.press("ControlOrMeta+z");
await page.waitForTimeout(300);
a = await asm();
check(
  "…and undo brings back both, and the track",
  a.paths.length === 1 && a.mates.length === 1 && a.motions[0].tracks.length === 1,
);
check("nothing went wrong in the page", errors.length === 0, errors.join("; "));
void first;
await close();
done();
