// Two-way sync between this browser's IndexedDB documents and the user's
// Google Drive. IndexedDB stays the working copy — edits never wait on the
// network — and a sync pass reconciles it with Drive:
//
//   linked, only local changed   → push        (Drive keeps the old revision)
//   linked, only Drive changed   → pull        (the open doc reloads in place)
//   linked, both changed         → CONFLICT    (user picks: this device / Drive / both)
//   linked, Drive file gone      → REMOTE GONE (user picks: re-upload / keep local / delete)
//   unlinked, Drive file with the same doc id → relink if equal, else CONFLICT
//   unlinked, a Drive-only doc with the same NAME → NAME COLLISION
//                                  (user picks: rename / replace Drive's / use Drive's / keep local)
//                                  — except auto names ("Untitled N"): this
//                                  device's doc just takes the next free one
//   unlinked, untouched starter (auto name, empty) → BLANK: stays here until
//                                  edited or renamed, so every new device
//                                  doesn't push its own empty "Untitled"
//   unlinked, otherwise          → upload (at first connect too, unless a name
//                                  collision makes that connect ask first)
//   in Drive, not on this device → listed "in Drive"; Open downloads it
//
// Folders (folderSync.ts) are reconciled first and last in each pass; in
// between, each linked document's folder here and parent in Drive are
// compared with the last sync, like its name.
//
// Nothing destructive happens without a choice: every case where both sides
// hold different content becomes an issue for the user, never a silent
// last-writer-wins. "Changed" is decided by content hash, not timestamps, so a
// regen re-saving identical content (or Drive bumping its version for its own
// reasons) is never mistaken for an edit.
import type { StoredDoc } from "../storage/db";
import { listMeta, loadDoc, loadThumb, putDoc, renameDoc, type DocMeta } from "../storage/db";
import { parseDocFile, serializeDocFile } from "../storage/docFile";
import { dedupeName, isUntitled, nextUntitled } from "../storage/docNames";
import { genId, isStarterDocument, migrateDocument } from "../document/document";
import type { Document } from "../document/types";
import type { AssemblyDoc } from "../assembly/types";
import { isStarterAssembly } from "../assembly/assembly";
import { docHash } from "./docHash";
import { DriveError, type DocThumbnail, type DriveApi, type RemoteDoc } from "./driveApi";
import { deleteSyncLink, listSyncLinks, putSyncLink, type SyncLink } from "./syncStore";
import { FolderSync, type FolderRescue } from "./folderSync";
import { getOrigin, putOrigins, syncedOrigin, type SyncedOrigin } from "../share/origins";

export type DocSyncState =
  | "synced"
  | "pending" // has changes waiting for the next pass
  | "unsynced" // not in Drive yet (awaiting onboarding, or auto-upload is off)
  | "blank" // an untouched starter document: uploads once edited or renamed
  | "localOnly"
  | "conflict"
  | "nameCollision"
  | "remoteGone";

/** A document `removeFromDevice` left in place, and why. */
export interface KeptOnDevice {
  id: string;
  name: string;
  why: "notInDrive" | "changed" | "needsDecision";
}

function keptWhy(state: DocSyncState | undefined): KeptOnDevice["why"] {
  if (state === "conflict" || state === "nameCollision" || state === "remoteGone") return "needsDecision";
  if (state === "synced" || state === "pending") return "changed";
  return "notInDrive"; // unsynced, blank, localOnly, or not listed
}

export type SyncIssue =
  | {
      kind: "conflict";
      docId: string;
      name: string;
      fileId: string;
      localUpdatedAt: number;
      remoteName: string;
      remoteModifiedTime: string;
    }
  | { kind: "nameCollision"; docId: string; name: string; fileId: string; remoteModifiedTime: string }
  | { kind: "remoteGone"; docId: string; name: string };

export type Resolution =
  /** conflict: overwrite Drive · nameCollision: replace the Drive doc with this
   *  one · remoteGone: upload again as a new Drive file */
  | { kind: "keepLocal" }
  /** conflict / nameCollision: replace this device's copy with Drive's */
  | { kind: "keepCloud" }
  /** conflict: this device's version becomes a separate "(conflict copy)" */
  | { kind: "keepBoth" }
  /** nameCollision: rename this device's doc, then upload it alongside */
  | { kind: "rename"; name: string }
  /** nameCollision / remoteGone: keep it on this device only */
  | { kind: "localOnly" }
  /** remoteGone: it was deleted in Drive — delete it here too */
  | { kind: "deleteLocal" };

/** What to do with each local document at first connect (onboarding). */
export type OnboardingChoice =
  | { kind: "upload" }
  | { kind: "localOnly" }
  | { kind: "rename"; name: string }
  | { kind: "keepLocal" } // name collision: replace the Drive doc
  | { kind: "keepCloud" }; // name collision: use the Drive doc

export interface OnboardingDoc {
  id: string;
  name: string;
  updatedAt: number;
  /** A Drive-only document with the same name, if any. */
  collision?: { fileId: string; remoteModifiedTime: string };
}

export type EngineStatus = "idle" | "syncing" | "offline" | "error" | "reauth";

export interface SyncSnapshot {
  status: EngineStatus;
  error: string | null;
  lastSyncedAt: number | null;
  docStates: Record<string, DocSyncState>;
  /** Documents in Drive that aren't on this device. */
  cloudOnly: RemoteDoc[];
  issues: SyncIssue[];
  /** Set at first connect while local documents await the upload choice. */
  onboarding: OnboardingDoc[] | null;
  /** Bumped whenever the engine changed local documents, so lists re-read. */
  localRevision: number;
  /** Drive's preview for each linked document, by local id — shown where a
   *  document has no thumbnail of its own yet (downloaded, never opened). The
   *  links are short-lived; every pass refreshes them. */
  driveThumbs: Record<string, string>;
  /** Local documents that have a file in Google Drive (a sync link with a
   *  file id) — unlike docStates, "pending" here can't mean "not uploaded
   *  yet" (an unlinked Untitled whose rename waits). */
  inDrive: Record<string, true>;
  /** What the last pass moved out of folders deleted in Drive (see
   *  FolderSync.dropDeletedThere) — a new array each pass; empty = nothing. */
  folderRescues: FolderRescue[];
}

