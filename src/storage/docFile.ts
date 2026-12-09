// The `.openpoly.json` document file: a small envelope around
// the parametric `Document` for sharing/backup. Deliberately EXCLUDES cached
// meshes — they're a render cache, not truth, and would bloat a diffable file.
// Pure string↔object code (no DOM/IDB), so it's Node-testable.
import type { Document } from "../document/types";
import type { AssemblyDoc } from "../assembly/types";
import { migrateAssembly } from "../assembly/assembly";
import type { SyncedOrigin } from "../share/origins";

export const DOC_FILE_FORMAT = "openpoly-doc";
/** Bump when the envelope itself (not the Document) changes shape. Version 2
 *  added `assembly`. Part files are still WRITTEN as version 1, so a build from
 *  before assemblies keeps opening them; only an assembly file says 2, so that
 *  build refuses it ("saved by a newer version") instead of importing it as an
 *  empty part. */
export const DOC_FILE_VERSION = 2;

export interface DocFile {
  format: typeof DOC_FILE_FORMAT;
  version: number;
  name: string;
  /** The document's id where it was exported from — only in files saved by
   *  Export (not Drive sync's). Never reused as the imported id; it lets an
   *  import of several files point an assembly at the copies of its parts.
   *  Older builds ignore it, so it needs no version bump. */
  id?: string;
  doc: Document;
  assembly?: AssemblyDoc;
  /** Drive sync only: where a copy of a share link came from
   *  (share/origins.ts), so another device can take the link's updates too.
   *  Never in a share bundle or an export. */
  origin?: SyncedOrigin;
}

export function serializeDocFile(
  name: string,
  doc: Document,
  assembly?: AssemblyDoc,
  opts: { id?: string; origin?: SyncedOrigin } = {},
): string {
  const file: DocFile = { ...docFileOf(name, doc, assembly, opts.id), ...(opts.origin ? { origin: opts.origin } : {}) };
  return JSON.stringify(file, null, 2);
}

/** The envelope `serializeDocFile` writes, as an object. */
export function docFileOf(name: string, doc: Document, assembly?: AssemblyDoc, exportedId?: string): DocFile {
  const id = exportedId ? { id: exportedId } : {};
  return assembly
    ? { format: DOC_FILE_FORMAT, version: 2, name, ...id, doc, assembly }
    : { format: DOC_FILE_FORMAT, version: 1, name, ...id, doc };
}

/** Parse + validate a document file. Throws a READABLE error (surfaced as-is
 *  in the Documents dialog) — never returns a half-valid document. The caller
 *  still runs `migrateDocument` (older Document shapes) and assigns a FRESH id
 *  (an import must never silently overwrite an existing document). */
export function parseDocFile(text: string): {
  name: string;
  id?: string;
  doc: Document;
  assembly?: AssemblyDoc;
  origin?: SyncedOrigin;
} {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Not a JSON file.");
  }
  const file = validateDocFile(raw);
  const origin = originOf((raw as { origin?: unknown }).origin);
  return origin ? { ...file, origin } : file;
}

/** A synced origin, if it's well-formed; anything else is ignored (the copy
 *  then simply isn't offered updates on this device). */
function originOf(raw: unknown): SyncedOrigin | undefined {
  const o = raw as Partial<SyncedOrigin> | null | undefined;
  if (!o || typeof o !== "object") return undefined;
  const ok =
    typeof o.copyId === "string" &&
    typeof o.shareId === "string" &&
    typeof o.sourceId === "string" &&
    typeof o.root === "boolean" &&
    typeof o.sharedAt === "number" &&
    typeof o.givenName === "string" &&
    !!o.base &&
    typeof o.base.name === "string" &&
    Array.isArray(o.base.doc?.features) &&
    Array.isArray(o.base.doc?.variables);
  return ok ? (o as SyncedOrigin) : undefined;
}

/** `parseDocFile` for an envelope that's already parsed (one inside a share
 *  bundle). Same errors, same guarantees. */
export function validateDocFile(raw: unknown): { name: string; id?: string; doc: Document; assembly?: AssemblyDoc } {
  const file = raw as Partial<DocFile> | null;
  if (!file || typeof file !== "object" || file.format !== DOC_FILE_FORMAT) {
    throw new Error("Not an Open Poly document file.");
  }
  if (typeof file.version !== "number" || file.version > DOC_FILE_VERSION) {
    throw new Error("This file was saved by a newer version of Open Poly.");
  }
  const doc = file.doc as Document | undefined;
  if (!doc || !Array.isArray(doc.features) || !Array.isArray(doc.variables)) {
    throw new Error("Document data is missing or corrupt.");
  }
  let assembly: AssemblyDoc | undefined;
  if (file.assembly !== undefined) {
    try {
      assembly = migrateAssembly(file.assembly);
    } catch {
      throw new Error("Assembly data is missing or corrupt.");
    }
  }
  const name = typeof file.name === "string" && file.name.trim() ? file.name : "Imported";
  const id = typeof file.id === "string" && file.id ? { id: file.id } : {};
  return assembly ? { name, ...id, doc, assembly } : { name, ...id, doc };
}
