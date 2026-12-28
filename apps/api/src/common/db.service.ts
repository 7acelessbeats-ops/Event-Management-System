import { Inject, Injectable } from "@nestjs/common";
import { withDbContext, type Database, type DbContext, type Queryable } from "@ep/db";
import { CONFIG, DATABASE } from "../tokens.js";
import type { AppConfig } from "../config.js";
import type { AuthUser, TenantAccess } from "./auth-types.js";

@Injectable()
export class DbService {
  constructor(
    @Inject(DATABASE) readonly db: Database,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Run in a transaction with an explicit RLS context. */
  run<T>(ctx: DbContext, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return withDbContext(this.db, ctx, fn, { appRole: this.config.appRole });
  }

  /** Context for a tenant-scoped request. Impersonation stays tenant-scoped (no admin bypass). */
  forTenant<T>(
    auth: AuthUser,
    tenant: TenantAccess,
    fn: (tx: Queryable) => Promise<T>,
  ): Promise<T> {
    return this.run({ userId: auth.userId, tenantId: tenant.tenantId }, fn);
  }

  forUser<T>(auth: AuthUser, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.run({ userId: auth.userId }, fn);
  }

  forAdmin<T>(auth: AuthUser, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.run({ userId: auth.userId, platformAdmin: true }, fn);
  }

  /** Pre-auth work (OTP, public slug lookup): no user, no tenant. */
  anonymous<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.run({}, fn);
  }
}
