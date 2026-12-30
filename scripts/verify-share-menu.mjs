// The ☰ menu in a share link's viewer (/view/<id>): it opens where it can be
// seen and pressed, on a phone (where the top bar scrolls sideways) and on a
// desktop. In the DOM isn't enough: a menu clipped by the bar, off screen or
// under something is there too, so each item is hit-tested.
//
//   npm run dev
//   node scripts/verify-share-menu.mjs
import { chromium } from "playwright";
import { DEFAULT_URL, checker } from "./lib/harness.mjs";

const ID = "verifymenu12";
const ITEMS = ["Settings", "Show keyboard shortcuts", "Report an issue", "Source on GitHub"];
const { check, done } = checker();
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

/** The link's bundle, served to the page in place of the API. */
const bundle = (name) => ({
  format: "openpoly-share",
  version: 1,
  root: "p1",
  sharedAt: 1,
  docs: {
    p1: { format: "openpoly-doc", version: 1, name, doc: { features: [], variables: [], rollbackIndex: 0 } },
  },
});

/** Of the menu's items, those a visitor can't fully see and press: some corner
 *  or the middle is off screen, clipped or covered. */
const hiddenItems = (page) =>
  page.locator(".app-menu-list > button, .app-menu-list > a").evaluateAll((els) =>
    els
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const points = [
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.left + 6, r.top + 6],
          [r.right - 6, r.top + 6],
          [r.left + 6, r.bottom - 6],
          [r.right - 6, r.bottom - 6],
        ];
        return !points.every(([x, y]) => el.contains(document.elementFromPoint(x, y)));
      })
      .map((el) => el.textContent.trim()),
  );

/** What around the open menu scrolls or clips. Safari cuts the menu to a
 *  scroller it's in, painting nothing outside, while Chromium shows it and
 *  hit-testing passes in both. So this is how a Chromium run catches it. .app
 *  and the page fill the window, so they cut nothing off. */
const clippers = (page) =>
  page.locator(".app-menu-list").evaluate((list) => {
    const found = [];
    for (let el = list.parentElement; el && !el.matches(".app"); el = el.parentElement) {
      const s = getComputedStyle(el);
      if (s.overflowX !== "visible" || s.overflowY !== "visible") found.push(el.className || el.tagName);
    }
    return found;
  });

const SCREENS = [
  { label: "desktop", viewport: { width: 1280, height: 800 } },
  { label: "phone", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  { label: "small phone", viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true },
  { label: "phone, sideways", viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true },
];

for (const { label, ...options } of SCREENS) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log(`[${label} pageerror] ${e.message}`));
  // A long name, so the phone's bar has something to scroll.
  await page.route(`**/api/view/${ID}*`, (route) => route.fulfill({ json: bundle("A bracket with a long name") }));
  await page.goto(new URL(`/view/${ID}`, DEFAULT_URL).toString(), { waitUntil: "domcontentloaded" });
  await page.locator(".view-only-badge").waitFor({ timeout: 30000 });

  const button = page.getByRole("button", { name: "Menu", exact: true });
  const press = () => (options.hasTouch ? button.tap() : button.click());
  for (const scrolled of [false, true]) {
    const where = scrolled ? `${label}, bar scrolled` : label;
    await page.locator(".topbar-scroll").evaluate((el, end) => (el.scrollLeft = end ? el.scrollWidth : 0), scrolled);
    await press();
    const names = await page.locator(".app-menu-list > button, .app-menu-list > a").allTextContents();
    check(
      `${where}: ☰ opens the menu`,
      ITEMS.every((item) => names.some((n) => n.includes(item))),
      names.join(" | "),
    );
    const hidden = await hiddenItems(page);
    check(`${where}: every item can be seen and pressed`, names.length > 0 && hidden.length === 0, hidden.join(" | "));
    const cut = await clippers(page);
    check(`${where}: nothing that scrolls or clips is around the menu`, cut.length === 0, cut.join(" | "));
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/share-menu-${where}.png` });
    await press();
    check(`${where}: ☰ again closes it`, (await page.locator(".app-menu-list").count()) === 0);
  }

  await press();
  await page.locator(".settings-btn").click();
  check(`${label}: Settings opens from it`, await page.locator(".settings-dialog").isVisible());
  await context.close();
}

await browser.close();
done();
