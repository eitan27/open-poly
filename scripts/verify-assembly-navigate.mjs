// Getting around between a part and its assembly:
//  - re-opening a part's Transform opens the tab that was actually changed
//    (a rotation opens Rotate, a scale Scale), not always Move;
//  - picking an instance in the view scrolls its row into sight in the panel;
//  - the Move panel lists the part's mates, and hovering one scrolls the
//    panel's Mates list to it and lights its row;
//  - double-clicking an instance row opens its part with a "↖ Back to assembly" button
//    in the top bar, which goes back with that instance selected again, and
//    which goes away as soon as another document is opened; the panel's
//    "Open part" button does the same as the double-click.
// NB if the local open-poly MCP hub is running, this headless tab connects to
// it and can take the bridge from your own tab; reload yours after.
import { chromium } from "playwright";

const URL = process.env.URL ?? "http://localhost:5173/";
const browser = await chromium.launch(process.env.PW_EXE ? { executablePath: process.env.PW_EXE } : {});
const context = await browser.newContext({ viewport: { width: 1660, height: 720 }, deviceScaleFactor: 1 });
const page = await context.newPage();
page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
await page.goto(URL, { waitUntil: "domcontentloaded" });

const waitIdle = async () => {
  let stable = 0;
  for (let i = 0; i < 120; i++) {
    const s = (await page.locator(".status").textContent())?.trim() ?? "";
    stable = /up to date|error/i.test(s) ? stable + 1 : 0;
    if (stable >= 3) return;
    await page.waitForTimeout(300);
  }
  throw new Error("app never settled");
};
await waitIdle();
await page.waitForFunction(() => window.__openpoly);
const waitTitle = async (was) => {
  await page.waitForFunction((t) => document.querySelector(".doc-title")?.value !== t, was, { timeout: 15000 });
  await waitIdle();
};

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const apply = (op) => page.evaluate((o) => window.__openpoly.apply(o), op);
const read = (q) => page.evaluate((x) => window.__openpoly.read(x), q);
const summary = () => read({ read: "sceneSummary" });
const activeMode = (sel) => page.locator(`${sel} .ed-modes button.active`).first().textContent();
/** The row is wholly inside its scrolling ancestor's visible box. */
const inView = (locator) =>
  locator.evaluate((row) => {
    let p = row.parentElement;
    while (p && !(p.scrollHeight > p.clientHeight && /(auto|scroll)/.test(getComputedStyle(p).overflowY)))
      p = p.parentElement;
    const r = row.getBoundingClientRect();
    const b = (p ?? document.documentElement).getBoundingClientRect();
    return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
  });

// --- 1. Transform re-opens on the tab that was changed -------------------------
const doc0 = await read({ read: "document" });
for (const f of [...doc0.features].reverse()) await apply({ op: "delete", featureId: f.id });
await apply({ op: "renameDocument", name: "NavBase" });
const box = await apply({ op: "addPrimitive", kind: "box", params: { width: "40", depth: "40", height: "10" } });
await waitIdle();
const tfRow = async () => page.locator(".tree-row", { hasText: "Transform" }).last();
const reopen = async () => {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await (await tfRow()).dblclick();
  await page.waitForTimeout(400);
};
await apply({ op: "transform", targetId: box.createdId, angle: 30 });
await waitIdle();
await reopen();
check(
  "a rotation re-opens on Rotate",
  (await activeMode(".feature-dialog")) === "Rotate",
  await activeMode(".feature-dialog"),
);
await page.keyboard.press("Escape");
await apply({ op: "delete", featureId: (await read({ read: "document" })).features.at(-1).id });
// The agent's op has no scale: set it in the panel.
await apply({ op: "transform", targetId: box.createdId });
await waitIdle();
await reopen();
await page.locator(".feature-dialog .ed-modes button", { hasText: "Scale" }).click();
const factor = page.locator(".feature-dialog .ed-field", { hasText: "Factor" }).locator("input");
await factor.fill("2");
await factor.press("Enter");
await page.waitForTimeout(300);
// Enter commits and closes; Done only if it's still open.
if (await page.locator(".feature-dialog .ed-primary").count())
  await page.locator(".feature-dialog .ed-primary").click();
