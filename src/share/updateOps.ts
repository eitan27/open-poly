// The writes behind a copy following its original (docs/SHARING-PLAN.md):
// apply a reviewed update, undo it (which declines that version), decline a
// version, stop following. useShareUpdate.ts decides when; this does it.
//
// Every change to where a copy came from is also a change Drive sync must
// carry to the user's other devices (the origin rides in the document's file,
// sync/docHash.ts). Sync notices a document by its edit time, so a document
// whose origin changed but whose content didn't is re-saved (`touch`).
import { migrateAssembly } from "../assembly/assembly";
import { migrateDocument } from "../document/document";
import { deleteDoc, loadDoc, putDoc, type StoredDoc } from "../storage/db";
import type { ParsedBundle } from "./bundle";
import { copyGroup, putOrigins, type Origin } from "./origins";
import type { UpdatePlan } from "./update";
import { changesBetween, type Version } from "./merge";

export interface PendingUpdate {
  copyId: string;
  /** The copy's shared document, as named here. */
  name: string;
  group: Origin[];
  parsed: ParsedBundle;
}

export const versionOf = (r: StoredDoc): Version => ({
  name: r.name,
  doc: r.doc,
  ...(r.assembly ? { assembly: r.assembly } : {}),
});

/** Re-save documents unchanged, so sync sees them (see above). */
async function touch(ids: Iterable<string>, now: number): Promise<void> {
  for (const id of ids) {
    const rec = await loadDoc(id);
    if (rec) await putDoc({ ...rec, updatedAt: now });
  }
}

/** Write a reviewed plan: every changed document, the documents it adds, and
 *  each document's new base. Resolves the records written. */
export async function applyUpdate(plan: UpdatePlan, pending: PendingUpdate): Promise<StoredDoc[]> {
  const { group, parsed } = pending;
  const bySource = new Map(group.map((o) => [o.sourceId, o]));
  const now = Date.now();
  // Check everything first: a merge that doesn't make a valid document
  // writes nothing at all.
  const records: { rec: StoredDoc; before?: StoredDoc }[] = [];
  for (const d of plan.docs) {
    if (!d.changed) continue;
    let doc, assembly;
    try {
      doc = migrateDocument(d.result.doc);
      assembly = d.result.assembly ? migrateAssembly(d.result.assembly) : undefined;
    } catch (e) {
      throw new Error(`The update couldn't be merged into “${d.result.name}”: ${(e as Error).message}`);
    }
    const before = d.kind === "merge" ? await loadDoc(d.localId) : undefined;
    // Kept from the record: its creation date, its section view. Replaced:
    // the content, and the saved meshes (the old model's; rebuilt).
    const { meshes: _m, assembly: _a, ...keep } = before ?? ({} as Partial<StoredDoc>);
    records.push({
      before,
      rec: {
        ...keep,
        id: d.localId,
        name: d.result.name,
        doc,
        ...(assembly ? { assembly } : {}),
        createdAt: before?.createdAt ?? now,
        updatedAt: now,
      },
    });
  }
  for (const { rec } of records) await putDoc(rec);
  const written = new Map(records.map((r) => [r.rec.id, r]));
  // Every document of the copy moves on to this version, changed or not, and
  // remembers where it was, for Undo.
  const origins: Origin[] = [];
  for (const d of plan.docs) {
    const prev = bySource.get(d.sourceId);
    const w = written.get(d.localId);
    const unchanged = w ? undefined : await loadDoc(d.localId);
    const after = w ? versionOf(w.rec) : unchanged ? versionOf(unchanged) : d.result;
    const mine = prev?.docId === d.localId ? prev : undefined;
    origins.push({
      docId: d.localId,
      copyId: pending.copyId,
      shareId: group[0].shareId,
      sourceId: d.sourceId,
      root: d.sourceId === parsed.root,
      sharedAt: parsed.sharedAt,
      base: d.theirs,
      givenName: d.givenName,
      undo: {
        changed: !!w,
        ...(w?.before ? { before: versionOf(w.before) } : {}),
        base: mine?.base ?? d.theirs,
        sharedAt: mine?.sharedAt ?? 0,
        givenName: mine?.givenName ?? d.result.name,
        after,
      },
    });
  }
  // Documents of the copy this version no longer has (a part the owner took
  // out of the assembly) stay as they are; an undo they kept from an
  // earlier update isn't this update's to replay.
  const planned = new Set(plan.docs.map((d) => d.localId));
  for (const o of await copyGroup(pending.copyId)) {
    if (planned.has(o.docId) || !o.undo) continue;
    const { undo: _u, ...rest } = o;
    origins.push(rest);
  }
  await putOrigins(origins);
  await touch(
    plan.docs.filter((d) => !written.has(d.localId)).map((d) => d.localId),
    now,
  );
  return records.map((r) => r.rec);
}

