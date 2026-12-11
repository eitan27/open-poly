// Exporting a part from the Parts panel. STL is written at once from the mesh
// on screen. STEP needs the exact shape, which the worker rebuilds: that shows
// the progress card, which goes once the file downloads.
//   npm run dev
//   node scripts/verify-export-progress.mjs      (SHOTS=<dir> saves a screenshot)
import { readFile } from "node:fs/promises";
import { launch, openPoly, checker } from "./lib/harness.mjs";

const { page, close, errors } = await launch();
const op = openPoly(page);
const { check, done } = checker();

// Every text the card showed, in order, watched from inside the page.
await page.evaluate(() => {
  window.__cardSeen = [];
  new MutationObserver(() => {
    const card = document.querySelector(".build-progress");
    if (!card) return;
    const text = card.innerText.replace(/\s+/g, " ").trim();
    if (window.__cardSeen.at(-1) !== text) window.__cardSeen.push(text);
  }).observe(document, { childList: true, subtree: true, characterData: true });
});

// A part slow enough to export that the card shows (past its 400 ms delay):
// fine-toothed gears are many faces to rebuild and tessellate.
await op.newDocument();
await op.applySettled({ op: "renameDocument", name: "Gearbox" });
for (const [i, teeth] of [160, 140, 120].entries()) {
  const r = await op.applySettled({
    op: "addGear",
    params: { teeth: String(teeth), module: "1", thickness: "8", centerX: String(i * 170), normalOffset: "0" },
  });
  check(`set-up: gear ${i + 1} builds`, r.ok, JSON.stringify(r).slice(0, 200));
}
const errs = await op.featureErrors();
check("set-up: no feature errors", errs.length === 0, errs.join("; "));

// When the app hands over the file, timed in the page from the click (the
// download event adds a second or so of Playwright's own).
await page.evaluate(() => {
  const orig = URL.createObjectURL;
  URL.createObjectURL = (blob) => {
    window.__fileAt = performance.now();
    return orig(blob);
  };
  document.addEventListener("click", () => (window.__clickAt = performance.now()), true);
});
const row = page.locator(".solid-row").first();
await row.hover();

/** Click a row's export button; the download, how long it took, and what the
 *  card showed meanwhile. */
async function exportVia(title, shotName) {
  await page.evaluate(() => (window.__cardSeen = []));
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 120000 }),
    row.locator(`button[title="${title}"]`).click(),
    process.env.SHOTS && shotName
      ? page
          .locator(".build-progress")
          .waitFor({ timeout: 10000 })
          .then(() => page.waitForTimeout(250))
          .then(() => page.screenshot({ path: `${process.env.SHOTS}/${shotName}.png` }))
          .catch(() => {})
      : null,
  ]);
  const ms = Math.round(await page.evaluate(() => window.__fileAt - window.__clickAt));
  await page.waitForTimeout(500); // past the card's delay, had it been coming
  return { download, ms, seen: await page.evaluate(() => window.__cardSeen) };
}

// STL: written from the mesh on screen, no rebuild, so no card.
const stl = await exportVia("Export STL");
const stlName = stl.download.suggestedFilename();
check("the STL downloads at once", /\.stl$/.test(stlName) && stl.ms < 300, `${stlName} after ${stl.ms} ms`);
check("…with no progress card (nothing to rebuild)", stl.seen.length === 0, JSON.stringify(stl.seen));
const bytes = await readFile(await stl.download.path());
const count = bytes.readUInt32LE(80);
let min = [Infinity, Infinity, Infinity],
  max = [-Infinity, -Infinity, -Infinity];
for (let t = 0; t < count; t++)
  for (let v = 0; v < 3; v++)
    for (let k = 0; k < 3; k++) {
      const x = bytes.readFloatLE(84 + 50 * t + 12 + 12 * v + 4 * k);
      min[k] = Math.min(min[k], x);
      max[k] = Math.max(max[k], x);
    }
const body = (await op.bodies())[0];
const near = (a, b) => a.every((x, k) => Math.abs(x - b[k]) < 0.05);
check(
  "…a whole binary STL of the first gear, where it is",
  count > 1000 && bytes.length === 84 + 50 * count && near(min, body.bbox.min) && near(max, body.bbox.max),
  `${count} triangles, ${JSON.stringify([min, max].map((p) => p.map((x) => +x.toFixed(2))))} vs ${JSON.stringify(body.bbox)}`,
);

// STEP: exact geometry, which the worker rebuilds, so the card shows.
const step = await exportVia("Export STEP", "export-progress");
const name = step.download.suggestedFilename();
check("the STEP downloads", /\.step$/.test(name), `${name} after ${step.ms} ms`);
console.log("  card:", JSON.stringify(step.seen));
if (step.ms > 1000) {
  check(
    "a slow export shows the card, titled with the file",
    step.seen.length > 0 && step.seen.every((t) => t.startsWith(`Exporting ${name}`)),
  );
  check(
    "…naming the steps it builds, or the writing",
    step.seen.some((t) => /Building step \d+ of \d+|Writing the file/.test(t)),
  );
} else {
  check("the export is slow enough to see the card (set-up)", false, `${step.ms} ms`);
}
await page.waitForTimeout(300);
check("the card goes once the file is saved", (await page.locator(".build-progress").count()) === 0);
// The dev server has no Pages Functions, so their fetches 502 — not ours.
const real = errors.filter((e) => !/Failed to load resource/.test(e));
check("no page errors", real.length === 0, real.join(" | "));

await close();
done();
