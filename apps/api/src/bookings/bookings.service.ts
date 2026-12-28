import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { writeOutbox } from "@ep/outbox";
import { AppError } from "@ep/shared";
import { createLogger } from "@ep/observability";
import { CONFIG, NOTIFIER } from "../tokens.js";
import type { AppConfig } from "../config.js";
import type { Notifier } from "../common/notifier.js";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import { randomToken, sha256 } from "../auth/crypto.js";
import { parseIcs, toIcs } from "./ical.js";

const log = createLogger({ service: "api" });
const iso = z.string().datetime({ offset: true });
const HOLD_KINDS = ["hold_1", "hold_2", "hold_3"] as const;

export const EntryBody = z
  .object({
    kind: z.enum(["hold", "confirmed", "blocked"]),
    title: z.string().trim().min(2).max(120),
    startsAt: iso,
    endsAt: iso,
    holderTenantId: z.string().uuid().optional(),
    holdDays: z.number().int().min(1).max(60).default(7),
  })
  .refine((b) => new Date(b.endsAt) > new Date(b.startsAt), {
    message: "endsAt must be after startsAt",
    path: ["endsAt"],
  });

export const InquiryBody = z
  .object({
    venueId: z.string().uuid(),
    spaceId: z.string().uuid().optional(),
    startsAt: iso,
    endsAt: iso,
    headcount: z.number().int().positive().max(200_000),
    budgetMinor: z.number().int().min(0).optional(),
    requirements: z.string().max(5000).default(""),
  })
  .refine((b) => new Date(b.endsAt) > new Date(b.startsAt), {
    message: "endsAt must be after startsAt",
    path: ["endsAt"],
  });

export const QuoteBody = z.object({
  spaceId: z.string().uuid(),
  pricingModel: z.enum(["hourly", "daily", "weekend", "min_spend", "door_deal"]),
  amountMinor: z.number().int().min(0).default(0),
  doorDealBps: z.number().int().min(0).max(10_000).optional(),
  doorDealMinMinor: z.number().int().min(0).optional(),
  notes: z.string().max(3000).default(""),
  validDays: z.number().int().min(1).max(60).default(7),
});

interface EntryRow {
  id: string;
  space_id: string;
  kind: string;
  title: string;
  holder_tenant_id: string | null;
  lower: Date;
  upper: Date;
}

const conflictOnExclusion = (e: { code?: string }) => {
  if (e.code === "23P01")
    throw new AppError(
      "CALENDAR_CONFLICT",
      "That time is already booked (including set-up and strike time)",
    );
  throw e;
};

