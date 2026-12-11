// The Documents manager: a centered modal listing every stored
// document from the cheap `meta` store — full records (feature trees + cached
// meshes) are NEVER loaded just to browse. All mutations are owned by App
// (which owns the switch flow); the dialog re-lists after each action settles.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
} from "react";
import { listMeta, onThumbChanged, type DocMeta } from "../storage/db";
import {
  ancestorsOf,
  buildTree,
  compareNames,
  deleteFolder,
  effectiveParent,
  folderContents,
  folderPath,
  listFolders,
  matchesQuery,
  wouldCycle,
  type Folder,
} from "../storage/folders";
import { createFolder, deleteFolderKeepContents, moveDocument, moveFolder, renameFolder } from "../storage/folderOps";
import { timeAgo } from "../storage/docNames";
import { CorruptDocError } from "../storage/docErrors";
import type { DocSyncState, KeptOnDevice } from "../sync/engine";
import { keptMessage } from "../sync/keptNotice";
import { DriveError, type RemoteDoc } from "../sync/driveApi";
import { Modal } from "./Modal";
import { uploadsFromDrop, uploadsFromFiles } from "./collectUploads";
import { bundleFilename, type UploadFile } from "../storage/bundle";
import type { ImportResult } from "../hooks/usePersistedDocuments";
import { DeleteDialog } from "./DeleteDialog";
import { coarsePointer } from "./phone";
import { cloudDeleteCopy, docDeleteCopy, folderDeleteCopy } from "./deleteCopy";

/** Google Drive's view of the list, present only while Drive is connected. */
export interface DocsDriveProps {
  states: Record<string, DocSyncState>;
  /** Drive's preview per local document, for those without their own yet. */
  driveThumbs: Record<string, string>;
  /** Documents in Drive that aren't on this device. */
  cloudOnly: RemoteDoc[];
  /** Open issues + pending first-connect choice, for the "needs attention" line. */
  attention: number;
  /** Sync's last try couldn't reach Google Drive. */
  offline: boolean;
  /** Local documents with a file in Google Drive. */
  inDrive: Record<string, true>;
  /** Bumped when sync changed local documents — the list re-reads. */
  revision: number;
  /** Download a Drive-only document and open it. */
  onOpenCloud: (fileId: string) => Promise<void>;
  onTrashCloud: (fileId: string) => Promise<void>;
  /** Delete here AND move the Drive file to Drive's trash. */
  onDeleteEverywhere: (id: string) => Promise<void>;
  /** Delete the copies here, leaving them in Drive — but only copies Drive
   *  holds exactly; the rest are kept and returned with why. */
  onRemoveFromDevice: (ids: string[]) => Promise<{ kept: KeptOnDevice[] }>;
  onUpload: (id: string) => Promise<void>;
  /** Open the Drive dialog, where issues are resolved. */
  onReview: () => void;
  /** Documents with a public share link (deleting one stops it). */
  shared?: Record<string, true>;
}

const SYNC_LABEL: Record<DocSyncState, string> = {
  synced: "☁ In Drive",
  pending: "☁ Syncing…",
  unsynced: "Not in Drive",
  blank: "Empty · syncs once edited",
  localOnly: "This device only",
  conflict: "⚠ Changed in two places",
  nameCollision: "⚠ Same name in Drive",
  remoteGone: "⚠ Deleted from Drive",
};

/** Which documents the list shows. Remembered per browser — a convenience, so
 *  every read and write is allowed to fail. */
