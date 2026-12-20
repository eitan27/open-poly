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

const DOCS_KEY = ',"docs":';

/** A bundle's opening fields (everything before its documents) if they hold
 *  the link's card: all a page or a version check needs. */
function cardHead(before: string): string | null {
  const head = `${before}}`;
  try {
    const b = JSON.parse(head) as { card?: unknown } | null;
    return b && typeof b.card === "object" && b.card ? head : null;
  } catch {
    return null;
  }
}

/** bundleHead for a bundle still downloading, reading as little as it can and
 *  cancelling the rest, so a large one costs the server no more than a small
 *  one. A bundle with a card (bundle.ts) is read only as far as its documents:
 *  parsing those can take more CPU than the server has per request. An older
 *  one is read as far as its meshes. Keys are looked for forwards: what comes
 *  before them never holds them, and a bundle made to break that only spoils
 *  its own card. */
export async function readBundleHead(body: ReadableStream<Uint8Array> | null): Promise<{
  head: string;
  hasMeshes: boolean;
}> {
  if (!body) return { head: "", hasMeshes: false };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // Not awaited: on a body split for the cache, a cancel resolves only once
  // the cache's copy is read too.
  const stop = (head: string, hasMeshes: boolean) => {
    reader.cancel().catch(() => undefined);
    return { head, hasMeshes };
  };
  let text = "";
  let docsSeen = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { head: text + decoder.decode(), hasMeshes: false };
    const from = text.length;
    text += decoder.decode(value, { stream: true });
    if (!docsSeen) {
      const at = text.indexOf(DOCS_KEY, Math.max(0, from - DOCS_KEY.length));
      if (at >= 0) {
        docsSeen = true;
        const head = cardHead(text.slice(0, at));
        if (head) return stop(head, false);
      }
    }
    const at = text.indexOf(MESHES_KEY, Math.max(0, from - MESHES_KEY.length));
    if (at >= 0) return stop(`${text.slice(0, at)}}`, true);
  }
}
