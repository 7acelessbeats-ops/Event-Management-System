import { randomInt } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { AppError } from "@ep/shared";
import type { Queryable } from "@ep/db";
import { CONFIG, NOTIFIER } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import type { Notifier } from "../common/notifier.js";
import type { AuthUser } from "../common/auth-types.js";
import { TokenService } from "./token.service.js";
import { decrypt, encrypt, hmac, randomToken, safeEqual, sha256 } from "./crypto.js";
import { newTotpSecret, otpauthUrl, verifyTotp } from "./totp.js";
import { checkPasswordPolicy, DUMMY_HASH, hashPassword, verifyPassword } from "./password.js";

const MAX_OTP_PER_WINDOW = 5;
const OTP_WINDOW_MIN = 15;
const MAX_OTP_ATTEMPTS = 5;
const MAX_PASSWORD_FAILS = 5;
const PASSWORD_LOCK_MIN = 15;

export type Destination = { kind: "email"; value: string } | { kind: "phone"; value: string };

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  userId: string;
}

interface UserRow {
  id: string;
  is_platform_admin: boolean;
  mfa_enabled: boolean;
  mfa_secret_enc: string | null;
  email: string | null;
}

export function normalizeDestination(d: Destination): Destination {
  return d.kind === "email" ? { kind: "email", value: d.value.trim().toLowerCase() } : d;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(TokenService) private readonly tokens: TokenService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
  ) {}

  private codeHash(challengeId: string, code: string) {
    return hmac(this.config.otpPepper, `${challengeId}:${code}`);
  }

  /** Send a 6-digit sign-in code by email or SMS. Rate-limited per destination. */
  async requestOtp(
    raw: Destination,
  ): Promise<{ challengeId: string; expiresAt: string; devCode?: string }> {
    const dest = normalizeDestination(raw);
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const out = await this.dbs.anonymous(async (tx) => {
      const { rows } = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM otp_challenges
          WHERE destination = $1 AND created_at > now() - make_interval(mins => $2)`,
        [dest.value, OTP_WINDOW_MIN],
      );
      if ((rows[0]?.n ?? 0) >= MAX_OTP_PER_WINDOW) {
        throw new AppError("OTP_LOCKED", "Too many codes requested. Try again later.");
      }
      const ins = await tx.query<{ id: string; expires_at: Date }>(
        `INSERT INTO otp_challenges (destination, purpose, code_hash, expires_at)
         VALUES ($1, 'login', 'pending', now() + make_interval(secs => $2)) RETURNING id, expires_at`,
        [dest.value, this.config.otpTtlSec],
      );
      const row = ins.rows[0]!;
      await tx.query("UPDATE otp_challenges SET code_hash = $2 WHERE id = $1", [
        row.id,
        this.codeHash(row.id, code),
      ]);
      return { challengeId: row.id, expiresAt: new Date(row.expires_at).toISOString() };
    });
    await this.notifier.send({ to: dest.value, template: "otp", data: { code } });
    return this.config.echoOtp ? { ...out, devCode: code } : out;
  }

  /** Check the code, then find or create the user and open a session. */
  async verifyOtp(
    challengeId: string,
    code: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<TokenPair> {
    const result = await this.dbs.anonymous(async (tx) => {
      const { rows } = await tx.query<{
        destination: string;
        code_hash: string;
        attempts: number;
        expired: boolean;
        consumed_at: Date | null;
      }>(
        `SELECT destination, code_hash, attempts, expires_at < now() AS expired, consumed_at
           FROM otp_challenges WHERE id = $1 FOR UPDATE`,
        [challengeId],
      );
      const ch = rows[0];
      if (!ch || ch.consumed_at || ch.expired)
        return { ok: false as const, reason: "OTP_INVALID" as const };
      if (ch.attempts >= MAX_OTP_ATTEMPTS)
        return { ok: false as const, reason: "OTP_LOCKED" as const };
      if (!safeEqual(ch.code_hash, this.codeHash(challengeId, code))) {
        // Commit the failed attempt; the error is thrown after the transaction.
        await tx.query("UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1", [
          challengeId,
        ]);
        return {
          ok: false as const,
          reason:
            ch.attempts + 1 >= MAX_OTP_ATTEMPTS
              ? ("OTP_LOCKED" as const)
              : ("OTP_INVALID" as const),
        };
      }
      await tx.query("UPDATE otp_challenges SET consumed_at = now() WHERE id = $1", [challengeId]);
      const user = await this.findOrCreateUser(tx, ch.destination);
      await tx.query("SELECT link_guest_purchases($1)", [user.id]); // guest tickets join the account (Req 1.6.6)
      const session = await this.openSession(tx, user.id, meta);
      await audit(tx, null, {
        tenantId: null,
        action: "auth.login",
        entity: "user",
        entityId: user.id,
        ip: meta.ip,
      });
      return { ok: true as const, user, session };
    });
    if (!result.ok) {
      throw new AppError(
        result.reason,
        result.reason === "OTP_LOCKED" ? "Too many wrong codes" : "Code is wrong or expired",
      );
    }
    const access = await this.tokens.issue({
      userId: result.user.id,
      sessionId: result.session.id,
      mfa: false,
      isPlatformAdmin: result.user.is_platform_admin,
    });
    return {
      accessToken: access.token,
      refreshToken: result.session.refresh,
      expiresIn: access.expiresIn,
      userId: result.user.id,
    };
  }

  private async findOrCreateUser(tx: Queryable, destination: string): Promise<UserRow> {
    const isEmail = destination.includes("@");
    const col = isEmail ? "email" : "phone_e164";
    const verified = isEmail ? "email_verified_at" : "phone_verified_at";
    const where = isEmail ? "lower(email) = $1" : "phone_e164 = $1";
    const found = await tx.query<UserRow>(
      `UPDATE users SET ${verified} = coalesce(${verified}, now()), updated_at = now()
        WHERE ${where} RETURNING id, is_platform_admin, mfa_enabled, mfa_secret_enc, email`,
      [destination],
    );
    if (found.rows[0]) return found.rows[0];
    const ins = await tx.query<UserRow>(
      `INSERT INTO users (${col}, ${verified}) VALUES ($1, now())
       RETURNING id, is_platform_admin, mfa_enabled, mfa_secret_enc, email`,
      [destination],
    );
    return ins.rows[0]!;
  }

  private async openSession(
    tx: Queryable,
    userId: string,
    meta: { ip?: string; userAgent?: string },
  ) {
    const refresh = randomToken();
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO sessions (user_id, refresh_token_hash, expires_at, ip, user_agent)
       VALUES ($1, $2, now() + make_interval(days => $3), $4, $5) RETURNING id`,
      [
        userId,
        sha256(refresh),
        this.config.refreshTtlDays,
        meta.ip ?? null,
        meta.userAgent?.slice(0, 300) ?? null,
      ],
    );
    return { id: rows[0]!.id, refresh };
  }

  /** Rotate the refresh token. A reused (old) token finds nothing and fails. */
  async refresh(refreshToken: string): Promise<TokenPair> {
    const next = randomToken();
    const row = await this.dbs.anonymous(async (tx) => {
      const { rows } = await tx.query<{ id: string; user_id: string; is_platform_admin: boolean }>(
        `UPDATE sessions s SET refresh_token_hash = $2
          FROM users u
         WHERE s.refresh_token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.id = s.user_id
         RETURNING s.id, s.user_id, u.is_platform_admin`,
        [sha256(refreshToken), sha256(next)],
      );
      return rows[0];
    });
    if (!row) throw new AppError("UNAUTHENTICATED", "Refresh token is not valid");
    const access = await this.tokens.issue({
      userId: row.user_id,
      sessionId: row.id,
      mfa: false,
      isPlatformAdmin: row.is_platform_admin,
    });
    return {
      accessToken: access.token,
      refreshToken: next,
      expiresIn: access.expiresIn,
      userId: row.user_id,
    };
  }

  async logout(auth: AuthUser): Promise<void> {
    await this.dbs.forUser(auth, (tx) =>
      tx.query("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2", [
        auth.sessionId,
        auth.userId,
      ]),
    );
  }

  /** Is the session behind this token still live? Called on every request. */
  async sessionIsActive(auth: AuthUser): Promise<boolean> {
    const { rows } = await this.dbs.forUser(auth, (tx) =>
      tx.query(
        "SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()",
        [auth.sessionId, auth.userId],
      ),
    );
    return rows.length > 0;
  }

  /** Check a code sent to `destination` without signing in (transfers, resends). Wrong tries count. */
  async confirmCode(challengeId: string, code: string, destination: string): Promise<void> {
    const res = await this.dbs.anonymous(async (tx) => {
      const ch = (
        await tx.query<{
          destination: string;
          code_hash: string;
          attempts: number;
          expired: boolean;
          consumed: boolean;
        }>(
          "SELECT destination, code_hash, attempts, expires_at < now() AS expired, consumed_at IS NOT NULL AS consumed FROM otp_challenges WHERE id = $1 FOR UPDATE",
          [challengeId],
        )
      ).rows[0];
      if (
        !ch ||
        ch.consumed ||
        ch.expired ||
        ch.destination !==
          normalizeDestination(
            destination.includes("@")
              ? { kind: "email", value: destination }
              : { kind: "phone", value: destination },
          ).value
      )
        return "OTP_INVALID" as const;
      if (ch.attempts >= MAX_OTP_ATTEMPTS) return "OTP_LOCKED" as const;
      if (!safeEqual(ch.code_hash, this.codeHash(challengeId, code))) {
        await tx.query("UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1", [
          challengeId,
        ]);
        return "OTP_INVALID" as const;
      }
      await tx.query("UPDATE otp_challenges SET consumed_at = now() WHERE id = $1", [challengeId]);
      return null;
    });
    if (res)
      throw new AppError(
        res,
        res === "OTP_LOCKED" ? "Too many wrong codes" : "Code is wrong or expired",
      );
  }

  // ------------------------------------------------------------ password (Req 1.1.3)

  /** Set or change the password. Changing needs the current one; other sessions are signed out. */
  async setPassword(auth: AuthUser, password: string, currentPassword?: string): Promise<void> {
    await this.dbs.forUser(auth, async (tx) => {
      const { rows } = await tx.query<{ email: string | null; password_hash: string | null }>(
        "SELECT email, password_hash FROM users WHERE id = $1 FOR UPDATE",
        [auth.userId],
      );
      const u = rows[0];
      if (!u) throw new AppError("UNAUTHENTICATED", "Sign in first");
      if (!u.email)
        throw new AppError("BAD_REQUEST", "Add an email address before setting a password");
      if (u.password_hash) {
        if (!currentPassword || !(await verifyPassword(currentPassword, u.password_hash))) {
          throw new AppError("FORBIDDEN", "Current password is wrong");
        }
      }
      const problem = checkPasswordPolicy(password, u.email);
      if (problem)
        throw new AppError("VALIDATION_FAILED", "Password is not strong enough", {
          reason: problem,
        });
      await tx.query(
        `UPDATE users SET password_hash = $2, password_updated_at = now(), failed_logins = 0, locked_until = NULL
          WHERE id = $1`,
        [auth.userId, await hashPassword(password)],
      );
      await tx.query(
        "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL",
        [auth.userId, auth.sessionId],
      );
      await audit(tx, auth, {
        tenantId: null,
        action: u.password_hash ? "auth.password_changed" : "auth.password_set",
        entity: "user",
        entityId: auth.userId,
      });
    });
  }

  /** Email + password sign-in with lockout after 5 wrong tries for 15 minutes. */
  async passwordLogin(
    email: string,
    password: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<TokenPair> {
    const e = email.trim().toLowerCase();
    const res = await this.dbs.anonymous(async (tx) => {
      const { rows } = await tx.query<
        UserRow & { password_hash: string | null; locked: boolean; failed_logins: number }
      >(
        `SELECT id, is_platform_admin, mfa_enabled, mfa_secret_enc, email, password_hash, failed_logins,
                coalesce(locked_until > now(), false) AS locked
           FROM users WHERE lower(email) = $1 FOR UPDATE`,
        [e],
      );
      const u = rows[0];
      // Same work whether or not the account exists, so timing does not reveal it.
      const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
      if (!u || !u.password_hash) return { ok: false as const, reason: "OTP_INVALID" as const };
      if (u.locked) return { ok: false as const, reason: "OTP_LOCKED" as const };
      if (!ok) {
        const fails = u.failed_logins + 1;
        await tx.query(
          `UPDATE users SET failed_logins = $2,
                  locked_until = CASE WHEN $3 THEN now() + make_interval(mins => $4) ELSE locked_until END
            WHERE id = $1`,
          [
            u.id,
            fails >= MAX_PASSWORD_FAILS ? 0 : fails,
            fails >= MAX_PASSWORD_FAILS,
            PASSWORD_LOCK_MIN,
          ],
        );
        await audit(tx, null, {
          tenantId: null,
          action: "auth.password_failed",
          entity: "user",
          entityId: u.id,
          ip: meta.ip,
        });
        return {
          ok: false as const,
          reason: fails >= MAX_PASSWORD_FAILS ? ("OTP_LOCKED" as const) : ("OTP_INVALID" as const),
        };
      }
      await tx.query("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1", [
        u.id,
      ]);
      const session = await this.openSession(tx, u.id, meta);
      await audit(tx, null, {
        tenantId: null,
        action: "auth.login_password",
        entity: "user",
        entityId: u.id,
        ip: meta.ip,
      });
      return { ok: true as const, user: u, session };
    });
    if (!res.ok) {
      throw new AppError(
        res.reason,
        res.reason === "OTP_LOCKED"
          ? "Too many wrong tries. Try again in 15 minutes."
          : "Email or password is wrong",
      );
    }
    const access = await this.tokens.issue({
      userId: res.user.id,
      sessionId: res.session.id,
      mfa: false,
      isPlatformAdmin: res.user.is_platform_admin,
    });
    return {
      accessToken: access.token,
      refreshToken: res.session.refresh,
      expiresIn: access.expiresIn,
      userId: res.user.id,
    };
  }

  // ------------------------------------------------------------ MFA (Req 1.4.6)

  async mfaEnroll(auth: AuthUser): Promise<{ secret: string; otpauthUrl: string }> {
    const secret = newTotpSecret();
    const email = await this.dbs.forUser(auth, async (tx) => {
      const { rows } = await tx.query<{ email: string | null; mfa_enabled: boolean }>(
        "SELECT email, mfa_enabled FROM users WHERE id = $1",
        [auth.userId],
      );
      if (rows[0]?.mfa_enabled) throw new AppError("CONFLICT", "Two-factor is already on");
      await tx.query("UPDATE users SET mfa_secret_enc = $2 WHERE id = $1", [
        auth.userId,
        encrypt(this.config.mfaKey, secret),
      ]);
      return rows[0]?.email ?? auth.userId;
    });
    return { secret, otpauthUrl: otpauthUrl(secret, email) };
  }

  /** Confirm enrolment, or step up an existing session. Returns an MFA-marked access token. */
  async mfaVerify(
    auth: AuthUser,
    code: string,
    mode: "confirm" | "step_up",
  ): Promise<{ accessToken: string; expiresIn: number }> {
    await this.dbs.forUser(auth, async (tx) => {
      const { rows } = await tx.query<UserRow>("SELECT * FROM users WHERE id = $1", [auth.userId]);
      const u = rows[0];
      if (!u?.mfa_secret_enc) throw new AppError("BAD_REQUEST", "Enrol two-factor first");
      if (mode === "step_up" && !u.mfa_enabled)
        throw new AppError("BAD_REQUEST", "Two-factor is not on");
      if (!verifyTotp(decrypt(this.config.mfaKey, u.mfa_secret_enc), code)) {
        throw new AppError("OTP_INVALID", "Code is wrong");
      }
      if (mode === "confirm") {
        await tx.query("UPDATE users SET mfa_enabled = true WHERE id = $1", [auth.userId]);
        await audit(tx, auth, {
          tenantId: null,
          action: "auth.mfa_enabled",
          entity: "user",
          entityId: auth.userId,
        });
      }
    });
    const t = await this.tokens.issue({ ...auth, mfa: true });
    return { accessToken: t.token, expiresIn: t.expiresIn };
  }
}
