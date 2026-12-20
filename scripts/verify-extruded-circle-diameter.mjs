// End-to-end verification of an EXTRUDED CIRCLE's diameter readout, on its caps
// and its wall. The key property to prove is that it's RE-DERIVED every regen:
// change the driving variable and the diameter must follow, with no stored or
// stale metadata.
import { launch, openPoly } from "./lib/harness.mjs";

const { page, close } = await launch({ deviceScaleFactor: 2, collectErrors: false });
const { waitIdle, apply, read } = openPoly(page);
await waitIdle();

const summ = () => page.evaluate(() => window.__openpoly.summary());
let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const paneRows = async () => {
  const pane = page.locator(".selection-info");
  if ((await pane.count()) === 0) return null;
  const out = {};
  for (const r of await pane.locator(".si-row").all()) {
    out[(await r.locator(".si-label").textContent()).trim()] = (await r.locator(".si-value").textContent()).trim();
  }
  return out;
};
const canvasBox = await page.locator("canvas").first().boundingBox();
const clickFace = async (world) => {
  await apply({ op: "select", refs: [] });
  const s = await page.evaluate((p) => window.__openpoly.worldToScreen(p), world);
  if (!s) return null;
  await page.mouse.click(canvasBox.x + s.x, canvasBox.y + s.y);
  await page.waitForTimeout(120);
  const sel = await read({ read: "selection" });
  return sel.length === 1 && sel[0].kind === "face" ? paneRows() : null;
};
const clickWall = async (rad, z) => {
  for (let deg = 0; deg < 360; deg += 20) {
    const t = (deg * Math.PI) / 180;
    const rows = await clickFace([rad * Math.cos(t), rad * Math.sin(t), z]);
    if (rows) return rows;
  }
  return null;
};

// ---- A circle whose radius is variable-driven, extruded into a cylinder. ----
await apply({ op: "newDocument" });
await waitIdle();
await apply({ op: "setVariable", name: "dia", expression: 12 });
await waitIdle();
const sk = await apply({
  op: "addSketch",
  plane: { datum: "top" },
  entities: [{ shape: "circle", c: [0, 0], r: "dia/2" }],
});
await waitIdle();
const rid = (await summ()).sketches.find((s) => s.id === sk.createdId).regions[0].id;
const ext = await apply({
  op: "addExtrude",
  profile: { sketchId: sk.createdId, regionId: rid },
  mode: "new",
  extent: "blind",
  distance: 10,
});
check("extruded circle built", ext.ok);
await waitIdle();

// One round wall and two caps.
const faceCount = (await summ()).bodies.find((b) => b.id === ext.createdId).faces.length;
check("its wall is one round face", faceCount === 3, `${faceCount} faces`);

await page.evaluate(() => window.__openpoly.screenshot("iso"));
await page.waitForTimeout(300);
check("top cap → Diameter 12", (await clickFace([0, 0, 10]))?.Diameter === "12");
check("the wall → Diameter 12", (await clickWall(6, 5))?.Diameter === "12");

// ---- The load-bearing property: change the variable, diameter must re-derive. ----
await apply({ op: "setVariable", name: "dia", expression: 20 });
await waitIdle();
await page.evaluate(() => window.__openpoly.screenshot("iso"));
await page.waitForTimeout(300);
check(
  "after dia 12→20, top cap → Diameter 20 (re-derived, not stale)",
  (await clickFace([0, 0, 10]))?.Diameter === "20",
);
check("after dia 12→20, wall → Diameter 20", (await clickWall(10, 5))?.Diameter === "20");

// ---- Guard: a rectangular extrude must never report a diameter. ----
await apply({ op: "newDocument" });
await waitIdle();
const sk2 = await apply({
  op: "addSketch",
  plane: { datum: "top" },
  entities: [{ shape: "rect", center: [0, 0], w: 10, h: 10 }],
});
await waitIdle();
const rid2 = (await summ()).sketches.find((s) => s.id === sk2.createdId).regions[0].id;
await apply({
  op: "addExtrude",
  profile: { sketchId: sk2.createdId, regionId: rid2 },
  mode: "new",
  extent: "blind",
  distance: 5,
});
await waitIdle();
await page.evaluate(() => window.__openpoly.screenshot("iso"));
await page.waitForTimeout(300);
const rectTop = await clickFace([0, 0, 5]);
check(
  "rectangle extrude top → no diameter",
  rectTop !== null && rectTop.Diameter === undefined,
  JSON.stringify(rectTop),
);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
await close();
process.exit(failures === 0 ? 0 : 1);
