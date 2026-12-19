// Run kernel jobs one at a time, each in a kernel (worker) of its own that is
// thrown away the moment the job ends.
//
// Why: an OCCT WebAssembly heap can grow but never shrink — deleting shapes
// frees space INSIDE it, never back to the browser. When one long-lived worker
// builds every part document an assembly needs (a phone opening a shared
// assembly builds them all), its heap ends up as big as the SUM of what those
// builds needed, and a phone kills the tab. Terminating a worker is the only
// way to hand its heap back, so each build gets a fresh worker and ends it:
// the peak becomes the biggest single part instead.
//
// Jobs are strictly serialized — two at once would put two heaps in memory and
// defeat the point. (The callers fire their builds all at once and used to be
// serialized only by sharing one worker.)

export interface DisposableKernel {
  dispose(): void;
}

export type IsolatedRun<K> = <T>(job: (kernel: K) => Promise<T>) => Promise<T>;

/** A runner: `run(job)` waits for every earlier job to finish, spawns a fresh
 *  kernel, runs the job on it, and disposes of the kernel however it ended. */
export function isolatedRunner<K extends DisposableKernel>(spawn: () => K | Promise<K>): IsolatedRun<K> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: (kernel: K) => Promise<T>): Promise<T> => {
    const next = tail.then(async () => {
      const kernel = await spawn();
      try {
        return await job(kernel);
      } finally {
        kernel.dispose();
      }
    });
    // A failed job must not block the ones queued behind it.
    tail = next.catch(() => undefined);
    return next;
  };
}
