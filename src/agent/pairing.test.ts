// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { endPairing, keepPairing, pairingSecret, settleDisconnects } from "./pairing";

beforeEach(() => localStorage.clear());

it("disconnects at once, and tells the server as soon as it can", async () => {
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fetch);
  keepPairing("secret");

  fetch.mockRejectedValueOnce(new TypeError("offline"));
  await endPairing("secret");
  expect(pairingSecret()).toBeNull();

  fetch.mockResolvedValueOnce(new Response("", { status: 502 }));
  await settleDisconnects();

  fetch.mockResolvedValueOnce(new Response("{}"));
  await settleDisconnects();
  expect(JSON.parse(fetch.mock.calls.at(-1)![1].body as string)).toEqual({ secret: "secret" });
  expect(localStorage.length).toBe(0);

  await settleDisconnects();
  expect(fetch).toHaveBeenCalledTimes(3);
});
