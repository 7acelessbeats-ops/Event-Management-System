import type { Database, DbContext, Queryable } from "./types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ContextOptions {
  /**
   * Role to switch to inside the transaction. Use when the connection logs in as the
   * owner (tests, local dev). In production the API logs in as ep_app directly.
   */
  appRole?: string;
}

/**
 * Run `fn` in one transaction with the tenant/user context bound for RLS (Req 1.1.2, 1.1.3).
 * Uses `set_config(..., true)` so settings end with the transaction and never leak
 * to the next user of a pooled connection.
 */
export async function withDbContext<T>(
  db: Database,
  ctx: DbContext,
  fn: (tx: Queryable) => Promise<T>,
  opts: ContextOptions = {},
): Promise<T> {
  for (const v of [ctx.tenantId, ctx.userId]) {
    if (v && !UUID_RE.test(v)) throw new Error(`Invalid id in DB context: ${v}`);
  }
  return db.transaction(async (tx) => {
    if (opts.appRole) {
      if (!/^[a-z_][a-z0-9_]*$/.test(opts.appRole)) throw new Error("bad role name");
      await tx.query(`SET LOCAL ROLE ${opts.appRole}`);
    }
    await tx.query(
      `SELECT set_config('app.tenant_id', $1, true),
              set_config('app.user_id', $2, true),
              set_config('app.is_platform_admin', $3, true)`,
      [ctx.tenantId ?? "", ctx.userId ?? "", ctx.platformAdmin ? "true" : "false"],
    );
    return fn(tx);
  });
}

/** Change the tenant inside an open context transaction (used right after creating a tenant). */
export async function setTenant(tx: Queryable, tenantId: string): Promise<void> {
  if (!UUID_RE.test(tenantId)) throw new Error(`Invalid tenant id: ${tenantId}`);
  await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
}
