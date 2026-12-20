// Assemblies: parts saved by an earlier version of the engine. Their builds
// (no BUILD_VERSION on the mesh) are shown as they are when the assembly opens,
// and made again behind it: once, and without counting as an edit. NB if the
// local open-poly MCP hub is running, this headless tab connects to it and can
// take the bridge from your own tab; reload yours after.
import { launch, openPoly, checker } from "./lib/harness.mjs";

const { page, errors, close } = await launch();
// How many workers each page load starts: one per part it builds, and its own.
await page.addInitScript(() => {
  const Real = window.Worker;
  window.__workers = 0;
  window.Worker = class extends Real {
    constructor(...a) {
      super(...a);
      window.__workers++;
    }
  };
});
const op = openPoly(page);
const { check, done } = checker();

await op.applySettled({ op: "newDocument", name: "Old plate" });
await op.applySettled({ op: "addPrimitive", kind: "box", params: { width: "40", depth: "40", height: "10" } });
await op.applySettled({ op: "newDocument", name: "Old pin" });
await op.applySettled({ op: "addPrimitive", kind: "cylinder", params: { radius: "3", height: "20" } });
await op.applySettled({ op: "newDocument", name: "Old builds", kind: "assembly" });
for (const name of ["Old plate", "Old pin"]) {
  await page.locator(".asm-insert").click();
  await page.locator(".insert-doc", { hasText: name }).click();
  await page.locator(".insert-confirm").click({ timeout: 30000 });
  await page.locator(".insert-dialog").waitFor({ state: "detached" });
}

/** Every saved document; `age` first makes the two parts an earlier engine's. */
const records = (age = false) =>
  page.evaluate(
    (age) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("open-poly");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("documents", age ? "readwrite" : "readonly");
          const store = tx.objectStore("documents");
          const all = store.getAll();
          all.onsuccess = () => {
            for (const d of age ? all.result : []) {
              if (!/^Old (plate|pin)$/.test(d.name)) continue;
              for (const m of d.meshes) delete m.mesh.build;
              store.put(d);
            }
          };
          tx.oncomplete = () => {
            open.result.close();
            resolve(
              all.result.map((d) => ({
                name: d.name,
                at: d.updatedAt,
                builds: d.meshes?.map((m) => m.mesh.build ?? 0),
                instances: d.assembly?.instances.length,
              })),
            );
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    age,
  );
/** Poll the records until `ok`; returns the last read either way. */
const until = async (ok, tries = 300) => {
  let r = await records();
  for (let i = 0; i < tries && !ok(r); i++) {
    await page.waitForTimeout(100);
    r = await records();
  }
  return r;
};
const partsOf = (r) => r.filter((d) => /^Old (plate|pin)$/.test(d.name));
const current = (r) =>
  partsOf(r).length === 2 && partsOf(r).every((p) => p.builds?.length && p.builds.every((b) => b > 0));
const open = async () => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__openpoly);
  await page.locator(".asm-source").nth(1).waitFor({ timeout: 60000 });
  await op.settle();
  return page.locator(".doc-title").inputValue();
};

// The assembly itself has to be saved: it's what reopens.
const before = await until((r) => current(r) && r.some((d) => d.name === "Old builds" && d.instances === 2));
check("parts are saved with the engine's version", current(before), JSON.stringify(partsOf(before)));
const aged = partsOf(await records(true));
check(
  "(made an earlier engine's)",
  partsOf(await records()).every((p) => p.builds.every((b) => b === 0)),
  `${aged.length} parts`,
);

check("the assembly reopens", (await open()) === "Old builds");
const after = await until(current);
check("opening it makes both parts again", current(after), JSON.stringify(partsOf(after)));
check(
  "…which isn't an edit of them",
  partsOf(after).every((p) => before.find((b) => b.name === p.name).at === p.at),
);
check("no part shows a problem", (await page.locator(".asm-source.bad, .asm-problems").count()) === 0);
const first = await page.evaluate(() => window.__workers);

await open();
const second = await page.evaluate(() => window.__workers);
check("opening it again builds nothing", first - second === 2, `${first} workers, then ${second}`);
// A dev server without `dev:api` beside it answers /api with 502s.
const real = errors.filter((e) => !/Failed to load resource.*502/.test(e));
check("no page errors", real.length === 0, real.join("; "));
await close();
done();
