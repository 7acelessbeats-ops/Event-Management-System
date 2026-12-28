/**
 * Fixed permission catalogue (Req 1.4.2). Roles are composed from these codes.
 * Adding a permission is a code change; tenants cannot invent new ones.
 */
export const PERMISSIONS = [
  // tenant
  "tenant.settings",
  "tenant.members.manage",
  "tenant.roles.manage",
  // events
  "event.view",
  "event.create",
  "event.edit",
  "event.publish",
  "event.cancel",
  // orders
  "order.view",
  "order.create_box_office",
  "order.refund",
  "order.export",
  // attendees
  "attendee.view",
  "attendee.contact",
  // finance
  "payout.view",
  "payout.manage",
  "settlement.approve",
  "ledger.view",
  "invoice.issue",
  // marketing
  "marketing.pixels",
  "marketing.affiliates",
  "marketing.broadcast",
  // on-site
  "scan.perform",
  "scan.devices.manage",
  "kiosk.print",
  // venues
  "venue.view",
  "venue.edit",
  "layout.edit",
  "calendar.manage",
  "inquiry.respond",
  "contract.sign",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);

export function isPermission(code: string): code is Permission {
  return PERMISSION_SET.has(code);
}

/** Permissions that require 2FA on the holder's account (Req 1.4.6). */
export const MFA_REQUIRED: ReadonlySet<Permission> = new Set<Permission>([
  "payout.manage",
  "tenant.settings",
]);

export type BuiltinRole =
  "owner" | "admin" | "finance" | "event_manager" | "marketing" | "box_office" | "gate_scanner";

const ALL = [...PERMISSIONS] as Permission[];

/** Built-in roles seeded per tenant (Req 1.4.1). */
export const BUILTIN_ROLES: Readonly<Record<BuiltinRole, readonly Permission[]>> = {
  owner: ALL,
  admin: ALL.filter((p) => p !== "payout.manage"),
  finance: [
    "event.view",
    "order.view",
    "order.refund",
    "order.export",
    "payout.view",
    "payout.manage",
    "settlement.approve",
    "ledger.view",
    "invoice.issue",
  ],
  event_manager: [
    "event.view",
    "event.create",
    "event.edit",
    "event.publish",
    "order.view",
    "attendee.view",
    "venue.view",
    "scan.devices.manage",
  ],
  marketing: [
    "event.view",
    "attendee.view",
    "attendee.contact",
    "marketing.pixels",
    "marketing.affiliates",
    "marketing.broadcast",
  ],
  box_office: [
    "event.view",
    "order.view",
    "order.create_box_office",
    "attendee.view",
    "kiosk.print",
  ],
  gate_scanner: ["scan.perform"],
};

/** Optional scope that narrows a membership to specific events/gates (Req 1.4.3, 1.4.4). */
export interface MembershipScope {
  eventIds?: readonly string[];
  gateIds?: readonly string[];
}

export interface AccessGrant {
  permissions: ReadonlySet<Permission>;
  scope?: MembershipScope;
}

export interface AccessTarget {
  eventId?: string;
  gateId?: string;
}

/** Pure authorisation check used by the API guard. */
export function can(
  grant: AccessGrant,
  permission: Permission,
  target: AccessTarget = {},
): boolean {
  if (!grant.permissions.has(permission)) return false;
  const s = grant.scope;
  if (!s) return true;
  if (s.eventIds && s.eventIds.length > 0) {
    if (!target.eventId || !s.eventIds.includes(target.eventId)) return false;
  }
  if (s.gateIds && s.gateIds.length > 0 && target.gateId !== undefined) {
    if (!s.gateIds.includes(target.gateId)) return false;
  }
  return true;
}
