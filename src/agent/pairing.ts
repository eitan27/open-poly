// This browser's pairing with its agents (docs/MCP-RELAY-DESIGN.md): a random
// secret, made when the user first allows an agent and kept until they
// disconnect the last one. Holding it is what makes a tab this browser's, so
// it's only ever sent to Open Poly's own relay. In localStorage, which the
// browser's other tabs hear about: allow an agent in one tab and the ones
// already open connect.
import { b64urlEncode } from "../../server/drive/crypto";
import { READ_ONLY } from "../share/viewMode";

const KEY = "openpoly.agentPairing";
const listeners = new Set<() => void>();

/** The secret, or null: no agent is connected to this browser. */
export function pairingSecret(): string | null {
  if (READ_ONLY || typeof localStorage === "undefined") return null;
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null; // storage is blocked
  }
}

export const newPairingSecret = () => b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));

/** Keep a secret the relay has approved an agent for. Not before: a tab that
 *  dialled in with it early would be told nobody has access, and forget it.
 *  Throws if the browser won't store it. */
export function keepPairing(secret: string): void {
  if (pairingSecret() === secret) return;
  localStorage.setItem(KEY, secret);
  listeners.forEach((l) => l());
}

/** Forget the pairing (only if it's still `secret`: it may have been replaced
 *  since the caller read it). */
export function forgetPairing(secret: string): void {
  if (pairingSecret() !== secret) return;
  localStorage.removeItem(KEY);
  listeners.forEach((l) => l());
}

const LEAVING = "openpoly.agentDisconnects";

function leaving(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(LEAVING) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

/** Disconnect every agent. It holds at once, server or no server: without the
 *  secret no tab answers them. The server is told to delete their records, and
 *  the secret kept (for that only) until it has. */
export async function endPairing(secret: string): Promise<void> {
  try {
    localStorage.setItem(LEAVING, JSON.stringify([...new Set([...leaving(), secret])]));
  } catch {
    /* storage is full: the attempt below is then the only one */
  }
  forgetPairing(secret);
  await settleDisconnects([secret]);
}

/** Tell the server about disconnects it hasn't confirmed. */
export async function settleDisconnects(secrets = READ_ONLY ? [] : leaving()): Promise<void> {
  for (const secret of secrets) {
    if (!(await requestDisconnect(secret))) continue;
    const left = leaving().filter((s) => s !== secret);
    if (left.length) localStorage.setItem(LEAVING, JSON.stringify(left));
    else localStorage.removeItem(LEAVING);
  }
}

/** Ask the server to disconnect one agent, or (no id) all. Whether it did. */
export async function requestDisconnect(secret: string, id?: string): Promise<boolean> {
  try {
    const res = await fetch("/api/agent/disconnect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret, id }),
    });
    return res.ok;
  } catch {
    return false; // offline
  }
}

export function subscribePairing(listener: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}
