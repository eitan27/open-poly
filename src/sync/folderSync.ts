// Folder half of a sync pass. Each local folder
// (storage/folders.ts) is mirrored by a Drive folder inside the "Open Poly"
// folder, tagged with the local folder's id so every device agrees which is
// which. A pass:
//
//   1. adopts Drive folders this device hasn't seen (made on another device),
//      creating them here under the SAME id; a folder of this device's that
//      Drive never had, with the same name and parent as one Drive has (both
//      devices made "Brackets" before syncing), merges into Drive's
//      (`mergeSameName`);
//   2. for each linked pair, compares name and parent three ways (here, Drive,
//      last sync): one side moved → copy it to the other; both → the newer
//      edit wins (a rename is never worth asking about);
//   3. uploads local folders Drive doesn't have yet;
//   — then the engine syncs documents, using `toLocal` / `ensureRemote` to
//     translate between a document's folder here and its parent in Drive —
//   4. `finish`: folders deleted here are trashed in Drive, after first moving
//      out anything inside them this device didn't delete (another device's
//      document, one only removed from this device): trashing a Drive folder
//      trashes its contents, and nothing should go that nobody chose to delete;
//      (folders deleted in Drive are deleted here in step 2 — see
//      `dropDeletedThere`).
//
// "Deleted in Drive" is certain, not a guess: this device linked the folder
// to a Drive folder id, and that id is now trashed. A folder made again with
// the same name is a different Drive folder with a different id, so it can't
// be mistaken for the old one coming back.
import { listMeta, moveDoc } from "../storage/db";
import { dedupeName } from "../storage/docNames";
import { deleteFolder, effectiveParent, listFolders, putFolder, wouldCycle, type Folder } from "../storage/folders";
import type { DriveApi, RemoteFolder } from "./driveApi";
import { deleteFolderLink, listFolderLinks, listSyncLinks, putFolderLink, type FolderLink } from "./syncStore";

/** What a pass moved out of a folder deleted in Drive that Drive never had
 *  (so nobody chose to delete it): the user is told where it went. */
export interface FolderRescue {
  /** The deleted folder's name. */
  folder: string;
  /** Where its contents went: a folder's name, or null for the top level. */
  to: string | null;
  docs: string[];
  folders: string[];
}

export class FolderSync {
  private locals = new Map<string, Folder>();
  private links = new Map<string, FolderLink>();
  /** Folders linked to Drive under ANY account: only a folder in none of
   *  these was never uploaded, so only it may be merged away. */
  private everLinked = new Set<string>();
  private readonly remoteByFile: Map<string, RemoteFolder>;
  /** Linked folders deleted on this device: trashed in Drive by `finish`. */
  private deletedHere: FolderLink[] = [];
  /** This pass's report of `dropDeletedThere`. */
  readonly rescued: FolderRescue[] = [];

  private constructor(
    private readonly api: DriveApi,
    private readonly account: string,
    /** The "Open Poly" folder: a document whose parent this is sits at the
     *  top level here. */
    readonly rootId: string,
    remoteFolders: RemoteFolder[],
    private readonly touchedLocal: () => void,
  ) {
    this.remoteByFile = new Map(remoteFolders.map((r) => [r.fileId, r]));
  }

  /** Read both sides (two Drive calls, both cheap). */
  static async load(api: DriveApi, account: string, touchedLocal: () => void): Promise<FolderSync> {
    const rootId = await api.ensureFolder();
    const fs = new FolderSync(api, account, rootId, await api.listFolders(), touchedLocal);
    await fs.reread();
    return fs;
  }

  private async reread() {
    this.locals = new Map((await listFolders()).map((f) => [f.id, f]));
    const all = await listFolderLinks();
    this.everLinked = new Set(all.map((l) => l.folderId));
    this.links = new Map(all.filter((l) => l.account === this.account).map((l) => [l.folderId, l]));
  }

  /** A local folder id as readers see it: a folder that doesn't exist is the
   *  top level. */
  localFolderOf(folderId: string | null | undefined): string | null {
    return effectiveParent(folderId, this.locals);
  }

  /** Where a Drive parent puts a document here: the top level for the "Open
   *  Poly" folder, the mirrored folder for one of ours, and "unknown" for a
   *  Drive folder that isn't ours (the user filed it in a folder of their own
   *  — with the drive.file scope we can't even see it). */
  toLocal(parentFileId: string | undefined): string | null | "unknown" {
    if (!parentFileId || parentFileId === this.rootId) return null;
    for (const l of this.links.values()) {
      if (l.fileId === parentFileId && this.locals.has(l.folderId)) return l.folderId;
    }
    return "unknown";
  }

