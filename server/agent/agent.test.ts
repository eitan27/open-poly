// The hosted agent connection in-process: the Pages Functions' handlers in
// front of real relay objects, whose storage and sockets are in memory. What
// needs a browser and the real runtime is in scripts/verify-agent-relay.mjs.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentRelay } from "../../relay/src/index";
import {
  CLOSE_UNPAIRED,
  type Manifest,
  type RelayRequest,
  type RelayState,
  type RelayToTab,
} from "../../src/agent/relayProtocol";
import { handleAgentApi, handleMcpRequest, type AgentEnv } from "./http";
import { loadClient, redirectAllowed, redirectLabel, redirectMatches, registerClient } from "./clients";
import { ACCESS_TTL, CALL_TIMEOUT, CODE_TTL, MAX_PLACES } from "./relay";
import { pairingId, sha256B64url } from "./tokens";

const ORIGIN = "https://openpoly.dev";
const SECRET = "s".repeat(43);
const VERIFIER = "v".repeat(50);
const CALLBACK = "https://agent.example/cb";

vi.stubGlobal("WebSocketRequestResponsePair", class {});

const manifest: Manifest = {
  version: "1",
  instructions: "hi",
  tools: [
    { name: "add_box", description: "", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
    { name: "get_summary", description: "", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "get_guide", description: "", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  ],
  staticResults: { get_guide: "the guide" },
  guide: {
    resource: { name: "g", uri: "openpoly://g", title: "", description: "", mimeType: "text/markdown" },
    prompt: { name: "g", description: "" },
    text: "the guide",
  },
};

class FakeSocket {
  sent: RelayToTab[] = [];
  closedWith: number | undefined;
  private attached: unknown = null;
  constructor(private object: FakeObject) {}
  send(data: string) {
    this.sent.push(JSON.parse(data) as RelayToTab);
  }
  close(code?: number) {
    this.closedWith = code;
  }
  serializeAttachment(v: unknown) {
    this.attached = v;
  }
  deserializeAttachment() {
    return this.attached;
  }
  say(msg: object) {
    this.object.relay.webSocketMessage(this, JSON.stringify(msg));
  }
  gone() {
    this.object.sockets = this.object.sockets.filter((s) => s !== this);
    this.object.relay.webSocketClose(this, 1000);
  }
  get state() {
    return this.sent.filter((m): m is RelayState => m.type === "state").at(-1);
  }
  get requests() {
    return this.sent.filter((m): m is RelayRequest => m.type === "request");
  }
  get cancelled() {
    return this.sent.filter((m) => m.type === "cancel").map((m) => m.id);
  }
  answer(text: string, documentId?: string) {
    this.say({
      type: "result",
      id: this.requests.at(-1)!.id,
      ok: true,
      payload: { result: { content: [{ type: "text", text }] }, documentId },
    });
  }
}

class FakeObject {
  data = new Map<string, unknown>();
  sockets: FakeSocket[] = [];
  relay: AgentRelay;
  constructor() {
    const { data } = this;
    const kv = {
      get: <T>(k: string) => structuredClone(data.get(k)) as T | undefined,
      put: (k: string, v: unknown) => void data.set(k, structuredClone(v)),
      delete: (k: string) => data.delete(k),
      list: <T>({ prefix }: { prefix: string }) => [...data].filter(([k]) => k.startsWith(prefix)) as [string, T][],
    };
    const nothing = () => Promise.resolve();
    this.relay = new AgentRelay({
      storage: { kv, setAlarm: nothing, deleteAlarm: nothing, deleteAll: nothing },
      acceptWebSocket: () => {},
      getWebSockets: () => this.sockets,
      setWebSocketAutoResponse: () => {},
      waitUntil: () => {},
    });
  }
  tab(tabId: string, claim = true) {
    const s = new FakeSocket(this);
    this.sockets.push(s);
    s.say({ type: "hello", protocolVersion: 1, tabId, claim });
    return s;
  }
}

let objects: Map<string, FakeObject>;
let env: AgentEnv;
beforeEach(() => {
  vi.useRealTimers();
  objects = new Map();
  const object = (name: string) => objects.get(name) ?? objects.set(name, new FakeObject()).get(name)!;
  env = {
    RELAY: {
      idFromName: (name) => name,
      get: (id) => ({ fetch: (url, init) => object(id as string).relay.fetch(new Request(url, init)) }),
    },
  };
});

const client = registerClient({ client_name: "Robo", redirect_uris: [CALLBACK] })!;
const app = async (path: string, body: object, headers: Record<string, string> = {}) =>
  handleAgentApi(
    new Request(`${ORIGIN}/api/agent/${path}`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env,
  );
const authorizeQuery = async (over: Record<string, string> = {}) =>
  "?" +
  new URLSearchParams({
    response_type: "code",
    client_id: client.id,
    redirect_uri: CALLBACK,
    code_challenge: await sha256B64url(VERIFIER),
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${ORIGIN}/mcp`,
    ...over,
  }).toString();
const tokenRequest = (p: Record<string, string>) =>
  handleAgentApi(
    new Request(`${ORIGIN}/api/agent/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: client.id, ...p }),
    }),
    env,
  );
