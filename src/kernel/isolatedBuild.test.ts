import { describe, expect, it } from "vitest";
import { isolatedRunner } from "./isolatedBuild";

/** A fake kernel that records its lifetime. */
function fakes() {
  const log: string[] = [];
  let live = 0;
  let maxLive = 0;
  let n = 0;
  const spawn = () => {
    const id = ++n;
    live++;
    maxLive = Math.max(maxLive, live);
    log.push(`spawn ${id}`);
    return {
      id,
      dispose() {
        live--;
        log.push(`dispose ${id}`);
      },
    };
  };
  return { spawn, log, stats: () => ({ live, maxLive, spawned: n }) };
}

const tick = () => new Promise((r) => setTimeout(r, 1));

describe("isolatedRunner", () => {
  it("gives every job a fresh kernel and disposes it afterwards", async () => {
    const f = fakes();
    const run = isolatedRunner(f.spawn);
    const ids = await Promise.all([1, 2, 3].map(() => run(async (k) => (await tick(), k.id))));
    expect(ids).toEqual([1, 2, 3]);
    expect(f.stats()).toEqual({ live: 0, maxLive: 1, spawned: 3 });
  });

  it("never has two kernels alive at once, even when jobs are fired together", async () => {
    const f = fakes();
    const run = isolatedRunner(f.spawn);
    await Promise.all(Array.from({ length: 6 }, () => run(async () => tick())));
    expect(f.stats().maxLive).toBe(1);
    // Each kernel is gone before the next one starts.
    expect(f.log.slice(0, 4)).toEqual(["spawn 1", "dispose 1", "spawn 2", "dispose 2"]);
  });

  it("disposes the kernel when a job fails, and keeps running later jobs", async () => {
    const f = fakes();
    const run = isolatedRunner(f.spawn);
    const failed = run(async () => {
      await tick();
      throw new Error("OCCT Standard_OutOfMemory");
    });
    const after = run(async (k) => k.id);
    await expect(failed).rejects.toThrow("OutOfMemory");
    await expect(after).resolves.toBe(2);
    expect(f.stats()).toEqual({ live: 0, maxLive: 1, spawned: 2 });
  });

  it("runs jobs in the order they were asked for", async () => {
    const f = fakes();
    const run = isolatedRunner(f.spawn);
    const order: number[] = [];
    await Promise.all(
      [30, 1, 10].map((ms, i) =>
        run(async () => {
          await new Promise((r) => setTimeout(r, ms));
          order.push(i);
        }),
      ),
    );
    expect(order).toEqual([0, 1, 2]);
  });
});
