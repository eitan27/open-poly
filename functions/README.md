# Cloudflare Pages Functions

Server-side endpoints deployed alongside the static site. Wrangler bundles
this directory with esbuild at deploy time; `npm run typecheck` checks it
(and `server/`, which holds the logic these files adapt) with the app.

## `api/report.ts` — in-app bug report → GitHub issue

Backs the app's "Report a bug" flow: the client POSTs a description (plus
optionally the current document and a screenshot) to `/api/report`, and
this function files it as a GitHub issue on `eitan27/open-poly` using a
server-side token that's never exposed to the browser.

### Required

| Env var               | Purpose                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_ISSUES_TOKEN` | GitHub token with `issues:write` on this repo. Without it the endpoint returns `500` and the feature is effectively disabled. |

Set it with:

```bash
npx wrangler pages secret put GITHUB_ISSUES_TOKEN --project-name open-poly
```

### Optional

| Env var            | Purpose                                                                                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TURNSTILE_SECRET` | Enables Cloudflare Turnstile verification on submitted reports (spam protection). Omit to skip verification entirely.                                                              |
| `REPORTS`          | An R2 bucket binding. When set together with `PUBLIC_R2_BASE`, attached documents/screenshots are uploaded to R2 and linked from the issue instead of inlined into the issue body. |
| `PUBLIC_R2_BASE`   | Public base URL for the `REPORTS` bucket (e.g. a custom domain or `r2.dev` URL), used to build the links above.                                                                    |

Without `REPORTS`/`PUBLIC_R2_BASE`, documents are inlined directly into the
issue body (up to ~55 KB) and screenshots are dropped.

### Local development

Wrangler reads secrets/bindings from `.dev.vars` and `wrangler.toml` for
local runs (`.dev.vars` is gitignored — never commit real tokens there).
Without `GITHUB_ISSUES_TOKEN` set, the endpoint responds `500` and the rest
of the app works normally; the "Report a bug" dialog is the only thing
that needs it.

## `api/drive/[[path]].ts` — Google Drive sync token broker

Backs "sync your documents with Google Drive". The logic is in
`server/drive/broker.ts`; the app side is `src/sync/`. The browser talks to
Drive directly — this endpoint only holds each user's Google **refresh token**
(encrypted, in KV) and trades an httpOnly session cookie for one-hour access
tokens, so a user consents once per browser instead of once an hour. Document
contents never pass through it.

Scope is `drive.file` only: Open Poly sees just the files it created, and the
scope is non-sensitive, so no Google security assessment and no user cap.

| Route                | Purpose                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `GET  config`        | `{ enabled, mode, apiBase, connected, email, sharing }` — the app hides Drive when disabled |
| `GET  auth/start`    | redirect to Google's consent screen (popup, or full page if blocked)                        |
| `GET  auth/callback` | code exchange → session cookie → tells the app over a BroadcastChannel                      |
| `POST token`         | access token for the session (`x-openpoly: 1` header required)                              |
| `POST disconnect`    | forget this browser; `{ "revoke": true }` also revokes at Google                            |
| `POST share/create`  | `{ fileId }` → `{ id }`: a public read-only link for one of the user's share bundles        |
| `POST share/delete`  | `{ id }`: stop a link this user made                                                        |

The share routes live under `/api/drive` because the session cookie is scoped to it.

### Configuration

| Env var                 | Purpose                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `DRIVE_MODE`            | `google` (production), `mock` (local fake Google — see below). Unset = Drive sync disabled.     |
| `DRIVE_KV`              | KV namespace binding: sealed refresh tokens (`user:<sub>`) and hashed sessions (`sess:<hash>`). |
| `GOOGLE_CLIENT_ID`      | OAuth client (type "Web application").                                                          |
| `GOOGLE_CLIENT_SECRET`  | Its secret. **Secret.**                                                                         |
| `DRIVE_TOKEN_KEY`       | 32 random bytes, base64 — seals refresh tokens at rest. **Secret.** `openssl rand -base64 32`   |
| `DRIVE_TRUST_FORWARDED` | `1` only behind the local Vite proxy. Never in production.                                      |
| `GOOGLE_API_KEY`        | Enables share links (below). Unset in google mode = no Share button.                            |

Google mode is enabled only when all of `DRIVE_KV`, the client id/secret and the
key are present.

Google Cloud console, once:

1. Enable the **Google Drive API** for the project.
2. OAuth consent screen: app name, support email, homepage, privacy policy
   (`/privacy`) and terms of use (`/terms`) URLs, authorized domain `openpoly.dev`; scopes `openid`, `email`,
   `.../auth/drive.file`. **Publish to Production** — in Testing, refresh
   tokens expire after 7 days and only listed test users can sign in.
