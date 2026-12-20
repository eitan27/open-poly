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