const approve = async (secret = SECRET) => {
  const res = await app("approve", { secret, manifest, query: await authorizeQuery() });
  return new URL(((await res.json()) as { redirect: string }).redirect).searchParams;
};
const exchange = (code: string, over: Record<string, string> = {}) =>
  tokenRequest({ grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CALLBACK, ...over });
type Tokens = { access_token: string; refresh_token: string };
const connect = async (secret = SECRET) =>
  (await (await exchange((await approve(secret)).get("code")!)).json()) as Tokens;
const refresh = (refresh_token: string) => tokenRequest({ grant_type: "refresh_token", refresh_token });
const mcp = (token: string | null, body: unknown, headers: Record<string, string> = {}, origin = ORIGIN) =>
  handleMcpRequest(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: JSON.stringify(body),
    }),
    env,
  );
const rpc = (method: string, params: object = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const callTool = async (token: string, name: string) => {
  const res = await mcp(token, rpc("tools/call", { name, arguments: {} }));
  const { result } = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  return { text: result.content.map((c) => c.text).join("\n"), isError: result.isError };
};
const object = async (secret = SECRET) => objects.get((await pairingId(secret))!)!;
/** Let a call reach the tab. */
const sent = (tab: FakeSocket, n = 1) => vi.waitFor(() => expect(tab.requests.length).toBe(n));

describe("OAuth", () => {
  it("challenges a request with no token, and refuses another site's page", async () => {
    const res = await mcp(null, rpc("tools/list"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect((await mcp(null, {}, { origin: "https://evil.example" })).status).toBe(403);
  });

  it("answers the agent with a code, its state and the issuer, and trades the code for tokens", async () => {
    const answer = await approve();
    expect(answer.get("state")).toBe("xyz");
    expect(answer.get("iss")).toBe(ORIGIN);
    const { access_token } = (await (await exchange(answer.get("code")!)).json()) as Tokens;
    const listed = (await (await mcp(access_token, rpc("tools/list"))).json()) as { result: { tools: unknown[] } };
    expect(listed.result.tools).toHaveLength(3);
  });

  it("takes a code once, in time, from the client it was for, with the right verifier", async () => {
    const code = (await approve()).get("code")!;
    expect((await exchange(code)).status).toBe(200);
    expect((await exchange(code)).status).toBe(400);
    const wrongs: Record<string, string>[] = [
      { code_verifier: "w".repeat(50) },
      { redirect_uri: "https://agent.example/other" },
      { client_id: registerClient({ redirect_uris: [CALLBACK] })!.id },
      { resource: "https://elsewhere.example/mcp" },
    ];
    for (const wrong of wrongs) {
      expect((await exchange((await approve()).get("code")!, wrong)).status).toBe(400);
    }
    const late = (await approve()).get("code")!;
    vi.useFakeTimers({ now: Date.now() + CODE_TTL + 1, toFake: ["Date"] });
    expect((await exchange(late)).status).toBe(400);
  });

  it("never sends anything to an address the client didn't register", async () => {
    const res = await app("request", { query: await authorizeQuery({ redirect_uri: "https://evil.example/cb" }) });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBeTruthy();
    expect(body.redirect).toBeUndefined();
  });

  it("insists on PKCE and on its own resource, and tells the agent", async () => {
    const overs: Record<string, string>[] = [
      { code_challenge_method: "plain" },
      { code_challenge: "" },
      { resource: "https://x.example" },
    ];
    for (const over of overs) {
      const res = await app("approve", { secret: SECRET, manifest, query: await authorizeQuery(over) });
      const body = (await res.json()) as { error?: string; redirect: string };
      expect(body.error).toBeTruthy();
      expect(new URL(body.redirect).searchParams.get("error")).toBeTruthy();
      expect(new URL(body.redirect).searchParams.get("code")).toBeNull();
    }
  });

  it("takes approvals only from its own pages", async () => {
    const query = await authorizeQuery();
    expect((await app("approve", { secret: SECRET, manifest, query }, { origin: "https://evil.example" })).status).toBe(
      403,
    );
    expect((await app("approve", { secret: "short", manifest, query })).status).toBe(400);
  });

  it("holds a token to the site it was issued on: previews share the relay", async () => {
    const { access_token } = await connect();
    expect((await mcp(access_token, rpc("ping"), {}, "https://x.open-poly.pages.dev")).status).toBe(401);
  });

  it("expires access tokens, and renews them for as long as it takes", async () => {
    const first = await connect();
    vi.useFakeTimers({ now: Date.now() + ACCESS_TTL + 1, toFake: ["Date"] });
    expect((await mcp(first.access_token, rpc("ping"))).status).toBe(401);
    vi.setSystemTime(Date.now() + 400 * 24 * 3600_000);
    const second = (await (await refresh(first.refresh_token)).json()) as Tokens;
    expect((await mcp(second.access_token, rpc("ping"))).status).toBe(200);
  });

  it("lets an agent refresh again if the answer got lost, but ends a replayed token's grant", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    const first = await connect();
    await refresh(first.refresh_token); // never arrived
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    const second = (await (await refresh(first.refresh_token)).json()) as Tokens;
    await mcp(second.access_token, rpc("ping")); // in use: the first is done with
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect((await refresh(first.refresh_token)).status).toBe(400);
    expect((await mcp(second.access_token, rpc("ping"))).status).toBe(401);
  });

  it("ends the grant when two parties turn out to be renewing it", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const first = await connect();
    const renew = async (t: string) => (await (await refresh(t)).json()) as Tokens;
    // A thief trades a copy, and lies low until the agent has moved on.
    const thief = await renew(first.refresh_token);
    pass(3600_000);
    const own = await renew(first.refresh_token);
    expect((await mcp(own.access_token, rpc("ping"))).status).toBe(200);
    pass(3600_000);
    expect((await refresh(thief.refresh_token)).status).toBe(400);
    expect((await refresh(own.refresh_token)).status).toBe(400);
  });

  it("lets two surfaces of one agent renew at the same moment, and an idle one much later", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    const first = await connect();
    const [a, b] = [
      (await (await refresh(first.refresh_token)).json()) as Tokens,
      (await (await refresh(first.refresh_token)).json()) as Tokens,
    ];
    for (const t of [a, b]) expect((await mcp(t.access_token, rpc("ping"))).status).toBe(200);
    vi.setSystemTime(Date.now() + 40 * 24 * 3600_000);
    await connect(); // another agent's sign-in clears out what's long retired
    for (const t of [a, b]) expect((await refresh(t.refresh_token)).status).toBe(200);
  });

  it("disconnects one agent, or all, and forgets an empty pairing", async () => {
    const a = await connect();
    const b = await connect();
    const o = await object();
    const tab = o.tab("t");
    const [first] = tab.state!.agents;
    await app("disconnect", { secret: SECRET, id: first.id });
    expect((await mcp(a.access_token, rpc("ping"))).status).toBe(401);
    expect((await mcp(b.access_token, rpc("ping"))).status).toBe(200);
    expect(tab.closedWith).toBeUndefined();
    await app("disconnect", { secret: SECRET });
    expect((await mcp(b.access_token, rpc("ping"))).status).toBe(401);
    expect(tab.closedWith).toBe(CLOSE_UNPAIRED);
    expect(o.data.size).toBe(0);
  });

  it("forgets an approval nobody completed, and stores no token in the clear", async () => {
    await approve();
    const o = await object();
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
    o.relay.alarm();
    expect(o.data.size).toBe(0);
    vi.useRealTimers();
    const t = await connect();
    const stored = JSON.stringify([...o.data]);
    for (const v of [t.access_token, t.refresh_token]) expect(stored).not.toContain(v.split(".")[2]);
    o.relay.alarm();
    expect((await mcp(t.access_token, rpc("ping"))).status).toBe(200);
  });
});

