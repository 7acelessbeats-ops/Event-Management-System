import type { Request } from "express";
import type { AccessGrant } from "@ep/shared";

export interface Impersonation {
  id: string;
  tenantId: string;
  adminUserId: string;
}

/** Who is calling. Set by AuthGuard from a verified access token. */
export interface AuthUser {
  userId: string;
  sessionId: string;
  mfa: boolean;
  isPlatformAdmin: boolean;
  impersonation?: Impersonation;
}

/** Tenant the call acts on. Set by PermissionGuard after checking membership. */
export interface TenantAccess {
  tenantId: string;
  membershipId: string | null;
  roleId: string | null;
  grant: AccessGrant;
}

export interface AppRequest extends Request {
  auth?: AuthUser;
  tenant?: TenantAccess;
}
