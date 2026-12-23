// @vitest-environment jsdom
// What the tab does with requests nobody is waiting for any more.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, type BridgeRequest } from "./bridgeClient";

class FakeWebSocket {
  static OPEN = 1;
  static last: FakeWebSocket;
  readyState = 1;
  sent: { id?: string }[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number }) => void;
  constructor() {
    FakeWebSocket.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as { id?: string });
  }
  close() {}
  receive(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

describe("BridgeClient", () => {
  let ran: string[];
  let finish: () => void;
  let ws: FakeWebSocket;
  let client: BridgeClient;
  const idle = () => new Promise((r) => setTimeout(r));
  beforeEach(() => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    ran = [];
    client = new BridgeClient({
      url: "ws://x",
      hello: () => ({ type: "hello" }),
      onRequest: (r: BridgeRequest) => {
        ran.push(r.id);
        return new Promise<void>((resolve) => (finish = resolve));
      },
    });
    client.start();
    ws = FakeWebSocket.last;
    ws.onopen?.();
    for (const id of ["1", "2", "3"]) ws.receive({ type: "request", id, kind: "tool", payload: {} });
    return () => client.close();
  });

  it("skips a cancelled request that hasn't started", async () => {
    ws.receive({ type: "cancel", id: "2" });
    finish();
    await idle();
    expect(ran).toEqual(["1", "3"]);
  });

  it("drops the waiting ones when the connection goes", async () => {
    ws.onclose?.({ code: 1006 });
    finish();
    await idle();
    expect(ran).toEqual(["1"]);
  });
});

describe("reconnecting", () => {
  const MAX = 5 * 60_000;
  const off = vi.fn();
  let tries: number;
  let client: BridgeClient;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5); // waits exactly the backoff
    tries = 0;
    class Counting extends FakeWebSocket {
      constructor() {
        super();
        tries++;
      }
    }
    vi.stubGlobal("WebSocket", Counting);
    client = new BridgeClient({
      url: "ws://x",
      hello: () => ({}),
      onRequest: () => null,
      maxBackoffMs: MAX,
      final: { 4002: off },
    });
    client.start();
    return () => {
      client.close();
      vi.restoreAllMocks();
      vi.useRealTimers();
    };
  });
  const drop = () => FakeWebSocket.last.onclose?.({ code: 1006 });
  /** Fail `n` times in a row, waiting out each delay. */
  const fail = (n: number) => {
    for (let i = 0; i < n; i++) {
      drop();
      vi.advanceTimersByTime(MAX);
    }
  };

  it("slows down to one try per maximum wait, and never gives up", () => {
    fail(20);
    expect(tries).toBe(21);
    drop();
    vi.advanceTimersByTime(MAX - 1);
    expect(tries).toBe(21);
    vi.advanceTimersByTime(1);
    expect(tries).toBe(22);
  });

  it("tries at once when the tab is shown or the network returns, but only if it's waiting", () => {
    fail(20);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(tries).toBe(21); // still busy with the last try
    drop();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(tries).toBe(22);
    drop();
    window.dispatchEvent(new Event("online"));
    expect(tries).toBe(23);
    drop();
    vi.advanceTimersByTime(1000); // and quickly again if that was too early
    expect(tries).toBe(24);
    client.close();
    window.dispatchEvent(new Event("online"));
    expect(tries).toBe(24);
  });

  it("stops for good at a final close code", () => {
    FakeWebSocket.last.onopen?.();
    FakeWebSocket.last.onclose?.({ code: 4002 });
    expect(off).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10 * MAX);
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(tries).toBe(1);
  });

  it("starts afresh after a connection that lasted, not one that was closed at once", () => {
    fail(20);
    FakeWebSocket.last.onopen?.();
    drop();
    vi.advanceTimersByTime(1000);
    expect(tries).toBe(21);
    vi.advanceTimersByTime(MAX);
    expect(tries).toBe(22);
    FakeWebSocket.last.onopen?.();
    vi.advanceTimersByTime(60_000);
    drop();
    vi.advanceTimersByTime(1000);
    expect(tries).toBe(23);
  });
});
