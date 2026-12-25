// The share bundle: what a public link serves (docs/SHARING-PLAN.md). One
// JSON file holding the shared document and, for an assembly, every part
// document it places, so a link never depends on the parts' own Drive files
// being public. Each entry is the ordinary `.openpoly.json` envelope
// (storage/docFile.ts): no folders, nothing device-local. Beside them go the
// parts' built meshes (meshPack.ts), so a viewer shows the model unbuilt.
//
// Pure code (no DOM/IDB): building takes a loader, so it's Node-testable.
import type { Document } from "../document/types";
import type { AssemblyDoc } from "../assembly/types";
import type { StoredDoc } from "../storage/db";
import { docFileOf, validateDocFile, type DocFile } from "../storage/docFile";
import { docHash } from "../sync/docHash";
import type { SharedContent } from "../sync/driveApi";
import { packMeshes, unpackMeshes, type BodyMeshes } from "./meshPack";

export const SHARE_FORMAT = "openpoly-share";
export const SHARE_VERSION = 1;

export interface ShareBundle {
  format: typeof SHARE_FORMAT;
  version: number;
  /** The shared document's id; a key of `docs`. */
  root: string;
  /** When the bundle was written (ms). */
  sharedAt: number;
  /** What the link's page shows, written before `docs` so the server reads it
   *  without the documents (bundleHead.ts). Absent from older links. */
  card?: ShareCard;
  docs: Record<string, DocFile>;
  /** The link preview picture, a `data:image/jpeg;base64,…` URL of the view
   *  when it was shared (previewConfig.ts). Absent when that's switched off
   *  or the capture failed; the viewer ignores it. */
  thumbnail?: string;
  /** Each part document's built meshes, packed (meshPack.ts). Absent from links
   *  made before they were sent: the viewer builds those. Must stay the LAST
   *  key: the server cuts it off without parsing it (bundleHead.ts). */
  meshes?: string;
}

/** What a link's page shows about it (server/share/page.ts). */
export interface ShareCard {
  name: string;
  isAssembly: boolean;
  /** An assembly's instances; 0 for a part. */
  parts: number;
}

export interface BundleDoc {
  name: string;
  doc: Document;
  assembly?: AssemblyDoc;
  /** A part's built meshes, if the link carries them. */
  meshes?: BodyMeshes;
}

export interface ParsedBundle {
  root: string;
  sharedAt: number;
  docs: Map<string, BundleDoc>;
}

/** The documents a share of `rootId` carries: itself, and for an assembly the
 *  documents its instances come from (assemblies place only parts, so one
 *  level is all there is). */