await waitIdle();
check("…(the scale took)", (await read({ read: "document" })).features.at(-1).scale === "2");
await reopen();
check(
  "a scale re-opens on Scale",
  (await activeMode(".feature-dialog")) === "Scale",
  await activeMode(".feature-dialog"),
);
await page.keyboard.press("Escape");
await apply({ op: "delete", featureId: (await read({ read: "document" })).features.at(-1).id });
await apply({ op: "transform", targetId: box.createdId, tx: 10 });
await waitIdle();
await reopen();
check("a move re-opens on Move", (await activeMode(".feature-dialog")) === "Move", await activeMode(".feature-dialog"));
await page.keyboard.press("Escape");
await apply({ op: "delete", featureId: (await read({ read: "document" })).features.at(-1).id });
await waitIdle();

await apply({ op: "newDocument", name: "NavArm" });
await apply({ op: "addPrimitive", kind: "box", params: { width: "30", depth: "8", height: "4" } });
await waitIdle();
await apply({ op: "newDocument", name: "NavBuild", kind: "assembly" });
await waitIdle();
const docs = await read({ read: "documents" });
const idOf = (name) => docs.find((d) => d.name === name)?.id;

// Enough instances that the list scrolls, with the mated arm last.
await apply({ op: "insertInstance", documentId: idOf("NavBase") });
await apply({ op: "insertInstance", documentId: idOf("NavBase"), count: 14 });
await apply({ op: "insertInstance", documentId: idOf("NavArm"), name: "Arm" });
await waitIdle();
let s = await summary();
const facesOf = (inst) => s.parts.find((p) => p.key === inst.part).faces;
const base = s.instances[0];
const arm = s.instances.at(-1);
const m1 = await apply({
  op: "addMate",
  type: "revolute",
  name: "Hinge",
  a: { instanceId: base.id, face: facesOf(base).find((f) => f.endsWith("/+z")) },
  b: { instanceId: arm.id, face: facesOf(arm).find((f) => f.endsWith("/-z")) },
});
check("the hinge mate is made", m1.ok, JSON.stringify(m1));
// Pad the Mates list with mates between other parts, so it scrolls too.
for (let i = 1; i < 9; i++) {
  const a = s.instances[i];
  const b = s.instances[i + 1];
  await apply({
    op: "addMate",
    type: "fastened",
    name: `Pad ${i}`,
    a: { instanceId: a.id, face: facesOf(a).find((f) => f.endsWith("/+x")) },
    b: { instanceId: b.id, face: facesOf(b).find((f) => f.endsWith("/-x")) },
  });
}
await waitIdle();
s = await summary();
await page
  .locator(".asm-list")
  .first()
  .evaluate((el) => {
    let p = el;
    while (p && p.scrollHeight <= p.clientHeight) p = p.parentElement;
    if (p) p.scrollTop = 0;
  });
await page.waitForTimeout(200);
const armRow = page.locator(`[data-instance-id="${arm.id}"]`);
check("the arm's row starts out of sight", !(await inView(armRow)));

// --- 2. Pick the arm in the view: its row scrolls into sight --------------------
const armNow = s.instances.find((i) => i.id === arm.id);
const c = armNow.bbox.min.map((v, k) => (v + armNow.bbox.max[k]) / 2);
c[2] = armNow.bbox.max[2]; // its top face, nearest a camera above
await page
  .locator(".viewport canvas")
  .first()
  .hover({ position: { x: 5, y: 5 } });
await page.keyboard.press("1");
await page.waitForTimeout(900);
const cb = await page.locator(".viewport canvas").first().boundingBox();
const sc = await page.evaluate((q) => window.__openpoly.worldToScreen(q), c);
await page.mouse.click(cb.x + sc.x, cb.y + sc.y);
await page.waitForTimeout(600);
check("picking the arm in the view selects its row", await armRow.evaluate((r) => r.classList.contains("selected")));
check("…and scrolls it into sight", await inView(armRow));

