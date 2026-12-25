// Every share link this account has (docs/SHARING-PLAN.md): copy, open,
// update or stop each, or stop them all. Listed from Drive, so links made on
// another device, or whose document was deleted, show up too, and can still be
// stopped.
import { useCallback, useEffect, useState } from "react";
import { Modal } from "../ui/Modal";
import type { DriveApi, RemoteShare } from "../sync/driveApi";
import { listMeta, loadDoc, type DocMeta } from "../storage/db";
import { shareStatus, type ShareStatus } from "./bundle";
import { prepareShare, publishShare, shareUrl, stopShare } from "./shareClient";
import { SHARE_PREVIEW_THUMBNAIL } from "./previewConfig";
import type { Shares } from "./useShares";
import "../ui/DocumentsDialog.css";
import "../ui/DriveDialog.css";
import "./share.css";

interface Props {
  api: DriveApi;
  shares: Shares;
  /** Documents only in Drive (not on this device), by Open Poly id. */
  cloudDocIds: ReadonlySet<string>;
  activeId: string | null;
  /** Persist the open document, so an update has its latest edits. */
  flushSave: () => Promise<void>;
  /** The preview picture of the current view (only for the open document). */
  captureThumbnail: () => Promise<string | null>;
  onOpenDocument: (id: string) => void;
  onClose: () => void;
}

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The picture the link shows now, to keep when updating a document that
 *  isn't open (there's no view to take a new one from). */
async function currentThumbnail(shareId: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/view/${encodeURIComponent(shareId)}`);
    if (!res.ok) return null;
    const t = ((await res.json()) as { thumbnail?: unknown }).thumbnail;
    return typeof t === "string" ? t : null;
  } catch {
    return null;
  }
}

export function SharedLinksDialog({
  api,
  shares,
  cloudDocIds,
  activeId,
  flushSave,
  captureThumbnail,
  onOpenDocument,
  onClose,
}: Props) {
  const [metas, setMetas] = useState<Map<string, DocMeta> | null>(null);
  /** How each link compares with its document now, by fileId. */
  const [statuses, setStatuses] = useState<Record<string, ShareStatus>>({});
  const [busy, setBusy] = useState<string | null>(null); // a fileId, or "all"
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const list = shares.list;

  const reload = useCallback(async () => {
    const m = new Map((await listMeta()).map((x) => [x.id, x]));
    setMetas(m);
    const next: Record<string, ShareStatus> = {};
    for (const s of shares.list ?? []) {
      if (s.docId && m.has(s.docId)) next[s.fileId] = await shareStatus(s.docId, s.content, loadDoc);
    }
    setStatuses(next);
  }, [shares.list]);

  useEffect(() => {
    void shares.refresh();
    // Once, on open: the list is re-read after each change below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await shares.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const update = (s: RemoteShare) =>
    act(s.fileId, async () => {
      const docId = s.docId!;
      if (docId === activeId) await flushSave();
      const built = await prepareShare(docId);
      if (!built) throw new Error(`“${s.name}” couldn't be read.`);
      if (built.missing.length) {
        throw new Error(
          `Some parts “${s.name}” uses aren't on this device. Open it and use Share… to update it anyway.`,
        );
      }
      if (SHARE_PREVIEW_THUMBNAIL) {
        const picture = docId === activeId ? await captureThumbnail() : await currentThumbnail(s.shareId!);
        if (picture) built.bundle.thumbnail = picture;
      }
      const name = metas?.get(docId)?.name ?? s.name;
      await publishShare(api, built, name, s);
    });

  const stop = (s: RemoteShare) => act(s.fileId, () => stopShare(api, s));

  const stopAll = () =>
    act("all", async () => {
      setConfirmAll(false);
      for (const s of list ?? []) await stopShare(api, s);
    });

  const copy = async (s: RemoteShare) => {
    try {
      await navigator.clipboard.writeText(shareUrl(s.shareId!));
      setCopied(s.fileId);
      setTimeout(() => setCopied((c) => (c === s.fileId ? null : c)), 1500);
    } catch {
      /* the link is shown, selectable, as a fallback */
    }
  };

  return (
    <Modal
      onClose={onClose}
      ariaLabel="Shared links"
      className="docs-dialog drive-dialog share-dialog shared-links-dialog"
      escapeCapture
    >
      <div className="docs-header">
        <h2>Shared links</h2>
        <button className="row-icon docs-close" title="Close (Esc)" onClick={onClose}>
          ✕
        </button>
      </div>

      {list === null || metas === null ? (
        <p>
          <span className="status-spinner" aria-hidden /> Reading your links…
        </p>
      ) : list.length === 0 ? (
        <p className="share-note">Nothing is shared. Share a document from its Share… button.</p>
      ) : (
        <>
          <p className="share-note">
            Anyone with one of these links can view that document. Deleting a document stops its link.
          </p>
          <ul className="docs-list shared-links">
            {list.map((s) => {
              const meta = s.docId ? metas.get(s.docId) : undefined;
              const name = meta?.name ?? s.name;
              const where = meta
                ? null
                : s.docId && cloudDocIds.has(s.docId)
                  ? "Only in Google Drive"
                  : "Document deleted";
              const status = meta && statuses[s.fileId];
              // Not with parts missing here: updating would drop them.
              const canUpdate = status === "changed" || status === "unbuilt" || status === "unknown";
              const rowBusy = busy === s.fileId || busy === "all";
              return (
                <li key={s.fileId} className="shared-link-row">
                  <div className="shared-link-main">
                    <span className="shared-link-name">{name}</span>
                    <span className="shared-link-meta">
                      Shared {when(s.sharedAt)}
                      {where && <> · {where}</>}
                      {status === "changed" && <span className="share-warn"> · Changed since</span>}
                    </span>
                    <a className="shared-link-url" href={shareUrl(s.shareId!)} target="_blank" rel="noreferrer">
                      {shareUrl(s.shareId!)}
                    </a>
                  </div>
                  <div className="shared-link-actions">
                    {rowBusy && <span className="status-spinner" aria-hidden />}
                    <button className="text-btn" disabled={!!busy} onClick={() => void copy(s)}>
                      {copied === s.fileId ? "Copied" : "Copy link"}
                    </button>
                    {meta && s.docId !== activeId && (
                      <button className="text-btn" disabled={!!busy} onClick={() => onOpenDocument(s.docId!)}>
                        Open
                      </button>
                    )}
                    {canUpdate && (
                      <button className="text-btn" disabled={!!busy} onClick={() => void update(s)}>
                        Update
                      </button>
                    )}
                    <button className="text-btn" disabled={!!busy} onClick={() => void stop(s)}>
                      Stop sharing
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="share-actions">
            {confirmAll ? (
              <>
                <span className="share-warn">
                  Stop all {list.length} link{list.length === 1 ? "" : "s"}? They stop working for everyone.
                </span>
                <button className="text-btn" onClick={() => setConfirmAll(false)}>
                  Cancel
                </button>
                <button className="text-btn docs-delete-confirm" onClick={() => void stopAll()}>
                  Stop all
                </button>
              </>
            ) : (
              <button className="text-btn" disabled={!!busy} onClick={() => setConfirmAll(true)}>
                Stop all sharing…
              </button>
            )}
          </div>
        </>
      )}
      {error && <p className="share-warn">{error}</p>}
    </Modal>
  );
}
