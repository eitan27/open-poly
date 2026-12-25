// The grouped part toolbar (Settings → Toolbar layout → Grouped, the default):
// the order and dividers, labels dropping from the right before anything moves
// into the search flyout, key caps kept on compact buttons, split buttons whose
// face follows the tool used last (from the menu AND the keyboard), Body's menu
// sections, the Classic setting restoring the flat 18-button bar, and the phone
// layout (icon-only, scrolling, menus not clipped, long-press names).
//
//   npm run dev   # in another shell
//   SHOTS=<dir> node scripts/verify-grouped-toolbar.mjs
import { chromium, devices } from "playwright";
import fs from "node:fs";
import path from "node:path";

const URL = process.env.URL ?? "http://localhost:5173/";
const SHOTS = process.env.SHOTS;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const shot = async (page, name) => SHOTS && page.screenshot({ path: path.join(SHOTS, `${name}.png`) });

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  if (!ok) failed++;
};

async function ready(page) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForSelector(".model-toolbar", { timeout: 30000 });
  for (let i = 0; i < 80; i++) {
    const s =
      (
        await page
          .locator(".status")
          .first()
          .textContent()
          .catch(() => "")
      )?.trim() ?? "";
    if (/up to date/i.test(s)) return;
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(500);
}

const browser = await chromium.launch();

