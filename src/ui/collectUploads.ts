// Turn what was picked or dropped onto the Documents dialog into
// storage/bundle.ts's `UploadFile`s: each file's bytes with its path relative
// to what was chosen, so a dropped directory keeps its folders.
import { isImportable, type UploadFile } from "../storage/bundle";

const NONE = new Uint8Array(0);

/** A file's bytes — only for what import reads. Anything else (a dropped
 *  folder's STLs, photos…) is passed on empty, to be counted as skipped,
 *  rather than loaded into memory for nothing. */
async function fileUpload(file: File, path: string): Promise<UploadFile> {
  return { path, bytes: isImportable(file.name) ? new Uint8Array(await file.arrayBuffer()) : NONE };
}

/** Files from an <input type="file"> (several, or a directory picker's). */
export function uploadsFromFiles(files: Iterable<File>): Promise<UploadFile[]> {
  return Promise.all([...files].map((f) => fileUpload(f, f.webkitRelativePath || f.name)));
}

// The (non-standard but universal) entries API, for dropped directories.
interface Entry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (ok: (f: File) => void, fail: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (es: Entry[]) => void, fail: (e: unknown) => void) => void };
}

async function walk(entry: Entry, prefix: string, out: Promise<UploadFile>[]): Promise<void> {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((ok, fail) => entry.file!(ok, fail));
    out.push(fileUpload(file, path));
  } else if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    // readEntries returns a batch at a time (100 in Chrome); empty = done.
    for (;;) {
      const batch = await new Promise<Entry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      for (const e of batch) await walk(e, path, out);
    }
  }
}

/** Everything dropped: files, and directories with their contents. The
 *  entries must be taken during the drop event itself (the DataTransfer is
 *  emptied after it), so call this synchronously from the handler. */
export function uploadsFromDrop(dt: DataTransfer): Promise<UploadFile[]> {
  const items = [...(dt.items ?? [])].filter((i) => i.kind === "file");
  const entries = items.map((i) =>
    (i as DataTransferItem & { webkitGetAsEntry?: () => Entry | null }).webkitGetAsEntry?.(),
  );
  if (!entries.length || entries.some((e) => !e)) return uploadsFromFiles(dt.files ?? []);
  return (async () => {
    const out: Promise<UploadFile>[] = [];
    for (const e of entries) await walk(e!, "", out);
    return Promise.all(out);
  })();
}
