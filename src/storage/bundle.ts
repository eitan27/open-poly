// Many documents at once: a .zip of `.openpoly.json` files for Export all /
// a folder's Export, and the import of several files, a .zip, or a dropped
// directory. The point is moving a whole collection between browsers or
// origins (a local build → openpoly.dev) in one step, keeping:
//
// - Folders. A file's directory in the zip (or under a dropped directory) is
//   its folder path; import recreates it, merging into a same-named folder.
// - Assemblies. An assembly names its parts by document id, and an import
//   always gives documents FRESH ids (it must never overwrite one). Each
//   exported file carries its original id, so an import can point the
//   assemblies in the batch at the new copies of their parts. A part that
//   isn't in the batch keeps its reference as it was: it still resolves if
//   this browser has that document (re-importing an assembly next to its
//   parts in the same browser).
//
// Empty folders aren't in a zip (a zip of files has nothing to put there).
//
// Pure (no DOM/IDB): Node-tested in bundle.test.ts.
import { strToU8, strFromU8, unzipSync, zipSync } from "fflate";
import type { Document } from "../document/types";
import type { AssemblyDoc } from "../assembly/types";
import { parseDocFile, serializeDocFile } from "./docFile";

export const DOC_FILE_SUFFIX = ".openpoly.json";

export interface BundleDoc {
  id: string;
  name: string;
  doc: Document;
  assembly?: AssemblyDoc;
  /** Folder names from the top of the bundle down; [] = its root. */
  folder: string[];
}

/** A path segment safe on every platform's filesystem and in a zip. Keeps
 *  spaces and most punctuation (unlike a download's name, this is what
 *  becomes a folder name on import); never empty, ".", or "..". */
export function safeSegment(name: string): string {
  // eslint-disable-next-line no-control-regex
  const unsafe = /[\\/:*?"<>|\u0000-\u001f]+/g;
  const s = name
    .replace(unsafe, "_")
    .trim()
    .replace(/[. ]+$/, "");
  return s && s !== "." && s !== ".." ? s : "_";
}

/** The zip's files, path → content. Two documents with the same name in a
 *  folder get "Name 2", "Name 3"… in their FILE names; the name inside each
 *  file is still the document's own. */
export function bundleFiles(docs: readonly BundleDoc[]): Record<string, string> {
  const out: Record<string, string> = {};
  const taken = new Set<string>();
  for (const d of docs) {
    const dir = d.folder.map(safeSegment).join("/");
    const base = safeSegment(d.name);
    let path = "";
    for (let n = 1; !path || taken.has(path.toLowerCase()); n++) {
      path = (dir ? dir + "/" : "") + (n === 1 ? base : `${base} ${n}`) + DOC_FILE_SUFFIX;
    }
    taken.add(path.toLowerCase());
    out[path] = serializeDocFile(d.name, d.doc, d.assembly, { id: d.id });
  }
  return out;
}

export function zipBundle(docs: readonly BundleDoc[]): Uint8Array {
  const files = bundleFiles(docs);
  return zipSync(Object.fromEntries(Object.entries(files).map(([p, text]) => [p, strToU8(text)])), { level: 6 });
}

/** A picked or dropped file: its path relative to what was picked (a bare
 *  name for a single file) and its bytes. */
export interface UploadFile {
  path: string;
  bytes: Uint8Array;
}

/** Split a path into directory segments and the file name, dropping empty and
 *  "." segments (Windows separators too). */
function splitPath(path: string): { dirs: string[]; name: string } {
  const parts = path.split(/[\\/]+/).filter((p) => p && p !== ".");
  const name = parts.pop() ?? "";
  return { dirs: parts, name };
}

const isZip = (u: UploadFile) => /\.zip$/i.test(u.path) || (u.bytes[0] === 0x50 && u.bytes[1] === 0x4b);
/** Junk an OS adds to zips and folders; never a document. */
const isJunk = (dirs: string[], name: string) =>
  dirs.includes("__MACOSX") || name.startsWith("._") || name === ".DS_Store";

export interface ImportItem {
  /** Where it came from, for error messages ("Brackets/Hinge.openpoly.json"). */
  source: string;
  /** The id it had where it was exported, if the file says. */
  originalId?: string;
  name: string;
  doc: Document;
  assembly?: AssemblyDoc;
  folder: string[];
}

export interface ImportPlan {
  items: ImportItem[];
  /** Files that looked like documents but couldn't be read. */
  errors: { source: string; message: string }[];
  /** Files skipped as not documents (wrong extension). */
  skipped: number;
}

/** Read everything that was picked or dropped. A .zip is opened and its
 *  folders are placed under the zip's own directory (a zip picked on its own:
 *  at the top). Only `.json` files are read as documents; other files are
 *  counted as skipped, so a stray README doesn't fail the import. */
export function planImport(uploads: readonly UploadFile[]): ImportPlan {
  const plan: ImportPlan = { items: [], errors: [], skipped: 0 };
  const read = (path: string, bytes: Uint8Array, outer: string[]) => {
    const { dirs, name } = splitPath(path);
    if (isJunk(dirs, name)) return;
    const source = [...outer, ...dirs, name].join("/");
    if (!/\.json$/i.test(name)) {
      plan.skipped++;
      return;
    }
    try {
      const parsed = parseDocFile(strFromU8(bytes));
      plan.items.push({
        source,
        ...(parsed.id ? { originalId: parsed.id } : {}),
        name: parsed.name,
        doc: parsed.doc,
        ...(parsed.assembly ? { assembly: parsed.assembly } : {}),
        folder: [...outer, ...dirs],
      });
    } catch (err) {
      plan.errors.push({ source, message: String((err as Error)?.message ?? err) });
    }
  };
  for (const u of uploads) {
    if (!isZip(u)) {
      read(u.path, u.bytes, []);
      continue;
    }
    const { dirs, name } = splitPath(u.path);
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(u.bytes);
    } catch {
      plan.errors.push({ source: [...dirs, name].join("/"), message: "Not a readable .zip file." });
      continue;
    }
    for (const [p, bytes] of Object.entries(entries)) {
      if (p.endsWith("/")) continue; // a directory entry
      read(p, bytes, dirs);
    }
  }
  // The same upload imports the same way every time.
  plan.items.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  return plan;
}

/** Point an assembly's instances at the imported copies of their parts.
 *  References to documents outside `idMap` are left as they are. Returns the
 *  same object when nothing changes. */
export function remapAssembly(assembly: AssemblyDoc, idMap: ReadonlyMap<string, string>): AssemblyDoc {
  if (!assembly.instances.some((i) => idMap.has(i.source.docId))) return assembly;
  return {
    ...assembly,
    instances: assembly.instances.map((i) => {
      const to = idMap.get(i.source.docId);
      return to ? { ...i, source: { ...i.source, docId: to } } : i;
    }),
  };
}

/** The download name for a bundle: "Open Poly documents 2026-12-02.zip". */
export function bundleFilename(label: string, now = new Date()): string {
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return `${safeSegment(label)} ${day}.zip`;
}
