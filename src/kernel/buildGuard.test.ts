import { describe, expect, it } from "vitest";
import { buildGuard, buildKey, isOutOfMemory, type GuardStore } from "./buildGuard";

function memoryStore(): GuardStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
  };
}

let pages = 0;
/** A guard for a new page on `store`; `live` lists the pages still open. */
const pageOn = (store: GuardStore | null, live?: Set<string>) =>
  buildGuard(store, {
    id: `p${++pages}`,
    ...(live ? { alive: async (id: string) => live.has(id) } : {}),
  });

describe("buildGuard", () => {
  it("a build that finished leaves nothing behind", async () => {
    const store = memoryStore();
    const g = pageOn(store);
    g.begin("a@1");
    g.end("a@1");
    expect(await pageOn(store).crashedBefore("a@1")).toBe(false);
  });

  it("a page that died mid-build marks that build as crashed on the next load", async () => {
    const store = memoryStore();
    pageOn(store).begin("a@1"); // ...and the page is killed here
    const next = pageOn(store);
    expect(await next.crashedBefore("a@1")).toBe(true);
    expect(await next.crashedBefore("b@1")).toBe(false);
    // A new save of the same document gets a fresh try.
    expect(await next.crashedBefore("a@2")).toBe(false);
  });

  it("a build still running in another open tab is not a crash", async () => {
    const store = memoryStore();
    const live = new Set<string>();
    const first = pageOn(store, live);
    live.add(`p${pages}`);
    first.begin("a@1");
    const second = pageOn(store, live);
    expect(await second.crashedBefore("a@1")).toBe(false);
    // ...and that tab's note is left for it to clear.
    first.end("a@1");
    expect([...store.data.keys()].some((k) => k.startsWith("openpoly.partBuild.running"))).toBe(false);
  });

  it("…but once that tab has died it is", async () => {
    const store = memoryStore();
    const live = new Set<string>();
    pageOn(store, live).begin("a@1"); // never marked live: it's gone
    expect(await pageOn(store, live).crashedBefore("a@1")).toBe(true);
  });

  it("reloading or closing the page mid-build is not a crash", async () => {
    const store = memoryStore();
    const g = pageOn(store);
    g.begin("a@1");
    g.leaving();
    expect(await pageOn(store).crashedBefore("a@1")).toBe(false);
  });

  it("a page back from the back/forward cache guards its build again", async () => {
    const store = memoryStore();
    const g = pageOn(store);
    g.begin("a@1");
    g.leaving();
    g.resumed(); // ...and then the page is killed
    expect(await pageOn(store).crashedBefore("a@1")).toBe(true);
  });

  it("resuming with no build running writes nothing", async () => {
    const store = memoryStore();
    const g = pageOn(store);
    g.begin("a@1");
    g.end("a@1");
    g.resumed();
    expect(await pageOn(store).crashedBefore("a@1")).toBe(false);
  });

  it("ending a build that isn't the one running leaves the running note alone", async () => {
    const store = memoryStore();
    const g = pageOn(store);
    g.begin("b@1");
    g.end("a@1");
    expect(await pageOn(store).crashedBefore("b@1")).toBe(true);
  });

  it("clears the shared note an earlier build of the app wrote", async () => {
    const store = memoryStore();
    store.setItem("openpoly.partBuild.running", "a@1");
    expect(await pageOn(store).crashedBefore("a@1")).toBe(false);
    expect(store.getItem("openpoly.partBuild.running")).toBe(null);
  });

  it("keeps a bounded list and survives junk in storage", async () => {
    const store = memoryStore();
    store.setItem("openpoly.partBuild.crashed", "not json");
    expect(await pageOn(store).crashedBefore("x")).toBe(false);
    for (let i = 0; i < 60; i++) {
      pageOn(store).begin(`d@${i}`);
      await pageOn(store).crashedBefore("x"); // the next load files it
    }
    const g = pageOn(store);
    expect(await g.crashedBefore("d@59")).toBe(true);
    expect(await g.crashedBefore("d@0")).toBe(false);
  });

  it("forget gives a crashed build another try", async () => {
    const store = memoryStore();
    pageOn(store).begin("a@1");
    const g = pageOn(store);
    expect(await g.crashedBefore("a@1")).toBe(true);
    g.forget("a@1");
    expect(await g.crashedBefore("a@1")).toBe(false);
    expect(await pageOn(store).crashedBefore("a@1")).toBe(false);
  });

  it("works with no storage at all", async () => {
    const g = pageOn(null);
    g.begin("a@1");
    expect(await g.crashedBefore("a@1")).toBe(false);
  });
});

describe("isOutOfMemory", () => {
  it.each([
    "OCCT Standard_OutOfMemory (exception 123)",
    "Aborted(OOM). Build with -sASSERTIONS for more info.",
    "Cannot enlarge memory arrays to size 2147549184 bytes",
    "memory access out of bounds",
    "Out of bounds memory access (evaluating 'a[b]')",
    "Out of memory: Cannot allocate Wasm memory for new instance",
  ])("recognises %s", (m) => expect(isOutOfMemory(m)).toBe(true));
  it("ignores ordinary modelling failures", () => {
    expect(isOutOfMemory("OCCT StdFail_NotDone (exception 9)")).toBe(false);
    expect(isOutOfMemory("Boolean produced no solid")).toBe(false);
  });
  it("buildKey ties a key to one save", () => expect(buildKey("doc", 5)).toBe("doc@5"));
});
