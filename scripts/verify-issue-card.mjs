// The error card (src/ui/IssueCard.tsx): what a red "!" in the timeline or the
// "2 errors" chip means, on hover and at once; it can be moved into, pinned,
// selected and copied; Escape and a click elsewhere close it.
import path from "node:path";
import { launch, openPoly, checker } from "./lib/harness.mjs";

const { page, context, errors, close } = await launch({ width: 1440, height: 900 });
await context.grantPermissions(["clipboard-read", "clipboard-write"]);
const op = openPoly(page);
const { check, done } = checker();
const shot = (name) =>
  process.env.SHOTS ? page.screenshot({ path: path.join(process.env.SHOTS, `issue-${name}.png`) }) : null;
const card = page.locator(".issue-card");
const shown = () => card.count();
const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
const away = () => page.mouse.move(900, 700);
/** Milliseconds from the pointer landing on `mark` to its card being drawn. */
const timeToOpen = async (mark) => {
  await page.evaluate(() => {
    window.__at = {};
    document.addEventListener("pointerover", (e) => {
      if (e.target.closest(".issue-mark")) window.__at.over ??= performance.now();
    });
    new MutationObserver(() => {
      if (document.querySelector(".issue-card")) window.__at.card ??= performance.now();
    }).observe(document.body, { childList: true });
  });
  await mark.hover();
  await card.waitFor({ timeout: 3000 });
  return page.evaluate(() => Math.round(window.__at.card - window.__at.over));
};

await op.newDocument();
const box = async (name) => (await op.applySettled({ op: "addPrimitive", kind: "box", name })).createdId;
const a = await box("Alpha");
const b = await box("Beta");
for (const id of [a, b]) {
  await op.apply({ op: "setParam", featureId: id, name: "width", value: "nope + 1" });
}
await op.settle();
const marks = page.locator(".tree-row .row-badge");
const chip = page.locator(".status.err");
check("two broken features, two marks", (await marks.count()) === 2, `${await marks.count()}`);
check("the chip counts them", (await chip.textContent())?.trim() === "2 errors", (await chip.textContent()) ?? "none");

// --- hover ---------------------------------------------------------------------
const ms = await timeToOpen(marks.first());
check("hovering a mark opens its card at once", ms < 250, `${ms}ms`);
check("…naming the feature", /Alpha/.test((await card.textContent()) ?? ""), (await card.textContent()) ?? "");
await shot("timeline");
const to = await card.boundingBox();
await page.mouse.move(to.x + 40, to.y + 20, { steps: 8 });
await page.waitForTimeout(600);
check("it stays while the pointer is on it", (await shown()) === 1);
await away();
await page.waitForTimeout(100);
check("…and for a moment after", (await shown()) === 1);
await page.waitForTimeout(500);
check("…then closes", (await shown()) === 0);

await marks.first().hover();
await card.waitFor();
await marks.nth(1).hover({ timeout: 2000 });
await page.waitForTimeout(200);
check(
  "moving down to the next mark swaps the card",
  /Beta/.test((await card.textContent()) ?? "") && (await shown()) === 1,
);
await away();
await page.waitForTimeout(500);

// --- the whole row ---------------------------------------------------------------
const row = page.locator(".tree-row.error").first();
await row.locator(".row-kind").hover();
await card.waitFor({ timeout: 2000 });
check("hovering anywhere on a broken row opens the card", /Alpha/.test((await card.textContent()) ?? ""));
await row.locator('[title="Delete"]').hover({ timeout: 2000 });
await page.waitForTimeout(500);
check("…clear of the row's buttons, which keep it open", (await shown()) === 1);
const [rowBox, cardBox] = [await row.boundingBox(), await card.boundingBox()];
await page.mouse.move(cardBox.x + 30, rowBox.y + 20, { steps: 6 });
await page.waitForTimeout(500);
check("…and the pointer can go from the row into the card", (await shown()) === 1);
await row.locator(".row-name").click();
await away();
await page.waitForTimeout(500);
check(
  "clicking the row selects it and doesn't pin",
  (await shown()) === 0 && (await page.locator(".tree-row.selected").count()) === 1,
);
await page.locator(".tree-row.datum-row").first().hover();
await page.waitForTimeout(300);
check("a row that's fine opens nothing", (await shown()) === 0);