export function shareMembers(root: StoredDoc): string[] {
  const ids = [root.id];
  for (const inst of root.assembly?.instances ?? []) {
    const id = inst?.source?.docId;
    if (typeof id === "string" && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** A part whose saved meshes are its own: not ones saved before its latest
 *  edit finished rebuilding, which a viewer builds from its document instead. */
function hasBuild(rec: StoredDoc): boolean {
  return !!rec.meshes?.length && !rec.assembly && !rec.meshesStale;
}

/** What `publishShare` writes: the bundle, and how many parts in it are built. */
export interface BuiltShare {
  bundle: ShareBundle;
  missing: string[];
  built: number;
}

/** Collect a bundle from storage. `missing` names the members that couldn't
 *  be loaded (deleted, or on Drive but not pulled to this device) — the caller
 *  warns before sharing a model with holes in it. */
export async function buildBundle(
  rootId: string,
  load: (id: string) => Promise<StoredDoc | undefined>,
  now: number = Date.now(),
): Promise<BuiltShare | null> {
  const root = await load(rootId);
  if (!root) return null;
  const docs: Record<string, DocFile> = {};
  const missing: string[] = [];
  const built: Record<string, BodyMeshes> = {};
  for (const id of shareMembers(root)) {
    const rec = id === rootId ? root : await load(id);
    if (!rec) {
      missing.push(id);
      continue;
    }
    docs[id] = docFileOf(rec.name, rec.doc, rec.assembly);
    if (hasBuild(rec)) built[id] = rec.meshes!;
  }
  return {
    bundle: {
      format: SHARE_FORMAT,
      version: SHARE_VERSION,
      root: rootId,
      sharedAt: now,
      card: {
        name: root.name,
        isAssembly: !!root.assembly,
        parts: root.assembly?.instances.length ?? 0,
      },
      docs,
      ...(Object.keys(built).length ? { meshes: packMeshes(built) } : {}),
    },
    missing,
    built: Object.keys(built).length,
  };
}

/** A hash of the documents a bundle carries: names and models, not when they
 *  were saved or built. Recorded with the link when it's written. */
export async function shareHash(docs: Record<string, DocFile>): Promise<string> {
  const lines = await Promise.all(
    Object.keys(docs)
      .sort()
      .map(async (id) => `${id}:${await docHash(docs[id].name, docs[id].doc, docs[id].assembly)}`),
  );
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(lines.join("\n")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** How what's stored now compares with what a link shows.
 *  - `unbuilt`: the same, but the link went out without the built meshes of a
 *    part that has them now, so its viewers build it themselves.
 *  - `missing`: can't tell, as some of its parts aren't on this device.
 *  - `unknown`: can't tell, as the link doesn't say what it holds. */
export type ShareStatus = "same" | "changed" | "unbuilt" | "missing" | "unknown";

/** Compared by content: `updatedAt` also moves when nothing was edited (opening
 *  a document or finishing a build saves it again). */
export async function shareStatus(
  rootId: string,
  shared: SharedContent | undefined,
  load: (id: string) => Promise<StoredDoc | undefined>,
): Promise<ShareStatus> {
  if (!shared) return "unknown";
  const root = await load(rootId);
  if (!root) return "unknown";
  const docs: Record<string, DocFile> = {};
  let missing = false;
  let built = 0;
  for (const id of shareMembers(root)) {
    const rec = id === rootId ? root : await load(id);
    if (!rec) {
      missing = true;
      continue;
    }
    docs[id] = docFileOf(rec.name, rec.doc, rec.assembly);
    if (hasBuild(rec)) built++;
  }
  if ((await shareHash(docs)) !== shared.hash) return missing ? "missing" : "changed";
  return built > shared.built ? "unbuilt" : "same";
}

/** The bundle's JSON, its keys in the order the server relies on: the card
 *  and picture before the documents, the meshes last (bundleHead.ts). */
export function serializeBundle(bundle: ShareBundle): string {
  const { format, version, root, sharedAt, card, thumbnail, docs, meshes, ...rest } = bundle;
  return JSON.stringify({
    format,
    version,
    root,
    sharedAt,
    ...(card ? { card } : {}),
    ...(thumbnail !== undefined ? { thumbnail } : {}),
    ...rest,
    docs,
    ...(meshes !== undefined ? { meshes } : {}),
  });
}

/** Parse + validate. Throws a readable error; never returns a bundle whose
 *  root is missing or whose documents didn't validate. */
export function parseBundle(text: string): ParsedBundle {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("This link doesn't hold an Open Poly document.");
  }
  const b = raw as Partial<ShareBundle> | null;
  if (!b || typeof b !== "object" || b.format !== SHARE_FORMAT) {
    throw new Error("This link doesn't hold an Open Poly document.");
  }
  if (typeof b.version !== "number" || b.version > SHARE_VERSION) {
    throw new Error("This document was shared from a newer version of Open Poly. Reload to update.");
  }
  if (typeof b.root !== "string" || !b.docs || typeof b.docs !== "object" || !(b.root in b.docs)) {
    throw new Error("This shared document is missing or corrupt.");
  }
  const docs = new Map<string, BundleDoc>();
  const built = typeof b.meshes === "string" ? unpackMeshes(b.meshes) : null;
  for (const [id, file] of Object.entries(b.docs)) {
    const doc = validateDocFile(file);
    const meshes = doc.assembly ? undefined : built?.get(id);
    docs.set(id, meshes ? { ...doc, meshes } : doc);
  }
  return { root: b.root, sharedAt: typeof b.sharedAt === "number" ? b.sharedAt : 0, docs };
}

/** The bundle's documents under fresh ids, with each assembly's references
 *  rewritten to match — for Copy to my workspace, where the originals may
 *  already exist (the owner opening their own link) and must never be
 *  overwritten. A reference to a document the bundle lacks is left as it was:
 *  it shows the usual "missing part" warning. */
export function remapBundle(
  parsed: ParsedBundle,
  newId: () => string,
): { root: string; docs: { id: string; sourceId: string; doc: BundleDoc }[] } {
  const ids = new Map([...parsed.docs.keys()].map((id) => [id, newId()]));
  const docs = [...parsed.docs].map(([oldId, d]) => {
    const assembly = d.assembly && {
      ...d.assembly,
      instances: d.assembly.instances.map((inst) => {
        const to = ids.get(inst.source.docId);
        return to ? { ...inst, source: { ...inst.source, docId: to } } : inst;
      }),
    };
    return { id: ids.get(oldId)!, sourceId: oldId, doc: assembly ? { ...d, assembly } : d };
  });
  // Parts first, so by the time the assembly lists its sources they exist.
  docs.sort((a, b) => Number(!!a.doc.assembly) - Number(!!b.doc.assembly));
  return { root: ids.get(parsed.root)!, docs };
}

/** The meshes a share viewer can keep for a document it loads again from the
 *  link (a reload): the ones its last build saved, as long as the part's
 *  model is the same as the link now serves. Without them every reload of a
 *  link would build every part from scratch. */
export function keptMeshes(prev: StoredDoc | undefined, next: StoredDoc): StoredDoc["meshes"] | undefined {
  if (!prev?.meshes || prev.assembly || next.assembly) return undefined;
  return JSON.stringify(prev.doc) === JSON.stringify(next.doc) ? prev.meshes : undefined;
}
