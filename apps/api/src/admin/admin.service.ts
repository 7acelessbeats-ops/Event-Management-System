import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { writeOutbox } from "@ep/outbox";
import { AppError } from "@ep/shared";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import { NOTIFIER } from "../tokens.js";
import type { Notifier } from "../common/notifier.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import { TokenService } from "../auth/token.service.js";

export const KycBody = z.object({
  documents: z
    .array(
      z.object({
        kind: z.enum([
          "company_registration",
          "tax_certificate",
          "director_id",
          "bank_letter",
          "proof_of_address",
          "other",
        ]),
        fileKey: z.string().min(1).max(500), // S3 key from a pre-signed upload
      }),
    )
    .min(1)
    .max(20),
});

export const DecisionBody = z.object({
  decision: z.enum(["approve", "reject"]),
  reason: z.string().trim().min(3).max(1000),
});

export const ImpersonateBody = z.object({
  tenantId: z.string().uuid(),
  reason: z.string().trim().min(10).max(500),
  minutes: z.number().int().min(5).max(60).default(60),
});

@Injectable()
export class AdminService {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(TokenService) private readonly tokens: TokenService,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
  ) {}

  // ------------------------------------------------------------ verification (Req 1.2.3–1.2.5)

  submitKyc(auth: AuthUser, t: TenantAccess, body: z.infer<typeof KycBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const open = await tx.query("SELECT 1 FROM kyc_submissions WHERE status = 'pending' LIMIT 1");
      if (open.rows.length > 0)
        throw new AppError("CONFLICT", "A submission is already waiting for review");
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO kyc_submissions (tenant_id, documents, submitted_by) VALUES ($1, $2::jsonb, $3) RETURNING id",
        [t.tenantId, JSON.stringify(body.documents), auth.userId],
      );
      await tx.query(
        "UPDATE tenants SET verification_status = 'pending', updated_at = now() WHERE id = $1 AND verification_status <> 'suspended'",
        [t.tenantId],
      );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "kyc.submitted",
        entity: "kyc_submission",
        entityId: rows[0]!.id,
      });
      return { id: rows[0]!.id, status: "pending" as const };
    });
  }

  verificationQueue(auth: AuthUser, status: "pending" | "approved" | "rejected") {
    return this.dbs.forAdmin(auth, async (tx) => {
      const { rows } = await tx.query(
        `SELECT k.id, k.tenant_id AS "tenantId", t.display_name AS "tenantName", t.type, t.country,
                k.documents, k.status, k.submitted_at AS "submittedAt", k.reason
           FROM kyc_submissions k JOIN tenants t ON t.id = k.tenant_id
          WHERE k.status = $1::kyc_status ORDER BY k.submitted_at LIMIT 200`,
        [status],
      );
      return rows;
    });
  }

  async decide(auth: AuthUser, submissionId: string, body: z.infer<typeof DecisionBody>) {
    const status = body.decision === "approve" ? "approved" : "rejected";
    const r = await this.dbs.forAdmin(auth, async (tx) => {
      const { rows } = await tx.query<{ tenant_id: string }>(
        `UPDATE kyc_submissions SET status = $2::kyc_status, reviewer_id = $3, reason = $4, decided_at = now()
          WHERE id = $1 AND status = 'pending' RETURNING tenant_id`,
        [submissionId, status, auth.userId, body.reason],
      );
      const sub = rows[0];
      if (!sub) throw new AppError("NOT_FOUND", "No pending submission with that id");
      await tx.query(
        "UPDATE tenants SET verification_status = $2::verification_status, updated_at = now() WHERE id = $1",
        [sub.tenant_id, status],
      );
      await audit(tx, auth, {
        tenantId: sub.tenant_id,
        action: `kyc.${status}`,
        entity: "kyc_submission",
        entityId: submissionId,
        diff: { reason: body.reason },
      });
      await writeOutbox(tx, {
        type: "tenant.verification_decided",
        aggregate: "tenant",
        aggregateId: sub.tenant_id,
        tenantId: sub.tenant_id,
        payload: { status, reason: body.reason },
      });
      const owners = await tx.query<{ email: string | null; phone_e164: string | null }>(
        `SELECT u.email, u.phone_e164 FROM memberships m
           JOIN roles r ON r.id = m.role_id AND r.builtin_key = 'owner'
           JOIN users u ON u.id = m.user_id
          WHERE m.tenant_id = $1 AND m.status = 'active'`,
        [sub.tenant_id],
      );
      return { tenantId: sub.tenant_id, owners: owners.rows };
    });
    for (const o of r.owners) {
      const to = o.email ?? o.phone_e164;
      if (to)
        await this.notifier.send({
          to,
          template: "verification_decided",
          data: { status, reason: body.reason },
        });
    }
    return { id: submissionId, tenantId: r.tenantId, status };
  }

  // ------------------------------------------------------------ impersonation (Req 1.1.5)

  async impersonate(auth: AuthUser, body: z.infer<typeof ImpersonateBody>) {
    const imp = await this.dbs.forAdmin(auth, async (tx) => {
      const exists = await tx.query("SELECT 1 FROM tenants WHERE id = $1", [body.tenantId]);
      if (exists.rows.length === 0) throw new AppError("NOT_FOUND", "Tenant not found");
      const { rows } = await tx.query<{ id: string; expires_at: Date }>(
        `INSERT INTO impersonation_sessions (admin_user_id, tenant_id, reason, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(mins => $4)) RETURNING id, expires_at`,
        [auth.userId, body.tenantId, body.reason, body.minutes],
      );
      const row = rows[0]!;
      await audit(tx, auth, {
        tenantId: body.tenantId,
        action: "impersonation.started",
        entity: "impersonation",
        entityId: row.id,
        diff: { reason: body.reason, minutes: body.minutes },
      });
      return row;
    });
    const t = await this.tokens.issue(
      {
        userId: auth.userId,
        sessionId: auth.sessionId,
        mfa: false,
        isPlatformAdmin: false,
        impersonation: { id: imp.id, tenantId: body.tenantId, adminUserId: auth.userId },
      },
      body.minutes * 60,
    );
    return {
      impersonationId: imp.id,
      accessToken: t.token,
      expiresAt: new Date(imp.expires_at).toISOString(),
    };
  }

  endImpersonation(auth: AuthUser, id: string) {
    return this.dbs.forAdmin(auth, async (tx) => {
      const { rows } = await tx.query<{ tenant_id: string }>(
        "UPDATE impersonation_sessions SET ended_at = now() WHERE id = $1 AND admin_user_id = $2 AND ended_at IS NULL RETURNING tenant_id",
        [id, auth.userId],
      );
      if (!rows[0]) throw new AppError("NOT_FOUND", "No open impersonation with that id");
      await audit(tx, auth, {
        tenantId: rows[0].tenant_id,
        action: "impersonation.ended",
        entity: "impersonation",
        entityId: id,
      });
    });
  }
}
