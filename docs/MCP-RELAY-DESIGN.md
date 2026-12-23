# Hosted MCP endpoint (`openpoly.dev/mcp`): design

Status: built, 2026-12-23. Setup steps are in `functions/README.md`.

## As built

The user chose to go straight to OAuth (Phase 2), so there is no token to paste.
The rest of this document is the original design. Where the code differs:

- **No server key.** Access tokens are random and checked against a hash in the
  pairing's DO, not signed with HMAC. Every call reaches that DO anyway, so a
  signature saved nothing, and this way a disconnect takes effect at once and
  there is no secret to configure. A token carries its pairing id for routing.
- **Dynamic registration stores nothing:** the `client_id` is the registration,
  encoded.
- **The tab's secret goes in the WebSocket handshake** (as a subprotocol), not in
  its first message: the Function has to know which DO to use before any message.
  It's kept in localStorage, which tells the browser's other tabs by itself.
- **Refresh tokens don't expire**, because a connection lasts until it's
  disconnected. One is retired when its replacement is first used, so an agent
  that lost the answer can ask again. Replaying a retired one ends the grant, and so does a
  second replacement for one token coming into use later than the first.
- **The tab answers with finished MCP content**, so the relay knows nothing about
  individual tools. The size guard and image scaling are in the tab too
  (`relayTools.ts`). Every call has the same 120 s limit.
- **Tabs:** all stay connected and one drives. A newly opened tab takes over;
  others offer "Use this tab"; when the driver closes, the previous one resumes.
- **An agent can't carry on in another document unawares.** The relay remembers
  which document each agent last worked in, and sends its id with each call. If
  another is open (the user switched document or tab), the tab refuses the
  agent's changes until it has read something there.
- **Stop means stop:** cancelling a call, disconnecting its agent, or losing the
  tab's connection drops the calls the tab hasn't started. To tell conversations'
  calls apart, `initialize` hands out an `Mcp-Session-Id`; it's only a label. A
  2026-07-28 client cancels by dropping the HTTP request. The runtime doesn't
  tell a DO that (`request.signal` never fires there, whatever the flags), so an
  answer that takes over a second is streamed with leading spaces, and the
  stream is cancelled when the agent has gone.
- **App-link redirects** show their whole address on the consent page, and ones
  that open a browser are refused.
- **`report_issue`** files nothing over the relay: it points to the 🐞 dialog.
- **Any agent can connect.** Nothing in the code or the UI is specific to one.

Not done: a "newer version available" hint in results, progress notifications,
and directory listings.

## Summary

Anyone can add `https://openpoly.dev/mcp` as a custom connector in claude.ai,
Claude Desktop, Claude mobile or Claude Code, with no checkout, no Node and no
port 7373. Each tool call goes to a small relay on Cloudflare. The relay holds a
WebSocket from that user's open openpoly.dev tab, passes the call to the tab,
and returns the tab's answer. The model stays in the browser, as it does today.
The relay is a Worker with one Durable Object (DO) per pairing. It stores no
model data. Pairing needs no accounts. The first version uses a secret token
that the app generates and the user pastes into the connector's header field.
A later version adds OAuth with the consent screen inside the app, so the user
only pastes the URL.

**Free with what we have? Yes, at today's scale.** SQLite-backed Durable
Objects are on the Workers Free plan (key-value-backed ones are not). Our
earlier note that DOs need the $5 plan is out of date. The relay needs one new
free Worker beside the Pages project, plus a CI token permission. The free
daily budget covers about **150 modeling sessions of 300 tool calls a day**.
DO duration is the limit that runs out first. That budget is shared with share
links and Drive sync. Above it, Workers Paid ($5/month) covers roughly 1,000
sessions a day for about $25–30/month in total.

---

## 1. What we have today

```
LLM client ⟷ stdio ⟷ mcp-server (Node: MCP + WS hub on 127.0.0.1:7373) ⟷ WS ⟷ tab
```

- `mcp-server/src/tools.ts` builds one tool per `operationSchema` option and
  per `readQuerySchema` option (52 operations + 8 reads today). The
  descriptions are `OP_DESCRIPTIONS` / `READ_TOOLS` in that file. It also has
  `get_modeling_guide` (+ resource + prompt) and `report_issue`, which appends to
  a local JSONL file.
- `mcp-server/src/wsHub.ts`: the last tab to connect wins. There is a 20 s
  timeout per request. The token in `hello` is not checked.