  /** The Drive folder mirroring local folder `folderId` (null = the "Open
   *  Poly" folder), created — with its parents — if Drive doesn't have it. */
  async ensureRemote(folderId: string | null, seen = new Set<string>()): Promise<string> {
    const id = this.localFolderOf(folderId);
    if (!id) return this.rootId;
    const link = this.links.get(id);
    if (link) return link.fileId;
    if (seen.has(id)) return this.rootId; // a parent cycle (corrupt data): stop at the top
    seen.add(id);
    const folder = this.locals.get(id)!;
    const parent = this.localFolderOf(folder.parentId);
    const parentFile = await this.ensureRemote(parent, seen);
    const created = await this.api.createFolder({ name: folder.name, folderId: id, parentId: parentFile });
    this.remoteByFile.set(created.fileId, created);
    const next: FolderLink = {
      folderId: id,
      account: this.account,
      fileId: created.fileId,
      syncedName: folder.name,
      syncedParent: parent,
    };
    await putFolderLink(next);
    this.links.set(id, next);
    return created.fileId;
  }

  /** Steps 1–2 (see the header). Pulling never waits for onboarding. */
  async reconcile(): Promise<void> {
    // 1. Adopt Drive folders this device doesn't know.
    const linkedFiles = new Set([...this.links.values()].map((l) => l.fileId));
    const adopted: RemoteFolder[] = [];
    for (const r of this.remoteByFile.values()) {
      if (linkedFiles.has(r.fileId) || !r.folderId) continue;
      if (this.links.has(r.folderId)) continue; // linked to another file already
      if (!this.locals.has(r.folderId)) {
        const now = Date.parse(r.modifiedTime) || Date.now();
        const folder: Folder = { id: r.folderId, name: r.name, parentId: null, createdAt: now, updatedAt: now };
        await putFolder(folder);
        this.locals.set(folder.id, folder);
        adopted.push(r);
        this.touchedLocal();
      }
      // Link it as if last synced in Drive's state: any difference here is a
      // change made here, pushed below.
      const link: FolderLink = {
        folderId: r.folderId,
        account: this.account,
        fileId: r.fileId,
        syncedName: r.name,
        syncedParent: null, // resolved once every adopted folder exists
      };
      this.links.set(r.folderId, link);
    }
    // Parents, now that every folder Drive names exists here.
    for (const l of this.links.values()) {
      const r = this.remoteByFile.get(l.fileId);
      if (!r || linkedFiles.has(l.fileId)) continue;
      const parent = this.toLocal(r.parentId);
      l.syncedParent = parent === "unknown" ? null : parent;
      if (adopted.some((a) => a.fileId === r.fileId)) {
        const f = this.locals.get(l.folderId)!;
        const next = { ...f, parentId: l.syncedParent };
        await putFolder(next);
        this.locals.set(f.id, next);
      }
      await putFolderLink(l);
    }
    await this.mergeSameName();

    // 2. Linked pairs: three-way name and parent.
    const deletedThere: FolderLink[] = [];
    for (const l of [...this.links.values()]) {
      const local = this.locals.get(l.folderId);
      const remote = this.remoteByFile.get(l.fileId);
      if (!local && remote) {
        this.deletedHere.push(l);
        continue;
      }
      if (!local) {
        await deleteFolderLink(l.folderId);
        this.links.delete(l.folderId);
        continue;
      }
      if (!remote) {
        deletedThere.push(l);
        continue;
      }
      await this.threeWay(l, local, remote);
    }
    await this.dropDeletedThere(deletedThere);
  }

