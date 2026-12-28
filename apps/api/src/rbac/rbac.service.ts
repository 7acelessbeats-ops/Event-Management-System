import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { AppError, E164, isPermission, PERMISSIONS, type Permission } from "@ep/shared";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import { NOTIFIER } from "../tokens.js";
import type { Notifier } from "../common/notifier.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";

const PermissionCode = z.custom<Permission>(
  (v) => typeof v === "string" && isPermission(v),
  "unknown permission",
);

export const CreateRoleBody = z.object({
  name: z.string().trim().min(2).max(60),
  permissions: z.array(PermissionCode).min(1).max(PERMISSIONS.length),
});

export const UpdateRoleBody = z.object({
  permissions: z.array(PermissionCode).min(1).max(PERMISSIONS.length),
});

const Scope = z
  .object({
    eventIds: z.array(z.string().uuid()).max(500).optional(),
    gateIds: z.array(z.string().uuid()).max(500).optional(),
  })
  .strict();

export const InviteMemberBody = z
  .object({
    email: z.string().email().optional(),
    phone: E164.optional(),
    roleId: z.string().uuid(),
    scope: Scope.optional(),
  })
  .refine((b) => b.email || b.phone, "email or phone is required");

export const UpdateMemberBody = z
  .object({ roleId: z.string().uuid().optional(), scope: Scope.optional() })
  .refine((b) => b.roleId || b.scope, "nothing to change");

interface RoleRow {
  id: string;
  name: string;
  builtin_key: string | null;
}

