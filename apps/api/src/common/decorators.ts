import { createParamDecorator, SetMetadata, type ExecutionContext } from "@nestjs/common";
import { AppError, type Permission } from "@ep/shared";
import type { AppRequest, AuthUser, TenantAccess } from "./auth-types.js";

export const PUBLIC_KEY = "ep:public";
export const PERMISSION_KEY = "ep:permission";
export const PLATFORM_ADMIN_KEY = "ep:platform_admin";
export const TENANT_KEY = "ep:tenant";

/** No access token needed. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

export interface PermissionOptions {
  /** Route param holding the event id, for event-scoped roles (Req 1.4.3). */
  eventParam?: string;
  /** Route param holding the gate id, for gate-scoped scanners (Req 1.4.4). */
  gateParam?: string;
}

/** Caller must hold `permission` in the selected tenant. */
export const RequirePermission = (permission: Permission, opts: PermissionOptions = {}) =>
  SetMetadata(PERMISSION_KEY, { permission, ...opts });

/** Caller must be a member of the selected tenant; no specific permission. */
export const RequireTenant = () => SetMetadata(TENANT_KEY, true);

/** Caller must be a platform super-admin with a fresh MFA step-up. */
export const PlatformAdmin = () => SetMetadata(PLATFORM_ADMIN_KEY, true);

export const CurrentAuth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<AppRequest>();
  if (!req.auth) throw new AppError("UNAUTHENTICATED", "Not signed in");
  return req.auth;
});

export const CurrentTenant = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): TenantAccess => {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    if (!req.tenant) throw new AppError("TENANT_REQUIRED", "Tenant not resolved");
    return req.tenant;
  },
);