describe("clients", () => {
  it("allows https, loopback and app links to be answered, nothing a browser would run", () => {
    for (const ok of [
      CALLBACK,
      "http://localhost:99/cb",
      "http://127.0.0.1/cb",
      "http://[::1]:5/cb",
      "cursor://auth/cb",
    ])
      expect(redirectAllowed(ok), ok).toBe(true);
    for (const no of [
      "http://agent.example/cb",
      "http://localhost.evil.example/cb",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,x",
      "https://openpoly.dev@evil.example/",
      "https://a.example/#x",
      "microsoft-edge:https://evil.example/cb",
      "googlechromes://evil.example/cb",
      "someapp://open?url=https%3A%2F%2Fevil.example",
      "nonsense",
      7,
    ])
      expect(redirectAllowed(no), String(no)).toBe(false);
  });

  it("lets a loopback address use any port, and nothing else vary", () => {
    expect(redirectMatches("http://localhost/cb", "http://localhost:51234/cb")).toBe(true);
    expect(redirectMatches("http://localhost/cb", "http://localhost:51234/other")).toBe(false);
    expect(redirectMatches("http://localhost/cb", "http://127.0.0.1/cb")).toBe(false);
    expect(redirectMatches("https://a.example/cb", "https://a.example:8443/cb")).toBe(false);
  });

  it("keeps a registration in the client_id, name cleaned", async () => {
    const c = registerClient({ client_name: "Ro\u202Ebo\n", redirect_uris: [CALLBACK] })!;
    expect(await loadClient(c.id, "openpoly.dev")).toEqual({ id: c.id, name: "Robo", redirectUris: [CALLBACK] });
    expect(registerClient({ redirect_uris: ["javascript:x"] })).toBeNull();
    expect(redirectLabel("cursor://a.b/cb")).toContain("cursor://a.b/cb");
  });

  it("reads a client ID metadata document only if it names itself, at a public address", async () => {
    const id = "https://agent.example/client.json";
    const serve = (doc: object) => (async () => new Response(JSON.stringify(doc))) as unknown as typeof fetch;
    const doc = { client_id: id, client_name: "Robo", redirect_uris: [CALLBACK] };
    expect((await loadClient(id, "openpoly.dev", serve(doc)))?.name).toBe("Robo");
    expect(await loadClient(id, "openpoly.dev", serve({ ...doc, client_id: "https://x.example/c" }))).toBeNull();
    const never = vi.fn();
    for (const bad of [
      "https://10.0.0.1/c",
      "https://openpoly.dev/c",
      "https://a.internal/c",
      "http://agent.example/c",
    ])
      expect(await loadClient(bad, "openpoly.dev", never)).toBeNull();
    expect(never).not.toHaveBeenCalled();
  });
});

