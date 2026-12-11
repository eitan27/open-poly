// Folders in the Documents dialog: create, rename,
// Move to…, drag and drop, tree expand/indent, search + Show, the cycle guard,
// survival across autosave + reload, and both kinds of folder delete.
//
//   URL=http://localhost:5173/ SHOTS=<dir> node scripts/verify-folders.mjs
import { launch, openPoly, checker } from "./lib/harness.mjs";

const SHOTS = process.env.SHOTS;
const { page, errors, close } = await launch({ deviceScaleFactor: 2 });
const op = openPoly(page);
const { check, done } = checker();
const shot = async (name) => SHOTS && (await page.screenshot({ path: `${SHOTS}/folders-${name}.png` }));

await op.waitIdle();
// A clean slate: this profile is fresh, but be explicit about it.
await page.evaluate(async () => {
  for (const name of ["open-poly-folders"]) indexedDB.deleteDatabase(name);
});

const rename = async (name) => {
  await page.locator(".doc-title").click();
  await page.locator(".doc-title").fill(name);
  await page.locator(".doc-title").press("Enter");
};
await rename("Bracket");
await page.locator(".newdoc-btn").click();
await op.waitIdle();
await rename("Hinge");
await page.locator(".newdoc-btn").click();
await op.waitIdle();
await rename("Gear plate");
await page.waitForTimeout(800); // autosave

const openDialog = async () => {
  if (!(await page.locator(".docs-dialog").count())) await page.locator(".docs-btn").click();
  await page.locator(".docs-dialog .docs-list").first().waitFor();
};
const row = (name) =>
  page.locator(".docs-dialog .docs-row", {
    has: page.locator(".docs-name-text", { hasText: new RegExp(`^${name}$`) }),
  });
const folderRow = (name) =>
  page.locator(".docs-dialog .docs-row.docs-folder", {
    has: page.locator(".docs-name-text", { hasText: new RegExp(`^${name}$`) }),
  });
const indent = async (locator) => locator.evaluate((el) => parseFloat(el.parentElement.style.marginLeft || "0"));

await openDialog();

// 1. New folder at the top level opens straight into rename.
await page.locator(".docs-header .docs-new .split-btn-caret").click();
await page.locator(".docs-header .docs-new .mt-menu button", { hasText: "Folder" }).click();
const input = page.locator(".docs-dialog .docs-name-input");
await input.waitFor();
check("a new folder starts in rename mode", (await input.inputValue()) === "New folder");
await input.fill("Brackets");
await input.press("Enter");
await folderRow("Brackets").waitFor();
check("the folder is listed", (await folderRow("Brackets").count()) === 1);

// 2. Move to… puts Bracket in the folder; a collapsed folder hides it.
await row("Bracket").locator(".text-btn", { hasText: "Move to…" }).click();
await page.locator(".docs-move-option", { hasText: "Brackets" }).click();
await page.waitForTimeout(300);
check(
  "the folder icon counts one item",
  (await folderRow("Brackets").locator(".folder-glyph text").textContent()) === "1",
);
check("…with no second line repeating it", (await folderRow("Brackets").locator(".docs-sub").count()) === 0);
const expandedAfterMove = await folderRow("Brackets").locator(".docs-folder-icon").getAttribute("aria-expanded");
check("moving into a folder opens it", expandedAfterMove === "true");
check("Bracket is indented under it", (await indent(row("Bracket"))) === 16);
await folderRow("Brackets").locator(".docs-folder-icon").click();
check("collapsing hides what's inside", (await row("Bracket").count()) === 0);
await folderRow("Brackets").locator(".docs-folder-icon").click();
check("expanding shows it again", (await row("Bracket").count()) === 1);
// A click on the row's empty middle toggles too; a click on the name renames.
const fr = folderRow("Brackets");
const frBox = await fr.boundingBox();
const nameBox = await fr.locator(".docs-name").boundingBox();
check("the name is only as wide as the name", nameBox.width < frBox.width / 3, `${nameBox.width} of ${frBox.width}`);
await fr.click({ position: { x: nameBox.x - frBox.x + nameBox.width + 40, y: frBox.height / 2 } });
check("clicking the row collapses it", (await row("Bracket").count()) === 0);
await fr.click({ position: { x: nameBox.x - frBox.x + nameBox.width + 40, y: frBox.height / 2 } });
check("…and expands it", (await row("Bracket").count()) === 1);
await fr.locator(".docs-name").click();
const ib = await page.locator(".docs-dialog .docs-name-input").boundingBox();
check("the rename box is about the name's width", ib.width < frBox.width / 3, `${ib.width}`);
await page.keyboard.press("Escape");
check(
  "Escape cancels the rename and keeps the dialog open",
  (await page.locator(".docs-dialog").count()) === 1 &&
    (await page.locator(".docs-dialog .docs-name-input").count()) === 0,
);
await openDialog();

