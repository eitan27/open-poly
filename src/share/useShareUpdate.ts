// Is there a newer version of the link the open document was copied from?
// (docs/SHARING-PLAN.md.) Checked when a copy is opened and when the tab comes
// back, at most every few minutes per link; the app then offers to review it
// (ShareUpdateDialog), and this writes the reviewed update, or undoes it.
import { useCallback, useEffect, useRef, useState } from "react";
import { migrateAssembly } from "../assembly/assembly";
import { migrateDocument } from "../document/document";
import { deleteDoc, listMeta, loadDoc, putDoc, type StoredDoc } from "../storage/db";
import type { ParsedBundle } from "./bundle";
import { fetchShared, ShareGoneError } from "./shareClient";
import { copyGroup, deleteOrigin, getOrigin, putOrigins, type Origin } from "./origins";
import type { UpdatePlan } from "./update";
import { changesBetween, type Version } from "./merge";

/** How often one link is asked for its version, at most. */
const CHECK_EVERY_MS = 5 * 60_000;

export interface PendingUpdate {
  copyId: string;
  /** The copy's shared document, as named here. */
  name: string;
  group: Origin[];
  parsed: ParsedBundle;
}

export interface AppliedUpdate {
  copyId: string;
  name: string;
  sharedAt: number;
}

const versionOf = (r: StoredDoc): Version => ({
  name: r.name,
  doc: r.doc,
  ...(r.assembly ? { assembly: r.assembly } : {}),
});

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
    records.push({
      before,
      rec: {
        id: d.localId,
        name: d.result.name,
        doc,
        ...(assembly ? { assembly } : {}),
        createdAt: before?.createdAt ?? now,
        // Rebuilt from the new content (the saved meshes are the old model's).
        updatedAt: now,
      },
    });
  }
  for (const { rec } of records) await putDoc(rec);
  const written = new Map(records.map((r) => [r.rec.id, r]));
  const origins: Origin[] = plan.docs.map((d) => {
    const prev = bySource.get(d.sourceId);
    const w = written.get(d.localId);
    return {
      docId: d.localId,
      copyId: pending.copyId,
      shareId: group[0].shareId,
      sourceId: d.sourceId,
      root: d.sourceId === parsed.root,
      sharedAt: parsed.sharedAt,
      base: d.theirs,
      givenName: d.result.name,
      ...(w
        ? {
            undo: {
              ...(w.before ? { before: versionOf(w.before) } : {}),
              base: prev?.docId === d.localId ? prev.base : d.theirs,
              sharedAt: prev?.sharedAt ?? 0,
              givenName: prev?.givenName ?? d.result.name,
              after: versionOf(w.rec),
            },
          }
        : {}),
    };
  });
  await putOrigins(origins);
  return records.map((r) => r.rec);
}

/** Put back what the last update changed, where nothing was edited since.
 *  Resolves the records written, and whether everything could be undone. */
export async function undoUpdate(copyId: string): Promise<{ written: StoredDoc[]; complete: boolean }> {
  const group = await copyGroup(copyId);
  const written: StoredDoc[] = [];
  const origins: Origin[] = [];
  let complete = true;
  const now = Date.now();
  for (const o of group) {
    if (!o.undo) continue;
    const rec = await loadDoc(o.docId);
    // Compared as the review compares: a placement the solver moved, or the
    // app saving the document again unchanged, isn't an edit.
    if (!rec || changesBetween(o.undo.after, versionOf(rec)).length) {
      complete = false;
      continue;
    }
    const { undo, ...rest } = o;
    if (!undo.before) {
      // The update added it, and it's untouched: take it away again.
      await deleteDoc(o.docId);
      await deleteOrigin(o.docId);
      continue;
    }
    const back: StoredDoc = {
      ...rec,
      name: undo.before.name,
      doc: undo.before.doc,
      ...(undo.before.assembly ? { assembly: undo.before.assembly } : {}),
      meshes: undefined,
      updatedAt: now,
    };
    await putDoc(back);
    written.push(back);
    origins.push({ ...rest, base: undo.base, sharedAt: undo.sharedAt, givenName: undo.givenName });
  }
  await putOrigins(origins);
  return { written, complete };
}

