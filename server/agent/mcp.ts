// The MCP server the relay speaks to agents: one JSON-RPC message in, one JSON
// answer out, no sessions and no streams. It serves both eras of the protocol:
// up to 2025-11-25 (an `initialize` handshake) and 2026-07-28 (stateless; each
// request names its version in `_meta`, mirrored in headers). Hand-written
// because the few methods needed cost less than an SDK's worth of schemas.
import type { Manifest } from "../../src/agent/relayProtocol";

export const MODERN_VERSION = "2026-07-28";
/** Newest first: what `initialize` offers a client asking for anything else. */
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED = [MODERN_VERSION, ...LEGACY_VERSIONS];

const META = "io.modelcontextprotocol/";
const SERVER_INFO = {
  name: "open-poly",
  title: "Open Poly",
  version: "1.0.0",
  websiteUrl: "https://openpoly.dev",
};

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

export interface McpHost {
  manifest(): Manifest | undefined;
  /** Run a tool in the tab. Resolves with a CallToolResult; never rejects. */
  callTool(name: string, args: Record<string, unknown>, call: CallId): Promise<unknown>;
  /** The agent gave up on a call. */
  cancel?(call: CallId): void;
  /** A client introduced itself (its `clientInfo`). */
  onClient?(name: string): void;
}

/** Which call, as the agent numbers them. Every conversation counts from the
 *  start, and they can share one grant, so the number needs its session. */
export interface CallId {
  session: string | null;
  request: string | number;
  /** Fires when the agent drops the request (see `untilDropped`). */
  signal?: AbortSignal;
}

interface Rpc {
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** The relay failed with a call under way. */
export const interrupted = (id?: string | number | null) =>
  rpcError(
    500,
    id,
    -32603,
    "The connection to Open Poly was interrupted. A change may or may not have been made: call get_scene_summary before trying it again.",
  );

export const rpcError = (
  status: number,
  id: string | number | null | undefined,
  code: number,
  message: string,
  data?: unknown,
) =>
  reply(status, {
    jsonrpc: "2.0",
    ...(id === undefined || id === null ? {} : { id }),
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `Mcp-Name` as sent: plain, or base64 between `=?base64?` and `?=`. */
function decodeHeader(value: string | null): string | null {
  const m = value === null ? null : /^=\?base64\?(.*)\?=$/.exec(value);
  if (!m) return value;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Why a 2026-07-28 request's headers don't match its body, or null. */
function headerProblem(headers: Headers, version: string, rpc: Rpc): string | null {
  if (headers.get("mcp-protocol-version") !== version)
    return "MCP-Protocol-Version header doesn't match the protocol version in _meta";
  if (headers.get("mcp-method") !== rpc.method) return "Mcp-Method header doesn't match the method";
  const named =
    rpc.method === "tools/call" || rpc.method === "prompts/get"
      ? rpc.params?.name
      : rpc.method === "resources/read"
        ? rpc.params?.uri
        : undefined;
  if (named !== undefined && decodeHeader(headers.get("mcp-name")) !== named)
    return "Mcp-Name header doesn't match the request";
  return null;
}

/** How often a waiting answer is checked on. */
const BEAT = 1000;

/** Answer with `work` (which must not reject), or call `drop` if the agent hangs up first. The runtime
 *  doesn't tell a Durable Object that a request was dropped. But a streamed
 *  answer is cancelled once writing to it fails, so one that takes a while
 *  starts with spaces, which JSON allows. */
async function untilDropped(work: Promise<Response>, drop: () => void): Promise<Response> {
  let beat: ReturnType<typeof setInterval> | undefined;
  const slow = new Promise<null>((resolve) => (beat = setInterval(() => resolve(null), BEAT)));
  const quick = await Promise.race([work, slow]);
  clearInterval(beat);
  if (quick) return quick;
  const text = new TextEncoder();
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      beat = setInterval(() => stream.enqueue(text.encode(" ")), BEAT);
      void work.then(async (res) => {
        clearInterval(beat);
        const answer = await res.text();
        if (!open) return;
        stream.enqueue(text.encode(answer));
        stream.close();
      });
    },
    cancel() {
      open = false;
      clearInterval(beat);
      drop();
    },
  });
  return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export async function handleMcp(headers: Headers, bodyText: string, host: McpHost): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return rpcError(400, null, -32700, "Parse error");
  }
  const rpc = parsed as Rpc;
  if (!isObject(parsed) || typeof rpc.method !== "string") {
    return rpcError(400, null, INVALID_REQUEST, "Expected a single JSON-RPC request or notification.");
  }
  const session = headers.get("mcp-session-id");
  if (rpc.id === undefined || rpc.id === null) {
    const request = isObject(rpc.params) ? rpc.params.requestId : undefined;
    if (rpc.method === "notifications/cancelled" && (typeof request === "string" || typeof request === "number")) {
      host.cancel?.({ session, request });
    }
    return new Response(null, { status: 202 }); // notifications need no answer
  }
  if (rpc.params !== undefined && !isObject(rpc.params)) {
    return rpcError(400, rpc.id, INVALID_PARAMS, "params must be an object");
  }

