// Folder actions shared by the Documents dialog and the agent. None of them
// touches the open document's content, so (unlike opening or deleting a
// document) they don't need App's switch flow. Deleting a folder's documents
// does — that's left to the caller (see DocumentsDialog's folder delete).
import { genId } from "../document/document";
import { dedupeName } from "./docNames";
import { listMeta, moveDoc } from "./db";
import {
  compareNames,
  deleteFolder,
  effectiveParent,
  listFolders,
  putFolder,
  wouldCycle,
  type Folder,
} from "./folders";

/** Names already used by folders directly inside `parentId` (minus `except`). */
async function siblingNames(parentId: string | null, except?: string): Promise<string[]> {
  const folders = await listFolders();
  const byId = new Map(folders.map((f) => [f.id, f]));
  return folders.filter((f) => f.id !== except && effectiveParent(f.parentId, byId) === parentId).map((f) => f.name);
}

/** Make a folder; a name already taken among its siblings gets " 2", " 3"… */
export async function createFolder(name: string, parentId: string | null): Promise<Folder> {
  const now = Date.now();
  const folder: Folder = {
    id: genId(),
    name: dedupeName(name.trim() || "New folder", await siblingNames(parentId)),
    parentId,
    createdAt: now,
    updatedAt: now,
  };
  await putFolder(folder);
  return folder;
}

export async function renameFolder(id: string, name: string): Promise<void> {
  const folders = await listFolders();
  const folder = folders.find((f) => f.id === id);
  if (!folder || !name.trim() || name.trim() === folder.name) return;
  // Its siblings where readers see it (a parent that's gone = top level).
  const byId = new Map(folders.map((f) => [f.id, f]));
  const taken = await siblingNames(effectiveParent(folder.parentId, byId), id);
  await putFolder({ ...folder, name: dedupeName(name.trim(), taken), updatedAt: Date.now() });
}

/** Move a folder (with everything in it) under `parentId`. Refuses a move into
 *  itself or its own subfolder; a name clash at the destination is renamed. */
export async function moveFolder(id: string, parentId: string | null): Promise<void> {
  const folders = await listFolders();
  const folder = folders.find((f) => f.id === id);
  if (!folder || folder.parentId === parentId) return;
  if (wouldCycle(folders, id, parentId)) throw new Error(`Can't move "${folder.name}" into one of its own folders.`);
  const taken = await siblingNames(parentId, id);
  await putFolder({ ...folder, parentId, name: dedupeName(folder.name, taken), updatedAt: Date.now() });
}

export function moveDocument(id: string, folderId: string | null): Promise<void> {
  return moveDoc(id, folderId);
}

/** Delete a folder but keep what's in it: its documents and subfolders move up
 *  to the folder's own parent. */
export async function deleteFolderKeepContents(id: string): Promise<void> {
  const folders = await listFolders();
  const folder = folders.find((f) => f.id === id);
  if (!folder) return;
  const byId = new Map(folders.map((f) => [f.id, f]));
  const parent = effectiveParent(folder.parentId, byId);
  for (const m of await listMeta()) if (m.folderId === id) await moveDoc(m.id, parent);
  for (const f of folders.filter((x) => x.parentId === id).sort((a, b) => compareNames(a.name, b.name))) {
    await moveFolder(f.id, parent);
  }
  await deleteFolder(id);
}
