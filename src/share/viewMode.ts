// Whether this page is a share link's viewer (`/view/<id>`), decided once at
// load (docs/SHARING-PLAN.md). The viewer is the ordinary app pointed at a
// throwaway database (storage/db.ts, storage/folders.ts) with Drive sync, the
// agent bridge and the editing chrome off. So nothing a visitor does reaches
// their own documents, and anything they manage to edit is only the copy.

function readShareId(): string | null {
  if (typeof location === "undefined") return null; // Node (tests, the MCP server)
  const m = location.pathname.match(/^\/view\/([A-Za-z0-9_-]{12}|[A-Za-z0-9_-]{22})\/?$/);
  return m ? m[1] : null;
}

/** The link id being viewed, or null in the normal app. */
export const VIEW_SHARE_ID: string | null = readShareId();
export const READ_ONLY = VIEW_SHARE_ID !== null;

/** The viewer's documents database: one per link, so two links open in two
 *  tabs don't overwrite each other. */
export const VIEW_DB_PREFIX = "open-poly-view-";