  const id = rpc.id;
  const params = rpc.params ?? {};
  const meta = isObject(params._meta) ? params._meta : {};
  const metaVersion = meta[`${META}protocolVersion`];
  const headerVersion = headers.get("mcp-protocol-version");
  const version = typeof metaVersion === "string" ? metaVersion : headerVersion;
  if (rpc.method !== "initialize" && version && !SUPPORTED.includes(version)) {
    return rpcError(400, id, UNSUPPORTED_VERSION, `Unsupported protocol version ${version}`, {
      supported: SUPPORTED,
      requested: version,
    });
  }
  const modern = version === MODERN_VERSION && rpc.method !== "initialize";
  if (modern) {
    const problem =
      metaVersion === undefined
        ? "the protocol version is missing from _meta"
        : headerProblem(headers, MODERN_VERSION, rpc);
    if (problem) return rpcError(400, id, HEADER_MISMATCH, `Header mismatch: ${problem}`);
  }

  const result = (value: Record<string, unknown>) =>
    reply(200, {
      jsonrpc: "2.0",
      id,
      result: modern ? { resultType: "complete", _meta: { [`${META}serverInfo`]: SERVER_INFO }, ...value } : value,
    });
  /** For lists and reads, which 2026-07-28 clients may cache. Short: a new
   *  build of the app can change them. */
  const cacheable = (value: Record<string, unknown>) =>
    result(modern ? { ttlMs: 60_000, cacheScope: "private", ...value } : value);
  const bad = (message: string) => rpcError(modern ? 400 : 200, id, INVALID_PARAMS, message);

  const introduce = (info: unknown) => {
    if (!isObject(info)) return;
    const name = typeof info.title === "string" && info.title ? info.title : info.name;
    if (typeof name === "string" && name) host.onClient?.(name);
  };
  introduce(rpc.method === "initialize" ? params.clientInfo : meta[`${META}clientInfo`]);

  const m = host.manifest();
  const capabilities = { tools: {}, resources: {}, prompts: {} };
  switch (rpc.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const res = result({
        protocolVersion: LEGACY_VERSIONS.includes(asked as string) ? asked : LEGACY_VERSIONS[0],
        capabilities,
        serverInfo: SERVER_INFO,
        ...(m ? { instructions: m.instructions } : {}),
      });
      // Not a session with any state: only a label that tells one conversation's
      // calls from another's, so nothing checks that it's one we gave out.
      res.headers.set("mcp-session-id", crypto.randomUUID());
      return res;
    }
    case "server/discover":
      return cacheable({
        supportedVersions: SUPPORTED,
        capabilities,
        ...(m ? { instructions: m.instructions } : {}),
      });
    case "ping":
      return result({});
    case "tools/list":
      return cacheable({ tools: m?.tools ?? [] });
    case "tools/call": {
      const { name, arguments: args = {} } = params;
      if (typeof name !== "string" || !isObject(args)) return bad("tools/call needs a name and an arguments object");
      if (m && !m.tools.some((t) => t.name === name)) return bad(`Unknown tool: ${name}`);
      const call = async (signal?: AbortSignal) =>
        result((await host.callTool(name, args, { session, request: id, signal })) as Record<string, unknown>);
      // Dropping the request is how a 2026-07-28 client cancels. For older ones
      // a lost connection isn't a cancel: they send a notification.
      if (!modern) return call();
      const dropped = new AbortController();
      return untilDropped(
        call(dropped.signal).catch(() => interrupted(id)),
        () => dropped.abort(),
      );
    }
    case "resources/list":
      return cacheable({ resources: m ? [m.guide.resource] : [] });
    case "resources/templates/list":
      return cacheable({ resourceTemplates: [] });
    case "resources/read":
      if (!m || params.uri !== m.guide.resource.uri) return bad(`Resource not found: ${String(params.uri)}`);
      return cacheable({
        contents: [{ uri: m.guide.resource.uri, mimeType: m.guide.resource.mimeType, text: m.guide.text }],
      });
    case "prompts/list":
      return cacheable({ prompts: m ? [m.guide.prompt] : [] });
    case "prompts/get":
      if (!m || params.name !== m.guide.prompt.name) return bad(`Unknown prompt: ${String(params.name)}`);
      return result({ messages: [{ role: "user", content: { type: "text", text: m.guide.text } }] });
    default:
      return rpcError(modern ? 404 : 200, id, METHOD_NOT_FOUND, `Method not found: ${rpc.method}`);
  }
}
