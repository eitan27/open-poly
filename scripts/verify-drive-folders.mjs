// @needs api  (read by verify-all.mjs: see scripts/README.md)
// Folders over Google Drive sync, end to end
// against the MOCK Google: two browser contexts are two devices of one user.
//   laptop files a document in a folder, connects → desktop connects and gets
//   the folder with the document in it (topbar shows it) → desktop moves the
//   document out and makes a folder → laptop follows → laptop deletes the
//   emptied folder → desktop follows → laptop deletes a folder in which the
//   desktop has a document Drive never had → the desktop keeps it at the top
//   level and says so.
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
  const btn = folderRow(page, name).locator(".docs-folder-icon");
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
// The list re-reads after the move (and a sync pass may re-read it again):
// wait for the row to settle rather than reading it once.
const atTop = async () => {
  for (let i = 0; i < 40; i++) {
    if ((await row(desktop.page, "Bracket").count()) === 1 && (await indent(row(desktop.page, "Bracket"))) === 0)
      return true;
    await desktop.page.waitForTimeout(150);
  }
  return false;
};
check("desktop: Bracket at the top level", await atTop());
await desktop.page.locator(".docs-header .docs-new .split-btn-caret").click();
await desktop.page.locator(".docs-header .docs-new .mt-menu button", { hasText: "Folder" }).click();
await desktop.page.locator(".docs-dialog .docs-name-input").fill("Archive");
await desktop.page.locator(".docs-dialog .docs-name-input").press("Enter");
await folderRow(desktop.page, "Archive").waitFor();
check("desktop synced the move", await syncNow(desktop));

// --- laptop follows ------------------------------------------------------------
check("laptop synced", await syncNow(laptop));
await openDocs(laptop.page);
check("laptop: Archive arrived", (await folderRow(laptop.page, "Archive").count()) === 1);
check("laptop: Bracket moved to the top level", (await indent(row(laptop.page, "Bracket"))) === 0);
check(
  "laptop: Brackets is empty now",
  (await folderRow(laptop.page, "Brackets").locator(".folder-glyph text").count()) === 0,
);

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

// --- a folder deleted elsewhere, holding a document only this device has -----
const scratch = await apply(desktop.page, { op: "createFolder", name: "Scratch" });
check("desktop synced Scratch", await syncNow(desktop));
check("laptop synced", await syncNow(laptop));
// The desktop stops uploading new documents, then makes one in Scratch.
await desktop.page.locator(".drive-btn").click();
await desktop.page.locator(".drive-toggle input").uncheck();
await desktop.page.keyboard.press("Escape");
await apply(desktop.page, { op: "newDocument", name: "Sketch" });
await apply(desktop.page, { op: "addPrimitive", kind: "box" });
await desktop.page.waitForTimeout(800);
await apply(desktop.page, { op: "moveDocument", folderId: scratch.createdId });
await openDocs(laptop.page);
await folderRow(laptop.page, "Scratch").locator(".text-btn", { hasText: "Delete" }).click();
await folderRow(laptop.page, "Scratch")
  .waitFor({ state: "detached", timeout: 5000 })
  .catch(() => {});