type DocsTab = "all" | "parts" | "assemblies";
const TAB_KEY = "openpoly.docsTab";
const TABS: { id: DocsTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "parts", label: "Parts" },
  { id: "assemblies", label: "Assemblies" },
];
function readTab(): DocsTab {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return v === "parts" || v === "assemblies" ? v : "all";
  } catch {
    return "all";
  }
}
function inTab(m: DocMeta, tab: DocsTab): boolean {
  return tab === "all" || (tab === "assemblies") === (m.kind === "assembly");
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Which folders are open in the tree — per browser, not synced. */
const EXPANDED_KEY = "openpoly.docsExpanded";
function readExpanded(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/** What a row in the tree is: a document or a folder. */
type Item = { kind: "doc" | "folder"; id: string };
const DRAG_TYPE = "application/x-openpoly-item";
/** Indent per tree level, in px. */
const INDENT = 16;

interface Props {
  /** The document currently open in this tab (highlighted; can't be Opened). */
  activeId: string | null;
  /** Open on this folder (a breadcrumb was clicked): the All tab, the
   *  folder and everything above it expanded, scrolled to and highlighted. */
  focusFolder?: string | null;
  onClose: () => void;
  onOpen: (id: string) => Promise<void>;
  /** Create and open a new, empty document of this kind (closes the list),
   *  filed in `folderId` when given (null/absent = top level). */
  onNew: (kind: "part" | "assembly", folderId?: string | null) => void;
  onDuplicate: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRename: (id: string, name: string) => Promise<void>;
  /** Save as `.openpoly.json` (does not switch documents). */
  onExport: (id: string) => Promise<void>;
  /** Save a folder and everything in it (null: every document) as a .zip.
   *  Resolves how many documents went in. */
  onExportMany: (folderId: string | null, filename: string) => Promise<number>;
  /** Import `.openpoly.json` files, .zips of them, or a directory as new
   *  documents, folders and all. A lone document is opened. */
  onImport: (uploads: UploadFile[]) => Promise<ImportResult>;
  drive?: DocsDriveProps | null;
}

export function DocumentsDialog({
  activeId,
  focusFolder,
  onClose,
  onOpen,
  onNew,
  onDuplicate,
  onDelete,
  onRename,
  onExport,
  onExportMany,
  onImport,
  drive,
}: Props) {
  const [metas, setMetas] = useState<DocMeta[] | null>(null); // null = loading
  const [folders, setFolders] = useState<Folder[]>([]);
  const [renaming, setRenaming] = useState<{ kind: Item["kind"]; id: string; draft: string } | null>(null);
  // The row whose "Move to…" folder picker is open.
  const [moving, setMoving] = useState<Item | null>(null);
  // Drag-and-drop: what's being dragged, and the folder (or "top") under it.
  const [dragging, setDragging] = useState<Item | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const hoverOpenRef = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // A row "Show" just revealed: highlighted briefly and scrolled to.
  const [revealed, setRevealed] = useState<string | null>(null);
  const [expanded, setExpandedState] = useState<Set<string>>(readExpanded);
  const setExpanded = (next: Set<string>) => {
    setExpandedState(next);
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next]));
    } catch {
      /* best-effort */
    }
  };
  const toggle = (id: string) => {
    const next = new Set(expanded);
    if (!next.delete(id)) next.add(id);
    setExpanded(next);
  };
  const [busy, setBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  // What the last import or Export all did ("Imported 12 documents…").
  const [importNote, setImportNote] = useState<string | null>(null);
  // Set when Open/Duplicate/Rename/Delete/Export throws (most commonly: the
  // document is corrupt, or vanished under a concurrent action) — shown as a
  // banner instead of a silent no-op / unhandled rejection. "corrupted" gets
  // its own shape so the message can bold "Export as JSON" (still works on a
  // corrupt record); anything else renders as plain text.
  const [actionError, setActionError] = useState<
    { kind: "corrupted"; name: string } | { kind: "plain"; message: string } | null
  >(null);
  // What the open delete dialog is about (a Drive-only row: by its file id).
  const [deleting, setDeleting] = useState<{ kind: "doc" | "folder" | "cloud"; id: string } | null>(null);
  // What "Remove from this device" left in place, and why.
  const [keptNote, setKeptNote] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [tab, setTabState] = useState<DocsTab>(readTab);
  const setTab = (next: DocsTab) => {
    setTabState(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      /* best-effort */
    }
  };

  // Reads of the two databases can finish out of order (one may queue behind
  // a write the other doesn't), so only the latest reload may land: an older
  // one would put back a folder that was just deleted.
  const reloadSeq = useRef(0);
  const reload = useCallback(() => {
    const seq = ++reloadSeq.current;
    Promise.all([listMeta(), listFolders()])
      .then(([m, f]) => {
        if (seq !== reloadSeq.current) return;
        setMetas(m);
        setFolders(f);
      })
      .catch(() => seq === reloadSeq.current && setMetas([]));
  }, []);
  const driveRevision = drive?.revision ?? 0;
  useEffect(reload, [reload, driveRevision]);
  useEffect(() => onThumbChanged(reload), [reload]);

  // "/" or ⌘F/Ctrl+F jumps to search while the dialog is open ("/" only when
  // not already typing somewhere).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      const find = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f";
      if (!find && !(e.key === "/" && !typing)) return;
      if (document.querySelector(".delete-dialog")) return; // a dialog over the list has the keys
      e.preventDefault();
      e.stopPropagation();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const folderById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const searching = query.trim().length > 0;
  // A Drive-only document's kind isn't known until it's downloaded, so only
  // the All tab lists them — in their folders, beside the local ones.
  // Sync's Drive-only list is only refreshed at the end of a pass, so a
  // document it has just brought down is briefly in both: hide the stale one.
  const cloudDocs = useMemo(() => {
    if (!drive || tab !== "all") return [];
    const here = new Set(metas?.map((m) => m.id));
    return drive.cloudOnly.filter((r) => !r.docId || !here.has(r.docId));
  }, [drive, tab, metas]);
  // Nothing of the tab's kind (folders may still be listed): say so, with a
  // button to make one right there.
  const noneOfKind = !!metas && !metas.some((m) => inTab(m, tab)) && cloudDocs.length === 0;
  const rows = useMemo(
    () => (metas ? buildTree(folders, metas, expanded, (m) => inTab(m, tab), cloudDocs) : null),
    [folders, metas, expanded, tab, cloudDocs],
  );
  const results = useMemo(() => {
    if (!searching || !metas) return null;
    return {
      folders: folders.filter((f) => matchesQuery(f.name, query)).sort((a, b) => compareNames(a.name, b.name)),
      docs: metas.filter((m) => inTab(m, tab) && matchesQuery(m.name, query)),
      cloud: cloudDocs.filter((r) => matchesQuery(r.name, query)),
    };
  }, [searching, metas, folders, query, tab, cloudDocs]);

  // Scroll a revealed row into view once it has rendered, then let the
  // highlight fade.
  useEffect(() => {
    if (!revealed) return;
    document.querySelector(`[data-row-id="${CSS.escape(revealed)}"]`)?.scrollIntoView({ block: "nearest" });
    const t = setTimeout(() => setRevealed(null), 2000);
    return () => clearTimeout(t);
  }, [revealed]);

  // Opened from a breadcrumb: once the folders have loaded, show that one —
  // in All, whatever tab was last used (a folder holds both kinds).
  const focusDone = useRef(false);
  useEffect(() => {
    if (focusDone.current || !focusFolder || !folderById.has(focusFolder)) return;
    focusDone.current = true;
    setTabState("all");
    const next = new Set(expanded);
    for (const id of ancestorsOf(folders, focusFolder)) next.add(id);
    setExpanded(next);
    setRevealed(focusFolder);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the folders arrive
  }, [focusFolder, folderById]);

  /** Leave search and show `item` in the tree: open every folder above it. */
  const reveal = (item: Item) => {
    const parent =
      item.kind === "doc" ? metas?.find((m) => m.id === item.id)?.folderId : folderById.get(item.id)?.parentId;
    const next = new Set(expanded);
    for (const id of ancestorsOf(folders, parent)) next.add(id);
    setExpanded(next);
    setQuery("");
    setRevealed(item.id);
  };

  // Run an action with the list disarmed + refreshed afterwards. Actions that
  // switch the active document also close the dialog (via `closeAfter`). A
  // thrown error (e.g. the document is corrupt) surfaces as a banner instead
  // of closing/switching — the dialog stays open so the user can act on it
  // (Export as JSON still works on a corrupt doc; Delete always does).
  /** `offlineMessage`: what to say if Google Drive can't be reached midway
   *  (instead of the raw network error). */
  const run = async (action: () => Promise<void>, closeAfter = false, offlineMessage = OFFLINE_DIDNT_FINISH) => {
    setBusy(true);
    setMoving(null);
    setActionError(null);
    setImportError(null);
    setImportNote(null);
    setKeptNote(null);
    try {
      await action();
      if (closeAfter) onClose();
      else reload();
    } catch (err) {
      setActionError(
        err instanceof CorruptDocError
          ? { kind: "corrupted", name: err.docName }
          : err instanceof DriveError && err.status === 0
            ? { kind: "plain", message: offlineText(offlineMessage) }
            : { kind: "plain", message: String((err as Error)?.message ?? err) },
      );
      reload(); // the doc may have vanished/changed — refresh what we show
    } finally {
      setBusy(false);
    }
  };

  const commitRename = () => {
    if (!renaming) return;
    const name = renaming.draft.trim();
    const { id, kind } = renaming;
    setRenaming(null);
    if (name) void run(() => (kind === "doc" ? onRename(id, name) : renameFolder(id, name)));
  };

  /** Make a folder (inside `parentId`) and put its name straight into edit. */
  const newFolder = (parentId: string | null) =>
    void run(async () => {
      const f = await createFolder("New folder", parentId);
      if (parentId) setExpanded(new Set(expanded).add(parentId));
      setRenaming({ kind: "folder", id: f.id, draft: f.name });
      setRevealed(f.id);
    });

  /** Where an item currently is (its folder, or null for top level). */
  const parentOf = (item: Item): string | null =>
    item.kind === "doc"
      ? effectiveParent(metas?.find((m) => m.id === item.id)?.folderId, folderById)
      : effectiveParent(folderById.get(item.id)?.parentId, folderById);

  /** Can `item` go into `target` (null = top level)? Not where it already is,
   *  and a folder never into itself or its own subfolder. */
  const canMoveTo = (item: Item, target: string | null): boolean =>
    parentOf(item) !== target && !(item.kind === "folder" && wouldCycle(folders, item.id, target));

  const moveTo = (item: Item, target: string | null) =>
    void run(async () => {
      if (item.kind === "doc") await moveDocument(item.id, target);
      else await moveFolder(item.id, target);
      if (target) setExpanded(new Set(expanded).add(target));
      setRevealed(item.id);
    });

  // --- Folder delete ----------------------------------------------------------
  // No connection: the browser says so at once (airplane mode), sync only
  // once a try has failed. Either way, choices that need Drive are greyed.
  const online = useOnline();
  const offline = !!drive && (drive.offline || !online);

  const contentsOf = (folderId: string) => folderContents(folders, metas ?? [], folderId);
  /** Drive-only documents filed in a folder or anywhere under it (listed in
   *  it, so a delete must count them; on any tab). */
  const cloudIn = (folderId: string): RemoteDoc[] => {
    if (!drive) return [];
    const under = new Set([folderId, ...contentsOf(folderId).folderIds]);
    const here = new Set(metas?.map((m) => m.id));
    return drive.cloudOnly.filter((r) => {
      if (r.docId && here.has(r.docId)) return false; // just brought down
      const at = effectiveParent(r.folderId, folderById);
      return at !== null && under.has(at);
    });
  };
  /** In Drive (so deleting it here also moves it to Drive's trash)? */
  // Has a Drive file (so deleting it here also moves it to Drive's trash, and
  // offline it needs the connection). Not docStates: "pending" can also be
  // an Untitled that was never uploaded.
  const inDrive = (docId: string) => !!drive && !!drive.inDrive[docId];

  /** Take documents off this device, leaving them in Drive (Drive-only rows,
   *  in the same folders). Whatever Drive doesn't hold exactly stays, and
   *  the note above the list says which and why. */
  const removeFromDevice = async (ids: string[]) => {
    const { kept } = await drive!.onRemoveFromDevice(ids);
    setKeptNote(keptMessage(kept));
  };

  /** Delete a folder, every folder inside it and every document in them. A
   *  document in Drive goes to Drive's trash too — the confirm said so. */
  const deleteFolderAndContents = (folderId: string) =>
    run(
      async () => {
        const { folderIds, docIds } = contentsOf(folderId);
        // What needs Google Drive first: if the connection drops, it stops
        // before anything only on this device (gone for good) is deleted.
        for (const r of cloudIn(folderId)) await drive!.onTrashCloud(r.fileId);
        for (const id of docIds) if (inDrive(id)) await drive!.onDeleteEverywhere(id);
        for (const id of docIds) if (!inDrive(id)) await onDelete(id);
        for (const id of [...folderIds, folderId]) await deleteFolder(id);
      },
      false,
      OFFLINE_FOLDER_PARTLY,
    );

  /** The open delete dialog: a document, a non-empty folder, or a document
   *  only in Drive. */
  // The dialog's target can vanish under it (a sync pass, another tab): drop
  // it then, so it can't reappear by itself if the same id comes back.
  const deletingGone =
    !!deleting &&
    (deleting.kind === "folder"
      ? !folderById.has(deleting.id)
      : deleting.kind === "cloud"
        ? !drive?.cloudOnly.some((x) => x.fileId === deleting.id)
        : !!metas && !metas.some((x) => x.id === deleting.id));
  useEffect(() => {
    if (deletingGone) setDeleting(null);
  }, [deletingGone]);

  const renderDeleteDialog = (d: NonNullable<typeof deleting>): ReactNode => {
    const close = () => setDeleting(null);
    if (d.kind === "folder") {
      const f = folderById.get(d.id);
      if (!f) return null;
      const { docIds, folderIds } = contentsOf(d.id);
      const cloud = cloudIn(d.id).length;
      const parent = effectiveParent(f.parentId, folderById);
      return (
        <DeleteDialog
          copy={folderDeleteCopy({
            name: f.name,
            parentName: parent ? (folderById.get(parent)?.name ?? null) : null,
            docs: docIds.length + cloud,
            folders: folderIds.length,
            drive: !!drive,
            inDrive: docIds.filter(inDrive).length + cloud,
            offline,
            shared:
              docIds.filter((id) => drive?.shared?.[id]).length +
              cloudIn(d.id).filter((r) => r.docId && drive?.shared?.[r.docId]).length,
            // Assemblies outside the folder that place parts inside it.
            usedIn: (metas ?? [])
              .filter((x) => !docIds.includes(x.id) && x.referencedDocIds?.some((r) => docIds.includes(r)))
              .map((x) => x.name),
          })}
          busy={busy}
          onCancel={close}
          onPick={(k) => {
            close();
            if (k === "keep") void run(() => deleteFolderKeepContents(d.id));
            else void deleteFolderAndContents(d.id);
          }}
        />
      );
    }
    if (d.kind === "cloud") {
      const r = drive?.cloudOnly.find((x) => x.fileId === d.id);
      if (!r || !drive) return null;
      return (
        <DeleteDialog
          copy={cloudDeleteCopy(r.name, offline, !!(r.docId && drive.shared?.[r.docId]))}
          busy={busy}
          onCancel={close}
          onPick={() => {
            close();
            void run(() => drive.onTrashCloud(r.fileId), false, OFFLINE_NOTHING_DELETED);
          }}
        />
      );
    }
    const m = metas?.find((x) => x.id === d.id);
    if (!m) return null;
    return (
      <DeleteDialog
        copy={docDeleteCopy({
          name: m.name,
          inDrive: inDrive(m.id),
          offline,
          shared: !!drive?.shared?.[m.id],
          // A part an assembly places: deleting it leaves those instances
          // with nothing to show.
          usedIn:
            m.kind === "assembly"
              ? []
              : (metas ?? []).filter((x) => x.referencedDocIds?.includes(m.id)).map((x) => x.name),
        })}
        busy={busy}
        onCancel={close}
        onPick={(k) => {
          close();
          void run(
            () =>
              k === "remove"
                ? removeFromDevice([m.id])
                : k === "everywhere"
                  ? drive!.onDeleteEverywhere(m.id)
                  : onDelete(m.id),
            false,
            k === "remove" ? OFFLINE_NOTHING_REMOVED : OFFLINE_NOTHING_DELETED,
          );
        }}
      />
    );
  };

  // --- Drag and drop -----------------------------------------------------------
  const dragProps = (item: Item) => ({
    draggable: !renaming && !busy,
    onDragStart: (e: DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(item));
      e.dataTransfer.effectAllowed = "move";
      // Defer: changing the DOM inside dragstart can cancel the drag.
      setTimeout(() => setDragging(item), 0);
    },
    onDragEnd: () => {
      setDragging(null);
      setDropTarget(null);
      if (hoverOpenRef.current) clearTimeout(hoverOpenRef.current.timer);
      hoverOpenRef.current = null;
    },
  });
  /** Handlers that make a row (or the top-level strip) a drop target for
   *  `target` (a folder id, or null = top level). Hovering a closed folder
   *  for a moment opens it, so a drag can reach deeper levels. */
  const dropProps = (target: string | null, key: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!dragging || !canMoveTo(dragging, target)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      if (dropTarget !== key) setDropTarget(key);
      if (target && !expanded.has(target) && hoverOpenRef.current?.id !== target) {
        if (hoverOpenRef.current) clearTimeout(hoverOpenRef.current.timer);
        hoverOpenRef.current = {
          id: target,
          timer: setTimeout(() => setExpanded(new Set(readExpanded()).add(target)), 700),
        };
      }
    },
    onDragLeave: () => {
      if (dropTarget === key) setDropTarget(null);
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation(); // not a file drop for import
      const item = dragging;
      setDragging(null);
      setDropTarget(null);
      if (item && canMoveTo(item, target)) moveTo(item, target);
    },
  });

  // Import what was picked/dropped. A lone document is opened and the dialog
  // closes, as before; a batch stays here with a summary, its folders open.
  const importUploads = async (read: Promise<UploadFile[]>) => {
    setBusy(true);
    setImportError(null);
    setImportNote(null);
    setActionError(null);
    try {
      const r = await onImport(await read);
      if (r.opened && !r.errors.length) return onClose();
      const parts: string[] = [];
      if (r.imported) parts.push(`Imported ${r.imported} document${r.imported === 1 ? "" : "s"}.`);
      else if (r.foldersMade) parts.push(`Made ${r.foldersMade} folder${r.foldersMade === 1 ? "" : "s"}.`);
      if (r.skipped)
        parts.push(
          `Skipped ${r.skipped} file${r.skipped === 1 ? "" : "s"} that ${r.skipped === 1 ? "isn't a document" : "aren't documents"}.`,
        );
      if (parts.length) setImportNote(parts.join(" "));
      if (r.errors.length === 1) {
        setImportError(`Couldn't import ${r.errors[0]}`);
      } else if (r.errors.length) {
        const shown = r.errors.slice(0, 5).join("\n");
        const more = r.errors.length > 5 ? `\n…and ${r.errors.length - 5} more.` : "";
        setImportError(`Couldn't import ${r.errors.length} file${r.errors.length === 1 ? "" : "s"}:\n${shown}${more}`);
      } else if (!r.imported && !r.skipped && !r.foldersMade) {
        setImportError("Nothing to import.");
      } else if (!r.imported && !r.foldersMade) {
        setImportError(
          "No Open Poly documents found. Import takes .openpoly.json files, .zip files of them, or a folder.",
        );
      }
      if (r.folderIds.length) setExpanded(new Set([...readExpanded(), ...r.folderIds]));
      reload();
    } catch (err) {
      setImportError(String((err as Error)?.message ?? err));
    } finally {
      setBusy(false);
    }
  };

  // Export a folder (null: everything) as a .zip.
  const exportMany = (folderId: string | null, label: string) =>
    run(async () => {
      const n = await onExportMany(folderId, bundleFilename(label));
      if (!n)
        throw new Error(folderId ? `"${label}" has no documents on this device to export.` : "No documents to export.");
    });

  /** The "Move to…" picker under a row: every folder it may go into. */
  const renderMovePicker = (item: Item) => {
    const options: { id: string | null; label: string; depth: number }[] = [{ id: null, label: "Top level", depth: 0 }];
    const walk = (parent: string | null, depth: number) => {
      for (const f of folders
        .filter((x) => effectiveParent(x.parentId, folderById) === parent)
        .sort((a, b) => compareNames(a.name, b.name))) {
        // A folder can't go into its own subtree, so don't even list it.
        if (item.kind === "folder" && f.id === item.id) continue;
        options.push({ id: f.id, label: f.name, depth: depth + 1 });
        walk(f.id, depth + 1);
      }
    };
    walk(null, 0);
    return (
      <div className="docs-move-picker" role="group" aria-label="Move to">
        <span className="docs-move-title">Move to:</span>
        <ul>
          {options.map((o) => {
            const here = parentOf(item) === o.id;
            return (
              <li key={o.id ?? "__top"}>
                <button
                  className="docs-move-option"
                  style={{ paddingLeft: 8 + o.depth * 14 }}
                  disabled={busy || here}
                  onClick={() => moveTo(item, o.id)}
                >
                  {o.id ? <FolderGlyph size={14} /> : null}
                  <span>{o.label}</span>
                  {here && <span className="docs-move-here">(here now)</span>}
                </button>
              </li>
            );
          })}
        </ul>
        <button className="text-btn" onClick={() => setMoving(null)}>
          Cancel
        </button>
      </div>
    );
  };

  const nameEditor = (kind: Item["kind"], id: string) =>
    renaming?.kind === kind && renaming.id === id ? (
      <input
        className="docs-name-input"
        data-own-escape
        autoFocus
        value={renaming.draft}
        // As wide as the name (CSS field-sizing where supported; this else).
        size={Math.max(renaming.draft.length, 4) + 1}
        onChange={(e) => setRenaming({ kind, id, draft: e.target.value })}
        onFocus={(e) => e.target.select()}
        onBlur={commitRename}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          else if (e.key === "Escape") {
            e.stopPropagation(); // keep the dialog open
            setRenaming(null);
          }
        }}
      />
    ) : null;

  const rowClass = (base: string, dropKey: string, item: Item) =>
    base +
    (dropTarget === dropKey ? " drop-target" : "") +
    (revealed === item.id ? " revealed" : "") +
    (dragging?.id === item.id ? " dragging" : "");

  const renderFolderRow = (
    f: Folder,
    depth: number,
    opts: { expanded?: boolean; childCount: number; path?: string[] },
  ): ReactNode => {
    const item: Item = { kind: "folder", id: f.id };
    const isSearchResult = opts.path !== undefined;
    return (
      <li key={"f:" + f.id} data-row-id={f.id} style={{ marginLeft: depth * INDENT }}>
        <div
          className={rowClass("docs-row docs-folder", f.id, item)}
          {...dragProps(item)}
          {...dropProps(f.id, f.id)}
          // A click anywhere but a control opens or closes the folder (in
          // search results: shows it in the tree). A drag never clicks.
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("button, input, a")) return;
            if (isSearchResult) reveal(item);
            else toggle(f.id);
          }}
        >
          <button
            className="docs-thumb docs-folder-icon"
            title={isSearchResult ? "Show in the list" : opts.expanded ? "Collapse" : "Expand"}
            aria-label={isSearchResult ? `Show ${f.name}` : opts.expanded ? `Collapse ${f.name}` : `Expand ${f.name}`}
            aria-expanded={isSearchResult ? undefined : !!opts.expanded}
            onClick={() => (isSearchResult ? reveal(item) : toggle(f.id))}
          >
            <FolderGlyph size={50} count={opts.childCount} open={!!opts.expanded} />
          </button>
          <div className="docs-row-main">
            {nameEditor("folder", f.id) ?? (
              <button
                className="docs-name"
                title="Rename"
                onClick={() => setRenaming({ kind: "folder", id: f.id, draft: f.name })}
              >
                <span className="docs-name-text">{f.name}</span>
              </button>
            )}
            {/* The icon carries the count; only where it is (in search) needs
                a second line. */}
            {isSearchResult && opts.path!.length > 0 && (
              <span className="docs-sub">
                <span>in {opts.path!.join(" › ")}</span>
              </span>
            )}
          </div>
          <div className="docs-row-actions">
            <>
              {isSearchResult && (
                <button className="text-btn" onClick={() => reveal(item)}>
                  Show
                </button>
              )}
              <NewMenu
                disabled={busy}
                inside={f.name}
                onPick={(what) => (what === "folder" ? newFolder(f.id) : onNew(what, f.id))}
              />
              <button className="text-btn" disabled={busy} onClick={() => setMoving(moving?.id === f.id ? null : item)}>
                Move to…
              </button>
              <button
                className="text-btn"
                disabled={busy || !contentsOf(f.id).docIds.length}
                title="Save this folder and everything in it as a .zip, to import elsewhere"
                onClick={() => void exportMany(f.id, f.name)}
              >
                Export
              </button>
              <button
                className="text-btn"
                disabled={busy}
                onClick={() => {
                  const c = contentsOf(f.id);
                  // An empty folder has nothing to lose: delete at once.
                  if (!c.docIds.length && !c.folderIds.length && !cloudIn(f.id).length)
                    void run(() => deleteFolder(f.id));
                  else setDeleting({ kind: "folder", id: f.id });
                }}
              >
                Delete
              </button>
            </>
          </div>
        </div>
        {moving?.kind === "folder" && moving.id === f.id && renderMovePicker(item)}
      </li>
    );
  };

  const renderDocRow = (m: DocMeta, depth: number, path?: string[]): ReactNode => {
    const item: Item = { kind: "doc", id: m.id };
    const active = m.id === activeId;
    const folder = effectiveParent(m.folderId, folderById);
    return (
      <li key={"d:" + m.id} data-row-id={m.id} style={{ marginLeft: depth * INDENT }}>
        <div
          className={rowClass("docs-row" + (active ? " active" : ""), "doc:" + m.id, item)}
          {...dragProps(item)}
          // Dropping onto a document files the dragged item next to it.
          {...(path === undefined ? dropProps(folder, "doc:" + m.id) : {})}
        >
          {m.thumb || !drive?.driveThumbs[m.id] ? (
            <Thumb thumb={m.thumb} onStale={reload} />
          ) : (
            <CloudThumb url={drive.driveThumbs[m.id]} glyph="" />
          )}
          <div className="docs-row-main">
            {nameEditor("doc", m.id) ?? (
              <button
                className="docs-name"
                title="Rename"
                onClick={() => setRenaming({ kind: "doc", id: m.id, draft: m.name })}
              >
                {/* The name truncates; its kind pill never does. */}
                <span className="docs-name-text">{m.name}</span>
                {m.kind === "assembly" ? (
                  <span className="docs-kind">Assembly</span>
                ) : (
                  <span className="docs-kind docs-kind-part">Part</span>
                )}
              </button>
            )}
            <span className="docs-sub">
              {/* Each fact wraps whole ("1 part", never "1 / part"). */}
              <span>edited {timeAgo(m.updatedAt)}</span>
              {" · "}
              {m.kind === "assembly" ? (
                // "4 parts · 3 mates", as a part's reads "1 feature · 1 part".
                <>
                  <span>{plural(m.instanceCount ?? 0, "part")}</span>
                  {m.mateCount !== undefined && (
                    <>
                      {" · "}
                      <span>{plural(m.mateCount, "mate")}</span>
                    </>
                  )}
                </>
              ) : (
                <>
                  <span>{plural(m.featureCount, "feature")}</span>
                  {!m.unbuilt && (
                    <>
                      {" · "}
                      <span>{plural(m.partCount, "part")}</span>
                    </>
                  )}
                </>
              )}
              {path && path.length > 0 && (
                <>
                  {" · "}
                  <span>in {path.join(" › ")}</span>
                </>
              )}
              {drive?.states[m.id] && (
                <>
                  {" · "}
                  <span className={`docs-sync docs-sync--${drive.states[m.id]}`}>{SYNC_LABEL[drive.states[m.id]]}</span>
                </>
              )}
              {drive?.shared?.[m.id] && (
                <>
                  {" · "}
                  <span className="docs-shared" title="Anyone with its share link can view it">
                    🔗 Shared
                  </span>
                </>
              )}
            </span>
          </div>
          <div className="docs-row-actions">
            {/* The open document can't be opened: its slot says it's the
                current one instead (it used to trail the name, and was
                the first thing a long name cut off). */}
            {active ? (
              <span className="docs-current">Current</span>
            ) : (
              <button className="text-btn" disabled={busy} onClick={() => void run(() => onOpen(m.id), true)}>
                Open
              </button>
            )}
            {path !== undefined && (
              <button className="text-btn" onClick={() => reveal(item)}>
                Show
              </button>
            )}
            <button className="text-btn" disabled={busy} onClick={() => void run(() => onDuplicate(m.id), true)}>
              Duplicate
            </button>
            <button className="text-btn" disabled={busy} onClick={() => setMoving(moving?.id === m.id ? null : item)}>
              Move to…
            </button>
            <button
              className="text-btn"
              disabled={busy}
              title="Save this document as an Open Poly .json file"
              onClick={() => void run(() => onExport(m.id))}
            >
              Export as JSON
            </button>
            {drive && (drive.states[m.id] === "unsynced" || drive.states[m.id] === "localOnly") && (
              <button
                className="text-btn"
                disabled={busy}
                title="Put this document in your Google Drive"
                onClick={() => void run(() => drive.onUpload(m.id))}
              >
                Put in Drive
              </button>
            )}
            <button className="text-btn" disabled={busy} onClick={() => setDeleting({ kind: "doc", id: m.id })}>
              Delete
            </button>
          </div>
        </div>
        {moving?.kind === "doc" && moving.id === m.id && renderMovePicker(item)}
      </li>
    );
  };

  /** A document in Google Drive that isn't on this device. Not draggable:
   *  filing it means downloading it first (Sync and Open). */
  const renderCloudRow = (r: RemoteDoc, depth: number, path?: string[]): ReactNode =>
    drive && (
      <li key={"c:" + r.fileId} data-row-id={r.fileId} style={{ marginLeft: depth * INDENT }}>
        <div className="docs-row cloud-only">
          <CloudThumb url={r.thumbnailUrl} />
          <div className="docs-row-main">
            <span className="docs-name docs-name--static">
              <span className="docs-name-text">{r.name}</span>
            </span>
            <span className="docs-sub">
              <span>edited {timeAgo(Date.parse(r.modifiedTime))}</span>
              {" · "}
              <span>☁ in Google Drive, not on this device</span>
              {path && path.length > 0 && (
                <>
                  {" · "}
                  <span>in {path.join(" › ")}</span>
                </>
              )}
            </span>
          </div>
          <div className="docs-row-actions">
            <button
              className="text-btn"
              disabled={busy}
              title="Bring it onto this device and keep it in sync with Google Drive"
              onClick={() => void run(() => drive.onOpenCloud(r.fileId), true)}
            >
              Sync and Open
            </button>
            <button className="text-btn" disabled={busy} onClick={() => setDeleting({ kind: "cloud", id: r.fileId })}>
              Delete
            </button>
          </div>
        </div>
      </li>
    );

  return (
    <Modal
      onClose={onClose}
      ariaLabel="Documents"
      className="docs-dialog docs-browser"
      escapeCapture
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        // One import at a time: the buttons are disabled while busy, a drop isn't.
        if (!busy && e.dataTransfer.files?.length) void importUploads(uploadsFromDrop(e.dataTransfer));
      }}
    >
      <div className="docs-header">
        <h2>Documents</h2>
        {/* The topbar's New, exactly (a part in one click; ▾ for the kind),
            plus Folder. Each folder row has the same, making things in it. */}
        <NewMenu disabled={busy} onPick={(what) => (what === "folder" ? newFolder(null) : onNew(what))} />
        <button
          className="text-btn"
          disabled={busy}
          title="Import Open Poly documents: .openpoly.json files or a .zip of them (or drop a folder here)"
          onClick={() => fileInputRef.current?.click()}
        >
          Import…
        </button>
        <button
          className="text-btn"
          disabled={busy || !metas?.length}
          title="Save every document on this device, in its folders, as one .zip — to import on another device or site"
          onClick={() => void exportMany(null, "Open Poly documents")}
        >
          Export all
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".json,application/json,.zip,application/zip"
          style={{ display: "none" }}
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = ""; // re-picking the same file fires again
            if (files.length) void importUploads(uploadsFromFiles(files));
          }}
        />
        <button className="row-icon docs-close" title="Close (Esc)" onClick={onClose}>
          ✕
        </button>
      </div>
      {importNote && <p className="docs-attention">{importNote}</p>}
      {importError && <p className="docs-error docs-import-error">{importError}</p>}
      {keptNote && <p className="docs-attention">{keptNote}</p>}
      {actionError && (
        <p className="docs-error">
          {actionError.kind === "corrupted" ? (
            <>
              "{actionError.name}" is corrupted and can't be opened. Use <strong>Export as JSON</strong> to save its
              data, then Delete it.
            </>
          ) : (
            actionError.message
          )}
        </p>
      )}

      {drive && drive.attention > 0 && (
        <p className="docs-attention">
          {drive.attention} document{drive.attention === 1 ? " needs" : "s need"} a decision before it can sync.{" "}
          <button className="banner-link" onClick={drive.onReview}>
            Review
          </button>
        </p>
      )}

      <div className="docs-toolbar">
        <div className="ed-modes docs-tabs" role="tablist" aria-label="Show">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? "active" : ""}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <input
          ref={searchRef}
          // Open… is mostly for finding a document: typing goes straight in.
          // Not on a touch screen, a tablet included (keepKeyboardDown covers
          // only phones): there it would bring up the on-screen keyboard.
          autoFocus={!coarsePointer()}
          className="docs-search"
          type="search"
          placeholder="Search all folders  ( / )"
          aria-label="Search documents and folders"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {rows === null ? (
        <p className="hint">Loading…</p>
      ) : results ? (
        results.folders.length + results.docs.length + results.cloud.length === 0 ? (
          <p className="hint">Nothing called "{query.trim()}".</p>
        ) : (
          <ul className="docs-list">
            {results.folders.map((f) =>
              renderFolderRow(f, 0, {
                childCount:
                  folders.filter((x) => effectiveParent(x.parentId, folderById) === f.id).length +
                  (metas ?? []).filter((m) => inTab(m, tab) && effectiveParent(m.folderId, folderById) === f.id).length,
                path: folderPath(folders, f.parentId),
              }),
            )}
            {results.docs.map((m) => renderDocRow(m, 0, folderPath(folders, m.folderId)))}
            {results.cloud.map((r) => renderCloudRow(r, 0, folderPath(folders, r.folderId)))}
          </ul>
        )
      ) : (
        <>
          {noneOfKind && (
            <div className="docs-empty">
              <p className="hint">
                {tab === "assemblies"
                  ? "No assemblies yet. An assembly places parts from your other documents and joins them with mates."
                  : tab === "parts"
                    ? "No parts yet. A part is where you sketch and model."
                    : "No documents yet."}
              </p>
              <div className="docs-empty-actions">
                {tab !== "assemblies" && (
                  <button className="text-btn" disabled={busy} onClick={() => onNew("part")}>
                    ＋ New part
                  </button>
                )}
                {tab !== "parts" && (
                  <button className="text-btn" disabled={busy} onClick={() => onNew("assembly")}>
                    ＋ New assembly
                  </button>
                )}
              </div>
            </div>
          )}
          {rows.length > 0 && (
            <ul className="docs-list">
              {dragging && parentOf(dragging) !== null && (
                <li>
                  <div
                    className={"docs-drop-top" + (dropTarget === "__top" ? " drop-target" : "")}
                    {...dropProps(null, "__top")}
                  >
                    Drop here to move to the top level
                  </div>
                </li>
              )}
              {rows.map((r) =>
                r.kind === "folder"
                  ? renderFolderRow(r.folder, r.depth, { expanded: r.expanded, childCount: r.childCount })
                  : r.kind === "doc"
                    ? renderDocRow(r.meta, r.depth)
                    : renderCloudRow(r.remote, r.depth),
              )}
            </ul>
          )}
        </>
      )}
      {deleting && renderDeleteDialog(deleting)}
    </Modal>
  );
}

