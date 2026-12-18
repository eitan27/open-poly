// Keeps one part that's too big for this device from taking a whole assembly
// down with it.
//
// Most failures can be caught: a part's worker that runs out of memory either
// reports it (OCCT's Standard_OutOfMemory, an emscripten "Aborted(OOM)") or
// dies (its `error` event), and either way only that part fails. But a phone
// can also kill the WHOLE PAGE when it runs short, and no code survives that
// to catch it. So each part build leaves a note in localStorage while it runs:
// if the page loads and finds the note still there, that build never finished,
// and the part (as saved then) is skipped from now on instead of being built
// again into the same crash, every time the assembly opens.
//
// Reloading or closing the page mid-build fires `pagehide`, which wipes the
// note, so only a page that died without one counts as a crash.

/** The localStorage-like store this reads and writes (a stub in tests). */
export interface GuardStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const RUNNING = "openpoly.partBuild.running";
const CRASHED = "openpoly.partBuild.crashed";
/** Remember at most this many crashed builds (oldest dropped). */
const KEEP = 50;

export interface BuildGuard {
  /** True when building `key` stopped the page before. */
  crashedBefore(key: string): boolean;
  /** Call as `key`'s build starts in its worker. */
  begin(key: string): void;
  /** Call as it ends, however it ended. */
  end(key: string): void;
  /** The page is going away on purpose: an unfinished build isn't a crash. */
  leaving(): void;
  /** Give a build that crashed before another try (the user asked to). */
  forget(key: string): void;
}

export function buildGuard(store: GuardStore | null): BuildGuard {
  const read = (): string[] => {
    try {
      const list: unknown = JSON.parse(store?.getItem(CRASHED) ?? "[]");
      return Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
    } catch {
      return [];
    }
  };
  const safe = (fn: () => void) => {
    try {
      fn();
    } catch {
      // Storage full or blocked: the guard just stops guarding.
    }
  };
  // A note left by the last page: its build never finished.
  safe(() => {
    const left = store?.getItem(RUNNING);
    if (!left) return;
    store?.removeItem(RUNNING);
    const list = read().filter((k) => k !== left);
    list.push(left);
    store?.setItem(CRASHED, JSON.stringify(list.slice(-KEEP)));
  });
  return {
    crashedBefore: (key) => read().includes(key),
    begin: (key) => safe(() => store?.setItem(RUNNING, key)),
    end: (key) =>
      safe(() => {
        if (store?.getItem(RUNNING) === key) store.removeItem(RUNNING);
      }),
    leaving: () => safe(() => store?.removeItem(RUNNING)),
    forget: (key) =>
      safe(() => {
        const list = read();
        if (list.includes(key)) store?.setItem(CRASHED, JSON.stringify(list.filter((k) => k !== key)));
      }),
  };
}

/** The key a part build is guarded under: the document as it was saved, so an
 *  edit to it (which may well fix it) gets a fresh try. */
export function buildKey(docId: string, updatedAt: number): string {
  return `${docId}@${updatedAt}`;
}

/** True when a kernel error means the engine ran out of memory, in any of the
 *  ways OCCT, emscripten or the browser say so. */
export function isOutOfMemory(message: string): boolean {
  return /OutOfMemory|out of memory|Aborted\(OOM\)|Cannot enlarge memory|memory access out of bounds|Out of bounds memory/i.test(
    message,
  );
}

/** What a part that ran out of memory says in the assembly's Instances list. */
export const TOO_BIG = "Too big to build on this device: the geometry engine ran out of memory.";
/** What a part that stopped the page before says there instead. */
export const CRASHED_BEFORE =
  "Building it stopped the page last time on this device, so it was skipped. Open it on its own to build it, then come back.";

/** The app's guard, on this browser's localStorage. */
export const partBuildGuard: BuildGuard = (() => {
  let store: GuardStore | null = null;
  try {
    store = typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    store = null;
  }
  const guard = buildGuard(store);
  if (typeof window !== "undefined") window.addEventListener("pagehide", () => guard.leaving());
  return guard;
})();
