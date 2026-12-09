// The account's share links, for the Shared links dialog, the link marks in
// the Documents dialog and the delete confirmations (docs/SHARING-PLAN.md).
// Read from Drive (each link is a bundle file there), so links made on other
// devices, or whose document is gone, are listed too.
//
// A deleted document's link must stop, but a delete mustn't wait on Drive (or
// fail offline). So a delete stops the links already known here, and queues
// the document: the next time the list is read (now, if Drive answers), any
// link of a queued document is stopped too — one made on another device, or
// one a stop that failed offline left running.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DriveApi, RemoteShare } from "../sync/driveApi";
import { listMeta } from "../storage/db";
import { stopShare } from "./shareClient";

export interface Shares {
  /** Live links, newest first; null until first read (or with no Drive). */
  list: RemoteShare[] | null;
  /** Documents that have a live link. */
  sharedDocIds: Record<string, true>;
  refresh: () => Promise<void>;
  /** A document is about to be deleted: remember to stop its links, even if
   *  the page closes before stopFor runs. */
  queue: (docIds: string[]) => void;
  /** The delete didn't happen after all: don't stop their links later. */
  unqueue: (docIds: string[]) => void;
  /** A document was deleted: stop its links (see above). Never throws: what
   *  can't be stopped now is stopped when Drive next answers. */
  stopFor: (docIds: string[]) => Promise<void>;
}

const PENDING_KEY = "openpoly.pendingShareStops";

function readPending(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writePending(ids: string[]): void {
  try {
    if (ids.length) localStorage.setItem(PENDING_KEY, JSON.stringify([...new Set(ids)]));
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    /* storage full or off: the Shared links list still shows the link */
  }
}

/** Stop the links of queued documents; returns the shares left running. */
async function stopPending(api: DriveApi, all: RemoteShare[]): Promise<RemoteShare[]> {
  const queued = new Set(readPending());
  if (!queued.size) return all;
  const pending = new Set(queued);
  // A queued document still here wasn't deleted (the page closed mid-way,
  // or the delete is still going): its link is left alone, and the queue
  // forgets it. A delete that does finish queues it again.
  const here = new Set((await listMeta()).map((m) => m.id));
  for (const id of pending) if (here.has(id)) pending.delete(id);
  const left: RemoteShare[] = [];
  const failed = new Set<string>();
  for (const s of all) {
    if (!s.docId || !pending.has(s.docId)) {
      left.push(s);
      continue;
    }
    try {
      await stopShare(api, s);
    } catch {
      failed.add(s.docId);
      left.push(s);
    }
  }
  // Re-read before writing: a delete may have queued more meanwhile.
  writePending(readPending().filter((id) => failed.has(id) || !queued.has(id)));
  return left;
}

export function useShares(api: DriveApi | null): Shares {
  const [list, setList] = useState<RemoteShare[] | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  const listRef = useRef(list);
  listRef.current = list;
  // One read at a time; asked again meanwhile → one more read after it.
  const inFlight = useRef<Promise<void> | null>(null);
  const again = useRef(false);

  const readOnce = useCallback(async () => {
    const a = apiRef.current;
    if (!a) {
      setList(null);
      return;
    }
    try {
      const all = await stopPending(a, await a.listShares());
      if (apiRef.current !== a) return;
      // A bundle with no link id is one whose link was never made (an error
      // mid-share): nothing public, so not listed.
      setList(all.filter((s) => s.shareId).sort((x, y) => y.sharedAt - x.sharedAt));
    } catch {
      /* offline: keep what we had; queued stops wait for the next read */
    }
  }, []);

  const refresh = useCallback((): Promise<void> => {
    if (inFlight.current) {
      again.current = true;
      return inFlight.current;
    }
    const run = (async () => {
      do {
        again.current = false;
        await readOnce();
      } while (again.current);
    })().finally(() => {
      inFlight.current = null;
    });
    inFlight.current = run;
    return run;
  }, [readOnce]);

  useEffect(() => {
    void refresh();
  }, [api, refresh]);

  const stopFor = useCallback(
    async (docIds: string[]) => {
      const a = apiRef.current;
      if (!a || !docIds.length) return;
      const ids = new Set(docIds);
      writePending([...readPending(), ...docIds]);
      // The links known here stop now; a failure leaves them queued.
      for (const s of listRef.current ?? []) {
        if (!s.docId || !ids.has(s.docId)) continue;
        try {
          await stopShare(a, s);
        } catch {
          /* queued */
        }
      }
      // And the rest (unknown here, or failed) as soon as Drive answers,
      // without holding up the delete.
      void refresh();
    },
    [refresh],
  );

  const sharedDocIds = useMemo(() => {
    const out: Record<string, true> = {};
    for (const s of list ?? []) if (s.docId) out[s.docId] = true;
    return out;
  }, [list]);

  const queue = useCallback((docIds: string[]) => writePending([...readPending(), ...docIds]), []);

  const unqueue = useCallback((docIds: string[]) => {
    const drop = new Set(docIds);
    writePending(readPending().filter((id) => !drop.has(id)));
  }, []);

  return { list, sharedDocIds, refresh, queue, unqueue, stopFor };
}
