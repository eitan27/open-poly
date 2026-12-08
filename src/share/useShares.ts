// The account's share links, for the Shared links dialog, the link marks in
// the Documents dialog and the delete confirmations (docs/SHARING-PLAN.md).
// Read from Drive (each link is a bundle file there), so links made on other
// devices, or whose document is gone, are listed too.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DriveApi, RemoteShare } from "../sync/driveApi";
import { stopSharesOf } from "./shareClient";

export interface Shares {
  /** Live links, newest first; null until first read (or with no Drive). */
  list: RemoteShare[] | null;
  /** Documents that have a live link. */
  sharedDocIds: Record<string, true>;
  refresh: () => Promise<void>;
  /** Stop every link of these documents; see stopSharesOf. */
  stopFor: (docIds: string[]) => Promise<void>;
}

export function useShares(api: DriveApi | null): Shares {
  const [list, setList] = useState<RemoteShare[] | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;

  const refresh = useCallback(async () => {
    const a = apiRef.current;
    if (!a) {
      setList(null);
      return;
    }
    try {
      const all = await a.listShares();
      if (apiRef.current !== a) return;
      // A bundle with no link id is one whose link was never made (an error
      // mid-share): nothing public, so not listed.
      setList(all.filter((s) => s.shareId).sort((x, y) => y.sharedAt - x.sharedAt));
    } catch {
      /* offline: keep what we had */
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [api, refresh]);

  const stopFor = useCallback(
    async (docIds: string[]) => {
      const a = apiRef.current;
      if (!a || !docIds.length) return;
      if ((await stopSharesOf(a, docIds)) > 0) await refresh();
    },
    [refresh],
  );

  const sharedDocIds = useMemo(() => {
    const out: Record<string, true> = {};
    for (const s of list ?? []) if (s.docId) out[s.docId] = true;
    return out;
  }, [list]);

  return { list, sharedDocIds, refresh, stopFor };
}
