// Per-part build workers (src/kernel/isolatedBuild.ts, partBuilds.ts): an
// assembly whose part documents were never built on this device (a phone
// opening a shared assembly) builds each one in a worker of its own, one at a
// time, and ends that worker when its part is done — so the geometry engine's
// memory is the biggest single part's, not the sum of all of them.
//
// Checks: every source builds and is saved back; each build reports its own
// heap and the heaps don't add up from one part to the next; never more than
// one build worker alive at once; once the assembly is loaded only the main
// kernel worker is left.
//
// Then the failures (src/kernel/buildGuard.ts): one part's worker dies, another
// runs out of memory — each fails alone, the others still build and are saved,
// nothing half-built is saved, no worker is left over. And a part whose build
// was still running when the page died is skipped on the next load.
// NB if the local open-poly MCP hub is running, this headless tab connects to
// it and can take the bridge from your own tab; reload yours afterwards.
import { chromium } from "playwright";

const URL = process.env.URL ?? "http://localhost:5173/";
const SHOTS = process.env.SHOTS ?? ".";
const PARTS = 4;
const LOOSE = 4;
const browser = await chromium.launch(process.env.PW_EXE ? { executablePath: process.env.PW_EXE } : {});
const context = await browser.newContext({ viewport: { width: 1660, height: 920 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
const heaps = [];
const mainHeaps = [];
page.on("console", (m) => {
  const hit = /built a part in its own worker: (\d+) MB/.exec(m.text());
  if (hit) heaps.push(Number(hit[1]));
  const main = /\[kernel\] main worker: (\d+) MB/.exec(m.text());
  if (main) mainHeaps.push(Number(main[1]));
});
// Workers alive right now, and the most at once (the main kernel is one). Counted
// a moment after each one starts: the browser reports an ended worker a little
// late, so the last one can still seem to be there when the next begins.
const live = new Set();
let maxLive = 0;
page.on("worker", (w) => {
  live.add(w);
  setTimeout(() => (maxLive = Math.max(maxLive, live.size)), 1500);
  w.on("close", () => live.delete(w));
});
// ?memdebug: the app logs the engine's heap after each build.
await page.goto(`${URL}?memdebug`, { waitUntil: "domcontentloaded" });

const waitIdle = async () => {
  let stable = 0;
  for (let i = 0; i < 400; i++) {
    const s = (await page.locator(".status").textContent())?.trim() ?? "";
    stable = /up to date|error/i.test(s) ? stable + 1 : 0;
    if (stable >= 3) return;
    await page.waitForTimeout(300);
  }
  throw new Error("app never settled");
};
await waitIdle();
await page.waitForFunction(() => window.__openpoly);

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const apply = (op) => page.evaluate((o) => window.__openpoly.apply(o), op);
const rename = async (name) => {
  await page.locator(".doc-title").click();
  await page.locator(".doc-title").fill(name);
  await page.locator(".doc-title").press("Enter");
};
const switchedFrom = async (was) => {
  await page.waitForFunction((t) => document.querySelector(".doc-title")?.value !== t, was, { timeout: 90000 });
  await waitIdle();
};
const rows = () => page.locator(".asm-row .solid-name").evaluateAll((els) => els.map((e) => e.value));

// --- Equal part documents, each heavy enough to grow the engine's heap ----
// A box with spheres cut from it, so the build does real boolean work too.
const names = Array.from({ length: PARTS }, (_, i) => `Heavy ${i + 1}`);
const doc0 = await page.evaluate(() => window.__openpoly.read({ read: "document" }));
for (const f of [...doc0.features].reverse()) await apply({ op: "delete", featureId: f.id });
for (const [i, name] of names.entries()) {
  if (i > 0) {
    const was = names[i - 1];
    await page.locator(".newdoc-btn").click();
    await switchedFrom(was);
  }
  await rename(name);
  let body = await apply({
    op: "addPrimitive",
    kind: "box",
    params: { width: "400", depth: "60", height: "60" },
  });
  for (let k = 0; k < 2; k++) {
    const s = await apply({ op: "addPrimitive", kind: "sphere", params: { radius: "20", x: String(-160 + 45 * k) } });
    // A boolean makes a new body: cut the next sphere from that.
    body = await apply({ op: "boolean", kind: "subtract", operands: [body.createdId, s.createdId] });
  }
  // Screws with modelled threads too: the engine starts out with 100 MB, and
  // it takes thousands of faces to need more. Every length is different, so no
  // part finds another's screw already built, but each part's add up to the same.
  for (let k = 0; k < LOOSE; k++)
    await apply({
      op: "addScrew",
      size: "M3",
      thread: "modelled",
      params: { length: String(20 + k * PARTS + ((i + k) % PARTS)) },
    });
  await waitIdle();
  const sum = await page.evaluate(() => window.__openpoly.read({ read: "sceneSummary" }));
  check(
    `"${name}" builds`,
    sum.bodies?.length === LOOSE + 1 && !Object.keys(sum.errors ?? {}).length,
    `${sum.bodies?.length} bodies, errors ${JSON.stringify(sum.errors)}`,
  );
}

// --- An assembly with one instance of each ----------------------------------
await page.locator(".split-btn-caret").click();
await page.locator(".split-btn .mt-menu button", { hasText: "Assembly" }).click();
await switchedFrom(names.at(-1));
await rename("Heavy assembly");
for (const name of names) {
  await page.locator(".asm-insert").click();
  await page.locator(".insert-doc", { hasText: name }).click();
  await page.locator(".insert-confirm").waitFor({ timeout: 30000 });
  await page.locator(".insert-confirm").click();
  await page.waitForTimeout(400);
}
check(
  "the assembly places every part",
  (await rows()).length === PARTS * (LOOSE + 1),
  `${(await rows()).length} instances`,
);
await page.waitForTimeout(1200); // autosave

// --- Make every part document "never built here", as from Drive -----------
const markUnbuilt = () =>
  page.evaluate(
    (ns) =>
      new Promise((resolve) => {
        const req = indexedDB.open("open-poly");
        req.onsuccess = () => {
          const t = req.result.transaction(["documents", "meta"], "readwrite");
          const docs = t.objectStore("documents");
          const meta = t.objectStore("meta");
          docs.getAll().onsuccess = (e) => {
            for (const r of e.target.result) {
              if (!ns.includes(r.name)) continue;
              delete r.meshes;
              docs.put(r);
              meta.get(r.id).onsuccess = (m) => meta.put({ ...m.target.result, unbuilt: true, partCount: 0 });
            }
          };
          t.oncomplete = () => resolve();
        };
      }),
    names,
  );
const asmId = await page.evaluate(() => localStorage.getItem("openpoly.activeDocId"));
const docIds = (await page.evaluate(() => window.__openpoly.read({ read: "documents" })))
  .filter((d) => names.includes(d.name))
  .map((d) => d.id);

// --- Control: the same builds, one after another, in ONE worker ------------
// Opening each part document builds it in the main kernel worker — the way
// an assembly's sources were all built before this change.
// A reload first, onto the first part, so the main worker starts empty.
await markUnbuilt();
await page.evaluate((id) => localStorage.setItem("openpoly.activeDocId", id), docIds[0]);
mainHeaps.length = 0;
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__openpoly);
await waitIdle();
for (const id of docIds.slice(1)) {
  await apply({ op: "openDocument", id });
  await waitIdle();
}
await page.waitForTimeout(500);
const oneWorker = mainHeaps.slice(-PARTS);
console.log(`control, one shared worker: ${oneWorker.map((h) => `${h} MB`).join(" → ")}`);
check(
  "control: in one shared worker the engine's memory climbs part after part",
  oneWorker.length === PARTS && oneWorker.at(-1) > oneWorker[0],
  oneWorker.join(", "),
);
await apply({ op: "openDocument", id: asmId });
await waitIdle();
await markUnbuilt();

// --- Reload with the assembly open: every part builds from scratch ---------
heaps.length = 0;
maxLive = 0;
const t0 = Date.now();
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__openpoly);
await page.waitForFunction((n) => document.querySelectorAll(".asm-row").length === n, PARTS * (LOOSE + 1), {
  timeout: 120000,
});
await waitIdle();
for (let i = 0; i < 400 && heaps.length < PARTS; i++) await page.waitForTimeout(300);
const seconds = ((Date.now() - t0) / 1000).toFixed(1);
await page.screenshot({ path: `${SHOTS}/part-build-workers.png` });

check(`each part built in its own worker (${seconds} s in all)`, heaps.length === PARTS, `${heaps.length} builds`);
check(
  "the engine's memory does not add up from part to part",
  heaps.length === PARTS && Math.max(...heaps) <= Math.min(...heaps) * 1.25,
  `heaps: ${heaps.map((h) => `${h} MB`).join(", ")}`,
);
check(
  "…and stays below the shared worker's",
  heaps.length === PARTS && oneWorker.length === PARTS && Math.max(...heaps) < oneWorker.at(-1),
  `peak ${Math.max(...heaps)} MB vs ${oneWorker.at(-1)} MB`,
);
// The main kernel worker plus at most one build worker at a time.
check(
  "never more than one build worker alive at once",
  maxLive === 2,
  `${maxLive} workers at most, incl. the main one`,
);
await page.waitForTimeout(500);
check("once loaded, the build workers are all gone", page.workers().length === 1, `${page.workers().length} alive`);
const saved = await page.evaluate(
  (ns) =>
    new Promise((resolve) => {
      const req = indexedDB.open("open-poly");
      req.onsuccess = () => {
        req.result.transaction("documents").objectStore("documents").getAll().onsuccess = (e) =>
          resolve(e.target.result.filter((r) => ns.includes(r.name)).map((r) => r.meshes?.length ?? 0));
      };
    }),
  names,
);
check(
  "every build is saved back to its document",
  saved.length === PARTS && saved.every((n) => n > 0),
  saved.join(", "),
);

// --- Failures: one worker dies, one runs out of memory ---------------------
// A second tab on the same storage, with Worker wrapped: the 2nd build worker
// is killed mid-build (as a phone kills one for its memory), the 3rd answers
// its build with emscripten's out-of-memory abort.
await markUnbuilt();
const faulty = await context.newPage();
faulty.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
await faulty.addInitScript(() => {
  const Real = window.Worker;
  let kernels = 0;
  window.Worker = class extends Real {
    constructor(url, opts) {
      super(url, opts);
      if (!String(url).includes("kernel/worker")) return;
      const n = kernels++; // 0 is the main kernel worker
      if (n === 2) {
        const post = this.postMessage.bind(this);
        this.postMessage = (m, t) => {
          post(m, t);
          if (m?.op !== "regenerate") return;
          setTimeout(() => {
            this.terminate();
            this.onerror?.(new ErrorEvent("error", { message: "simulated: worker killed" }));
          }, 50);
        };
      }
      if (n === 3) {
        let handler = null;
        Object.defineProperty(this, "onmessage", {
          set: (h) => (handler = h),
          get: () => handler,
        });
        this.addEventListener("message", (e) => {
          const d = e.data;
          const forged = d?.ok && d.op === "regenerate" ? { id: d.id, ok: false, error: "Aborted(OOM)" } : d;
          handler?.({ data: forged });
        });
      }
    }
  };
});
const faultHeaps = [];
faulty.on("console", (m) => {
  if (/built a part in its own worker/.test(m.text())) faultHeaps.push(m.text());
});
await faulty.goto(URL, { waitUntil: "domcontentloaded" });
await faulty.waitForFunction(() => window.__openpoly);
await faulty.waitForFunction((n) => document.querySelectorAll(".asm-row").length === n, PARTS * (LOOSE + 1), {
  timeout: 120000,
});
// Settled: every part either built or shows its problem.
for (let i = 0; i < 400; i++) {
  const bad = await faulty
    .locator(".asm-source.bad")
    .evaluateAll((els) => new Set(els.map((e) => e.getAttribute("title"))).size);
  if (faultHeaps.length + bad >= PARTS) break;
  await faulty.waitForTimeout(300);
}
await faulty.waitForTimeout(800);
const problems = await faulty
  .locator(".asm-source.bad")
  .evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute("title")))]);
