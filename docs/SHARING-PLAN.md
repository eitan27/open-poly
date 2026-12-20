# Public read-only share links — working plan

A temporary plan for the sharing work. Delete it once the work is done, after
moving anything still true into `PLAN.md` and `functions/README.md`.

## What it is

A user shares a document from Open Poly and gets `openpoly.dev/view/<id>`.
Anyone with the link sees the model read-only, with no sign-in. They can
measure, section and orbit it, and **Copy to my workspace** imports it as
their own documents. Nobody can edit anything through a link.

## Decisions (settled in discussion)

- **The link holds no Drive id.** A public Drive file's id reveals its owner
  (`drive.google.com/file/d/<id>` and the API's `owners` field), so the link
  holds a random id. The server keeps `share:<id>` → Drive file in KV and
  fetches the file itself, so viewers only see the document. This makes the
  links anonymous.
- **One bundle file per link**, never "make every part public". The bundle is
  `{ format: "openpoly-share", root, docs: { [docId]: DocFile } }`: the shared
  document plus, for an assembly, every part document it places, and the parts'
  built meshes (below). The parts' own Drive files stay private. There is one Drive permission to grant and
  revoke, and no reference counting across links that share a part.
- **A link shows what its owner built.** The bundle carries each part's meshes,
  packed (`src/share/meshPack.ts`), so a viewer draws an assembly without
  building any part; opening one part builds that one, over its mesh. Sharing
  first builds any part with no current build, including one whose meshes were
  saved before its latest edit finished rebuilding (`meshesStale`); closing the
  dialog meanwhile makes no link. The viewer keeps the meshes it was sent even
  after the engine moves on. They are the bundle's last key, and a `card`
  (name, part count) and the picture come before the documents, so the page,
  the picture and the version check read a bundle's download only as far as
  the documents and cancel the rest (`readBundleHead`): parsing a large
  assembly's documents takes more CPU than a free-plan request has (error
  1102). An older bundle is read as far as its meshes. The page has the viewer
  fetch the bundle instead of inlining it, so a view is two Function runs. A bundle without meshes
  (an older link), or whose meshes can't be read or would inflate past a cap,
  is built by the viewer.
- **The bundle lives in its own Drive folder**, "Open Poly shared links",
  tagged `openpolyKind=share`. That is NOT `doc`, so sync never lists a bundle
  as a document, and the folder sits outside the synced "Open Poly" tree.
  Users can still see their shared files in Drive.
- **The sharing really happens in Drive**: an `anyone`/`reader` permission
  that users can see, and revoke, in Drive itself. The server reads the
  bundle with a plain API key, not with the owner's login. So a link doesn't
  break when its owner disconnects Drive, and Drive's "Shared" view stays
  truthful.
- **The server creates the permission**, using the user's own refresh token
  (the broker already holds it). Before it registers a link, it reads the
  file as that user, so nobody can point an Open Poly link at a file they
  don't own. Under `drive.file` a user can only reach files Open Poly made.
- **The routes that manage links live under `/api/drive/share/*`**, because
  the session cookie is scoped to `Path=/api/drive`. Viewing is
  `GET /api/view/<id>`, a separate Function that needs no cookie.
- **The viewer is the real App, running against a throwaway database.** On
  `/view/<id>` the documents database is `open-poly-view-<id>` and the
  active-document pointer lives in memory, so the user's own documents, their
  active document, folders and Drive sync are never touched. Sync, the agent
  bridge and "what's new" stay off, and the editing UI is hidden. A missed
  edit path is harmless: it can only change the throwaway copy.
- **Copy to my workspace** navigates to `/?copyShare=<id>`. The normal app
  fetches the bundle (cached for 60 s), imports every document under a new id
  and rewrites the assembly's `source.docId`s to match. New ids are needed
  because the owner might open their own link on a device that already has
  the originals.

## Edge cases and their answers