describe("tool calls", () => {
  it("go to the tab and back; the guide needs no tab", async () => {
    const { access_token } = await connect();
    expect((await callTool(access_token, "get_guide")).text).toBe("the guide");
    expect((await callTool(access_token, "add_box")).text).toContain("No Open Poly tab");
    const tab = (await object()).tab("t");
    const call = callTool(access_token, "add_box");
    await sent(tab);
    expect(tab.requests[0]).toMatchObject({ agent: "Robo", payload: { name: "add_box", arguments: {} } });
    tab.answer("done");
    expect(await call).toMatchObject({ text: "done" });
  });

  it("say so when the tab closes halfway, or never answers", async () => {
    const { access_token } = await connect();
    const o = await object();
    const tab = o.tab("t");
    const call = callTool(access_token, "add_box");
    await sent(tab);
    tab.gone();
    expect(await call).toMatchObject({ isError: true, text: expect.stringContaining("closed while running add_box") });

    const again = o.tab("t");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const slow = callTool(access_token, "add_box");
    while (!again.requests.length) await new Promise((r) => setImmediate(r));
    vi.advanceTimersByTime(CALL_TIMEOUT);
    expect((await slow).text).toContain("didn't answer");
  });

  it("are dropped when the agent cancels them, but only in its own conversation", async () => {
    const { access_token } = await connect();
    const tab = (await object()).tab("t");
    const hello = await mcp(access_token, rpc("initialize", { protocolVersion: "2025-11-25" }));
    const session = { "mcp-session-id": hello.headers.get("mcp-session-id")! };
    const other = { "mcp-session-id": "other" };
    const body = rpc("tools/call", { name: "add_box", arguments: {} });
    const mine = mcp(access_token, body, session);
    await sent(tab, 1);
    const theirs = mcp(access_token, body, other); // the same request id
    await sent(tab, 2);
    await mcp(access_token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, session);
    expect(await (await mine).text()).toContain("Cancelled");
    expect(tab.cancelled).toEqual([tab.requests[0].id]);
    tab.answer("done");
    expect(await (await theirs).text()).toContain("done");
  });

  it("are dropped when a 2026-07-28 agent hangs up while waiting", async () => {
    const { access_token } = await connect();
    const tab = (await object()).tab("t");
    const start = () =>
      mcp(
        access_token,
        rpc("tools/call", {
          name: "add_box",
          arguments: {},
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        }),
        { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "add_box" },
      );
    // Slow calls start their answer before it's there…
    const slow = await start();
    tab.answer("done");
    expect(await slow.json()).toMatchObject({ result: { content: [{ text: "done" }] } });
    expect(tab.cancelled).toEqual([]);
    // …so that hanging up is noticed.
    const dropped = await start();
    await dropped.body!.cancel();
    expect(tab.cancelled).toEqual([tab.requests[1].id]);
  });

  it("end with an error if the relay fails after the answer has started", async () => {
    const { access_token } = await connect();
    const o = await object();
    const tab = o.tab("t");
    const slow = await mcp(
      access_token,
      rpc("tools/call", {
        name: "add_box",
        arguments: {},
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
      }),
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "add_box" },
    );
    o.data.set = () => {
      throw new Error("storage is over its limit");
    };
    tab.answer("done", "doc");
    expect(await slow.json()).toMatchObject({ id: 1, error: { message: expect.stringContaining("may or may not") } });
  });

  it("are dropped when their agent is disconnected, and nobody else's are", async () => {
    const a = await connect();
    const b = await connect();
    const tab = (await object()).tab("t");
    const [first] = tab.state!.agents;
    const stopped = callTool(a.access_token, "add_box");
    await sent(tab, 1);
    const kept = callTool(b.access_token, "add_box");
    await sent(tab, 2);
    await app("disconnect", { secret: SECRET, id: first.id });
    expect((await stopped).text).toContain("disconnected");
    expect(tab.cancelled).toEqual([tab.requests[0].id]);
    tab.answer("done");
    expect((await kept).text).toBe("done");
  });

  it("get a usable error if the relay goes away halfway", async () => {
    const { access_token, refresh_token } = await connect();
    env.RELAY!.get = () => ({ fetch: () => Promise.reject(new Error("reset")) });
    const res = await mcp(access_token, rpc("tools/call", { name: "add_box" }));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { message: expect.stringContaining("may or may not") } });
    const token = await refresh(refresh_token);
    expect([token.status, await token.json()]).toMatchObject([503, { error: "temporarily_unavailable" }]);
    expect((await app("disconnect", { secret: SECRET })).status).toBe(502);
  });

  it("are limited in rate", async () => {
    const { access_token } = await connect();
    const statuses = await Promise.all(
      Array.from({ length: 50 }, async () => (await mcp(access_token, rpc("ping"))).status),
    );
    expect(statuses).toContain(200);
    expect(statuses).toContain(429);
  });
});

