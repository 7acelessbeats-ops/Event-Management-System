import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { toAccessibleList, validateLayout, type LayoutDoc } from "@ep/layout";
import { AppError } from "@ep/shared";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";

const Capacities = z
  .object({
    theatre: z.number().int().min(0).optional(),
    banquet: z.number().int().min(0).optional(),
    cocktail: z.number().int().min(0).optional(),
    classroom: z.number().int().min(0).optional(),
    standing: z.number().int().min(0).optional(),
  })
  .strict();

export const CreateVenueBody = z.object({
  name: z.string().trim().min(2).max(120),
  address: z.object({
    line1: z.string().trim().min(2).max(200),
    city: z.string().trim().min(2).max(80),
    province: z.string().trim().max(80).optional(),
    postalCode: z.string().trim().max(20).optional(),
    country: z.string().regex(/^[A-Z]{2}$/),
  }),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  timezone: z.string().max(60).optional(),
});

export const UpdateVenueBody = z
  .object({ name: z.string().trim().min(2).max(120).optional(), published: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, "nothing to change");

export const CreateSpaceBody = z.object({
  name: z.string().trim().min(1).max(120),
  parentSpaceId: z.string().uuid().optional(),
  capacities: Capacities.optional(),
  setupBufferMin: z
    .number()
    .int()
    .min(0)
    .max(7 * 24 * 60)
    .optional(),
  strikeBufferMin: z
    .number()
    .int()
    .min(0)
    .max(7 * 24 * 60)
    .optional(),
});

export const AmenityBody = z.object({
  name: z.string().trim().min(2).max(80),
  unit: z.string().trim().max(20).optional(),
  defaultPriceMinor: z.number().int().min(0).optional(),
});

export const SpaceAmenitiesBody = z
  .array(
    z.object({
      amenityTagId: z.string().uuid(),
      quantity: z.number().int().min(1).max(100_000),
      priceMinor: z.number().int().min(0).optional(),
    }),
  )
  .max(200);

export const CreateLayoutBody = z.object({ name: z.string().trim().min(2).max(120) });
export const SaveVersionBody = z.object({ doc: z.unknown() });

export interface SpaceNode {
  id: string;
  name: string;
  depth: number;
  capacities: Record<string, number>;
  setupBufferMin: number;
  strikeBufferMin: number;
  children: SpaceNode[];
}

@Injectable()
export class VenuesService {
  constructor(@Inject(DbService) private readonly dbs: DbService) {}

  createVenue(auth: AuthUser, t: TenantAccess, b: z.infer<typeof CreateVenueBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO venues (tenant_id, name, address, lat, lng, timezone)
         VALUES ($1, $2, $3::jsonb, $4, $5, coalesce($6, 'Africa/Johannesburg')) RETURNING id`,
        [
          t.tenantId,
          b.name,
          JSON.stringify(b.address),
          b.lat ?? null,
          b.lng ?? null,
          b.timezone ?? null,
        ],
      );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "venue.created",
        entity: "venue",
        entityId: rows[0]!.id,
      });
      return { id: rows[0]!.id, ...b, published: false };
    });
  }

  listVenues(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(
      auth,
      t,
      async (tx) =>
        (
          await tx.query(
            `SELECT v.id, v.name, v.address, v.published,
                  (SELECT count(*)::int FROM spaces s WHERE s.venue_id = v.id) AS "spaceCount"
             FROM venues v WHERE v.tenant_id = $1 ORDER BY v.name`,
            [t.tenantId],
          )
        ).rows,
    );
  }

  private async spaceTree(tx: Queryable, venueId: string): Promise<SpaceNode[]> {
    const { rows } = await tx.query<{
      id: string;
      parent_space_id: string | null;
      name: string;
      depth: number;
      capacities: Record<string, number>;
      setup_min: number;
      strike_min: number;
    }>(
      `SELECT id, parent_space_id, name, depth, capacities,
              (extract(epoch FROM setup_buffer) / 60)::int AS setup_min,
              (extract(epoch FROM strike_buffer) / 60)::int AS strike_min
         FROM spaces WHERE venue_id = $1 ORDER BY path`,
      [venueId],
    );
    const byId = new Map<string, SpaceNode>();
    const roots: SpaceNode[] = [];
    for (const r of rows) {
      const node: SpaceNode = {
        id: r.id,
        name: r.name,
        depth: r.depth,
        capacities: r.capacities,
        setupBufferMin: r.setup_min,
        strikeBufferMin: r.strike_min,
        children: [],
      };
      byId.set(r.id, node);
      const parent = r.parent_space_id ? byId.get(r.parent_space_id) : undefined;
      (parent ? parent.children : roots).push(node);
    }
    return roots;
  }

  getVenue(auth: AuthUser, t: TenantAccess, id: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx.query<Record<string, unknown>>(
        "SELECT id, name, address, lat, lng, timezone, published FROM venues WHERE id = $1 AND tenant_id = $2",
        [id, t.tenantId],
      );
      if (!rows[0]) throw new AppError("NOT_FOUND", "Venue not found");
      return { ...rows[0], spaces: await this.spaceTree(tx, id) };
    });
  }

  updateVenue(auth: AuthUser, t: TenantAccess, id: string, b: z.infer<typeof UpdateVenueBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `UPDATE venues SET name = coalesce($3, name), published = coalesce($4, published), updated_at = now()
          WHERE id = $1 AND tenant_id = $2 RETURNING id`,
        [id, t.tenantId, b.name ?? null, b.published ?? null],
      );
      if (!rows[0]) throw new AppError("NOT_FOUND", "Venue not found");
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "venue.updated",
        entity: "venue",
        entityId: id,
        diff: b,
      });
      return { id, ...b };
    });
  }

  /** Add a space under the venue or under another space (Req 1.5.1). */
  createSpace(
    auth: AuthUser,
    t: TenantAccess,
    venueId: string,
    b: z.infer<typeof CreateSpaceBody>,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const v = await tx.query("SELECT 1 FROM venues WHERE id = $1 AND tenant_id = $2", [
        venueId,
        t.tenantId,
      ]);
      if (!v.rows[0]) throw new AppError("NOT_FOUND", "Venue not found");
      let parentPath = "/";
      let depth = 0;
      if (b.parentSpaceId) {
        const p = await tx.query<{ path: string; depth: number }>(
          "SELECT path, depth FROM spaces WHERE id = $1 AND venue_id = $2 AND tenant_id = $3",
          [b.parentSpaceId, venueId, t.tenantId],
        );
        if (!p.rows[0]) throw new AppError("NOT_FOUND", "Parent space not found in this venue");
        parentPath = p.rows[0].path;
        depth = p.rows[0].depth + 1;
      }
      const { rows } = await tx
        .query<{ id: string }>(
          `INSERT INTO spaces (tenant_id, venue_id, parent_space_id, path, depth, name, capacities, setup_buffer, strike_buffer)
           VALUES ($1, $2, $3, '', $4, $5, $6::jsonb, make_interval(mins => $7), make_interval(mins => $8)) RETURNING id`,
          [
            t.tenantId,
            venueId,
            b.parentSpaceId ?? null,
            depth,
            b.name,
            JSON.stringify(b.capacities ?? {}),
            b.setupBufferMin ?? 0,
            b.strikeBufferMin ?? 0,
          ],
        )
        .catch((e: { code?: string }) => {
          if (e.code === "23505")
            throw new AppError("CONFLICT", "A space with that name already exists here");
          if (e.code === "23514")
            throw new AppError("VALIDATION_FAILED", "Spaces can be nested at most 20 levels deep");
          throw e;
        });
      const id = rows[0]!.id;
      await tx.query("UPDATE spaces SET path = $2 WHERE id = $1", [id, `${parentPath}${id}/`]);
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "space.created",
        entity: "space",
        entityId: id,
        diff: { venueId, parent: b.parentSpaceId ?? null },
      });
      return { id, venueId, parentSpaceId: b.parentSpaceId ?? null, depth, name: b.name };
    });
  }

  createAmenity(auth: AuthUser, t: TenantAccess, b: z.infer<typeof AmenityBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx
        .query<{ id: string }>(
          "INSERT INTO amenity_tags (tenant_id, name, unit, default_price_minor) VALUES ($1, $2, $3, $4) RETURNING id",
          [t.tenantId, b.name, b.unit ?? null, b.defaultPriceMinor ?? null],
        )
        .catch((e: { code?: string }) => {
          if (e.code === "23505") throw new AppError("CONFLICT", "That tag exists");
          throw e;
        });
      return { id: rows[0]!.id, ...b };
    });
  }

  listAmenities(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(
      auth,
      t,
      async (tx) =>
        (
          await tx.query(
            `SELECT id, name, unit, default_price_minor AS "defaultPriceMinor" FROM amenity_tags WHERE tenant_id = $1 ORDER BY name`,
            [t.tenantId],
          )
        ).rows,
    );
  }

  /** Replace a space's amenity list (Req 1.5.3). */
  setSpaceAmenities(
    auth: AuthUser,
    t: TenantAccess,
    spaceId: string,
    items: z.infer<typeof SpaceAmenitiesBody>,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const s = await tx.query("SELECT 1 FROM spaces WHERE id = $1 AND tenant_id = $2", [
        spaceId,
        t.tenantId,
      ]);
      if (!s.rows[0]) throw new AppError("NOT_FOUND", "Space not found");
      await tx.query("DELETE FROM space_amenities WHERE space_id = $1", [spaceId]);
      for (const i of items) {
        await tx
          .query(
            `INSERT INTO space_amenities (tenant_id, space_id, amenity_tag_id, quantity, price_minor)
           SELECT $1, $2, a.id, $4, $5 FROM amenity_tags a WHERE a.id = $3 AND a.tenant_id = $1`,
            [t.tenantId, spaceId, i.amenityTagId, i.quantity, i.priceMinor ?? null],
          )
          .then((r) => {
            if (!r.rowCount) throw new AppError("NOT_FOUND", `Amenity ${i.amenityTagId} not found`);
          });
      }
      return { spaceId, amenities: items };
    });
  }

  // ------------------------------------------------------------ layouts (Req 2.1)

  createLayout(
    auth: AuthUser,
    t: TenantAccess,
    spaceId: string,
    b: z.infer<typeof CreateLayoutBody>,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const s = await tx.query("SELECT 1 FROM spaces WHERE id = $1 AND tenant_id = $2", [
        spaceId,
        t.tenantId,
      ]);
      if (!s.rows[0]) throw new AppError("NOT_FOUND", "Space not found");
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO layouts (tenant_id, space_id, name) VALUES ($1, $2, $3) RETURNING id",
        [t.tenantId, spaceId, b.name],
      );
      return { id: rows[0]!.id, spaceId, name: b.name, latestVersion: null };
    });
  }

  listLayouts(auth: AuthUser, t: TenantAccess, spaceId: string) {
    return this.dbs.forTenant(
      auth,
      t,
      async (tx) =>
        (
          await tx.query(
            `SELECT l.id, l.name, l.cloned_from AS "clonedFrom",
                  (SELECT max(version) FROM layout_versions v WHERE v.layout_id = l.id) AS "latestVersion"
             FROM layouts l WHERE l.space_id = $1 AND l.tenant_id = $2 ORDER BY l.name`,
            [spaceId, t.tenantId],
          )
        ).rows,
    );
  }

  private async insertVersion(
    tx: Queryable,
    auth: AuthUser,
    t: TenantAccess,
    layoutId: string,
    doc: unknown,
  ) {
    const lock = await tx.query(
      "SELECT 1 FROM layouts WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [layoutId, t.tenantId],
    );
    if (!lock.rows[0]) throw new AppError("NOT_FOUND", "Layout not found");
    const v = validateLayout(doc);
    if (!v.ok || !v.doc || !v.stats) {
      throw new AppError("VALIDATION_FAILED", "Layout has problems", { issues: v.issues });
    }
    const { rows } = await tx.query<{ version: number }>(
      `INSERT INTO layout_versions (tenant_id, layout_id, version, doc, stats, seat_count, capacity, created_by)
       SELECT $1, $2, coalesce(max(version), 0) + 1, $3::jsonb, $4::jsonb, $5, $6, $7 FROM layout_versions WHERE layout_id = $2
       RETURNING version`,
      [
        t.tenantId,
        layoutId,
        JSON.stringify(v.doc),
        JSON.stringify(v.stats),
        v.stats.sellableSeats,
        v.stats.totalCapacity,
        auth.userId,
      ],
    );
    return { layoutId, version: rows[0]!.version, stats: v.stats };
  }

  /** Each save is a new immutable version (Req 2.1.4). */
  saveVersion(auth: AuthUser, t: TenantAccess, layoutId: string, doc: unknown) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const out = await this.insertVersion(tx, auth, t, layoutId, doc);
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "layout.version_saved",
        entity: "layout",
        entityId: layoutId,
        diff: { version: out.version },
      });
      return out;
    });
  }

  /** Read a version. Works for own layouts and for layouts of published venues (organizers mapping tiers). */
  getVersion(auth: AuthUser, t: TenantAccess, layoutId: string, version: number | "latest") {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx.query<{
        version: number;
        doc: LayoutDoc;
        stats: unknown;
        created_at: Date;
      }>(
        version === "latest"
          ? "SELECT version, doc, stats, created_at FROM layout_versions WHERE layout_id = $1 ORDER BY version DESC LIMIT 1"
          : "SELECT version, doc, stats, created_at FROM layout_versions WHERE layout_id = $1 AND version = $2",
        version === "latest" ? [layoutId] : [layoutId, version],
      );
      const r = rows[0];
      if (!r) throw new AppError("NOT_FOUND", "Layout version not found");
      return {
        layoutId,
        version: r.version,
        doc: r.doc,
        stats: r.stats,
        accessible: toAccessibleList(r.doc),
        createdAt: r.created_at,
      };
    });
  }

  /** Copy the latest version into a new layout (Req 2.1.7). */
  cloneLayout(auth: AuthUser, t: TenantAccess, layoutId: string, name: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const src = await tx.query<{ space_id: string; doc: LayoutDoc | null }>(
        `SELECT l.space_id,
                (SELECT doc FROM layout_versions v WHERE v.layout_id = l.id ORDER BY version DESC LIMIT 1) AS doc
           FROM layouts l WHERE l.id = $1 AND l.tenant_id = $2`,
        [layoutId, t.tenantId],
      );
      const s = src.rows[0];
      if (!s) throw new AppError("NOT_FOUND", "Layout not found");
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO layouts (tenant_id, space_id, name, cloned_from) VALUES ($1, $2, $3, $4) RETURNING id",
        [t.tenantId, s.space_id, name, layoutId],
      );
      const id = rows[0]!.id;
      const v = s.doc ? await this.insertVersion(tx, auth, t, id, s.doc) : null;
      return { id, name, clonedFrom: layoutId, latestVersion: v?.version ?? null };
    });
  }

  /** Venue marketplace listing (published venues only). */
  publicVenues(city?: string) {
    return this.dbs.anonymous(
      async (tx) =>
        (
          await tx.query(
            `SELECT v.id, v.name, v.address, v.lat, v.lng,
                  (SELECT max((s.capacities->>'standing')::int) FROM spaces s WHERE s.venue_id = v.id) AS "maxStanding"
             FROM venues v WHERE v.published AND ($1::text IS NULL OR v.city = lower($1)) ORDER BY v.name LIMIT 100`,
            [city ?? null],
          )
        ).rows,
    );
  }
}
