// A worm and its worm wheel, built by the real kernel: through the agent ops
// (sizes, round bores named `bore`, how long a build takes) and through the
// Gear dialog (the Worm / Worm wheel types, the wheel picking its worm, the
// readouts). Screenshots go to $SHOTS (default: the OS temp dir).
//
//   URL=http://localhost:5173/ node scripts/verify-worm-gear.mjs
import os from "node:os";
import path from "node:path";
import { launch, openPoly, checker } from "./lib/harness.mjs";

const SHOTS = process.env.SHOTS ?? os.tmpdir();
const { page, errors, close } = await launch({ deviceScaleFactor: 2, settings: { toolbarLayout: "classic" } });
const op = openPoly(page);
const { check, done } = checker();
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `worm-${name}.png`) });
const fit = async () => {
  await page
    .locator(".viewport canvas")
    .first()
    .hover({ position: { x: 5, y: 5 } });
  await page.keyboard.press("h");
  await page.waitForTimeout(700);
};

await op.newDocument();

// 1. A worm on Front: module 1, Ø16 pitch, 40 long, a Ø6 bore.
let t0 = Date.now();
const worm = await op.applySettled({
  op: "addGear",
  gearType: "worm",
  plane: { datum: "front" },
  bore: "round",
  params: { module: "1", wormDiameter: "16", boreDiameter: "6" },
});
const wormMs = Date.now() - t0;
const wormId = worm?.createdId ?? worm?.id;
check("the worm is added", !!wormId, JSON.stringify(worm).slice(0, 200));
check("it builds", (await op.featureErrors()).length === 0, (await op.featureErrors()).join("; "));
let bodies = await op.bodies();
check("one body", bodies.length === 1);
const faces = (b) => b?.faces ?? [];
check(
  "the worm's bore is a face named bore",
  faces(bodies[0]).includes(`${wormId}/bore`),
  faces(bodies[0]).slice(-5).join(", "),
);
console.log(`      worm built in ${wormMs} ms`);

// 2. Its wheel: 30 teeth, a Ø8 bore, beside it.
t0 = Date.now();
const wheel = await op.applySettled({
  op: "addGear",
  gearType: "wormWheel",
  meshWith: wormId,
  bore: "round",
  params: { teeth: "30", boreDiameter: "8", thickness: "10" },
});
const wheelMs = Date.now() - t0;
const wheelId = wheel?.createdId ?? wheel?.id;
check("the wheel builds", (await op.featureErrors()).length === 0, (await op.featureErrors()).join("; "));
bodies = await op.bodies();
check("two bodies", bodies.length === 2);
const wb = bodies.find((b) => b.id === wheelId);
check("the wheel's bore is a face named bore", faces(wb).includes(`${wheelId}/bore`));
console.log(`      wheel built in ${wheelMs} ms`);
const summary = await op.scene();
const g = summary.gears?.find((x) => x.id === wheelId);
check("the summary gives the centre distance", g?.centerDistance === 23, JSON.stringify(g));
if (wb?.bbox) {
  const [lo, hi] = [wb.bbox.min ?? wb.bbox[0], wb.bbox.max ?? wb.bbox[1]];
  const span = hi.map((v, i) => v - lo[i]).sort((a, b) => b - a);
  // Outer diameter 30 + 3 = 33; face width 10.
  check("the wheel is Ø33 × 10", Math.abs(span[0] - 33) < 0.3 && Math.abs(span[2] - 10) < 0.05, span.join(" × "));
} else console.log("      (no bbox in the summary)", Object.keys(wb ?? {}));
await fit();
await shot("1-pair");

