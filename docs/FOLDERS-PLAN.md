# Folders — plan

Branch `feat/folders` (started 2026-11-30). Lets people sort documents into
nested folders, both on the device (IndexedDB) and in Google Drive. Status of
each step is marked **DONE** / **TODO** / **OPEN** (decision outstanding, see
[Open questions](#open-questions)).

## Decisions

### Data model

- A folder is a record with its own id: `{ id, name, parentId | null,
createdAt, updatedAt }`. Documents refer to their folder by id
  (`DocMeta.folderId`, absent = top level). **Not paths**: renaming or moving a
  folder rewrites one record and never touches the documents in it.
- Nesting is unlimited. A move that would put a folder inside itself or one of
  its own subfolders is refused (`wouldCycle`).
- A document whose `folderId` names a folder that no longer exists is shown at
  the top level. The same rule covers a folder whose parent is gone. This
  keeps every non-atomic step (folders and documents are in different
  databases) safe to interrupt.
- Sibling folder names are kept unique when _this app_ creates or renames a
  folder (`dedupeName`). Drive allows duplicates (two offline devices each
  making "Brackets"), so the tree must still render two with the same name.
  Whether to auto-merge them is OPEN (Q1).
- Moving a document is like renaming it: not an undoable edit, and it does
  not bump `updatedAt` (the list order must not reshuffle).

### Local storage

- `folderId` lives on the **meta row only** (`open-poly` → `meta`). `putDoc`
  preserves an existing row's `folderId` the way it already preserves
  `createdAt` and `thumb`, so autosave, Drive pulls and mesh writes (none of
  which know about folders) can't move a document back to the top level.
  `putDoc(record, { folderId })` sets it explicitly (new document in a folder,
  a download into a folder); `moveDoc(id, folderId)` changes it.
  `duplicateDoc` copies it (a copy lands next to its source).
- Folder records live in their **own database `open-poly-folders`**, not a
  new store in `open-poly`: adding a store bumps `open-poly`'s version, and a
  tab still running an old build (no `versionchange` handler) would hang the
  new tab at boot. Same reason `open-poly-sync` exists. The new database's
  connection has a `versionchange` handler so it can be upgraded later.
- Folder expand/collapse state is per browser (localStorage), not synced.

### Google Drive (F2)

- Each local folder is mirrored as a **real Drive folder** inside the "Open
  Poly" folder, tagged `appProperties { openpolyKind: "dir", openpolyFolderId }`
  and found by tag (renaming it in Drive keeps the link). A document's folder
  is its Drive `parents`. A move is one PATCH on the one file
  (`addParents`/`removeParents`); a single shared manifest file was rejected
  because every device would conflict on it.
- `drive.file` scope: the app only sees folders it created. A document whose
  Drive parent is unknown to the app (the user dragged it into their own
  Drive folder) is shown at the top level, and its Drive location is left
  alone (we never move it back).
- Sync bookkeeping: a `folderLinks` store in `open-poly-sync` (safe to bump;
  it has a `versionchange` handler) with `{ folderId, account, fileId,
syncedName, syncedParent }`, and `syncedFolderId` on each document's
  `SyncLink`. That gives the same three-way comparison renames use: moved
  here, moved in Drive, or both (newest wins; a move is never a content
  conflict). A document's move is stamped (`DocMeta.movedAt`, and the
  `openpolyMovedAt` appProperty in Drive); a move made in Drive itself has no
  stamp and loses to this device's.
- Pass order: create/rename/move folders (parents first) → documents → delete
  folders last.
- Deleting a folder **in Open Poly** shows a confirm that names how many
  documents (and subfolders) go with it, with two choices: delete everything,
  or delete the folder and keep the documents (they move to the parent).
- Deleting a folder **in Drive** (or on another device) trashes what's in it,
  so each synced document inside surfaces as the existing "Deleted from Drive"
  issue, which already asks (delete here too / upload again / keep on this
  device). The folder is deleted here too, on the next pass. Whatever Drive
  never had (a document not uploaded yet or kept off Drive, a folder not
  uploaded yet) moves to the nearest folder that stays, or the top level, and
  a warning on the Drive button says what moved where (Q2, decided). "Deleted
  in Drive" is certain: this device linked the folder to a Drive id that is
  now trashed; a folder made again with the same name has a new id.
- Name-clash detection (`collisionFor`, engine.ts) compares (folder, name)
  pairs instead of names.

## UX

- **The Documents dialog is a tree.** Folders first (by name), then documents
  (by last edit), at every level; a ▸/▾ disclosure per folder, children
  indented. A tree (not breadcrumbs) because dragging between levels needs
  both ends visible.
- **Create:** the dialog header's "＋ New ▾" (the topbar's New, exactly: the
  main half makes a part; ▾ → Part / Assembly / — / Folder, a top-level
  folder) and "New folder" on each folder row (a subfolder). The new row
  appears in rename mode.