// ---------------------------------------------------------------- laptop ----
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  // A fresh profile: no settings at all, like an existing user before this
  // build (who has no toolbarLayout key either).
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await ready(page);

  const bar = () =>
    page.$$eval(".model-toolbar > *", (els) =>
      els
        .filter((e) => !e.classList.contains("tb-blur") && !e.classList.contains("tb-mirror"))
        .map((e) => {
          if (e.classList.contains("tb-sep")) return "|";
          if (e.classList.contains("tb-more")) return "🔍";
          const b = e.matches("button") ? e : e.querySelector("button");
          const compact = b.classList.contains("tb-compact");
          const name = b.getAttribute("aria-label") ?? b.textContent.replace(/\s+/g, " ").trim();
          const caret = e.classList.contains("tb-split") || e.classList.contains("mt-dropdown") ? "▾" : "";
          return `${compact ? "[" : ""}${name}${caret}${compact ? "]" : ""}`;
        }),
    );

  const at1440 = await bar();
  console.log("1440:", at1440.join(" "));
  check(
    "grouped order with dividers, every label shown at 1440px",
    at1440.join(" ") ===
      "Sketch Plane | Body ▾▾ Extrude Revolve▾ | Fillet Chamfer Hole▾ | Boolean Transform Mirror▾ 🔍",
    at1440.join(" "),
  );
  await shot(page, "grouped-1440");

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(400);
  const at1280 = await bar();
  console.log("1280:", at1280.join(" "));
  const compactIdx = at1280.findIndex((b) => b.startsWith("["));
  check(
    "at 1280px labels drop from the right only, and nothing is hidden",
    compactIdx > 0 &&
      at1280.slice(compactIdx).every((b) => b.startsWith("[") || b === "|" || b === "🔍") &&
      at1280.filter((b) => b !== "|" && b !== "🔍").length === 11,
    at1280.join(" "),
  );
  await shot(page, "grouped-1280");

  // Shortcut hints on: compact buttons keep their key caps.
  await page.keyboard.press("?");
  await page.waitForTimeout(400);
  const caps = await page.$$eval(
    ".model-toolbar > button.tb-compact, .model-toolbar > .tb-split > button.tb-compact, .model-toolbar > .mt-dropdown > button.tb-compact",
    (bs) => bs.map((b) => b.querySelector(".kbd-hint")?.textContent ?? "—"),
  );
  check("with hints on, compact buttons keep their key caps", caps.length > 0 && !caps.includes("—"), caps.join(" "));
  const hidden1280 = await page.locator(".model-toolbar > .tb-more > .tb-more-btn").getAttribute("title");
  check("with hints on at 1280px, still nothing in the flyout", hidden1280 === "Search all tools", hidden1280);
  await shot(page, "grouped-1280-hints");
  await page.keyboard.press("?");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);

  // Split menu: pick Loft → Loft dialog opens, and Loft becomes the face.
  await page.click('.model-toolbar > .tb-split:has(button[title^="Revolve"]) .tb-split-caret');
  const formMenu = await page.$$eval(".tb-split-menu .tb-row-label", (els) => els.map((e) => e.textContent));
  check("Revolve ▾ lists Revolve, Sweep, Loft", formMenu.join(",") === "Revolve,Sweep,Loft", formMenu.join(","));
  await shot(page, "grouped-form-menu");
  await page.click('.tb-split-menu button:has-text("Loft")');
  await page.waitForTimeout(400);
  const loftOpen = await page
    .locator(".ed-title, .modal-title, [role=dialog] h2")
    .first()
    .textContent()
    .catch(() => "");
  check("picking Loft opens the Loft dialog", /loft/i.test(loftOpen ?? ""), loftOpen ?? "");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const faceAfterMenu = await page.locator(".model-toolbar > .tb-split .tb-split-face").nth(0).getAttribute("title");
  check("Loft is now the face of that split button", /^Loft/.test(faceAfterMenu ?? ""), faceAfterMenu ?? "");

  // Keyboard: W (Sweep) makes Sweep the face.
  await page.mouse.click(900, 600);
  await page.keyboard.press("w");
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const faceAfterKey = await page.locator(".model-toolbar > .tb-split .tb-split-face").nth(0).getAttribute("title");
  check("pressing W makes Sweep the face", /^Sweep/.test(faceAfterKey ?? ""), faceAfterKey ?? "");
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("openpoly.settings") ?? "{}").toolbarFaces);
  check("the face is saved in settings", stored?.form === "sweep", JSON.stringify(stored));

  // Default faces of the other two: Hole and Mirror.
  const faces = await page.$$eval(".model-toolbar > .tb-split .tb-split-face", (bs) =>
    bs.map((b) => b.getAttribute("title").split(" ")[0]),
  );
  check("the other faces start on Hole and Mirror", faces[1] === "Hole" && faces[2] === "Mirror", faces.join(","));

  // Escape closes a split menu and stops there: the app's own Escape handling
  // (deselect, cancel) listens on window in the bubble phase and must not see it.
  await page.evaluate(() => {
    window.__escSeen = 0;
    window.addEventListener("keydown", (e) => e.key === "Escape" && window.__escSeen++);
  });
  const mirrorCaret = '.model-toolbar > .tb-split:has(button[title^="Mirror"]) .tb-split-caret';
  await page.click(mirrorCaret);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  const escMenus = await page.locator(".tb-split-menu").count();
  const escSeen = await page.evaluate(() => window.__escSeen);
  check(
    "Escape closes a split menu without reaching the app",
    escMenus === 0 && escSeen === 0,
    `${escMenus} menu(s), app saw ${escSeen}`,
  );

  // A shortcut that opens a dialog closes an open split menu.
  await page.click(mirrorCaret);
  await page.keyboard.press("o");
  await page.waitForTimeout(400);
  const menusOverDialog = await page.locator(".tb-split-menu").count();
  const shellOpen = await page.locator(".ed-title").count();
  check(
    "a shortcut that opens a dialog closes the split menu",
    shellOpen > 0 && menusOverDialog === 0,
    `${menusOverDialog} menu(s), ${shellOpen} dialog(s)`,
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await page.mouse.click(900, 600);

  // Body menu: two sections, Gear and Screw under "Generated parts".
  await page.click('.model-toolbar > .mt-dropdown > button[title^="New Body"]');
  const bodyMenu = await page.$$eval(".mt-menu > *", (els) =>
    els.map((e) =>
      e.classList.contains("mt-menu-head")
        ? `#${e.textContent}`
        : e.classList.contains("mt-menu-rule")
          ? "—"
          : e.querySelector(".tb-row-label")?.textContent,
    ),
  );
  check(
    "Body ▾ has New body and Generated parts sections",
    bodyMenu.join(",") === "#New body,Box,Cylinder,Sphere,—,#Generated parts,Gear,Screw",
    bodyMenu.join(","),
  );
  await shot(page, "grouped-body-menu");
  await page.keyboard.press("Escape");
  await page.mouse.click(900, 600);

  // Search still finds grouped tools.
  await page.click(".model-toolbar > .tb-more > .tb-more-btn");
  await page.fill(".tb-more-search", "thread");
  await page.waitForTimeout(150);
  const found = await page.$$eval(".tb-more-list button .tb-row-label", (els) => els.map((e) => e.textContent));
  check("search finds Thread inside Hole ▾", found[0] === "Thread", found.join(","));
  await page.keyboard.press("Escape");

  // Classic restores today's bar.
  await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem("openpoly.settings") ?? "{}");
    localStorage.setItem("openpoly.settings", JSON.stringify({ ...s, toolbarLayout: "classic" }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await ready(page);
  await page.setViewportSize({ width: 1920, height: 900 });
  await page.waitForTimeout(400);
  const classic = await bar();
  console.log("classic 1920:", classic.join(" "));
  check(
    "Classic: flat labelled bar in today's order, no dividers or split buttons",
    classic[0] === "Sketch" &&
      classic[1] === "Body ▾▾" &&
      !classic.includes("|") &&
      !classic.some((b) => b.startsWith("[")) &&
      (await page.locator(".model-toolbar > .tb-split").count()) === 0,
    classic.join(" "),
  );
  // A tool used from the Classic bar still becomes its split button's face.
  await page.click('.model-toolbar > button[title^="Pattern ("]');
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const classicFaces = await page.evaluate(
    () => JSON.parse(localStorage.getItem("openpoly.settings") ?? "{}").toolbarFaces,
  );
  check(
    "Classic: clicking Pattern makes it the Mirror ▾ face for Grouped",
    classicFaces?.symmetry === "pattern",
    JSON.stringify(classicFaces),
  );
  await page.mouse.click(900, 600);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);
  const classic1440 = await page.locator(".model-toolbar > .tb-more > .tb-more-btn").getAttribute("title");
  check("Classic at 1440px still overflows into the flyout", /more tool/.test(classic1440 ?? ""), classic1440 ?? "");
  await shot(page, "classic-1440");

  // The setting is in the Settings dialog, with the agreed wording.
  await page.click(".app-menu-btn");
  await page.click(".settings-btn");
  const note = await page.locator(".settings-dialog").textContent();
  check(
    "Settings shows Toolbar layout with its note",
    /Toolbar layout/.test(note) && /behind dropdown ▾ menus/.test(note) && /in the Search function/.test(note),
  );
  await page
    .locator(".settings-dialog .set-section", { hasText: "Toolbar" })
    .screenshot({ path: SHOTS ? path.join(SHOTS, "settings-toolbar.png") : undefined })
    .catch(() => {});
  check("no page errors on the laptop", errors.length === 0, errors.join(" / "));
  await context.close();
}