/** The app side of sync: the working document lives in React state, so the
 *  engine asks before touching it. */
export interface SyncHost {
  getActiveId(): string | null;
  /** Persist the open document's unsaved edits to IndexedDB now. */
  flushActive(): Promise<void>;
  /** True if the open document hasn't been edited since the last flush — the
   *  engine only overwrites it when no keystroke could be lost. */
  canReplaceActive(): boolean;
  /** The engine wrote a new version of the open document: show it. */
  activeReplaced(record: StoredDoc): void;
  /** The engine renamed the open document (content untouched): show the new
   *  name without resetting anything else — undo history survives. */
  activeRenamed(name: string): void;
  /** Delete a document the way the app does (switching away if it's open). */
  deleteDocument(id: string): Promise<void>;
}

export interface EngineOptions {
  /** Upload new local documents automatically once onboarded (default on). */
  autoUpload?: () => boolean;
  isOnboarded: () => boolean;
  setOnboarded: () => void;
  /** Cross-tab mutual exclusion; defaults to the Web Locks API when present. */
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  now?: () => number;
}

export class ReauthError extends Error {
  constructor() {
    super("Google Drive needs to be reconnected");
  }
}

interface Pulled {
  name: string;
  doc: Document;
  /** Present iff Drive's file is an assembly. */
  assembly?: AssemblyDoc;
  hash: string;
  /** Where a copy of a share link came from, if Drive's file says. */
  origin?: SyncedOrigin;
}

/** The origin a push carries: best-effort, a document is never held back
 *  for it. */
async function originFor(docId: string): Promise<SyncedOrigin | undefined> {
  try {
    const o = await getOrigin(docId);
    return o ? syncedOrigin(o) : undefined;
  } catch {
    return undefined;
  }
}

/** Drive's file came with an origin: this device now knows where the copy
 *  came from (its own undo of an update is gone with the content it undid). */
async function keepOrigin(docId: string, pulled: Pulled): Promise<void> {
  if (!pulled.origin) return;
  await putOrigins([{ ...pulled.origin, docId }]).catch(() => {});
}

/** A record's content fields as pulled — `assembly` only when there is one,
 *  so a part record stays exactly the shape it always was. */
function pulledContent(p: Pulled): { doc: Document; assembly?: AssemblyDoc } {
  return p.assembly ? { doc: p.doc, assembly: p.assembly } : { doc: p.doc };
}

const defaultLock = <T>(fn: () => Promise<T>): Promise<T> =>
  typeof navigator !== "undefined" && navigator.locks
    ? (navigator.locks.request("openpoly-drive-sync", fn) as Promise<T>)
    : fn();

export class SyncEngine {
  private snap: SyncSnapshot = {
    // Nothing is known until the first pass, so don't claim "idle" (the button
    // would show a tick for a sync that hasn't happened yet).
    status: "syncing",
    error: null,
    lastSyncedAt: null,
    docStates: {},
    cloudOnly: [],
    issues: [],
    onboarding: null,
    localRevision: 0,
    driveThumbs: {},
    inDrive: {},
    folderRescues: [],
  };
  private listeners = new Set<(s: SyncSnapshot) => void>();
  /** The pass's folder state while a pass runs; null otherwise (an action
   *  outside a pass reads Drive's folders afresh). */
  private passFolders: FolderSync | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly withLock: <T>(fn: () => Promise<T>) => Promise<T>;

  constructor(
    private readonly api: DriveApi,
    readonly account: string,
    private readonly host: SyncHost,
    private readonly opts: EngineOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.withLock = opts.withLock ?? defaultLock;
  }

  get snapshot(): SyncSnapshot {
    return this.snap;
  }

