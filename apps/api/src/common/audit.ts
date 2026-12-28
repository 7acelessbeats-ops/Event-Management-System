import type { Queryable } from "@ep/db";
import { getContext } from "@ep/observability";
import type { AuthUser } from "./auth-types.js";

export interface AuditEntry {
  tenantId: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  diff?: Record<string, unknown>;
  ip?: string;
}

/** Append one audit row in the caller's transaction (Req 7.3.3). */
export async function audit(tx: Queryable, auth: AuthUser | null, e: AuditEntry): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log (tenant_id, actor_user_id, impersonation_id, action, entity, entity_id, diff, ip, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
    [
      e.tenantId,
      auth?.userId ?? null,
      auth?.impersonation?.id ?? null,
      e.action,
      e.entity ?? null,
      e.entityId ?? null,
      e.diff ? JSON.stringify(e.diff) : null,
      e.ip ?? null,
      getContext()?.correlationId ?? null,
    ],
  );
}