- `src/agent/bridgeClient.ts` dials out, sends `hello`, and handles requests
  **one at a time**. It reconnects with backoff.
- `src/agent/useAgentBridge.ts` starts the bridge only on localhost / `*.local`.
  It never starts in a share-link viewer.
- `src/agent/protocol.ts` defines the wire format (`hello` / `request` /
  `result`, `PROTOCOL_VERSION = 1`).
- Pages Functions live in `functions/`. Their logic lives in `server/`. KV
  (`DRIVE_KV`) holds Drive tokens and share links. The Pages project uses
  direct upload with no `wrangler.toml`. CI runs `wrangler pages deploy
--branch <ref>`.

The pain points are the ones in the brief: a local install, a stale server on
7373 that looks like "no tab connected", and no way in from the Claude apps.

## 2. External facts this design relies on

Checked 2026-12-22. Sources are at the end.

| Fact                                 | Value                                                                                                                                                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers Free: requests               | 100,000/day per account. Pages Functions count toward this                                                                                                                                                                                                                            |
| Workers Free: CPU per HTTP request   | **10 ms**                                                                                                                                                                                                                                                                             |
| Workers Free: subrequests            | 50 per request                                                                                                                                                                                                                                                                        |
| DOs on Free                          | Yes, **SQLite backend only**                                                                                                                                                                                                                                                          |
| DO Free: requests                    | 100,000/day                                                                                                                                                                                                                                                                           |
| DO Free: duration                    | 13,000 GB-s/day (billed at 128 MB, so ≈ 29 h of active wall time)                                                                                                                                                                                                                     |
| DO Free: storage                     | 5 GB; 5 M rows read and 100 k rows written per day                                                                                                                                                                                                                                    |
| DO WebSocket billing                 | Connect = 1 request. Incoming messages bill at 20:1. Outgoing messages are free                                                                                                                                                                                                       |
| DO hibernation                       | Idle sockets stay open and cost no duration. Auto-responses (ping/pong) don't wake the DO                                                                                                                                                                                             |
| DO WebSocket message size (received) | 32 MiB                                                                                                                                                                                                                                                                                |
| DO CPU per request                   | 30 s by default                                                                                                                                                                                                                                                                       |
| Pages + DO                           | A Pages project **cannot define** a DO class. It can **bind** one defined in a separate Worker                                                                                                                                                                                        |
| KV Free                              | 100 k reads/day, **1,000 writes/day**                                                                                                                                                                                                                                                 |
| Workers Paid                         | $5/month minimum. Includes 1 M DO requests and 400 k GB-s a month, then $0.15 per million requests and $12.50 per million GB-s                                                                                                                                                        |
| MCP spec (2026-07-28)                | Streamable HTTP is a single POST endpoint. Protocol-level sessions and the GET stream are gone. Servers **MUST** validate `Origin`. Auth is optional. With OAuth: Protected Resource Metadata (RFC 9728) MUST, CIMD SHOULD, DCR MAY (deprecated), PKCE S256                           |
| Claude connectors                    | Auth types: none, **static request header** (custom connectors on every plan, Free included), OAuth via DCR or CIMD. Callback `https://claude.ai/api/mcp/auth_callback`. Claude Code uses a loopback redirect on any port. Claude follows auth spec versions 2025-03-26 to 2025-11-25 |
| Claude result limits                 | claude.ai / Desktop: **~150,000 characters** per tool result and **240 s** per tool call. Claude Code: 25,000 tokens (`MAX_MCP_OUTPUT_TOKENS`)                                                                                                                                        |
| Cloudflare MCP tooling               | `createMcpHandler` (Agents SDK) is stateless and needs no DO. `McpAgent` is marked deprecated. `workers-oauth-provider` keeps its state in KV                                                                                                                                         |

## 3. Architecture

```
Claude (claude.ai / Desktop / Code)
   │  POST https://openpoly.dev/mcp     Authorization: Bearer <token>
   ▼
Pages Function  functions/mcp.ts           ← auth, Origin check, rate limit; streams the body through
   │  env.RELAY.get(idFromName(sha256(token))).fetch(req)
   ▼
Durable Object  AgentRelay (Worker "open-poly-relay", SQLite class)
   │  ▲   runs the MCP JSON-RPC handling; holds one hibernatable WebSocket
   ▼  │
wss://openpoly.dev/api/agent/ws  ← the tab dials OUT (Pages Function upgrades and forwards to the same DO)
   │
openpoly.dev tab  (bridgeClient → commands.ts → result)
```

