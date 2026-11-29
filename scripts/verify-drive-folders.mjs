// Folders over Google Drive sync (docs/FOLDERS-PLAN.md, F2), end to end
// against the MOCK Google: two browser contexts are two devices of one user.
//   laptop files a document in a folder, connects → desktop connects and gets
//   the folder with the document in it (topbar shows it) → desktop moves the
//   document out and makes a folder → laptop follows → laptop deletes the
//   emptied folder → desktop follows.
//
// Needs BOTH dev servers (see verify-drive-sync.mjs):
//   npm run dev:api  &&  npm run dev
//   URL=http://localhost:5173/ SHOTS=<dir> node scripts/verify-drive-folders.mjs
import { chromium } from "playwright";
import { DEFAULT_URL, checker } from "./lib/harness.mjs";

const URL = DEFAULT_URL;
const SHOTS = process.env.SHOTS;
const EMAIL = `folders-${Date.now()}@example.com`; // fresh account → fresh mock Drive
const { check, done } = checker();
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

async function waitIdle(page) {
  let run = 0;
  for (let i = 0; i < 200; i++) {
    const s = (await page.locator(".status").textContent())?.trim() ?? "";
    run = /up to date|error|fail/i.test(s) ? run + 1 : 0;
    if (run >= 3) return s;
    await page.waitForTimeout(250);
  }
  return "TIMEOUT";
}
async function device(label) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log(`[${label} pageerror] ${e.message}`));
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__openpoly, null, { timeout: 30000 });
  await waitIdle(page);
  return { label, context, page };
}
const apply = (page, op) => page.evaluate((x) => window.__openpoly.apply(x), op);
async function driveState(page, state, timeout = 20000) {
  try {
    await page.locator(`.drive-btn--${state}`).waitFor({ timeout });
    return true;
  } catch {
    return false;
  }
}
async function connect(dev) {
  await dev.page.locator(".drive-btn").click();
  const [popup] = await Promise.all([
    dev.context.waitForEvent("page"),
    dev.page.getByRole("button", { name: "Connect Google Drive" }).click(),
  ]);
  await popup.waitForLoadState("domcontentloaded");
  await popup.locator("#mock-email").fill(EMAIL);
  await popup.locator("#mock-allow").click();
  await popup.waitForEvent("close", { timeout: 10000 }).catch(() => {});
}
/** Sync now, from the Drive dialog, and wait for it to settle. */
async function syncNow(dev) {
  if (await dev.page.locator(".docs-dialog").count()) await dev.page.keyboard.press("Escape");
  await dev.page.locator(".drive-btn").click();
  await dev.page.getByRole("button", { name: "Sync now" }).click();
  await dev.page.waitForTimeout(300);
  const ok = await driveState(dev.page, "ok");
  await dev.page.keyboard.press("Escape");
  return ok;
}
async function openDocs(page) {
  if (!(await page.locator(".docs-dialog").count())) await page.locator(".docs-btn").click();
  await page.locator(".docs-dialog .docs-list").first().waitFor();
  await page.waitForTimeout(300);
}
const row = (page, name) =>
  page.locator(".docs-dialog .docs-row:not(.docs-folder)", {
    has: page.locator(".docs-name-text", { hasText: new RegExp(`^${name}$`) }),
  });
const folderRow = (page, name) =>
  page.locator(".docs-dialog .docs-row.docs-folder", {
    has: page.locator(".docs-name-text", { hasText: new RegExp(`^${name}$`) }),
  });
const indent = (loc) => loc.first().evaluate((el) => parseFloat(el.parentElement.style.marginLeft || "0"));
const expand = async (page, name) => {
  const btn = folderRow(page, name).locator(".docs-disclosure");
  if ((await btn.getAttribute("aria-expanded")) !== "true") await btn.click();
};

