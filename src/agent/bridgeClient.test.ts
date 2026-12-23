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
