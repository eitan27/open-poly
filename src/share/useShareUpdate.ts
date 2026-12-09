// A copy of a share link follows its original, the way a fork follows
// upstream (docs/SHARING-PLAN.md): is there a newer version of the link the
// open document was copied from? Asked when a copy is opened and when the tab
// comes back, at most every few minutes per link, and only for the version
// (not the documents). The top bar shows where the copy stands (ForkStatus);
// a newer version is also announced once, and reviewed in ShareUpdateDialog.
// The writes are updateOps.ts.
import { useCallback, useEffect, useRef, useState } from "react";
import { listMeta } from "../storage/db";
import { fetchShared, fetchSharedVersion, ShareGoneError } from "./shareClient";
import { copyGroup, getOrigin } from "./origins";
import { skipVersion, stopFollowing, undoUpdate, type PendingUpdate, type UndoResult } from "./updateOps";

export type { PendingUpdate } from "./updateOps";

/** How often one link is asked for its version, at most. */
const CHECK_EVERY_MS = 5 * 60_000;

export type ForkState =
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "available"; sharedAt: number }
  /** The newest version is one the user declined. */
  | { kind: "skipped"; sharedAt: number }
  /** The owner stopped sharing it (or deleted it), or Open Poly disabled it
   *  (`disabled`): nothing more will come. */
  | { kind: "gone"; disabled?: boolean }
  /** Couldn't ask: offline, busy, or links not offered here. */
  | { kind: "unknown"; message: string };

/** Where the open document's copy stands against its original. */
export interface ForkStatus {
  copyId: string;
  shareId: string;
  /** The copy's shared document (the open one may be one of its parts). */
  rootId: string;
  /** Its name here. */
  name: string;
  /** The original's version the copy is at. */
  heldAt: number;
  state: ForkState;
}

export interface AppliedUpdate {
  copyId: string;
  name: string;
  sharedAt: number;
}

export function useShareUpdate(activeId: string | null, enabled: boolean) {
  const [fork, setFork] = useState<ForkStatus | null>(null);
  const [applied, setApplied] = useState<AppliedUpdate | null>(null);
  /** The newest version each link reported, and when it was asked. */
  const latest = useRef(new Map<string, { at: number; version: number | "gone" | "disabled" }>());
  /** `<copyId>:<sharedAt>` whose announcement was put off (Not now), for
   *  this visit; the top bar still says it's there. */
  const [snoozed, setSnoozed] = useState<ReadonlySet<string>>(new Set());
  const activeRef = useRef(activeId);
  activeRef.current = activeId;

  const check = useCallback(
    async (opts: { force?: boolean } = {}) => {
      const id = activeRef.current;
      const origin = enabled && id ? await getOrigin(id).catch(() => undefined) : undefined;
      if (!origin || origin.detached) {
        if (activeRef.current === id) setFork(null);
        return;
      }
      const group = await copyGroup(origin.copyId);
      const root = group.find((o) => o.root) ?? origin;
      const meta = (await listMeta()).find((m) => m.id === root.docId);
      const base = {
        copyId: origin.copyId,
        shareId: origin.shareId,
        rootId: root.docId,
        name: meta?.name ?? root.givenName,
        heldAt: root.sharedAt,
      };
      const stateOf = (v: number | "gone" | "disabled"): ForkState =>
        typeof v === "string"
          ? { kind: "gone", ...(v === "disabled" ? { disabled: true } : {}) }
          : v <= root.sharedAt
            ? { kind: "current" }
            : v === root.skipped
              ? { kind: "skipped", sharedAt: v }
              : { kind: "available", sharedAt: v };
      const known = latest.current.get(origin.shareId);
      if (known && !opts.force && Date.now() - known.at < CHECK_EVERY_MS) {
        if (activeRef.current === id) setFork({ ...base, state: stateOf(known.version) });
        return;
      }
      if (activeRef.current === id) {
        setFork((f) => ({ ...base, state: f?.copyId === base.copyId ? f.state : { kind: "checking" } }));
      }
      let state: ForkState;
      try {
        const v = await fetchSharedVersion(origin.shareId);
        latest.current.set(origin.shareId, { at: Date.now(), version: v });
        state = stateOf(v);
      } catch (e) {
        // Gone is only ever remembered for this visit: a link can't come
        // back, but a wrong answer (a deploy without links) mustn't stick.
        if (e instanceof ShareGoneError) {
          const v = e.disabled ? "disabled" : "gone";
          latest.current.set(origin.shareId, { at: Date.now(), version: v });
          state = stateOf(v);
        } else state = { kind: "unknown", message: (e as Error).message };
      }
      if (activeRef.current === id) setFork({ ...base, state });
    },
    [enabled],
  );

  useEffect(() => {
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

  /** The newer version's documents, for the review: null if there's nothing
   *  newer after all. Throws if they can't be read. */
  const review = useCallback(async (): Promise<PendingUpdate | null> => {
    if (!fork) return null;
    const parsed = await fetchShared(fork.shareId, { fresh: true });
    latest.current.set(fork.shareId, { at: Date.now(), version: parsed.sharedAt });
    const group = await copyGroup(fork.copyId);
    const held = group.find((o) => o.root)?.sharedAt ?? fork.heldAt;
    void check();
    if (parsed.sharedAt <= held) return null;
    return { copyId: fork.copyId, name: fork.name, group, parsed };
  }, [fork, check]);

  const available = fork?.state.kind === "available" ? fork.state.sharedAt : null;
  /** Announce a newer version once (a bar), unless put off this visit. */
  const announce = available !== null && !snoozed.has(`${fork!.copyId}:${available}`);

  const notNow = useCallback(() => {
    if (fork && available !== null) setSnoozed((s) => new Set([...s, `${fork.copyId}:${available}`]));
  }, [fork, available]);

  /** Took it as a separate copy: this version isn't offered to this one. */
  const skip = useCallback(
    async (p: PendingUpdate) => {
      await skipVersion(p.copyId, p.parsed.sharedAt);
      void check();
    },
    [check],
  );

  const markApplied = useCallback(
    (p: PendingUpdate) => {
      setApplied({ copyId: p.copyId, name: p.name, sharedAt: p.parsed.sharedAt });
      void check();
    },
    [check],
  );

  /** Undo the update just applied: which declines that version. */
  const undo = useCallback(async (): Promise<UndoResult | null> => {
    const a = applied;
    if (!a) return null;
    setApplied(null);
    const r = await undoUpdate(a.copyId);
    void check();
    return r;
  }, [applied, check]);

  /** Stop following the original. Resolves the documents re-saved. */
  const stop = useCallback(async (): Promise<string[]> => {
    if (!fork) return [];
    setApplied((a) => (a?.copyId === fork.copyId ? null : a));
    const ids = await stopFollowing(fork.copyId);
    void check();
    return ids;
  }, [fork, check]);

  return {
    fork,
    announce,
    notNow,
    review,
    skip,
    applied,
    markApplied,
    undo,
    dismissApplied: () => setApplied(null),
    stop,
    /** Ask the original now, not waiting for the next check. */
    recheck: () => check({ force: true }),
  };
}
