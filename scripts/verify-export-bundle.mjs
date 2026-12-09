// Moving many documents between browsers (or from a local build to
// openpoly.dev): Export all → one .zip with folders as directories; a folder's
// own Export; Import… of that .zip in a FRESH profile recreates the folders,
// leaves the list open with a summary, and keeps an assembly pointing at the
// imported copy of its part. Then a .zip plus loose files picked together.
//
//   URL=http://localhost:5173/ SHOTS=<dir> node scripts/verify-export-bundle.mjs
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { launch, openPoly, checker } from "./lib/harness.mjs";

const URL = process.env.URL ?? "http://localhost:5173/";
const SHOTS = process.env.SHOTS;
const { browser, page, errors, close } = await launch({ url: URL, deviceScaleFactor: 2 });
const op = openPoly(page);
const { check, done } = checker();
await op.waitIdle();

// Seed through the app's own storage modules (the dev server serves them):
// Brackets/ → Arm (an assembly of Hinge), Brackets/V2/ → Hinge, and a loose Plate.
await page.evaluate(async () => {
  const { createFolder } = await import("/src/storage/folderOps.ts");
  const { putDoc } = await import("/src/storage/db.ts");
  const { createDocument } = await import("/src/document/document.ts");
  const { createAssembly } = await import("/src/assembly/assembly.ts");
  const brackets = await createFolder("Brackets", null);
  const v2 = await createFolder("V2", brackets.id);
  const now = Date.now();
  const rec = (id, name, extra = {}) => ({ id, name, doc: createDocument(), createdAt: now, updatedAt: now, ...extra });
  await putDoc(rec("seed-hinge", "Hinge"), { folderId: v2.id });
  const assembly = {
    ...createAssembly(),
    instances: [
      {
        id: "i1",
        name: "Hinge <1>",
        source: { docId: "seed-hinge", partId: "x" },
        transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        grounded: true,
      },
    ],
  };
  await putDoc(rec("seed-arm", "Arm", { assembly }), { folderId: brackets.id });
  await putDoc(rec("seed-plate", "Plate"));
});

const dialog = page.locator(".docs-dialog");
await page.locator(".docs-btn").click();
await dialog.locator(".docs-list").first().waitFor();

// 1. Export all.
const [allDl] = await Promise.all([
  page.waitForEvent("download"),
  dialog.locator(".docs-header .text-btn", { hasText: "Export all" }).click(),
]);
check(
  "Export all names the zip",
  /^Open Poly documents \d{4}-\d\d-\d\d\.zip$/.test(allDl.suggestedFilename()),
  allDl.suggestedFilename(),
);
const allZip = await allDl.path();

// 2. A folder's own Export.
const folderRow = (p, name) =>
  p.locator(".docs-dialog .docs-row.docs-folder", {
    has: p.locator(".docs-name-text", { hasText: new RegExp(`^${name}$`) }),
  });
const [folderDl] = await Promise.all([
  page.waitForEvent("download"),
  folderRow(page, "Brackets")
    .locator(".text-btn", { hasText: /^Export$/ })
    .click(),
]);
check(
  "folder Export names the zip after it",
  /^Brackets \d{4}-\d\d-\d\d\.zip$/.test(folderDl.suggestedFilename()),
  folderDl.suggestedFilename(),
);
const { unzipSync } = await import("fflate");
const folderFiles = Object.keys(unzipSync(new Uint8Array(await readFile(await folderDl.path())))).sort();
check(
  "folder zip holds just that folder, with itself on top",
  JSON.stringify(folderFiles) ===
    JSON.stringify(["Brackets/Arm.openpoly.json", "Brackets/V2/Hinge.openpoly.json", "openpoly-bundle.json"]),
  folderFiles.join(", "),
);
if (SHOTS) await page.screenshot({ path: `${SHOTS}/bundle-export.png` });

