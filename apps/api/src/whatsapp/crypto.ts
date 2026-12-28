import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  privateDecrypt,
  type KeyObject,
} from "node:crypto";
import { safeEqual } from "../auth/crypto.js";

/** X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(app secret, raw body) (Req 4.4.1). */
export function metaSignature(appSecret: string, raw: Buffer | string): string {
  return "sha256=" + createHmac("sha256", appSecret).update(raw).digest("hex");
}

export function verifyMetaSignature(
  appSecret: string,
  raw: Buffer,
  header: string | undefined,
): boolean {
  if (!header || !header.startsWith("sha256=")) return false;
  return safeEqual(header, metaSignature(appSecret, raw));
}

export interface FlowEnvelope {
  encrypted_flow_data: string;
  encrypted_aes_key: string;
  initial_vector: string;
}

export interface DecryptedFlow {
  body: {
    version?: string;
    action: string;
    screen?: string;
    data?: Record<string, unknown>;
    flow_token?: string;
  };
  aesKey: Buffer;
  iv: Buffer;
}

export class FlowDecryptError extends Error {}

/** Meta Flows endpoint crypto: RSA-OAEP(SHA-256) wraps an AES-128-GCM key (design §5.7). */
export function decryptFlow(env: FlowEnvelope, privateKey: KeyObject): DecryptedFlow {
  try {
    const aesKey = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      Buffer.from(env.encrypted_aes_key, "base64"),
    );
    const data = Buffer.from(env.encrypted_flow_data, "base64");
    const iv = Buffer.from(env.initial_vector, "base64");
    const d = createDecipheriv("aes-128-gcm", aesKey, iv);
    d.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]).toString(
      "utf8",
    );
    return { body: JSON.parse(plain), aesKey, iv };
  } catch {
    throw new FlowDecryptError("Could not decrypt Flow request");
  }
}

/** Response uses the same key and the bit-flipped IV, base64(ciphertext | tag). */
export function encryptFlowResponse(obj: unknown, aesKey: Buffer, iv: Buffer): string {
  const flipped = Buffer.from(iv.map((b) => ~b & 0xff));
  const c = createCipheriv("aes-128-gcm", aesKey, flipped);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return Buffer.concat([ct, c.getAuthTag()]).toString("base64");
}

/** Flow token binds a Flow session to one event and one phone, so it cannot be replayed elsewhere. */
export function flowToken(secret: string, eventId: string, phone: string): string {
  const digits = phone.replace(/\D/g, "");
  const sig = createHmac("sha256", secret)
    .update(`flow:${eventId}:${digits}`)
    .digest("base64url")
    .slice(0, 22);
  return `${eventId}.${digits}.${sig}`;
}

export function readFlowToken(
  secret: string,
  token: string | undefined,
): { eventId: string; phone: string } | null {
  const m = /^([0-9a-f-]{36})\.(\d{7,15})\.([\w-]{22})$/.exec(token ?? "");
  if (!m) return null;
  return safeEqual(flowToken(secret, m[1]!, `+${m[2]}`), token!)
    ? { eventId: m[1]!, phone: `+${m[2]}` }
    : null;
}
