// Geometry engine benchmark (how to use it: bench/README.md): how long OCCT/replicad takes to build each part
// document, how much memory it needs, and what it built. Run it on today's
// engine for a baseline, again after changing the engine, and compare:
//
//   npm run dev                                   (in another terminal)
//   npm run bench -- --label occt-7.6             → bench/results/<date>-occt-7.6.json
//   npm run bench -- --compare bench/results/A.json bench/results/B.json
//
// Models: every .zip / .openpoly.json in bench/models/ (git-ignored: put your
// own documents there, e.g. a folder's Export from the Documents dialog), or
// --models <file>. By default only the parts some assembly in the export uses
// are built (every part, when there is no assembly); --all builds every part. --only <text> keeps parts whose name
// holds it. --in <text,text> keeps parts used by an assembly whose name holds
// one of them (--in "feeder v2,feeder v3"). --runs <n> (default 5): each part is built n times, every time in
// a fresh worker, and the medians are reported.
//
// Times are the page's view through Chrome (headless), on this machine: only
// compare runs made on the same machine, with it otherwise idle. Geometry
// (faces, triangles, mesh volume, size) is compared too: a version change can
// alter what gets built, not only how fast.
//
// Reads bench.html from the dev server (URL, default http://localhost:5173/).
// That page doesn't load the app, so it doesn't touch your open tabs.
import { chromium } from "playwright";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(0)} ms`);
const fmtMB = (b) => (b == null ? "?" : `${Math.round(b / 2 ** 20)} MB`);
const pct = (a, b) => (a ? `${b >= a ? "+" : ""}${(((b - a) / a) * 100).toFixed(0)}%` : "");

if (flag("compare")) {
  const i = args.indexOf("--compare");
  const [a, b] = [args[i + 1], args[i + 2]];
  if (!a || !b) throw new Error("--compare needs two result files");
  compare(JSON.parse(readFileSync(a, "utf8")), JSON.parse(readFileSync(b, "utf8")));
  process.exit(0);
}

const URL = process.env.URL ?? "http://localhost:5173/";
/** A path under URL, whether or not that was given its trailing slash. */
const at = (path) => new globalThis.URL(path, URL.endsWith("/") ? URL : `${URL}/`).href;
const RUNS = Number(opt("runs", "5"));
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error("--runs needs a whole number, 1 or more");
const models = opt("models", null);
const files = models
  ? [models]
  : existsSync("bench/models")
    ? readdirSync("bench/models")
        .filter((f) => /\.(zip|json)$/i.test(f))
        .map((f) => join("bench/models", f))
    : [];
if (!files.length) throw new Error("No models: put a folder export (.zip) in bench/models/, or pass --models <file>");

const browser = await chromium.launch(process.env.PW_EXE ? { executablePath: process.env.PW_EXE } : {});
let page;
let crashed;
let crash;
await openPage();

const engine = engineVersions();
const result = {
  label: opt("label", "run"),
  date: new Date().toISOString(),
  runs: RUNS,
  engine,
  machine: machine(),
  browser: browser.version(),
  parts: [],
};

// Found out now, not after an hour of building.
const out = outputPath();

// A zip is an export of its own; loose files are read together.
const loose = files.filter((f) => !/\.zip$/i.test(f));
const groups = [...files.filter((f) => /\.zip$/i.test(f)).map((f) => [f]), ...(loose.length ? [loose] : [])];
for (const group of groups) {
  const title = group.length === 1 ? basename(group[0]) : `${group.length} documents`;
  // The export is handed to the page over a made-up URL, so it's never served
  // by the dev server.
  const load = async () => {
    const served = [];
    for (const [i, file] of group.entries()) {
      const url = at(`__bench/${i}`);
      await page.unroute(url);
      await page.route(url, (r) => r.fulfill({ body: readFileSync(file) }));
      served.push({ url, name: basename(file) });
    }
    return inPage((f) => window.__bench.load(f), served);
  };
  const { parts, errors } = await load();
  for (const e of errors) console.log(`  ! ${title}: ${e}`);
  const everyPart = flag("all") || !parts.some((p) => p.usedBy.length);
  const only = opt("only", null);
  const within = opt("in", null)
    ?.split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const picked = parts
    .filter((p) => everyPart || p.usedBy.length)
    .filter((p) => !only || p.name.toLowerCase().includes(only.toLowerCase()))
    .filter((p) => !within || p.usedBy.some((a) => within.some((w) => a.toLowerCase().includes(w))));
  console.log(`${title}: ${picked.length} part(s), ${RUNS} run(s) each`);
  for (const part of picked) {
    const builds = [];
    for (let r = 0; r < RUNS; r++) {
      try {
        builds.push(await inPage((id) => window.__bench.build(id), part.id));
      } catch (e) {
        builds.push({ error: String(e?.message ?? e) });
        // The parts after it get a page that works.
        if (crashed) {
          await openPage();
          await load();
        }
        break;
      }
    }
    const row = summarize(title, part, builds);
    result.parts.push(row);
    writeFileSync(out, JSON.stringify(result, null, 2)); // as it goes: a run can take an hour
    console.log(
      `  ${row.name.padEnd(44)} ${row.error ? `FAILED: ${row.error}` : `${fmtMs(row.wallMs).padStart(9)}  build ${fmtMs(row.buildMs)}, mesh ${fmtMs(row.meshMs)}, ${fmtMB(row.heapBytes)}${row.failed.length ? `, ${row.failed.length} feature(s) failed` : ""}`}`,
    );
  }
}
await browser.close();
if (!result.parts.length) {
  console.error("Nothing to build: no part matches (see --all, --only and --in).");
  process.exit(1);
}

const total = result.parts.reduce((s, p) => s + (p.wallMs ?? 0), 0);
console.log(`\nTotal ${fmtMs(total)} over ${result.parts.length} part(s) (medians).`);
console.log(`Wrote ${out}`);

/** Run something in the page. A call the page crashes during never settles by
 *  itself, so it ends with the page. */
function inPage(fn, arg) {
  return Promise.race([page.evaluate(fn, arg), crash]);
}

/** A fresh page with the benchmark on it, in place of the one there was. */
async function openPage() {
  await page?.close().catch(() => {});
  page = await browser.newPage();
  crashed = false;
  crash = new Promise((_, reject) => {
    page.on("crash", () => {
      crashed = true;
      reject(new Error("the page crashed"));
    });
  });
  crash.catch(() => {});
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  await page.goto(at("bench.html"));
  await page.waitForFunction(() => window.__bench, null, { timeout: 60_000 });
}

function summarize(title, part, builds) {
  const ok = builds.filter((b) => !b.error);
  const base = { file: title, id: part.id, name: part.name, usedBy: part.usedBy, features: part.features };
  // A part that builds only sometimes hasn't been built.
  const bad = builds.find((b) => b.error);
  if (bad) return { ...base, error: ok.length ? `${bad.error} (on run ${builds.indexOf(bad) + 1})` : bad.error };
  const med = (k) => median(ok.map((b) => b[k]));
  // The slowest features, by their median over the runs.
  const byFeature = new Map();
  for (const b of ok) for (const f of b.features) byFeature.set(f.id, [...(byFeature.get(f.id) ?? []), f]);
  const slowest = [...byFeature.values()]
    .map((fs) => ({ id: fs[0].id, name: fs[0].name, type: fs[0].type, ms: median(fs.map((f) => f.ms)) }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 5);
  return {
    ...base,
    wallMs: med("wallMs"),
    buildMs: med("buildMs"),
    meshMs: med("meshMs"),
    startupMs: med("startupMs"),
    spread: { min: Math.min(...ok.map((b) => b.wallMs)), max: Math.max(...ok.map((b) => b.wallMs)) },
    heapBytes: ok.at(-1).heapBytes,
    slowest,
    // The geometry is the same on every run: keep the last one.
    bodies: ok.at(-1).bodies,
    failed: ok.at(-1).failed,
  };
}

function compare(a, b) {
  console.log(`A: ${a.label} (${a.date.slice(0, 10)}, ${a.engine?.replicad ?? "?"} / ${a.engine?.opencascade ?? "?"})`);
  console.log(`B: ${b.label} (${b.date.slice(0, 10)}, ${b.engine?.replicad ?? "?"} / ${b.engine?.opencascade ?? "?"})`);
  if (["cpu", "platform", "arch"].some((k) => a.machine?.[k] !== b.machine?.[k]))
    console.log("! Different machines: the times aren't comparable.");
  // By document, whatever the export was called.
  const key = (p) => p.id;
  const inA = new Set(a.parts.map(key));
  const inB = new Map(b.parts.map((p) => [key(p), p]));
  let ta = 0;
  let tb = 0;
  const changed = [];
  let uncompared = 0;
  for (const pa of a.parts) {
    const pb = inB.get(key(pa));
    if (!pb) {
      uncompared++;
      console.log(`  ${pa.name}: not in B`);
      continue;
    }
    if (pa.error || pb.error) {
      uncompared++;
      console.log(
        `  ${pa.name}: ${pa.error ? `A failed (${pa.error})` : "A ok"}, ${pb.error ? `B failed (${pb.error})` : "B ok"}`,
      );
      continue;
    }
    ta += pa.wallMs;
    tb += pb.wallMs;
    console.log(
      `  ${pa.name.padEnd(44)} ${fmtMs(pa.wallMs).padStart(9)} → ${fmtMs(pb.wallMs).padStart(9)} ${pct(pa.wallMs, pb.wallMs).padStart(5)}   ${fmtMB(pa.heapBytes)} → ${fmtMB(pb.heapBytes)}`,
    );
    const diff = geometryDiff(pa, pb);
    if (diff.length) changed.push(`${pa.name}: ${diff.join("; ")}`);
  }
  for (const pb of b.parts) {
    if (inA.has(key(pb))) continue;
    uncompared++;
    console.log(`  ${pb.name}: not in A`);
  }
  console.log(`\nTotal ${fmtMs(ta)} → ${fmtMs(tb)} ${pct(ta, tb)}`);
  console.log(
    changed.length ? `\nGeometry changed:\n  ${changed.join("\n  ")}` : "\nGeometry: the same in every part compared.",
  );
  if (uncompared) console.log(`! ${uncompared} part(s) couldn't be compared (above).`);
}

