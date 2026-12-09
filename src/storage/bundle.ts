// Many documents at once: a .zip of `.openpoly.json` files for Export all /
// a folder's Export, and the import of several files, a .zip, or a dropped
// directory. The point is moving a whole collection between browsers or
// origins (a local build → openpoly.dev) in one step, keeping:
//
// - Folders. A file's directory in the zip (or under a dropped directory) is
//   its folder path; import recreates it, merging into a same-named folder.
//   A directory name has to be safe on every filesystem, so a folder called
//   "A/B" is stored as "A_B"; the zip's MANIFEST (`openpoly-bundle.json`)
//   maps each directory back to the real folder names, and lists every
//   folder, so empty ones come across too. Without a manifest (files picked
//   by hand, a folder someone made) the directory names are the folders.
// - Assemblies. An assembly names its parts by document id, and an import
//   always gives documents FRESH ids (it must never overwrite one). Each
//   exported file carries its original id, so an import can point the
//   assemblies in the batch at the new copies of their parts. A part that
//   isn't in the batch keeps its reference as it was: it still resolves if
//   this browser has that document (re-importing an assembly next to its
//   parts in the same browser).
//
// Nothing here writes to a filesystem, so a hostile path ("../x") can't
// escape anything; it is still dropped, so it can't become a folder named "..".
//
// Pure (no DOM/IDB): Node-tested in bundle.test.ts.
import { strToU8, strFromU8, unzipSync, zipSync } from "fflate";
import type { Document } from "../document/types";
import type { AssemblyDoc } from "../assembly/types";
import { parseDocFile, serializeDocFile } from "./docFile";

export const DOC_FILE_SUFFIX = ".openpoly.json";
export const MANIFEST_NAME = "openpoly-bundle.json";
const MANIFEST_FORMAT = "openpoly-bundle";
const MANIFEST_VERSION = 1;
/** A single file in a zip bigger than this is refused rather than inflated:
 *  past it a JavaScript string can't hold the text anyway, and a crafted zip
 *  shouldn't be able to make the tab allocate gigabytes. */
export const MAX_ENTRY_BYTES = 256 * 1024 * 1024;

export interface BundleDoc {
  id: string;
  name: string;
  doc: Document;
  assembly?: AssemblyDoc;
  /** Folder names from the top of the bundle down; [] = its root. */
  folder: string[];
}