// 3. A subfolder, then drag Hinge into it.
await folderRow("Brackets").locator(".docs-new .split-btn-caret").click();
await shot("row-new-menu");
await folderRow("Brackets").locator(".docs-new .mt-menu button", { hasText: "Folder" }).click();
await input.waitFor();
await input.fill("V2");
await input.press("Enter");
await folderRow("V2").waitFor();
check("the subfolder is indented", (await indent(folderRow("V2"))) === 16);
await row("Hinge").dragTo(folderRow("V2"));
await page.waitForTimeout(400);
check("drag and drop moved Hinge into V2", (await indent(row("Hinge"))) === 32);
await shot("tree");

// 4. A folder can't go into its own subfolder: Move to… doesn't offer it.
await folderRow("Brackets").locator(".text-btn", { hasText: "Move to…" }).click();
const options = await page.locator(".docs-move-option").allTextContents();
check(
  "Move to… for Brackets omits itself and V2",
  !options.some((o) => /^V2/.test(o) || /^Brackets/.test(o)),
  options.join(" | "),
);
await page.locator(".docs-move-picker .text-btn", { hasText: "Cancel" }).click();
// …and dragging it onto its own child is refused.
await folderRow("Brackets").dragTo(folderRow("V2"));
await page.waitForTimeout(300);
check("dragging a folder into its own child does nothing", (await indent(folderRow("V2"))) === 16);

// 5. Search: case-insensitive, across folders, with the path; Show reveals.
await folderRow("Brackets").locator(".docs-folder-icon").click(); // collapse
await page.locator(".docs-search").fill("HINGE");
await page.waitForTimeout(200);
const results = page.locator(".docs-dialog .docs-row");
check("search finds Hinge inside a collapsed folder", (await results.count()) === 1);
check("the result names its folder path", /in Brackets › V2/.test(await results.first().textContent()));
await shot("search");
await results.first().locator(".text-btn", { hasText: "Show" }).click();
await page.waitForTimeout(200);
check("Show leaves search", (await page.locator(".docs-search").inputValue()) === "");
check("Show opens the folders above it", (await row("Hinge").count()) === 1);
check("Show highlights the row", (await row("Hinge").getAttribute("class")).includes("revealed"));
await page.locator(".docs-search").fill("v2");
check("search matches folder names too", (await folderRow("V2").count()) === 1);
await page.locator(".docs-search").fill("");

// 6. Folders survive an edit (autosave) and a reload.
await page.keyboard.press("Escape");
await op.apply({ op: "addPrimitive", kind: "box" }); // Gear plate is open; edit it
await op.waitIdle();
await page.locator(".docs-btn").click();
await row("Bracket").locator(".text-btn", { hasText: "Open" }).click();
await op.waitIdle();
await op.apply({ op: "addPrimitive", kind: "box" }); // an autosave of a filed document
await op.waitIdle();
await page.waitForTimeout(900);
await page.reload({ waitUntil: "domcontentloaded" });
await op.waitIdle();
await openDialog();
check(
  "after reload the folders are still there",
  (await folderRow("Brackets").count()) === 1 && (await folderRow("V2").count()) === 1,
);
check("after an autosave + reload Bracket is still filed", (await indent(row("Bracket"))) === 16);

// 7. "/" focuses search.
await page.locator(".docs-dialog h2").click();
await page.keyboard.press("/");
check("/ focuses the search box", await page.locator(".docs-search").evaluate((el) => el === document.activeElement));

