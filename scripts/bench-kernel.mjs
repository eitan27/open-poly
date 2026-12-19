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
// are built; --all builds every part. --only <text> keeps parts whose name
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
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";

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
const RUNS = Number(opt("runs", "5"));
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
const page = await (await browser.newContext()).newPage();
page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
await page.goto(new globalThis.URL("bench.html", URL).href);
await page.waitForFunction(() => window.__bench, null, { timeout: 60_000 });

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

for (const file of files) {
  // The export is handed to the page over a made-up URL, so it's never served
  // by the dev server.
  const served = `${URL}__bench/${encodeURIComponent(basename(file))}`;
  await page.route(served, (r) => r.fulfill({ body: readFileSync(file) }));
  const { parts, errors } = await page.evaluate(([u, n]) => window.__bench.load(u, n), [served, basename(file)]);
  for (const e of errors) console.log(`  ! ${basename(file)}: ${e}`);
  const only = opt("only", null);
  const within = opt("in", null)
    ?.split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const picked = parts
    .filter((p) => flag("all") || p.usedBy.length)
    .filter((p) => !only || p.name.toLowerCase().includes(only.toLowerCase()))
    .filter((p) => !within || p.usedBy.some((a) => within.some((w) => a.toLowerCase().includes(w))));
  console.log(`${basename(file)}: ${picked.length} part(s), ${RUNS} run(s) each`);
  for (const part of picked) {
    const builds = [];
    for (let r = 0; r < RUNS; r++) {
      try {
        builds.push(await page.evaluate((id) => window.__bench.build(id), part.id));
      } catch (e) {
        builds.push({ error: String(e?.message ?? e) });
        break;
      }
    }
    const row = summarize(file, part, builds);
    result.parts.push(row);
    console.log(
      `  ${row.name.padEnd(44)} ${row.error ? `FAILED: ${row.error}` : `${fmtMs(row.wallMs).padStart(9)}  build ${fmtMs(row.buildMs)}, mesh ${fmtMs(row.meshMs)}, ${fmtMB(row.heapBytes)}${row.failed.length ? `, ${row.failed.length} feature(s) failed` : ""}`}`,
    );
  }
}
await browser.close();

const total = result.parts.reduce((s, p) => s + (p.wallMs ?? 0), 0);
console.log(`\nTotal ${fmtMs(total)} over ${result.parts.length} part(s) (medians).`);
mkdirSync("bench/results", { recursive: true });
const out = opt("out", join("bench/results", `${result.date.slice(0, 10)}-${result.label}.json`));
writeFileSync(out, JSON.stringify(result, null, 2));
console.log(`Wrote ${out}`);

function summarize(file, part, builds) {
  const ok = builds.filter((b) => !b.error);
  const base = { file: basename(file), id: part.id, name: part.name, usedBy: part.usedBy, features: part.features };
  if (!ok.length) return { ...base, error: builds[0]?.error ?? "no build" };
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
  if (a.machine?.cpu !== b.machine?.cpu) console.log("! Different machines: the times aren't comparable.");
  const key = (p) => `${p.file}\u0000${p.id}`;
  const inB = new Map(b.parts.map((p) => [key(p), p]));
  let ta = 0;
  let tb = 0;
  const changed = [];
  for (const pa of a.parts) {
    const pb = inB.get(key(pa));
    if (!pb) {
      console.log(`  ${pa.name}: not in B`);
      continue;
    }
    if (pa.error || pb.error) {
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
  console.log(`\nTotal ${fmtMs(ta)} → ${fmtMs(tb)} ${pct(ta, tb)}`);
  console.log(
    changed.length ? `\nGeometry changed:\n  ${changed.join("\n  ")}` : "\nGeometry: the same in every part.",
  );
}

/** What differs between two runs' bodies of one part. Volumes and sizes are
 *  from meshes, so small moves (under 0.5% / 0.01 mm) are tessellation. */
function geometryDiff(pa, pb) {
  const out = [];
  if (pa.failed.length !== pb.failed.length) out.push(`failed features ${pa.failed.length} → ${pb.failed.length}`);
  const bb = new Map(pb.bodies.map((x) => [x.id, x]));
  for (const x of pa.bodies) {
    const y = bb.get(x.id);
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
  let cpu = null;
  try {
    cpu = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"], { encoding: "utf8" }).trim();
  } catch {
    /* not macOS */
  }
  return { cpu, platform: process.platform, arch: process.arch };
}
