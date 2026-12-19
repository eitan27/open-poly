// Wire protocol between the main thread and the kernel Web Worker.
import type {
  ExportFormat,
  InterferenceDoc,
  InterferencePair,
  InterferenceResult,
  RegenFeatureResult,
  RegenProfile,
  RegenStep,
  ResolvedFeature,
} from "./types";

export type KernelRequest =
  // Sent first, before any other request, by a client given a precompiled
  // module (wasmModule.ts): the worker instantiates it instead of fetching and
  // compiling the .wasm itself. No reply.
  | { id: number; op: "init"; module: WebAssembly.Module }
  | { id: number; op: "regenerate"; features: ResolvedFeature[] }
  | { id: number; op: "export"; features: ResolvedFeature[]; bodyId: string; format: ExportFormat }
  | { id: number; op: "interfere"; docs: InterferenceDoc[]; frames: InterferencePair[][]; withMesh: boolean };

export type KernelResponse =
  // `warnings` are non-fatal, keyed by FEATURE id: references that had to be
  // re-matched geometrically (name churn from an upstream edit) or were lost.
  // `heapBytes`: the size of the worker's WASM heap when the regen finished.
  // A WASM heap only grows, so this is also its peak so far.
  | {
      id: number;
      ok: true;
      op: "regenerate";
      results: RegenFeatureResult[];
      warnings: Record<string, string>;
      heapBytes?: number;
      profile?: RegenProfile;
    }
  // Streamed ahead of the final "regenerate": one body's result the moment it's
  // meshed, so the viewport can paint the model progressively instead of waiting
  // for the whole fold. The final "regenerate" message is still authoritative
  // (it also removes bodies that no longer exist).
  | { id: number; ok: true; op: "regenerate-progress"; result: RegenFeatureResult }
  // Coarse progress while meshing a huge body face-by-face (a long import), so the
  // UI can show "processing N/M faces". `featureId` is the body being meshed.
  | { id: number; ok: true; op: "mesh-progress"; featureId: string; done: number; total: number }
  // Each timeline step as it starts, then each body as it's meshed (RegenStep).
  | ({ id: number; ok: true; op: "regen-step" } & RegenStep)
  // The engine is up after "init": a fresh worker's heap.
  | { id: number; ok: true; op: "ready"; heapBytes?: number }
  | { id: number; ok: true; op: "export"; blob: Blob; heapBytes?: number }
  | { id: number; ok: true; op: "interfere"; results: InterferenceResult[][]; heapBytes?: number }
  | { id: number; ok: false; error: string };