// 7b. Open… puts the cursor in search: typing goes there, not to the app's
// keys (s = Sketch, e = Extrude), and with the focus elsewhere in the dialog
// those keys still stand down.
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
await page.locator(".docs-btn").click();
await page.keyboard.type("se");
await page.waitForTimeout(300);
check(
  "Open… starts in the search box: typing searches",
  (await page.locator(".docs-search").inputValue()) === "se" && (await page.locator(".feature-dialog").count()) === 0,
  await page.locator(".docs-search").inputValue(),
);
await page.locator(".docs-search").fill("");
await page.locator(".docs-dialog h2").click();
await page.keyboard.press("e");
await page.keyboard.press("s");
await page.waitForTimeout(300);
check(
  "…and the app's shortcuts stay off behind it",
  (await page.locator(".feature-dialog").count()) === 0 && (await page.locator(".sketch-toolbar").count()) === 0,
);
// The control: with the dialog closed, e opens Extrude.
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
await page.keyboard.press("e");
await page.waitForTimeout(300);
check("(control: without it, e opens Extrude)", (await page.locator(".feature-dialog").count()) === 1);
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
await openDialog();

// 8. Delete V2, keeping its documents: Hinge moves up into Brackets.
const delDialog = page.locator(".delete-dialog");
await folderRow("V2").locator(".text-btn", { hasText: "Delete" }).click();
await delDialog.waitFor({ timeout: 5000 }).catch(() => {});
check(
  "deleting a non-empty folder asks first, naming it",
  (await delDialog.locator(".report-header").textContent())?.includes("Delete “V2”?"),
);
check(
  "…and what it holds",
  ((await delDialog.locator(".confirm-message").textContent()) ?? "").includes("It holds 1 document."),
);
check(
  "…and where it goes",
  ((await delDialog.locator(".delete-choice-note").first().textContent()) ?? "").includes(
    "Its document moves up to “Brackets”.",
  ),
);
await shot("delete-confirm");
await page.keyboard.press("Escape");
await page.waitForTimeout(200);
check(
  "Escape closes only the delete dialog",
  (await delDialog.count()) === 0 &&
    (await page.locator(".docs-dialog").count()) === 1 &&
    (await folderRow("V2").count()) === 1,
);
await folderRow("V2").locator(".text-btn", { hasText: "Delete" }).click();
const keep = delDialog.locator(".delete-choice", { hasText: "keep what's in it" });
const hingeThumb = () => row("Hinge").locator("img.docs-thumb").count();
const hadThumb = (await hingeThumb()) === 1;
await keep.click();
await folderRow("V2")
  .waitFor({ state: "detached", timeout: 5000 })
  .catch(() => {});
check("V2 is gone", (await folderRow("V2").count()) === 0);
check("Hinge moved up into Brackets", (await indent(row("Hinge"))) === 16);
await page.waitForTimeout(500);
check("Hinge keeps its thumbnail", !hadThumb || (await hingeThumb()) === 1, `had: ${hadThumb}`);

// 9. An empty folder deletes at once.
await page.locator(".docs-header .docs-new .split-btn-caret").click();
await page.locator(".docs-header .docs-new .mt-menu button", { hasText: "Folder" }).click();
await input.waitFor();
await input.fill("Scratch");
await input.press("Enter");
await folderRow("Scratch").locator(".text-btn", { hasText: "Delete" }).click();
await page.waitForTimeout(300);
check("an empty folder is deleted without asking", (await folderRow("Scratch").count()) === 0);

// 10. Delete Brackets with everything in it (incl. the open document).
await folderRow("Brackets").locator(".text-btn", { hasText: "Delete" }).click();
await delDialog.locator(".delete-choice--danger").click();
await op.waitIdle();
await page.waitForTimeout(300);
await openDialog();
// Deleting several documents (one of them open) takes a moment: poll.
let left = [];
for (let i = 0; i < 25; i++) {
  left = await page.locator(".docs-dialog .docs-name-text").allTextContents();
  if (left.join(",") === "Gear plate") break;
  await page.waitForTimeout(200);
}
check(
  "deleting with contents removed the folder and its two documents",
  left.join(",") === "Gear plate",
  left.join(","),
);
check(
  "the open document fell back to one that still exists",
  (await page.locator(".doc-title").inputValue()) === "Gear plate",
);

