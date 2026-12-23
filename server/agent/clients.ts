// OAuth clients: any agent may connect, so there is no list of known ones.
// A client is whatever its client_id says it is, in one of two forms:
//   https://…   a Client ID Metadata Document: fetched and checked here.
//   opc1.…      dynamic registration: the id IS the registration (name and
//               redirect addresses, encoded), so nothing is stored. It isn't
//               signed because registering is open to all: making an id up
//               gains nothing that asking for one wouldn't.
// Either way the name is the client's own claim. What protects the user is the
// redirect address, which the consent page shows.
import { b64urlDecode, b64urlEncode } from "../drive/crypto";

export interface Client {
  id: string;
  /** Self-declared; "" when it gave none. */
  name: string;
  redirectUris: string[];
}

const REGISTERED = "opc1.";
const MAX_ID = 4000;
const MAX_DOCUMENT = 64 * 1024;
const FETCH_TIMEOUT = 5000;

/** Schemes a browser gives a meaning of its own, and ones that open a browser
 *  at any address (`microsoft-edge:https://…`). Any other is an app's. The list
 *  can't be complete, which is why the consent page shows the whole address. */
const NOT_AN_APP =
  /^(?:https?|wss?|ftp|file|filesystem|blob|data|about|javascript|vbscript|view-source|mailto|tel|sms|chrome|edge|intent|googlechromes?|microsoft-edge.*|firefox.*|brave.*|opera.*|x-safari-.*|ms-.*|search-ms):$/;
/** Another address inside this one, percent-encoded or not. */
const EMBEDS_URL = /https?(?::|%3a)/i;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parse(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

/** Whether a client may ask to be answered at this address: https, this
 *  computer (a desktop app or command line), or an app's own link scheme. */
export function redirectAllowed(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2000 || uri.includes("#")) return false;
  const u = parse(uri);
  if (!u || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return !NOT_AN_APP.test(u.protocol) && !EMBEDS_URL.test(uri.slice(u.protocol.length));
}

/** Exact match, except that a loopback address may use any port (RFC 8252). */
export function redirectMatches(registered: string, asked: string): boolean {
  if (registered === asked) return true;
  const [a, b] = [parse(registered), parse(asked)];
  if (!a || !b || a.protocol !== "http:" || !LOOPBACK.has(a.hostname)) return false;
  a.port = b.port = "";
  return a.href === b.href;
}

/** Where an approval goes, in words for the consent page. */
export function redirectLabel(uri: string): string {
  const u = new URL(uri);
  if (u.protocol === "https:") return u.host;
  return u.protocol === "http:" ? "an app on this device" : `an app on this device (${u.href})`;
}

/** One line of plain text: no control or direction-changing characters. */
export const cleanName = (v: unknown) =>
  typeof v === "string"
    ? v
        .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
        .trim()
        .slice(0, 80)
    : "";

/** Dynamic registration (RFC 7591): null if the metadata is no good. */
export function registerClient(meta: unknown): Client | null {
  const m = (meta ?? {}) as { client_name?: unknown; redirect_uris?: unknown };
  const uris = m.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every(redirectAllowed)) return null;
  const name = cleanName(m.client_name);
  const id = REGISTERED + b64urlEncode(new TextEncoder().encode(JSON.stringify([name, ...uris])));
  return id.length <= MAX_ID ? { id, name, redirectUris: uris } : null;
}

function registeredClient(id: string): Client | null {
  try {
    const [name, ...uris] = JSON.parse(
      new TextDecoder().decode(b64urlDecode(id.slice(REGISTERED.length))),
    ) as unknown[];
    return uris.length && uris.every(redirectAllowed) ? { id, name: cleanName(name), redirectUris: uris } : null;
  } catch {
    return null;
  }
}

/** The document's address, if we're willing to fetch it: a public host name. */
function documentUrl(id: string, ownHost: string): URL | null {
  const u = parse(id);
  if (!u || u.protocol !== "https:" || u.pathname === "/" || u.hash || u.username || u.password || u.port) return null;
  const host = u.hostname;
  if (host === ownHost || !host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[")) return null;
  return /\.(?:local|localhost|internal)$/.test(host) ? null : u;
}

export async function loadClient(id: string, ownHost: string, doFetch: typeof fetch = fetch): Promise<Client | null> {
  if (!id || id.length > MAX_ID) return null;
  if (id.startsWith(REGISTERED)) return registeredClient(id);
  const url = documentUrl(id, ownHost);
  if (!url) return null;
  try {
    const res = await doFetch(url.href, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (res.status !== 200 || Number(res.headers.get("content-length") ?? 0) > MAX_DOCUMENT) return null;
    const text = await readUpTo(res.body, MAX_DOCUMENT);
    if (text === null) return null;
    const doc = JSON.parse(text) as { client_id?: unknown; client_name?: unknown; redirect_uris?: unknown };
    if (doc.client_id !== id || !Array.isArray(doc.redirect_uris)) return null;
    const redirectUris = doc.redirect_uris.filter(redirectAllowed);
    return redirectUris.length ? { id, name: cleanName(doc.client_name) || url.host, redirectUris } : null;
  } catch {
    return null;
  }
}

/** A body as text, or null once it passes `max` bytes. */
export async function readUpTo(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}