const badRows = await faulty.locator(".asm-source.bad").count();
await faulty.screenshot({ path: `${SHOTS}/part-build-workers-failures.png` });
check(
  "a killed worker fails its part alone",
  problems.some((t) => /simulated: worker killed/.test(t)),
  JSON.stringify(problems),
);
check(
  "a part that ran out of memory says so",
  problems.some((t) => /Too big to build on this device/.test(t)),
  JSON.stringify(problems),
);
check(
  "only those two parts' instances show a problem",
  badRows === 2 * (LOOSE + 1),
  `${badRows} of ${PARTS * (LOOSE + 1)} rows`,
);
check("the other parts still built", faultHeaps.length === PARTS - 2, `${faultHeaps.length} builds`);
const faultSaved = await faulty.evaluate(
  (ns) =>
    new Promise((resolve) => {
      const req = indexedDB.open("open-poly");
      req.onsuccess = () => {
        req.result.transaction("documents").objectStore("documents").getAll().onsuccess = (e) =>
          resolve(e.target.result.filter((r) => ns.includes(r.name)).map((r) => r.meshes?.length ?? 0));
      };
    }),
  names,
);
check(
  "the built parts are saved, the failed ones aren't (nothing half-built)",
  faultSaved.filter((n) => n > 0).length === PARTS - 2 && faultSaved.filter((n) => n === 0).length === 2,
  faultSaved.join(", "),
);
check("no build worker is left over", faulty.workers().length === 1, `${faulty.workers().length} alive`);
// The summary line at the top of Instances: tap for the full reasons.
const summary = faulty.locator(".asm-problems-toggle");
check(
  "a summary line names how many part documents failed",
  (await summary.textContent())?.includes("2 part documents couldn't be built on this device"),
  await summary.textContent(),
);
await summary.click();
const reasons = await faulty.locator(".asm-problems li").evaluateAll((els) => els.map((e) => e.textContent));
await faulty.screenshot({ path: `${SHOTS}/part-build-workers-summary.png` });
check(
  "…tapped, it lists each one's reason in full and its instance count",
  reasons.length === 2 &&
    reasons.some((r) => /simulated: worker killed/.test(r)) &&
    reasons.some((r) => /Too big to build on this device: the geometry engine ran out of memory\./.test(r)) &&
    reasons.every((r) => r.includes(`${LOOSE + 1} instances`)),
  JSON.stringify(reasons),
);
// Try again: the wrapped Worker only breaks the 2nd and 3rd, so these build.
faultHeaps.length = 0;
await faulty.locator(".asm-problems-retry").click();
for (let i = 0; i < 400 && faultHeaps.length < 2; i++) await faulty.waitForTimeout(300);
await faulty.waitForTimeout(800);
check(
  "Try again builds them, and the summary goes",
  faultHeaps.length === 2 &&
    (await faulty.locator(".asm-problems").count()) === 0 &&
    (await faulty.locator(".asm-source.bad").count()) === 0,
  `${faultHeaps.length} builds, ${await faulty.locator(".asm-source.bad").count()} rows still bad`,
);
await faulty.close();

