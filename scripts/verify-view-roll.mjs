// The view cube's roll arrows: ↺ in its top-left corner turns the model
// counter-clockwise on screen, ↻ in its top-right corner clockwise — 15° a
// click, 90° with Shift, and on and on while held. The turn eases like a view
// change, quick clicks add up (past a half turn too), it works from Top as well
// as Front, and an orbit after a roll still leaves a usable view.
//
//   node scripts/verify-view-roll.mjs      (SHOTS=<dir> saves screenshots)
import { launch, openPoly, checker } from "./lib/harness.mjs";

const SHOTS = process.env.SHOTS;
const { page, errors, close } = await launch({ deviceScaleFactor: 1 });
const op = openPoly(page);
const { check, done } = checker();
const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/view-roll-${name}.png` }) : null);
const ccw = page.locator(".view-roll").first();
const cw = page.locator(".view-roll").nth(1);
const read = (q) => page.evaluate((x) => window.__openpoly.read(x), q);
const toScreen = (p) => page.evaluate((q) => window.__openpoly.worldToScreen(q), p);

/** The on-screen direction, in degrees (0 = right, 90 = up), of the world
 *  vector from `a` to `b`. */
const screenAngle = async (a, b) => {
  const pa = await toScreen(a);
  const pb = await toScreen(b);
  return (Math.atan2(-(pb.y - pa.y), pb.x - pa.x) * 180) / Math.PI;
};
const near = (got, want, tol = 3) => Math.abs(((((got - want) % 360) + 540) % 360) - 180) <= tol;
const zAngle = () => screenAngle([0, 0, 0], [0, 0, 50]);
const yAngle = () => screenAngle([0, 0, 0], [0, 50, 0]);
const settle = () => page.waitForTimeout(500);

await op.newDocument();
await op.apply({ op: "addPrimitive", kind: "box", params: { width: "40", depth: "20", height: "10" } });
await op.settle();

// --- The arrows sit in the cube's top corners.
const canvas = await page.locator("canvas").first().boundingBox();
const a = await ccw.boundingBox();
const b = await cw.boundingBox();
check("both arrows show", (await ccw.isVisible()) && (await cw.isVisible()));
// The cube's box: 108 px square, 84 px down, 14 px in from the right. Turned
// any way, its corner nubs reach ~56 px from its centre.
const cubeLeft = canvas.x + canvas.width - 14 - 108;
const cubeRight = canvas.x + canvas.width - 14;
const cubeTop = canvas.y + 84;
check(
  "↺ just in from the cube's left edge, ↻ from its right",
  Math.abs(a.x - cubeLeft - 2) < 1.5 && Math.abs(b.x + b.width - cubeRight + 2) < 1.5,
);
check("level with each other, over the cube's top", Math.abs(a.y - b.y) < 1 && a.y < cubeTop);
const centre = { x: cubeLeft + 54, y: cubeTop + 54 };
const gap = (r) => Math.hypot(Math.max(r.x - centre.x, 0, centre.x - (r.x + r.width)), centre.y - (r.y + r.height));
check(
  `clear of the cube however it's turned (${gap(a).toFixed(1)} / ${gap(b).toFixed(1)} px from its centre, ≥ 56.2)`,
  gap(a) >= 56.2 && gap(b) >= 56.2,
);
const toolbar = await page.locator(".model-toolbar").boundingBox();
check("below the toolbar", !toolbar || a.y >= toolbar.y + toolbar.height);
check(
  "their names say which way",
  (await ccw.getAttribute("aria-label")).includes("counter-clockwise") &&
    (await cw.getAttribute("aria-label")).includes(" clockwise"),
);