3. Credentials → OAuth client ID → Web application. Authorized redirect URIs:
   `https://openpoly.dev/api/drive/auth/callback`,
   `https://drive-test.open-poly.pages.dev/api/drive/auth/callback` for
   previews (below), and `http://localhost:5173/api/drive/auth/callback` for
   local testing.

Cloudflare, once:

```bash
npx wrangler kv namespace create DRIVE_KV      # then bind it to the Pages project as DRIVE_KV
npx wrangler pages secret put GOOGLE_CLIENT_SECRET --project-name open-poly
npx wrangler pages secret put DRIVE_TOKEN_KEY --project-name open-poly
# and plain vars DRIVE_MODE=google, GOOGLE_CLIENT_ID=… in the dashboard
```

### Testing real Drive on a preview: drive-test.open-poly.pages.dev

Google signs users back in only at registered addresses, and each branch's
preview (`<branch>.open-poly.pages.dev`) has its own, so real sign-in fails
there with `redirect_uri_mismatch`. One fixed preview is registered instead:
**https://drive-test.open-poly.pages.dev**. CI deploys a branch there too
(`.github/workflows/ci.yml`) when:

- the commit you push has `[drive-test]` in its message, or
- you run it by hand: GitHub → Actions → CI → Run workflow, pick the branch,
  leave "Also deploy to drive-test" ticked. (The button appears once this
  workflow is on `main`.)

It stays on the last branch put there (the run's summary names it) until that
branch is deleted: `preview-cleanup.yml` then deletes drive-test's deployments
too, so the address stops resolving rather than showing an older branch. It uses the
Preview environment's variables, like every branch preview. Never main.

### Local development — no Google account needed

```bash
npm run dev:api   # this directory on :8788, DRIVE_MODE=mock, local KV
npm run dev       # the app on :5173, proxying /api to :8788
```

Mock mode adds a fake Google: `auth/start` leads to a local consent page
(pick any email, untick Drive to test a refused scope, or Cancel), and
`/api/mock-drive/*` is a fake Drive API with Google's paths (it answers only in
mock mode). Test hooks, mock mode only:

- `POST /api/drive/mock/revoke?email=…` — "the user removed Open Poly from
  their Google account" (the next token request answers `reauth`).
- `POST /api/mock-drive/__fail?email=…&status=429&count=3` — fail the next
  N Drive calls, to exercise backoff.

State persists in `.wrangler/state`; use a new email for a clean Drive.
`node scripts/verify-drive-sync.mjs` runs the whole flow across two simulated
devices. Unit tests: `server/drive/*.test.ts`, `src/sync/*.test.ts`.

### Local development against real Google

Put the secrets in `.dev.vars` (gitignored):

```
GOOGLE_CLIENT_ID=…
GOOGLE_CLIENT_SECRET=…
DRIVE_TOKEN_KEY=…
```

then `npm run dev:api:google` with `npm run dev` on port 5173 (the registered
localhost redirect URI).

## `mcp.ts`, `api/agent/`, `.well-known/` — connecting AI agents

`https://openpoly.dev/mcp` is a remote MCP server any agent can add. The user
gives the agent that address and nothing else; OAuth does the rest, with the
consent page (`/agent/authorize`) part of the app. Design: "Agent" in
`docs/PLAN.md`. The logic is in `server/agent/`: `http.ts` (these
Functions), `clients.ts` (who's asking), `relay.ts` (one browser's tabs, agents
and tokens) and `mcp.ts` (the protocol). `relay/` wraps `relay.ts` as a Durable
Object in a Worker of its own, `open-poly-relay`, because a Pages project can't
define one. The app side is `src/agent/` and `src/ui/AgentDialog.tsx`.

| Route                                             | Purpose                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| `POST /mcp`                                       | the MCP endpoint; 401 with a pointer to the metadata if no token |
| `/.well-known/oauth-*`                            | OAuth discovery                                                  |
| `POST api/agent/register`, `token`, `revoke`      | the OAuth endpoints agents call                                  |
| `POST api/agent/request`, `approve`, `disconnect` | for the app's own pages                                          |
| `GET api/agent/ws`                                | the WebSocket the app's tab dials                                |

### Configuration, once

There are no secrets. Without the `RELAY` binding it's all off, and the app
hides the button. To switch it off later, delete the binding and deploy again:
open tabs with an agent are told, and stop trying until they're reloaded.
Pairings are kept, so agents work again once the binding is back.