| Case                                                                 | Answer                                                                                                                                                                                           |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Drive not connected                                                  | The Share dialog explains that sharing needs Drive and offers Connect.                                                                                                                           |
| Assembly with a missing part (deleted or not yet pulled)             | Warn before sharing; the viewer shows the existing ⚠ rows.                                                                                                                                       |
| Shared doc trashed or deleted in Drive / permission removed in Drive | `/api/view` gets 403/404 from Drive and answers 404 `gone`; the viewer says "This link no longer works".                                                                                         |
| Stop sharing                                                         | The server deletes the permission and both KV records and clears this colo's cache entry. The client trashes the bundle file. Other colos may serve the old copy for up to 60 s.                 |
| Owner removes Open Poly from their Google account                    | Public files stay public, and the link keeps working until it's stopped from Drive. The Share dialog says so.                                                                                    |
| Viewer is the owner                                                  | Nothing special: the viewer is anonymous. Copying makes new documents.                                                                                                                           |
| Heavy documents                                                      | The bundle carries the parts' meshes, so nothing is built to show them. Checking interference and opening a part still build what they need.                                                     |
| Viral link vs the free tier                                          | Each view runs a Function (100k/day for the whole account, shared with Drive sync). Mitigations: Cache API (saves KV reads and Drive calls) and a per-link rate limit (TODO). Then Workers Paid. |
| Search engines                                                       | `X-Robots-Tag: noindex` and `<meta name="robots">` on `/view/*`, `noindex` on `/api/view`. Not disallowed in `robots.txt`, so link previewers that obey it still fetch cards.                    |

## Phases

### Phase 1 — this branch (done)

- [x] Plan file
- [x] Mock Drive: `permissions` create/delete, and reading a file with `?key=`
      and no login when it has an anyone permission
- [x] Server: `share/create`, `share/delete` in the broker; `/api/view/<id>`
      with Cache API; publish and stop evict the cached view; unit tests
      (`server/share/share.test.ts`)
- [x] Bundle format (`src/share/bundle.ts`): build from IndexedDB, parse,
      remap ids for copy; unit tests
- [x] Drive client: share folder, `putShare`, `listShares`; bundles reuse `trash`
- [x] Share dialog (top bar, beside Open…, when `config.sharing`): create
      link, copy link, "changed since you shared it", update shared version,
      stop sharing, warning for missing parts
- [x] Viewer: `/view/<id>` boot (`ShareBoot`), throwaway database, read-only
      top bar (no New/Open/undo/Drive/toolbar, read-only title), View only
      badge and Copy to my workspace
- [x] `/?copyShare=<id>` import into the real workspace (top level, names
      deduped like an import)
- [x] `robots.txt` and `_headers` for `/view/*` (later: the page Function sets them)
- [x] `functions/README.md`: the `GOOGLE_API_KEY` env var and the routes
- [x] Privacy page: shared documents pass through our server (**needs a
      human read before it ships**)
- [x] End-to-end pass in mock mode: `scripts/verify-share-links.mjs`
      (`SHOTS=<dir>` saves screenshots)

### Gaps found during phase 1 (do next)

- [x] **The viewer can't edit** (decided: no editable scratch copy; hide
      rather than gray out; one hint for gestures that can't be hidden):
  - Safety net: `useHistory(…, { locked })` refuses `set`/`undo`/`redo` for
    the part and assembly histories and raises the hint. `replace` (derived
    values) and `reset` (loading) still work. No other path writes the model.
  - Hidden: the timeline's reorder/suppress/delete, Parts' Import and delete,
    - Variable and variable delete, + Insert, + Mate, + Relation, ground,
      duplicate, remove, mate/relation suppress and delete. Names, colours and
      expressions are shown read-only. Clicking a mate or relation doesn't open
      its editor. There's no move gizmo.
  - Allowed, through `replace` so it isn't refused: hiding a plane, a part or
    an instance, and scrubbing the rollback bar. Also allowed: isolate,
    measure, section view, animate, export, and opening a part from the
    assembly.
  - Shortcuts: an allowlist (`app.toggleHints`, Home `H` and the standard
    views); any other matched key raises the hint. A link opens framed as
    Home frames it.
  - Hint (`share/viewOnlyHint.ts`): "View only. Copy it to your workspace to
    edit.", with the Copy link. Shown for 4 s, at most once every 4 s.
