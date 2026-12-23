// The hosted agent endpoint's public face (docs/PLAN.md, "Agent"): the logic
// behind functions/mcp.ts, functions/.well-known/ and functions/api/agent/.
// It is the MCP resource server and its OAuth authorization server in one, and
// holds no state: anything to remember is in the pairing's Durable Object
// (relay.ts), which each request is routed to by the pairing id in its token.
//
//   agent: POST /mcp → 401 → the two .well-known documents → (register) →
//          opens /agent/authorize in the user's browser, a page of the app
//   page:  POST api/agent/request (who's asking?) → Allow → api/agent/approve
//          → back to the agent with a code → POST api/agent/token → /mcp
import { publicOrigin } from "../drive/broker";
import { loadClient, readUpTo, redirectLabel, redirectMatches, registerClient } from "./clients";
import { parseCredential, pairingId, sha256B64url } from "./tokens";
import { interrupted } from "./mcp";
import { CLOSE_OFF, RELAY_KEY_PREFIX, RELAY_SUBPROTOCOL } from "../../src/agent/relayProtocol";
import type { Approval } from "./relay";

/** The Durable Object binding, as far as it's used here. */
export interface RelayNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(url: string, init?: RequestInit): Promise<Response> };
}

export interface AgentEnv {
  /** Unset = the hosted agent connection is off, and the app hides it. */
  RELAY?: RelayNamespace;
  DRIVE_TRUST_FORWARDED?: string;
}

const SCOPE = "model";
/** Import STEP and DXF carry whole files; a WebSocket message holds 32 MiB. */
const MAX_MCP_BODY = 16 * 1024 * 1024;
const MAX_FORM_BODY = 32 * 1024;
const MAX_APP_BODY = 1024 * 1024;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const oauthError = (status: number, error: string, error_description: string) =>
  json(status, { error, error_description });

const relay = (env: AgentEnv, pairing: string) => {
  const stub = env.RELAY!.get(env.RELAY!.idFromName(pairing));
  return (path: string, body: unknown) =>
    stub
      .fetch(`https://relay/${path}?pairing=${pairing}`, { method: "POST", body: JSON.stringify(body) })
      // It throws when the object is reset (a deploy) or can't be reached.
      .catch(() => json(503, { error: "relay_unreachable" }));
};
const off = () => json(503, { error: "unavailable", error_description: "This site has no agent relay configured." });

declare const WebSocketPair: new () => { 0: unknown; 1: { accept(): void; close(code: number, reason: string): void } };

/** Tabs paired before the switch-off still dial in. A refused handshake would
 *  tell them nothing, and they'd keep trying: accept, only to say why. */
function offSocket(): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(CLOSE_OFF, "agents are switched off");
  return new Response(null, {
    status: 101,
    webSocket: pair[0],
    headers: { "sec-websocket-protocol": RELAY_SUBPROTOCOL },
  } as ResponseInit);
}

/** The one resource tokens are for. */
const resourceOf = (origin: string) => `${origin}/mcp`;
const sameResource = (asked: string | null | undefined, origin: string) =>
  !asked || asked.replace(/\/$/, "") === resourceOf(origin);

// --- /.well-known ---------------------------------------------------------------