// 2b. The worm's end cap is flat, so a sketch can go on it (its shading
// normals are blended into the thread flanks, which once read it as curved).
const onCap = await op.applySettled({
  op: "addSketch",
  plane: { bodyId: wormId, faceName: `${wormId}/end` },
  entities: [{ shape: "circle", c: [0, 0], r: 3 }],
});
check("a sketch goes on the worm's end cap", onCap?.ok === true, JSON.stringify(onCap).slice(0, 200));
if (onCap?.ok) await op.apply({ op: "delete", featureId: onCap.createdId });
// A wheel's extra rotation turns it about its own axis, in place.
const turned = await op.applySettled({ op: "setParam", featureId: wheelId, name: "rotation", value: "6" });
const wb2 = (await op.bodies()).find((b) => b.id === wheelId);
check(
  "extra rotation rebuilds the wheel in place",
  turned?.ok && (await op.featureErrors()).length === 0 && JSON.stringify(wb2?.bbox) !== JSON.stringify(wb?.bbox),
  JSON.stringify([turned, wb?.bbox, wb2?.bbox]).slice(0, 300),
);
const c = (b) => b.bbox.min.map((v, i) => (v + b.bbox.max[i]) / 2);
check(
  "…about its own centre",
  c(wb2).every((v, i) => Math.abs(v - c(wb)[i]) < 0.3),
  JSON.stringify([c(wb), c(wb2)]),
);
await op.applySettled({ op: "setParam", featureId: wheelId, name: "rotation", value: "0" });

// 3. The dialog: a Worm, then a Worm wheel that picks it.
const dialog = page.locator(".gear-dialog");
const fieldSelect = (label) => dialog.locator(".ed-field", { hasText: label }).locator("select").first();
await page
  .locator(".viewport canvas")
  .first()
  .hover({ position: { x: 5, y: 5 } });
await page.keyboard.press("g");
await dialog.waitFor({ timeout: 3000 });
await fieldSelect("Type").selectOption("worm");
await page.waitForTimeout(1500);
let text = await dialog.textContent();
check("a worm's readout has its lead angle", /Lead angle/.test(text), text.slice(0, 300));
check("a worm has Starts, not Teeth", /Starts/.test(text) && !/\bTeeth\b/.test(text));
check("no D-flat bore for a worm", (await fieldSelect("Bore").locator('option[value="dflat"]').count()) === 0);
await shot("2-worm-dialog");
await dialog.locator("button.ed-primary").click();
await op.settle();
check("the dialog's worm builds", (await op.featureErrors()).length === 0, (await op.featureErrors()).join("; "));

await page.keyboard.press("g");
await dialog.waitFor({ timeout: 3000 });
await fieldSelect("Type").selectOption("wormWheel");
await page.waitForTimeout(2500);
text = await dialog.textContent();
const pickedWorm = await dialog.locator("select.gear-worm-select").inputValue();
const docFeatures = await op.features();
const latestWorm = docFeatures.filter((f) => f.type === "gear" && f.gearType === "worm").at(-1);
check("a new wheel picks the latest worm", pickedWorm === latestWorm?.id, `${pickedWorm} vs ${latestWorm?.id}`);
check("its readout gives the ratio", /Ratio 1:30/.test(text), text.slice(0, 400));
const rangeHint = dialog.locator(".gear-slide-range");
const hintText = (await rangeHint.textContent()) ?? "";
check(
  "it says how far the wheel can slide",
  /^Within ±[\d.]+ mm, so the wheel stays on the worm/.test(hintText),
  hintText,
);
await shot("3-wheel-dialog");
// Out of range: the hint stays, a warning says why, and Create waits.
const along = dialog.locator(".ed-field", { hasText: "Along worm" }).locator("input").first();
await along.fill("99");
await page.waitForTimeout(500);
check(
  "too far: warned, the range still shown, Create disabled",
  (await dialog.locator(".ed-warning").textContent())?.includes("runs off the end") &&
    (await rangeHint.textContent()) === hintText &&
    (await dialog.locator("button.ed-primary").isDisabled()),
  await dialog.locator(".ed-warning").textContent(),
);
await along.fill("0");
await page.waitForTimeout(500);
await dialog.locator("button.ed-primary").click();
await op.settle();
check("the dialog's wheel builds", (await op.featureErrors()).length === 0, (await op.featureErrors()).join("; "));
check("four bodies", (await op.bodyCount()) === 4);
const names = (await op.features()).filter((f) => f.type === "gear").map((f) => f.name);
check("named Worm / Worm wheel", names.join(",") === "Worm 1,Worm wheel 1,Worm 2,Worm wheel 2", names.join(","));
await fit();
await shot("4-both-pairs");

check("no page errors", errors.length === 0, errors.join(" | "));
await close();
done();