### Why this shape

- **The tab must dial out.** A browser can't be listened to. Today it dials
  localhost. It will dial its own origin instead.
- **A DO is the meeting point.** The MCP POST and the tab's socket arrive at
  different Worker invocations, maybe in different data centres. A DO named
  after the pairing is the one place both can reach. With the Hibernation API,
  an idle connected tab costs nothing.
- **Run the MCP protocol in the DO, not in the Function.** A free Function has
  10 ms of CPU. Building an `McpServer` with 60 zod tools on every request (the
  stateless `createMcpHandler` model) could go over that. The DO has 30 s. The
  Function only checks auth, hashes the token, and forwards the `Request`.
  Passing a streamed response through costs almost no CPU.
- **Pages Functions, not a Worker route.** The DO class has to live in a
  separate Worker, but the HTTP entry points can stay in `functions/` and
  reach the DO through a Pages DO binding. Then `openpoly.dev/mcp` works with
  no zone route to maintain. Every branch preview gets a working `/mcp` too,
  which a zone route on `openpoly.dev` can't give `*.pages.dev`. A route
  (`openpoly.dev/mcp*` to the Worker) would also work. Cloudflare says routes
  take precedence over custom domains on the same hostname. We don't need it.

### Alternatives considered

| Option                                                      | Verdict                                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tab long-polls** a Function for work (no DO; queue in KV) | KV allows 1,000 writes a day and is eventually consistent, so it can't carry a request queue. Polling every second burns about 86 k requests a day per open tab. No.                        |
| **Tab gets work over SSE** from a Function                  | A Function can't learn about a POST that landed in another isolate without shared state, which means a DO again. SSE also only goes one way, so results would need separate POSTs. No gain. |
| **Stateless `createMcpHandler` + DO only for the socket**   | Works, but puts MCP parsing in the 10 ms Function. Possible later on Workers Paid.                                                                                                          |
| **`McpAgent`**                                              | Deprecated, and it holds one DO per MCP session. We want one per _pairing_.                                                                                                                 |
| **Cloudflare Tunnel to the user's local server**            | Still needs a local install. Misses the point.                                                                                                                                              |

### Where the tool list comes from: the tab advertises it

Instead of the relay bundling `operations.ts`, **the tab sends its own tool
manifest** in `hello`: name, description and JSON Schema per tool, built with
zod 4's `z.toJSONSchema(…, { io: "input" })`. Measured today: about 34 KB of
schema for the 52 operations plus about 29 KB of descriptions. The DO serves
`tools/list` from it and keeps the last manifest in its SQLite, which holds
tool schemas, never user data. Then `tools/list` still answers while the tab
is closed.

Why: (a) the relay never has to be redeployed when an operation changes. (b) A
stale PWA tab advertises exactly the tools it can run, so we avoid "unknown op"
errors after a deploy. (c) Previews and prod can share one relay.

To make this work, move `OP_DESCRIPTIONS`, `READ_TOOLS`, `camelToSnake` and the
result mapping (screenshot and animate_mate to image content, `ok:false` to
`isError`) from `mcp-server/src/tools.ts` into a shared, isomorphic
`src/agent/mcpTools.ts`. The local server and the tab both import it, so the
two can't drift. `get_modeling_guide` comes from the tab too (bundle
`modeling-guide.md` with `?raw`), or the DO serves a copy bundled at deploy
time.

**Protocol versions.** Claude follows MCP revisions up to 2025-11-25, which
have `initialize` and optional `Mcp-Session-Id`. The 2026-07-28 revision
dropped both. Support both: answer `initialize`, mint no session ids, return
405 to GET/DELETE, and answer every request with plain JSON. A stateless server
is valid in both eras. The official TypeScript SDK's transport can run inside
the DO, or we can write by hand the dozen methods we need.

## 4. Pairing and auth

Open Poly has no accounts. The thing to identify is _this browser_, not a
person.

### Phase 1: an app-generated token in a request header (recommended first)

1. The user opens **Connect an agent** (a toolbar or menu dialog). The app
   generates a 256-bit random token `op_…` and keeps it in IndexedDB for this
   origin.