// --- A page that died mid-build skips that part next time -----------------
await markUnbuilt();
const lastId = docIds.at(-1);
const lastUpdated = await page.evaluate(
  (id) =>
    new Promise((resolve) => {
      const req = indexedDB.open("open-poly");
      req.onsuccess = () => {
        req.result.transaction("documents").objectStore("documents").get(id).onsuccess = (e) =>
          resolve(e.target.result.updatedAt);
      };
    }),
  lastId,
);
// The note a build leaves while it runs, as if the page was killed then. Left
// before the app starts in a fresh tab: a reload would fire pagehide, which
// wipes it (a reload isn't a crash).
const after = await context.newPage();
const afterHeaps = [];
after.on("console", (m) => {
  if (/built a part in its own worker/.test(m.text())) afterHeaps.push(m.text());
});
// Each page writes its own note; one from a page that's gone (it holds no
// Web Lock) is a crash.
await after.addInitScript(
  (key) => localStorage.setItem("openpoly.partBuild.running.gone-page", key),
  `${lastId}@${lastUpdated}`,
);
await page.goto("about:blank");
await after.goto(URL, { waitUntil: "domcontentloaded" });
await after.waitForFunction(() => window.__openpoly);
await after.waitForFunction((n) => document.querySelectorAll(".asm-row").length === n, PARTS * (LOOSE + 1), {
  timeout: 120000,
});
for (let i = 0; i < 400 && afterHeaps.length < PARTS - 1; i++) await after.waitForTimeout(300);
await after.waitForTimeout(800);
const skipped = await after
  .locator(".asm-source.bad")
  .evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute("title")))]);