// --- From Front, Z points up; ↺ turns the model so Z points left.
await read({ read: "screenshot", view: "front" });
await settle();
check(`Front: Z points up (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 90));
await shot("front");
await ccw.click();
await settle();
check(`↺: 15° (Z at ${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 105, 1));
await cw.click();
await settle();
check(`↻ undoes it (Z at ${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 90, 1));

// --- Shift: a quarter turn, eased.
await ccw.click({ modifiers: ["Shift"] });
// Part way through the 300 ms ease: between the two ends, not at either.
await page.waitForTimeout(100);
const mid = await zAngle();
check(`the turn eases (Z at ${mid.toFixed(1)}° mid-way, between 90° and 180°)`, mid > 95 && mid < 178);
await settle();
check(`Shift+↺: Z now points left (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 180));
await shot("front-ccw");
await cw.click({ modifiers: ["Shift"] });
await settle();
check(`Shift+↻: Z back up (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 90));

// --- Quick clicks add up: two 15° steps, and two quarter turns (a half turn,
// still the way it was asked: no shortcut back).
await cw.click();
await page.waitForTimeout(60);
await cw.click();
await settle();
check(`two quick ↻: 30° (Z at ${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 60, 1));
await ccw.click();
await ccw.click();
await settle();
await cw.click({ modifiers: ["Shift"] });
await page.waitForTimeout(60);
await cw.click({ modifiers: ["Shift"] });
await settle();
check(`two quick Shift+↻: Z points down (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), -90));
await ccw.click({ modifiers: ["Shift"] });
await ccw.click({ modifiers: ["Shift"] });
await settle();

// --- Held: it keeps turning, a step at a time.
check(`Z up before holding (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 90));
const box = await ccw.boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.mouse.down();
await page.waitForTimeout(1000);
await page.mouse.up();
await settle();
const held = await zAngle();
// One step, then after 0.4 s one every 0.12 s: about 6 steps (90°) in a second.
check(`held a second: several steps (Z at ${held.toFixed(1)}°)`, held > 90 + 3 * 15 - 1 && held < 90 + 10 * 15);
const after = await zAngle();
await page.waitForTimeout(400);
check("let go: it stops", near(await zAngle(), after, 0.5));

// --- From Top, Y points up; ↻ turns the model so Y points right.
await read({ read: "screenshot", view: "top" });
await settle();
check(`Top: Y points up (${(await yAngle()).toFixed(1)}°)`, near(await yAngle(), 90));
await cw.click({ modifiers: ["Shift"] });
await settle();
check(`Shift+↻ from Top: Y points right (${(await yAngle()).toFixed(1)}°)`, near(await yAngle(), 0));
await shot("top-cw");

// --- An orbit after a roll turns about the rolled view's own up: dragging
// sideways from Front after Shift+↺ (world X now points up on screen) turns
// the model about X, which keeps its full length on screen all the way round.
// About world Z instead, X would tumble toward the viewer (shrink to nothing)
// and the view would flip where the line of sight met it.
const cx = canvas.x + canvas.width / 2;
const cy = canvas.y + canvas.height / 2;
/** Drag sideways in steps; the range of `axis`'s on-screen length on the way. */
const dragSideways = async (axis) => {
  const lens = [];
  await page.mouse.move(cx - 300, cy);
  await page.mouse.down();
  for (let i = 1; i <= 60; i++) {
    await page.mouse.move(cx - 300 + i * 10, cy);
    const p0 = await toScreen([0, 0, 0]);
    const p1 = await toScreen(axis);
    lens.push(Math.hypot(p1.x - p0.x, p1.y - p0.y));
  }
  await page.mouse.up();
  return [Math.min(...lens), Math.max(...lens)];
};
await read({ read: "screenshot", view: "front" });
await settle();
await ccw.click({ modifiers: ["Shift"] });
await settle();
const [xMin, xMax] = await dragSideways([50, 0, 0]);
check(
  `orbiting after a roll turns about the rolled up (X stays ${xMin.toFixed(0)}–${xMax.toFixed(0)} px long)`,
  xMin > 0.98 * xMax && Number.isFinite(xMin),
);
await settle();
await shot("orbit-after-roll");
// After Home, orbits turn about Z again.
await page.keyboard.press("h");
await settle();
const [zMin, zMax] = await dragSideways([0, 0, 50]);
check(`after Home, orbiting turns about Z (Z stays ${zMin.toFixed(0)}–${zMax.toFixed(0)} px long)`, zMin > 0.98 * zMax);

// --- Home comes back upright, easing there rather than snapping.
await read({ read: "screenshot", view: "front" });
await settle();
await ccw.click({ modifiers: ["Shift"] });
await settle();
await page.keyboard.press("h");
await page.waitForTimeout(60);
const homeMid = await zAngle();
check(`Home eases upright (Z at ${homeMid.toFixed(1)}° part way, not yet 90°)`, !near(homeMid, 90, 3));
await settle();
const home = await zAngle();
await shot("home");
check(`Home: Z points up again (${home.toFixed(1)}°)`, near(home, 90, 5));

check("no page errors", errors.length === 0, errors.join("\n"));
await close();
done();
