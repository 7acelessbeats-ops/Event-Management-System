import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/** scrypt (memory-hard) password hashing. Format: scrypt$N$r$p$salt$hash (base64url). */
const N = 2 ** 15;
const R = 8;
const P = 1;
const KEYLEN = 32;

function scryptAsync(
  pw: string,
  salt: Buffer,
  keylen: number,
  opts: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pw, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

const opts = (n: number, r: number, p: number): ScryptOptions => ({
  N: n,
  r,
  p,
  maxmem: 128 * n * r * 2,
});

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw.normalize("NFKC"), salt, KEYLEN, opts(N, R, P));
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [n, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const salt = Buffer.from(parts[4]!, "base64url");
  const want = Buffer.from(parts[5]!, "base64url");
  const got = await scryptAsync(pw.normalize("NFKC"), salt, want.length, opts(n, r, p));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Stored-hash shape used to burn the same time when the user does not exist. */
export const DUMMY_HASH = `scrypt$${N}$${R}$${P}$${"A".repeat(22)}$${"A".repeat(43)}`;

const COMMON = new Set([
  "password",
  "password1",
  "password123",
  "123456789",
  "1234567890",
  "qwerty123",
  "qwertyuiop",
  "iloveyou",
  "admin12345",
  "welcome123",
  "letmein123",
  "football1",
  "sunshine1",
  "princess1",
  "monkey1234",
  "dragon1234",
  "11111111111",
  "abc1234567",
  "passw0rd1",
  "trustno1234",
]);

export type PasswordProblem = "too_short" | "too_long" | "too_common" | "contains_email";

/** NIST 800-63B style: length and a block list, no forced symbol rules. */
export function checkPasswordPolicy(pw: string, email?: string | null): PasswordProblem | null {
  if (pw.length < 10) return "too_short";
  if (pw.length > 128) return "too_long";
  const low = pw.toLowerCase();
  if (COMMON.has(low) || /^(.)\1+$/.test(pw)) return "too_common";
  const local = email?.split("@")[0]?.toLowerCase();
  if (local && local.length >= 4 && low.includes(local)) return "contains_email";
  return null;
}