/** Venue calendar with 1st/2nd/3rd holds, buffers and parent/child spaces; RFP inbox; iCal (Req 1.5.4–1.5.7, 2.3). */
@Injectable()
export class BookingsService {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
  ) {}

  private async space(tx: Queryable, spaceId: string) {
    const s = (
      await tx.query<{
        id: string;
        venue_id: string;
        path: string;
        setup_min: number;
        strike_min: number;
        tenant_id: string;
      }>(
        `SELECT id, venue_id, path, tenant_id, (extract(epoch FROM setup_buffer) / 60)::int AS setup_min, (extract(epoch FROM strike_buffer) / 60)::int AS strike_min
           FROM spaces WHERE id = $1`,
        [spaceId],
      )
    ).rows[0];
    if (!s) throw new AppError("NOT_FOUND", "Space not found");
    // One booking decision per venue at a time, so parent/child checks cannot race.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`venue:${s.venue_id}`]);
    return s;
  }

  /** Confirmed time on this space, any ancestor, or any descendant (Req 1.5.7, 2.3.6). */
  private async hierarchyClash(
    tx: Queryable,
    s: { venue_id: string; path: string },
    from: Date,
    to: Date,
    ignore?: string,
  ) {
    const r = await tx.query<{ title: string; name: string }>(
      `SELECT c.title, sp.name FROM calendar_entries c JOIN spaces sp ON sp.id = c.space_id
        WHERE sp.venue_id = $1 AND c.kind IN ('confirmed', 'blocked', 'external')
          AND ($2 LIKE sp.path || '%' OR sp.path LIKE $2 || '%')
          AND c.blocked_period && tstzrange($3, $4) AND ($5::uuid IS NULL OR c.id <> $5) LIMIT 1`,
      [s.venue_id, s.path, from, to, ignore ?? null],
    );
    return r.rows[0];
  }

  private window(s: { setup_min: number; strike_min: number }, startsAt: string, endsAt: string) {
    const from = new Date(new Date(startsAt).getTime() - s.setup_min * 60_000);
    const to = new Date(new Date(endsAt).getTime() + s.strike_min * 60_000);
    return { from, to };
  }

  createEntry(auth: AuthUser, t: TenantAccess, spaceId: string, b: z.infer<typeof EntryBody>) {
    return this.dbs.forTenant(auth, t, (tx) =>
      this.createEntryTx(tx, auth, t.tenantId, spaceId, b),
    );
  }

  async createEntryTx(
    tx: Queryable,
    auth: AuthUser | null,
    tenantId: string,
    spaceId: string,
    b: z.infer<typeof EntryBody>,
    quoteId?: string,
  ) {
    const s = await this.space(tx, spaceId);
    if (s.tenant_id !== tenantId) throw new AppError("NOT_FOUND", "Space not found");
    const { from, to } = this.window(s, b.startsAt, b.endsAt);
    const clash = await this.hierarchyClash(tx, s, from, to);
    if (clash)
      throw new AppError("CALENDAR_CONFLICT", `Clashes with "${clash.title}" in ${clash.name}`, {
        with: clash,
      });
    let kind: string = b.kind;
    if (b.kind === "hold") {
      const taken = new Set(
        (
          await tx.query<{ kind: string }>(
            "SELECT kind::text FROM calendar_entries WHERE space_id = $1 AND kind IN ('hold_1','hold_2','hold_3') AND blocked_period && tstzrange($2, $3)",
            [spaceId, from, to],
          )
        ).rows.map((r) => r.kind),
      );
      const free = HOLD_KINDS.find((k) => !taken.has(k));
      if (!free)
        throw new AppError(
          "CALENDAR_CONFLICT",
          "1st, 2nd and 3rd holds are all taken for that time",
        );
      kind = free;
    }
    const r = await tx
      .query<{ id: string }>(
        `INSERT INTO calendar_entries (tenant_id, space_id, kind, holder_tenant_id, title, period, blocked_period, expires_at, quote_id)
         VALUES ($1, $2, $3::calendar_kind, $4, $5, tstzrange($6, $7), tstzrange($8, $9), $10, $11) RETURNING id`,
        [
          tenantId,
          spaceId,
          kind,
          b.holderTenantId ?? null,
          b.title,
          b.startsAt,
          b.endsAt,
          from,
          to,
          b.kind === "hold" ? new Date(Date.now() + b.holdDays * 86400_000) : null,
          quoteId ?? null,
        ],
      )
      .catch(conflictOnExclusion);
    await audit(tx, auth, {
      tenantId,
      action: "calendar.entry_created",
      entity: "calendar_entry",
      entityId: r.rows[0]!.id,
      diff: { kind, spaceId },
    });
    return {
      id: r.rows[0]!.id,
      kind,
      blockedFrom: from.toISOString(),
      blockedTo: to.toISOString(),
    };
  }

  list(auth: AuthUser, t: TenantAccess, spaceId: string, fromIso?: string, toIso?: string) {
    return this.dbs.forTenant(
      auth,
      t,
      async (tx) =>
        (
          await tx.query(
            `SELECT id, kind::text, title, holder_tenant_id AS "holderTenantId", lower(period) AS "startsAt", upper(period) AS "endsAt",
                  lower(blocked_period) AS "blockedFrom", upper(blocked_period) AS "blockedTo", expires_at AS "expiresAt", challenge_deadline AS "challengeDeadline"
             FROM calendar_entries WHERE space_id = $1 AND blocked_period && tstzrange($2, $3) ORDER BY lower(blocked_period), kind`,
            [spaceId, fromIso ?? "-infinity", toIso ?? "infinity"],
          )
        ).rows,
    );
  }

  private async entry(tx: Queryable, id: string): Promise<EntryRow> {
    const r = await tx.query<EntryRow>(
      "SELECT id, space_id, kind::text, title, holder_tenant_id, lower(blocked_period) AS lower, upper(blocked_period) AS upper FROM calendar_entries WHERE id = $1 FOR UPDATE",
      [id],
    );
    if (!r.rows[0]) throw new AppError("NOT_FOUND", "Calendar entry not found");
    return r.rows[0];
  }

  /** Re-rank holds that overlap a freed slot: 2nd → 1st, 3rd → 2nd (Req 2.3.4). */
  private async promote(tx: Queryable, tenantId: string, spaceId: string, from: Date, to: Date) {
    const holds = (
      await tx.query<{ id: string; kind: string; holder_tenant_id: string | null }>(
        `SELECT id, kind::text, holder_tenant_id FROM calendar_entries
          WHERE space_id = $1 AND kind IN ('hold_1','hold_2','hold_3') AND blocked_period && tstzrange($2, $3) ORDER BY kind, created_at`,
        [spaceId, from, to],
      )
    ).rows;
    for (const [i, h] of holds.entries()) {
      const want = HOLD_KINDS[i]!;
      if (h.kind === want) continue;
      await tx.query(
        "UPDATE calendar_entries SET kind = $2::calendar_kind, challenge_deadline = NULL WHERE id = $1",
        [h.id, want],
      );
      await writeOutbox(tx, {
        type: "calendar.hold_promoted",
        aggregate: "calendar_entry",
        aggregateId: h.id,
        tenantId,
        payload: { from: h.kind, to: want, holderTenantId: h.holder_tenant_id },
      });
    }
  }

  async releaseTx(
    tx: Queryable,
    auth: AuthUser | null,
    tenantId: string,
    id: string,
    reason: string,
  ) {
    const e = await this.entry(tx, id);
    await this.space(tx, e.space_id);
    await tx.query("DELETE FROM calendar_entries WHERE id = $1", [id]);
    await this.promote(tx, tenantId, e.space_id, e.lower, e.upper);
    await audit(tx, auth, {
      tenantId,
      action: "calendar.entry_released",
      entity: "calendar_entry",
      entityId: id,
      diff: { reason, kind: e.kind },
    });
  }

  release(auth: AuthUser, t: TenantAccess, id: string) {
    return this.dbs
      .forTenant(auth, t, (tx) => this.releaseTx(tx, auth, t.tenantId, id, "released"))
      .then(() => ({ released: id }));
  }

  /** The 2nd hold challenges: the 1st must confirm by the deadline or lose the slot (Req 2.3.5). */
  challenge(auth: AuthUser, t: TenantAccess, id: string, hours = 48) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const e = await this.entry(tx, id);
      if (e.kind !== "hold_2") throw new AppError("CONFLICT", "Only the 2nd hold can challenge");
      const first = await tx.query<{ id: string }>(
        `UPDATE calendar_entries SET challenge_deadline = now() + make_interval(hours => $3)
          WHERE space_id = $1 AND kind = 'hold_1' AND blocked_period && tstzrange($2::timestamptz, $4::timestamptz) RETURNING id`,
        [e.space_id, e.lower, hours, e.upper],
      );
      if (!first.rows[0]) throw new AppError("CONFLICT", "There is no 1st hold to challenge");
      return {
        challenged: first.rows[0].id,
        deadline: new Date(Date.now() + hours * 3600_000).toISOString(),
      };
    });
  }

  confirm(auth: AuthUser, t: TenantAccess, id: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const e = await this.entry(tx, id);
      if (!["hold_1", "confirmed"].includes(e.kind))
        throw new AppError("CONFLICT", "Only the 1st hold can be confirmed");
      const s = await this.space(tx, e.space_id);
      const clash = await this.hierarchyClash(tx, s, e.lower, e.upper, id);
      if (clash)
        throw new AppError("CALENDAR_CONFLICT", `Clashes with "${clash.title}" in ${clash.name}`);
      await tx
        .query(
          "UPDATE calendar_entries SET kind = 'confirmed', expires_at = NULL, challenge_deadline = NULL WHERE id = $1",
          [id],
        )
        .catch(conflictOnExclusion);
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "calendar.confirmed",
        entity: "calendar_entry",
        entityId: id,
      });
      return { id, kind: "confirmed" };
    });
  }

  // ------------------------------------------------------------ RFP inbox (Req 1.5.4–1.5.6)

  createInquiry(auth: AuthUser, t: TenantAccess, b: z.infer<typeof InquiryBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const v = (
        await tx.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM venues WHERE id = $1 AND published",
          [b.venueId],
        )
      ).rows[0];
      if (!v) throw new AppError("NOT_FOUND", "Venue not found");
      if (v.tenant_id === t.tenantId)
        throw new AppError(
          "VALIDATION_FAILED",
          "This is your own venue — add it to the calendar directly",
        );
      const r = await tx.query<{ id: string }>(
        `INSERT INTO inquiries (tenant_id, organizer_tenant_id, venue_id, space_id, period, headcount, budget_minor, requirements, sla_due_at)
         VALUES ($1, $2, $3, $4, tstzrange($5, $6), $7, $8, $9, now() + interval '24 hours') RETURNING id`,
        [
          v.tenant_id,
          t.tenantId,
          b.venueId,
          b.spaceId ?? null,
          b.startsAt,
          b.endsAt,
          b.headcount,
          b.budgetMinor ?? null,
          b.requirements,
        ],
      );
      await writeOutbox(tx, {
        type: "inquiry.created",
        aggregate: "inquiry",
        aggregateId: r.rows[0]!.id,
        tenantId: v.tenant_id,
        payload: { organizer: t.tenantId },
      });
      return { id: r.rows[0]!.id, status: "new" };
    });
  }

  inquiries(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(
      auth,
      t,
      async (tx) =>
        (
          await tx.query(
            `SELECT i.id, i.status::text, i.headcount, i.budget_minor AS "budgetMinor", i.requirements, lower(i.period) AS "startsAt", upper(i.period) AS "endsAt",
                  i.tenant_id = $1 AS incoming, i.sla_due_at AS "slaDueAt",
                  coalesce((SELECT json_agg(json_build_object('id', q.id, 'pricingModel', q.pricing_model, 'amountMinor', q.amount_minor, 'doorDealBps', q.door_deal_bps, 'status', q.status, 'validUntil', q.valid_until))
                              FROM quotes q WHERE q.inquiry_id = i.id), '[]') AS quotes
             FROM inquiries i ORDER BY i.created_at DESC`,
            [t.tenantId],
          )
        ).rows,
    );
  }

  quote(auth: AuthUser, t: TenantAccess, inquiryId: string, b: z.infer<typeof QuoteBody>) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const i = (
        await tx.query<{ status: string }>(
          "SELECT status::text FROM inquiries WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
          [inquiryId, t.tenantId],
        )
      ).rows[0];
      if (!i) throw new AppError("NOT_FOUND", "Inquiry not found");
      if (!["new", "quoted"].includes(i.status))
        throw new AppError("CONFLICT", `Inquiry is ${i.status}`);
      if (b.pricingModel === "door_deal" && b.doorDealBps == null)
        throw new AppError("VALIDATION_FAILED", "A Door Deal needs a revenue share");
      const s = await tx.query("SELECT 1 FROM spaces WHERE id = $1 AND tenant_id = $2", [
        b.spaceId,
        t.tenantId,
      ]);
      if (!s.rows[0]) throw new AppError("NOT_FOUND", "Space not found");
      const q = await tx.query<{ id: string }>(
        `INSERT INTO quotes (tenant_id, inquiry_id, space_id, pricing_model, amount_minor, door_deal_bps, door_deal_min_minor, notes, valid_until)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(days => $9)) RETURNING id`,
        [
          t.tenantId,
          inquiryId,
          b.spaceId,
          b.pricingModel,
          b.amountMinor,
          b.doorDealBps ?? null,
          b.doorDealMinMinor ?? null,
          b.notes,
          b.validDays,
        ],
      );
      await tx.query("UPDATE inquiries SET status = 'quoted' WHERE id = $1", [inquiryId]);
      return { id: q.rows[0]!.id, status: "open" };
    });
  }

  /** Organizer accepts → a hold appears in the venue calendar for them (Req 1.5.5). */
  async acceptQuote(auth: AuthUser, t: TenantAccess, quoteId: string) {
    const q = (
      await this.dbs.forTenant(auth, t, (tx) =>
        tx.query<{
          venue_tenant: string;
          inquiry_id: string;
          space_id: string;
          status: string;
          valid: boolean;
          starts_at: Date;
          ends_at: Date;
        }>("SELECT * FROM quote_for_organizer($1, $2)", [quoteId, t.tenantId]),
      )
    ).rows[0];
    if (!q) throw new AppError("NOT_FOUND", "Quote not found");
    if (q.status !== "open" || !q.valid)
      throw new AppError("CONFLICT", "This quote is no longer open");
    return this.dbs.run({ tenantId: q.venue_tenant, userId: auth.userId }, async (tx) => {
      const org = (
        await tx.query<{ name: string }>("SELECT display_name AS name FROM tenant_public($1)", [
          t.tenantId,
        ])
      ).rows[0];
      const entry = await this.createEntryTx(
        tx,
        auth,
        q.venue_tenant,
        q.space_id,
        {
          kind: "hold",
          title: `${org?.name ?? "Organizer"} (quote)`,
          startsAt: new Date(q.starts_at).toISOString(),
          endsAt: new Date(q.ends_at).toISOString(),
          holderTenantId: t.tenantId,
          holdDays: 7,
        },
        quoteId,
      );
      await tx.query("UPDATE quotes SET status = 'accepted' WHERE id = $1", [quoteId]);
      await tx.query(
        "UPDATE quotes SET status = 'declined' WHERE inquiry_id = $1 AND id <> $2 AND status = 'open'",
        [q.inquiry_id, quoteId],
      );
      await tx.query("UPDATE inquiries SET status = 'accepted' WHERE id = $1", [q.inquiry_id]);
      await writeOutbox(tx, {
        type: "quote.accepted",
        aggregate: "quote",
        aggregateId: quoteId,
        tenantId: q.venue_tenant,
        payload: { organizer: t.tenantId, entryId: entry.id },
      });
      return { quoteId, hold: entry };
    });
  }

  // ------------------------------------------------------------ iCal (Req 2.3.8)

  async createIcalExport(auth: AuthUser, t: TenantAccess, spaceId: string) {
    const token = randomToken(24);
    await this.dbs.forTenant(auth, t, async (tx) => {
      const s = await tx.query("SELECT 1 FROM spaces WHERE id = $1 AND tenant_id = $2", [
        spaceId,
        t.tenantId,
      ]);
      if (!s.rows[0]) throw new AppError("NOT_FOUND", "Space not found");
      await tx.query(
        "INSERT INTO ical_feeds (tenant_id, space_id, direction, token_hash) VALUES ($1, $2, 'export', $3)",
        [t.tenantId, spaceId, sha256(token)],
      );
    });
    return { url: `${this.config.apiBaseUrl}/ical/${token}.ics` };
  }

  async icalFeed(token: string): Promise<string> {
    const o = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string; space_id: string }>("SELECT * FROM ical_feed_owner($1)", [
          sha256(token),
        ]),
      )
    ).rows[0];
    if (!o) throw new AppError("NOT_FOUND", "Feed not found");
    return this.dbs.run({ tenantId: o.tenant_id }, async (tx) => {
      const name =
        (await tx.query<{ name: string }>("SELECT name FROM spaces WHERE id = $1", [o.space_id]))
          .rows[0]?.name ?? "Space";
      const rows = (
        await tx.query<{ id: string; kind: string; title: string; s: Date; e: Date }>(
          "SELECT id, kind::text, title, lower(period) AS s, upper(period) AS e FROM calendar_entries WHERE space_id = $1 AND kind <> 'external' AND upper(period) > now() - interval '30 days'",
          [o.space_id],
        )
      ).rows;
      return toIcs(
        name,
        rows.map((r) => ({
          uid: `${r.id}@platform`,
          summary:
            r.kind === "confirmed" ? r.title : `${r.title} (${r.kind.replace("hold_", "hold ")})`,
          start: r.s,
          end: r.e,
          tentative: r.kind !== "confirmed",
        })),
      );
    });
  }

  addIcalImport(auth: AuthUser, t: TenantAccess, spaceId: string, url: string) {
    return this.dbs.forTenant(auth, t, async (tx) => {
      const s = await tx.query("SELECT 1 FROM spaces WHERE id = $1 AND tenant_id = $2", [
        spaceId,
        t.tenantId,
      ]);
      if (!s.rows[0]) throw new AppError("NOT_FOUND", "Space not found");
      const r = await tx.query<{ id: string }>(
        "INSERT INTO ical_feeds (tenant_id, space_id, direction, url) VALUES ($1, $2, 'import', $3) RETURNING id",
        [t.tenantId, spaceId, url],
      );
      return { id: r.rows[0]!.id };
    });
  }

  /** Pull an external calendar; its events become blocked time (polled every 10 minutes). */
  async syncIcalFeed(
    tenantId: string,
    feedId: string,
  ): Promise<{ imported: number; skipped: number; notModified?: boolean }> {
    const feed = (
      await this.dbs.run({ tenantId }, (tx) =>
        tx.query<{ url: string; etag: string | null; space_id: string }>(
          "SELECT url, etag, space_id FROM ical_feeds WHERE id = $1 AND direction = 'import'",
          [feedId],
        ),
      )
    ).rows[0];
    if (!feed) throw new AppError("NOT_FOUND", "Feed not found");
    const res = await this.config.fetch(feed.url, {
      headers: feed.etag ? { "if-none-match": feed.etag } : {},
    });
    if (res.status === 304) return { imported: 0, skipped: 0, notModified: true };
    if (!res.ok) throw new AppError("INTERNAL", `Calendar fetch failed: ${res.status}`);
    const events = parseIcs(await res.text());
    let imported = 0;
    let skipped = 0;
    await this.dbs.run({ tenantId }, async (tx) => {
      const s = await this.space(tx, feed.space_id);
      await tx.query("DELETE FROM calendar_entries WHERE ical_feed_id = $1", [feedId]);
      for (const ev of events) {
        // Savepoint per event so one clash does not drop the rest.
        await tx.query("SAVEPOINT ev");
        try {
          await tx.query(
            `INSERT INTO calendar_entries (tenant_id, space_id, kind, title, period, blocked_period, ical_feed_id, external_uid)
             VALUES ($1, $2, 'external', $3, tstzrange($4, $5), tstzrange($6, $7), $8, $9)`,
            [
              tenantId,
              feed.space_id,
              ev.summary.slice(0, 120) || "Busy",
              ev.start,
              ev.end,
              new Date(ev.start.getTime() - s.setup_min * 60_000),
              new Date(ev.end.getTime() + s.strike_min * 60_000),
              feedId,
              ev.uid,
            ],
          );
          await tx.query("RELEASE SAVEPOINT ev");
          imported++;
        } catch {
          await tx.query("ROLLBACK TO SAVEPOINT ev");
          skipped++;
        }
      }
      await tx.query(
        "UPDATE ical_feeds SET etag = $2, last_synced_at = now(), last_error = $3 WHERE id = $1",
        [feedId, res.headers.get("etag"), skipped ? `${skipped} events clash with bookings` : null],
      );
    });
    return { imported, skipped };
  }

  // ------------------------------------------------------------ background (expiries, challenges, SLA)

  async sweep(): Promise<number> {
    const tenants = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string }>("SELECT * FROM due_calendar_work()"),
      )
    ).rows;
    let n = 0;
    for (const { tenant_id } of tenants) {
      try {
        n += await this.dbs.run({ tenantId: tenant_id }, async (tx) => {
          const due = (
            await tx.query<{ id: string }>(
              "SELECT id FROM calendar_entries WHERE kind IN ('hold_1','hold_2','hold_3') AND (expires_at < now() OR challenge_deadline < now()) ORDER BY kind",
            )
          ).rows;
          for (const d of due) await this.releaseTx(tx, null, tenant_id, d.id, "expired");
          const late = (
            await tx.query<{ id: string }>(
              "UPDATE inquiries SET reminded_at = now() WHERE tenant_id = $1 AND status = 'new' AND sla_due_at < now() AND reminded_at IS NULL RETURNING id",
              [tenant_id],
            )
          ).rows;
          if (late.length) {
            const owners = (
              await tx.query<{ email: string | null }>(
                `SELECT u.email FROM memberships m JOIN roles r ON r.id = m.role_id AND r.builtin_key IN ('owner', 'admin') JOIN users u ON u.id = m.user_id
                WHERE m.tenant_id = $1 AND m.status = 'active'`,
                [tenant_id],
              )
            ).rows;
            for (const o of owners)
              if (o.email)
                await this.notifier.send({
                  to: o.email,
                  template: "inquiry_reminder",
                  data: { count: late.length },
                });
          }
          return due.length + late.length;
        });
      } catch (err) {
        log.error({ err, tenant_id }, "calendar sweep failed");
      }
    }
    return n;
  }
}
