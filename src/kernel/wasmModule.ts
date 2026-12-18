// The OCCT WebAssembly module, compiled once on the main thread and handed to
// each short-lived build worker (isolatedBuild.ts), so a fresh worker only has
// to INSTANTIATE the 10 MB module — a fraction of a second — instead of
// fetching and compiling it again. A compiled WebAssembly.Module can be posted
// to a worker; its compiled code is shared, but each instance gets its own heap.
//
// If compiling here fails (an old browser, a CSP that forbids it), the promise
// resolves to null and each worker loads the module itself, as it always has.
import opencascadeWasm from "replicad-opencascadejs/src/replicad_single.wasm?url";

let compiled: Promise<WebAssembly.Module | null> | null = null;

export function kernelWasmModule(): Promise<WebAssembly.Module | null> {
  if (!compiled) {
    compiled = (async () => {
      try {
        if (typeof WebAssembly.compileStreaming === "function") {
          try {
            return await WebAssembly.compileStreaming(fetch(opencascadeWasm));
          } catch {
            // A server that sends the wrong MIME type: fall back to bytes.
          }
        }
        const bytes = await (await fetch(opencascadeWasm)).arrayBuffer();
        return await WebAssembly.compile(bytes);
      } catch {
        return null;
      }
    })();
  }
  return compiled;
}