1. **Let CI deploy the Worker:** Cloudflare dashboard → My Profile → API Tokens
   → the token CI uses → add **Account · Workers Scripts · Edit**. (A Workers
   role limited to editing isn't enough: the first deploy creates the Worker.)
2. **Deploy it:** happens on every push to `main`. To do it from a branch:
   GitHub → Actions → CI → Run workflow, tick "Deploy the agent relay". (Or, from
   a checkout: `npx wrangler deploy --config relay/wrangler.toml`.)
3. **Bind it:** Workers & Pages → open-poly → Settings → Bindings → Add →
   Durable Object namespace: name `RELAY`, namespace `open-poly-relay` /
   `AgentRelay`. Do it for Production and for Preview: previews share the one
   relay. It takes effect on the next deployment.
4. **Limit abuse:** openpoly.dev → Security → WAF → Rate limiting rules: by IP,
   on `/mcp` and `/api/agent/*`, about 100 requests in 10 seconds. (The free
   plan has one such rule, so put both paths in it.) Hosted agents
   call from shared addresses, so don't go much lower. The relay also limits
   each browser's agents to 10 requests a second.

### Local development

```bash
npm run dev:relay   # the Worker on :8790
npm run dev:api     # these Functions on :8788
npm run dev         # the app on :5173, proxying /mcp, /.well-known and /api
```

An agent on your computer can then add `http://localhost:5173/mcp`.
`node scripts/verify-agent-relay.mjs` runs the whole flow with a real MCP
client. Unit tests: `server/agent/agent.test.ts`, `src/agent/mcpTools.test.ts`.

## `api/view/[id].ts` — public read-only share links

`GET /api/view/<id>` returns a share link's bundle (the shared document, plus an
assembly's part documents) with no login. The logic is in `server/share/`; the
app side is `src/share/`. Design notes and open follow-ups are in
`docs/SHARING-PLAN.md`.

The bundle is a file in the owner's Drive with an `anyone`/`reader`
permission, which `share/create` grants after reading the file as that user.
KV maps the random link id to the Drive file (`share:<id>`, `sharefile:<fileId>`),
so the link never carries a Drive file id (from which Drive would reveal the
owner). This endpoint reads the public file with `GOOGLE_API_KEY` and returns
only its bytes, with `Cache-Control: public, max-age=60` and a Cache API copy
for 60 s. `share/create` and `share/delete` evict that colo's copy.

`GOOGLE_API_KEY`: Google Cloud console → Credentials → Create API key. Restrict
it to the **Google Drive API** with no application restriction: it's used
server-side only and never sent to a browser. Then:

```bash
npx wrangler pages secret put GOOGLE_API_KEY --project-name open-poly
```

Mock mode needs no key: the mock Drive serves public files to key reads.
`node scripts/verify-share-links.mjs` runs the whole flow (with both dev
servers up). Unit tests: `server/share/share.test.ts`, `src/share/bundle.test.ts`.

Every view runs this Function (Pages has no cache in front of Functions), so
views count against the account's daily Functions limit, shared with Drive
sync. See the plan for the free-tier numbers and mitigations.

## `view/[id].ts` and `api/preview/[id].ts` — link preview cards

Link previewers (iMessage, Slack, X, Discord…) read a page's HTML and never run
its scripts, so `GET /view/<id>` is a Function too: it serves the app's
`index.html` (through `env.ASSETS`) with the site-wide title, description and
`og:`/`twitter:` tags swapped for the link's own — the document's name, "a 3D
part" or "a 3D assembly of N parts", and its picture. It also puts the bundle
inline (`<script id="openpoly-share">`), which the viewer reads instead of
calling `/api/view`, so a view is still one Function run. A dead link still
gets the app, with a plain card. Logic and tests: `server/share/page.ts`,
`page.test.ts`.

`GET /api/preview/<id>.jpg` serves the picture saved in the bundle (a 1200×630 JPEG of
the model alone, from the owner's viewing angle, framed tightly on it). `robots.txt` allows it, and
doesn't disallow `/view/`: X skips a card whose page or picture is disallowed,
and `noindex` already keeps links out of search results.

**Pictures on or off:** `SHARE_PREVIEW_THUMBNAIL` in
`src/share/previewConfig.ts`. Off, the app saves no picture and every card
shows the stock `/og.png` (cards still name the document).

Locally, `npm run dev` serves `/view/*` from Vite, so the card isn't there (the
viewer falls back to `/api/view`). To see it, build and serve the build:
`npx vite build && npx wrangler pages dev dist --port 8789 --kv DRIVE_KV --binding DRIVE_MODE=mock`.