@Injectable()
export class RbacService {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
  ) {}

  /** Nobody can hand out a permission they do not hold (privilege escalation guard). */
  private assertCanGrant(t: TenantAccess, perms: readonly string[]) {
    const missing = perms.filter((p) => !t.grant.permissions.has(p as Permission));
    if (missing.length > 0) {
      throw new AppError("FORBIDDEN", "You cannot grant permissions you do not have", { missing });
    }
  }

  private async rolePermissions(tx: Queryable, roleId: string): Promise<string[]> {
    const { rows } = await tx.query<{ permission_code: string }>(
      "SELECT permission_code FROM role_permissions WHERE role_id = $1",
      [roleId],
    );
    return rows.map((r) => r.permission_code);
  }

  private async getRole(tx: Queryable, roleId: string): Promise<RoleRow> {
    const { rows } = await tx.query<RoleRow>(
      "SELECT id, name, builtin_key FROM roles WHERE id = $1",
      [roleId],
    );
    if (!rows[0]) throw new AppError("NOT_FOUND", "Role not found");
    return rows[0];
  }

  listRoles(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx.query<RoleRow & { permissions: string[]; members: number }>(
        `SELECT r.id, r.name, r.builtin_key,
                coalesce(array_agg(rp.permission_code ORDER BY rp.permission_code)
                         FILTER (WHERE rp.permission_code IS NOT NULL), '{}') AS permissions,
                (SELECT count(*)::int FROM memberships m WHERE m.role_id = r.id AND m.status = 'active') AS members
           FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id
          GROUP BY r.id ORDER BY r.builtin_key IS NULL, r.name`,
      );
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        builtin: r.builtin_key !== null,
        permissions: r.permissions,
        members: r.members,
      }));
    });
  }

  createRole(auth: AuthUser, t: TenantAccess, body: z.infer<typeof CreateRoleBody>) {
    this.assertCanGrant(t, body.permissions);
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx
        .query<{ id: string }>("INSERT INTO roles (tenant_id, name) VALUES ($1, $2) RETURNING id", [
          t.tenantId,
          body.name,
        ])
        .catch((e: { code?: string }) => {
          if (e.code === "23505") throw new AppError("CONFLICT", "A role with that name exists");
          throw e;
        });
      const id = rows[0]!.id;
      await tx.query(
        "INSERT INTO role_permissions (tenant_id, role_id, permission_code) SELECT $1, $2, unnest($3::text[])",
        [t.tenantId, id, [...new Set(body.permissions)]],
      );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "role.created",
        entity: "role",
        entityId: id,
        diff: body,
      });
      return {
        id,
        name: body.name,
        builtin: false,
        permissions: [...new Set(body.permissions)].sort(),
      };
    });
  }

  updateRole(
    auth: AuthUser,
    t: TenantAccess,
    roleId: string,
    body: z.infer<typeof UpdateRoleBody>,
  ) {
    this.assertCanGrant(t, body.permissions);
    return this.dbs.forTenant(auth, t, async (tx) => {
      const role = await this.getRole(tx, roleId);
      if (role.builtin_key)
        throw new AppError("FORBIDDEN", "Built-in roles cannot be changed. Make a custom role.");
      const before = await this.rolePermissions(tx, roleId);
      // Also cannot remove permissions you do not hold (would be an escalation in reverse).
      this.assertCanGrant(t, before);
      await tx.query("DELETE FROM role_permissions WHERE role_id = $1", [roleId]);
      await tx.query(
        "INSERT INTO role_permissions (tenant_id, role_id, permission_code) SELECT $1, $2, unnest($3::text[])",
        [t.tenantId, roleId, [...new Set(body.permissions)]],
      );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "role.updated",
        entity: "role",
        entityId: roleId,
        diff: { before, after: body.permissions },
      });
      return {
        id: roleId,
        name: role.name,
        builtin: false,
        permissions: [...new Set(body.permissions)].sort(),
      };
    });
  }

  deleteRole(auth: AuthUser, t: TenantAccess, roleId: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const role = await this.getRole(tx, roleId);
      if (role.builtin_key) throw new AppError("FORBIDDEN", "Built-in roles cannot be deleted");
      const used = await tx.query(
        "SELECT 1 FROM memberships WHERE role_id = $1 AND status = 'active' LIMIT 1",
        [roleId],
      );
      if (used.rows.length > 0) throw new AppError("CONFLICT", "Move members off this role first");
      await tx.query("DELETE FROM roles WHERE id = $1", [roleId]);
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "role.deleted",
        entity: "role",
        entityId: roleId,
      });
    });
  }

  listMembers(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        user_id: string;
        email: string | null;
        phone_e164: string | null;
        name: string | null;
        role_id: string;
        scope: unknown;
        created_at: Date;
      }>(
        `SELECT m.id, m.user_id, u.email, u.phone_e164, u.name, m.role_id, m.scope, m.created_at
           FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.status = 'active' ORDER BY m.created_at`,
      );
      return rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        email: r.email,
        phone: r.phone_e164,
        name: r.name,
        roleId: r.role_id,
        scope: r.scope,
      }));
    });
  }

  /** Add a sub-user (Finance, Event Manager, Gate Scanner…). Creates the identity if new. */
  async inviteMember(auth: AuthUser, t: TenantAccess, body: z.infer<typeof InviteMemberBody>) {
    const email = body.email?.trim().toLowerCase();
    const out = await this.dbs.forTenant(auth, t, async (tx) => {
      const role = await this.getRole(tx, body.roleId);
      this.assertCanGrant(t, await this.rolePermissions(tx, role.id));
      const found = await tx.query<{ id: string }>(
        email
          ? "SELECT id FROM users WHERE lower(email) = $1"
          : "SELECT id FROM users WHERE phone_e164 = $1",
        [email ?? body.phone],
      );
      const userId =
        found.rows[0]?.id ??
        (
          await tx.query<{ id: string }>(
            "INSERT INTO users (email, phone_e164) VALUES ($1, $2) RETURNING id",
            [email ?? null, email ? null : body.phone],
          )
        ).rows[0]!.id;
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO memberships (tenant_id, user_id, role_id, scope, invited_by)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (tenant_id, user_id) DO UPDATE
           SET role_id = EXCLUDED.role_id, scope = EXCLUDED.scope, status = 'active', removed_at = NULL
         WHERE memberships.status = 'removed'
         RETURNING id`,
        [t.tenantId, userId, role.id, JSON.stringify(body.scope ?? {}), auth.userId],
      );
      if (!rows[0]) throw new AppError("CONFLICT", "That person is already a member");
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "member.invited",
        entity: "membership",
        entityId: rows[0].id,
        diff: { userId, roleId: role.id, scope: body.scope ?? {} },
      });
      return { id: rows[0].id, userId, roleId: role.id, scope: body.scope ?? {} };
    });
    await this.notifier.send({
      to: email ?? body.phone!,
      template: "member_invited",
      data: { tenantId: t.tenantId },
    });
    return out;
  }

  updateMember(
    auth: AuthUser,
    t: TenantAccess,
    membershipId: string,
    body: z.infer<typeof UpdateMemberBody>,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const cur = await tx.query<{ role_id: string; user_id: string }>(
        "SELECT role_id, user_id FROM memberships WHERE id = $1 AND status = 'active' FOR UPDATE",
        [membershipId],
      );
      const m = cur.rows[0];
      if (!m) throw new AppError("NOT_FOUND", "Member not found");
      // Changing someone's access needs you to hold everything they have now and will have.
      this.assertCanGrant(t, await this.rolePermissions(tx, m.role_id));
      if (body.roleId) {
        await this.getRole(tx, body.roleId);
        this.assertCanGrant(t, await this.rolePermissions(tx, body.roleId));
        await this.assertNotLastOwner(tx, m.role_id, membershipId, body.roleId);
      }
      await tx.query(
        `UPDATE memberships SET role_id = coalesce($2, role_id), scope = coalesce($3::jsonb, scope) WHERE id = $1`,
        [membershipId, body.roleId ?? null, body.scope ? JSON.stringify(body.scope) : null],
      );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "member.updated",
        entity: "membership",
        entityId: membershipId,
        diff: body,
      });
      return { id: membershipId, roleId: body.roleId ?? m.role_id };
    });
  }

  /** Removal is immediate: every request re-checks membership (Req 1.4.7). */
  removeMember(auth: AuthUser, t: TenantAccess, membershipId: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const cur = await tx.query<{ role_id: string }>(
        "SELECT role_id FROM memberships WHERE id = $1 AND status = 'active' FOR UPDATE",
        [membershipId],
      );
      const m = cur.rows[0];
      if (!m) throw new AppError("NOT_FOUND", "Member not found");
      this.assertCanGrant(t, await this.rolePermissions(tx, m.role_id));
      await this.assertNotLastOwner(tx, m.role_id, membershipId, null);
      await tx.query(
        "UPDATE memberships SET status = 'removed', removed_at = now() WHERE id = $1",
        [membershipId],
      );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "member.removed",
        entity: "membership",
        entityId: membershipId,
      });
    });
  }

  private async assertNotLastOwner(
    tx: Queryable,
    roleId: string,
    membershipId: string,
    newRoleId: string | null,
  ) {
    const role = await this.getRole(tx, roleId);
    if (role.builtin_key !== "owner" || newRoleId === roleId) return;
    const { rows } = await tx.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM memberships WHERE role_id = $1 AND status = 'active' AND id <> $2",
      [roleId, membershipId],
    );
    if ((rows[0]?.n ?? 0) === 0)
      throw new AppError("CONFLICT", "A tenant must keep at least one Owner");
  }
}