check("laptop synced the Scratch delete", await syncNow(laptop));
await desktop.page.locator(".drive-btn").click();
await desktop.page.getByRole("button", { name: "Sync now" }).click();
const notice = desktop.page.locator(".drive-dialog .docs-error");
await notice.waitFor({ timeout: 20000 }).catch(() => {});
const text = (await notice.textContent().catch(() => "")) ?? "";
check(
  "desktop: says Scratch was deleted in Drive",
  text.includes("The folder “Scratch” was deleted in Google Drive"),
  text,
);
check(
  "…and that Sketch was kept, at the top level",
  /“Sketch” was only on this device, so it was kept and moved to the top level/.test(text),
);
SHOTS && (await desktop.page.screenshot({ path: `${SHOTS}/drive-folders-rescue.png` }));
await desktop.page.keyboard.press("Escape");
check("the Drive button asks for attention", (await desktop.page.locator(".drive-btn--attention").count()) === 1);
await desktop.page.locator(".drive-btn").click();
await desktop.page.getByRole("button", { name: "Show documents" }).click();
await desktop.page.locator(".docs-dialog .docs-list").first().waitFor();
await desktop.page.waitForTimeout(300);
check("desktop: Scratch is gone", (await folderRow(desktop.page, "Scratch").count()) === 0);
check("desktop: Sketch is at the top level", (await indent(row(desktop.page, "Sketch"))) === 0);
await desktop.page.keyboard.press("Escape");
await desktop.page.locator(".drive-btn").click();
await desktop.page.getByRole("button", { name: "Dismiss" }).click();
await desktop.page.keyboard.press("Escape");
check("Dismiss clears the badge", (await desktop.page.locator(".drive-btn--attention").count()) === 0);

// --- A folder's delete dialog with Drive on; Remove from this device ---------
// Shelf holds Spare (in Drive) and Loose (made with uploads off: only here).
const shelf = await apply(laptop.page, { op: "createFolder", name: "Shelf" });
await apply(laptop.page, { op: "newDocument", name: "Spare" });
await apply(laptop.page, { op: "addPrimitive", kind: "box" });
await laptop.page.waitForTimeout(800);
await apply(laptop.page, { op: "moveDocument", folderId: shelf.createdId });
check("laptop synced Spare", await syncNow(laptop));
await laptop.page.locator(".drive-btn").click();
await laptop.page.locator(".drive-toggle input").uncheck();
await laptop.page.keyboard.press("Escape");
await apply(laptop.page, { op: "newDocument", name: "Loose" });
await apply(laptop.page, { op: "addPrimitive", kind: "box" });
await laptop.page.waitForTimeout(800);
await apply(laptop.page, { op: "moveDocument", folderId: shelf.createdId });
await apply(laptop.page, { op: "newDocument", name: "Elsewhere" }); // the open document is outside Shelf
await laptop.page.waitForTimeout(800);
await openDocs(laptop.page);
await expand(laptop.page, "Shelf");
await folderRow(laptop.page, "Shelf").locator(".text-btn", { hasText: "Delete" }).click();
const del = laptop.page.locator(".delete-dialog");
await del.waitFor({ timeout: 5000 }).catch(() => {});
check(
  "folder delete says what Drive does, and what isn't in Drive",
  ((await del.locator(".delete-choice--danger").textContent()) ?? "").includes(
    "Also moves them to Google Drive's trash. 1 of them isn't in Google Drive and is deleted for good.",
  ),
);
SHOTS && (await laptop.page.screenshot({ path: `${SHOTS}/drive-folders-delete-dialog.png` }));
await laptop.page.keyboard.press("Escape");
await del.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
// Loose (only here): just Delete. Spare (in Drive): Remove from this device.
await row(laptop.page, "Loose")
  .locator(".text-btn", { hasText: /^Delete$/ })
  .click();
await del.waitFor({ timeout: 5000 }).catch(() => {});
check(
  "Loose, only here: just Delete, which can't be undone",
  (await del.locator(".delete-choice").count()) === 1 &&
    ((await del.locator(".delete-choice").textContent()) ?? "").includes("This can't be undone."),
);
await laptop.page.keyboard.press("Escape");
await del.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
await row(laptop.page, "Spare")
  .locator(".text-btn", { hasText: /^Delete$/ })
  .click();
await del.locator(".delete-choice", { hasText: "Remove from this device" }).click();
const cloudRow = (name) =>
  laptop.page.locator(".docs-dialog .docs-row.cloud-only", {
    has: laptop.page.locator(".docs-name-text", { hasText: new RegExp(`^${name}$`) }),
  });
await cloudRow("Spare")
  .waitFor({ timeout: 20000 })
  .catch(() => {});