  /** Two sibling folders with one name can only come from sync: this app
   *  dedupes names on every create, rename and move. When one of them was
   *  never in Drive (this device made it before it saw the other's), it
   *  merges into the one Drive has: its documents and subfolders move in —
   *  a subfolder meeting a namesake there merges the same way — and it is
   *  deleted. Nothing about it ever left this device, so every device ends
   *  with the same single folder. Two folders BOTH in Drive (one renamed in
   *  Drive to match, or two devices uploading at the same moment) are left
   *  alone: merging those would mean moving files under other devices, and a
   *  drag merges them by hand. */
  private async mergeSameName(): Promise<void> {
    const siblings = (parent: string | null, except: string) =>
      [...this.locals.values()].filter((f) => f.id !== except && this.localFolderOf(f.parentId) === parent);
    // Merge only into a folder Drive still has: one deleted there is about
    // to be dropped here (step 2), and would take the merged one with it.
    const inDrive = (id: string) => {
      const l = this.links.get(id);
      return !!l && this.remoteByFile.has(l.fileId);
    };
    for (;;) {
      let pair: [Folder, Folder] | undefined;
      for (const u of this.locals.values()) {
        // Linked under any account (another Google account's folder too):
        // not ours to merge away.
        if (this.links.has(u.id) || this.everLinked.has(u.id)) continue;
        const into = siblings(this.localFolderOf(u.parentId), u.id).find((f) => f.name === u.name && inDrive(f.id));
        if (into) {
          pair = [u, into];
          break;
        }
      }
      if (!pair) return;
      const [u, into] = pair;
      for (const m of await listMeta()) {
        // Keeps the document's own move stamp: filing it here isn't a move
        // the user made, and mustn't win or lose against one.
        if (this.localFolderOf(m.folderId) === u.id) await moveDoc(m.id, into.id, m.movedAt ?? 0);
      }
      for (const f of [...this.locals.values()]) {
        if (this.localFolderOf(f.parentId) !== u.id) continue;
        // A namesake there that Drive has: this merges into it on the next
        // round. One that Drive doesn't: a plain clash, renamed " 2".
        const there = siblings(into.id, f.id);
        const name = there.some(
          (s) => s.name === f.name && inDrive(s.id) && !this.links.has(f.id) && !this.everLinked.has(f.id),
        )
          ? f.name
          : dedupeName(
              f.name,
              there.map((s) => s.name),
            );
        const next = { ...f, parentId: into.id, name };
        await putFolder(next);
        this.locals.set(f.id, next);
      }
      await deleteFolder(u.id);
      this.locals.delete(u.id);
      this.touchedLocal();
    }
  }

  /** Folders deleted in Drive (on another device, or in Drive itself) are
   *  deleted here too. Anything still in one moves to the nearest folder that
   *  stays, or the top level:
   *   - a document Drive never had (not uploaded yet, or kept off Drive) or a
   *     folder Drive never had — reported in `rescued`, since the user didn't
   *     choose to delete it and should know where it went;
   *   - a synced document — silently: its Drive file went with the folder, so
   *     the engine reports it as "Deleted from Drive" and the user decides;
   *     or another device rescued it in Drive already, and it lands where
   *     that device put it. */
  private async dropDeletedThere(gone: FolderLink[]): Promise<void> {
    if (!gone.length) return;
    const ids = new Set(gone.map((l) => l.folderId));
    const survivor = (folderId: string): string | null => {
      const seen = new Set<string>();
      let at: string | null = folderId;
      while (at && ids.has(at) && !seen.has(at)) {
        seen.add(at);
        at = this.localFolderOf(this.locals.get(at)?.parentId);
      }
      return at && !ids.has(at) ? at : null;
    };
    const report = new Map<string, FolderRescue>();
    const reportFor = (folderId: string): FolderRescue => {
      let r = report.get(folderId);
      if (!r) {
        const to = survivor(folderId);
        r = { folder: this.locals.get(folderId)!.name, to: to && this.locals.get(to)!.name, docs: [], folders: [] };
        report.set(folderId, r);
      }
      return r;
    };
    const inDrive = new Set(
      (await listSyncLinks()).filter((l) => l.account === this.account && l.fileId).map((l) => l.docId),
    );
    for (const m of await listMeta()) {
      const at = this.localFolderOf(m.folderId);
      if (!at || !ids.has(at)) continue;
      // Stamped 0, not now: this isn't the user's move, so a move another
      // device made of the same document wins over it.
      await moveDoc(m.id, survivor(at), 0);
      if (!inDrive.has(m.id)) reportFor(at).docs.push(m.name);
    }
    for (const f of [...this.locals.values()]) {
      const at = this.localFolderOf(f.parentId);
      if (ids.has(f.id) || !at || !ids.has(at)) continue;
      const next = { ...f, parentId: survivor(at) };
      await putFolder(next);
      this.locals.set(f.id, next);
      if (!this.links.has(f.id)) reportFor(at).folders.push(f.name);
    }
    for (const id of ids) {
      await deleteFolder(id);
      await deleteFolderLink(id);
      this.locals.delete(id);
      this.links.delete(id);
    }
    this.rescued.push(...report.values());
    this.touchedLocal();
  }

