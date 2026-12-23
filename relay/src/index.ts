// The relay Worker: one Durable Object per pairing (a browser and the agents it
// approved). All the logic is in server/agent/relay.ts, unit-tested there; this
// adapts the Workers runtime to it. Reached only through the Pages project's
// RELAY binding (server/agent/http.ts): the Worker has no public address.
import { Relay, type Approval, type RelaySocket, type RelayStore } from "../../server/agent/relay";
import { readUpTo } from "../../server/agent/clients";
import {
  CLOSE_UNPAIRED,
  RELAY_PING,
  RELAY_PONG,
  RELAY_SUBPROTOCOL,
  type Manifest,
} from "../../src/agent/relayProtocol";

// The slice of the Workers runtime used here (the repo type-checks against the
// DOM's types, which don't have it).
interface State {
  storage: {
    kv: {
      get<T>(key: string): T | undefined;
      put(key: string, value: unknown): void;
      delete(key: string): boolean;
      list<T>(options: { prefix: string }): Iterable<[string, T]>;
    };
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    deleteAll(): Promise<void>;
  };
  acceptWebSocket(ws: RelaySocket): void;
  getWebSockets(): RelaySocket[];
  setWebSocketAutoResponse(pair: unknown): void;
  waitUntil(p: Promise<unknown>): void;
}
declare const WebSocketPair: new () => { 0: RelaySocket; 1: RelaySocket & { accept(): void } };
declare const WebSocketRequestResponsePair: new (request: string, response: string) => unknown;

const MAX_BODY = 16 * 1024 * 1024;
/** Tabs of one browser. Far more than anyone keeps open. */
const MAX_TABS = 50;

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

export class AgentRelay {
  private relay: Relay;

  constructor(private state: State) {
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(RELAY_PING, RELAY_PONG));
    const { storage } = state;
    const store: RelayStore = {
      get: (k) => storage.kv.get(k),
      put: (k, v) => storage.kv.put(k, v),
      delete: (k) => void storage.kv.delete(k),
      list: <T>(prefix: string) => [...storage.kv.list<T>({ prefix })],
    };
    this.relay = new Relay({
      store,
      sockets: () => state.getWebSockets(),
      setAlarm: (at) => state.waitUntil(storage.setAlarm(at)),
      wipe: () => {
        for (const [key] of store.list("")) store.delete(key);
        state.waitUntil(storage.deleteAlarm().then(() => storage.deleteAll()));
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pairing = url.searchParams.get("pairing")!;
    switch (url.pathname) {
      case "/ws":
        return this.connect();
      case "/mcp": {
        const h = request.headers;
        return this.relay.mcp(h.get("x-relay-token")!, h.get("x-relay-resource")!, h, () =>
          readUpTo(request.body, MAX_BODY),
        );
      }
      case "/approve": {
        const { approval, manifest } = (await request.json()) as { approval: Approval; manifest: Manifest };
        return json({ code: await this.relay.approve(pairing, approval, manifest) });
      }
      case "/token":
        return this.relay.token(pairing, (await request.json()) as Record<string, string>);
      case "/revoke":
        await this.relay.revokeToken(((await request.json()) as { secret: string }).secret);
        return json({});
      case "/disconnect":
        this.relay.disconnect(((await request.json()) as { id?: string }).id);
        return json({});
    }
    return new Response("Not found", { status: 404 });
  }

  private connect(): Response {
    const pair = new WebSocketPair();
    if (!this.relay.paired() || this.state.getWebSockets().length >= MAX_TABS) {
      // Accepted only to say why: a refused handshake tells the page nothing.
      pair[1].accept();
      if (this.relay.paired()) pair[1].close(1013, "too many tabs");
      else pair[1].close(CLOSE_UNPAIRED, "no agent has access");
    } else {
      this.state.acceptWebSocket(pair[1]);
    }
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: { "sec-websocket-protocol": RELAY_SUBPROTOCOL },
    } as ResponseInit);
  }

  webSocketMessage(ws: RelaySocket, data: string | ArrayBuffer): void {
    if (typeof data === "string") this.relay.onMessage(ws, data);
  }

  webSocketClose(ws: RelaySocket, code: number): void {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      /* already closed */
    }
    this.relay.onClose(ws);
  }

  webSocketError(ws: RelaySocket): void {
    this.relay.onClose(ws);
  }

  alarm(): void {
    this.relay.onAlarm();
  }
}

export default {
  fetch: () => new Response("Not found", { status: 404 }),
};