const skippedName = (await after.evaluate(() => window.__openpoly.read({ read: "documents" }))).find(
  (d) => d.id === lastId,
)?.name;
check(
  "the part that was building when the page died is skipped",
  skipped.length === 1 && /stopped the page last time/.test(skipped[0]) && skipped[0].startsWith(`${skippedName}:`),
  JSON.stringify(skipped),
);
check("…and the rest build", afterHeaps.length === PARTS - 1, `${afterHeaps.length} builds`);
await after.waitForTimeout(500);
check("only the main worker is left", after.workers().length === 1, `${after.workers().length} alive`);
// A newer version of the skipped document (an edit in another tab, a Drive
// sync) gets a fresh try when the tab regains focus.
await after.evaluate(
  (id) =>
    new Promise((resolve) => {
      const req = indexedDB.open("open-poly");
      req.onsuccess = () => {
        const t = req.result.transaction(["documents", "meta"], "readwrite");
        const docs = t.objectStore("documents");
        const meta = t.objectStore("meta");
        docs.get(id).onsuccess = (e) => docs.put({ ...e.target.result, updatedAt: e.target.result.updatedAt + 1 });
        meta.get(id).onsuccess = (e) => meta.put({ ...e.target.result, updatedAt: e.target.result.updatedAt + 1 });
        t.oncomplete = () => resolve();
      };
    }),
  lastId,
);
afterHeaps.length = 0;
await after.evaluate(() => window.dispatchEvent(new Event("focus")));
for (let i = 0; i < 200 && afterHeaps.length < 1; i++) await after.waitForTimeout(300);
await after.waitForTimeout(800);
check(
  "a newer version of a failed part is tried again on focus",
  afterHeaps.length === 1 && (await after.locator(".asm-source.bad").count()) === 0,
  `${afterHeaps.length} builds, ${await after.locator(".asm-source.bad").count()} rows still bad`,
);
// --- Opening an assembly retires a main worker that grew -------------------
// (App.tsx, KernelClient.retire.) A tab whose main worker builds every part
// in turn (its heap only grows), then exports one as STL, slowed here so it's
// still running, and switches to the assembly at once: a fresh main worker
// takes over, the export still downloads from the old one, which then ends.
await after.close();
const slow = await context.newPage();
slow.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
const retireLog = [];
slow.on("console", (m) => {
  if (/retiring the main worker/.test(m.text())) retireLog.push({ text: m.text(), at: Date.now() });
});
const kernelWorkers = [];
slow.on("worker", (w) => {
  if (!w.url().includes("kernel/worker")) return;
  const rec = { closedAt: null };
  kernelWorkers.push(rec);
  w.on("close", () => (rec.closedAt = Date.now()));
});
await slow.addInitScript(() => {
  // Hold each export's answer for 20 s on its way to the app: leaving a heavy
  // part takes several.
  const Real = window.Worker;
  window.Worker = class extends Real {
    constructor(url, opts) {
      super(url, opts);
      if (!String(url).includes("kernel/worker")) return;
      let handler = null;
      Object.defineProperty(this, "onmessage", { set: (h) => (handler = h), get: () => handler });
      this.addEventListener("message", (e) => {
        if (e.data?.ok && e.data.op === "export") setTimeout(() => handler?.({ data: e.data }), 20000);
        else handler?.({ data: e.data });
      });
    }
  };
});
await slow.goto(URL, { waitUntil: "domcontentloaded" });
await slow.waitForFunction(() => window.__openpoly);
const slowApply = (op) => slow.evaluate((o) => window.__openpoly.apply(o), op);
const slowIdle = async () => {
  let stable = 0;
  for (let i = 0; i < 400; i++) {
    const s = (await slow.locator(".status").textContent())?.trim() ?? "";
    stable = /up to date|error/i.test(s) ? stable + 1 : 0;
    if (stable >= 3) return;
    await slow.waitForTimeout(300);
  }
  throw new Error("app never settled");
};
for (const id of docIds) {
  await slowApply({ op: "openDocument", id });
  await slowIdle();
}
check(
  "the badge shows the engine's memory with ?memdebug on",
  /engine now \d+ MB · peak \d+ MB \(\d+% of ~1\.5 GB\) · \d+ workers?/.test(
    (await slow.locator(".memory-badge").textContent()) ?? "",
  ),
  await slow.locator(".memory-badge").textContent(),
);
const download = slow.waitForEvent("download", { timeout: 90000 });
await slow.locator('.export-btn[title="Export STL"]').first().click();
await slow.waitForTimeout(300); // the export is under way in the main worker
await slowApply({ op: "openDocument", id: asmId });
const file = await download.catch(() => null);
const downloadedAt = Date.now();
await slowIdle();
await slow.waitForTimeout(1500);
console.log(`  ${retireLog.map((r) => r.text).join(" | ")}`);
check(
  "opening the assembly retires the grown main worker, its export still running",
  retireLog.length === 1 && /1 request\(s\) still running/.test(retireLog[0].text),
  retireLog.map((r) => r.text).join(" | ") || "no retirement",
);
check("…the export still downloads", !!file && /\.stl$/.test(file.suggestedFilename()), file?.suggestedFilename());
const retired = kernelWorkers[0];
check(
  "…and the old worker ends only after it has",
  !!retired?.closedAt && retired.closedAt >= downloadedAt - 500 && retired.closedAt > (retireLog[0]?.at ?? Infinity),
  JSON.stringify({ closedAt: retired?.closedAt, downloadedAt, retiredAt: retireLog[0]?.at }),
);
check(
  "a fresh main worker carries on alone",
  kernelWorkers.length >= 2 && kernelWorkers.filter((w) => !w.closedAt).length === 1,
  `${kernelWorkers.length} kernel workers seen, ${kernelWorkers.filter((w) => !w.closedAt).length} alive`,
);
check(
  "…and the assembly still opens with every part",
  (await slow.locator(".asm-row").count()) === PARTS * (LOOSE + 1) &&
    (await slow.locator(".asm-source.bad").count()) === 0,
  `${await slow.locator(".asm-row").count()} rows`,
);
await slow.screenshot({ path: `${SHOTS}/part-build-workers-retire.png` });

// Leave this browser profile as it was for the next run.
await slow.evaluate(() => localStorage.removeItem("openpoly.partBuild.crashed"));

await browser.close();
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
