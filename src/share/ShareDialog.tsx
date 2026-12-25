// Share: a public, read-only link to the open document (docs/SHARING-PLAN.md).
// Make the link, copy it, push a newer version to it, or stop it.
import { useCallback, useEffect, useRef, useState } from "react";
import { Modal } from "../ui/Modal";
import type { DriveSync } from "../sync/useDriveSync";
import type { RemoteShare } from "../sync/driveApi";
import type { Document } from "../document/types";
import type { AssemblyDoc } from "../assembly/types";
import { loadDoc } from "../storage/db";
import { readSource, type BuildDocument } from "../assembly/useAssemblySources";
import { shareMembers, shareStatus, type ShareStatus } from "./bundle";
import { SHARE_PREVIEW_THUMBNAIL } from "./previewConfig";
import {
  fetchSharedVersion,
  findShare,
  prepareShare,
  publishShare,
  ShareGoneError,
  shareUrl,
  stopShare,
} from "./shareClient";
import "../ui/DocumentsDialog.css";
import "../ui/DriveDialog.css";
import "./share.css";

interface Props {
  docId: string;
  docName: string;
  /** The open document as it is now, saved or not. */
  doc: Document;
  assembly: AssemblyDoc | null;
  drive: DriveSync;
  /** Persist the open document, so the bundle has its latest edits. */
  flushSave: () => Promise<void>;
  /** Builds a part that has no current build here, so the link carries one. */
  build: BuildDocument | null;
  /** The link preview picture of the current view (thumbnail.ts), or null. */
  captureThumbnail: () => Promise<string | null>;
  onClose: () => void;
  /** Open the list of every shared link. */
  onManage: () => void;
}

type State =
  | { kind: "loading" }
  | { kind: "none" }
  | { kind: "confirmMissing"; missing: number }
  | { kind: "shared"; share: RemoteShare; status: ShareStatus | "broken" }
  | { kind: "busy"; what: string };

