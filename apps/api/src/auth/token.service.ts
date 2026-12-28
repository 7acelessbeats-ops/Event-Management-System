import { Inject, Injectable } from "@nestjs/common";
import { jwtVerify, SignJWT } from "jose";
import { AppError } from "@ep/shared";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import type { AuthUser, Impersonation } from "../common/auth-types.js";

interface Claims {
  sid: string;
  mfa?: boolean;
  adm?: boolean;
  imp?: Impersonation;
}

/** Short-lived EdDSA access tokens. Other services verify with the public key only. */
@Injectable()
export class TokenService {
  constructor(@Inject(CONFIG) private readonly config: AppConfig) {}

  async issue(
    u: AuthUser,
    ttlSec = this.config.accessTtlSec,
  ): Promise<{ token: string; expiresIn: number }> {
    const claims: Claims = { sid: u.sessionId };
    if (u.mfa) claims.mfa = true;
    if (u.isPlatformAdmin) claims.adm = true;
    if (u.impersonation) claims.imp = u.impersonation;
    const token = await new SignJWT({ ...claims })
      .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt" })
      .setIssuer(this.config.issuer)
      .setAudience("api")
      .setSubject(u.userId)
      .setIssuedAt()
      .setExpirationTime(`${ttlSec}s`)
      .sign(this.config.jwtPrivateKey);
    return { token, expiresIn: ttlSec };
  }

  async verify(token: string): Promise<AuthUser> {
    try {
      const { payload } = await jwtVerify(token, this.config.jwtPublicKey, {
        issuer: this.config.issuer,
        audience: "api",
        algorithms: ["EdDSA"],
      });
      const p = payload as typeof payload & Claims;
      if (!p.sub || !p.sid) throw new Error("missing claims");
      return {
        userId: p.sub,
        sessionId: p.sid,
        mfa: p.mfa === true,
        isPlatformAdmin: p.adm === true,
        ...(p.imp ? { impersonation: p.imp } : {}),
      };
    } catch {
      throw new AppError("UNAUTHENTICATED", "Access token is not valid");
    }
  }
}
