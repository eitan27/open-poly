// One browser's meeting point with its agents (docs/PLAN.md, "Agent"): the
// logic of the relay's Durable Object, kept free of Workers APIs so it can be
// unit-tested. relay/src/index.ts wraps it.
//
// There is one per pairing, named after the SHA-256 of the pairing secret that
// only the browser holds. It keeps the browser's tabs' WebSockets, the agents
// it approved, their tokens (hashed), and the ids of the documents each last
// worked in. It never stores anything from a model: calls and results pass
// through memory only.
//
// The Pages Functions in front of it (http.ts) are its only callers, and have
// already matched the secret, or the pairing id inside a token, to this object.
import { randomToken, sha256Hex } from "../drive/crypto";
import {
  CLOSE_UNPAIRED,
  type AgentInfo,
  type Manifest,
  type RelayToTab,
  type TabToRelay,
  type ToolOutcome,
} from "../../src/agent/relayProtocol";
import { cleanName } from "./clients";
import { handleMcp, rpcError, type CallId } from "./mcp";
import { accessToken, authCode, refreshToken } from "./tokens";

/** The synchronous key-value API of a SQLite-backed Durable Object. */
export interface RelayStore {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): void;
  list<T>(prefix: string): [string, T][];
}

/** A tab's socket. Its attachment survives the object's hibernation. */
export interface RelaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface RelayHost {
  store: RelayStore;
  sockets(): RelaySocket[];
  /** Wake `alarm()` at this time. */
  setAlarm(at: number): void;
  /** Forget everything stored, alarm included. */
  wipe(): void;
  now?: () => number;
}

interface Attachment {
  tabId: string;
  /** When it last took the agent; 0 = only standing by. The open tab with the
   *  latest drives, so when it closes the one before it takes back over. */
  claimedAt: number;
}

export interface Approval {
  clientId: string;
  name: string;
  via: string;
  redirectUri: string;
  challenge: string;
  resource: string;
}
interface CodeRecord extends Approval {
  exp: number;
}
interface GrantRecord extends AgentInfo {
  clientId: string;
  resource: string;
}
/** A call the tab hasn't answered. */
interface Pending {
  socket: RelaySocket;
  tool: string;
  grantId: string;
  call: CallId;
  done: (outcome: ToolOutcome) => void;
}
/** The document a conversation last worked in, and since when. */
interface PlaceRecord {
  id: string;
  at: number;
}
interface TokenRecord {
  kind: "access" | "refresh";
  grantId: string;
  createdAt: number;
  /** Access tokens only. */
  exp?: number;
  /** The refresh token it replaced, until its pair is first used. */
  parent?: string;
  /** Shared by the access and refresh token issued together. */
  pair: string;
  /** A refresh token whose replacement is in use. */
  retiredAt?: number;
}

export const CODE_TTL = 5 * 60_000;
export const ACCESS_TTL = 60 * 60_000;
/** A retired refresh token still works this long: two surfaces of one agent
 *  can refresh at the same moment. */
const RETIRED_GRACE = 60_000;
/** How long a retired token is remembered, to notice it being replayed. */
const RETIRED_KEEP = 30 * 24 * 60 * 60_000;
/** An approval nobody completes is forgotten after this. */
const UNFINISHED_TTL = 10 * 60_000;
/** Every client allows more than this for a tool call, or sets its own limit. */
export const CALL_TIMEOUT = 120_000;
/** Conversations per agent whose document is remembered; the oldest go first. */
export const MAX_PLACES = 50;
const RATE_PER_SECOND = 10;
const RATE_BURST = 30;

