import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { writeOutbox } from "@ep/outbox";
import {
  activePrice,
  nextWindow,
  quote,
  type FeeRule,
  type TaxRule,
  type TicketTypeInput,
} from "@ep/pricing";
import { AppError, slugify } from "@ep/shared";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import { sha256 } from "../auth/crypto.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";

const SECTORS = [
  "music",
  "sport",
  "food",
  "culture",
  "corporate",
  "nightlife",
  "community",
] as const;
const iso = z.string().datetime({ offset: true });

export const CreateEventBody = z
  .object({
    title: z.string().trim().min(3).max(140),
    slug: z
      .string()
      .regex(/^[a-z0-9-]{1,80}$/)
      .optional(),
    description: z.string().max(10_000).default(""),
    sector: z.enum(SECTORS),
    startsAt: iso,
    endsAt: iso,
    timezone: z.string().max(60).optional(),
    venueId: z.string().uuid().optional(),
    spaceId: z.string().uuid().optional(),
    settings: z
      .object({
        holdMinutes: z.number().int().min(5).max(30).optional(),
        qrRotationSec: z.number().int().min(15).max(30).optional(),
        otpRequired: z.boolean().optional(),
        waitingRoom: z.boolean().optional(),
        reentry: z.enum(["none", "unlimited", "with_exit"]).optional(),
      })
      .strict()
      .optional(),
  })
  .refine((b) => new Date(b.endsAt) > new Date(b.startsAt), {
    message: "endsAt must be after startsAt",
    path: ["endsAt"],
  });

export const UpdateEventBody = z
  .object({
    title: z.string().trim().min(3).max(140).optional(),
    description: z.string().max(10_000).optional(),
    startsAt: iso.optional(),
    endsAt: iso.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "nothing to change");

const Window = z
  .object({
    label: z.string().trim().min(1).max(60),
    priceMinor: z.number().int().min(0).max(100_000_000),
    startsAt: iso.optional(),
    endsAt: iso.optional(),
    qtyThreshold: z.number().int().positive().optional(),
    priority: z.number().int().min(0).max(100).default(0),
  })
  .refine(
    (w) => !w.startsAt || !w.endsAt || new Date(w.endsAt) > new Date(w.startsAt),
    "window ends before it starts",
  );

export const TicketTypeBody = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["reserved", "ga", "table", "timed", "pass", "bundle", "donation"]),
  feeMode: z.enum(["pass_on", "absorb"]).default("pass_on"),
  capacity: z.number().int().positive().max(1_000_000).optional(),
  maxPerOrder: z.number().int().min(1).max(100).default(10),
  maxPerAccount: z.number().int().positive().optional(),
  minDonationMinor: z.number().int().min(0).optional(),
  hidden: z.boolean().default(false),
  rules: z
    .object({
      minPerOrder: z.number().int().positive().optional(),
      requiresAnyOf: z.array(z.string().uuid()).max(20).optional(),
      accessCodeRequired: z.boolean().optional(),
      group: z.string().max(40).optional(),
    })
    .strict()
    .default({}),
  windows: z.array(Window).min(1).max(10),
});

export const AddOnBody = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["merch", "parking", "voucher"]).default("merch"),
  priceMinor: z.number().int().min(0),
  stock: z.number().int().min(0).optional(),
  variants: z
    .array(z.object({ name: z.string().max(40), options: z.array(z.string().max(40)).max(30) }))
    .max(5)
    .default([]),
});

export const SessionBody = z
  .object({
    label: z.string().trim().min(1).max(60),
    startsAt: iso,
    endsAt: iso,
    capacity: z.number().int().positive().optional(),
  })
  .refine((s) => new Date(s.endsAt) > new Date(s.startsAt), "session ends before it starts");

export const AccessCodeBody = z.object({
  code: z.string().trim().min(4).max(40),
  label: z.string().trim().min(1).max(60),
  unlocks: z.array(z.string().uuid()).min(1).max(20),
  maxUses: z.number().int().positive().optional(),
  expiresAt: iso.optional(),
});