check("Shelf is still there", (await folderRow(laptop.page, "Shelf").count()) === 1);
check("Spare is a Drive-only row now", (await cloudRow("Spare").count()) === 1);
check("…inside Shelf", (await indent(cloudRow("Spare"))) === 16);
check("Loose is still on this device, in Shelf", (await indent(row(laptop.page, "Loose"))) === 16);
SHOTS && (await laptop.page.screenshot({ path: `${SHOTS}/drive-folders-remove.png` }));
// Shelf's delete counts the Drive-only Spare it lists (Loose + Spare = 2).
await folderRow(laptop.page, "Shelf").locator(".text-btn", { hasText: "Delete" }).click();
await del.waitFor({ timeout: 5000 }).catch(() => {});
check(
  "a folder's delete counts its Drive-only documents too",
  ((await del.locator(".confirm-message").textContent()) ?? "").includes("It holds 2 documents."),
);
await laptop.page.keyboard.press("Escape");
await del.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
await cloudRow("Spare").locator(".text-btn", { hasText: "Sync and Open" }).click();
await laptop.page.locator(".docs-dialog").waitFor({ state: "detached", timeout: 20000 });
check("Sync and Open brings Spare back", (await laptop.page.locator(".doc-title").inputValue()) === "Spare");
check(
  "…into Shelf",
  (
    await laptop.page
      .locator(".doc-folder-path")
      .textContent()
      .catch(() => "")
  )?.includes("Shelf") ?? false,
);

// Offline (airplane mode): what needs Google Drive is greyed, with why;
// deleting what's only here still works.
await openDocs(laptop.page);
await expand(laptop.page, "Shelf");
await laptop.context.setOffline(true);
await row(laptop.page, "Spare")
  .locator(".text-btn", { hasText: /^Delete$/ })
  .click();
await del.waitFor({ timeout: 5000 }).catch(() => {});
check(
  "offline: Remove and Delete everywhere are greyed, saying why",
  (await del.locator(".delete-choice:disabled").count()) === 2 &&
    ((await del.textContent()) ?? "").includes("Needs a connection to check Google Drive has your latest copy."),
);
SHOTS && (await laptop.page.screenshot({ path: `${SHOTS}/drive-folders-offline.png` }));
await laptop.page.keyboard.press("Escape");
await del.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
await row(laptop.page, "Loose")
  .locator(".text-btn", { hasText: /^Delete$/ })
  .click();
await del.waitFor({ timeout: 5000 }).catch(() => {});
check(
  "offline: a document only here can still be deleted",
  (await del.locator(".delete-choice:disabled").count()) === 0,
);
await laptop.page.keyboard.press("Escape");
await del.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
await laptop.context.setOffline(false);
// Back online, but Google Drive can't be reached mid-action (the browser
// still says online): a plain message, and the document is still here.
// Sync retries as soon as the connection is back; the choices come back with it.
check("back online: sync recovers", await driveState(laptop.page, "ok"));
await row(laptop.page, "Spare")
  .locator(".text-btn", { hasText: /^Delete$/ })
  .click();
await del.waitFor({ timeout: 5000 }).catch(() => {});
check("back online: the choices are back", (await del.locator(".delete-choice:disabled").count()) === 0);
await laptop.page.route("**/mock-drive/**", (r) => r.abort());
await del.locator(".delete-choice", { hasText: "Remove from this device" }).click();
const err = laptop.page.locator(".docs-dialog .docs-error");
await err.waitFor({ timeout: 10000 }).catch(() => {});
SHOTS && (await laptop.page.screenshot({ path: `${SHOTS}/drive-folders-midway.png` }));
check(
  "Drive unreachable midway: a plain message, nothing removed",
  ((await err.textContent().catch(() => "")) ?? "").includes(
    "Couldn't reach Google Drive, so nothing was removed. Try again in a moment.",
  ) && (await row(laptop.page, "Spare").count()) === 1,
  (await err.textContent().catch(() => "")) ?? "",
);
await laptop.page.unroute("**/mock-drive/**");

await browser.close();
done();