2. The dialog shows the URL `https://openpoly.dev/mcp` and the header
   `Authorization: Bearer op_…`, with copy buttons and per-client steps:
   - claude.ai / Desktop: Settings → Connectors → Add custom connector → URL,
     then the request-header field.
   - Claude Code: `claude mcp add --transport http open-poly https://openpoly.dev/mcp --header "Authorization: Bearer op_…"`.
3. The tab connects to `wss://openpoly.dev/api/agent/ws` and sends the token
   **in its first message**, not in the URL.
4. Both sides route to `idFromName(sha256(token))`. **The relay stores no
   mapping.** Possession of the token _is_ the pairing.
5. **Disconnect / Reset token** makes a new token. The old DO never sees a tab
   again, so every call on the old token says "not connected".

This meets Claude's guidance: the credential goes in a header, never in a
query string. Nothing is stored at rest. If some surface turns out to have no
header field, a fallback is a capability path (`/mcp/k/<token>`). It is worse
(URLs end up in logs), so use it only if testing shows we need it.

### Phase 2: OAuth with the consent screen in the app

The goal is that the user pastes only `https://openpoly.dev/mcp`:

- `/mcp` with no token returns `401` with
  `WWW-Authenticate: Bearer resource_metadata="https://openpoly.dev/.well-known/oauth-protected-resource"`.
  The metadata's `resource` must equal `https://openpoly.dev/mcp` exactly.
- Authorization server metadata (RFC 8414) offers: S256 PKCE, `iss` in the
  response, CIMD (`client_id_metadata_document_supported: true`, plus `none` in
  `token_endpoint_auth_methods_supported`), and a DCR `registration_endpoint`
  because Claude falls back to it.
- **The authorize endpoint is a page of the app** (`/agent/authorize`). It runs
  in the user's browser, on the same origin as their documents and pairing
  key. It shows "Let **Claude** (redirects to claude.ai) drive Open Poly in this
  browser?" with Allow / Deny. Allow binds the code to this browser's pairing
  key.
- Tokens: a short-lived access token signed with HMAC (contains the pairing
  hash, audience and expiry; checked in the Function with no storage). The
  refresh token rotates and lives in the pairing's DO SQLite. DCR client records
  can be stateless (a signed `client_id`) or live in one small registry DO.
  **Avoid KV for OAuth state**: 1,000 writes a day is the tightest free limit we
  have. That rules out `workers-oauth-provider` as-is, unless we take on its KV
  writes.
- Claude Code: accept loopback redirects on any port, for both `localhost`
  and `127.0.0.1`.

Phase 2 is the bigger piece. Most of the work is OAuth details that have to
pass Claude's client checks. It isn't needed to prove the relay.

### Threat model