/** Each body of A with its counterpart in B. The pieces of a split body are
 *  numbered in whatever order the engine gave them, so those are paired by size
 *  and place, closest first. */
function matchBodies(as, bs) {
  const feature = (x) => x.id.split("#")[0];
  const apart = (x, y) =>
    Math.max(...x.bounds.map((v, i) => Math.abs(v - y.bounds[i]))) +
    Math.abs(Math.cbrt(x.volume) - Math.cbrt(y.volume));
  const pairs = as.flatMap((x) => bs.filter((y) => feature(y) === feature(x)).map((y) => [x, y, apart(x, y)]));
  const match = new Map();
  const taken = new Set();
  for (const [x, y] of pairs.sort((p, q) => p[2] - q[2])) {
    if (match.has(x) || taken.has(y)) continue;
    match.set(x, y);
    taken.add(y);
  }
  return match;
}

/** What differs between two runs' bodies of one part. Volumes and sizes are
 *  from meshes, so small moves (under 0.5% / 0.01 mm) are tessellation. */
function geometryDiff(pa, pb) {
  const out = [];
  const failing = (p, q) => p.failed.filter((f) => !q.failed.some((g) => g.id === f.id)).map((f) => f.name);
  const [broke, mended] = [failing(pb, pa), failing(pa, pb)];
  if (broke.length) out.push(`now failing: ${broke.join(", ")}`);
  if (mended.length) out.push(`no longer failing: ${mended.join(", ")}`);
  const match = matchBodies(pa.bodies, pb.bodies);
  for (const x of pa.bodies) {
    const y = match.get(x);
    if (!y) {
      out.push(`body ${x.name} missing`);
      continue;
    }
    if (x.faces !== y.faces) out.push(`${x.name} faces ${x.faces} → ${y.faces}`);
    if (Math.abs(y.volume - x.volume) > 0.005 * Math.max(x.volume, 1))
      out.push(`${x.name} volume ${x.volume.toFixed(0)} → ${y.volume.toFixed(0)} mm³`);
    if (x.bounds.some((v, i) => Math.abs(v - y.bounds[i]) > 0.01)) out.push(`${x.name} size changed`);
    const tri = (y.triangles - x.triangles) / Math.max(x.triangles, 1);
    if (Math.abs(tri) > 0.1) out.push(`${x.name} triangles ${x.triangles} → ${y.triangles}`);
  }
  if (pb.bodies.length > pa.bodies.length) out.push(`${pb.bodies.length - pa.bodies.length} extra body(ies)`);
  return out;
}

/** Where this run goes: --out, or a file named for the day and label that isn't
 *  there yet, so a second run never replaces the first. */
function outputPath() {
  const given = opt("out", null);
  const name = `${result.date.slice(0, 10)}-${result.label.replace(/[^\w.-]+/g, "-")}`;
  let path = given ?? join("bench/results", `${name}.json`);
  for (let n = 2; !given && existsSync(path); n++) path = join("bench/results", `${name}-${n}.json`);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

function engineVersions() {
  const v = (name) => {
    try {
      return JSON.parse(readFileSync(join("node_modules", name, "package.json"), "utf8")).version;
    } catch {
      return null;
    }
  };
  return { replicad: v("replicad"), opencascade: v("replicad-opencascadejs") ?? v("opencascade.js") };
}

function machine() {
  return { cpu: os.cpus()[0]?.model ?? null, platform: process.platform, arch: process.arch };
}
