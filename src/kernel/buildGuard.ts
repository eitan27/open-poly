// Keeps one part that's too big for this device from taking a whole assembly
// down with it.
//
// Most failures can be caught: a part's worker that runs out of memory either
// reports it (OCCT's Standard_OutOfMemory, an emscripten "Aborted(OOM)") or
// dies (its `error` event), and either way only that part fails. But a phone
// can also kill the WHOLE PAGE when it runs short, and no code survives that
// to catch it. So each part build leaves a note in localStorage while it runs:
// if a page loads and finds a note whose page is gone, that build never
// finished, and the part (as saved then) is skipped from now on instead of
// being built again into the same crash, every time the assembly opens.
//
// Each page writes its own note, and holds a Web Lock named for itself for as
// long as it lives: the browser lets go of it when the page dies, crash or not,
// so a note whose page still holds its lock belongs to a live tab (one building
// beside this one), not a crash. Reloading or closing the page mid-build fires
// `pagehide`, which wipes the note, so only a page that died without one counts
// as a crash; a page brought back from the back/forward cache writes it again.

/** The localStorage-like store this reads and writes (a stub in tests). */
export interface GuardStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length: number;
  key(index: number): string | null;
}

/** A page's note: `${RUNNING}${pageId}` = the build it's running. */
const RUNNING = "openpoly.partBuild.running.";
/** The one shared note an earlier build of this code wrote. */
const LEGACY_RUNNING = "openpoly.partBuild.running";
const CRASHED = "openpoly.partBuild.crashed";
/** Remember at most this many crashed builds (oldest dropped). */
const KEEP = 50;

export interface BuildGuard {
  /** True when building `key` stopped the page before. */
  crashedBefore(key: string): Promise<boolean>;
  /** Call as `key`'s build starts in its worker. */
  begin(key: string): void;
  /** Call as it ends, however it ended. */
  end(key: string): void;
  /** The page is going away on purpose: an unfinished build isn't a crash. */
  leaving(): void;
  /** The page came back (from the back/forward cache): its build, if one is
   *  still running, is guarded again. */
  resumed(): void;
  /** Give a build that crashed before another try (the user asked to). */
  forget(key: string): void;
}

export function buildGuard(
  store: GuardStore | null,
  page: {
    /** This page's id: its note's name. */
    id: string;
    /** Whether the page with this id is still open. Without a way to tell,
     *  every note left by another page counts as a crash. */
    alive?: (pageId: string) => Promise<boolean>;
  },
): BuildGuard {
  const note = RUNNING + page.id;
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
  // Notes left by pages that are gone: their builds never finished.
  const ready = (async () => {
    try {
      if (!store) return;
      store.removeItem(LEGACY_RUNNING);
      const notes: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k?.startsWith(RUNNING) && k !== note) notes.push(k);
      }
      for (const k of notes) {
        const owner = k.slice(RUNNING.length);
        if (page.alive && (await page.alive(owner).catch(() => false))) continue;
        const left = store.getItem(k);
        store.removeItem(k);
        if (!left) continue;
        const list = read().filter((c) => c !== left);
        list.push(left);
        store.setItem(CRASHED, JSON.stringify(list.slice(-KEEP)));
      }
    } catch {
      // As `safe`: no guarding.
    }
  })();
  let running: string | null = null;
  return {
    crashedBefore: async (key) => {
      await ready;
      return read().includes(key);
    },
    begin: (key) => {
      running = key;
      safe(() => store?.setItem(note, key));
    },
    end: (key) => {
      if (running !== key) return;
      running = null;
      safe(() => store?.removeItem(note));
    },
    leaving: () => safe(() => store?.removeItem(note)),
    resumed: () => {
      const key = running;
      if (key) safe(() => store?.setItem(note, key));
    },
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

const PAGE_LOCK = "openpoly-page-";

/** The app's guard, on this browser's localStorage. */
export const partBuildGuard: BuildGuard = (() => {
  let store: GuardStore | null = null;
  try {
    store = typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    store = null;
  }
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  // Held until the page dies: never released by this code.
  if (locks) void locks.request(PAGE_LOCK + id, () => new Promise<void>(() => {})).catch(() => undefined);
  const guard = buildGuard(store, {
    id,
    ...(locks
      ? {
          alive: async (pageId: string) =>
            ((await locks.query()).held ?? []).some((l) => l.name === PAGE_LOCK + pageId),
        }
      : {}),
  });
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", () => guard.leaving());
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) guard.resumed();
    });
  }
  return guard;
})();