const METADATA_HEADERS = { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" };

export function protectedResourceMetadata(request: Request, env: AgentEnv): Response {
  if (!env.RELAY) return json(404, { error: "not_found" });
  const origin = publicOrigin(request, env);
  return json(
    200,
    {
      resource: resourceOf(origin),
      resource_name: "Open Poly",
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
    },
    METADATA_HEADERS,
  );
}

export function authorizationServerMetadata(request: Request, env: AgentEnv): Response {
  if (!env.RELAY) return json(404, { error: "not_found" });
  const origin = publicOrigin(request, env);
  return json(
    200,
    {
      issuer: origin,
      authorization_endpoint: `${origin}/agent/authorize`,
      token_endpoint: `${origin}/api/agent/token`,
      registration_endpoint: `${origin}/api/agent/register`,
      revocation_endpoint: `${origin}/api/agent/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [SCOPE],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    },
    METADATA_HEADERS,
  );
}

// --- /mcp -----------------------------------------------------------------------

export async function handleMcpRequest(request: Request, env: AgentEnv): Promise<Response> {
  if (!env.RELAY) return off();
  const origin = publicOrigin(request, env);
  // Agents' servers and desktop apps send no Origin; another site's page does.
  const from = request.headers.get("origin");
  if (from !== null && from !== origin) return json(403, { error: "forbidden_origin" });

  const unauthorized = (invalid: boolean) =>
    json(
      401,
      { error: invalid ? "invalid_token" : "unauthorized" },
      {
        "www-authenticate":
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"` +
          (invalid ? ', error="invalid_token"' : ""),
      },
    );
  const bearer = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const token = parseCredential("opa", bearer);
  if (!token) return unauthorized(bearer !== undefined);
  // No streams and no sessions: nothing to GET or DELETE.
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_MCP_BODY) return json(413, { error: "too_large" });

  const headers = new Headers({ "x-relay-token": token.secret, "x-relay-resource": resourceOf(origin) });
  for (const h of ["mcp-protocol-version", "mcp-method", "mcp-name", "mcp-session-id"]) {
    const v = request.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  const stub = env.RELAY.get(env.RELAY.idFromName(token.pairing));
  let res: Response;
  try {
    res = await stub.fetch(`https://relay/mcp?pairing=${token.pairing}`, {
      method: "POST",
      headers,
      body: request.body,
      duplex: "half", // Node (tests) wants it said; Workers ignores it
    } as RequestInit);
  } catch {
    // The relay restarted halfway (a deploy), or can't be reached.
    return interrupted();
  }
  return res.status === 401 ? unauthorized(true) : res;
}

// --- /api/agent/* -----------------------------------------------------------------

export async function handleAgentApi(
  request: Request,
  env: AgentEnv,
  deps: { fetch?: typeof fetch } = {},
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/agent\/?/, "").replace(/\/$/, "");
  if (!env.RELAY) {
    const dialling = path === "ws" && request.headers.get("upgrade")?.toLowerCase() === "websocket";
    return dialling ? offSocket() : off();
  }
  const origin = publicOrigin(request, env);

  if (path === "ws") return openSocket(request, env, origin);
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
  switch (path) {
    case "register":
      return register(request);
    case "token":
      return token(request, env, origin);
    case "revoke":
      return revoke(request, env);
  }

  // The rest is for the app's own pages. Each also needs something only they
  // have (the pairing secret), so this is a second lock, not the only one.
  if (request.headers.get("origin") !== origin) return json(403, { error: "forbidden_origin" });
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
    return json(415, { error: "expected_json" });
  }
  const text = await readUpTo(request.body, MAX_APP_BODY);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text ?? "") as Record<string, unknown>;
  } catch {
    return json(400, { error: "invalid_request" });
  }
  switch (path) {
    case "request": {
      const checked = await checkRequest(body.query, origin, deps.fetch);
      if ("error" in checked) return json(200, checked);
      const { approval, answer } = checked;
      return json(200, {
        name: approval.name,
        via: approval.via,
        denyUrl: answer({ error: "access_denied" }),
      });
    }
    case "approve": {
      const pairing = await pairingId(body.secret);
      if (!pairing) return json(400, { error: "invalid_request" });
      const checked = await checkRequest(body.query, origin, deps.fetch);
      if ("error" in checked) return json(200, checked);
      const res = await relay(env, pairing)("approve", { approval: checked.approval, manifest: body.manifest });
      if (!res.ok) return json(502, { error: "relay_failed" });
      const { code } = (await res.json()) as { code: string };
      return json(200, { redirect: checked.answer({ code }) });
    }
    case "disconnect": {
      const pairing = await pairingId(body.secret);
      if (!pairing) return json(400, { error: "invalid_request" });
      const res = await relay(env, pairing)("disconnect", { id: body.id });
      return res.ok ? json(200, { ok: true }) : json(502, { error: "relay_failed" });
    }
  }
  return json(404, { error: "not_found" });
}

type Checked =
  | { approval: Approval; answer: (params: Record<string, string>) => string }
  /** `redirect`: tell the agent, too, by going back to it. */
  | { error: string; redirect?: string };

/** Check an authorization request (the query of /agent/authorize). */
async function checkRequest(query: unknown, origin: string, doFetch?: typeof fetch): Promise<Checked> {
  const q = new URLSearchParams(typeof query === "string" ? query : "");
  const redirectUri = q.get("redirect_uri") ?? "";
  const client = await loadClient(q.get("client_id") ?? "", new URL(origin).hostname, doFetch);
  // Until the address is known to be the client's, nothing may be sent to it.
  if (!client) return { error: "Open Poly couldn't tell which agent is asking. Try connecting again from the agent." };
  if (!client.redirectUris.some((r) => redirectMatches(r, redirectUri))) {
    return { error: "The agent asked to be answered at an address it didn't register, so this request was stopped." };
  }
  const answer = (params: Record<string, string>) => {
    const u = new URL(redirectUri);
    const state = q.get("state");
    for (const [k, v] of Object.entries({ ...params, ...(state === null ? {} : { state }), iss: origin })) {
      u.searchParams.set(k, v);
    }
    return u.href;
  };
  const refuse = (error: string, why: string) => ({
    error: `The agent's request was incomplete: ${why}.`,
    redirect: answer({ error, error_description: why }),
  });
  if (q.get("response_type") !== "code") {
    return refuse("unsupported_response_type", "response_type must be code");
  }
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return refuse("invalid_request", "PKCE with S256 is required");
  }
  if (!q.getAll("resource").every((r) => sameResource(r, origin))) {
    return refuse("invalid_target", `the only resource here is ${resourceOf(origin)}`);
  }
  return {
    approval: {
      clientId: client.id,
      name: client.name,
      via: redirectLabel(redirectUri),
      redirectUri,
      challenge,
      resource: resourceOf(origin),
    },
    answer,
  };
}