| Threat                                                                                    | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Someone else drives your tab                                                              | They need the token (256-bit). Each pairing has one tab. The tab shows a constant **"● Agent connected"** badge and a Disconnect button. Every agent edit is an undoable step, so Cmd-Z works.                                                                                                                                                                                                                                                                                                     |
| Token leaks (screenshot, shared config, logs)                                             | Never in URLs. The Functions don't log headers. One-click Reset token. Phase 2 access tokens expire in an hour.                                                                                                                                                                                                                                                                                                                                                                                    |
| A malicious web page opens the relay WebSocket (cross-site WebSocket hijacking)           | Check `Origin` on the upgrade against `https://openpoly.dev` and `https://*.open-poly.pages.dev`. Even with a forged Origin, the page would still need the token, which only openpoly.dev's IndexedDB holds.                                                                                                                                                                                                                                                                                       |
| A malicious page POSTs to `/mcp` from a browser                                           | Spec rule: reject a present, foreign `Origin` with 403. Claude's servers send no Origin. A bearer header can't be sent cross-site without CORS, and we grant none.                                                                                                                                                                                                                                                                                                                                 |
| CSRF on the Phase 2 consent page                                                          | The Allow button posts with a same-origin check plus `state`/PKCE. Show the redirect host clearly. Accept only registered redirect URIs.                                                                                                                                                                                                                                                                                                                                                           |
| Prompt injection inside a document (e.g. a feature named "ignore previous instructions…") | This is the same risk as local MCP. The agent can't do anything a user can't undo. There is no `deleteDocument` operation. Leave it as is. Note it in the guide.                                                                                                                                                                                                                                                                                                                                   |
| Abuse and cost (someone floods `/mcp`)                                                    | A Cloudflare rate-limiting rule on `/mcp` and `/api/agent/ws` by IP (check that the zone's plan includes a rule; not verified here). In the DO, a cap such as 10 calls a second per pairing. Bad tokens fail in the Function before reaching a DO. Note: every random token maps to _some_ DO, so the Function returns "no tab" for pairings that never had a tab. That costs one DO request each. Phase 1 can't avoid it, because the relay keeps no list of valid tokens. The IP rule bounds it. |
| `report_issue` used as a spam channel to GitHub                                           | The hosted version files nothing by default. It tells the agent to suggest the in-app 🐞 dialog to the user. Open question below.                                                                                                                                                                                                                                                                                                                                                                  |

## 5. Privacy

- **Stored at rest:** nothing from the model. The DO keeps only the tool
  manifest and, in Phase 2, hashed refresh tokens. No payloads, and no logging
  of bodies. Workers observability is either left off for the relay or limited
  to status and timing.
- **Passes through Cloudflare (in memory, in transit):** tool arguments,
  document JSON, scene summaries, and screenshots as base64 PNG. Cloudflare
  already serves the whole site and the share links, so it's no new party.
  **Anthropic** (or whichever agent provider the user picks) receives the same
  data, by the user's choice and under that provider's terms.
- **`/privacy` needs a new section, "Connecting an AI agent (optional)"**:
  off until you connect. While it's on, Open Poly's server passes the agent's
  requests to your open tab, and your tab's answers back. Those include your
  open document's contents and pictures of the viewport. The server doesn't keep
  them. The agent's provider receives them under its own terms. Disconnect or
  reset at any time. The current summary line ("Your documents ... are not sent
  to Open Poly") needs a qualifier, as the share-links section already has.

## 6. Large payloads

| Payload                            | Typical size       | Relay limits     | Claude limit                                                                  |
| ---------------------------------- | ------------------ | ---------------- | ----------------------------------------------------------------------------- |
| Op results                         | < 5 KB             | fine             | fine                                                                          |
| `get_document`                     | ~90 KB+            | fine (32 MiB WS) | under ~150 k characters on claude.ai, but large for Claude Code (25 k tokens) |
| `get_scene_summary` (big assembly) | **300 KB+**        | fine             | **over** claude.ai's ~150 k characters                                        |
| `screenshot`                       | 100 KB–1 MB base64 | fine             | unclear how images count toward the cap                                       |
| `animate_mate`                     | up to 8 PNGs       | fine             | heavy                                                                         |

The relay copes with all of these. Claude is the limit. Steps:

1. **Size guard in the DO**: if a text result would go over ~140 k characters,
   don't silently truncate the JSON. Return `isError` with "result too large
   (N chars): ask for a narrower read". Then add narrowing parameters to the
   reads (`get_scene_summary { bodies?: string[], sections?: … }`). Local Claude
   Code users benefit too.
2. **Screenshots**: render at about 1024 px on the long side when the request
   comes through the relay. Use a JPEG option for shaded views. Keep PNG for
   line work.
3. **Timeouts**: the hub's 20 s default becomes about 60 s in the DO, and
   120 s for `import_step` / `animate_mate` / `check_interference`. All stay
   under Claude's 240 s. A heavy regen (a module-3 worm wheel takes ~5 s) fits
   easily.

## 7. The tab side

- **Off by default.** `isLocalDeployment()` stays as the local default. On
  openpoly.dev the bridge starts only after the user clicks **Connect an
  agent**. That choice persists for this browser (IndexedDB) until Disconnect,
  so a reload reconnects. Never in a share viewer (`READ_ONLY`).
- **Same `BridgeClient`**, with `url = wss://<origin>/api/agent/ws`, the token
  in `hello`, and the manifest added. Add an app-level ping every ~50 s. The DO
  answers it with `setWebSocketAutoResponse`, which keeps the socket alive
  through proxies at no duration cost.
- **Indicator**: keep the existing badge. Add the client's name once known (from
  `initialize`'s `clientInfo`, e.g. "● Claude connected"). Clicking it opens the
  dialog (Disconnect, Reset token, last activity).
- **Several tabs in one browser** share the token. The DO keeps **one driver
  socket**: a new `hello` takes over, and the old tab gets `superseded` and
  shows "Agent moved to another tab — [Use this tab]". A BroadcastChannel keeps
  the tabs' badges consistent. Which document is open is whatever the driver
  tab shows. `open_document` still works across documents.
- **Tab closed or reloaded mid-call**: the DO fails the pending call with
  "the Open Poly tab closed while running `add_extrude`; it may or may not have
  applied — call get_scene_summary before retrying". Calls with no tab say:
  "open openpoly.dev in your browser and click Connect an agent".
- **Stale tab after a deploy**: `hello` carries the build id. Since the tab
  advertises its own tools, a stale tab is self-consistent. The DO can still add
  "a newer Open Poly is available; reload the tab" to results.
- **Busy tab / phone**: one request at a time, as today. A tab in a background
  window still runs. A mobile browser that suspends the tab drops the socket,
  and calls fail cleanly with "no tab".

## 8. Keeping the local stdio server

It stays as the development path, unchanged for users. `.mcp.json` and
`npx tsx mcp-server/src/index.ts` work as before. The refactor moves the shared
tool metadata into `src/agent/mcpTools.ts`. The local server keeps zod
registration, so its schemas come from the same source. On localhost the tab
still dials `ws://127.0.0.1:7373`. If the user has _also_ connected the hosted
relay, the hosted connection wins and the badge says which one is active. Worth
doing while we're here: make the local hub report "port 7373 held by pid N"
instead of "no tab" (the known stale-server trap).

## 9. Cost

### Assumptions for one modeling session

300 tool calls at ~2 s average wall time each (ops wait for regen, reads are
fast), plus ~10 protocol requests and one WebSocket connect.

| Meter                                      | Per session  | Free daily limit                                | Sessions/day |
| ------------------------------------------ | ------------ | ----------------------------------------------- | ------------ |
| Workers/Functions requests                 | ~310         | 100,000 (**shared** with share links and Drive) | ~320         |
| DO requests (incl. results at 20:1, pings) | ~330         | 100,000                                         | ~300         |
| DO duration (128 MB × 600 s)               | ~75 GB-s     | 13,000 GB-s                                     | **~170**     |
| DO rows written                            | ~0 (Phase 1) | 100,000                                         | n/a          |
| KV                                         | 0            | —                                               | n/a          |

An idle tab that's connected costs about 3–4 DO requests an hour (pings at
20:1) and no duration.

**So the free tier covers about 150 heavy sessions a day**, less whatever share
links and Drive already use. For one maintainer plus early users that is far
more than enough. What happens over the limit: on Free, requests fail until
00:00 UTC. The app degrades to "agent unavailable", and the rest of the site is
static and keeps working. Share-link views, though, are Functions too, and
they would fail alongside.

### When it costs money

Workers Paid at $5/month lifts the request caps and adds monthly allowances.
At 1,000 sessions a day (30 k a month): ~9.9 M DO requests cost ≈ $1.30
beyond the included amount, and ~2.25 M GB-s cost ≈ $23 beyond the included
amount. Function requests (~9.3 M) fit inside the plan's included 10 M. **About
$30/month at 1,000 sessions a day.** Duration is the real driver: the DO is
"active" while it waits for the tab. To bring it down, the tab should answer
quickly, and the agent should avoid needless screenshots.

### Setup changes (no cost)

- A new Worker `open-poly-relay` (`relay/wrangler.toml`, SQLite DO class with
  a `new_sqlite_classes` migration), deployed by a new CI step. The CI token
  (today "Cloudflare Pages: Edit") also needs **Workers Scripts: Edit**. The
  user has to set that in the dashboard.
- A DO binding on the Pages project (dashboard → Settings → Bindings), for
  both Production and Preview.
- One rate-limiting rule.

## 10. Phased plan

| Phase                       | What                                                                                                                                                                                                                                                                                                                                                                                                 | Size     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **0. Refactor**             | Move tool metadata into `src/agent/mcpTools.ts`. Tab builds its manifest with `z.toJSONSchema`. Local server unchanged in behaviour. Unit test that the manifest matches the local server's `tools/list`.                                                                                                                                                                                            | ½ day    |
| **1. Relay MVP (token)**    | `relay/` Worker + `AgentRelay` DO (hibernating socket, single driver, pending-call map, timeouts, size guard). `functions/mcp.ts` + `functions/api/agent/ws.ts`. "Connect an agent" dialog and badge. Origin checks, rate limit. Test with Claude Code (header) and claude.ai (custom connector + header) on a branch preview. A headless e2e like `scripts/mcp-e2e.mjs` but against `wrangler dev`. | 2–3 days |
| **1b. Payload fit**         | Narrower `get_scene_summary`, relay-sized screenshots, longer timeouts for heavy reads.                                                                                                                                                                                                                                                                                                              | ½–1 day  |
| **1c. Privacy + docs**      | `/privacy` section, README section, what's-new entry.                                                                                                                                                                                                                                                                                                                                                | ½ day    |
| **2. OAuth in-app consent** | PRM + AS metadata, CIMD + DCR, `/agent/authorize` page, HMAC access tokens, rotating refresh in DO SQLite, loopback redirects. Keep the token header as an alternative.                                                                                                                                                                                                                              | 2–3 days |
| **3. Nice to have**         | Progress notifications for long ops. Listing in the Claude directory (needs OAuth and review). Per-document "allow agent" toggle.                                                                                                                                                                                                                                                                    | later    |

## 11. Open questions for the user

1. **Is pasting a token into the connector's header field acceptable for
   v1?** Or is "paste only the URL" (OAuth, Phase 2) a requirement before
   shipping?
2. **Previews:** should branch previews share the production relay (simplest,
   works because the tab brings its tools), or get a separate relay Worker?
3. **Hosted `report_issue`:** turn it off (point to the 🐞 dialog), file
   GitHub issues through `/api/report` with a rate limit, or keep it local-only?
4. **Persistence:** should "Connect an agent" stay on across reloads and
   restarts in that browser until Disconnect (proposed), or last only for the
   tab?
5. **Several tabs:** is "newest tab takes over, others offer Use this tab"
   right, or should the agent be able to list tabs and pick one?
6. **CI token:** OK to add Workers Scripts: Edit to the Cloudflare token (you
   change it in the dashboard)?
7. **Workers Paid:** happy to stay on Free and accept a hard daily cap shared
   with share links? Or switch to $5/month once the endpoint is public, so a
   busy day doesn't take share links down with it?

## 12. Risks

- **Free tier shared with share links.** A viral share link and heavy agent use
  draw on the same 100 k Function requests. Mitigation: the rate-limit rule,
  and moving to Workers Paid when it's public.
- **Claude's result cap (~150 k characters)** breaks big-assembly summaries
  over the relay until reads can be narrowed (Phase 1b). The same problem
  exists in Claude Code today.
- **Client behaviour moves fast.** The MCP revision of 2026-07-28 changed
  transports and auth registration. Claude's docs list auth spec support only
  up to 2025-11-25. Supporting both eras (stateless, no sessions) hedges this.
  Retest connectors on every SDK bump.
- **Image size accounting is undocumented.** Screenshots may count against the
  cap. Downscale and offer JPEG.
- **Mobile and background tabs.** Suspended tabs drop the socket. The agent sees
  "no tab", which is clear but limiting.
- **Pages ↔ DO binding** is configured in the dashboard, not in the repo, so
  it's easy to forget on a new environment. Document it in `functions/README.md`
  next to Drive's setup.
- **A token in someone's Claude account drives their open tab.** That is the
  point, but the always-visible badge and the one-click reset are essential, not
  polish.

## Sources (accessed 2026-12-22)

- Cloudflare, _Durable Objects pricing_ (modified 2026-12-11): https://developers.cloudflare.com/durable-objects/platform/pricing/
- Cloudflare, _Durable Objects limits_: https://developers.cloudflare.com/durable-objects/platform/limits/
- Cloudflare, _Workers limits_: https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare, _KV limits_: https://developers.cloudflare.com/kv/platform/limits/
- Cloudflare, _Pages Functions bindings_ (DOs must come from a separate Worker): https://developers.cloudflare.com/pages/functions/bindings/
- Cloudflare, _Use WebSockets (Hibernation)_: https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- Cloudflare, _Routes_ (routes take precedence over custom domains): https://developers.cloudflare.com/workers/configuration/routing/routes/
- Cloudflare, _Build a remote MCP server_ (modified 2026-12-01; `createMcpHandler`, `McpAgent` deprecated): https://developers.cloudflare.com/agents/guides/remote-mcp-server/
- MCP spec 2026-07-28, _Authorization_: https://modelcontextprotocol.io/specification/latest/basic/authorization
- MCP spec 2026-07-28, _Streamable HTTP_: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- Anthropic, _Authentication for connectors_: https://claude.com/docs/connectors/building/authentication
- Anthropic, _Build an MCP server for Claude_ (size and timeout limits): https://claude.com/docs/connectors/building