// Said when Google Drive can't be reached midway, instead of the raw error.
// "{offline}" is "You're offline" or, when the browser says it's online (a
// blocker, Google down), "Couldn't reach Google Drive".
const OFFLINE_NOTHING_REMOVED = "{offline}, so nothing was removed. Try again when you're connected.";
const OFFLINE_NOTHING_DELETED = "{offline}, so nothing was deleted. Try again when you're connected.";
const OFFLINE_FOLDER_PARTLY =
  "{offline}, so the folder wasn't deleted. Documents already moved to Google Drive's trash are gone from this device too; nothing else was deleted. Try again when you're connected.";
const OFFLINE_DIDNT_FINISH = "{offline}, so that didn't finish. Try again when you're connected.";
const offlineText = (m: string) =>
  m
    .replace("{offline}", navigator.onLine ? "Couldn't reach Google Drive" : "You're offline")
    .replace(
      " Try again when you're connected.",
      navigator.onLine ? " Try again in a moment." : " Try again when you're connected.",
    );

/** Whether the browser has a network connection, kept current. */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online;
}

/** A folder outline (inline SVG, so it follows the theme's text colour), with
 *  how many items it holds written on it when `count` is given. */
/** "＋ New ▾", as on the topbar: the main half makes a part, ▾ offers Part,
 *  Assembly and (below a rule) Folder. `inside`: a folder row's — everything
 *  is made in that folder, and the titles say so. */