- **Move:** drag a document or folder onto a folder row; drop it on the "Top
  level" strip (shown while dragging) to take it out of every folder. Each row
  also has **Move to…**, a folder picker that works by touch and keyboard
  (HTML drag-and-drop doesn't fire on touch screens).
- **Rename:** click the name, as for documents.
- **Delete folder:** empty → gone at once. Not empty → two-step confirm naming
  the counts: "Delete folder and its N documents" or "Delete folder, keep
  documents". With Drive connected, documents in Drive go to Drive's trash.
- **Icon:** an inline SVG folder in the thumbnail slot, with the number of
  items inside it. (Emoji are fine in this dialog, not in toolbars.)
- **Search:** a box in the header; matches names of documents _and_ folders
  in every folder, case-insensitive, every word must appear. Results are a
  flat list with the folder path underneath; "Show" on a result clears the
  search, expands its folders and highlights it.
- Drive-only documents appear in their folder with a cloud marker, and in
  search results (the separate "In Google Drive, not on this device" section
  is gone). They can't be dragged or moved until downloaded (Sync and Open).
- Duplicate puts the copy in the source's folder. Import lands at the top
  level. A brand-new document lands at the top level (Q3, decided).

## Steps

**F1 — local folders**

1. DONE `storage/folders.ts`: folder DB, CRUD, `wouldCycle`, tree helpers
   (pure, Node-tested). `db.ts`: `folderId` on `DocMeta`, `moveDoc`,
   `putDoc` preserve/override, `duplicateDoc` copy.
2. DONE Documents dialog tree: disclosure, indent, folder rows + SVG icon,
   new / rename / delete (two choices) / Move to… / drag and drop, search.
3. DONE Topbar shows the open document's folder path before its title; each
   folder is a link that opens Documents on it (All tab, expanded, shown).
4. DONE Agent: `list_documents` returns `folderPath`; `create_folder`,
   `move_document`, `move_folder`, and the `list_folders` read. (No folder
   delete, matching documents.)
5. DONE E2E `scripts/verify-folders.mjs` (40 checks, incl. the agent ops).

**F2 — Drive folders** — DONE except as noted (see Decisions → Google Drive).

1. DONE `sync/driveApi.ts`: `listFolders`, `listChildren`, `createFolder`,
   `patchMeta` (rename and/or `addParents`/`removeParents`), `parents` in
   every listing; `createDoc` takes a parent. Mock Drive: parent moves and
   Google's trash cascade (trashing a folder trashes its contents).
2. DONE `sync/syncStore.ts` v2: `folderLinks` store;
   `syncedFolderId` / `syncedParentFile` on document links.
3. DONE `sync/folderSync.ts`: adopt Drive folders under the same id,
   three-way name/parent per folder (newer edit wins, a move that would loop
   is refused), upload missing folders once onboarded, `finish` trashes
   folders deleted here after moving out anything this device didn't delete;
   folders deleted in Drive are deleted here, their contents moved up and
   reported (`folderRescues` → `rescueNotice.ts`).
4. DONE `sync/engine.ts`: each linked document's folder three ways (the
   later move wins); uploads go into the mirrored folder;
   downloads are filed where they are in Drive; name clashes are per folder;
   a link from before folders moves nothing. A move records the version it
   produced, so it never reads as a content change.
5. DONE Tests: 15 two-device cases in `sync/engine.test.ts`; browser E2E
   `scripts/verify-drive-folders.mjs` (27 checks, needs `npm run dev:api`).
6. TODO One pass against REAL Google. The mock can't prove: `addParents` /
   `removeParents` on a PATCH from the browser (CORS), that a folder trash
   cascades the way the mock does, or `'<id>' in parents` listing behaviour
   under `drive.file`.

**F3 — later**

- Export a folder as a .zip; dropping a directory recreates it.
- Insert-instance picker (assemblies) shows the tree and search.
- Folder icon shows up to three thumbnails of what's inside.
- Drag a Drive-only document into a folder (a Drive-side move without
  downloading it).

## Open questions

- **Q1** Two sibling folders with the same name arrive from Drive. This can
  only happen when two devices each made the folder before syncing (a folder
  synced from one device arrives on the other under the same id, so it is
  never duplicated). Merge them automatically, or show both? Current
  behaviour: show both.
- **Q4** Deleting a folder with Drive connected: should there also be a
  "Remove from this device" (keep in Drive) choice? It would delete the local
  copies only; the folder would stay in the tree with its documents shown as
  Drive-only (☁) rows, ready to download. Not offered yet.

Decided (2026-11-30): **Q2** move to the nearest surviving folder or top
level, with a notice. **Q3** New lands at the top level. **Q5** the later
move wins.
