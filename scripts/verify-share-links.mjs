// @needs api  (read by verify-all.mjs: see scripts/README.md)
// Public read-only share links, end to end, against the MOCK Google
// (docs/SHARING-PLAN.md):
//   owner connects Drive → shares a part → an anonymous visitor opens the link
//   read-only, their own documents untouched → Copy to my workspace → owner
//   shares an assembly (its part comes along) → owner updates and stops a link
//   → the stopped link says so.
//
// Needs BOTH dev servers:
//   npm run dev:api        # Pages Functions + mock Google/Drive on :8788
//   npm run dev            # the app; proxies /api to :8788
//   node scripts/verify-share-links.mjs
import { spawnSync } from "node:child_process";
import { chromium } from "playwright";
import { DEFAULT_URL, checker, pathPixels } from "./lib/harness.mjs";

const URL = DEFAULT_URL;
const EMAIL = `share-${Date.now()}@example.com`;
const { check, done } = checker();
/** SHOTS=<dir> also saves screenshots of the dialog and the viewer. */
const SHOTS = process.env.SHOTS;
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : Promise.resolve());

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

async function person(label, path = "") {
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  // Every text the build progress card showed, in order (it can come and go
  // between polls, so it's watched from inside the page).
  await context.addInitScript(() => {
    window.__progressSeen = [];
    new MutationObserver(() => {
      const card = document.querySelector(".build-progress");
      if (!card) return;
      const text = card.innerText.replace(/\s+/g, " ").trim();
      if (window.__progressSeen.at(-1) !== text) window.__progressSeen.push(text);
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log(`[${label} pageerror] ${e.message}`));
  const who = { label, context, page, partBuilds: 0 };
  page.on("console", (m) => {
    if (/built a part in its own worker/.test(m.text())) who.partBuilds++;
  });
  await page.goto(new globalThis.URL(path, URL).toString(), { waitUntil: "domcontentloaded" });
  return who;
}

async function ready(page) {
  await page.waitForFunction(() => window.__openpoly, null, { timeout: 30000 });
  await waitIdle(page);
}

async function waitIdle(page) {
  let run = 0;
  for (let i = 0; i < 200; i++) {
    const s = (await page.locator(".status, .drive-btn").first().getAttribute("title")) ?? "";
    const t =
      (await page
        .locator(".status")
        .textContent()
        .catch(() => "")) ?? "";
    run = /up to date|error|fail/i.test(s + t) || !(await page.locator(".status-spinner").count()) ? run + 1 : 0;
    if (run >= 3) return;
    await page.waitForTimeout(250);
  }
}

const apply = (page, op) => page.evaluate((x) => window.__openpoly.apply(x), op);
const featureCount = async (page) =>
  (await page.evaluate(() => window.__openpoly.read({ read: "document" }))).features.length;
const title = (page) => page.locator(".doc-title").inputValue();
async function rename(page, name) {
  await page.locator(".doc-title").fill(name);
  await page.locator(".doc-title").press("Enter");
}

/** Share… → Create link (or Update), resolving the link. */
async function shareLink(page, button = "Create link") {
  await page.locator(".share-btn").click();
  await page.getByRole("button", { name: button }).click();
  const input = page.getByLabel("Share link");
  await input.waitFor({ timeout: 15000 });
  return input.inputValue();
}

// --- owner: connect Drive, share a part --------------------------------------
const owner = await person("owner");
await ready(owner.page);
check(
  "Share… shows before Drive is connected (it offers Connect)",
  (await owner.page.locator(".share-btn").count()) === 1,
);
await rename(owner.page, "Plate");
await apply(owner.page, { op: "addPrimitive", kind: "cylinder" });
await waitIdle(owner.page);
const ownerFeatures = await featureCount(owner.page);

await owner.page.locator(".share-btn").click();
const [popup] = await Promise.all([
  owner.context.waitForEvent("page"),
  owner.page.getByRole("button", { name: "Connect Google Drive" }).click(),
]);
await popup.waitForLoadState("domcontentloaded");
await popup.locator("#mock-email").fill(EMAIL);
await popup.locator("#mock-allow").click();
await popup.waitForEvent("close", { timeout: 10000 }).catch(() => {});
await owner.page.getByRole("button", { name: "Create link" }).click();
const input = owner.page.getByLabel("Share link");
await input.waitFor({ timeout: 15000 });
const link = await input.inputValue();
await shot(owner.page, "share-dialog");
check("Create link gives a /view/<12 chars> link", /\/view\/[A-Za-z0-9_-]{12}$/.test(link), link);
const thumb = await owner.page.evaluate(
  async (id) => (await (await fetch(`/api/view/${id}`)).json()).thumbnail ?? "",
  link.split("/view/")[1],
);
check(
  "the bundle carries a JPEG preview picture of the view",
  thumb.startsWith("data:image/jpeg;base64,"),
  thumb.length,
);
if (SHOTS && thumb) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${SHOTS}/preview-card.jpg`, Buffer.from(thumb.split(",")[1], "base64"));
}
await owner.page.keyboard.press("Escape");

// --- visitor: has their own document, then opens the link --------------------
const visitor = await person("visitor");
await ready(visitor.page);
await rename(visitor.page, "Mine");
await visitor.page.waitForTimeout(1200); // autosave
const visitorActive = await visitor.page.evaluate(() => localStorage.getItem("openpoly.activeDocId"));

await visitor.page.goto(link, { waitUntil: "domcontentloaded" });
await visitor.page.locator(".view-only-badge").waitFor({ timeout: 20000 });
await ready(visitor.page);
await shot(visitor.page, "viewer-part");
check("the viewer shows the shared part's name", (await title(visitor.page)) === "Plate");
check("…all of its features", (await featureCount(visitor.page)) === ownerFeatures);
check("…with the title read-only", await visitor.page.locator(".doc-title").evaluate((el) => el.readOnly));
check("…no modelling toolbar", (await visitor.page.locator(".model-toolbar").count()) === 0);
check("…no New/Open, undo or Drive", (await visitor.page.locator(".docs-btn, .newdoc-btn, .drive-btn").count()) === 0);
check(
  "viewing didn't move the visitor's own active document",
  (await visitor.page.evaluate(() => localStorage.getItem("openpoly.activeDocId"))) === visitorActive,
);

// --- the viewer refuses edits, and says so once -------------------------------
const hint = visitor.page.locator(".view-only-hint");
check("no view-only hint just for opening the link", (await hint.count()) === 0);
check(
  "…no delete, reorder, suppress, import or ＋ Variable in the sidebar",
  (await visitor.page
    .locator(
      '.tree-row button[title="Delete"], .tree-row button[title^="Move"], .solid-row button[title="Delete"], .var-add',
    )
    .count()) === 0 && (await visitor.page.getByRole("button", { name: /Import/ }).count()) === 0,
);
// It opens framed as Home (H) frames it: pressing H then changes nothing on
// screen, and raises no hint (H only changes the view).
const canvas = visitor.page.locator(".viewport canvas").first();
await visitor.page.mouse.move(2, 2);
await visitor.page.waitForTimeout(1500); // the opening fit's camera move
const homeBefore = await canvas.screenshot();
await visitor.page.keyboard.press("h");
await visitor.page.waitForTimeout(1500);
const homeAfter = await canvas.screenshot();
check("the link opens on the Home view (H changes nothing)", homeBefore.equals(homeAfter));
check("H raises no View only hint", (await hint.count()) === 0);
await canvas.click({ position: { x: 40, y: 40 } });
await visitor.page.keyboard.press("e"); // Extrude
await hint.waitFor({ timeout: 5000 }).catch(() => {});
check("an editing shortcut shows the hint", await hint.isVisible());
await hint.getByRole("button", { name: "Dismiss" }).click();
check("…which Dismiss puts away", (await hint.count()) === 0);
await visitor.page.keyboard.press("ControlOrMeta+z");
check("a quick second try doesn't repeat it", (await hint.count()) === 0);
await visitor.page.waitForTimeout(4200);
await visitor.page.locator(".tree-row").filter({ hasText: "Cylinder" }).dblclick();
await visitor.page
  .locator(".dialog-view-only")
  .waitFor({ timeout: 5000 })
  .catch(() => {});
check(
  "double-clicking a primitive opens its parameters as a view",
  await visitor.page.locator(".dialog-view-only").isVisible(),
);
const param = visitor.page.locator(".dialog-view-only-body input").first();
const before = await param.inputValue();
await param.click({ force: true });
await visitor.page.keyboard.type("999");
check(
  "…whose fields don't take typing",
  (await param.inputValue()) === before,
  `${before} → ${await param.inputValue()}`,
);
await visitor.page.getByRole("button", { name: "Close" }).click();
check("…and the model is unchanged", (await featureCount(visitor.page)) === ownerFeatures);
const eye = visitor.page.locator(".solid-row").first().locator('button[title="Hide"]');
await eye.click();
check(
  "hiding a part still works",
  await visitor.page
    .locator(".solid-row")
    .first()
    .evaluate((el) => el.classList.contains("dim")),
);
await shot(visitor.page, "viewer-hint");

// --- Copy to my workspace -----------------------------------------------------
await visitor.page.locator(".doc-actions").getByRole("link", { name: "Copy to my workspace" }).click();
await visitor.page.waitForURL((u) => !u.pathname.startsWith("/view/") && !u.search.includes("copyShare"), {
  timeout: 20000,
});
await ready(visitor.page);
check(
  "the copy opens, editable",
  (await title(visitor.page)) === "Plate" && !(await visitor.page.locator(".view-only-badge").count()),
);
check("…with the same features", (await featureCount(visitor.page)) === ownerFeatures);
await visitor.page
  .locator(".fork-status-btn", { hasText: "Up to date" })
  .waitFor({ timeout: 15000 })
  .catch(() => {});
check(
  "…and says it's a copy of a shared document, up to date",
  /Copy of a shared document[\s\S]*Up to date/.test(
    (await visitor.page
      .locator(".fork-status-btn")
      .innerText()
      .catch(() => "")) ?? "",
  ),
);
await visitor.page.locator(".docs-btn").click();
await visitor.page.locator(".docs-name-text").first().waitFor({ timeout: 10000 });
const names = await visitor.page.locator(".docs-name-text").allTextContents();
check("…beside the visitor's own document", names.includes("Mine") && names.includes("Plate"), names.join(" | "));
await visitor.page.keyboard.press("Escape");

// --- owner: share an assembly; its part travels with it -----------------------
const partId = await owner.page.evaluate(() => localStorage.getItem("openpoly.activeDocId"));
await apply(owner.page, { op: "newDocument", kind: "assembly", name: "Rig" });
await waitIdle(owner.page);
const inserted = await apply(owner.page, { op: "insertInstance", documentId: partId });
check("an instance of the part is placed", inserted.ok, JSON.stringify(inserted));
await owner.page.waitForTimeout(1200);
// Two more, each turning on the first: mates the viewer's ▶ Animate can play.
await apply(owner.page, { op: "insertInstance", documentId: partId, position: [0, 0, 40] });
await apply(owner.page, { op: "insertInstance", documentId: partId, position: [0, 0, 80] });
await owner.page.waitForTimeout(1200);
{
  const s = await owner.page.evaluate(() => window.__openpoly.read({ read: "sceneSummary" }));
  // The part has two bodies, so each insert placed two: the same body twice.
  const first = s.instances[0];
  const [second, third] = s.instances.filter((i) => i.part === first.part && i.id !== first.id);
  const faces = s.parts.find((p) => p.key === first.part).faces;
  const top = faces.find((f) => /(\/top|\/\+z)$/.test(f));
  const bottom = faces.find((f) => /(\/bottom|\/-z)$/.test(f));
  await apply(owner.page, { op: "groundInstance", instanceId: first.id });
  const spin = (name, on) =>
    apply(owner.page, {
      op: "addMate",
      type: "revolute",
      name,
      a: { instanceId: first.id, face: top },
      b: { instanceId: on.id, face: bottom },
    });
  const mated = [await spin("Spin", second), await spin("Spin 2", third)];
  check(
    "…and two more turning on it",
    mated.every((m) => m.ok),
    JSON.stringify(mated) + " " + JSON.stringify(faces),
  );
  const path = await apply(owner.page, {
    op: "addPath",
    name: "Way up",
    waypoints: [
      { instanceId: first.id, face: top },
      { instanceId: third.id, face: top },
    ],
  });
  check("…and a path through them", path.ok, JSON.stringify(path));
  const keys = [
    { t: 0, value: 0 },
    { t: 4, value: 360 },
  ];
  const motion = await apply(owner.page, {
    op: "addMotion",
    name: "Turn",
    seconds: 4,
    mode: "loop",
    tracks: [{ mateId: mated[0].createdId, dof: "rz", keys }],
  });
  check("…and a motion", motion.ok, JSON.stringify(motion));
  await owner.page.waitForTimeout(1200);
}
const asmLink = await shareLink(owner.page);
await owner.page.keyboard.press("Escape");

const third = await person("third", asmLink);
await third.page.locator(".view-only-badge").waitFor({ timeout: 20000 });
await ready(third.page);
// Each part builds in a worker of its own (kernel/partBuilds.ts), which can
// land just after the status chip settles: give the card time to clear.
await third.page
  .waitForFunction(() => !document.querySelector(".build-progress"), null, { timeout: 20000 })
  .catch(() => {});
await shot(third.page, "viewer-assembly");
const asmProgress = await third.page.evaluate(() => window.__progressSeen);
console.log("  assembly progress:", JSON.stringify(asmProgress));
check(
  "the assembly's progress card, if it showed, named a part and is gone now",
  asmProgress.every((t) => /Loading part|Placing parts|Opening/.test(t)) &&
    (await third.page.locator(".build-progress").count()) === 0,
);
check("the assembly opens in the viewer", (await title(third.page)) === "Rig");
check("…from the meshes in the link: no part is built", third.partBuilds === 0, `${third.partBuilds} part builds`);
const rows = await third.page.locator(".asm-row, [class*='asm-'] .row-name, .asm-instance").count();
const warn = await third.page.getByText("⚠").count();
check("…its instance resolves (no missing-part warning)", warn === 0, `rows=${rows} warnings=${warn}`);
{
  await third.page.reload({ waitUntil: "domcontentloaded" });
  await ready(third.page);
  await third.page.waitForTimeout(1500);
  check(
    "reloading the link builds no part either",
    third.partBuilds === 0 && (await title(third.page)) === "Rig" && (await third.page.getByText("⚠").count()) === 0,
    `${third.partBuilds} part builds`,
  );
}
check(
  "…no hint on load (nothing tried to edit while it solved)",
  (await third.page.locator(".view-only-hint").count()) === 0,
);
check(
  "…no ＋ Insert, ＋ Mate, ＋ Relation, ground, duplicate or remove",
  (await third.page.locator(".asm-new-mate, .asm-new-relation, .asm-ground, .asm-duplicate-btn").count()) === 0 &&
    (await third.page.getByRole("button", { name: /Insert/ }).count()) === 0 &&
    (await third.page.locator('button[title="Remove from the assembly"]').count()) === 0,
);
await third.page.locator(".asm-row").first().locator('button[title="Hide"]').click();
check(
  "…hiding an instance still works",
  await third.page
    .locator(".asm-row")
    .first()
    .evaluate((el) => el.classList.contains("dim")),
);
check("…without the hint", (await third.page.locator(".view-only-hint").count()) === 0);
check("a shared assembly's paths start hidden", (await pathPixels(third.page)) === 0);
await third.page.locator('.asm-path-row button[title="Show"]').click();
await third.page.waitForTimeout(400);
check("…and the eye shows one", (await pathPixels(third.page)) > 0);
check("…with no hint", (await third.page.locator(".view-only-hint").count()) === 0);
// ▶ Animate: at the view's top (no toolbar in a viewer); a click plays the
// motion, and its chevron lists that, the mates all together, and each.
const launch = third.page.locator(".asm-launcher-btn");
check("▶ Animate shows in the viewer", await launch.isVisible());
{
  const btn = await launch.boundingBox();
  const view = await third.page.locator(".viewport").boundingBox();
  check("…at the view's top left", btn.y - view.y <= 16 && btn.x - view.x <= 16, JSON.stringify([btn, view]));
}
await launch.click();
await third.page.locator(".asm-motion .asm-animate-pause").waitFor({ timeout: 10000 });
check("…one click plays the motion, folded", (await third.page.locator(".asm-motion.collapsed").count()) === 1);
await shot(third.page, "viewer-motion");
await third.page.locator(".asm-motion .asm-animate-fold").click();
check(
  "…which unfolds to its timeline, with nothing to edit",
  (await third.page.locator(".asm-motion-lane").first().isVisible()) &&
    (await third.page.locator(".asm-motion-add, .asm-motion-add-key, .asm-motion-show-paths").count()) === 0 &&
    (await third.page.locator(".view-only-hint").count()) === 0,
);
await shot(third.page, "viewer-motion-open");
await third.page.locator(".asm-motion .asm-animate-close").click();
await third.page.locator(".asm-launcher-more").click();
await third.page.locator(".asm-launcher-list button", { hasText: "All mates" }).click();
await third.page.locator(".asm-animate-all .asm-animate-pause").waitFor({ timeout: 10000 });
check(
  "…its list plays the mates all together",
  (await third.page.locator(".asm-animate-all-list li").count()) === 2 &&
    (await third.page.locator(".view-only-hint").count()) === 0,
);
await shot(third.page, "viewer-animating-all");
await third.page.locator(".asm-animate-all .asm-animate-close").click();
await third.page.locator(".asm-launcher-more").click();
await third.page.locator(".asm-launcher-list li button", { hasText: "Spin" }).first().click();
await third.page.locator(".asm-animate-pause").waitFor({ timeout: 10000 });
check(
  "…or one of them",
  (await third.page.locator(".asm-animate .ed-title").textContent()) === "Animate Spin" &&
    (await third.page.locator(".view-only-hint").count()) === 0,
);
await shot(third.page, "viewer-animating");
await third.page.locator(".asm-animate-close").click();
// Selecting it opens the Move panel, titled by the instance; its Open part ↗
// goes to the part, and back.
const row = third.page.locator(".asm-row").first();
// Its name field (read-only in a viewer): a click there selects the row.
await row.locator(".solid-name").click();
await third.page.locator(".asm-move-open").waitFor({ timeout: 10000 });
const instName = await row.locator(".solid-name").inputValue();
// The view's own title, the one DraggableDialog puts above the panel's body.
const moveTitle = await third.page.locator(".asm-move.dialog-view-only > .ed-title").textContent();
check("…the Move panel is titled by the instance", !!instName && moveTitle === instName, `${moveTitle} vs ${instName}`);
check(
  "…without the controls that would move it",
  (await third.page.locator(".asm-move .ed-modes").count()) === 0 &&
    (await third.page
      .locator(".asm-move")
      .getByText(/Drag the gizmo|Unground/)
      .count()) === 0,
);
check(
  "…its Open part ↗ says it's to view the part",
  /to view it/.test((await third.page.locator(".asm-move-open").getAttribute("title")) ?? ""),
);
await third.page.locator(".asm-move-open").click();
const openedPart = await third.page
  .waitForFunction(() => document.querySelector(".doc-title")?.value === "Plate", null, { timeout: 10000 })
  .then(() => true)
  .catch(() => false);
check("…Open part ↗ opens its part document", openedPart, await title(third.page));
if (openedPart) {
  await third.page.locator(".back-to-assembly").click();
  const back = await third.page
    .waitForFunction(() => document.querySelector(".doc-title")?.value === "Rig", null, { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  check("…and Back to assembly returns", back, await title(third.page));
  if (back) {
    await third.page.locator(".asm-move-open").waitFor({ timeout: 10000 });
    await third.page.locator(".asm-move").getByRole("button", { name: "Close", exact: true }).click();
    check("…and the Move panel's Close closes it", (await third.page.locator(".asm-move").count()) === 0);
  }
}
// Done with it: with no GPU every open page draws its 3D view on the CPU.
await third.context.close();

// --- owner: update, then stop the part's link ---------------------------------
await owner.page.locator(".docs-btn").click();
await owner.page
  .locator(".docs-row")
  .filter({ has: owner.page.locator(".docs-name-text", { hasText: /^Plate$/ }) })
  .getByRole("button", { name: "Open", exact: true })
  .click();
await owner.page.waitForFunction(() => document.querySelector(".doc-title")?.value === "Plate");
// Someone is looking at the link while the owner works on it.
const watcher = await person("watcher", link);
await watcher.page.locator(".view-only-badge").waitFor({ timeout: 20000 });
await ready(watcher.page);
// Reopening the document saves it again, unedited: nothing to update yet.
await owner.page.reload({ waitUntil: "domcontentloaded" });
await ready(owner.page);
await owner.page.waitForTimeout(1200);
await owner.page.locator(".share-btn").click();
const updateBtn = owner.page.getByRole("button", { name: "Update shared version" });
await updateBtn.waitFor({ timeout: 10000 });
check("Update is disabled while nothing has changed, even after a reload", await updateBtn.isDisabled());
await shot(owner.page, "share-up-to-date");
await owner.page.keyboard.press("Escape");
// Its public access removed in Drive: the link reads as gone, and Update repairs it.
const versionUrl = (u) => u.pathname.startsWith("/api/view/") && u.search.includes("version");
await owner.page.route(versionUrl, (r) => r.fulfill({ status: 404, json: { error: "gone" } }));
await owner.page.locator(".share-btn").click();
await owner.page.getByText("Viewers can't open this link right now").waitFor({ timeout: 10000 });
check("a link that stopped working can be repaired with Update", await updateBtn.isEnabled());
await owner.page.unroute(versionUrl);
await updateBtn.click();
await owner.page.getByText("It's up to date").waitFor({ timeout: 15000 });
await owner.page.keyboard.press("Escape");
await apply(owner.page, { op: "addPrimitive", kind: "sphere" });
// …and a change the visitor's copy will also make, differently.
const cyl = (await owner.page.evaluate(() => window.__openpoly.read({ read: "document" }))).features.find(
  (f) => f.kind === "cylinder",
);
const cylParam = Object.keys(cyl.params)[0];
await apply(owner.page, { op: "setParam", featureId: cyl.id, name: cylParam, value: "33" });
await owner.page.waitForTimeout(1200);
await owner.page.locator(".share-btn").click();
await owner.page.getByText("You've changed it since").waitFor({ timeout: 10000 });
check("the dialog notices edits since sharing", true);
await updateBtn.click();
await owner.page.getByLabel("Share link").waitFor();
check("…and is disabled again once updated", await updateBtn.isDisabled());
check("updating keeps the same link", (await owner.page.getByLabel("Share link").inputValue()) === link);

const fresh = await person("fresh", link);
await fresh.page.locator(".view-only-badge").waitFor({ timeout: 20000 });
await ready(fresh.page);
const updatedOwner = await featureCount(owner.page);
const seenFresh = await featureCount(fresh.page);
check(
  "a new visitor sees the update",
  seenFresh === updatedOwner && updatedOwner === ownerFeatures + 1,
  `owner ${ownerFeatures}→${updatedOwner}, visitor ${seenFresh}`,
);

// A first-time visitor (this browser never used Open Poly) copies it: the app
// opens on the copy with no "New in Open Poly" list, which would be every
// entry ever written.
await fresh.page.locator(".doc-actions").getByRole("link", { name: "Copy to my workspace" }).click();
await fresh.page.waitForURL((u) => !u.pathname.startsWith("/view/") && !u.search.includes("copyShare"), {
  timeout: 20000,
});
await ready(fresh.page);
check("a first-time visitor's copy opens", (await title(fresh.page)) === "Plate");
check("…without the What's new banner", (await fresh.page.locator(".whats-new-banner").count()) === 0);

// --- the visitor's copy takes in the owner's update ---------------------------
const readDoc = (page) => page.evaluate(() => window.__openpoly.read({ read: "document" }));
const cylValue = async (page) => (await readDoc(page)).features.find((f) => f.id === cyl.id).params[cylParam];
// The visitor's own edits to their copy: a box, and the cylinder changed
// the other way.
await apply(visitor.page, { op: "addPrimitive", kind: "box", name: "My box" });
await apply(visitor.page, { op: "setParam", featureId: cyl.id, name: cylParam, value: "44" });
await visitor.page.waitForTimeout(1500); // autosave
await visitor.page.reload({ waitUntil: "domcontentloaded" });
await ready(visitor.page);
const banner = visitor.page.locator(".share-update-banner");
await banner.filter({ hasText: "shared a new version" }).waitFor({ timeout: 15000 });
check("the copy offers the owner's new version", true);
await banner.getByRole("button", { name: "Review update" }).click();
const review = visitor.page.locator(".share-update-dialog");
await review.getByText("Changed by both").waitFor({ timeout: 15000 });
const reviewText = await review.innerText();
check("…the review lists the owner's changes", /The owner[\s\S]*Added Sphere/i.test(reviewText), reviewText);
check("…and the visitor's", /You[\s\S]*Added My box/i.test(reviewText));
const conflictRow = review.locator(".update-conflict").filter({ hasText: "Cylinder" });
check("…and asks about the cylinder both changed", (await conflictRow.count()) === 1);
await review
  .getByText("Checking that the result builds")
  .waitFor({ state: "detached", timeout: 60000 })
  .catch(() => {});
check(
  "…checks the result builds, and finds nothing broken",
  (await review.getByText("Checking that the result builds").count()) === 0 &&
    (await review.locator(".update-breaks").count()) === 0,
);
await shot(visitor.page, "update-review");
await conflictRow.getByRole("radio", { name: "Owner's" }).click();
await review.getByRole("button", { name: "Update my copy" }).click();
await banner.filter({ hasText: "is updated to" }).waitFor({ timeout: 15000 });
await visitor.page.waitForTimeout(800);
const merged = await readDoc(visitor.page);
check(
  "the update merges both sides' steps",
  merged.features.length === ownerFeatures + 2 && merged.features.some((f) => f.name === "My box"),
  merged.features.map((f) => f.name).join(", "),
);
check("…with the owner's cylinder, as chosen", (await cylValue(visitor.page)) === "33");
await banner.getByRole("button", { name: "Undo" }).click();
for (let i = 0; i < 60 && (await featureCount(visitor.page)) !== ownerFeatures + 1; i++) {
  await visitor.page.waitForTimeout(1000);
}
check(
  "Undo puts the copy back",
  (await featureCount(visitor.page)) === ownerFeatures + 1 && (await cylValue(visitor.page)) === "44",
);
// Undo declined that version: not announced again, and the status line
// says it was skipped; its menu can still review it.
const forkBtn = visitor.page.locator(".fork-status-btn");
await visitor.page.reload({ waitUntil: "domcontentloaded" });
await ready(visitor.page);
await forkBtn
  .filter({ hasText: "Update skipped" })
  .waitFor({ timeout: 15000 })
  .catch(() => {});
check("after Undo, the status line says the update was skipped", /Update skipped/.test(await forkBtn.innerText()));
check("…and nothing is announced", (await banner.filter({ hasText: "shared a new version" }).count()) === 0);
await forkBtn.click();
await shot(visitor.page, "fork-menu");
await visitor.page.getByRole("button", { name: "Review it anyway" }).click();
await review.getByText("Changed by both").waitFor({ timeout: 15000 });
await review.getByRole("button", { name: "Update my copy" }).click(); // keeping the visitor's cylinder
await banner.filter({ hasText: "is updated to" }).waitFor({ timeout: 15000 });
await visitor.page.waitForTimeout(800);
check(
  "reviewing it anyway, then updating, keeping the visitor's cylinder",
  (await featureCount(visitor.page)) === ownerFeatures + 2 && (await cylValue(visitor.page)) === "44",
);
await visitor.page.reload({ waitUntil: "domcontentloaded" });
await ready(visitor.page);
await forkBtn
  .filter({ hasText: "Up to date" })
  .waitFor({ timeout: 15000 })
  .catch(() => {});
check("…after which it's up to date", /Up to date/.test(await forkBtn.innerText()));
check("…and nothing is announced", (await banner.filter({ hasText: "shared a new version" }).count()) === 0);

// The watcher's page, opened before the update, says there's a newer one
// (asked when the tab comes back into view, after a while).
await watcher.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await watcher.page
  .locator(".share-update-banner", { hasText: "The owner has updated this document" })
  .waitFor({ timeout: 15000 })
  .catch(() => {});
check(
  "a viewer opened before the update is told to reload",
  (await watcher.page.locator(".share-update-banner", { hasText: "updated this document" }).count()) === 1,
);
await watcher.page.getByRole("button", { name: "Reload to see it" }).click();
await watcher.page.locator(".view-only-badge").waitFor({ timeout: 20000 });
await ready(watcher.page);
check("…and the reload shows it", (await featureCount(watcher.page)) === ownerFeatures + 1);
await watcher.context.close();

// Copying the link again: there's a copy already.
await visitor.page.goto(new globalThis.URL(`/?copyShare=${link.split("/view/")[1]}`, URL).toString());
await visitor.page.getByRole("heading", { name: "You already have a copy" }).waitFor({ timeout: 15000 });
check("copying again says there's a copy already", true);
await visitor.page.getByRole("button", { name: "Open my copy" }).click();
await ready(visitor.page);
check("…and Open my copy opens it", (await title(visitor.page)) === "Plate");
// Stop following: the copy is just the visitor's own.
await forkBtn.click();
await visitor.page.getByRole("button", { name: "Stop following…" }).click();
await visitor.page.getByRole("button", { name: "Stop following", exact: true }).click();
await forkBtn.waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
check("Stop following removes the status line", (await forkBtn.count()) === 0);
await visitor.page.reload({ waitUntil: "domcontentloaded" });
await ready(visitor.page);
await visitor.page.waitForTimeout(1500);
check("…for good", (await forkBtn.count()) === 0 && (await featureCount(visitor.page)) === ownerFeatures + 2);
await fresh.page.goto(new globalThis.URL(`/?copyShare=${link.split("/view/")[1]}`, URL).toString());
await fresh.page.getByRole("button", { name: "Make another copy" }).click();
await ready(fresh.page);
check("Make another copy numbers its name", (await title(fresh.page)) === "Plate 2", await title(fresh.page));
check(
  "…and says why",
  (await fresh.page.locator(".share-update-banner").innerText()).includes("already had a document named “Plate”"),
);

await owner.page.getByRole("button", { name: "Stop sharing" }).click();
await owner.page.getByRole("button", { name: "Create link" }).waitFor({ timeout: 10000 });
check("Stop sharing returns the dialog to Create link", true);

const late = await person("late", link);
await late.page.getByRole("heading", { name: "This link no longer works" }).waitFor({ timeout: 15000 });
check("a stopped link says it no longer works", true);

// The visitors are done. Close their pages: with no GPU here every open page
// draws its 3D view on the CPU each frame, and five at once starve the next.
for (const p of [visitor, fresh, late]) await p.context.close();

// --- feature dialogs open as views of the feature ------------------------------
await owner.page.keyboard.press("Escape"); // the Share dialog, left open by Stop sharing
await apply(owner.page, { op: "newDocument", name: "Bracket" });
await waitIdle(owner.page);
const box = await apply(owner.page, { op: "addPrimitive", kind: "box", name: "Base" });
await apply(owner.page, { op: "addPlane", base: { datum: "top" }, offset: "20", name: "Lid plane" });
await apply(owner.page, { op: "addMirror", targetId: box.createdId, plane: { datum: "right" }, name: "Twin" });
await apply(owner.page, { op: "addGear", name: "Cog" });
await waitIdle(owner.page);
const bracketFeatures = await featureCount(owner.page);
await owner.page.waitForTimeout(1200);
const bracketLink = await shareLink(owner.page);
await owner.page.keyboard.press("Escape");

const inspector = await person("inspector", bracketLink);
await inspector.page.locator(".view-only-badge").waitFor({ timeout: 20000 });
await inspector.page
  .locator(".build-progress")
  .waitFor({ timeout: 5000 })
  .then(() => shot(inspector.page, "build-progress"))
  .catch(() => {});
await ready(inspector.page);
const partProgressSeen = await inspector.page.evaluate(() => window.__progressSeen);
console.log("  part progress:", JSON.stringify(partProgressSeen));
check(
  "a part's progress card, if it showed, named its steps and is gone now",
  partProgressSeen.every((t) => /Building step \d+ of \d+|Preparing the view|Opening the model/.test(t)) &&
    (await inspector.page.locator(".build-progress").count()) === 0,
);
const view = inspector.page.locator(".dialog-view-only");
for (const [name, title] of [
  ["Lid plane", "Plane"],
  ["Twin", "Mirror"],
  ["Cog", "Gear"],
  ["Base", "Box"],
]) {
  await inspector.page.locator(".tree-row").filter({ hasText: name }).dblclick();
  const opened = await view
    .waitFor({ timeout: 8000 })
    .then(() => true)
    .catch(() => false);
  const shownTitle = opened ? ((await view.locator(":scope > .ed-title").textContent()) ?? "") : "";
  check(
    `double-clicking “${name}” opens its dialog as a view titled ${title}`,
    opened && shownTitle.includes(title),
    shownTitle,
  );
  check(
    `…with only Close to press`,
    opened &&
      (await view.locator('button:visible:not([aria-expanded]):not([role="tab"])').allTextContents()).join("|") ===
        "Close",
    opened ? (await view.locator("button:visible").allTextContents()).join("|") : "",
  );
  if (name === "Twin") {
    await shot(inspector.page, "dialog-view");
    // A click in the viewport mustn't re-pick the dialog's inputs.
    await inspector.page
      .locator(".viewport canvas")
      .first()
      .click({ position: { x: 700, y: 450 } });
  }
  if (name === "Cog") {
    // Advanced is a disclosure: it only changes what the view shows, so it opens.
    const fields = await view.locator("input, select").count();
    await view.getByRole("button", { name: /Advanced/ }).click();
    check("…Gear's Advanced still opens in a view", (await view.locator("input, select").count()) > fields);
    await inspector.page.keyboard.press("Escape");
  } else await view.getByRole("button", { name: "Close" }).click();
  check(`…and ${name === "Cog" ? "Escape" : "Close"} closes it`, (await view.count()) === 0);
}
check("no hint from opening and closing four dialogs", (await inspector.page.locator(".view-only-hint").count()) === 0);
check("…and the model is unchanged", (await featureCount(inspector.page)) === bracketFeatures);

// --- managing links: the list, deleting a shared document, Stop all ------------
await inspector.context.close();
const linkRows = owner.page.locator(".shared-link-row");
async function openSharedLinks() {
  await owner.page.locator(".drive-btn").click();
  await owner.page.getByRole("button", { name: "Shared links…" }).click();
  await owner.page.locator(".shared-links-dialog").waitFor({ timeout: 10000 });
  await owner.page.locator(".shared-link-row, .shared-links-dialog .share-note").first().waitFor({ timeout: 10000 });
}
/** The link says it no longer works. A few tries: a deleted document's link
 *  stops just after the delete, not before it. */
async function deadLink(url) {
  for (let i = 0; i < 4; i++) {
    const p = await person("checker", url);
    const dead = await p.page
      .getByRole("heading", { name: "This link no longer works" })
      .waitFor({ timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    await p.context.close();
    if (dead) return true;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}
await openSharedLinks();
await shot(owner.page, "shared-links");
const listed = (await owner.page.locator(".shared-link-name").allTextContents()).sort();
check("Shared links lists the live links (not the stopped one)", listed.join("|") === "Bracket|Rig", listed.join("|"));
await owner.page.keyboard.press("Escape");

await owner.page.locator(".docs-btn").click();
const rigRow = owner.page.locator(".docs-dialog .docs-row:not(.docs-folder)", {
  has: owner.page.locator(".docs-name-text", { hasText: /^Rig$/ }),
});
await rigRow.waitFor({ timeout: 10000 });
check("the Documents dialog marks a shared document", (await rigRow.locator(".docs-shared").count()) === 1);
await rigRow.locator(".text-btn", { hasText: /^Delete$/ }).click();
const del = owner.page.locator(".delete-dialog");
await del.waitFor({ timeout: 5000 });
check(
  "deleting it warns that its link stops",
  ((await del.locator(".delete-dialog-warning").textContent()) ?? "").includes("public link"),
);
await del.locator(".delete-choice--danger").click();
await rigRow.waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
check("…and it's deleted", (await rigRow.count()) === 0);
check("…and its link no longer works", await deadLink(asmLink));
await owner.page.keyboard.press("Escape");

await openSharedLinks();
check(
  "Shared links now lists only Bracket",
  (await owner.page.locator(".shared-link-name").allTextContents()).join("|") === "Bracket",
);
await owner.page.keyboard.press("Escape");

// --- takedown: Open Poly blocks the owner's account -----------------------------
const admin = (...a) => {
  const r = spawnSync("node", ["scripts/share-admin.mjs", ...a, "--local"], { encoding: "utf8" });
  return r.stdout + r.stderr;
};
const looked = admin("lookup", bracketLink);
check("share-admin finds the link's owner and email", looked.includes(EMAIL), looked);
check("…blocks them", /blocked\s+yes/.test(admin("block", bracketLink, "--reason", "test")));
// A view the server cached just before still serves for up to its minute.
async function viewerHeading(url, re) {
  for (let i = 0; i < 16; i++) {
    const p = await person("checker", url);
    const h = await p.page
      .getByRole("heading", { name: re })
      .waitFor({ timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    await p.context.close();
    if (h) return true;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return false;
}
check("a blocked owner's link says it has been disabled", await viewerHeading(bracketLink, /has been disabled/));
// Straight from an edit, before autosave: Share must still see the change.
await apply(owner.page, { op: "addPrimitive", kind: "box" });
await owner.page.locator(".share-btn").click();
await owner.page.getByRole("button", { name: "Update shared version" }).click();
await owner.page
  .getByText("has turned off share links for you")
  .waitFor({ timeout: 15000 })
  .catch(() => {});
check(
  "…and they can't update or make links",
  (await owner.page.getByText("has turned off share links for you").count()) > 0,
);
check("…and Update stays available to try again", await updateBtn.isEnabled());
await shot(owner.page, "share-blocked");
await owner.page.keyboard.press("Escape");
check("…until unblocked", /blocked\s+no/.test(admin("unblock", bracketLink)));
{
  const p = await person("checker", bracketLink);
  const live = await p.page
    .locator(".view-only-badge")
    .waitFor({ timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  await p.context.close();
  check("…when the link works again", live);
}

await openSharedLinks();
await owner.page.getByRole("button", { name: "Stop all sharing…" }).click();
await owner.page.getByRole("button", { name: "Stop all", exact: true }).click();
await owner.page.getByText("Nothing is shared.").waitFor({ timeout: 15000 });
check("Stop all empties the list", (await linkRows.count()) === 0);
check("…and those links no longer work", await deadLink(bracketLink));

await browser.close();
done();