// 3. A fresh profile (another origin, as far as storage goes) imports it all.
const ctx2 = await browser.newContext({ viewport: { width: 1660, height: 920 }, deviceScaleFactor: 2 });
const page2 = await ctx2.newPage();
page2.on("pageerror", (e) => errors.push(`[page2] ${e.message}`));
await page2.goto(URL, { waitUntil: "domcontentloaded" });
await page2.waitForFunction(() => window.__openpoly, null, { timeout: 30000 });
await openPoly(page2).waitIdle();
await page2.locator(".docs-btn").click();
const dialog2 = page2.locator(".docs-dialog");
await dialog2.locator(".docs-list").first().waitFor();
// Picked under its download name: Playwright keeps downloads under a random
// one, and import knows a zip by its .zip.
await dialog2.locator('input[type="file"]').setInputFiles({
  name: allDl.suggestedFilename(),
  mimeType: "application/zip",
  buffer: await readFile(allZip),
});
await dialog2.locator(".docs-attention", { hasText: "Imported" }).waitFor({ timeout: 10000 });
const note = (await dialog2.locator(".docs-attention", { hasText: "Imported" }).textContent())?.trim();
check("a batch import reports what it did and stays open", note === "Imported 4 documents.", note);
check("no import error", (await dialog2.locator(".docs-error").count()) === 0);
check("the Brackets folder came across", (await folderRow(page2, "Brackets").count()) === 1);
if (SHOTS) await page2.screenshot({ path: `${SHOTS}/bundle-import.png` });

const state = await page2.evaluate(async () => {
  const { listMeta, loadDoc } = await import("/src/storage/db.ts");
  const { listFolders, folderPath } = await import("/src/storage/folders.ts");
  const metas = await listMeta();
  const folders = await listFolders();
  const byName = (n) => metas.find((m) => m.name === n);
  const arm = await loadDoc(byName("Arm").id);
  return {
    hingeId: byName("Hinge")?.id,
    hingePath: folderPath(folders, byName("Hinge")?.folderId),
    armPath: folderPath(folders, byName("Arm")?.folderId),
    platePath: folderPath(folders, byName("Plate")?.folderId),
    armRef: arm?.assembly?.instances[0]?.source.docId,
    ids: metas.map((m) => m.id),
  };
});
check("Hinge is in Brackets › V2", state.hingePath.join("/") === "Brackets/V2", state.hingePath.join("/"));
check("Arm is in Brackets", state.armPath.join("/") === "Brackets", state.armPath.join("/"));
check("Plate is at the top", state.platePath.length === 0, state.platePath.join("/"));
check("imports got fresh ids", !state.ids.some((id) => id.startsWith("seed-")), state.ids.join(","));
check(
  "the assembly points at the imported Hinge",
  state.armRef === state.hingeId,
  `${state.armRef} vs ${state.hingeId}`,
);

// 4. The folder zip plus a bad loose file, picked together: the folder merges
//    into the existing Brackets, the good ones import, the bad one is named.
const bad = { name: "notes.json", mimeType: "application/json", buffer: Buffer.from('{"x":1}') };
await dialog2
  .locator('input[type="file"]')
  .setInputFiles([
    { name: "Brackets.zip", mimeType: "application/zip", buffer: await readFile(await folderDl.path()) },
    bad,
  ]);
await dialog2.locator(".docs-error").waitFor({ timeout: 10000 });
const err = (await dialog2.locator(".docs-error").textContent())?.trim();
check("the bad file is named in the error", err === "Couldn't import notes.json: Not an Open Poly document file.", err);
check("still one Brackets folder (merged)", (await folderRow(page2, "Brackets").count()) === 1);
const names = await page2.evaluate(async () =>
  (await (await import("/src/storage/db.ts")).listMeta()).map((m) => m.name).sort(),
);
check("same names in a folder get a number", names.includes("Hinge 2") && names.includes("Arm 2"), names.join(", "));

// The local API (502 without `npm run dev:api`) and the agent bridge's socket
// aren't this feature's.
const real = errors.filter((e) => !/502|Bad Gateway|127\.0\.0\.1:7373/.test(e));
check("no page errors", real.length === 0, real.join(" | "));
await ctx2.close();
await close();
done();