// --- The Move panel lists its mates; hovering one finds it in the panel ---------
const moveMates = page.locator(".asm-move .asm-move-mates li");
check("the Move panel lists the arm's one mate", (await moveMates.count()) === 1, String(await moveMates.count()));
check("…by name and the other part", /Hinge · /.test((await moveMates.first().textContent()) ?? ""));
const hingeRow = page.locator(`[data-mate-id="${m1.createdId}"]`);
// Scroll the panel to the far end from the hinge (the instances list's top).
await hingeRow.evaluate((row) => {
  for (let p = row.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight) p.scrollTop = 0;
});
await armRow.evaluate((row) => {
  for (let p = row.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight) p.scrollTop = 0;
});
await page.waitForTimeout(200);
const wasInView = await inView(hingeRow);
await moveMates.first().hover();
await page.waitForTimeout(500);
check("hovering it lights the mate's row", await hingeRow.evaluate((r) => r.classList.contains("hovered")));
check("the hinge's row was out of sight before", !wasInView);
check("…and hovering scrolls it into sight", await inView(hingeRow));
await page.mouse.move(cb.x + 5, cb.y + 5);
await page.waitForTimeout(200);
check("leaving it unlights the row", !(await hingeRow.evaluate((r) => r.classList.contains("hovered"))));

// A pick with Instances folded unfolds it and still reaches the row.
await page.keyboard.press("Escape");
await page.waitForTimeout(300);
await page.locator(".params-heading", { hasText: "Instances" }).click();
await page.waitForTimeout(200);
check("Instances folds", (await armRow.count()) === 0);
await page.mouse.click(cb.x + sc.x, cb.y + sc.y);
await page.waitForTimeout(600);
check("picking with Instances folded unfolds it", (await armRow.count()) === 1);
check("…and scrolls to the row", await inView(armRow));

// --- 3. Into the part and back ------------------------------------------------------
let was = await page.locator(".doc-title").inputValue();
await armRow.locator(".asm-source").dblclick();
await waitTitle(was);
check("double-clicking the row opens the part", (await page.locator(".doc-title").inputValue()) === "NavArm");
const chip = page.locator(".back-to-assembly");
check(
  "…with a chip back to the assembly",
  (await chip.count()) === 1 &&
    /Back to assembly/.test(await chip.textContent()) &&
    /NavBuild/.test(await chip.getAttribute("title")),
);
was = "NavArm";
await chip.click();
await waitTitle(was);
await page.waitForTimeout(400);
check("the chip goes back to the assembly", (await page.locator(".doc-title").inputValue()) === "NavBuild");
check("…with the arm selected again", await armRow.evaluate((r) => r.classList.contains("selected")));
check("…its row in sight", await inView(armRow));
check("…and the chip gone", (await chip.count()) === 0);

await armRow.click();
await page.waitForTimeout(300);

// The Move panel's Open part button does what the double-click does.
was = "NavBuild";
await page.locator(".asm-move .asm-move-open").click();
await waitTitle(was);
check("Open part in the Move panel opens the part", (await page.locator(".doc-title").inputValue()) === "NavArm");
check("…with the chip", (await chip.count()) === 1);
await chip.click();
await waitTitle("NavArm");

was = "NavBuild";
await armRow.locator(".asm-source").dblclick();
await waitTitle(was);
check("the chip is back on opening the part again", (await chip.count()) === 1);
await apply({ op: "openDocument", id: idOf("NavBase") });
await waitIdle();
await page.waitForTimeout(400);
check("opening another document drops the chip", (await chip.count()) === 0);
await apply({ op: "openDocument", id: idOf("NavBuild") });
await waitIdle();
was = "NavBuild";
await armRow.locator(".asm-source").dblclick();
await waitTitle(was);
// The assembly gone while you're in the part: Back says so rather than vanishing silently.
const buildId = idOf("NavBuild");
await page.evaluate(
  (id) =>
    new Promise((resolve) => {
      const req = indexedDB.open("open-poly");
      req.onsuccess = () => {
        const tx = req.result.transaction("documents", "readwrite");
        tx.objectStore("documents").delete(id);
        tx.oncomplete = () => resolve();
      };
    }),
  buildId,
);
await chip.click();
await page.waitForTimeout(1200);
const hud = (await page.locator("body").textContent()) ?? "";
check("Back to a deleted assembly says why", /no longer exists|deleted/i.test(hud));
check("…and stays in the part", (await page.locator(".doc-title").inputValue()) === "NavArm");

await browser.close();
console.log(failures ? `${failures} FAILED` : "ALL PASSED");
process.exit(failures ? 1 : 0);