function NewMenu({
  disabled,
  inside,
  onPick,
}: {
  disabled: boolean;
  inside?: string;
  onPick: (what: "part" | "assembly" | "folder") => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  // Placed against the window, not the row: the list scrolls, and a menu on
  // a row near its bottom would otherwise hang past the end. Opens upward
  // when there's no room below; scrolling closes it.
  const [place, setPlace] = useState<CSSProperties | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    setPlace({
      position: "fixed",
      right: Math.max(8, window.innerWidth - r.right),
      left: "auto",
      ...(below < 160 ? { bottom: window.innerHeight - r.top + 4, top: "auto" } : { top: r.bottom + 4 }),
    });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onScroll = () => setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);
  const where = inside ? ` in “${inside}”` : "";
  const pick = (what: "part" | "assembly" | "folder") => {
    setOpen(false);
    onPick(what);
  };
  return (
    <div className="split-btn docs-new" ref={ref}>
      <button
        className="text-btn"
        disabled={disabled}
        title={`Create and open a new empty part${where}`}
        onClick={() => pick("part")}
      >
        ＋ New
      </button>
      <button
        className="text-btn split-btn-caret"
        disabled={disabled}
        title={`Create a part, an assembly or a folder${where}`}
        aria-label={`Choose what to create${where}`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        ▾
      </button>
      {open && (
        <div className="mt-menu" role="menu" style={place}>
          <button type="button" title={`A document you model parts in${where}`} onClick={() => pick("part")}>
            Part
          </button>
          <button
            type="button"
            title={`A document that places parts from other documents and joins them with mates${where}`}
            onClick={() => pick("assembly")}
          >
            Assembly
          </button>
          <div className="mt-menu-rule" role="separator" />
          <button
            type="button"
            title={inside ? `A folder inside “${inside}”` : "A folder at the top level"}
            onClick={() => pick("folder")}
          >
            Folder
          </button>
        </div>
      )}
    </div>
  );
}

export function FolderGlyph({ size, count, open = false }: { size: number; count?: number; open?: boolean }) {
  const label = count !== undefined && count > 0 ? (count > 99 ? "99+" : String(count)) : null;
  const line = { stroke: "currentColor", strokeWidth: 1.5, strokeLinejoin: "round" as const };
  return (
    <svg className="folder-glyph" width={size} height={size * 0.8} viewBox="0 0 30 24" aria-hidden="true">
      {open ? (
        <>
          {/* Back panel, then the front flap tipped forward. */}
          <path
            d="M3 19.5V4.5A2.5 2.5 0 0 1 5.5 2h5.2l2.6 3h9.2A2.5 2.5 0 0 1 25 7.5V10"
            fill="currentColor"
            fillOpacity="0.08"
            {...line}
          />
          <path
            d="M3.2 20.6L7 11.6A2 2 0 0 1 8.8 10.3h18.4a1.3 1.3 0 0 1 1.2 1.8l-3.8 8.6A2 2 0 0 1 22.8 22H4.4a1.3 1.3 0 0 1-1.2-1.4z"
            fill="currentColor"
            fillOpacity="0.14"
            {...line}
          />
        </>
      ) : (
        <path
          d="M2 4.5A2.5 2.5 0 0 1 4.5 2h6.2l2.6 3h12.2A2.5 2.5 0 0 1 28 7.5v12A2.5 2.5 0 0 1 25.5 22h-21A2.5 2.5 0 0 1 2 19.5z"
          fill="currentColor"
          fillOpacity="0.14"
          {...line}
        />
      )}
      {label && (
        <text
          x={open ? 16 : 15}
          y={open ? 18.6 : 17.5}
          textAnchor="middle"
          fontSize="8"
          fontWeight="600"
          fill="currentColor"
        >
          {label}
        </text>
      )}
    </svg>
  );
}

/** A document's preview from Drive's thumbnail link. Those links are
 *  short-lived, every sync pass hands out fresh ones, and Google may refuse
 *  one (it rate-limits them): a new link is tried off-screen and swapped in
 *  only once it loads, so a refused refresh keeps the picture already shown.
 *  With nothing to show, the cloud placeholder rather than a broken image. */
function CloudThumb({ url, glyph = "☁" }: { url?: string; glyph?: string }) {
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!url) return;
    let live = true;
    const img = new Image();
    img.referrerPolicy = "no-referrer";
    img.onload = () => live && setShown(url);
    img.src = url;
    return () => {
      live = false;
    };
  }, [url]);
  if (!shown) return <div className="docs-thumb placeholder">{glyph}</div>;
  return <img className="docs-thumb" src={shown} alt="" referrerPolicy="no-referrer" />;
}

