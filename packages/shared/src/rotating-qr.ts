/**
 * Rotating ticket QR (Req 3.4.1, 3.4.2, design §5.3). Works in browsers, React Native and Node
 * through Web Crypto, so the wallet can show codes offline from a cached secret.
 *
 * Payload: TKT1.<ticket id>.<step>.<code>, where step = floor(unix seconds / period) and
 * code = first 10 bytes of HMAC-SHA256(secret, "<ticket id>.<step>"), base64url.
 */

export const DEFAULT_QR_PERIOD_SEC = 20;

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function toArrayBuffer(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

function bytesToB64url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

type HmacKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;
const keyCache = new Map<string, Promise<HmacKey>>();
function hmacKey(secret: string): Promise<HmacKey> {
  let k = keyCache.get(secret);
  if (!k) {
    k = globalThis.crypto.subtle.importKey(
      "raw",
      toArrayBuffer(b64urlToBytes(secret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    keyCache.set(secret, k);
    if (keyCache.size > 500) keyCache.delete(keyCache.keys().next().value as string);
  }
  return k;
}

export function qrStep(nowMs: number, periodSec = DEFAULT_QR_PERIOD_SEC): number {
  return Math.floor(nowMs / 1000 / periodSec);
}

/** Seconds left before the code changes (for the countdown ring). */
export function qrSecondsLeft(nowMs: number, periodSec = DEFAULT_QR_PERIOD_SEC): number {
  return periodSec - Math.floor((nowMs / 1000) % periodSec);
}

export async function rotatingCode(
  secret: string,
  ticketId: string,
  step: number,
): Promise<string> {
  const sig = await globalThis.crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    new TextEncoder().encode(`${ticketId}.${step}`),
  );
  return bytesToB64url(new Uint8Array(sig).slice(0, 10));
}

export async function rotatingPayload(
  secret: string,
  ticketId: string,
  nowMs: number,
  periodSec = DEFAULT_QR_PERIOD_SEC,
): Promise<string> {
  const step = qrStep(nowMs, periodSec);
  return `TKT1.${ticketId}.${step}.${await rotatingCode(secret, ticketId, step)}`;
}

export interface ParsedRotating {
  ticketId: string;
  step: number;
  code: string;
}

export function parseRotating(payload: string): ParsedRotating | null {
  const m = /^TKT1\.([0-9a-f-]{36})\.(\d{1,12})\.([\w-]{13,14})$/.exec(payload.trim());
  return m ? { ticketId: m[1]!, step: Number(m[2]), code: m[3]! } : null;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Accept the current step and one either side (clock drift). Older codes are screenshots. */
export async function verifyRotating(
  p: ParsedRotating,
  secret: string,
  nowMs: number,
  periodSec = DEFAULT_QR_PERIOD_SEC,
): Promise<"ok" | "expired" | "bad"> {
  const now = qrStep(nowMs, periodSec);
  if (!timingSafeEqualStr(p.code, await rotatingCode(secret, p.ticketId, p.step))) return "bad";
  return Math.abs(p.step - now) <= 1 ? "ok" : "expired";
}