describe("names", () => {
  it("are cleaned when they come with the first request, too", async () => {
    const nameless = registerClient({ redirect_uris: [CALLBACK] })!;
    const query = await authorizeQuery({ client_id: nameless.id });
    const res = await app("approve", { secret: SECRET, manifest, query });
    const code = new URL(((await res.json()) as { redirect: string }).redirect).searchParams.get("code")!;
    const { access_token } = (await (await exchange(code, { client_id: nameless.id })).json()) as Tokens;
    const tab = (await object()).tab("t");
    await mcp(access_token, rpc("initialize", { clientInfo: { name: "\u202E\n" } }));
    expect(tab.state!.agents[0].name).toBe("");
    await mcp(access_token, rpc("initialize", { clientInfo: { name: "Ro\u202Ebo\n" } }));
    expect(tab.state!.agents[0].name).toBe("Robo");
  });
});

describe("tabs", () => {
  it("the newest drives, another can take over, and one that only reconnected doesn't", async () => {
    await connect();
    const o = await object();
    const a = o.tab("a");
    const b = o.tab("b");
    expect([a.state!.driver, b.state!.driver]).toEqual([false, true]);
    a.say({ type: "claim" });
    expect([a.state!.driver, b.state!.driver]).toEqual([true, false]);
    const c = o.tab("c", false);
    expect([a.state!.driver, c.state!.driver]).toEqual([true, false]);
    a.gone();
    expect([b.state!.driver, c.state!.driver]).toEqual([true, false]);
  });

  it("tells the tab which document each agent last worked in", async () => {
    const x = await connect();
    const y = await connect();
    const o = await object();
    const run = async (tab: FakeSocket, token: string, documentId?: string) => {
      const n = tab.requests.length + 1;
      const call = callTool(token, "add_box");
      await sent(tab, n);
      tab.answer("ok", documentId);
      await call;
      return tab.requests.at(-1)!.documentId;
    };
    const a = o.tab("a");
    expect(await run(a, x.access_token, "doc1")).toBeUndefined();
    expect(await run(a, y.access_token, "doc1")).toBeUndefined();
    const b = o.tab("b");
    expect(await run(b, x.access_token)).toBe("doc1"); // refused by the tab: nothing learnt
    expect(await run(b, x.access_token, "doc2")).toBe("doc1");
    expect(await run(b, x.access_token, "doc2")).toBe("doc2");
    expect(await run(b, y.access_token, "doc2")).toBe("doc1"); // the other agent still doesn't know
  });

  it("keeps an agent's conversations apart", async () => {
    const { access_token } = await connect();
    const o = await object();
    const tab = o.tab("t");
    const run = async (session: string, documentId?: string) => {
      const n = tab.requests.length + 1;
      const call = mcp(access_token, rpc("tools/call", { name: "add_box" }), { "mcp-session-id": session });
      await sent(tab, n);
      tab.answer("ok", documentId);
      await call;
      return tab.requests.at(-1)!;
    };
    await run("one", "docA");
    expect((await run("two", "docB")).documentId).toBe("docA"); // new: goes by the agent's latest
    const one = await run("one");
    expect(one.documentId).toBe("docA"); // two's move isn't one's
    const two = await run("two");
    expect(two.documentId).toBe("docB");
    expect(one.conversation).not.toBe(two.conversation);

    const places = () => [...o.data.keys()].filter((k) => k.startsWith("document:"));
    const [{ id }] = tab.state!.agents;
    for (let i = 0; i < MAX_PLACES + 5; i++) o.data.set(`document:${id}:old${i}`, { id: "x", at: i });
    await run("three", "docB");
    expect(places()).toHaveLength(MAX_PLACES + 1);
    expect((await run("one")).documentId).toBe("docA");
    await connect(); // so that the pairing outlives the first agent
    await app("disconnect", { secret: SECRET, id });
    expect(places()).toEqual([]);
  });

  it("replaces a tab's old socket when it dials in again", async () => {
    const { access_token } = await connect();
    const o = await object();
    const b = o.tab("b");
    const dead = o.tab("a");
    const call = callTool(access_token, "add_box");
    await sent(dead);
    const again = o.tab("a");
    expect(dead.closedWith).toBe(1000);
    expect((await call).text).toContain("closed while running");
    expect(again.state!.driver).toBe(true);
    again.gone(); // the dead one hasn't gone yet, but b drives
    expect(b.state!.driver).toBe(true);
  });

  it("ignores an answer from a tab that wasn't asked", async () => {
    const { access_token } = await connect();
    const o = await object();
    const other = o.tab("x");
    const tab = o.tab("t");
    const call = callTool(access_token, "add_box");
    await sent(tab);
    other.say({ type: "result", id: tab.requests[0].id, ok: true, payload: { result: { content: [] } } });
    tab.answer("mine");
    expect((await call).text).toBe("mine");
  });
});

describe("protocol versions", () => {
  it("initialize agrees on a version it knows", async () => {
    const { access_token } = await connect();
    const ask = async (protocolVersion: string) =>
      (
        (await (await mcp(access_token, rpc("initialize", { protocolVersion }))).json()) as {
          result: { protocolVersion: string };
        }
      ).result.protocolVersion;
    expect(await ask("2025-06-18")).toBe("2025-06-18");
    expect(await ask("1999-01-01")).toBe("2025-11-25");
    expect((await mcp(access_token, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  });

  it("answers an unknown version or method the way each era expects", async () => {
    const { access_token } = await connect();
    const unknown = await mcp(access_token, rpc("tools/list"), { "mcp-protocol-version": "2031-01-01" });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: { code: -32022, data: { requested: "2031-01-01" } } });
    const legacy = await mcp(access_token, rpc("nope"));
    expect(await legacy.json()).toMatchObject({ error: { code: -32601 } });
    const modern = await mcp(
      access_token,
      rpc("nope", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }),
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "nope" },
    );
    expect(modern.status).toBe(404);
  });
});