/** What the dialog says about a link, after when it was shared. */
const STATUS_TEXT: Record<ShareStatus | "broken", { text: string; warn?: true }> = {
  same: { text: "It's up to date." },
  changed: { text: "You've changed it since; viewers still see that version.", warn: true },
  unbuilt: { text: "It was shared before it finished building. Update it so it opens faster for viewers." },
  missing: { text: "Some parts it uses aren't on this device, so changes to it can't be checked.", warn: true },
  unknown: { text: "" },
  broken: { text: "Viewers can't open this link right now. Update it to repair it.", warn: true },
};

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function ShareDialog({
  docId,
  docName,
  doc,
  assembly,
  drive,
  flushSave,
  build,
  captureThumbnail,
  onClose,
  onManage,
}: Props) {
  const api = drive.api;
  const [state, setState] = useState<State>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Read through a ref: `refresh` mustn't re-run for every edit.
  const openRef = useRef({ name: docName, doc, assembly });
  openRef.current = { name: docName, doc, assembly };

  /** Re-read the link's state. After a failure (`keepError`), the error
   *  stays up: it's what the user needs to see. */
  const refresh = useCallback(
    async (opts: { keepError?: boolean } = {}) => {
      if (!api) return;
      if (!opts.keepError) setError(null);
      try {
        const share = await findShare(api, docId);
        if (!share?.shareId) {
          setState({ kind: "none" });
          return;
        }
        // The open document as shown, since its last edit may not be saved yet.
        // Compared without saving it: that could undo another tab's edits.
        const status = await shareStatus(docId, share.content, async (id) => {
          const rec = await loadDoc(id);
          if (!rec || id !== docId) return rec;
          const { name, doc, assembly } = openRef.current;
          return { ...rec, name, doc, assembly: assembly ?? undefined };
        });
        setState({ kind: "shared", share, status });
        // Up to date, but does it open? Its public access can be removed in
        // Drive, and an update puts it back.
        if (status !== "same") return;
        fetchSharedVersion(share.shareId).catch((e) => {
          if (!(e instanceof ShareGoneError)) return;
          setState((s) => (s.kind === "shared" && s.share === share ? { ...s, status: "broken" } : s));
        });
      } catch (e) {
        setError((e as Error).message);
        setState({ kind: "none" });
      }
    },
    [api, docId],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Closed while it builds the parts: the link isn't wanted any more, so none
  // is made or updated after it.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  /** Write the current version to the link (a new link if there is none). */
  const publish = async (allowMissing: boolean) => {
    if (!api) return;
    const existing = state.kind === "shared" ? state.share : null;
    setError(null);
    const what = existing ? "Updating the shared version…" : "Creating the link…";
    setState({ kind: "busy", what });
    try {
      await flushSave();
      // A part that can't be built is shared without a build, not held back.
      const root = await loadDoc(docId);
      const parts = root?.assembly ? shareMembers(root).slice(1) : [];
      for (const [i, id] of parts.entries()) {
        if (closed.current) return;
        await readSource(id, build, (name) =>
          setState({ kind: "busy", what: `Building part ${i + 1} of ${parts.length}: ${name}…` }),
        );
      }
      if (closed.current) return;
      setState({ kind: "busy", what });
      const built = await prepareShare(docId);
      if (!built) throw new Error("This document couldn't be read.");
      if (built.missing.length && !allowMissing) {
        setState({ kind: "confirmMissing", missing: built.missing.length });
        return;
      }
      const thumbnail = SHARE_PREVIEW_THUMBNAIL ? await captureThumbnail().catch(() => null) : null;
      if (thumbnail) built.bundle.thumbnail = thumbnail;
      if (closed.current) return;
      const share = await publishShare(api, built, docName, existing ?? (await findShare(api, docId)));
      setState({ kind: "shared", share, status: "same" });
    } catch (e) {
      setError((e as Error).message);
      await refresh({ keepError: true });
    }
  };

  const stop = async () => {
    if (!api || state.kind !== "shared") return;
    const share = state.share;
    setError(null);
    setState({ kind: "busy", what: "Stopping the link…" });
    try {
      await stopShare(api, share);
      setState({ kind: "none" });
    } catch (e) {
      setError((e as Error).message);
      await refresh({ keepError: true });
    }
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the field is selectable as a fallback */
    }
  };

  const isAssembly = !!assembly;
  const what = isAssembly ? "assembly" : "part";

  return (
    <Modal onClose={onClose} ariaLabel="Share" className="docs-dialog drive-dialog share-dialog" escapeCapture>
      <div className="docs-header">
        <h2>Share “{docName}”</h2>
        <button className="row-icon docs-close" title="Close (Esc)" onClick={onClose}>
          ✕
        </button>
      </div>

      {!api ? (
        <>
          <p>
            A share link is a file in your Google Drive that anyone with the link can view. Connect Google Drive to make
            one.
          </p>
          <div className="share-actions">
            <button className="text-btn drive-primary" disabled={drive.connecting} onClick={() => void drive.connect()}>
              Connect Google Drive
            </button>
          </div>
        </>
      ) : state.kind === "loading" ? (
        <p>
          <span className="status-spinner" aria-hidden /> Checking for a link…
        </p>
      ) : state.kind === "busy" ? (
        <p>
          <span className="status-spinner" aria-hidden /> {state.what}
        </p>
      ) : state.kind === "confirmMissing" ? (
        <>
          <p className="share-warn">
            {state.missing === 1
              ? "One part document this assembly uses isn't"
              : `${state.missing} part documents this assembly uses aren't`}{" "}
            on this device, so viewers won't see {state.missing === 1 ? "it" : "them"}. If they're in your Drive, sync
            first and share again.
          </p>
          <div className="share-actions">
            <button className="text-btn" onClick={() => void refresh()}>
              Cancel
            </button>
            <button className="text-btn drive-primary" onClick={() => void publish(true)}>
              Share anyway
            </button>
          </div>
        </>
      ) : state.kind === "none" ? (
        <>
          <p>
            Anyone with the link can view this {what}, measure it and copy it into their own Open Poly, without signing
            in. Nobody can change yours.
            {isAssembly && " The part documents it uses are included."}
          </p>
          <p className="share-note">
            The link shows the {what} as it is when you share it. It's kept as a file in your Google Drive, in “Open
            Poly shared links”, and doesn't show your name or email.
            {SHARE_PREVIEW_THUMBNAIL &&
              " Its preview in chats and posts pictures the model from the angle you're viewing it at now."}
          </p>
          <div className="share-actions">
            <button className="text-btn drive-primary" onClick={() => void publish(false)}>
              Create link
            </button>
          </div>
        </>
      ) : (
        <>
          <p>Anyone with this link can view this {what}:</p>
          <div className="share-link-row">
            <input
              readOnly
              value={shareUrl(state.share.shareId!)}
              aria-label="Share link"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button className="text-btn drive-primary" onClick={() => void copy(shareUrl(state.share.shareId!))}>
              {copied ? "Copied" : "Copy link"}
            </button>
          </div>
          <p className="share-note">
            Shared version from {when(state.share.sharedAt)}.{" "}
            <span className={STATUS_TEXT[state.status].warn && "share-warn"}>{STATUS_TEXT[state.status].text}</span>
          </p>
          {SHARE_PREVIEW_THUMBNAIL && state.status !== "same" && (
            <p className="share-note">
              Updating also retakes the link's preview picture, from the angle you're viewing the model at now.
            </p>
          )}
          <p className="share-note">
            Removing Open Poly from your Google account doesn't stop this link. Stop it here, or delete the file in
            Drive.
          </p>
          <div className="share-actions">
            <button className="text-btn" onClick={() => void stop()}>
              Stop sharing
            </button>
            <button
              className="text-btn"
              disabled={state.status === "same"}
              title={state.status === "same" ? "Nothing has changed since you shared it" : undefined}
              onClick={() => void publish(false)}
            >
              Update shared version
            </button>
          </div>
        </>
      )}
      {error && <p className="share-warn">{error}</p>}
      {api && (
        <p className="share-note share-manage">
          <button className="banner-link" onClick={onManage}>
            All your shared links…
          </button>
        </p>
      )}
    </Modal>
  );
}