/** Thumbnail Blob → data: URL. Not an object URL: the list re-reads its rows
 *  (after a rename, a sync, every thumbnail capture), handing each tile a NEW
 *  Blob of the same picture, and revoking the old object URL while the <img>
 *  still showed it flashed a broken image. A data URL can't be revoked, and
 *  the old picture stays up until the new one is read (a few KB). A document
 *  that has not been captured yet has no blob: the empty placeholder. */
export function Thumb({ thumb, onStale }: { thumb?: Blob; onStale?: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const retried = useRef(false); // once: a picture that stays unreadable isn't worth a loop
  useEffect(() => {
    if (!thumb) {
      setUrl(null);
      return;
    }
    let live = true;
    const reader = new FileReader();
    reader.onload = () => {
      if (live && typeof reader.result === "string") setUrl(reader.result);
    };
    // A Blob read from IndexedDB can stop being readable once its record is
    // rewritten (a move, a sync): keep whatever is shown and re-read the list,
    // which hands out a fresh Blob.
    reader.onerror = () => {
      if (!live || retried.current) return;
      retried.current = true;
      onStale?.();
    };
    reader.readAsDataURL(thumb);
    return () => {
      live = false;
    };
  }, [thumb, onStale]);
  return url ? <img className="docs-thumb" src={url} alt="" /> : <div className="docs-thumb placeholder" />;
}