const errorResult = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const failed = (text: string): ToolOutcome => ({ result: errorResult(text) });
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class Relay {
  private pending = new Map<string, Pending>();
  private tokens = RATE_BURST;
  private refilledAt = 0;
  private cachedManifest: Manifest | undefined;

  constructor(private host: RelayHost) {}

  private now(): number {
    return (this.host.now ?? Date.now)();
  }

  // --- what the Functions call -------------------------------------------------

  /** The user allowed an agent: returns the authorization code for it.
   *  `pairing` is this object's own id, the first part of all it issues. */
  async approve(pairing: string, approval: Approval, manifest: Manifest): Promise<string> {
    const { store } = this.host;
    const code = randomToken();
    store.put(`code:${await sha256Hex(code)}`, { ...approval, exp: this.now() + CODE_TTL } satisfies CodeRecord);
    // So the agent can list the tools straight away, before a tab connects.
    this.saveManifest(manifest);
    this.host.setAlarm(this.now() + UNFINISHED_TTL);
    return authCode(pairing, code);
  }

  /** The OAuth token endpoint, for both grant types. */
  async token(pairing: string, p: Record<string, string>): Promise<Response> {
    const { store } = this.host;
    const invalid = (why: string) => json(400, { error: "invalid_grant", error_description: why });
    const now = this.now();
    if (p.grant_type === "authorization_code") {
      const key = `code:${await sha256Hex(p.secret)}`;
      const code = store.get<CodeRecord>(key);
      if (!code) return invalid("the code is unknown or was already used");
      store.delete(key);
      if (code.exp < now) return invalid("the code has expired");
      if (code.clientId !== p.client_id) return invalid("the code belongs to another client");
      if (code.redirectUri !== p.redirect_uri) return invalid("redirect_uri doesn't match");
      if (p.resource && code.resource !== p.resource) return invalid("resource doesn't match");
      if (code.challenge !== p.challenge) return invalid("code_verifier doesn't match");
      const grant: GrantRecord = {
        id: randomToken(9),
        name: code.name,
        via: code.via,
        connectedAt: now,
        clientId: code.clientId,
        resource: code.resource,
      };
      store.put(`grant:${grant.id}`, grant);
      this.broadcast();
      return this.issue(pairing, grant);
    }

    const hash = await sha256Hex(p.secret);
    const old = store.get<TokenRecord>(`token:${hash}`);
    const grant = old?.kind === "refresh" ? store.get<GrantRecord>(`grant:${old.grantId}`) : undefined;
    if (!old || !grant) return invalid("the refresh token is unknown or was revoked");
    if (grant.clientId !== p.client_id) return invalid("the refresh token belongs to another client");
    if (p.resource && grant.resource !== p.resource) return invalid("resource doesn't match");
    if (old.retiredAt !== undefined && now - old.retiredAt > RETIRED_GRACE) {
      // Its replacement is in use, so somebody has a copy: end the grant.
      this.removeGrants(grant.id);
      return invalid("the refresh token was already used");
    }
    if (!this.inUse(old)) return invalid("the refresh token was already used");
    return this.issue(pairing, grant, hash);
  }

  /** RFC 7009: an agent gives up its access. */
  async revokeToken(secret: string): Promise<void> {
    const token = this.host.store.get<TokenRecord>(`token:${await sha256Hex(secret)}`);
    if (token) this.removeGrants(token.grantId);
  }

  /** The user disconnected one agent, or (no id) all of them. */
  disconnect(grantId?: string): void {
    this.removeGrants(grantId);
  }

  agents(): AgentInfo[] {
    return this.grants().map(({ id, name, via, connectedAt }) => ({ id, name, via, connectedAt }));
  }

  /** One MCP request. 401 = the token is no good; the caller adds the
   *  WWW-Authenticate challenge. */
  async mcp(secret: string, resource: string, headers: Headers, body: () => Promise<string | null>): Promise<Response> {
    const { store } = this.host;
    const hash = await sha256Hex(secret);
    const token = store.get<TokenRecord>(`token:${hash}`);
    const grant = token?.kind === "access" ? store.get<GrantRecord>(`grant:${token.grantId}`) : undefined;
    if (!token || !grant || (token.exp ?? 0) < this.now() || grant.resource !== resource) {
      return json(401, { error: "invalid_token" });
    }
    if (!this.inUse(token)) return json(401, { error: "invalid_token" });
    if (!this.takeRate()) {
      const res = rpcError(429, null, -32000, "Too many requests: slow down.");
      res.headers.set("retry-after", "1");
      return res;
    }
    const text = await body();
    if (text === null) return json(413, { error: "too_large" });
    // It may have been disconnected while the body came in.
    if (!store.get(`grant:${grant.id}`)) return json(401, { error: "invalid_token" });
    return handleMcp(headers, text, {
      manifest: () => this.manifest(),
      callTool: (name, args, call) => this.callTool(name, args, grant, call),
      cancel: ({ session, request }) =>
        this.abandon(
          (p) => p.grantId === grant.id && p.call.session === session && p.call.request === request,
          "Cancelled.",
        ),
      onClient: (claimed) => {
        // A client that registered without a name gets the one it uses here.
        const name = cleanName(claimed);
        const g = grant.name || !name ? undefined : store.get<GrantRecord>(`grant:${grant.id}`);
        if (!g) return;
        grant.name = g.name = name;
        store.put(`grant:${g.id}`, g);
        this.broadcast();
      },
    });
  }

  // --- tabs --------------------------------------------------------------------

  /** Whether a tab may connect: some agent has access, or is about to. */
  paired(): boolean {
    const now = this.now();
    return this.grants().length > 0 || this.host.store.list<CodeRecord>("code:").some(([, c]) => c.exp >= now);
  }

  onMessage(socket: RelaySocket, data: string): void {
    let msg: TabToRelay;
    try {
      msg = JSON.parse(data) as TabToRelay;
    } catch {
      return;
    }
    switch (msg?.type) {
      case "hello": {
        const tabId = String(msg.tabId).slice(0, 64);
        // A tab that lost its network dials in again long before the old
        // socket is known to be dead. It must not get calls meanwhile.
        for (const s of this.host.sockets()) {
          if (s === socket || attachment(s)?.tabId !== tabId) continue;
          s.serializeAttachment(null);
          this.failCalls(s);
          s.close(1000, "replaced");
        }
        socket.serializeAttachment({ tabId, claimedAt: msg.claim ? this.claimTime() : 0 } satisfies Attachment);
        this.broadcast();
        break;
      }
      case "claim": {
        const a = attachment(socket);
        if (!a) return;
        socket.serializeAttachment({ ...a, claimedAt: this.claimTime() } satisfies Attachment);
        this.broadcast();
        break;
      }
      case "manifest":
        if (socket === this.driver()) this.saveManifest(msg.manifest);
        break;
      case "result": {
        const call = this.pending.get(msg.id);
        if (call?.socket !== socket) return;
        call.done(msg.ok && msg.payload ? msg.payload : failed(msg.error?.message ?? "Request failed."));
        break;
      }
    }
  }

  onClose(socket: RelaySocket): void {
    this.failCalls(socket);
    this.broadcast(socket);
  }

  onAlarm(): void {
    const now = this.now();
    let next = 0;
    for (const [key, code] of this.host.store.list<CodeRecord>("code:")) {
      if (code.exp < now) this.host.store.delete(key);
      else next = now + UNFINISHED_TTL;
    }
    if (next) this.host.setAlarm(next);
    else if (!this.grants().length) this.removeGrants();
  }

  // --- internals ---------------------------------------------------------------

  /** A tab went away with calls unanswered. */
  private failCalls(socket: RelaySocket): void {
    for (const p of [...this.pending.values()]) {
      if (p.socket !== socket) continue;
      p.done(
        failed(
          `The Open Poly tab closed while running ${p.tool}. It may or may not have applied: call get_scene_summary before retrying.`,
        ),
      );
    }
  }

  /** Stop waiting for some calls. The tab drops those it hasn't started. */
  private abandon(which: (p: Pending) => boolean, why: string): void {
    for (const [id, p] of [...this.pending]) {
      if (!which(p)) continue;
      send(p.socket, { type: "cancel", id });
      p.done(failed(why));
    }
  }

  private grants(): GrantRecord[] {
    return this.host.store
      .list<GrantRecord>("grant:")
      .map(([, g]) => g)
      .sort((a, b) => a.connectedAt - b.connectedAt);
  }

  private removeGrants(id?: string): void {
    const { store } = this.host;
    this.abandon((p) => id === undefined || p.grantId === id, "The user disconnected this agent from Open Poly.");
    if (id !== undefined) {
      store.delete(`grant:${id}`);
      store.delete(`document:${id}`);
      for (const [key] of store.list(`document:${id}:`)) store.delete(key);
      for (const [key, t] of store.list<TokenRecord>("token:")) if (t.grantId === id) store.delete(key);
      if (this.paired()) {
        this.broadcast();
        return;
      }
    }
    // Nobody left: forget the pairing altogether.
    this.host.wipe();
    this.cachedManifest = undefined;
    for (const s of this.host.sockets()) s.close(CLOSE_UNPAIRED, "disconnected");
  }

  private async issue(pairing: string, grant: GrantRecord, parent?: string): Promise<Response> {
    const { store } = this.host;
    const now = this.now();
    for (const [key, t] of store.list<TokenRecord>("token:")) {
      if ((t.exp ?? Infinity) < now || (t.retiredAt ?? Infinity) < now - RETIRED_KEEP) store.delete(key);
    }
    const access = randomToken();
    const refresh = randomToken();
    const common = { grantId: grant.id, createdAt: now, pair: randomToken(9), ...(parent ? { parent } : {}) };
    const [accessHash, refreshHash] = await Promise.all([sha256Hex(access), sha256Hex(refresh)]);
    if (!store.get(`grant:${grant.id}`)) return json(400, { error: "invalid_grant" }); // disconnected meanwhile
    store.put(`token:${accessHash}`, { kind: "access", exp: now + ACCESS_TTL, ...common } satisfies TokenRecord);
    // No expiry: an agent stays connected until it's disconnected.
    store.put(`token:${refreshHash}`, { kind: "refresh", ...common } satisfies TokenRecord);
    return json(200, {
      access_token: accessToken(pairing, access),
      token_type: "Bearer",
      expires_in: ACCESS_TTL / 1000,
      refresh_token: refreshToken(pairing, refresh),
      scope: "model",
    });
  }

  /** A token is in use, so the refresh token it came from has done its job.
   *  Not before: if the answer carrying the new ones was lost, the agent must
   *  be able to ask again with the old. That can leave several replacements for
   *  one token, of which only one should ever come into use. A second one long
   *  after means two parties are renewing the same access, so somebody has a
   *  copy, and there's no telling who: end the grant. Returns false then. */
  private inUse(token: TokenRecord): boolean {
    if (!token.parent) return true;
    const { store } = this.host;
    const now = this.now();
    const parent = store.get<TokenRecord>(`token:${token.parent}`);
    // Two surfaces of one agent may renew at the same moment. (Twice the grace:
    // a retired token can still be traded within it, and the result needs time
    // to come into use.) No parent = retired so long ago that it's forgotten.
    const late = !parent || (parent.retiredAt !== undefined && now - parent.retiredAt > 2 * RETIRED_GRACE);
    if (late) {
      this.removeGrants(token.grantId);
      return false;
    }
    if (parent.retiredAt === undefined) {
      store.put(`token:${token.parent}`, { ...parent, retiredAt: now } satisfies TokenRecord);
    }
    for (const [key, { parent: _used, ...t }] of store.list<TokenRecord>("token:")) {
      if (t.pair === token.pair) store.put(key, t satisfies TokenRecord);
    }
    return true;
  }

  private manifest(): Manifest | undefined {
    return (this.cachedManifest ??= this.host.store.get<Manifest>("manifest"));
  }

  private saveManifest(manifest: Manifest): void {
    if (!Array.isArray(manifest?.tools) || !manifest.guide) return;
    if (JSON.stringify(manifest) === JSON.stringify(this.manifest())) return;
    this.host.store.put("manifest", manifest);
    this.cachedManifest = manifest;
  }

  /** Later than every other claim, even within one millisecond. */
  private claimTime(): number {
    return Math.max(this.now(), ...this.host.sockets().map((s) => (attachment(s)?.claimedAt ?? 0) + 1));
  }

  private driver(except?: RelaySocket): RelaySocket | undefined {
    let best: RelaySocket | undefined;
    let at = -1;
    for (const s of this.host.sockets()) {
      const a = attachment(s);
      if (s === except || !a || a.claimedAt <= at) continue;
      best = s;
      at = a.claimedAt;
    }
    return best;
  }

  /** Tell every tab where it stands. */
  private broadcast(closing?: RelaySocket): void {
    const driver = this.driver(closing);
    const agents = this.agents();
    for (const s of this.host.sockets()) {
      if (s === closing || !attachment(s)) continue;
      send(s, { type: "state", driver: s === driver, agents });
    }
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
    grant: GrantRecord,
    call: CallId,
  ): Promise<unknown> {
    const fixed = this.manifest()?.staticResults[name];
    if (fixed !== undefined) return { content: [{ type: "text", text: fixed }] };
    const socket = this.driver();
    if (!socket) {
      return errorResult(
        "No Open Poly tab is connected. Ask the user to open Open Poly in the browser where they approved this connection, and to leave the tab open; then try again.",
      );
    }

    const { signal } = call;
    const known = this.placeOf(grant.id, call.session);
    const id = randomToken(12);
    const { result, documentId } = await new Promise<ToolOutcome>((resolve) => {
      const done = (outcome: ToolOutcome) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", dropped);
        this.pending.delete(id);
        resolve(outcome);
      };
      const dropped = () => this.abandon((p) => p.done === done, "Cancelled.");
      signal?.addEventListener("abort", dropped);
      const timer = setTimeout(
        () =>
          this.abandon(
            (p) => p.done === done,
            `The Open Poly tab didn't answer ${name} within ${CALL_TIMEOUT / 1000} seconds. It may still be working: call get_scene_summary before retrying.`,
          ),
        CALL_TIMEOUT,
      );
      this.pending.set(id, { socket, tool: name, grantId: grant.id, call, done });
      const sent = send(socket, {
        type: "request",
        id,
        kind: "tool",
        payload: { name, arguments: args },
        agent: grant.name,
        conversation: `${grant.id}:${call.session ?? ""}`,
        ...(known === undefined ? {} : { documentId: known }),
      });
      if (!sent) done(failed("The Open Poly tab has just closed. Ask the user to open it again."));
    });
    if (typeof documentId === "string") this.savePlace(grant.id, call.session, documentId.slice(0, 64));
    return isToolResult(result) ? result : errorResult("The Open Poly tab sent an unreadable answer.");
  }

  /** The document a conversation last worked in. One the relay hasn't seen
   *  before (or a client that doesn't label them) goes by the agent's latest. */
  private placeOf(grantId: string, session: string | null): string | undefined {
    const { store } = this.host;
    const own = session === null ? undefined : store.get<PlaceRecord>(placeKey(grantId, session))?.id;
    return own ?? store.get<string>(`document:${grantId}`);
  }

  private savePlace(grantId: string, session: string | null, documentId: string): void {
    const { store } = this.host;
    if (!store.get(`grant:${grantId}`)) return; // disconnected meanwhile
    const latest = `document:${grantId}`;
    if (store.get<string>(latest) !== documentId) store.put(latest, documentId);
    if (session === null) return;
    const key = placeKey(grantId, session);
    const old = store.get<PlaceRecord>(key);
    if (old?.id === documentId) return;
    store.put(key, { id: documentId, at: this.now() } satisfies PlaceRecord);
    if (old) return;
    const others = store.list<PlaceRecord>(`${latest}:`).filter(([k]) => k !== key);
    others.sort(([, a], [, b]) => b.at - a.at);
    for (const [k] of others.slice(MAX_PLACES - 1)) store.delete(k);
  }

  /** A token bucket: bursts are fine, a runaway loop isn't. */
  private takeRate(): boolean {
    const now = this.now();
    this.tokens = Math.min(RATE_BURST, this.tokens + ((now - this.refilledAt) / 1000) * RATE_PER_SECOND);
    this.refilledAt = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }
}

const attachment = (s: RelaySocket) => (s.deserializeAttachment() ?? undefined) as Attachment | undefined;

/** The session label is the client's to choose, so its length is limited. */
const placeKey = (grantId: string, session: string) => `document:${grantId}:${session.slice(0, 64)}`;

const isToolResult = (r: unknown): r is { content: unknown[] } =>
  typeof r === "object" && r !== null && Array.isArray((r as { content?: unknown }).content);

function send(socket: RelaySocket, msg: RelayToTab): boolean {
  try {
    socket.send(JSON.stringify(msg));
    return true;
  } catch {
    return false; // closing; its close event does the rest
  }
}