export function useShareUpdate(activeId: string | null, enabled: boolean) {
  const [pending, setPending] = useState<PendingUpdate | null>(null);
  const [applied, setApplied] = useState<AppliedUpdate | null>(null);
  const checkedAt = useRef(new Map<string, number>());
  /** `<copyId>:<sharedAt>` put off with Not now, for this visit. */
  const snoozed = useRef(new Set<string>());
  const activeRef = useRef(activeId);
  activeRef.current = activeId;

  const check = useCallback(
    async (opts: { force?: boolean } = {}) => {
      const id = activeRef.current;
      if (!enabled || !id) return;
      const origin = await getOrigin(id).catch(() => undefined);
      if (!origin || origin.gone) {
        setPending((p) => (p && p.group.some((o) => o.docId === id) ? p : null));
        return;
      }
      const last = checkedAt.current.get(origin.shareId) ?? 0;
      if (!opts.force && Date.now() - last < CHECK_EVERY_MS) return;
      checkedAt.current.set(origin.shareId, Date.now());
      let parsed: ParsedBundle;
      try {
        parsed = await fetchShared(origin.shareId);
      } catch (e) {
        if (e instanceof ShareGoneError) {
          const group = await copyGroup(origin.copyId);
          await putOrigins(group.map((o) => ({ ...o, gone: true as const })));
        }
        return; // offline or busy: next time
      }
      if (activeRef.current !== id) return;
      const group = await copyGroup(origin.copyId);
      const root = group.find((o) => o.root) ?? origin;
      const newer =
        parsed.sharedAt > root.sharedAt &&
        parsed.sharedAt !== root.skipped &&
        !snoozed.current.has(`${origin.copyId}:${parsed.sharedAt}`);
      if (!newer) {
        setPending(null);
        return;
      }
      const meta = (await listMeta()).find((m) => m.id === root.docId);
      setPending({ copyId: origin.copyId, name: meta?.name ?? parsed.docs.get(parsed.root)!.name, group, parsed });
    },
    [enabled],
  );

  useEffect(() => {
    setPending((p) => (p && activeId && p.group.some((o) => o.docId === activeId) ? p : null));
    void check();
  }, [activeId, check]);

  useEffect(() => {
    if (!enabled) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [enabled, check]);

  /** Put it off for this visit; it's offered again next time. */
  const notNow = useCallback(() => {
    setPending((p) => {
      if (p) snoozed.current.add(`${p.copyId}:${p.parsed.sharedAt}`);
      return null;
    });
  }, []);

  /** Took it as a separate copy: never offer this version to this copy again. */
  const skip = useCallback(async (p: PendingUpdate) => {
    const group = await copyGroup(p.copyId);
    await putOrigins(group.map((o) => ({ ...o, skipped: p.parsed.sharedAt })));
    setPending(null);
  }, []);

  const markApplied = useCallback((p: PendingUpdate) => {
    setPending(null);
    setApplied({ copyId: p.copyId, name: p.name, sharedAt: p.parsed.sharedAt });
  }, []);

  /** Undo the update just applied; snoozes it for this visit. */
  const undo = useCallback(async () => {
    const a = applied;
    if (!a) return null;
    setApplied(null);
    snoozed.current.add(`${a.copyId}:${a.sharedAt}`);
    return undoUpdate(a.copyId);
  }, [applied]);

  return {
    pending,
    applied,
    notNow,
    skip,
    markApplied,
    undo,
    dismissApplied: () => setApplied(null),
    /** Ask now (the Review button of a copy whose check was throttled). */
    recheck: () => check({ force: true }),
  };
}
