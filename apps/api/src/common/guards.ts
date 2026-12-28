import { Inject, Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import {
  AppError,
  can,
  isPermission,
  MFA_REQUIRED,
  PERMISSIONS,
  type MembershipScope,
  type Permission,
} from "@ep/shared";
import { createLogger, enrichContext } from "@ep/observability";
import { TokenService } from "../auth/token.service.js";
import { AuthService } from "../auth/auth.service.js";
import { DbService } from "./db.service.js";
import { audit } from "./audit.js";
import type { AppRequest, AuthUser, TenantAccess } from "./auth-types.js";
import {
  PERMISSION_KEY,
  PLATFORM_ADMIN_KEY,
  PUBLIC_KEY,
  TENANT_KEY,
  type PermissionOptions,
} from "./decorators.js";

const log = createLogger({ service: "api" });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a platform admin may do while impersonating: everything except moving money. */
const IMPERSONATION_PERMISSIONS = new Set<Permission>(
  PERMISSIONS.filter((p) => p !== "payout.manage"),
);

function meta<T>(reflector: Reflector, key: string, ctx: ExecutionContext): T | undefined {
  return reflector.getAllAndOverride<T>(key, [ctx.getHandler(), ctx.getClass()]);
}

/** 1st guard: verify the bearer token and that its session is still live. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(TokenService) private readonly tokens: TokenService,
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(DbService) private readonly dbs: DbService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const header = req.headers.authorization;
    const isPublic = meta<boolean>(this.reflector, PUBLIC_KEY, ctx);
    if (!header) {
      if (isPublic) return true;
      throw new AppError("UNAUTHENTICATED", "Sign in first");
    }
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) throw new AppError("UNAUTHENTICATED", "Use a Bearer token");
    const auth = await this.tokens.verify(token);

    if (auth.impersonation) {
      const { rows } = await this.dbs.forAdmin(auth, (tx) =>
        tx.query(
          `SELECT 1 FROM impersonation_sessions
            WHERE id = $1 AND admin_user_id = $2 AND ended_at IS NULL AND expires_at > now()`,
          [auth.impersonation!.id, auth.userId],
        ),
      );
      if (rows.length === 0) throw new AppError("UNAUTHENTICATED", "Impersonation has ended");
    } else if (!(await this.authService.sessionIsActive(auth))) {
      throw new AppError("UNAUTHENTICATED", "Session has ended");
    }
    req.auth = auth;
    enrichContext({ userId: auth.userId });
    return true;
  }
}

/** 2nd guard: resolve the tenant from membership and check the permission (Req 1.1.3, 1.4). */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(DbService) private readonly dbs: DbService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const adminOnly = meta<boolean>(this.reflector, PLATFORM_ADMIN_KEY, ctx);
    const perm = meta<PermissionOptions & { permission: Permission }>(
      this.reflector,
      PERMISSION_KEY,
      ctx,
    );
    const needsTenant = meta<boolean>(this.reflector, TENANT_KEY, ctx);

    if (adminOnly) {
      const a = req.auth;
      if (!a?.isPlatformAdmin || a.impersonation)
        throw new AppError("FORBIDDEN", "Platform admins only");
      if (!a.mfa) throw new AppError("MFA_REQUIRED", "Confirm two-factor first");
      return true;
    }
    if (!perm && !needsTenant) return true;

    const auth = req.auth;
    if (!auth) throw new AppError("UNAUTHENTICATED", "Sign in first");
    const tenant = await this.resolveTenant(req, auth);
    req.tenant = tenant;
    enrichContext({ tenantId: tenant.tenantId });

    if (perm) {
      const target = {
        ...(perm.eventParam ? { eventId: String(req.params[perm.eventParam] ?? "") } : {}),
        ...(perm.gateParam ? { gateId: String(req.params[perm.gateParam] ?? "") } : {}),
      };
      if (!can(tenant.grant, perm.permission, target)) {
        await this.dbs.forTenant(auth, tenant, (tx) =>
          audit(tx, auth, {
            tenantId: tenant.tenantId,
            action: "permission.denied",
            diff: { permission: perm.permission, path: req.path, method: req.method },
            ip: req.ip,
          }),
        );
        throw new AppError("FORBIDDEN", `Missing permission ${perm.permission}`);
      }
      if (MFA_REQUIRED.has(perm.permission) && !auth.mfa) {
        throw new AppError("MFA_REQUIRED", "Confirm two-factor to do this");
      }
    }
    return true;
  }

  private async resolveTenant(req: AppRequest, auth: AuthUser): Promise<TenantAccess> {
    const header = req.headers["x-tenant-id"];
    const requested = typeof header === "string" ? header : undefined;
    if (requested && !UUID_RE.test(requested))
      throw new AppError("BAD_REQUEST", "X-Tenant-Id must be a UUID");

    if (auth.impersonation) {
      if (requested && requested !== auth.impersonation.tenantId) {
        throw new AppError("FORBIDDEN", "Impersonation is limited to one tenant");
      }
      return {
        tenantId: auth.impersonation.tenantId,
        membershipId: null,
        roleId: null,
        grant: { permissions: IMPERSONATION_PERMISSIONS },
      };
    }

    const rows = await this.dbs.forUser(
      auth,
      async (tx) =>
        (
          await tx.query<{
            id: string;
            tenant_id: string;
            role_id: string;
            scope: MembershipScope;
          }>(
            `SELECT id, tenant_id, role_id, scope FROM memberships
            WHERE user_id = $1 AND status = 'active' ${requested ? "AND tenant_id = $2" : ""}`,
            requested ? [auth.userId, requested] : [auth.userId],
          )
        ).rows,
    );
    if (rows.length === 0) {
      if (requested) {
        // Do not reveal whether the tenant exists (Req 1.1.4).
        log.warn({ requested_tenant: requested }, "security: tenant access without membership");
        throw new AppError("NOT_FOUND", "Not found");
      }
      throw new AppError("TENANT_REQUIRED", "You are not a member of any tenant");
    }
    if (rows.length > 1) throw new AppError("TENANT_REQUIRED", "Send X-Tenant-Id to pick a tenant");
    const m = rows[0]!;

    const perms = await this.dbs.run(
      { userId: auth.userId, tenantId: m.tenant_id },
      async (tx) =>
        (
          await tx.query<{ permission_code: string }>(
            "SELECT permission_code FROM role_permissions WHERE role_id = $1",
            [m.role_id],
          )
        ).rows,
    );
    const scope = m.scope && Object.keys(m.scope).length > 0 ? m.scope : undefined;
    return {
      tenantId: m.tenant_id,
      membershipId: m.id,
      roleId: m.role_id,
      grant: {
        permissions: new Set(perms.map((p) => p.permission_code).filter(isPermission)),
        ...(scope ? { scope } : {}),
      },
    };
  }
}
