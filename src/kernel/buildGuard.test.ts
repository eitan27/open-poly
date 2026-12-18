import { describe, expect, it } from "vitest";
import { buildGuard, buildKey, isOutOfMemory, type GuardStore } from "./buildGuard";

function memoryStore(): GuardStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

describe("buildGuard", () => {
  it("a build that finished leaves nothing behind", () => {
    const store = memoryStore();
    const g = buildGuard(store);
    g.begin("a@1");
    g.end("a@1");
    expect(buildGuard(store).crashedBefore("a@1")).toBe(false);
  });

  it("a page that died mid-build marks that build as crashed on the next load", () => {
    const store = memoryStore();
    buildGuard(store).begin("a@1"); // ...and the page is killed here
    const next = buildGuard(store);
    expect(next.crashedBefore("a@1")).toBe(true);
    expect(next.crashedBefore("b@1")).toBe(false);
    // A new save of the same document gets a fresh try.
    expect(next.crashedBefore("a@2")).toBe(false);
  });

  it("reloading or closing the page mid-build is not a crash", () => {
    const store = memoryStore();
    const g = buildGuard(store);
    g.begin("a@1");
    g.leaving();
    expect(buildGuard(store).crashedBefore("a@1")).toBe(false);
  });

  it("ending a build that isn't the one running leaves the running note alone", () => {
    const store = memoryStore();
    const g = buildGuard(store);
    g.begin("b@1");
    g.end("a@1");
    expect(buildGuard(store).crashedBefore("b@1")).toBe(true);
  });

  it("keeps a bounded list and survives junk in storage", () => {
    const store = memoryStore();
    store.setItem("openpoly.partBuild.crashed", "not json");
    expect(buildGuard(store).crashedBefore("x")).toBe(false);
    for (let i = 0; i < 60; i++) buildGuard(store).begin(`d@${i}`);
    const g = buildGuard(store);
    expect(g.crashedBefore("d@59")).toBe(true);
    expect(g.crashedBefore("d@0")).toBe(false);
  });

  it("forget gives a crashed build another try", () => {
    const store = memoryStore();
    buildGuard(store).begin("a@1");
    const g = buildGuard(store);
    g.forget("a@1");
    expect(g.crashedBefore("a@1")).toBe(false);
    expect(buildGuard(store).crashedBefore("a@1")).toBe(false);
  });

  it("works with no storage at all", () => {
    const g = buildGuard(null);
    g.begin("a@1");
    expect(g.crashedBefore("a@1")).toBe(false);
  });
});

describe("isOutOfMemory", () => {
  it.each([
    "OCCT Standard_OutOfMemory (exception 123)",
    "Aborted(OOM). Build with -sASSERTIONS for more info.",
    "Cannot enlarge memory arrays to size 2147549184 bytes",
    "memory access out of bounds",
    "Out of bounds memory access (evaluating 'a[b]')",
  ])("recognises %s", (m) => expect(isOutOfMemory(m)).toBe(true));
  it("ignores ordinary modelling failures", () => {
    expect(isOutOfMemory("OCCT StdFail_NotDone (exception 9)")).toBe(false);
    expect(isOutOfMemory("Boolean produced no solid")).toBe(false);
  });
  it("buildKey ties a key to one save", () => expect(buildKey("doc", 5)).toBe("doc@5"));
});