- [x] **Feature dialogs as read-only views.** Double-clicking a feature in the
      viewer opens its usual dialog (or the floating parameter panel for a
      primitive, import, sweep or loft) as a view:
  - `ReadOnlyDialogsContext` (`src/ui/dialogReadOnly.ts`), provided at App's
    root in the viewer. Every `DraggableDialog` with the `feature-dialog`
    class renders as a view: the feature's kind as the title (not "Edit
    extrude"), a "View only" note and Close; its own title, Done/Cancel,
    pick buttons and ✕-on-picked-row are hidden by CSS.
  - Input is refused at the dialog body, in the capture phase: clicks,
    presses, changes and keys (except Escape and Tab), and text fields are
    set `readOnly`. Disclosures and tabs (`[aria-expanded]`,
    `[role="tab"]`) still work, so Gear's Advanced opens. Not `inert`:
    that would also block disclosures and tooltips.
  - The Animate dialog provides `null` around itself to stay usable.
    Assembly dialogs that edit (Mate, Relation, Move) can't be opened in a
    viewer.
  - While a feature dialog is open in the viewer, viewport clicks are ignored,
    so they can't re-pick the dialog's inputs.
  - `cancelEdit` no longer writes an identical document on close. That was a
    no-op undo step everywhere, and would have tripped the viewer's lock.
  - Sketches (whose editor is sketch mode) and transforms (the gizmo) still
    get the hint. **Next:** a read-only sketch view (constraints and
    dimensions shown, no tools), and transform values in a view panel.
- [x] Build progress card while a link's model is first built: "Building
      step 4 of 12 · Fillet 2", then "Preparing the view"; for an assembly
      "Loading part 2 of 5 · Wheel", then "Placing parts". The kernel reports
      each step (`regen-step`). Also for your own documents opened with no
      saved model drawn; `SHOW_BUILD_PROGRESS_FOR_OWN_DOCUMENTS` in
      `src/ui/buildProgressModel.ts` turns that off.
- [x] Shared links list (Drive dialog → Shared links…, or All your shared
      links… in the Share dialog): every link, read from Drive, with Copy
      link, Open, Update (when the document changed since) and Stop sharing,
      plus Stop all. Documents with a link are marked 🔗 Shared.
- [x] Deleting a document (or emptying a folder, or deleting from Drive)
      always stops its link first; the delete dialog warns that it will.
      Remove from this device doesn't stop it. If the link can't be stopped
      (offline), the delete doesn't happen. A link whose document was deleted
      without Drive connected shows as "Document deleted" in the list.
- [x] Updates reach copies. Copy to my workspace remembers, per document,
      the link and the version copied (`src/share/origins.ts`, a database of
      its own, device-local). Opening a copy checks the link (at most every
      5 minutes); a newer version shows "The owner of … shared a new version
      — Review update / Not now". The review (`ShareUpdateDialog`) lists what
      the owner changed and what you changed, and asks per thing changed by
      both (Yours / Owner's, default Yours). Update my copy merges in place
      (`src/share/merge.ts`: three-way, by id; a sketch is one unit; solved
      placements aren't asked about), with Undo right after while nothing was
      edited since; Undo declines that version (it isn't offered again, a
      newer one is). Get it as a separate copy imports it as "Name (Dec 8,
      …)" and declines that version too. Not now asks again next visit.
- [x] A copy is a fork: the top bar says "Copy of a shared document · Up to
      date / Update available / Update skipped / No longer shared"
      (`ForkStatus.tsx`). Its menu: Review update (or Review it anyway, for
      a skipped one), Check now, Open the original, Stop following… — which
      keeps the copy as it is and stops offering updates on every device
      (`detached`, synced). Editing a copy doesn't detach it: its edits are
      merged with the owner's, as a fork's are with upstream. The check asks
      `/api/view/<id>?version` (the version only, from the cached bundle).
- [x] Deleting a document never waits on Drive: the links known here stop
      first, and the document is queued, so any other link of it (made on
      another device, or one a stop that failed offline left running) stops
      the next time the list is read (`useShares.ts`).
- [x] A Drive 403 for quota or rate limits (a popular link) is "busy", not
      "gone"; a site without links says so rather than calling the link
      dead. Old documents' missing colours and sketch joints are backfilled
      by id, not at random, so a share update never sees phantom changes.
- [x] The copy's origin syncs: Drive sync carries it in the document's file
      (`origin` in the envelope, and in its content hash; never in a share
      bundle or an export), so the user's other devices are offered updates
      too, and learn of a skip or a stop. An update's undo
      stays on the device that made it. Deleting a document deletes its
      origin (removing it from a device only: it comes back with the file).
- [x] Before an update is applied, the review builds each changed part as
      it would become (and as it is) and warns about steps the update would
      break, and assembly instances whose part an updated document no longer
      makes (`src/share/buildCheck.ts`). A warning, not a block.
- [x] A viewer whose page is older than the link (checked when the tab
      comes back after 30 s, and every 5 minutes) shows "The owner has
      updated this document — Reload to see it".
- [ ] Sketches merge all or nothing (decided: keep it that way).
- [x] Name clashes: copied documents whose names are taken get a number
      ("Plate 2") and a note says so; a part the owner added, or their rename,
      is numbered the same way; new timeline steps, instances, mates and
      relations named like the copy's are numbered ("Fillet 4",
      "Bracket <3>"); two variables added under one name are a choice, since
      formulas name them. Copying a link you already have a copy of asks:
      Open my copy, or Make another copy.