// ----------------------------------------------------------------- phone ----
{
  const context = await browser.newContext({ ...devices["iPhone 13"] });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await ready(page);
  check("phone: the bar scrolls instead of overflowing", (await page.locator(".tb-scroll").count()) === 1);
  const labelled = await page.$$eval(
    ".tb-scroll button:not(.tb-split-caret)",
    (bs) => bs.filter((b) => !b.classList.contains("tb-compact")).length,
  );
  check("phone: every button is icon-only", labelled === 0, `${labelled} labelled`);
  const scrolls = await page.$eval(".tb-scroll", (el) => el.scrollWidth > el.clientWidth);
  check("phone: the row is wider than the screen and scrolls", scrolls);
  const caps = await page.locator(".model-toolbar .kbd-hint").count();
  check("phone: no key caps", caps === 0, `${caps}`);
  await shot(page, "phone-bar");

  await page.$eval(".tb-scroll", (el) => (el.scrollLeft = el.scrollWidth));
  await page.waitForTimeout(150);
  await page.locator(".tb-split-caret").last().tap();
  await page.waitForTimeout(200);
  const menu = page.locator(".tb-split-menu");
  const box = await menu.boundingBox();
  const vw = page.viewportSize().width;
  check(
    "phone: a split menu opens fully on screen (not clipped by the scroller)",
    !!box && box.x >= 0 && box.x + box.width <= vw && box.height > 60,
    JSON.stringify(box),
  );
  await shot(page, "phone-menu");
  await page.mouse.click(200, 600);

  // Long press shows the name and does not run the tool.
  await page.$eval(".tb-scroll", (el) => (el.scrollLeft = 0));
  await page.waitForTimeout(150);
  const target = page.locator('.tb-scroll button[aria-label="Extrude"]');
  const tb = await target.boundingBox();
  const cdp = await context.newCDPSession(page);
  const pt = { x: tb.x + tb.width / 2, y: tb.y + tb.height / 2 };
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [pt] });
  await page.waitForTimeout(700);
  const tip = await page
    .locator(".tb-touch-tip")
    .textContent()
    .catch(() => null);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(300);
  check("phone: long-press shows the tool's name", tip === "Extrude", tip ?? "no tip");
  const dialogs = await page.locator(".ed-title").count();
  check("phone: the touch that ends a long press does not run the tool", dialogs === 0, `${dialogs} dialog(s)`);
  await shot(page, "phone-longpress");
  check("no page errors on the phone", errors.length === 0, errors.join(" / "));
  await context.close();
}

