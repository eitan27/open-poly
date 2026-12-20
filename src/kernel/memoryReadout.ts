// The geometry engine's memory across every worker this page runs: the main
// one, one it's retiring (KernelClient.retire) and a part build's
// (partBuilds.ts). Each worker's heap only grows until the worker ends, and
// they all count against one budget, the browser tab's: so the readout is
// their SUM, now and at its highest since the page loaded. Shown by the
// `?memdebug` badge (MemoryBadge.tsx).
//
// It counts the engine alone. The page's own memory (the meshes on screen,
// the drawing) is on top, and no browser tells a page how much that is.

export interface MemorySnapshot {
  /** Bytes the live workers' engines hold, summed (those that have reported). */
  now: number;
  /** The highest `now` since the page loaded. */
  peak: number;
  /** Workers alive, reported or not. */
  workers: number;
}

/** Planning figure for a whole tab on an iPhone: Safari kills a page's
 *  content process at about 1.5–2 GB, and lower on some devices. */
export const TAB_BUDGET_BYTES = 1.5 * 1024 ** 3;

export function memoryReadout() {
  const live = new Map<object, number | undefined>();
  let peak = 0;
  let snapshot: MemorySnapshot = { now: 0, peak: 0, workers: 0 };
  const listeners = new Set<() => void>();
  const changed = () => {
    let now = 0;
    for (const bytes of live.values()) now += bytes ?? 0;
    peak = Math.max(peak, now);
    snapshot = { now, peak, workers: live.size };
    for (const l of listeners) l();
  };
  return {
    /** A worker started. */
    add(owner: object) {
      if (live.has(owner)) return;
      live.set(owner, undefined);
      changed();
    },
    /** A worker's heap, as it last reported it. */
    report(owner: object, bytes: number) {
      if (!live.has(owner) || live.get(owner) === bytes) return;
      live.set(owner, bytes);
      changed();
    },
    /** A worker ended: its memory is freed. */
    remove(owner: object) {
      if (!live.delete(owner)) return;
      changed();
    },
    snapshot: (): MemorySnapshot => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** The page's one readout. */
export const engineMemory = memoryReadout();

/** A fresh engine's heap, for a worker that couldn't say (it loaded the
 *  engine itself): about what one reports once it's up. */
const FRESH_HEAP_FALLBACK = 100 * 1024 ** 2;

/** Whether a main worker is holding enough to be worth swapping for a fresh
 *  one when an assembly opens (KernelClient.retire): more than twice what a
 *  fresh one holds. While an assembly is open everything beyond that is idle,
 *  out of the one budget every worker and the page share, so there's no
 *  reason to keep it; the cost of a swap is only the cache of the part just
 *  left. */
export function worthRetiring(heapBytes: number | undefined, freshHeapBytes: number | undefined): boolean {
  return heapBytes !== undefined && heapBytes > 2 * (freshHeapBytes ?? FRESH_HEAP_FALLBACK);
}