  /** Step 3: local folders Drive doesn't have yet — once this device may
   *  upload (onboarded, auto-upload on), which the engine knows only after
   *  the documents' first-connect check. */
  async uploadMissing(): Promise<void> {
    for (const f of this.locals.values()) if (!this.links.has(f.id)) await this.ensureRemote(f.id);
  }

  private async threeWay(l: FolderLink, local: Folder, remote: RemoteFolder) {
    const localParent = this.localFolderOf(local.parentId);
    // Listed without its parent: its place can't be compared, and moving it
    // needs the parent it leaves. Only the name syncs until Drive says.
    const parentKnown = !!remote.parentId;
    const remoteParentRaw = parentKnown ? this.toLocal(remote.parentId) : "unknown";
    const remoteParent = remoteParentRaw === "unknown" ? l.syncedParent : remoteParentRaw;
    const localNewer = local.updatedAt >= (Date.parse(remote.modifiedTime) || 0);
    const pick = <T>(here: T, there: T, synced: T): { value: T; push: boolean; pull: boolean } => {
      const hereMoved = here !== synced;
      const thereMoved = there !== synced;
      if (hereMoved && (!thereMoved || localNewer)) return { value: here, push: here !== there, pull: false };
      if (thereMoved) return { value: there, push: false, pull: there !== here };
      return { value: here, push: false, pull: false };
    };
    const name = pick(local.name, remote.name, l.syncedName);
    let parent = parentKnown
      ? pick(localParent, remoteParent, l.syncedParent)
      : { value: l.syncedParent, push: false, pull: false };
    // A parent from Drive that would make a loop here (both sides moved
    // folders into each other): keep this device's arrangement and send it.
    if (parent.pull && wouldCycle([...this.locals.values()], local.id, parent.value)) {
      parent = { value: localParent, push: localParent !== remoteParent, pull: false };
    }
    if (name.pull || parent.pull) {
      const next = {
        ...local,
        name: name.value,
        parentId: parent.pull ? parent.value : local.parentId,
        updatedAt: Date.now(),
      };
      await putFolder(next);
      this.locals.set(local.id, next);
      this.touchedLocal();
    }
    if (name.push || parent.push) {
      const to = parent.push ? await this.ensureRemote(parent.value) : undefined;
      await this.api.patchMeta(remote.fileId, {
        ...(name.push ? { name: name.value } : {}),
        ...(to ? { from: remote.parentId, to } : {}),
      });
      if (to) this.remoteByFile.set(remote.fileId, { ...remote, parentId: to });
    }
    if (name.value !== l.syncedName || parent.value !== l.syncedParent) {
      const next = { ...l, syncedName: name.value, syncedParent: parent.value };
      await putFolderLink(next);
      this.links.set(l.folderId, next);
    }
  }

  /** Step 4 (see the header): run after documents have synced, so a document
   *  moved out of a deleted folder has already left it in Drive. */
  async finish(): Promise<void> {
    const deletedFiles = new Set(this.deletedHere.map((l) => l.fileId));
    // Where an orphan goes: the nearest Drive ancestor that isn't going too.
    const survivor = (fileId: string): string => {
      const seen = new Set<string>();
      let at = this.remoteByFile.get(fileId)?.parentId;
      while (at && deletedFiles.has(at) && !seen.has(at)) {
        seen.add(at);
        at = this.remoteByFile.get(at)?.parentId;
      }
      return at && !deletedFiles.has(at) ? at : this.rootId;
    };
    for (const l of this.deletedHere) {
      for (const child of await this.api.listChildren(l.fileId)) {
        if (deletedFiles.has(child.fileId)) continue; // going anyway
        await this.api.patchMeta(child.fileId, { from: l.fileId, to: survivor(l.fileId) });
      }
    }
    for (const l of this.deletedHere) {
      await this.api.trash(l.fileId);
      await deleteFolderLink(l.folderId);
      this.links.delete(l.folderId);
    }
    this.deletedHere = [];
  }

  /** File local document `docId` where Drive's parent says (used when the
   *  document moved in Drive). Resolves the folder it was filed in. */
  async fileDocLocally(docId: string, parentFileId: string | undefined, movedAt?: number): Promise<string | null> {
    const target = this.toLocal(parentFileId);
    const folder = target === "unknown" ? null : target;
    await moveDoc(docId, folder, movedAt);
    this.touchedLocal();
    return folder;
  }
}