async function register(request: Request): Promise<Response> {
  let meta: unknown;
  try {
    meta = JSON.parse((await readUpTo(request.body, MAX_FORM_BODY)) ?? "");
  } catch {
    return oauthError(400, "invalid_client_metadata", "expected a JSON object");
  }
  const client = registerClient(meta);
  if (!client) {
    return oauthError(
      400,
      "invalid_redirect_uri",
      "redirect_uris must be a short list of https, loopback http or app-scheme addresses",
    );
  }
  return json(201, {
    client_id: client.id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(client.name ? { client_name: client.name } : {}),
    redirect_uris: client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: SCOPE,
  });
}

/** A form body as an object. */
async function form(request: Request): Promise<Record<string, string>> {
  const p = Object.fromEntries(new URLSearchParams((await readUpTo(request.body, MAX_FORM_BODY)) ?? ""));
  // A client that insists on HTTP Basic sends its id there (with no secret).
  const basic = /^Basic +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!p.client_id && basic) {
    try {
      p.client_id = decodeURIComponent(atob(basic).split(":")[0]);
    } catch {
      /* no client_id, then */
    }
  }
  return p;
}

async function token(request: Request, env: AgentEnv, origin: string): Promise<Response> {
  const p = await form(request);
  if (p.grant_type !== "authorization_code" && p.grant_type !== "refresh_token") {
    return oauthError(400, "unsupported_grant_type", "use authorization_code or refresh_token");
  }
  if (!p.client_id) return oauthError(400, "invalid_request", "client_id is missing");
  if (!sameResource(p.resource, origin)) {
    return oauthError(400, "invalid_target", `the only resource here is ${resourceOf(origin)}`);
  }
  const byCode = p.grant_type === "authorization_code";
  const credential = byCode ? parseCredential("opc", p.code) : parseCredential("opr", p.refresh_token);
  if (!credential) return oauthError(400, "invalid_grant", "that isn't one of ours");
  if (byCode && !p.code_verifier) return oauthError(400, "invalid_request", "code_verifier is missing");
  const res = await relay(env, credential.pairing)("token", {
    grant_type: p.grant_type,
    secret: credential.secret,
    client_id: p.client_id,
    resource: resourceOf(origin),
    ...(byCode ? { redirect_uri: p.redirect_uri ?? "", challenge: await sha256B64url(p.code_verifier) } : {}),
  });
  if (!res.ok && res.status !== 400) return oauthError(503, "temporarily_unavailable", "try again shortly");
  return json(res.status, await res.json());
}

async function revoke(request: Request, env: AgentEnv): Promise<Response> {
  const p = await form(request);
  const t = parseCredential("opr", p.token) ?? parseCredential("opa", p.token);
  // Unknown tokens get a 200 too (RFC 7009).
  if (t && !(await relay(env, t.pairing)("revoke", { secret: t.secret })).ok) {
    return oauthError(503, "temporarily_unavailable", "try again shortly");
  }
  return json(200, {});
}

/** The app's tab dials in. Its secret comes as a WebSocket subprotocol: a
 *  handshake header, so it stays out of URLs and their logs. */
async function openSocket(request: Request, env: AgentEnv, origin: string): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json(426, { error: "expected_websocket" });
  if (request.headers.get("origin") !== origin) return json(403, { error: "forbidden_origin" });
  const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
  const key = offered.find((s) => s.startsWith(RELAY_KEY_PREFIX));
  const pairing = await pairingId(key?.slice(RELAY_KEY_PREFIX.length));
  if (!pairing) return json(401, { error: "unauthorized" });
  const stub = env.RELAY!.get(env.RELAY!.idFromName(pairing));
  // Not the original headers: the relay has no need of the secret.
  return stub
    .fetch(`https://relay/ws?pairing=${pairing}`, { headers: { upgrade: "websocket" } })
    .catch(() => json(503, { error: "relay_unreachable" }));
}