export interface UndoResult {
  /** Documents put back. */
  written: StoredDoc[];
  /** Documents the update had added, taken away again. */
  deleted: string[];
  /** False: some were edited since the update, and were left as they are. */
  complete: boolean;
  /** The copy's shared document. */
  rootId: string | null;
}

/** Put back what the last update changed, where nothing was edited since, and
 *  decline that version: it isn't offered again (a newer one is). */
export async function undoUpdate(copyId: string): Promise<UndoResult> {
  const group = await copyGroup(copyId);
  const written: StoredDoc[] = [];
  const deleted: string[] = [];
  const origins: Origin[] = [];
  const touched: string[] = [];
  let complete = true;
  const now = Date.now();
  const declined = Math.max(0, ...group.map((o) => o.sharedAt));
  for (const o of group) {
    const { undo, ...rest } = o;
    if (!undo) {
      origins.push({ ...rest, skipped: declined });
      touched.push(o.docId);
      continue;
    }
    const rec = await loadDoc(o.docId);
    // Compared as the review compares: a placement the solver moved, or the
    // app saving the document again unchanged, isn't an edit.
    const edited = !rec || changesBetween(undo.after, versionOf(rec)).length > 0;
    if (edited) {
      // Theirs now: it keeps the update's content and version.
      if (undo.changed) complete = false;
      if (rec) {
        origins.push({ ...rest, skipped: declined });
        touched.push(o.docId);
      }
      continue;
    }
    const restored = { ...rest, base: undo.base, sharedAt: undo.sharedAt, givenName: undo.givenName };
    if (undo.changed && !undo.before) {
      // The update added it, and it's untouched: take it away again.
      await deleteDoc(o.docId);
      deleted.push(o.docId);
      continue;
    }
    if (undo.changed && undo.before) {
      const { meshes: _m, assembly: _a, ...keep } = rec!;
      const back: StoredDoc = {
        ...keep,
        name: undo.before.name,
        doc: undo.before.doc,
        ...(undo.before.assembly ? { assembly: undo.before.assembly } : {}),
        updatedAt: now,
      };
      await putDoc(back);
      written.push(back);
    } else {
      touched.push(o.docId);
    }
    origins.push({ ...restored, skipped: declined });
  }
  await putOrigins(origins);
  await touch(touched, now);
  const root = group.find((o) => o.root);
  return { written, deleted, complete, rootId: root && !deleted.includes(root.docId) ? root.docId : null };
}

/** Decline a version (took it as a separate copy instead). */
export async function skipVersion(copyId: string, sharedAt: number): Promise<void> {
  const group = await copyGroup(copyId);
  await putOrigins(group.map(({ undo: _u, ...o }) => ({ ...o, skipped: sharedAt })));
  await touch(
    group.map((o) => o.docId),
    Date.now(),
  );
}

/** Stop following the original: the copy is just the user's own from now on.
 *  Resolves the documents re-saved (the open one may be among them). */
export async function stopFollowing(copyId: string): Promise<string[]> {
  const group = await copyGroup(copyId);
  await putOrigins(group.map(({ undo: _u, ...o }) => ({ ...o, detached: true as const })));
  const ids = group.map((o) => o.docId);
  await touch(ids, Date.now());
  return ids;
}
