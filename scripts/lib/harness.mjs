// Shared scaffolding for the verify-*.mjs scripts.
//
// Sixty-five of these scripts each re-declared the same launch / waitIdle /
// apply / read / check block, and they had drifted: the poll loop ran anywhere
// from 60 to 300 iterations at 200ms or 300ms, and — the one difference that is
// not cosmetic — about a third treated "error" as NOT settled. Those scripts
// spin the entire timeout on a failed regen and then carry on against a state
// they never actually waited for, which reads as a slow, flaky script rather
// than the failure it is.
//
// This settles on error and RETURNS the status text, so a caller that wants to
// assert "no error" asserts it, and a caller that expects one gets there in
// milliseconds instead of half a minute.
//
// Usage:
//   import { launch, openPoly, checker } from "./lib/harness.mjs";
//   const { page, browser, close } = await launch();
//   const op = openPoly(page);
//   const { check, done } = checker();
//   await op.newDocument();
//   check("a box builds", (await op.bodyCount()) === 1);
//   await close();
//   done();            // prints the tally and exits non-zero on failure

import { chromium } from "playwright";

export const DEFAULT_URL = process.env.URL ?? "http://localhost:5173/";

/** Runs in the page before any of its scripts: merges `patch` into the stored
 *  settings (see src/settings/settings.ts). */
function withSettings(patch) {
  const key = "openpoly.settings";
  let cur = {};
  try {
    cur = JSON.parse(localStorage.getItem(key) ?? "{}");
  } catch {
    /* start from nothing */
  }
  localStorage.setItem(key, JSON.stringify({ ...cur, ...patch }));
}

/** The browser's own complaint about something optional that isn't running: the
 *  Drive API (a plain dev server has none behind its proxy) or the MCP server.
 *  The app copes without either. */
const optionalAbsent = (m) =>
  (/Failed to load resource/.test(m.text()) && m.location().url.endsWith("/api/drive/config")) ||
  /WebSocket connection to 'ws:\/\/127\.0\.0\.1:7373\/' failed/.test(m.text());

/** Launch a browser on the app and wait for the agent bridge to exist.
 *  `errors` collects page errors and console errors for the whole run. */
export async function launch({
  url = DEFAULT_URL,
  width = 1660,
  height = 920,
  deviceScaleFactor = 1,
  collectErrors = true,
  // Settings merged into the stored ones before the app reads them, e.g.
  // { toolbarLayout: "classic" } for a script that clicks every tool on the bar.
  settings = undefined,
} = {}) {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor });
  if (settings) await context.addInitScript(withSettings, settings);
  const page = await context.newPage();
  const errors = [];
  if (collectErrors) {
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && !optionalAbsent(m) && errors.push(`[console] ${m.text()}`));
  } else {
    page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  }
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__openpoly, null, { timeout: 30000 });
  return { browser, context, page, errors, close: () => browser.close() };
}

/** A summary's names with its folded runs written out: `X/side{n} (n = 0–2, 5)`
 *  is X/side0, X/side1, X/side2 and X/side5 (see src/agent/nameRanges.ts). */
export function unfoldNames(names) {
  return names.flatMap((name) => {
    const m = /^(.*\{n\}.*) \(n = ([\d–, ]+)\)$/.exec(name);
    if (!m) return [name];
    return m[2].split(", ").flatMap((range) => {
      const [lo, hi = lo] = range.split("–").map(Number);
      return Array.from({ length: hi - lo + 1 }, (_, i) =>
        m[1].replace(/\{n([+-]\d+)?\}/g, (_all, d) => String(lo + i + Number(d ?? 0))),
      );
    });
  });
}

