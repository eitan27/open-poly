// Cutting the meshes off a share bundle's JSON. Apart from bundle.ts, so the
// server (server/share/) takes in none of the document code to do it.

const MESHES_KEY = ',"meshes":"';

/** A bundle's JSON without its meshes, and whether it has any. They can be most
 *  of the file, and the server, with little CPU time per request, needs only
 *  the rest. A quote inside a JSON string is escaped, so the key can't turn up
 *  in a name or an expression; looked for from the end, it's the bundle's own. */
export function bundleHead(text: string): { head: string; hasMeshes: boolean } {
  const at = text.lastIndexOf(MESHES_KEY);
  return at < 0 ? { head: text, hasMeshes: false } : { head: `${text.slice(0, at)}}`, hasMeshes: true };
}

/** bundleHead for a bundle still downloading: it reads only as far as the
 *  meshes and cancels the rest, so a large one costs the server no more than a
 *  small one. Looked for forwards: the documents before it never hold the key,
 *  and a bundle made to break that only spoils its own card. */
export async function readBundleHead(body: ReadableStream<Uint8Array> | null): Promise<{
  head: string;
  hasMeshes: boolean;
}> {
  if (!body) return { head: "", hasMeshes: false };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { head: text + decoder.decode(), hasMeshes: false };
    const from = Math.max(0, text.length - MESHES_KEY.length);
    text += decoder.decode(value, { stream: true });
    const at = text.indexOf(MESHES_KEY, from);
    if (at >= 0) {
      // Not awaited: on a body split for the cache, a cancel resolves only
      // once the cache's copy is read too.
      reader.cancel().catch(() => undefined);
      return { head: `${text.slice(0, at)}}`, hasMeshes: true };
    }
  }
}
