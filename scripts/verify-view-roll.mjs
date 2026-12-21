// The view cube's roll arrows: ↺ in its top-left corner turns the model a
// quarter turn counter-clockwise on screen, ↻ in its top-right corner clockwise.
// The turn eases like a view change (half way through it is about 45°), two
// quick clicks make a half turn, it works from Top as well as Front, and an
// orbit after a roll still leaves a usable view.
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
check(
  "↺ is left of ↻, ↻ at the canvas's right edge less the cube's inset",
  a.x < b.x && Math.abs(canvas.x + canvas.width - 14 - (b.x + b.width)) < 2,
);
check("both are level with the cube's top", Math.abs(a.y - (canvas.y + 60)) < 2 && Math.abs(b.y - (canvas.y + 60)) < 2);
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
// Half way through the 300 ms ease (cubic ease-out: 1 − (1 − ½)³ ≈ 0.88 at
// 150 ms), so somewhere between the two ends, not at either.
await page.waitForTimeout(100);
const mid = await zAngle();
check(`the turn eases (Z at ${mid.toFixed(1)}° mid-way, between 90° and 180°)`, mid > 95 && mid < 178);
await settle();
check(`↺: Z now points left (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 180));
await shot("front-ccw");

// --- ↻ undoes it.
await cw.click();
await settle();
check(`↻: Z back up (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), 90));

// --- Two quick clicks: a half turn.
await cw.click();
await page.waitForTimeout(60);
await cw.click();
await settle();
check(`two quick ↻: Z points down (${(await zAngle()).toFixed(1)}°)`, near(await zAngle(), -90));

// --- From Top, Y points up; ↻ turns the model so Y points right.
await read({ read: "screenshot", view: "top" });
await settle();
check(`Top: Y points up (${(await yAngle()).toFixed(1)}°)`, near(await yAngle(), 90));
await cw.click();
await settle();
check(`↻ from Top: Y points right (${(await yAngle()).toFixed(1)}°)`, near(await yAngle(), 0));
await shot("top-cw");

// --- An orbit after a roll still gives a finite, usable view.
await read({ read: "screenshot", view: "front" });
await settle();
await ccw.click();
await settle();
const cx = canvas.x + canvas.width / 2;
const cy = canvas.y + canvas.height / 2;
await page.mouse.move(cx, cy);
await page.mouse.down();
for (let i = 1; i <= 10; i++) await page.mouse.move(cx + i * 15, cy + i * 4);
await page.mouse.up();
await settle();
const p0 = await toScreen([0, 0, 0]);
const pz = await toScreen([0, 0, 50]);
check("orbiting after a roll leaves a finite view", [p0.x, p0.y, pz.x, pz.y].every(Number.isFinite));
await shot("orbit-after-roll");

// --- Home still comes back upright.
await page.keyboard.press("h");
await settle();
const home = await zAngle();
check(`Home: Z points up again (${home.toFixed(1)}°)`, near(home, 90, 5));

check("no page errors", errors.length === 0, errors.join("\n"));
await close();
done();