export const QuoteBody = z.object({
  items: z
    .array(
      z.union([
        z.object({
          ticketTypeId: z.string().uuid(),
          qty: z.number().int().min(1).max(100),
          amountMinor: z.number().int().min(0).optional(),
        }),
        z.object({ addOnId: z.string().uuid(), qty: z.number().int().min(1).max(100) }),
      ]),
    )
    .min(1)
    .max(20),
  accessCode: z.string().max(40).optional(),
});

export const SearchQuery = z.object({
  q: z.string().trim().max(100).optional(),
  city: z.string().trim().max(80).optional(),
  sector: z.enum(SECTORS).optional(),
  from: iso.optional(),
  to: iso.optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

/** Platform defaults until commission rules land (Wave 1.5.7). */
export const DEFAULT_FEE: FeeRule = { fixedMinor: 500, bps: 300 };
const TAX_BY_COUNTRY: Record<string, TaxRule> = {
  ZA: { rateBps: 1500, inclusive: true },
  NA: { rateBps: 1500, inclusive: true },
  BW: { rateBps: 1400, inclusive: true },
  KE: { rateBps: 1600, inclusive: true },
  NG: { rateBps: 750, inclusive: true },
};
export const taxFor = (country: string): TaxRule =>
  TAX_BY_COUNTRY[country] ?? { rateBps: 0, inclusive: true };

const codeHash = (eventId: string, code: string) =>
  sha256(`${eventId}:${code.trim().toUpperCase()}`);

export interface TTRow {
  id: string;
  name: string;
  kind: TicketTypeInput["kind"];
  fee_mode: TicketTypeInput["feeMode"];
  capacity: number | null;
  max_per_order: number;
  max_per_account: number | null;
  min_donation_minor: string | null;
  rules: TicketTypeInput["rules"];
  sold: number;
  windows: {
    id: string;
    label: string;
    price_minor: string;
    starts_at: string | null;
    ends_at: string | null;
    qty_threshold: number | null;
    priority: number;
  }[];
}

export function toInput(r: TTRow): TicketTypeInput {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    feeMode: r.fee_mode,
    maxPerOrder: r.max_per_order,
    maxPerAccount: r.max_per_account,
    rules: r.rules ?? {},
    sold: r.sold,
    ...(r.min_donation_minor != null ? { minDonationMinor: Number(r.min_donation_minor) } : {}),
    windows: (r.windows ?? []).map((w) => ({
      id: w.id,
      label: w.label,
      priceMinor: Number(w.price_minor),
      startsAt: w.starts_at ? new Date(w.starts_at) : null,
      endsAt: w.ends_at ? new Date(w.ends_at) : null,
      qtyThreshold: w.qty_threshold,
      priority: w.priority,
    })),
  };
}

export const TT_SQL = `
  SELECT t.id, t.name, t.kind, t.fee_mode, t.capacity, t.max_per_order, t.max_per_account, t.min_donation_minor,
         t.rules, t.sold, t.hidden,
         coalesce((SELECT json_agg(json_build_object('id', w.id, 'label', w.label, 'price_minor', w.price_minor,
                     'starts_at', w.starts_at, 'ends_at', w.ends_at, 'qty_threshold', w.qty_threshold, 'priority', w.priority)
                     ORDER BY w.priority, w.price_minor)
                   FROM price_windows w WHERE w.ticket_type_id = t.id), '[]') AS windows
    FROM ticket_types t WHERE t.event_id = $1 ORDER BY t.sort, t.name`;

@Injectable()
export class EventsService {
  constructor(@Inject(DbService) private readonly dbs: DbService) {}

  private async loadEvent(tx: Queryable, id: string, tenantId?: string) {
    const { rows } = await tx.query<
      Record<string, unknown> & {
        tenant_id: string;
        status: string;
        currency: string;
        country: string;
      }
    >(
      `SELECT e.*, t.country FROM events e JOIN tenants t ON t.id = e.tenant_id
        WHERE e.id = $1 ${tenantId ? "AND e.tenant_id = $2" : ""}`,
      tenantId ? [id, tenantId] : [id],
    );
    return rows[0];
  }

  /** Organizer creates a draft event (Req 3.1). */
  create(auth: AuthUser, t: TenantAccess, b: z.infer<typeof CreateEventBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const ten = await tx.query<{ type: string; default_currency: string }>(
        "SELECT type, default_currency FROM tenants WHERE id = $1",
        [t.tenantId],
      );
      if (ten.rows[0]?.type !== "organizer")
        throw new AppError("FORBIDDEN", "Only organizer accounts create events");
      let city: string | null = null;
      if (b.venueId) {
        // Own venue, or any published venue (RLS decides what is visible).
        const v = await tx.query<{ city: string }>(
          "SELECT address->>'city' AS city FROM venues WHERE id = $1",
          [b.venueId],
        );
        if (!v.rows[0]) throw new AppError("NOT_FOUND", "Venue not found");
        city = v.rows[0].city;
        if (b.spaceId) {
          const s = await tx.query("SELECT 1 FROM spaces WHERE id = $1 AND venue_id = $2", [
            b.spaceId,
            b.venueId,
          ]);
          if (!s.rows[0]) throw new AppError("NOT_FOUND", "Space not found in that venue");
        }
      } else if (b.spaceId) {
        throw new AppError("VALIDATION_FAILED", "spaceId needs venueId");
      }
      const base = b.slug ?? (slugify(b.title).slice(0, 70) || "event");
      let slug = base;
      for (let i = 2; ; i++) {
        const taken = await tx.query("SELECT 1 FROM events WHERE tenant_id = $1 AND slug = $2", [
          t.tenantId,
          slug,
        ]);
        if (!taken.rows[0]) break;
        if (b.slug) throw new AppError("CONFLICT", "You already have an event with that link");
        slug = `${base}-${i}`;
      }
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO events (tenant_id, venue_id, space_id, slug, title, description, sector, starts_at, ends_at, timezone, currency, city, settings)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10,'Africa/Johannesburg'),$11,$12,$13::jsonb) RETURNING id`,
        [
          t.tenantId,
          b.venueId ?? null,
          b.spaceId ?? null,
          slug,
          b.title,
          b.description,
          b.sector,
          b.startsAt,
          b.endsAt,
          b.timezone ?? null,
          ten.rows[0].default_currency,
          city,
          JSON.stringify(b.settings ?? {}),
        ],
      );
      const id = rows[0]!.id;
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "event.created",
        entity: "event",
        entityId: id,
      });
      return { id, slug, status: "draft" as const };
    });
  }

  list(auth: AuthUser, t: TenantAccess, status?: string) {
    return this.dbs.forTenant(
      auth,
      t,
      async (tx) =>
        (
          await tx.query(
            `SELECT e.id, e.slug, e.title, e.sector, e.status, e.starts_at AS "startsAt", e.city,
                  coalesce((SELECT sum(sold)::int FROM ticket_types tt WHERE tt.event_id = e.id), 0) AS sold,
                  (SELECT sum(capacity)::int FROM ticket_types tt WHERE tt.event_id = e.id) AS capacity
             FROM events e WHERE e.tenant_id = $1 AND ($2::text IS NULL OR e.status::text = $2)
            ORDER BY e.starts_at`,
            [t.tenantId, status ?? null],
          )
        ).rows,
    );
  }

  get(auth: AuthUser, t: TenantAccess, id: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const e = await this.loadEvent(tx, id, t.tenantId);
      if (!e) throw new AppError("NOT_FOUND", "Event not found");
      return this.detail(tx, e, { includeHidden: true });
    });
  }

  private async detail(
    tx: Queryable,
    e: Record<string, unknown> & { country: string; currency: string },
    opts: { includeHidden: boolean },
  ) {
    const now = new Date();
    const tts = (await tx.query<TTRow & { hidden: boolean }>(TT_SQL, [e.id])).rows.filter(
      (r) => opts.includeHidden || !r.hidden,
    );
    const addOns = (
      await tx.query(
        `SELECT id, name, kind, price_minor::int AS "priceMinor", stock, sold, variants FROM add_ons WHERE event_id = $1 ORDER BY name`,
        [e.id],
      )
    ).rows;
    const sessions = (
      await tx.query(
        `SELECT id, label, starts_at AS "startsAt", ends_at AS "endsAt", capacity FROM event_sessions WHERE event_id = $1 ORDER BY starts_at`,
        [e.id],
      )
    ).rows;
    return {
      id: e.id,
      slug: e.slug,
      title: e.title,
      description: e.description,
      sector: e.sector,
      status: e.status,
      startsAt: e.starts_at,
      endsAt: e.ends_at,
      timezone: e.timezone,
      currency: e.currency,
      city: e.city,
      venueId: e.venue_id,
      spaceId: e.space_id,
      ticketTypes: tts.map((r) => {
        const input = toInput(r);
        const ap = activePrice(input, now);
        const nw = nextWindow(input, now);
        return {
          id: r.id,
          name: r.name,
          kind: r.kind,
          feeMode: r.fee_mode,
          capacity: r.capacity,
          sold: r.sold,
          remaining: r.capacity != null ? r.capacity - r.sold : null,
          maxPerOrder: r.max_per_order,
          locked: input.rules?.accessCodeRequired === true,
          price: ap
            ? {
                windowId: ap.window.id,
                label: ap.window.label,
                priceMinor: ap.window.priceMinor,
                endsAt: ap.endsAt,
              }
            : null,
          nextWindow: nw
            ? { label: nw.label, priceMinor: nw.priceMinor, startsAt: nw.startsAt }
            : null,
          windows: input.windows,
        };
      }),
      addOns,
      sessions,
    };
  }

  update(auth: AuthUser, t: TenantAccess, id: string, b: z.infer<typeof UpdateEventBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const { rows } = await tx
        .query<{ id: string }>(
          `UPDATE events SET title = coalesce($3, title), description = coalesce($4, description),
                  starts_at = coalesce($5::timestamptz, starts_at), ends_at = coalesce($6::timestamptz, ends_at), updated_at = now()
            WHERE id = $1 AND tenant_id = $2 AND status IN ('draft', 'published', 'paused') RETURNING id`,
          [
            id,
            t.tenantId,
            b.title ?? null,
            b.description ?? null,
            b.startsAt ?? null,
            b.endsAt ?? null,
          ],
        )
        .catch((e: { code?: string }) => {
          if (e.code === "23514")
            throw new AppError("VALIDATION_FAILED", "endsAt must be after startsAt");
          throw e;
        });
      if (!rows[0]) throw new AppError("NOT_FOUND", "Event not found or closed");
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "event.updated",
        entity: "event",
        entityId: id,
        diff: b,
      });
      if (b.startsAt || b.endsAt) {
        // Ticket holders get a time-change alert (Req 4.3.3) from this event.
        await writeOutbox(tx, {
          type: "event.changed",
          aggregate: "event",
          aggregateId: id,
          tenantId: t.tenantId,
          payload: { fields: Object.keys(b) },
        });
      }
      return { id, ...b };
    });
  }

  private async ownedEvent(tx: Queryable, t: TenantAccess, id: string) {
    const r = await tx.query<{ status: string }>(
      "SELECT status FROM events WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [id, t.tenantId],
    );
    if (!r.rows[0]) throw new AppError("NOT_FOUND", "Event not found");
    if (r.rows[0].status === "ended" || r.rows[0].status === "cancelled")
      throw new AppError("CONFLICT", "Event is closed");
    return r.rows[0];
  }

  addTicketType(
    auth: AuthUser,
    t: TenantAccess,
    eventId: string,
    b: z.infer<typeof TicketTypeBody>,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      await this.ownedEvent(tx, t, eventId);
      if ((b.kind === "ga" || b.kind === "timed" || b.kind === "pass") && !b.capacity) {
        throw new AppError("VALIDATION_FAILED", "General admission tickets need a capacity", {
          field: "capacity",
        });
      }
      if (b.rules.requiresAnyOf?.length) {
        const ok = await tx.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM ticket_types WHERE event_id = $1 AND id = ANY($2::uuid[])",
          [eventId, b.rules.requiresAnyOf],
        );
        if (ok.rows[0]!.n !== b.rules.requiresAnyOf.length)
          throw new AppError("VALIDATION_FAILED", "requiresAnyOf has unknown ticket types");
      }
      const { rows } = await tx
        .query<{ id: string }>(
          `INSERT INTO ticket_types (tenant_id, event_id, name, kind, fee_mode, capacity, max_per_order, max_per_account, min_donation_minor, rules, hidden,
                                     sort)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,(SELECT coalesce(max(sort),0)+1 FROM ticket_types WHERE event_id = $2)) RETURNING id`,
          [
            t.tenantId,
            eventId,
            b.name,
            b.kind,
            b.feeMode,
            b.capacity ?? null,
            b.maxPerOrder,
            b.maxPerAccount ?? null,
            b.minDonationMinor ?? null,
            JSON.stringify(b.rules),
            b.hidden,
          ],
        )
        .catch((e: { code?: string }) => {
          if (e.code === "23505")
            throw new AppError("CONFLICT", "A ticket type with that name exists");
          throw e;
        });
      const id = rows[0]!.id;
      for (const w of b.windows) {
        await tx.query(
          `INSERT INTO price_windows (tenant_id, ticket_type_id, label, price_minor, starts_at, ends_at, qty_threshold, priority)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            t.tenantId,
            id,
            w.label,
            w.priceMinor,
            w.startsAt ?? null,
            w.endsAt ?? null,
            w.qtyThreshold ?? null,
            w.priority,
          ],
        );
      }
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "ticket_type.created",
        entity: "ticket_type",
        entityId: id,
        diff: { eventId, name: b.name },
      });
      return { id, name: b.name, kind: b.kind };
    });
  }

  addAddOn(auth: AuthUser, t: TenantAccess, eventId: string, b: z.infer<typeof AddOnBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      await this.ownedEvent(tx, t, eventId);
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO add_ons (tenant_id, event_id, name, kind, price_minor, stock, variants) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING id",
        [
          t.tenantId,
          eventId,
          b.name,
          b.kind,
          b.priceMinor,
          b.stock ?? null,
          JSON.stringify(b.variants),
        ],
      );
      return { id: rows[0]!.id, ...b };
    });
  }

  addSession(auth: AuthUser, t: TenantAccess, eventId: string, b: z.infer<typeof SessionBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      await this.ownedEvent(tx, t, eventId);
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO event_sessions (tenant_id, event_id, label, starts_at, ends_at, capacity) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
        [t.tenantId, eventId, b.label, b.startsAt, b.endsAt, b.capacity ?? null],
      );
      return { id: rows[0]!.id, ...b };
    });
  }

  addAccessCode(
    auth: AuthUser,
    t: TenantAccess,
    eventId: string,
    b: z.infer<typeof AccessCodeBody>,
  ) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      await this.ownedEvent(tx, t, eventId);
      const ok = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM ticket_types WHERE event_id = $1 AND id = ANY($2::uuid[])",
        [eventId, b.unlocks],
      );
      if (ok.rows[0]!.n !== b.unlocks.length)
        throw new AppError("VALIDATION_FAILED", "unlocks has unknown ticket types");
      const { rows } = await tx
        .query<{ id: string }>(
          `INSERT INTO access_codes (tenant_id, event_id, code_hash, label, unlocks, max_uses, expires_at)
           VALUES ($1,$2,$3,$4,$5::uuid[],$6,$7) RETURNING id`,
          [
            t.tenantId,
            eventId,
            codeHash(eventId, b.code),
            b.label,
            b.unlocks,
            b.maxUses ?? null,
            b.expiresAt ?? null,
          ],
        )
        .catch((e: { code?: string }) => {
          if (e.code === "23505")
            throw new AppError("CONFLICT", "That code already exists for this event");
          throw e;
        });
      // The code itself is never stored or echoed back.
      return { id: rows[0]!.id, label: b.label, unlocks: b.unlocks };
    });
  }

  /** Publish checks (Req 1.2.4, 2.2.4 later): verified tenant for paid tickets, priced tiers, future date. */
  publish(auth: AuthUser, t: TenantAccess, id: string, opts: { confirmUnmapped?: boolean } = {}) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const ev = await this.ownedEvent(tx, t, id);
      if (ev.status === "published") return { id, status: "published" as const };
      const problems: string[] = [];
      const e = (
        await tx.query<{ ends_at: Date; verification_status: string }>(
          "SELECT e.ends_at, tn.verification_status FROM events e JOIN tenants tn ON tn.id = e.tenant_id WHERE e.id = $1",
          [id],
        )
      ).rows[0]!;
      if (new Date(e.ends_at) <= new Date()) problems.push("The event has already ended");
      const tts = (await tx.query<TTRow>(TT_SQL, [id])).rows;
      if (tts.length === 0) problems.push("Add at least one ticket type");
      for (const r of tts)
        if ((r.windows ?? []).length === 0) problems.push(`${r.name} has no price`);
      const paid = tts.some((r) => (r.windows ?? []).some((w) => Number(w.price_minor) > 0));
      if (paid && e.verification_status !== "approved")
        problems.push("Your account must be verified before selling paid tickets");
      const unm = (
        await tx.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM inventory_units WHERE event_id = $1 AND ticket_type_id IS NULL AND status = 'available'",
          [id],
        )
      ).rows[0]!.n;
      if (unm > 0 && !opts.confirmUnmapped) {
        problems.push(
          `${unm} seats have no ticket type. Map them, or publish with confirmUnmapped: true to leave them unsold.`,
        );
      }
      if (problems.length)
        throw new AppError("VALIDATION_FAILED", "Event cannot be published yet", {
          problems,
          unmappedSeats: unm,
        });
      await tx.query(
        "UPDATE events SET status = 'published', published_at = now(), updated_at = now() WHERE id = $1",
        [id],
      );
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "event.published",
        entity: "event",
        entityId: id,
      });
      await writeOutbox(tx, {
        type: "event.published",
        aggregate: "event",
        aggregateId: id,
        tenantId: t.tenantId,
        payload: {},
      });
      return { id, status: "published" as const };
    });
  }

  // ------------------------------------------------------------ public discovery (Req 1.3, 4.1.1)

  search(q: z.infer<typeof SearchQuery>) {
    let after: { s: string; id: string } | null = null;
    if (q.cursor) {
      try {
        const [s, id] = Buffer.from(q.cursor, "base64url").toString().split("|");
        if (s && id && /^[0-9a-f-]{36}$/.test(id)) after = { s, id };
      } catch {
        /* ignore bad cursor */
      }
    }
    return this.dbs.anonymous(async (tx) => {
      const { rows } = await tx.query<{
        id: string;
        slug: string;
        title: string;
        sector: string;
        city: string | null;
        starts_at: Date;
        organizer: string;
        organizer_slug: string;
        from_minor: string | null;
      }>(
        `SELECT e.id, e.slug, e.title, e.sector, e.city, e.starts_at, h.display_name AS organizer, h.slug AS organizer_slug,
                (SELECT min(w.price_minor) FROM ticket_types tt JOIN price_windows w ON w.ticket_type_id = tt.id
                  WHERE tt.event_id = e.id AND NOT tt.hidden
                    AND (w.starts_at IS NULL OR w.starts_at <= now()) AND (w.ends_at IS NULL OR w.ends_at > now())) AS from_minor
           FROM events e
           CROSS JOIN LATERAL tenant_public(e.tenant_id) h
          WHERE e.status = 'published' AND e.ends_at > now()
            AND ($1::text IS NULL OR e.search @@ websearch_to_tsquery('simple', $1))
            AND ($2::text IS NULL OR lower(e.city) = lower($2))
            AND ($3::text IS NULL OR e.sector::text = $3)
            AND ($4::timestamptz IS NULL OR e.starts_at >= $4)
            AND ($5::timestamptz IS NULL OR e.starts_at < $5)
            AND ($6::timestamptz IS NULL OR (e.starts_at, e.id) > ($6::timestamptz, $7::uuid))
          ORDER BY e.starts_at, e.id
          LIMIT $8`,
        [
          q.q || null,
          q.city ?? null,
          q.sector ?? null,
          q.from ?? null,
          q.to ?? null,
          after?.s ?? null,
          after?.id ?? null,
          q.limit + 1,
        ],
      );
      const more = rows.length > q.limit;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          slug: r.slug,
          title: r.title,
          sector: r.sector,
          city: r.city,
          startsAt: r.starts_at,
          organizer: { name: r.organizer, slug: r.organizer_slug },
          fromPriceMinor: r.from_minor != null ? Number(r.from_minor) : null,
        })),
        nextCursor:
          more && last
            ? Buffer.from(`${new Date(last.starts_at).toISOString()}|${last.id}`).toString(
                "base64url",
              )
            : null,
      };
    });
  }

  publicEvent(id: string) {
    return this.dbs.anonymous(async (tx) => {
      const { rows } = await tx.query<
        Record<string, unknown> & { country: string; currency: string }
      >(
        `SELECT e.*, (SELECT country FROM tenant_public(e.tenant_id)) AS country FROM events e WHERE e.id = $1 AND e.status = 'published'`,
        [id],
      );
      if (!rows[0]) throw new AppError("NOT_FOUND", "Event not found");
      return this.detail(tx, rows[0], { includeHidden: false });
    });
  }

  /** Price a basket with the same engine checkout will use (no hold yet). */
  quote(id: string, b: z.infer<typeof QuoteBody>) {
    return this.dbs.anonymous(async (tx) => {
      const { rows } = await tx.query<{ currency: string; country: string }>(
        `SELECT e.currency, (SELECT country FROM tenant_public(e.tenant_id)) AS country FROM events e WHERE e.id = $1 AND e.status = 'published'`,
        [id],
      );
      const e = rows[0];
      if (!e) throw new AppError("NOT_FOUND", "Event not found");
      // Hidden types never sell publicly; access-code tiers are visible but locked until unlocked.
      const all = (await tx.query<TTRow & { hidden: boolean }>(TT_SQL, [id])).rows;
      let unlocked = new Set<string>();
      if (b.accessCode) {
        const u = await tx.query<{ ids: string[] | null }>(
          "SELECT redeem_access_code_preview($1, $2) AS ids",
          [id, codeHash(id, b.accessCode)],
        );
        unlocked = new Set(u.rows[0]?.ids ?? []);
        if (unlocked.size === 0)
          throw new AppError("VALIDATION_FAILED", "That code is not valid", {
            field: "accessCode",
          });
      }
      const addOns = (
        await tx.query<{
          id: string;
          name: string;
          price_minor: string;
          stock: number | null;
          sold: number;
        }>("SELECT id, name, price_minor, stock, sold FROM add_ons WHERE event_id = $1", [id])
      ).rows.map((a) => ({
        id: a.id,
        name: a.name,
        priceMinor: Number(a.price_minor),
        stock: a.stock,
        sold: a.sold,
      }));
      const q = quote(all.map(toInput), addOns, b.items, {
        now: new Date(),
        currency: e.currency,
        fee: DEFAULT_FEE,
        tax: taxFor(e.country),
        unlocked,
      });
      return { ...q, unlocked: [...unlocked] };
    });
  }
}
