import { describe, expect, it } from "vitest";
import { memoryReadout, worthRetiring } from "./memoryReadout";

describe("memoryReadout", () => {
  it("sums the live workers, keeps the peak, and frees a worker's memory when it ends", () => {
    const r = memoryReadout();
    const main = {};
    const build = {};
    r.add(main);
    r.report(main, 100);
    r.add(build);
    expect(r.snapshot()).toEqual({ now: 100, peak: 100, workers: 2 });
    r.report(build, 50);
    expect(r.snapshot()).toEqual({ now: 150, peak: 150, workers: 2 });
    r.remove(build);
    expect(r.snapshot()).toEqual({ now: 100, peak: 150, workers: 1 });
  });

  it("ignores reports from workers it doesn't know (already ended)", () => {
    const r = memoryReadout();
    r.report({}, 10);
    expect(r.snapshot()).toEqual({ now: 0, peak: 0, workers: 0 });
  });

  it("tells subscribers about changes, and only changes", () => {
    const r = memoryReadout();
    const w = {};
    let calls = 0;
    const off = r.subscribe(() => calls++);
    r.add(w);
    r.report(w, 5);
    r.report(w, 5);
    expect(calls).toBe(2);
    off();
    r.remove(w);
    expect(calls).toBe(2);
  });
});

describe("worthRetiring", () => {
  const MB = 1024 ** 2;
  it("retires a worker holding more than twice a fresh one", () => {
    expect(worthRetiring(90 * MB, 30 * MB)).toBe(true);
    expect(worthRetiring(50 * MB, 30 * MB)).toBe(false);
  });
  it("falls back to a typical fresh size when the worker couldn't say", () => {
    expect(worthRetiring(220 * MB, undefined)).toBe(true);
    expect(worthRetiring(150 * MB, undefined)).toBe(false);
  });
  it("never retires a worker that hasn't reported yet", () => expect(worthRetiring(undefined, 30 * MB)).toBe(false));
});
