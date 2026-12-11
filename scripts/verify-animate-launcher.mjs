// ▶ Animate, floating at the view's top left in an assembly with mates that can
// move. None: no button. One: a click opens Animate on it, already playing.
// More: a click lists them (with the parts each joins), Escape folds the list,
// and picking one plays that one. The list's first row, All together, plays
// every one at once, leaving out (and naming) one a fastened mate holds still.
// It steps aside while a dialog has its corner, and a suppressed mate drops
// out of it.
//
//   node scripts/verify-animate-launcher.mjs      (SHOTS=<dir> saves screenshots)
import { launch, openPoly, checker } from "./lib/harness.mjs";

const SHOTS = process.env.SHOTS;
const { page, errors, close } = await launch({ deviceScaleFactor: 1 });
const op = openPoly(page);
const { check, done } = checker();
const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/launcher-${name}.png` }) : null);
const read = (q) => page.evaluate((x) => window.__openpoly.read(x), q);
const summary = () => read({ read: "sceneSummary" });
const docId = async (name) => (await read({ read: "documents" })).find((d) => d.name === name)?.id;
const launcher = page.locator(".asm-launcher");
const button = page.locator(".asm-launcher-btn");

// --- A plate, and cubes that turn on it.
await op.apply({ op: "newDocument", name: "Cube" });
await op.apply({ op: "addPrimitive", kind: "box", params: { width: "20", depth: "20", height: "20" } });
await op.settle();
await op.apply({ op: "newDocument", name: "Plate" });
await op.apply({ op: "addPrimitive", kind: "box", params: { width: "120", depth: "60", height: "6" } });
await op.settle();
await op.apply({ op: "newDocument", name: "Turntable", kind: "assembly" });
await op.settle();
const cube = await docId("Cube");
await op.apply({ op: "insertInstance", documentId: await docId("Plate"), position: [0, 0, 0], name: "Plate" });
await op.apply({ op: "insertInstance", documentId: cube, position: [-30, 0, 6], name: "A" });
await op.apply({ op: "insertInstance", documentId: cube, position: [30, 0, 6], name: "B" });
await page.waitForTimeout(1000);
let s = await summary();
const inst = (n) => s.instances.find((i) => i.name === n);
const topOf = (n) => s.parts.find((p) => p.key === inst(n).part).faces.find((f) => f.endsWith("/+z"));
const bottomOf = (n) => s.parts.find((p) => p.key === inst(n).part).faces.find((f) => f.endsWith("/-z"));
await op.apply({ op: "groundInstance", instanceId: inst("Plate").id });
await page.waitForTimeout(500);
check("no mates: no ▶ Animate", (await launcher.count()) === 0);

const revolute = (name) =>
  op.apply({
    op: "addMate",
    type: "revolute",
    name: `Spin ${name}`,
    a: { instanceId: inst("Plate").id, face: topOf("Plate") },
    b: { instanceId: inst(name).id, face: bottomOf(name) },
  });
let r = await revolute("A");
check("set-up: A turns on the plate", r.ok, JSON.stringify(r));
await page.waitForTimeout(800);

// --- One mate: a click plays it.
check("a mate that moves: ▶ Animate shows", await button.isVisible());
check("…with no count (one click plays it)", (await page.locator(".asm-launcher-count").count()) === 0);
await shot("one");
await button.click();
await page.locator(".asm-animate").waitFor({ timeout: 5000 });
await page.locator(".asm-animate-pause").waitFor({ timeout: 5000 });
const live1 = await page.locator(".asm-animate-live").textContent();
await page.waitForTimeout(500);
const live2 = await page.locator(".asm-animate-live").textContent();
check(
  "…which opens Animate on it, already playing",
  (await page.locator(".asm-animate .ed-title").textContent()) === "Animate Spin A" && live1 !== live2,
  `${live1} → ${live2}`,
);
check("…and the button steps aside while the dialog is open", (await launcher.count()) === 0);
await page.locator(".asm-animate-close").click();
await page.waitForTimeout(300);
check("closing it brings the button back", await button.isVisible());

// --- Two: a list.
r = await revolute("B");
const spinB = r.createdId;
check("set-up: B turns on the plate", r.ok, JSON.stringify(r));
await page.waitForTimeout(800);
check("two mates: the button counts them", (await page.locator(".asm-launcher-count").textContent()) === "2");
await button.click();
const rows = page.locator(".asm-launcher-list li:not(.asm-launcher-all)");
const all = page.locator(".asm-launcher-all button");
await rows.first().waitFor({ timeout: 3000 });
const texts = (await rows.allTextContents()).map((t) => t.replace(/\s+/g, " ").trim());
check(
  "…a click lists them, with the parts each joins",
  texts.length === 2 && /Spin A.*Plate ↔ A/.test(texts[0]) && /Spin B.*Plate ↔ B/.test(texts[1]),
  texts.join(" | "),
);
check(
  "…under All together, first",
  /All together.*Every mate at once/.test((await all.textContent()).replace(/\s+/g, " ")),
  await all.textContent(),
);
await shot("list");
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
check("…Escape folds the list", (await rows.count()) === 0 && (await button.isVisible()));
await button.click();
await rows.nth(1).locator("button").click();
await page.locator(".asm-animate-pause").waitFor({ timeout: 5000 });
check(
  "…and picking one plays that one",
  (await page.locator(".asm-animate .ed-title").textContent()) === "Animate Spin B",
);
await shot("playing");
await page.locator(".asm-animate-close").click();
await page.waitForTimeout(300);

// --- All together: both turn at once.
const view = page.locator(".viewport");
const frameOfView = async () => (await view.screenshot()).toString("base64");
await button.click();
await all.click();
await page.locator(".asm-animate-all").waitFor({ timeout: 5000 });
await page.locator(".asm-animate-all .asm-animate-pause").waitFor({ timeout: 10000 });
const moving = (await page.locator(".asm-animate-all-list li").allTextContents()).map((t) => t.trim());
check(
  "All together: one dialog, both mates moving",
  (await page.locator(".asm-animate-all .ed-title").textContent()) === "Animate all together" &&
    moving.join() === "Spin A,Spin B" &&
    (await page.locator(".asm-animate-all .ed-hint").count()) === 0,
  moving.join(),
);
const f1 = await frameOfView();
await page.waitForTimeout(400);
const f2 = await frameOfView();
check("…and the view is moving", f1 !== f2);
check("…with the button out of the way", (await launcher.count()) === 0);
await shot("all");
// The fold toggle leaves just the title and the buttons, and is remembered.
const fold = page.locator(".asm-animate-all .asm-animate-fold");
const allBox = async () => (await page.locator(".asm-animate-all").boundingBox()).height;
const tall = await allBox();
await fold.click();
await page.waitForTimeout(200);
check(
  "Fold: just the title and the buttons",
  !(await page.locator(".asm-animate-all-list").isVisible()) &&
    (await page.locator(".asm-animate-all .asm-animate-pause").isVisible()) &&
    (await allBox()) < tall,
  `${tall} → ${await allBox()}`,
);
await shot("folded");
await fold.click();
await page.waitForTimeout(200);
check("…and unfolds", await page.locator(".asm-animate-all-list").isVisible());
await page.locator(".asm-animate-all .asm-animate-pause").click();
await page.waitForTimeout(200);
const p1 = await frameOfView();
await page.waitForTimeout(400);
check(
  "…Pause holds it",
  (await page.locator(".asm-animate-all .asm-animate-resume").isVisible()) && p1 === (await frameOfView()),
);
await page.keyboard.press("Escape");
await page.waitForTimeout(300);
check("…and Escape closes it", (await page.locator(".asm-animate-all").count()) === 0 && (await button.isVisible()));

// --- A fastened mate holds B: All together leaves Spin B out, and says why.
r = await op.apply({
  op: "addMate",
  type: "fastened",
  name: "Hold B",
  a: { instanceId: inst("Plate").id, face: topOf("Plate") },
  b: { instanceId: inst("B").id, face: bottomOf("B") },
});
const holdB = r.createdId;
check("set-up: B fastened too", r.ok, JSON.stringify(r));
await page.waitForTimeout(800);
await button.click();
await all.click();
await page.locator(".asm-animate-all .asm-animate-pause").waitFor({ timeout: 10000 });
const left = await page.locator(".asm-animate-all .asm-animate-blocked").textContent();
check(
  "held still: Spin A plays, Spin B is left out, naming Hold B",
  (await page.locator(".asm-animate-all-list li").allTextContents()).map((t) => t.trim()).join() === "Spin A" &&
    /Spin B \(blocked by Hold B\)/.test(left),
  left,
);
await shot("left-out");
// Folded, it still says what was left out.
await page.locator(".asm-animate-all .asm-animate-fold").click();
await page.waitForTimeout(200);
check(
  "folded, the left-out note still shows",
  (await page.locator(".asm-animate-all .asm-animate-blocked").isVisible()) &&
    !(await page.locator(".asm-animate-all-list").isVisible()),
);
await page.locator(".asm-animate-all .asm-animate-fold").click();
await page.locator(".asm-animate-all .asm-animate-close").click();
await op.apply({ op: "setSuppressed", id: holdB, suppressed: true });
await page.waitForTimeout(800);

// --- A suppressed mate drops out.
r = await op.apply({ op: "setSuppressed", id: spinB, suppressed: true });
await page.waitForTimeout(800);
check(
  "a suppressed mate drops out: one left, no count",
  r.ok && (await button.isVisible()) && (await page.locator(".asm-launcher-count").count()) === 0,
  JSON.stringify(r),
);

// It sits under the toolbar however tall that is: at a phone's width too.
for (const [w, h] of [
  [1660, 920],
  [390, 844],
]) {
  await page.setViewportSize({ width: w, height: h });
  await page.waitForTimeout(600);
  const bar = await page.locator(".model-toolbar-wrap").boundingBox();
  const btn = await button.boundingBox();
  check(
    `at ${w}×${h}, just under the toolbar`,
    !!bar && !!btn && btn.y >= bar.y + bar.height && btn.y - (bar.y + bar.height) <= 16,
    JSON.stringify([bar, btn]),
  );
  if (w < 500) await shot("phone");
}

// The dev server has no Pages Functions, so their fetches 502 — not ours.
const real = errors.filter((e) => !/Failed to load resource/.test(e));
check("no page errors", real.length === 0, real.join(" | "));
await close();
done();