- [ ] Opening a part from the viewed assembly (double-click an instance)
      works, but nothing in the viewer leads back except ↖ Back to assembly.
      Check it reads well.
- [ ] A visitor who already opened a link keeps their browser's copy for up
      to 60 s after an update (`max-age=60`). Fine for now; revisit if it
      confuses. (The Reload note revalidates, so it isn't fooled by it.)
- [x] Copy to my workspace failing (offline, busy) offers **Try again**,
      **Back to the shared document** and **Go to your documents**; a dead link
      offers only the last. The viewer's own load failure offers Try again too.

### Phase 2 — follow-ups

- [ ] Auto-update the bundle when the shared doc or one of its parts is saved
      (hook into the sync engine's push), instead of only a manual "Update"
- [ ] Protect the site's request allowance from one popular link. Not a
      per-link limit in code: the Function would already have run (and
      counted) by the time it said "busy", and the view cache already holds
      Drive to about one read a minute per link per Cloudflare location.
      Instead, when views go public: a Cloudflare rate-limiting rule in front
      of `/view/*` and `/api/view/*` (needs the site on its own domain), a
      paid plan, or views served by a separate project so a viral link can't
      use up sync's allowance. First check that the view cache really hits
      on the deployed site.
- [x] Link preview cards: `/view/<id>` is a Function that names the
      document in the page's `og:`/`twitter:` tags and inlines a bundle that has
      no meshes. The picture is a 1200×630 JPEG of the
      model alone (no grid, axes or datum planes), from the owner's current
      angle but framed tightly on its geometry (Viewport `captureCard`), taken
      on Create/Update and kept in the bundle
      (`thumbnail`), served by `/api/preview/<id>.jpg`. **Toggle:**
      `SHARE_PREVIEW_THUMBNAIL` in `src/share/previewConfig.ts` (off → stock
      `/og.png` on every card). `robots.txt` no longer disallows `/view/`
      (`noindex` does that job, and X skips cards for disallowed pages).
      Checked on WhatsApp (drive-test); Slack, X and iMessage untried.
- [x] The parts' meshes in the bundle, so a link opens without building them
- [x] One pass against REAL Google (drive-test): `permissions.create` under
      `drive.file`, the API-key read of a public file (the viewer only ever
      reads that way), no resource keys on files we create, and a stopped
      link reading as "No longer shared". Still untried there: a copy's
      origin syncing to a second device (Stop following on one applying on
      the other).
- [x] Takedown, per account: `blocked:<sub>` in KV turns off every link that
      account made (views answer "blocked": "This link has been disabled";
      copies just say "No longer shared": why is between Open Poly and the
      owner) and refuses new ones; stopping stays open.
      Checked on a view the cache missed, so a block lands within about two
      minutes. Nothing is deleted: unblocking brings the links back. Sync is
      untouched. `scripts/share-admin.mjs` looks up a link's account (and its
      email, while connected), blocks, unblocks and lists. The privacy
      policy says so, and the terms of use (`/terms`) say what may be shared.
- [ ] Takedown of a single link (`takedown:<id>`, checked in the same place),
      when blocking a whole account is too much.

## Configuration added

| Env var          | Purpose                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GOOGLE_API_KEY` | Browser-type API key restricted to the Drive API, used by `/api/view` to read public bundle files. Unset → sharing is off (the Share button hides). Mock mode needs none. |
