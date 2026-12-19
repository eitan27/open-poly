// The app's one queue of throwaway build workers (isolatedBuild.ts): every
// part document built outside the open one (an assembly's sources, an inserted
// part, a share update's check) goes through it, one at a time, each in a
// fresh worker that is ended when its build is done.
import { isolatedRunner } from "./isolatedBuild";
import { KernelClient } from "./KernelClient";
import { kernelWasmModule } from "./wasmModule";

// A build worker silent for this long has died without saying so (a browser
// can kill one for its memory with no `error` event): its part fails, and the
// queue moves on. A healthy worker says nothing while it's inside one feature
// (OCCT runs synchronously, so it can't post a heartbeat), and one big boolean
// or loft on a slow phone can take minutes: so this is long, and a dead
// worker is rare enough that waiting it out is the cheaper mistake.
const SILENT_WORKER_MS = 10 * 60_000;

export const runIsolated = isolatedRunner(
  () => new KernelClient({ module: kernelWasmModule(), idleTimeoutMs: SILENT_WORKER_MS }),
);

/** A byte count as megabytes, for memory readouts. */
export function formatMB(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** Show the geometry engine's memory on the build progress card. Turned on
 *  by opening the app with `?memdebug` (remembered on this device; `?memdebug=0`
 *  turns it off) — for checking a phone's builds without a debugger. */
export const MEMORY_DEBUG = (() => {
  try {
    const flag = new URLSearchParams(location.search).get("memdebug");
    if (flag !== null) localStorage.setItem("openpoly.memdebug", flag === "0" ? "0" : "1");
    return localStorage.getItem("openpoly.memdebug") === "1";
  } catch {
    return false;
  }
})();
