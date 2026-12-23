// Browser side of the agent bridge. The tab can't be listened to, so it dials
// OUT — to the local Node hub (protocol.ts), or to the hosted relay
// (relayProtocol.ts) — announces itself (`hello`), then services `request`
// messages and replies with `result`. Requests are processed **strictly one at
// a time** (await each before the next) — React state + kernel regen are async,
// so request N+1 must observe request N. Reconnects with capped backoff so it
// latches on whenever the other end appears (and survives its restarts).

export type BridgeStatus = "disconnected" | "connecting" | "connected";

/** What both ends' `request` messages have in common. */
export interface BridgeRequest {
  type: "request";
  id: string;
  kind: string;
  payload: unknown;
}

export interface BridgeClientOptions<R extends BridgeRequest = BridgeRequest> {
  url: string;
  /** WebSocket subprotocols to offer. */
  protocols?: string[];
  /** The first message, made afresh for each connection. */
  hello: () => object;
  /** Handle a request; what it resolves with is the result's payload. */
  onRequest: (req: R) => unknown | Promise<unknown>;
  /** Any other message. */
  onMessage?: (msg: { type?: string }) => void;
  /** Connection-status changes (drives the "Agent connected" badge). */
  onStatus?: (status: BridgeStatus) => void;
  /** Keep the connection alive: send this text every so often, and treat
   *  silence in return as a dead connection. */
  ping?: { text: string; everyMs: number };
  /** The longest wait between tries (default 10 s). */
  maxBackoffMs?: number;
  /** A close code that means "don't come back", and what to do then. */
  final?: { code: number; then: () => void };
}

const MIN_BACKOFF = 1000;
const MAX_BACKOFF = 10000;
/** A connection that lasted this long worked; the next loss starts afresh. */
const STABLE_MS = 30_000;

export class BridgeClient<R extends BridgeRequest = BridgeRequest> {
  private ws: WebSocket | null = null;
  private status: BridgeStatus = "disconnected";
  private backoff = MIN_BACKOFF;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private openedAt = Infinity;
  // Serial request pipeline: requests append here and drain one at a time.
  private queue: R[] = [];
  private draining = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private opts: BridgeClientOptions<R>) {}

  /** Begin connecting (and auto-reconnecting until `close()`). */
  start(): void {
    this.closed = false;
    window.addEventListener("online", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisible);
    this.connect();
  }

  /** Stop for good — no further reconnects. */
  close(): void {
    this.closed = true;
    this.stopListening();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.queue = [];
    this.stopPing();
    this.ws?.close();
    this.ws = null;
    this.setStatus("disconnected");
  }

  getStatus(): BridgeStatus {
    return this.status;
  }

  private setStatus(s: BridgeStatus): void {
    if (s === this.status) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private connect(): void {
    if (this.closed) return;
    this.setStatus("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.url, this.opts.protocols);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.openedAt = Date.now();
      this.setStatus("connected");
      this.send(this.opts.hello());
      this.startPing(ws);
    };

    ws.onmessage = (ev) => {
      this.heard = true;
      let msg: unknown;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
      } catch {
        return; // ignore non-JSON frames
      }
      if (msg && typeof msg === "object" && (msg as { type?: string }).type === "request") {
        this.queue.push(msg as R);
        void this.drain();
      } else if (msg && typeof msg === "object" && (msg as { type?: string }).type === "cancel") {
        this.queue = this.queue.filter((r) => r.id !== (msg as { id?: string }).id);
      } else if (msg && typeof msg === "object") {
        this.opts.onMessage?.(msg);
      }
    };

    ws.onerror = () => {
      // onclose follows; reconnect is scheduled there.
    };

    ws.onclose = (ev) => {
      // One this client already gave up on (close(), or a dead connection).
      if (this.ws !== ws) return;
      this.ws = null;
      this.lost();
      if (this.opts.final && ev.code === this.opts.final.code) {
        this.closed = true;
        this.stopListening();
        this.opts.final.then();
        return;
      }
      this.scheduleReconnect();
    };
  }

  /** The connection is gone. Whoever asked has been told the calls failed, so
   *  the ones still waiting must not run behind their back. */
  private lost(): void {
    this.queue = [];
    this.stopPing();
    // Not as soon as it opens: one that's closed again at once must wait too.
    if (Date.now() - this.openedAt >= STABLE_MS) this.backoff = MIN_BACKOFF;
    this.openedAt = Infinity;
    this.setStatus("disconnected");
  }

  /** Whether anything arrived since the last ping. */
  private heard = true;

  private startPing(ws: WebSocket): void {
    const ping = this.opts.ping;
    if (!ping) return;
    this.heard = true;
    this.pingTimer = setInterval(() => {
      if (!this.heard) {
        // The network went away without a word (sleep, a changed Wi-Fi). Its
        // close event can take minutes, so don't wait for it.
        this.ws = null;
        ws.close();
        this.lost();
        this.scheduleReconnect();
        return;
      }
      this.heard = false;
      if (ws.readyState === WebSocket.OPEN) ws.send(ping.text);
    }, ping.everyMs);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    // Spread out, so that tabs cut off together don't all come back together.
    const delay = this.backoff * (0.75 + Math.random() / 2);
    this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? MAX_BACKOFF);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  // The user is back at this tab, or the network is: don't sit out the wait.
  private onVisible = (): void => {
    if (document.visibilityState === "visible") this.retryNow();
  };
  private onOnline = (): void => {
    this.backoff = MIN_BACKOFF; // the first try can come too early
    this.retryNow();
  };

  private retryNow(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.connect();
  }

  private stopListening(): void {
    window.removeEventListener("online", this.onOnline);
    document.removeEventListener("visibilitychange", this.onVisible);
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const req = this.queue.shift()!;
        await this.handle(req);
      }
    } finally {
      this.draining = false;
    }
  }

  private async handle(req: R): Promise<void> {
    const reply = { type: "result", id: req.id };
    try {
      this.send({ ...reply, ok: true, payload: await this.opts.onRequest(req) });
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      this.send({ ...reply, ok: false, error: { message, kind: "invalid_op" } });
    }
  }

  send(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