// ---------------------------------------------------------------- tablet ----
// A touch screen too wide for the phone bar: some labels kept, some dropped.
// A long press that ends without a click (a cancelled touch) must not swallow
// the next tap on a labelled button.
{
  const context = await browser.newContext({
    viewport: { width: 1200, height: 800 },
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await ready(page);
  const compactBtn = page.locator(".model-toolbar > button.tb-compact").last();
  const labelled = page.locator('.model-toolbar > button:not(.tb-compact)[title^="Extrude"]');
  // The fit settles once fonts and the side panel are in.
  await page
    .waitForFunction(
      () =>
        document.querySelector(".model-toolbar > button.tb-compact") &&
        document.querySelector('.model-toolbar > button:not(.tb-compact)[title^="Extrude"]'),
      null,
      { timeout: 10000 },
    )
    .catch(() => {});
  const haveBoth = (await compactBtn.count()) > 0 && (await labelled.count()) > 0;
  const tabletBar = await page.$$eval(".model-toolbar > button", (bs) =>
    bs.map((b) => `${b.classList.contains("tb-compact") ? "[" : ""}${(b.title || "").split(" ")[0]}`),
  );
  check("tablet: some buttons compact, Extrude still labelled", haveBoth, tabletBar.join(" "));
  if (haveBoth) {
    const cb = await compactBtn.boundingBox();
    const cdp = await context.newCDPSession(page);
    const pt = { x: cb.x + cb.width / 2, y: cb.y + cb.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [pt] });
    await page.waitForTimeout(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    await page.waitForTimeout(300);
    await labelled.tap();
    await page.waitForTimeout(500);
    const opened = await page
      .locator(".ed-title")
      .first()
      .textContent()
      .catch(() => "");
    check(
      "tablet: after a cancelled long press, the next tap still runs its tool",
      /extrude/i.test(opened ?? ""),
      opened || "nothing opened",
    );
  }
  await context.close();
}

await browser.close();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