// 11. Agent ops: create a folder, file the open document in it, read back.
const f1 = await op.apply({ op: "createFolder", name: "From agent" });
check("agent createFolder returns its id", f1.ok && typeof f1.createdId === "string", JSON.stringify(f1));
const sub = await op.apply({ op: "createFolder", name: "Inner", parentId: f1.createdId });
const mv = await op.apply({ op: "moveDocument", folderId: sub.createdId });
check("agent moveDocument files the open document", mv.ok, JSON.stringify(mv));
const docsRead = await page.evaluate(() => window.__openpoly.read({ read: "documents" }));
const gp = docsRead.find((d) => d.name === "Gear plate");
check(
  "list_documents gives the folder path",
  JSON.stringify(gp?.folderPath) === '["From agent","Inner"]',
  JSON.stringify(gp),
);
const foldersRead = await page.evaluate(() => window.__openpoly.read({ read: "folders" }));
check(
  "list_folders gives paths",
  foldersRead.some((f) => f.name === "Inner" && f.path.join("/") === "From agent/Inner"),
);
const cyc = await op.apply({ op: "moveFolder", id: f1.createdId, parentId: sub.createdId });
check("agent moveFolder refuses a cycle", !cyc.ok && /own folders/.test(cyc.error ?? ""), JSON.stringify(cyc));
const bad = await op.apply({ op: "moveDocument", folderId: "nope" });
check("agent moveDocument rejects an unknown folder", !bad.ok);

// 12. The topbar shows the open document's folder (re-read on dialog close).
await page.keyboard.press("Escape");
await page
  .waitForFunction(() => document.querySelector(".doc-folder-path")?.textContent?.includes("Inner"), null, {
    timeout: 3000,
  })
  .catch(() => {});
const crumb = (
  await page
    .locator(".doc-folder-path")
    .textContent()
    .catch(() => "")
)?.trim();
check("the topbar names the open document's folder", crumb === "From agent›Inner›", crumb);
const links = await page.locator(".doc-folder-path .doc-folder-link").allTextContents();
check("each folder is its own link", links.join("|") === "From agent|Inner", links.join("|"));
await shot("topbar");
// Leave Documents on the Assemblies tab with the folders collapsed, then
// click the outer crumb: it opens on that folder, in All.
await page.locator(".docs-btn").click();
await page.getByRole("tab", { name: "Assemblies" }).click();
for (const name of ["From agent"]) {
  const btn = folderRow(name).locator(".docs-folder-icon");
  if ((await btn.getAttribute("aria-expanded")) === "true") await btn.click();
}
await page.keyboard.press("Escape");
await page.locator(".doc-folder-link", { hasText: "From agent" }).click();
await page.locator(".docs-dialog .docs-list").first().waitFor();
check("a crumb opens Documents", (await page.locator(".docs-dialog").count()) === 1);
check("…on the All tab", (await page.getByRole("tab", { name: "All" }).getAttribute("aria-selected")) === "true");
check(
  "…with that folder expanded and highlighted",
  (await folderRow("From agent").locator(".docs-folder-icon").getAttribute("aria-expanded")) === "true" &&
    (await folderRow("From agent").getAttribute("class")).includes("revealed"),
);
await page.keyboard.press("Escape");
await page.locator(".docs-btn").click();
await page.locator(".docs-dialog .docs-list").first().waitFor();
check(
  "the Documents button still opens on the last tab used",
  (await page.getByRole("tab", { name: "Assemblies" }).getAttribute("aria-selected")) === "true",
);
await page.keyboard.press("Escape");
await page.locator(".doc-folder-link", { hasText: "Inner" }).click();
await page.locator(".docs-dialog .docs-list").first().waitFor();
check(
  "the inner crumb shows the inner folder",
  (await folderRow("Inner").getAttribute("class")).includes("revealed") && (await row("Gear plate").count()) === 1,
);

