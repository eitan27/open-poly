// The relay's credentials: "<kind>.<pairing id>.<random>". The pairing id (the
// SHA-256 of the browser's secret, base64url) says which Durable Object to
// ask; the random part is what it checks, against a hash. The id alone is no
// use to anyone. Nothing is signed, so there's no server key to set up or leak.
import { b64urlEncode } from "../drive/crypto";

const ID = "[A-Za-z0-9_-]{43}"; // 32 bytes, base64url
/** The browser's pairing secret: 32 random bytes, base64url. */
const SECRET_RE = new RegExp(`^${ID}$`);

const make = (kind: string) => (pairing: string, secret: string) => `${kind}.${pairing}.${secret}`;
export const accessToken = make("opa");
export const refreshToken = make("opr");
export const authCode = make("opc");

export function parseCredential(kind: "opa" | "opr" | "opc", value: string | null | undefined) {
  const m = new RegExp(`^${kind}\\.(${ID})\\.(${ID})$`).exec(value ?? "");
  return m ? { pairing: m[1], secret: m[2] } : null;
}

export async function sha256B64url(text: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** The pairing id of a browser's secret, or null if it isn't one. */
export async function pairingId(secret: unknown): Promise<string | null> {
  return typeof secret === "string" && SECRET_RE.test(secret) ? sha256B64url(secret) : null;
}
