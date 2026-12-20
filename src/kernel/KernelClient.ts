// Main-thread implementation of the Kernel facade. Spawns the worker and
// correlates request/response pairs by id, exposing a clean Promise API.

import type {
  ExportFormat,
  InterferenceDoc,
  InterferencePair,
  InterferenceResult,
  Kernel,
  RegenFeatureResult,
  RegenOutcome,
  RegenStep,
  ResolvedFeature,
} from "./types";
import type { KernelRequest, KernelResponse } from "./protocol";
import { engineMemory } from "./memoryReadout";

/** How long a retired worker (see retire) may sit silent with work pending
 *  before it's taken for dead and ended anyway. */
const RETIRED_SILENCE_MS = 10 * 60_000;
/** What a request to a worker that has already ended gets, at once. */
const ENDED = "The geometry engine was restarted: try again.";

type Pending =
  | {
      op: "regenerate";
      resolve: (value: RegenOutcome) => void;
      reject: (reason: Error) => void;
      onProgress?: (result: RegenFeatureResult) => void;
      onMeshProgress?: (featureId: string, done: number, total: number) => void;
      onStep?: (step: RegenStep) => void;
    }
  | { op: "export"; resolve: (value: Blob) => void; reject: (reason: Error) => void }
  | { op: "interfere"; resolve: (value: InterferenceResult[][]) => void; reject: (reason: Error) => void };

export class KernelClient implements Kernel {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  /** Settles once the worker has been sent its precompiled module (or there
   *  is none): every request is posted after it, so "init" always comes first. */
  private initSent: Promise<void>;
  private disposed = false;
  /** See the constructor's `idleTimeoutMs`. */
  private idleTimeoutMs: number | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set by retire(): end once the last pending request is answered. */
  private retiring = false;
  private heap: number | undefined;
  private freshHeap: number | undefined;