// 13. New in the header makes what the tab shows (▾ picks the kind); a tab
//     with nothing of its kind says so — folders or not — with a button.
await page.keyboard.press("Escape");
await page.locator(".docs-btn").click();
await page.getByRole("tab", { name: "Assemblies" }).click();
const empty = page.locator(".docs-dialog .docs-empty");
await empty.waitFor({ timeout: 5000 }).catch(() => {});
check(
  "an empty Assemblies tab explains itself, even with folders listed",
  /No assemblies yet/.test((await empty.textContent().catch(() => "")) ?? "") &&
    (await page.locator(".docs-dialog .docs-folder").count()) > 0,
);
check(
  "…with an inline New assembly, and no New part",
  (await empty.locator("button", { hasText: "New assembly" }).count()) === 1 &&
    (await empty.locator("button", { hasText: "New part" }).count()) === 0,
);
const headerNew = page.locator(".docs-header .docs-new > .text-btn").first();
check(
  "the header's New reads just ＋ New, as in the topbar",
  ((await headerNew.textContent()) ?? "").trim() === "＋ New",
);
await page.locator(".docs-header .docs-new .split-btn-caret").click();
const menu = await page.locator(".docs-header .docs-new .mt-menu button").allTextContents();
check("its menu: Part, Assembly, then Folder", menu.join("|") === "Part|Assembly|Folder", menu.join("|"));
await page.locator(".docs-header .docs-new .split-btn-caret").click();
await shot("empty-assemblies");
const kinds = async () =>
  (await page.evaluate(() => window.__openpoly.read({ read: "documents" }))).map((d) => d.kind ?? "part");
const parts = (ks) => ks.filter((k) => k === "part").length;
const before = await kinds();
await page.locator(".docs-header .docs-new .split-btn-caret").click();
await page.locator(".docs-header .docs-new .mt-menu button", { hasText: "Part" }).click();
await op.waitIdle();
check("New ▾ → Part closes the list", (await page.locator(".docs-dialog").count()) === 0);
const afterPart = await kinds();
check("…and makes a part", parts(afterPart) === parts(before) + 1, afterPart.join(","));
await page.locator(".docs-btn").click();
await empty.waitFor();
await empty.locator("button", { hasText: "New assembly" }).click();
await op.waitIdle();
const afterAsm = await kinds();
check("the inline button makes an assembly", afterAsm.filter((k) => k === "assembly").length === 1, afterAsm.join(","));
await page.locator(".docs-btn").click();
await page.locator(".docs-dialog .docs-list").first().waitFor();
check("with one, the Assemblies tab stops saying none", (await empty.count()) === 0);
await page.keyboard.press("Escape");

// 14. A folder row's own ＋ New makes the document inside that folder.
await page.locator(".docs-btn").click();
await page.getByRole("tab", { name: "All" }).click();
await folderRow("Inner").locator(".docs-new > .text-btn").first().click();
await op.waitIdle();
await page
  .waitForFunction(() => document.querySelector(".doc-folder-path")?.textContent?.includes("Inner"), null, {
    timeout: 5000,
  })
  .catch(() => {});
check(
  "a folder row's ＋ New files the new part in that folder (the topbar says so)",
  (
    (await page
      .locator(".doc-folder-path")
      .textContent()
      .catch(() => "")) ?? ""
  ).includes("From agent›Inner"),
);
await page.locator(".docs-btn").click();
await folderRow("Inner").locator(".docs-new .split-btn-caret").click();
await folderRow("Inner").locator(".docs-new .mt-menu button", { hasText: "Assembly" }).click();
await op.waitIdle();
const asm = (await page.evaluate(() => window.__openpoly.read({ read: "documents" }))).filter(
  (d) => d.kind === "assembly",
);
check(
  "…and ▾ → Assembly does too",
  asm.some((d) => JSON.stringify(d.folderPath) === '["From agent","Inner"]'),
  JSON.stringify(asm.map((d) => d.folderPath)),
);

// The Drive config endpoint isn't served without `npm run dev:api`: its 502s
// are environment noise.
const real = errors.filter((e) => !/502|Bad Gateway/.test(e));
check("no page errors", real.length === 0, real.join(" | "));
await close();
done();