  subscribe(fn: (s: SyncSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<SyncSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    for (const fn of this.listeners) fn(this.snap);
  }

  /** Doc ids of the sources of assemblies pulled from Drive since the last
   *  pass: the pass brings down those that are only in Drive. */
  private wantedSources = new Set<string>();

  /** `before` = the assembly this pull replaced: only sources it lacked are
   *  wanted, so an edit made elsewhere can't undo a removal made here. */
  private noteSources(pulled: Pulled, before?: AssemblyDoc) {
    const had = new Set((before?.instances ?? []).map((i) => i.source.docId));
    for (const inst of pulled.assembly?.instances ?? [])
      if (!had.has(inst.source.docId)) this.wantedSources.add(inst.source.docId);
  }

  private touchedLocal() {
    this.set({ localRevision: this.snap.localRevision + 1 });
  }

  /** Run `fn` after everything queued before it, inside the cross-tab lock,
   *  mapping Drive failures onto the status. Every public action goes through
   *  here, so a pass and a user's choice can never interleave. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() =>
      this.withLock(async () => {
        this.set({ status: "syncing", error: null });
        try {
          this.afterError = null;
          const out = await fn();
          const late = this.afterError as unknown;
          this.afterError = null;
          if (late) this.setFailed(late);
          else this.set({ status: "idle", lastSyncedAt: this.now() });
          return out;
        } catch (e) {
          this.setFailed(e);
          throw e;
        }
      }),
    );
    this.queue = next.catch(() => {});
    return next;
  }

  /** A pass's failure, as the status shows it. */
  private setFailed(e: unknown) {
    if (e instanceof ReauthError) this.set({ status: "reauth", error: e.message });
    else if (e instanceof DriveError && e.status === 0) this.set({ status: "offline", error: e.message });
    else this.set({ status: "error", error: String((e as Error)?.message ?? e) });
  }

  /** The tidy-up pass after an action that already did what was asked (a
   *  delete, a trash): if it fails, the action still succeeded — the status
   *  shows the failure and the next pass catches up, but it doesn't throw,
   *  or the caller would report a done delete as not done. */
  private afterError: unknown = null;
  private async passAfter(): Promise<void> {
    try {
      await this.pass();
    } catch (e) {
      this.afterError = e;
    }
  }

  /** One reconciliation pass. Rejects on failure (status says why). */
  sync(): Promise<void> {
    return this.run(() => this.pass());
  }

  // --- the pass -----------------------------------------------------------

  private async folders(): Promise<FolderSync> {
    return this.passFolders ?? FolderSync.load(this.api, this.account, () => this.touchedLocal());
  }

  private async pass(): Promise<void> {
    const fs = await FolderSync.load(this.api, this.account, () => this.touchedLocal());
    this.passFolders = fs;
    try {
      await this.passWith(fs);
    } finally {
      this.passFolders = null;
    }
  }

  private async passWith(fs: FolderSync): Promise<void> {
    await this.host.flushActive();
    await fs.reconcile();
    // Folders deleted in Drive are already gone here, with what they held
    // moved: say so now, so a pass that fails later can't lose the report
    // (the next pass couldn't rebuild it).
    if (fs.rescued.length) this.set({ folderRescues: fs.rescued });
    const remotes = await this.api.listDocs();
    const metas = await listMeta();
    const allLinks = await listSyncLinks();
    const links = new Map(allLinks.filter((l) => l.account === this.account).map((l) => [l.docId, l]));
    const metaIds = new Set(metas.map((m) => m.id));
    const remoteById = new Map(remotes.map((r) => [r.fileId, r]));

    // A link whose document is gone = the document was removed from this
    // device (deleteDoc can't reach this database — see syncStore.ts). Its
    // Drive file, if any, becomes "in Drive" below.
    for (const l of links.values()) {
      if (!metaIds.has(l.docId)) {
        await deleteSyncLink(l.docId);
        links.delete(l.docId);
      }
    }
    const claimed = new Set<string>();
    for (const l of links.values()) if (l.fileId) claimed.add(l.fileId);

    const docStates: Record<string, DocSyncState> = {};
    const issues: SyncIssue[] = [];
    const unlinked: DocMeta[] = [];

    for (const meta of metas) {
      const link = links.get(meta.id);
      if (link?.localOnly) {
        docStates[meta.id] = "localOnly";
        continue;
      }
      if (link?.fileId) {
        const remote = remoteById.get(link.fileId);
        if (!remote) {
          docStates[meta.id] = "remoteGone";
          issues.push({ kind: "remoteGone", docId: meta.id, name: meta.name });
          continue;
        }
        const out = await this.syncLinked(meta, link, remote);
        if (out.state === "synced") await this.catchUpThumbnail(meta.id);
        await this.syncDocFolder(meta, remote, fs, out.state === "synced");
        docStates[meta.id] = out.state;
        if (out.issue) issues.push(out.issue);
        continue;
      }
      // Unlinked, but Drive holds a file uploaded under this very doc id — the
      // same document (links lost to a disconnect, or the other device). Equal
      // content just relinks; different content is a real conflict.
      const twin = remotes.find((r) => r.docId === meta.id && !claimed.has(r.fileId));
      if (twin) {
        claimed.add(twin.fileId);
        const out = await this.relink(meta, twin);
        docStates[meta.id] = out.state;
        if (out.issue) issues.push(out.issue);
        continue;
      }
      // An untouched starter document (an auto name, nothing in it) has
      // nothing worth keeping: leave it here until it's edited or renamed.
      if (isUntitled(meta.name) && (await this.isBlank(meta.id))) {
        docStates[meta.id] = "blank";
        continue;
      }
      unlinked.push(meta);
    }

    // Drive-only documents, each with the folder it's in here (for the list).
    let cloudOnly = remotes
      .filter((r) => !claimed.has(r.fileId))
      .map((r) => {
        const folder = fs.toLocal(r.parentId);
        return folder && folder !== "unknown" ? { ...r, folderId: folder } : r;
      });

    // An assembly that came down from Drive brings the documents its
    // instances come from, so it opens whole rather than as a list of missing
    // parts. Only for an assembly just downloaded, instances an update added,
    // and an open assembly's ask: a part the user took off this device on
    // purpose isn't pulled back by an assembly that merely sits here.
    // Pulled assemblies add their own sources, so nested ones come down too.
    // One that would sit beside a same-named document here (same folder)
    // waits for that clash's choice, and stays wanted until it is made. An id
    // stays wanted until it comes down, so the next pass retries a failure.
    const clashesHere = (r: RemoteDoc) =>
      unlinked.some((m) => m.name === r.name && fs.localFolderOf(m.folderId) === (r.folderId ?? null));
    for (;;) {
      // One file per document: a copy made in Drive keeps the doc id.
      const byDoc = new Map<string, RemoteDoc>();
      for (const r of cloudOnly) {
        if (!r.docId || !this.wantedSources.has(r.docId) || metaIds.has(r.docId) || clashesHere(r)) continue;
        const seen = byDoc.get(r.docId);
        if (!seen || Date.parse(r.modifiedTime) > Date.parse(seen.modifiedTime)) byDoc.set(r.docId, r);
      }
      // Wanted with nowhere to get it from: already here, or not in Drive.
      const inDrive = new Set(cloudOnly.flatMap((r) => (r.docId ? [r.docId] : [])));
      for (const id of [...this.wantedSources]) if (metaIds.has(id) || !inDrive.has(id)) this.wantedSources.delete(id);
      if (!byDoc.size) break;
      for (const [docId, r] of byDoc) {
        const id = await this.downloadOne(r.fileId);
        this.wantedSources.delete(docId);
        claimed.add(r.fileId);
        metaIds.add(id);
        metaIds.add(docId);
        docStates[id] = "synced";
        cloudOnly = cloudOnly.filter((x) => x.fileId !== r.fileId);
      }
    }
    // Two documents clash only if they'd sit side by side: same name, same
    // folder (a Drive parent we can't place counts as the top level).
    const collisionFor = (name: string, folderId?: string) => {
      const here = fs.localFolderOf(folderId);
      return cloudOnly.find((r) => r.name === name && (r.folderId ?? null) === here);
    };

    // Auto names identify nothing, so two "Untitled"s aren't the same document
    // and there's nothing to ask: this device's unsynced one takes the next
    // name free on both sides. "Two" counts a document already on this device
    // as much as one still in Drive — connecting brings recent ones down, so
    // another device's "Untitled" may be here, linked, by the time this one is
    // edited. The open document is renamed only between keystrokes.
    const taken = new Set([...metas.map((m) => m.name), ...remotes.map((r) => r.name)]);
    const localName = new Map(metas.map((m) => [m.id, m.name]));
    const sharedLocally = (m: DocMeta) => [...localName].some(([id, name]) => id !== m.id && name === m.name);
    for (let i = 0; i < unlinked.length; i++) {
      const m = unlinked[i];
      if (!isUntitled(m.name) || (!collisionFor(m.name, m.folderId) && !sharedLocally(m))) continue;
      const active = this.host.getActiveId() === m.id;
      if (active && !this.host.canReplaceActive()) {
        docStates[m.id] = "pending";
        unlinked.splice(i--, 1);
        continue;
      }
      const name = nextUntitled([...taken]);
      taken.add(name);
      localName.set(m.id, name);
      await renameDoc(m.id, name);
      if (active) this.host.activeRenamed(name);
      unlinked[i] = { ...m, name };
      this.touchedLocal();
    }

    // First connect asks only when there is something to decide: a document here
    // shares its name with a different one already in Drive. Then every document
    // is listed, so the choice is made with the whole picture. Otherwise this
    // device's documents simply upload, like any document created later.
    let onboarding: OnboardingDoc[] | null = null;
    let onboarded = this.opts.isOnboarded();
    if (!onboarded && !unlinked.some((m) => collisionFor(m.name, m.folderId))) {
      this.opts.setOnboarded();
      onboarded = true;
    }
    if (!onboarded) {
      onboarding = unlinked.map((m) => {
        const c = collisionFor(m.name, m.folderId);
        return {
          id: m.id,
          name: m.name,
          updatedAt: m.updatedAt,
          ...(c ? { collision: { fileId: c.fileId, remoteModifiedTime: c.modifiedTime } } : {}),
        };
      });
      for (const m of unlinked) docStates[m.id] = "unsynced";
    } else {
      const auto = this.opts.autoUpload?.() ?? true;
      for (const m of unlinked) {
        const c = collisionFor(m.name, m.folderId);
        if (c) {
          docStates[m.id] = "nameCollision";
          issues.push({
            kind: "nameCollision",
            docId: m.id,
            name: m.name,
            fileId: c.fileId,
            remoteModifiedTime: c.modifiedTime,
          });
        } else if (auto) {
          await this.uploadNew(m.id);
          docStates[m.id] = "synced";
        } else {
          docStates[m.id] = "unsynced";
        }
      }
    }

    if (onboarded && (this.opts.autoUpload?.() ?? true)) await fs.uploadMissing();
    await fs.finish();

    // Uploads above don't change the cloud-only set (they're new files).
    const driveThumbs: Record<string, string> = {};
    const inDrive: Record<string, true> = {};
    for (const l of await listSyncLinks()) {
      if (l.account !== this.account || !l.fileId) continue;
      inDrive[l.docId] = true;
      const url = remoteById.get(l.fileId)?.thumbnailUrl;
      if (url) driveThumbs[l.docId] = url;
    }
    this.set({ docStates, issues, cloudOnly, onboarding, driveThumbs, inDrive, folderRescues: fs.rescued });
  }

  private async syncLinked(
    meta: DocMeta,
    link: SyncLink,
    remote: RemoteDoc,
  ): Promise<{ state: DocSyncState; issue?: SyncIssue }> {
    let localChanged = meta.updatedAt !== link.syncedUpdatedAt || meta.name !== link.syncedName;
    let remoteChanged = remote.version !== link.remoteVersion;
    if (!localChanged && !remoteChanged) return { state: "synced" };

    let local: { record: StoredDoc; hash: string } | null = null;
    if (localChanged) {
      local = await this.loadLocal(meta.id);
      if (!local) return { state: "synced" }; // vanished mid-pass; next pass drops the link
      if (local.hash === link.syncedHash) {
        // Re-saved, not edited (a regen re-persisting meshes, say).
        localChanged = false;
        link = { ...link, syncedUpdatedAt: local.record.updatedAt, syncedName: local.record.name };
        await putSyncLink(link);
      }
    }
    let pulled: Pulled | null = null;
    if (remoteChanged) {
      pulled = await this.fetchRemote(remote);
      if (pulled.hash === link.syncedHash) {
        // Drive bumps `version` for things that aren't content changes.
        remoteChanged = false;
        link = { ...link, remoteVersion: remote.version };
        await putSyncLink(link);
      }
    }

    if (!localChanged && !remoteChanged) return { state: "synced" };
    if (localChanged && !remoteChanged) {
      const pushed = await this.push(link.fileId!, local!.record, local!.hash, remote.version);
      return { state: pushed ? "synced" : "pending" };
    }
    if (!localChanged && remoteChanged) {
      const applied = await this.writeLocal(meta.id, remote, pulled!);
      return { state: applied ? "synced" : "pending" };
    }
    // Both sides moved. Converged by coincidence (the same edit made twice, or
    // a resolution another tab already applied)? Then just record it.
    if (local!.hash === pulled!.hash) {
      await putSyncLink({
        ...link,
        remoteVersion: remote.version,
        syncedHash: local!.hash,
        syncedUpdatedAt: local!.record.updatedAt,
        syncedName: local!.record.name,
      });
      return { state: "synced" };
    }
    return {
      state: "conflict",
      issue: {
        kind: "conflict",
        docId: meta.id,
        name: meta.name,
        fileId: remote.fileId,
        localUpdatedAt: meta.updatedAt,
        remoteName: remote.name,
        remoteModifiedTime: remote.modifiedTime,
      },
    };
  }

  /** Keep a linked document's folder here and its parent in Drive together.
   *  Like a name, three ways: moved here → move it in Drive; moved in Drive →
   *  file it here (a Drive folder that isn't ours = the top level, and it is
   *  left where the user put it in Drive); both → the later move wins (Drive's
   *  is stamped by the device that made it; one made in Drive itself carries
   *  no time, and this device's wins).
   *  `inStep` = content is synced, so the version a Drive move produces is
   *  ours to record (otherwise the next pass compares content as usual). */
  private async syncDocFolder(meta: DocMeta, remote: RemoteDoc, fs: FolderSync, inStep: boolean): Promise<void> {
    const link = (await listSyncLinks()).find((l) => l.docId === meta.id && l.account === this.account);
    if (!link?.fileId || link.fileId !== remote.fileId) return;
    // Drive listed it without its folder: nothing to compare, and a move
    // needs the folder it leaves (adding a second parent is refused, which
    // would fail every pass). Leave filing alone until Drive says.
    if (!remote.parentId) return;
    const here = fs.localFolderOf(meta.folderId);
    const there = remote.parentId;
    // A link from before folders: everything was at the top level, in the
    // "Open Poly" folder, so whatever differs from that has moved since.
    const syncedHere = link.syncedParentFile === undefined ? null : (link.syncedFolderId ?? null);
    const syncedThere = link.syncedParentFile ?? fs.rootId;
    const movedHere = here !== syncedHere;
    const movedThere = there !== syncedThere;
    if (!movedHere && !movedThere) {
      if (link.syncedParentFile === undefined)
        await putSyncLink({ ...link, syncedFolderId: here, syncedParentFile: there });
      return;
    }
    const hereWins = movedHere && (!movedThere || (meta.movedAt ?? 0) >= (remote.movedAt ?? 0));
    if (hereWins) {
      const to = await fs.ensureRemote(here);
      let remoteVersion = link.remoteVersion;
      if (to !== there) {
        const moved = await this.api.patchMeta(remote.fileId, {
          from: remote.parentId,
          to,
          editedAt: meta.updatedAt,
          movedAt: meta.movedAt ?? this.now(),
        });
        if (inStep) remoteVersion = moved.version;
      }
      await putSyncLink({ ...link, remoteVersion, syncedFolderId: here, syncedParentFile: to });
      return;
    }
    const filed = await fs.fileDocLocally(meta.id, remote.parentId, remote.movedAt);
    await putSyncLink({ ...link, syncedFolderId: filed, syncedParentFile: there });
  }

  private async relink(meta: DocMeta, remote: RemoteDoc): Promise<{ state: DocSyncState; issue?: SyncIssue }> {
    const local = await this.loadLocal(meta.id);
    if (!local) return { state: "synced" };
    const pulled = await this.fetchRemote(remote);
    if (local.hash === pulled.hash) {
      await this.linkTo(meta.id, remote, local.hash, local.record);
      return { state: "synced" };
    }
    return {
      state: "conflict",
      issue: {
        kind: "conflict",
        docId: meta.id,
        name: meta.name,
        fileId: remote.fileId,
        localUpdatedAt: meta.updatedAt,
        remoteName: remote.name,
        remoteModifiedTime: remote.modifiedTime,
      },
    };
  }

  // --- primitives ---------------------------------------------------------

  /** The document's list thumbnail, as a Drive preview. It rides along with
   *  content uploads only, so Drive's copy can trail a recapture by an edit. */
  private async thumbnailFor(id: string): Promise<{ hint: DocThumbnail; size: number } | undefined> {
    try {
      const thumb = await loadThumb(id);
      if (!thumb) return undefined;
      const bytes = new Uint8Array(await thumb.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return {
        hint: { image: btoa(binary).replace(/\+/g, "-").replace(/\//g, "_"), mimeType: "image/jpeg" },
        size: thumb.size,
      };
    } catch {
      return undefined; // a preview is never worth failing an upload over
    }
  }

  private async isBlank(id: string): Promise<boolean> {
    const record = await loadDoc(id);
    if (!record) return false;
    return isStarterDocument(record.doc) && (!record.assembly || isStarterAssembly(record.assembly));
  }

  private async loadLocal(id: string): Promise<{ record: StoredDoc; hash: string } | null> {
    const record = await loadDoc(id);
    if (!record) return null;
    return { record, hash: await docHash(record.name, record.doc, record.assembly, await originFor(id)) };
  }

  /** Download and parse a Drive document. The name comes from the Drive FILE
   *  name, not the envelope, so a rename made in Drive's own UI carries over. */
  private async fetchRemote(remote: RemoteDoc): Promise<Pulled> {
    const parsed = parseDocFile(await this.api.download(remote.fileId));
    const doc = migrateDocument(parsed.doc);
    const assembly = parsed.assembly;
    return {
      name: remote.name,
      doc,
      ...(assembly ? { assembly } : {}),
      ...(parsed.origin ? { origin: parsed.origin } : {}),
      hash: await docHash(remote.name, doc, assembly, parsed.origin),
    };
  }

  /** Record that `docId` and `remote` now hold the same content. `thumbSize`
   *  is the preview Drive has from us; left out (content came FROM Drive), the
   *  local thumbnail counts as sent — it still shows the old geometry, so it
   *  mustn't overwrite Drive's until a fresh capture replaces it. */
  private async linkTo(
    docId: string,
    remote: RemoteDoc,
    hash: string,
    record: StoredDoc,
    thumbSize?: number,
    folder?: { syncedFolderId: string | null; syncedParentFile: string },
  ) {
    // Content syncing doesn't move a document: keep its folder bookkeeping
    // unless the caller just placed it.
    const prev = (await listSyncLinks()).find((l) => l.docId === docId && l.account === this.account);
    const filing =
      folder ??
      (prev && prev.fileId === remote.fileId && prev.syncedParentFile !== undefined
        ? { syncedFolderId: prev.syncedFolderId ?? null, syncedParentFile: prev.syncedParentFile }
        : undefined);
    await putSyncLink({
      ...filing,
      docId,
      account: this.account,
      fileId: remote.fileId,
      remoteVersion: remote.version,
      syncedHash: hash,
      syncedUpdatedAt: record.updatedAt,
      syncedName: record.name,
      thumbSize: thumbSize ?? (await loadThumb(docId).catch(() => undefined))?.size ?? 0,
    });
  }

  /** A synced document whose newest thumbnail Drive hasn't got (it was
   *  captured after the last content upload): send the preview alone. */
  private async catchUpThumbnail(docId: string): Promise<void> {
    const link = (await listSyncLinks()).find((l) => l.docId === docId && l.account === this.account);
    if (!link?.fileId) return;
    const thumb = await this.thumbnailFor(docId);
    if (!thumb || thumb.size === (link.thumbSize ?? 0)) return;
    try {
      const updated = await this.api.setThumbnail(link.fileId, thumb.hint, link.syncedUpdatedAt);
      // Drive bumps the version for metadata too; it's our own change.
      await putSyncLink({ ...link, remoteVersion: updated.version, thumbSize: thumb.size });
    } catch (e) {
      // Rejected outright (not auth, not transient): don't retry every pass.
      if (e instanceof DriveError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429) {
        await putSyncLink({ ...link, thumbSize: thumb.size });
      } else throw e;
    }
  }

  /** Overwrite a Drive file with a local record. With `expectVersion`, first
   *  re-check the file hasn't moved since the listing — Drive has no
   *  conditional write, so this narrows the race with another device to the
   *  gap between two requests. Returns false (try next pass) if it moved. */
  private async push(fileId: string, record: StoredDoc, hash: string, expectVersion?: string): Promise<boolean> {
    if (expectVersion !== undefined) {
      const current = await this.api.getDoc(fileId);
      if (current && current.version !== expectVersion) return false;
    }
    const thumb = await this.thumbnailFor(record.id);
    const updated = await this.api.updateDoc(fileId, {
      name: record.name,
      docId: record.id,
      content: serializeDocFile(record.name, record.doc, record.assembly, { origin: await originFor(record.id) }),
      thumbnail: thumb?.hint,
      editedAt: record.updatedAt,
    });
    await this.linkTo(record.id, updated, hash, record, thumb?.size ?? 0);
    return true;
  }

  private async uploadNew(docId: string): Promise<void> {
    const local = await this.loadLocal(docId);
    if (!local) return;
    const thumb = await this.thumbnailFor(docId);
    // Into the Drive folder mirroring its folder here (created if need be).
    const fs = await this.folders();
    const folderId = fs.localFolderOf((await listMeta()).find((m) => m.id === docId)?.folderId);
    const parentId = await fs.ensureRemote(folderId);
    const created = await this.api.createDoc({
      parentId,
      name: local.record.name,
      docId,
      content: serializeDocFile(local.record.name, local.record.doc, local.record.assembly, {
        origin: await originFor(docId),
      }),
      thumbnail: thumb?.hint,
      editedAt: local.record.updatedAt,
    });
    await this.linkTo(docId, created, local.hash, local.record, thumb?.size ?? 0, {
      syncedFolderId: folderId,
      syncedParentFile: parentId,
    });
  }

  /** Write Drive's version into local document `docId` and link them. The open
   *  document is only replaced if it has no unflushed edits — otherwise this
   *  returns false and the next pass sees a conflict or retries. Cached meshes
   *  are dropped (they'd paint the OLD geometry); the regen rebuilds them. */
  private async writeLocal(docId: string, remote: RemoteDoc, pulled: Pulled): Promise<boolean> {
    const active = this.host.getActiveId() === docId;
    if (active && !this.host.canReplaceActive()) return false;
    const existing = await loadDoc(docId);
    const now = this.now();
    const record: StoredDoc = {
      id: docId,
      name: pulled.name,
      ...pulledContent(pulled),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.sectionView ? { sectionView: existing.sectionView } : {}),
      ...(existing?.datumVisibility ? { datumVisibility: existing.datumVisibility } : {}),
    };
    await putDoc(record);
    await keepOrigin(docId, pulled);
    this.noteSources(pulled, existing?.assembly);
    await this.linkTo(docId, remote, pulled.hash, record);
    if (active) this.host.activeReplaced(record);
    this.touchedLocal();
    return true;
  }

  private issueFor(docId: string): SyncIssue | undefined {
    return this.snap.issues.find((i) => i.docId === docId);
  }

  private async remoteFor(fileId: string): Promise<RemoteDoc> {
    const remote = await this.api.getDoc(fileId);
    if (!remote) throw new Error("That document is no longer in Google Drive.");
    return remote;
  }

  // --- user actions -------------------------------------------------------

  /** Apply the user's choice for an open issue, then re-sync. */
  resolve(docId: string, resolution: Resolution): Promise<void> {
    return this.run(async () => {
      const issue = this.issueFor(docId);
      if (!issue) return;
      if (this.host.getActiveId() === docId) await this.host.flushActive();
      const local = await this.loadLocal(docId);
      if (!local) return;

      if (issue.kind === "remoteGone") {
        if (resolution.kind === "keepLocal") await this.uploadNew(docId);
        else if (resolution.kind === "localOnly") await this.markLocalOnly(docId);
        else if (resolution.kind === "deleteLocal") {
          await deleteSyncLink(docId);
          await this.host.deleteDocument(docId);
          this.touchedLocal();
        }
      } else if (issue.kind === "conflict" || issue.kind === "nameCollision") {
        const remote = await this.remoteFor(issue.fileId);
        switch (resolution.kind) {
          case "keepLocal":
            await this.push(remote.fileId, local.record, local.hash);
            break;
          case "keepCloud":
            await this.forceWriteLocal(docId, remote);
            break;
          case "keepBoth": {
            // This device's version moves to a new document (uploaded next
            // pass); the original keeps following Drive.
            const metas = await listMeta();
            const copy: StoredDoc = {
              ...local.record,
              id: genId(),
              name: dedupeName(
                `${local.record.name} (conflict copy)`,
                metas.map((m) => m.name),
              ),
              createdAt: this.now(),
              updatedAt: this.now(),
            };
            // Next to the original, as a duplicate would be.
            await putDoc(copy, { folderId: metas.find((m) => m.id === docId)?.folderId ?? null });
            await this.forceWriteLocal(docId, remote);
            break;
          }
          case "rename":
            await renameDoc(docId, resolution.name);
            if (this.host.getActiveId() === docId) this.host.activeRenamed(resolution.name);
            await this.uploadNew(docId);
            this.touchedLocal();
            break;
          case "localOnly":
            await this.markLocalOnly(docId);
            break;
        }
      }
      await this.pass();
    });
  }

  /** Overwrite local with Drive at the user's explicit request — unlike the
   *  automatic pull this replaces the open document even with fresh edits
   *  (they asked for Drive's version), after flushing so nothing is half-saved. */
  private async forceWriteLocal(docId: string, remote: RemoteDoc) {
    const pulled = await this.fetchRemote(remote);
    if (this.host.getActiveId() === docId) await this.host.flushActive();
    const existing = await loadDoc(docId);
    const now = this.now();
    const record: StoredDoc = {
      id: docId,
      name: pulled.name,
      ...pulledContent(pulled),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.sectionView ? { sectionView: existing.sectionView } : {}),
      ...(existing?.datumVisibility ? { datumVisibility: existing.datumVisibility } : {}),
    };
    await putDoc(record);
    await keepOrigin(docId, pulled);
    this.noteSources(pulled, existing?.assembly);
    await this.linkTo(docId, remote, pulled.hash, record);
    if (this.host.getActiveId() === docId) this.host.activeReplaced(record);
    this.touchedLocal();
  }

  private async markLocalOnly(docId: string) {
    await putSyncLink({ docId, account: this.account, localOnly: true });
  }

  /** First-connect choices, one per listed document; then the first full pass. */
  completeOnboarding(choices: Record<string, OnboardingChoice>): Promise<void> {
    return this.run(async () => {
      const pending = this.snap.onboarding ?? [];
      for (const doc of pending) {
        const choice = choices[doc.id] ?? { kind: "upload" };
        if (choice.kind === "localOnly") await this.markLocalOnly(doc.id);
        else if (choice.kind === "rename") {
          await renameDoc(doc.id, choice.name);
          if (this.host.getActiveId() === doc.id) this.host.activeRenamed(choice.name);
          await this.uploadNew(doc.id);
          this.touchedLocal();
        } else if ((choice.kind === "keepLocal" || choice.kind === "keepCloud") && doc.collision) {
          const remote = await this.remoteFor(doc.collision.fileId);
          if (choice.kind === "keepCloud") await this.forceWriteLocal(doc.id, remote);
          else {
            const local = await this.loadLocal(doc.id);
            if (local) await this.push(remote.fileId, local.record, local.hash);
          }
        } else await this.uploadNew(doc.id);
      }
      this.opts.setOnboarded();
      this.set({ onboarding: null });
      await this.pass();
    });
  }

  /** Put one local-only or unsynced document in Drive. */
  upload(docId: string): Promise<void> {
    return this.run(async () => {
      await deleteSyncLink(docId);
      if (this.host.getActiveId() === docId) await this.host.flushActive();
      await this.uploadNew(docId);
      await this.pass();
    });
  }

  /** Stop syncing a document without deleting either copy. */
  keepLocalOnly(docId: string): Promise<void> {
    return this.run(async () => {
      await this.markLocalOnly(docId);
      await this.pass();
    });
  }

  /** Bring a Drive-only document onto this device. Resolves its local id. */
  download(fileId: string): Promise<string> {
    return this.run(async () => {
      const id = await this.downloadOne(fileId);
      await this.pass();
      return id;
    });
  }

  /** Bring down the Drive-only documents among `docIds` (an open assembly's
   *  missing sources), with the same name-clash rule as a pulled assembly's. */
  pullSources(docIds: string[]): Promise<void> {
    return this.run(async () => {
      for (const id of docIds) this.wantedSources.add(id);
      await this.pass();
    });
  }

  /** Right after connecting: bring down the `limit` Drive documents edited
   *  most recently that aren't on this device yet (the rest stay listed, and
   *  sync when opened). Resolves what came down, newest first, plus what the
   *  connect message needs: how many were in Drive, and whether this device
   *  had real work of its own or only untouched starters (then the caller
   *  opens the newest in their place). */
  downloadRecent(limit: number): Promise<{
    downloaded: { id: string; name: string }[];
    inDrive: number;
    onlyStarters: boolean;
  }> {
    return this.run(async () => {
      const states = Object.values(this.snap.docStates);
      const onlyStarters = states.every((st) => st === "blank");
      // A Drive document whose name clashes with one here waits for the user's
      // choice (the first-connect list, or the issue it raised) — bringing it
      // down now would make that choice for them.
      const clashing = new Set(this.snap.onboarding?.map((d) => d.collision?.fileId) ?? []);
      for (const issue of this.snap.issues) if (issue.kind === "nameCollision") clashing.add(issue.fileId);
      const recent = this.snap.cloudOnly
        .filter((r) => !clashing.has(r.fileId))
        .sort((a, b) => Date.parse(b.modifiedTime) - Date.parse(a.modifiedTime))
        .slice(0, limit);
      const inDrive = this.snap.cloudOnly.length;
      const downloaded: { id: string; name: string }[] = [];
      for (const r of recent) downloaded.push({ id: await this.downloadOne(r.fileId), name: r.name });
      if (downloaded.length) await this.pass();
      return { downloaded, inDrive, onlyStarters };
    });
  }

  private async downloadOne(fileId: string): Promise<string> {
    const remote = await this.remoteFor(fileId);
    const pulled = await this.fetchRemote(remote);
    // Reuse the doc id it was uploaded under, so every device agrees on
    // identity — unless that id is somehow taken here already.
    const id = remote.docId && !(await loadDoc(remote.docId)) ? remote.docId : genId();
    const now = this.now();
    // Dated by its last edit (Drive's modifiedTime, which uploads set to the
    // edit time), not by this download: "edited 3d ago", and in edit order.
    const edited = Date.parse(remote.modifiedTime) || now;
    const record: StoredDoc = { id, name: pulled.name, ...pulledContent(pulled), createdAt: edited, updatedAt: edited };
    // Filed here where it is in Drive (a Drive folder that isn't ours: top level).
    const fs = await this.folders();
    const placed = fs.toLocal(remote.parentId);
    const folderId = placed === "unknown" ? null : placed;
    await putDoc(record, { folderId });
    await keepOrigin(id, pulled);
    this.noteSources(pulled);
    await this.linkTo(id, remote, pulled.hash, record, undefined, {
      syncedFolderId: folderId,
      // Outside a pass, a Drive folder another device made since the last one
      // isn't known here yet ("unknown"). Recorded as if it were in the "Open
      // Poly" folder, so the next pass — which learns the folder — sees it
      // moved in Drive and files it there (one of the user's own folders
      // just files it at the top level again).
      syncedParentFile: placed === "unknown" ? fs.rootId : (remote.parentId ?? fs.rootId),
    });
    this.touchedLocal();
    return id;
  }

  /** Delete a document here AND move its Drive file to Drive's trash. */
  deleteEverywhere(docId: string): Promise<void> {
    return this.run(async () => {
      const link = (await listSyncLinks()).find((l) => l.docId === docId && l.account === this.account);
      if (link?.fileId) await this.api.trash(link.fileId);
      await deleteSyncLink(docId);
      await this.host.deleteDocument(docId);
      this.touchedLocal();
      await this.passAfter();
    });
  }

  /** Take documents off this device and leave them in Drive, where they show
   *  as Drive-only, ready to open again. Syncs first, then removes ONLY copies
   *  Drive holds exactly (no edits or rename since); everything else stays,
   *  listed in `kept` with why: removing it would lose what Drive doesn't have. */
  removeFromDevice(docIds: string[]): Promise<{ removed: string[]; kept: KeptOnDevice[] }> {
    return this.run(async () => {
      await this.pass();
      const states = this.snapshot.docStates;
      const metas = new Map((await listMeta()).map((m) => [m.id, m]));
      const links = new Map((await listSyncLinks()).filter((l) => l.account === this.account).map((l) => [l.docId, l]));
      const removed: string[] = [];
      const kept: KeptOnDevice[] = [];
      for (const id of docIds) {
        const meta = metas.get(id);
        if (!meta) continue;
        const link = links.get(id);
        const state = states[id];
        // Checked again here, not only by the pass: an edit or rename that
        // landed since (autosave) must keep the copy.
        const exact =
          state === "synced" &&
          !!link?.fileId &&
          meta.updatedAt === link.syncedUpdatedAt &&
          meta.name === link.syncedName;
        if (exact) {
          await this.host.deleteDocument(id);
          removed.push(id);
        } else {
          kept.push({ id, name: meta.name, why: keptWhy(state) });
        }
      }
      if (removed.length) {
        this.touchedLocal();
        await this.passAfter(); // their Drive files become Drive-only rows
      }
      return { removed, kept };
    });
  }

  /** Move a Drive-only document to Drive's trash. */
  trashRemote(fileId: string): Promise<void> {
    return this.run(async () => {
      await this.api.trash(fileId);
      await this.passAfter();
    });
  }
}
