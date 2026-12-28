import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { setTenant, type Queryable } from "@ep/db";
import { writeOutbox } from "@ep/outbox";
import { AppError, BUILTIN_ROLES, normalizeSlug, validateSlug, type BuiltinRole } from "@ep/shared";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";

export const CreateTenantBody = z.object({
  type: z.enum(["organizer", "venue_owner"]),
  slug: z.string().min(3).max(48),
  displayName: z.string().trim().min(2).max(120),
  legalName: z.string().trim().max(200).optional(),
  country: z.string().regex(/^[A-Z]{2}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type CreateTenantBody = z.infer<typeof CreateTenantBody>;

const ROLE_NAMES: Record<BuiltinRole, string> = {
  owner: "Owner",
  admin: "Admin",
  finance: "Finance",
  event_manager: "Event Manager",
  marketing: "Marketing",
  box_office: "Box Office",
  gate_scanner: "Gate Scanner",
};

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

function checkSlug(slug: string): string {
  const s = normalizeSlug(slug);
  const bad = validateSlug(s);
  if (bad)
    throw new AppError("VALIDATION_FAILED", `Slug is not allowed: ${bad}`, {
      field: "slug",
      reason: bad,
    });
  return s;
}

/** Seed the 7 built-in roles for a tenant (Req 1.4.1). Returns role ids by key. */
export async function seedBuiltinRoles(
  tx: Queryable,
  tenantId: string,
): Promise<Record<BuiltinRole, string>> {
  const ids = {} as Record<BuiltinRole, string>;
  for (const key of Object.keys(BUILTIN_ROLES) as BuiltinRole[]) {
    const { rows } = await tx.query<{ id: string }>(
      "INSERT INTO roles (tenant_id, name, builtin_key) VALUES ($1, $2, $3) RETURNING id",
      [tenantId, ROLE_NAMES[key], key],
    );
    ids[key] = rows[0]!.id;
    await tx.query(
      `INSERT INTO role_permissions (tenant_id, role_id, permission_code)
       SELECT $1, $2, unnest($3::text[])`,
      [tenantId, ids[key], [...BUILTIN_ROLES[key]]],
    );
  }
  return ids;
}

@Injectable()
export class TenantsService {
  constructor(@Inject(DbService) private readonly dbs: DbService) {}

  /** Create an Organizer or Venue Owner tenant with the caller as Owner. Starts `pending` (Req 1.2.3). */
  async create(auth: AuthUser, body: CreateTenantBody) {
    const slug = checkSlug(body.slug);
    const id = randomUUID();
    try {
      return await this.dbs.forUser(auth, async (tx) => {
        const free = await tx.query<{ ok: boolean }>("SELECT slug_is_available($1) AS ok", [slug]);
        if (!free.rows[0]?.ok) throw new AppError("SLUG_TAKEN", "That link name is taken");
        await setTenant(tx, id);
        await tx.query(
          `INSERT INTO tenants (id, type, slug, display_name, legal_name, country, default_currency, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            id,
            body.type,
            slug,
            body.displayName,
            body.legalName ?? null,
            body.country,
            body.currency,
            auth.userId,
          ],
        );
        const roles = await seedBuiltinRoles(tx, id);
        await tx.query(
          "INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1, $2, $3)",
          [id, auth.userId, roles.owner],
        );
        await audit(tx, auth, {
          tenantId: id,
          action: "tenant.created",
          entity: "tenant",
          entityId: id,
          diff: { slug },
        });
        await writeOutbox(tx, {
          type: "tenant.created",
          aggregate: "tenant",
          aggregateId: id,
          tenantId: id,
          payload: { type: body.type, slug },
        });
        return {
          id,
          slug,
          type: body.type,
          verificationStatus: "pending" as const,
          ownerRoleId: roles.owner,
        };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError("SLUG_TAKEN", "That link name is taken");
      throw err;
    }
  }

  /** The caller and every tenant they belong to (tenant switcher). */
  async me(auth: AuthUser) {
    return this.dbs.forUser(auth, async (tx) => {
      const u = await tx.query<{
        id: string;
        email: string | null;
        phone_e164: string | null;
        name: string | null;
        mfa_enabled: boolean;
      }>("SELECT id, email, phone_e164, name, mfa_enabled FROM users WHERE id = $1", [auth.userId]);
      const m = await tx.query<{
        tenant_id: string;
        slug: string;
        display_name: string;
        type: string;
        role_id: string;
      }>(
        `SELECT m.tenant_id, t.slug, t.display_name, t.type, m.role_id
           FROM memberships m JOIN tenants t ON t.id = m.tenant_id
          WHERE m.user_id = $1 AND m.status = 'active' ORDER BY t.display_name`,
        [auth.userId],
      );
      const user = u.rows[0]!;
      return {
        id: user.id,
        email: user.email,
        phone: user.phone_e164,
        name: user.name,
        mfaEnabled: user.mfa_enabled,
        isPlatformAdmin: auth.isPlatformAdmin,
        memberships: m.rows.map((r) => ({
          tenantId: r.tenant_id,
          slug: r.slug,
          displayName: r.display_name,
          type: r.type,
          roleId: r.role_id,
        })),
      };
    });
  }

  async current(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx.query<Record<string, unknown>>(
        `SELECT id, type, slug, display_name AS "displayName", legal_name AS "legalName", country,
                default_currency AS currency, verification_status AS "verificationStatus", plan, branding
           FROM tenants WHERE id = $1`,
        [t.tenantId],
      );
      return rows[0];
    });
  }

  /** Change the public link; the old one keeps redirecting (Req 1.3.3). */
  async changeSlug(auth: AuthUser, t: TenantAccess, newSlug: string) {
    const slug = checkSlug(newSlug);
    try {
      return await this.dbs.forTenant(auth, t, async (tx) => {
        const cur = await tx.query<{ slug: string }>(
          "SELECT slug FROM tenants WHERE id = $1 FOR UPDATE",
          [t.tenantId],
        );
        const old = cur.rows[0]!.slug;
        if (old === slug) return { slug };
        const free = await tx.query<{ ok: boolean }>("SELECT slug_is_available($1, $2) AS ok", [
          slug,
          t.tenantId,
        ]);
        if (!free.rows[0]?.ok) throw new AppError("SLUG_TAKEN", "That link name is taken");
        // Taking back one of our own old slugs: drop it from history first.
        await tx.query(
          "DELETE FROM tenant_slug_history WHERE tenant_id = $1 AND lower(old_slug) = $2",
          [t.tenantId, slug],
        );
        await tx.query(
          `INSERT INTO tenant_slug_history (tenant_id, old_slug) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [t.tenantId, old],
        );
        await tx.query("UPDATE tenants SET slug = $2, updated_at = now() WHERE id = $1", [
          t.tenantId,
          slug,
        ]);
        await audit(tx, auth, {
          tenantId: t.tenantId,
          action: "tenant.slug_changed",
          diff: { from: old, to: slug },
        });
        return { slug, previous: old };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError("SLUG_TAKEN", "That link name is taken");
      throw err;
    }
  }

  /** Public brand-hub lookup for platform.com/{slug}. */
  async resolveHub(slug: string) {
    const { rows } = await this.dbs.anonymous((tx) =>
      tx.query<{
        tenant_id: string;
        current_slug: string;
        is_redirect: boolean;
        display_name: string;
        tenant_type: string;
        branding: Record<string, unknown>;
      }>("SELECT * FROM resolve_tenant_slug($1)", [normalizeSlug(slug)]),
    );
    const r = rows[0];
    if (!r) throw new AppError("NOT_FOUND", "No such page");
    return {
      redirect: r.is_redirect,
      hub: {
        tenantId: r.tenant_id,
        slug: r.current_slug,
        displayName: r.display_name,
        type: r.tenant_type,
        branding: r.branding,
      },
    };
  }
}