  /** `module`: a precompiled OCCT module (wasmModule.ts), or a promise of one,
   *  for the worker to instantiate instead of fetching and compiling the .wasm
   *  itself. Requests made before it arrives wait for it.
   *  `idleTimeoutMs`: fail every pending request once the worker has said
   *  nothing for this long while work is pending. A worker the browser killed
   *  can vanish without an `error` event, and a request to it would then wait
   *  forever (and, in a queue, everything behind it). */
  constructor(
    opts: {
      module?: WebAssembly.Module | null | Promise<WebAssembly.Module | null>;
      idleTimeoutMs?: number;
    } = {},
  ) {
    this.idleTimeoutMs = opts.idleTimeoutMs;
    engineMemory.add(this);
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
    });
    this.initSent = Promise.resolve(opts.module)
      .then((module) => {
        if (!module || this.disposed) return;
        const init: KernelRequest = { id: this.nextId++, op: "init", module };
        this.worker.postMessage(init);
      })
      .catch(() => undefined);
    this.worker.onmessage = (event: MessageEvent<KernelResponse>) => {
      const res = event.data;
      this.armIdle();
      const heap = (res as { heapBytes?: number }).heapBytes;
      if (typeof heap === "number") {
        this.heap = heap;
        engineMemory.report(this, heap);
      }
      if (res.ok && res.op === "ready") {
        this.freshHeap = heap;
        return;
      }
      const p = this.pending.get(res.id);
      if (!p) return;
      // Progressive body results arrive before the final message — forward them
      // and keep the request pending (don't resolve or delete it yet).
      if (res.ok && res.op === "regenerate-progress") {
        if (p.op === "regenerate") p.onProgress?.(res.result);
        return;
      }
      if (res.ok && res.op === "regen-step") {
        if (p.op === "regenerate")
          p.onStep?.({
            phase: res.phase,
            index: res.index,
            total: res.total,
            featureId: res.featureId,
            ...(res.heapBytes !== undefined ? { heapBytes: res.heapBytes } : {}),
          });
        return;
      }
      if (res.ok && res.op === "mesh-progress") {
        if (p.op === "regenerate") p.onMeshProgress?.(res.featureId, res.done, res.total);
        return;
      }
      this.pending.delete(res.id);
      if (!res.ok) {
        p.reject(new Error(res.error));
      } else if (p.op === "regenerate" && res.op === "regenerate") {
        p.resolve({
          results: res.results,
          warnings: res.warnings,
          ...(res.heapBytes !== undefined ? { heapBytes: res.heapBytes } : {}),
          ...(res.profile ? { profile: res.profile } : {}),
        });
      } else if (p.op === "export" && res.op === "export") {
        p.resolve(res.blob);
      } else if (p.op === "interfere" && res.op === "interfere") {
        p.resolve(res.results);
      }
      this.endIfRetired();
    };
    // A failure while loading/evaluating the worker module (e.g. the WASM glue)
    // fires `error` rather than a message — surface it instead of hanging.
    this.worker.onerror = (event) => this.failAll(event.message || "worker error");
    this.worker.onmessageerror = () => this.failAll("worker message deserialization failed");
  }

  /** Post a request once "init" (if any) has gone. Callbacks on one promise
   *  run in the order they were added, so requests keep their order. */
  private send(req: KernelRequest): void {
    this.armIdle();
    void this.initSent.then(() => {
      if (!this.disposed) this.worker.postMessage(req);
    });
  }

  /** (Re)start the idle clock while anything is pending; stop it otherwise. */
  private armIdle(): void {
    if (this.idleTimeoutMs === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.disposed) return;
    // send() runs just before its request is added to `pending`: check then.
    queueMicrotask(() => {
      if (this.disposed || this.pending.size === 0 || this.idleTimer !== undefined) return;
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        if (this.pending.size > 0) this.failAll("The geometry engine stopped responding.");
      }, this.idleTimeoutMs);
    });
  }

  private failAll(message: string): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const error = new Error(message);
    for (const [, p] of this.pending) p.reject(error);
    this.pending.clear();
    this.endIfRetired();
  }

  /** The engine's heap as the worker last reported it (bytes). It only grows
   *  until the worker ends. */
  get heapBytes(): number | undefined {
    return this.heap;
  }

  /** The heap its engine started with, once it has loaded (bytes): what a
   *  fresh worker costs. Unknown when the worker loads the engine itself. */
  get freshHeapBytes(): number | undefined {
    return this.freshHeap;
  }

  /** Requests sent and not yet answered. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Take no new work (the caller has a fresh client for that), finish what's
   *  pending — an export still downloads — and then end, freeing the heap. A
   *  retired worker that falls silent with work pending is ended after a
   *  while, as if it had died. */
  retire(): void {
    if (this.disposed) return;
    this.retiring = true;
    this.idleTimeoutMs ??= RETIRED_SILENCE_MS;
    this.armIdle();
    this.endIfRetired();
  }

  private endIfRetired(): void {
    if (this.retiring && this.pending.size === 0) this.dispose();
  }

  regenerate(
    features: ResolvedFeature[],
    onProgress?: (result: RegenFeatureResult) => void,
    onMeshProgress?: (featureId: string, done: number, total: number) => void,
    onStep?: (step: RegenStep) => void,
  ): Promise<RegenOutcome> {
    const id = this.nextId++;
    const req: KernelRequest = { id, op: "regenerate", features };
    return new Promise<RegenOutcome>((resolve, reject) => {
      if (this.disposed) return reject(new Error(ENDED));
      this.pending.set(id, { op: "regenerate", resolve, reject, onProgress, onMeshProgress, onStep });
      this.send(req);
    });
  }

  exportBody(features: ResolvedFeature[], bodyId: string, format: ExportFormat): Promise<Blob> {
    const id = this.nextId++;
    const req: KernelRequest = { id, op: "export", features, bodyId, format };
    return new Promise<Blob>((resolve, reject) => {
      if (this.disposed) return reject(new Error(ENDED));
      this.pending.set(id, { op: "export", resolve, reject });
      this.send(req);
    });
  }

  interfere(docs: InterferenceDoc[], frames: InterferencePair[][], withMesh: boolean): Promise<InterferenceResult[][]> {
    const id = this.nextId++;
    const req: KernelRequest = { id, op: "interfere", docs, frames, withMesh };
    return new Promise<InterferenceResult[][]>((resolve, reject) => {
      if (this.disposed) return reject(new Error(ENDED));
      this.pending.set(id, { op: "interfere", resolve, reject });
      this.send(req);
    });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.idleTimer);
    this.worker.terminate();
    this.pending.clear();
    engineMemory.remove(this);
  }
}