interface Manifest {
  format: typeof MANIFEST_FORMAT;
  version: number;
  /** Every folder in the bundle: its directory in the zip and its real names. */
  folders: { dir: string; names: string[] }[];
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i; // Windows device names

/** A path segment safe on every platform's filesystem and in a zip. Keeps
 *  spaces and most punctuation; never empty, ".", "..", or a Windows device
 *  name. The manifest keeps the real name, so this may lose characters. */
export function safeSegment(name: string): string {
  // eslint-disable-next-line no-control-regex
  const unsafe = /[\\/:*?"<>|\u0000-\u001f]+/g;
  const s = name
    .replace(unsafe, "_")
    .trim()
    .replace(/[. ]+$/, "");
  if (!s || s === "." || s === "..") return "_";
  return RESERVED.test(s) ? `_${s}` : s;
}

const key = (names: readonly string[]) => JSON.stringify(names);

/** The zip's files, path → content: each document at its folder's directory,
 *  and the manifest. `folders` adds folders with nothing in them. Two
 *  documents (or sibling folders) whose safe names clash — exactly, or by case
 *  alone, which Windows and macOS don't tell apart — get "Name 2", "Name 3"…;
 *  the name inside each file is still the document's own. */
export function bundleFiles(docs: readonly BundleDoc[], folders: readonly string[][] = []): Record<string, string> {
  // Every folder, with all its ancestors, parents first.
  const paths = new Map<string, string[]>();
  for (const names of [...folders, ...docs.map((d) => d.folder)]) {
    for (let n = 1; n <= names.length; n++) paths.set(key(names.slice(0, n)), names.slice(0, n));
  }
  const dirOf = new Map<string, string>([[key([]), ""]]);
  const taken = new Set<string>(); // lower-cased full paths already used
  const claim = (parentDir: string, base: string, suffix = "") => {
    for (let n = 1; ; n++) {
      const path = (parentDir ? parentDir + "/" : "") + (n === 1 ? base : `${base} ${n}`) + suffix;
      if (!taken.has(path.toLowerCase())) {
        taken.add(path.toLowerCase());
        return path;
      }
    }
  };
  taken.add(MANIFEST_NAME);
  for (const names of [...paths.values()].sort((a, b) => a.length - b.length)) {
    dirOf.set(key(names), claim(dirOf.get(key(names.slice(0, -1)))!, safeSegment(names[names.length - 1])));
  }
  const out: Record<string, string> = {};
  for (const d of docs) {
    const path = claim(dirOf.get(key(d.folder))!, safeSegment(d.name), DOC_FILE_SUFFIX);
    out[path] = serializeDocFile(d.name, d.doc, d.assembly, { id: d.id });
  }
  const manifest: Manifest = {
    format: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    folders: [...paths.values()].map((names) => ({ dir: dirOf.get(key(names))!, names })),
  };
  out[MANIFEST_NAME] = JSON.stringify(manifest, null, 2);
  return out;
}

export function zipBundle(docs: readonly BundleDoc[], folders: readonly string[][] = []): Uint8Array {
  const files = bundleFiles(docs, folders);
  return zipSync(Object.fromEntries(Object.entries(files).map(([p, text]) => [p, strToU8(text)])), { level: 6 });
}

/** A picked or dropped file: its path relative to what was picked (a bare
 *  name for a single file) and its bytes. */
export interface UploadFile {
  path: string;
  bytes: Uint8Array;
}

/** Split a path into directory segments and the file name, dropping empty,
 *  "." and ".." segments (Windows separators too). */
function splitPath(path: string): { dirs: string[]; name: string } {
  const parts = path.split(/[\\/]+/).filter((p) => p && p !== "." && p !== "..");
  const name = parts.pop() ?? "";
  return { dirs: parts, name };
}

/** What import reads: a document (or manifest) file, or a zip of them. The
 *  dialog doesn't even load the bytes of anything else. */
export const isImportable = (name: string) => /\.(json|zip)$/i.test(name);
const isZipName = (name: string) => /\.zip$/i.test(name);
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
  /** Every folder to make, even with nothing in it (from manifests). */
  folders: string[][];
  /** Files that looked like documents but couldn't be read. */
  errors: { source: string; message: string }[];
  /** Files skipped as not documents (wrong extension). */
  skipped: number;
}

/** A file found in the upload or inside one of its zips. */
interface Found {
  dirs: string[];
  name: string;
  bytes: Uint8Array;
}

function readManifest(bytes: Uint8Array): Map<string, string[]> | null {
  try {
    const m = JSON.parse(strFromU8(bytes)) as Partial<Manifest> | null;
    if (!m || m.format !== MANIFEST_FORMAT || typeof m.version !== "number" || !Array.isArray(m.folders)) return null;
    const map = new Map<string, string[]>();
    for (const f of m.folders) {
      if (
        f &&
        typeof f.dir === "string" &&
        Array.isArray(f.names) &&
        f.names.length &&
        f.names.every((n) => typeof n === "string" && n.trim())
      ) {
        map.set(splitPath(f.dir + "/x").dirs.join("/"), f.names);
      }
    }
    return map;
  } catch {
    return null; // a broken manifest only loses the exact names
  }
}

/** Read everything that was picked or dropped. A .zip is opened and its
 *  folders are placed under the zip's own directory (a zip picked on its own:
 *  at the top). Only `.json` files are read as documents; other files are
 *  counted as skipped, so a stray README doesn't fail the import. */
export function planImport(uploads: readonly UploadFile[]): ImportPlan {
  const plan: ImportPlan = { items: [], folders: [], errors: [], skipped: 0 };
  const found: Found[] = [];
  for (const u of uploads) {
    const { dirs, name } = splitPath(u.path);
    if (isJunk(dirs, name)) continue;
    if (!isZipName(name)) {
      found.push({ dirs, name, bytes: u.bytes });
      continue;
    }
    let entries: Record<string, Uint8Array>;
    const tooBig: string[] = [];
    try {
      entries = unzipSync(u.bytes, {
        // Inflate only what can be a document, and nothing absurd.
        filter: (f) => {
          if (f.name.endsWith("/")) return false;
          const at = splitPath(f.name);
          if (isJunk(at.dirs, at.name)) return false;
          if (!/\.json$/i.test(at.name)) {
            plan.skipped++;
            return false;
          }
          if (f.originalSize > MAX_ENTRY_BYTES) {
            tooBig.push(f.name);
            return false;
          }
          return true;
        },
      });
    } catch {
      plan.errors.push({ source: [...dirs, name].join("/"), message: "Not a readable .zip file." });
      continue;
    }
    for (const p of tooBig) plan.errors.push({ source: [...dirs, p].join("/"), message: "Too large to import." });
    for (const [p, bytes] of Object.entries(entries)) {
      const at = splitPath(p);
      found.push({ dirs: [...dirs, ...at.dirs], name: at.name, bytes });
    }
  }

  // Manifests first: each one renames the directories below its own.
  const manifests: { base: string[]; map: Map<string, string[]> }[] = [];
  for (const f of found) {
    if (f.name !== MANIFEST_NAME) continue;
    const map = readManifest(f.bytes);
    if (!map) continue;
    manifests.push({ base: f.dirs, map });
    for (const names of map.values()) plan.folders.push([...f.dirs, ...names]);
  }
  const startsWith = (dirs: string[], base: string[]) => base.every((b, i) => dirs[i] === b);
  const folderFor = (dirs: string[]): string[] => {
    let best: (typeof manifests)[number] | undefined;
    for (const m of manifests) {
      if (startsWith(dirs, m.base) && (!best || m.base.length > best.base.length)) best = m;
    }
    if (!best) return dirs;
    const rel = dirs.slice(best.base.length);
    const names = best.map.get(rel.join("/"));
    return names ? [...best.base, ...names] : dirs;
  };

  for (const f of found) {
    if (f.name === MANIFEST_NAME && manifests.some((m) => m.base.join("/") === f.dirs.join("/"))) continue;
    const source = [...f.dirs, f.name].join("/");
    if (!/\.json$/i.test(f.name)) {
      plan.skipped++;
      continue;
    }
    try {
      const parsed = parseDocFile(strFromU8(f.bytes));
      plan.items.push({
        source,
        ...(parsed.id ? { originalId: parsed.id } : {}),
        name: parsed.name,
        doc: parsed.doc,
        ...(parsed.assembly ? { assembly: parsed.assembly } : {}),
        folder: folderFor(f.dirs),
      });
    } catch (err) {
      plan.errors.push({ source, message: String((err as Error)?.message ?? err) });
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