// --- laptop: a document filed in a folder, then connect -----------------------
const laptop = await device("laptop");
await laptop.page.locator(".doc-title").fill("Bracket");
await laptop.page.locator(".doc-title").press("Enter");
await apply(laptop.page, { op: "addPrimitive", kind: "box" });
await waitIdle(laptop.page);
await laptop.page.waitForTimeout(800); // autosave, so the meta row exists
const folder = await apply(laptop.page, { op: "createFolder", name: "Brackets" });
const filed = await apply(laptop.page, { op: "moveDocument", folderId: folder.createdId });
check("laptop filed Bracket in Brackets", filed.ok, JSON.stringify(filed));
await connect(laptop);
check("laptop synced", await driveState(laptop.page, "ok"));
await laptop.page.keyboard.press("Escape");

// --- desktop: connect, and the folder comes with the document -----------------
const desktop = await device("desktop");
await connect(desktop);
check("desktop synced", await driveState(desktop.page, "ok"));
await desktop.page.keyboard.press("Escape");
await desktop.page
  .waitForFunction(() => document.querySelector(".doc-title")?.value === "Bracket", null, { timeout: 15000 })
  .catch(() => {});
check("connecting opened the laptop's Bracket", (await desktop.page.locator(".doc-title").inputValue()) === "Bracket");
await desktop.page
  .waitForFunction(() => document.querySelector(".doc-folder-path")?.textContent?.includes("Brackets"), null, {
    timeout: 5000,
  })
  .catch(() => {});
check(
  "the desktop's topbar shows it's in Brackets",
  (
    (await desktop.page
      .locator(".doc-folder-path")
      .textContent()
      .catch(() => "")) ?? ""
  ).includes("Brackets"),
);
await openDocs(desktop.page);
check("the desktop has the Brackets folder", (await folderRow(desktop.page, "Brackets").count()) === 1);
await expand(desktop.page, "Brackets");
check("…with Bracket inside it", (await indent(row(desktop.page, "Bracket"))) === 16);
SHOTS && (await desktop.page.screenshot({ path: `${SHOTS}/drive-folders-desktop.png` }));

// --- desktop: move the document out, make a folder ------------------------------
await row(desktop.page, "Bracket").locator(".text-btn", { hasText: "Move to…" }).click();
await desktop.page.locator(".docs-move-option", { hasText: "Top level" }).click();
await desktop.page.waitForTimeout(300);
check("desktop: Bracket at the top level", (await indent(row(desktop.page, "Bracket"))) === 0);
await desktop.page.locator(".docs-header .text-btn", { hasText: "New folder" }).click();
await desktop.page.locator(".docs-dialog .docs-name-input").fill("Archive");
await desktop.page.locator(".docs-dialog .docs-name-input").press("Enter");
await folderRow(desktop.page, "Archive").waitFor();
check("desktop synced the move", await syncNow(desktop));

// --- laptop follows ------------------------------------------------------------
check("laptop synced", await syncNow(laptop));
await openDocs(laptop.page);
check("laptop: Archive arrived", (await folderRow(laptop.page, "Archive").count()) === 1);
check("laptop: Bracket moved to the top level", (await indent(row(laptop.page, "Bracket"))) === 0);
check("laptop: Brackets is empty now", /Empty/.test(await folderRow(laptop.page, "Brackets").textContent()));

// --- laptop deletes the emptied folder; desktop follows --------------------------
await folderRow(laptop.page, "Brackets").locator(".text-btn", { hasText: "Delete" }).click();
await folderRow(laptop.page, "Brackets")
  .waitFor({ state: "detached", timeout: 5000 })
  .catch(() => {});
check("laptop: the empty folder is deleted at once", (await folderRow(laptop.page, "Brackets").count()) === 0);
check("laptop synced the delete", await syncNow(laptop));
check("desktop synced", await syncNow(desktop));
await openDocs(desktop.page);
check("desktop: Brackets is gone", (await folderRow(desktop.page, "Brackets").count()) === 0);
check(
  "desktop: Archive and Bracket remain",
  (await folderRow(desktop.page, "Archive").count()) === 1 && (await row(desktop.page, "Bracket").count()) === 1,
);

await browser.close();
done();