/** The app's agent bridge, plus the waits every script needs. */
export function openPoly(page) {
  /** Wait for the status chip to read a STABLE terminal state, and return it.
   *  "Stable" = the same terminal reading three polls running, which is what
   *  keeps StrictMode's remount-regen from being mistaken for the real one. */
  const waitIdle = async ({ iterations = 250, intervalMs = 300, stable = 3 } = {}) => {
    let run = 0;
    for (let i = 0; i < iterations; i++) {
      const s = (await page.locator(".status").textContent())?.trim() ?? "";
      run = /up to date|error|fail/i.test(s) ? run + 1 : 0;
      if (run >= stable) return s;
      await page.waitForTimeout(intervalMs);
    }
    return "TIMEOUT";
  };

  /** waitIdle, a beat, then waitIdle again — for the flows that kick off a
   *  SECOND regen once the first lands (a derived feature, a re-solve). */
  const settle = async (opts) => {
    await waitIdle(opts);
    await page.waitForTimeout(350);
    return waitIdle(opts);
  };

  const apply = (op) => page.evaluate((x) => window.__openpoly.apply(x), op);
  /** A part's scene summary comes with every face and edge name written out;
   *  pass `folded: true` for it as an agent gets it. */
  const read = async ({ folded, ...q }) => {
    const r = await page.evaluate((x) => window.__openpoly.read(x), q);
    if (q.read !== "sceneSummary" || folded || !Array.isArray(r?.bodies)) return r;
    const whole = (b) => ({ ...b, faces: unfoldNames(b.faces ?? []), edges: unfoldNames(b.edges ?? []) });
    return { ...r, bodies: r.bodies.map(whole) };
  };
  const scene = () => read({ read: "sceneSummary" });
  const doc = () => read({ read: "document" });
  const selection = () => read({ read: "selection" });

  return {
    page,
    waitIdle,
    settle,
    apply,
    read,
    scene,
    doc,
    selection,
    /** Feature list of the current document. */
    features: async () => (await doc()).features ?? [],
    /** Any feature the kernel flagged, as "<type>: <error>" strings. */
    featureErrors: async () => (await doc()).features?.filter((f) => f.error).map((f) => `${f.type}: ${f.error}`) ?? [],
    bodies: async () => (await scene()).bodies ?? [],
    bodyCount: async () => ((await scene()).bodies ?? []).length,
    newDocument: async (opts) => {
      const r = await apply({ op: "newDocument" });
      await settle(opts);
      return r;
    },
    /** Apply an op and wait for the regen it triggers. Returns the op result. */
    applySettled: async (op, opts) => {
      const r = await apply(op);
      await settle(opts);
      return r;
    },
    /** Canvas-relative screen point for a world coordinate — for real clicks. */
    screenOf: async (world) => {
      const box = await page.locator("canvas").first().boundingBox();
      const p = await page.evaluate((q) => window.__openpoly.worldToScreen(q), world);
      return { x: box.x + p.x, y: box.y + p.y };
    },
    // Fits the view first if the point is off-screen (see clickWorld below).
    clickWorld: async (world, pauseMs = 500) => {
      return clickWorld(page, world, { settleMs: pauseMs });
    },
  };
}

/** PASS/FAIL tally. `done()` prints the summary and exits non-zero on failure. */
export function checker() {
  let failures = 0;
  const check = (label, ok, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
    if (!ok) failures++;
    return ok;
  };
  return {
    check,
    get failures() {
      return failures;
    },
    done(extra = "") {
      console.log(`\n${failures ? `${failures} FAILURE(S)` : "all checks passed"}${extra ? ` — ${extra}` : ""}`);
      process.exit(failures ? 1 : 0);
    },
  };
}

/** Click the world point `p` ([x, y, z], mm) in the viewport. If it's off the
 *  canvas (a new document keeps the last view; entering a sketch zooms in) the
 *  view is fitted first: H (fit all), then scrolling out if that wasn't enough
 *  (in a sketch, H alone left the point off-screen). Throws, naming the point, if it's still off-screen, rather
 *  than clicking whatever happens to be at the clamped position.
 *  `canvas` defaults to the first <canvas>. Returns the page point clicked. */
export async function clickWorld(page, p, { canvas, settleMs = 250 } = {}) {
  const box = canvas ?? (await page.locator("canvas").first().boundingBox());
  const at = () => page.evaluate((q) => window.__openpoly.worldToScreen(q), p);
  const inside = (s) => s && s.x >= 4 && s.y >= 4 && s.x <= box.width - 4 && s.y <= box.height - 4;
  let s = await at();
  if (!inside(s)) {
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press("h");
    await page.waitForTimeout(900);
    s = await at();
  }
  for (let i = 0; i < 12 && !inside(s); i++) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(120);
    s = await at();
  }
  if (!inside(s)) throw new Error(`clickWorld: [${p.join(", ")}] is off-screen even after fitting the view`);
  const at_ = { x: box.x + s.x, y: box.y + s.y };
  await page.mouse.click(at_.x, at_.y);
  await page.waitForTimeout(settleMs);
  return at_;
}

/** How many pixels of a view's screenshot are the paths' purple. */
export async function pathPixels(page) {
  const png = (await page.locator(".viewport canvas").first().screenshot()).toString("base64");
  return page.evaluate(async (b64) => {
    const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
    const img = await createImageBitmap(blob);
    const c = new OffscreenCanvas(img.width, img.height).getContext("2d");
    c.drawImage(img, 0, 0);
    const { data } = c.getImageData(0, 0, img.width, img.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4)
      if (Math.abs(data[i] - 180) < 14 && Math.abs(data[i + 1] - 140) < 14 && data[i + 2] > 235) n++;
    return n;
  }, png);
}