// --- pinned --------------------------------------------------------------------
const selected = () => page.locator(".tree-row.selected").count();
const before = await selected();
await marks.first().click();
check("clicking a mark leaves the selection alone", (await selected()) === before);
await away();
await page.waitForTimeout(600);
check("a clicked card stays", (await shown()) === 1);
await marks.nth(1).hover({ timeout: 2000 });
await page.waitForTimeout(300);
check("…also when passing another mark", /Alpha/.test((await card.textContent()) ?? "") && (await shown()) === 1);
await page.keyboard.press("Escape");
check("Escape closes it", (await shown()) === 0);
await marks.first().click();
await page.mouse.click(900, 700);
check("a click elsewhere closes it", (await shown()) === 0);

// --- select and copy -------------------------------------------------------------
await away();
await marks.first().hover();
await card.waitFor();
const text = await card.locator(".issue-message").boundingBox();
await page.mouse.move(text.x + 2, text.y + 8, { steps: 4 });
await page.mouse.down();
await page.mouse.move(text.x + text.width + 200, text.y + 8, { steps: 8 });
await page.mouse.up();
await page.waitForTimeout(600);
const picked = await page.evaluate(() => String(getSelection()));
check("the message can be selected, and dragging off it keeps the card", (await shown()) === 1 && !!picked);
check(
  "…without taking in the rest of the page",
  /Unknown name/.test(picked) && !/Sketch|SELECTION/i.test(picked),
  picked,
);
await card.locator(".issue-copy").click();
check("…and says it did", (await card.locator(".issue-copy").getAttribute("title")) === "Copied");
const one = await clipboard();
check("Copy names the feature", /^Alpha \(.+\): \S/.test(one), one);

// --- the chip ------------------------------------------------------------------
await page.keyboard.press("Escape");
await chip.hover();
await card.waitFor();
await shot("chip");
const r = await card.boundingBox();
check("the chip's card is on screen", r.x >= 0 && r.x + r.width <= 1440, JSON.stringify(r));
await card.locator(".issue-copy").click();
const all = await clipboard();
check("Copy all has a line for each", all.split("\n").length === 2 && /Alpha/.test(all) && /Beta/.test(all), all);
await card.getByRole("button", { name: "Beta" }).click();
await page.waitForTimeout(200);
check(
  "a feature's name selects its row",
  /Beta/.test((await page.locator(".tree-row.selected").textContent()) ?? "") && (await shown()) === 0,
);

// --- keyboard ------------------------------------------------------------------
await away();
await chip.focus();
await page.keyboard.press("Enter");
await page.waitForTimeout(200);
check("Enter opens it and moves in", await card.evaluate((el) => el.contains(document.activeElement)));
await page.keyboard.press("Escape");
check("…and Escape goes back to the chip", await chip.evaluate((el) => el === document.activeElement));

// --- a variable, and fixing it all ------------------------------------------------
await op.applySettled({ op: "setVariable", name: "w", expression: "1 +" });
const varMark = page.locator(".var-value .issue-mark");
if (check("a broken variable has a mark", (await varMark.count()) === 1)) {
  await varMark.hover();
  await card.waitFor();
  check("…whose card names it", /^w/.test((await card.textContent()) ?? ""), (await card.textContent()) ?? "");
  await shot("variable");
}
await away();
for (const id of [a, b]) await op.apply({ op: "setParam", featureId: id, name: "width", value: "10" });
await op.applySettled({ op: "setVariable", name: "w", expression: "5" });
check("fixed, the marks and the card are gone", (await page.locator(".issue-mark, .issue-card").count()) === 0);
check("no page errors", errors.length === 0, errors.join(" | "));
await close();
done();
