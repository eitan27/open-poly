# `scripts/` — acceptance checks and one-off tooling

Everything here drives the **real app in a real browser**. None of it runs in
CI, and none of it is a unit test — `npm test` (Vitest, a few seconds) covers
the document model, geometry helpers and the constraint solver, and that is the
suite to add to when you can.

These exist because a large part of this app is unreachable from Vitest: it can
load neither the OCCT WebAssembly kernel nor a WebGL context. So
`src/kernel/worker.ts`, `src/viewport/` and `src/App.tsx` — which mounts the
viewport — have **no unit tests at all**, and `verify-build-bodies.mjs` and
`verify-viewport-modules.mjs` are the only coverage the first two have. Treat
those two as load-bearing.

## Running them

They drive a live dev server, so start one first, in another shell:

```bash
npm run dev           # leave it running
npm run verify        # every script, one at a time
npm run verify -- shell transform   # only names containing "shell" or "transform"
node scripts/verify-shell.mjs       # one script, with its full output
```

`npm run verify` prints a pass/fail line per script and exits non-zero if any
failed. `VERBOSE=1` echoes each script's own output; `URL=` points at a
different server (a `vite preview` build, say); `TIMEOUT_MS=` changes the
per-script limit (default 420000 — see the note on `verify-shell-loft` below);
`CHROMIUM_PATH=` uses a browser other than Playwright's own.

**Take a baseline before a large refactor, not after.** These are the only
coverage `src/kernel/worker.ts`, `src/viewport/` and `src/App.tsx` have, so they
are the net under any change big enough to need one — and a red script afterwards
tells you nothing unless you know it was green before. Run the full suite once
before you start (a few hours), then the subset a change touches, and the
full suite again only for something global like the keyboard handler or the
stylesheet. Expect the baseline to find a stale script or two on its own: the app
moves and the scripts do not follow by themselves.

**Run them alone.** They are wall-clock scripts that poll the app's status chip,
so anything else competing for the CPU — `npm test`, a build, a second verify
run — changes their answers. This is not hypothetical: it is how the migration
that produced `lib/harness.mjs` "verified" itself twice before verifying itself
once.

## What a verify script is

Roughly one per shipped feature, named for it. Each one opens the app, builds
something through the dev-only `window.__openpoly` bridge or by clicking the
real UI, then asserts on the result — body counts, face names, a dialog's
state, a measured dimension. They are acceptance checks written while the
feature was being built, kept because they are the only thing that exercises
these paths.

`lib/harness.mjs` holds what they share: `launch()` (headed or headless
Chromium on the app), `openPoly(page)` (the bridge plus `waitIdle`/`settle` —
the polling that waits for a regeneration to actually land), and `checker()`
(a PASS/FAIL tally whose `done()` exits non-zero). Most use it; the
rest predate it and hand-roll the same thing.

Writing a new one:

```js
import { launch, openPoly, checker } from "./lib/harness.mjs";
const { page, close } = await launch();
const op = openPoly(page);
const { check, done } = checker();
await op.newDocument();
check("a box builds", (await op.bodyCount()) === 1);
await close();
done(); // prints the tally, exits non-zero on failure
```

## Current state

Some scripts need more than a plain dev server, and say so in their first line,
which `npm run verify` reads:

- `// @needs api relay`: `verify-agent-relay`, which also needs `npm run dev:relay`.
- `// @needs api`: the Drive and share-link scripts, which need `npm run dev:api`
  (Pages Functions and a mock Google Drive on :8788) beside the dev server.
- `// @needs build`: `verify-whats-new`, `verify-drive-sw` and
  `verify-pwa-offline`, which need a production build (`npm run build && npx
vite preview --port 4173`). The runner points these at `PREVIEW_URL`
  (default http://localhost:4173/), not at the dev server, where they hang.

A script whose server isn't up is skipped, naming the command that starts it.

Last checked 2026-12-23, on OCCT 8: the 17 scripts that had gone red after the
engine upgrade (two of them stale clicks, now fixed) pass, as do
`verify-screw`, `verify-drive-sw`, `verify-whats-new` and `verify-pwa-offline`.
The full suite wasn't re-run then.
Give a new script the line too if it needs either. Run a red script on the code
you started from before blaming your change.

Two habits that keep scripts from going stale:

- **Click world points with `op.clickWorld([x, y, z])`** (or `clickWorld(page, …)`)
  from `lib/harness.mjs`, not `worldToScreen` and a raw click. A new document keeps
  the last view and entering a sketch zooms in, so a point that was on screen
  when the script was written may not be now; `clickWorld` fits the view
  first, and throws naming the point if it's still off-screen, instead of
  clicking whatever is at the clamped position.
- **The test browser stays off the agent bridge.** An automated browser
  (`navigator.webdriver`) doesn't dial the MCP hub, so a run can't take the
  bridge from your own tab. `bridge-e2e.mjs` and `mcp-e2e.mjs` open the app
  with `?agent` to opt back in.

Two things to expect when you run it:

- **`verify-shell-loft` takes ~5 minutes on its own.** It re-lofts a cavity and
  then probes the walls; that is genuinely the work, not a hang. It is why the
  per-script timeout is 420s rather than something that merely looks generous.
- **A failure on a loaded machine is not evidence.** Re-run that one script
  alone before believing it (`node scripts/verify-<name>.mjs`). Measured here:
  one script timed out at 181s while other processes competed, and passed in
  106s on a quiet machine — same code, opposite verdict. A single script already
  keeps ~7 cores busy, which is also why the runner is strictly sequential.
- **On a Mac, run them under `caffeinate -ims`.** Otherwise it sleeps partway
  through a long run, and clicks time out.

When one does break, the usual cause is that the app moved and the script did
not — a selector for an element that has been renamed, relocated or deliberately
removed. Check what the app does now before assuming a regression: three of
these once asserted a viewport pick banner that `anyDialogOpen` had stopped
rendering while a dialog is open, and the dialog's own armed slot had taken over
the job.

## The other scripts

| Script                    | What it is                                                                                                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify-all.mjs`          | The runner behind `npm run verify`.                                                                                                                                          |
| `lib/harness.mjs`         | Shared scaffolding for the verify scripts.                                                                                                                                   |
| `diagnose.mjs`            | Loads the dev server headless and reports console errors, page errors and whether regen completed. First thing to reach for when the app is broken and you don't know where. |
| `bridge-e2e.mjs`          | Stands up the WebSocket hub and drives requests through the browser↔hub bridge.                                                                                              |
| `mcp-e2e.mjs`             | Acts as an MCP client end to end: spawns the stdio server, drives tools through a live tab.                                                                                  |
| `readme-shots.mjs`        | Regenerates the README hero PNGs in `docs/images/`.                                                                                                                          |
| `third-party-licenses.ts` | Build-time: generates `dist/third-party-licenses.txt`. Runs from `vite.config.ts`, not by hand.                                                                              |
| `tutorial/`               | Records the narrated "Getting started" video. Has its own deps — see `tutorial/record.mjs`.                                                                                  |
| `fixtures/`               | Saved `.openpoly.json` documents some scripts load.                                                                                                                          |
