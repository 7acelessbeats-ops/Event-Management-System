import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { writeOutbox } from "@ep/outbox";
import { quote, type CartLine } from "@ep/pricing";
import { AppError, Channel, E164 } from "@ep/shared";
import { createLogger } from "@ep/observability";
import { DbService } from "../common/db.service.js";
import { randomToken, safeEqual, sha256 } from "../auth/crypto.js";
import { DEFAULT_FEE, taxFor, TT_SQL, toInput, type TTRow } from "../events/events.service.js";
import { InventoryEvents } from "./inventory-events.js";

const log = createLogger({ service: "api" });
const Id = z.string().uuid();

/** POST /v1/holds — one contract for web, app, WhatsApp, kiosk and box office (Req 3.2.2). */
export const CreateHoldBody = z.object({
  eventId: Id,
  channel: Channel,
  items: z
    .array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("seat"), unitIds: z.array(Id).min(1).max(20) }),
        z.object({
          type: z.literal("best"),
          ticketTypeId: Id,
          quantity: z.number().int().min(1).max(20),
        }),
        z.object({
          type: z.literal("ga"),
          ticketTypeId: Id,
          quantity: z.number().int().min(1).max(50),
        }),
        z.object({
          type: z.literal("add_on"),
          addOnId: Id,
          quantity: z.number().int().min(1).max(50),
        }),
      ]),
    )
    .min(1)
    .max(20),
  contact: z.object({ phone: E164.optional(), email: z.string().email().optional() }).optional(),
});
export type CreateHoldBody = z.infer<typeof CreateHoldBody>;

const EXTEND_MINUTES = 5;
const DEFAULT_HOLD_MINUTES = 10;

interface Claimed {
  ticketTypeId: string;
  unitId?: string;
  poolId?: string;
  qty: number;
  label: string;
}

export interface HoldResult {
  holdId: string;
  holdToken?: string;
  expiresAt: string;
  items: Claimed[];
  pricing: {
    subtotalMinor: number;
    feesMinor: number;
    taxMinor: number;
    totalMinor: number;
    currency: string;
  };
  replayed?: boolean;
}

@Injectable()
export class HoldsService {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(InventoryEvents) private readonly events: InventoryEvents,
  ) {}

  private async ownerOf(eventId: string): Promise<string> {
    const r = await this.dbs.anonymous((tx) =>
      tx.query<{ tenant_id: string; status: string }>(
        "SELECT tenant_id, status::text FROM event_owner($1)",
        [eventId],
      ),
    );
    const o = r.rows[0];
    if (!o || o.status !== "published") throw new AppError("NOT_FOUND", "Event not found");
    return o.tenant_id;
  }

  /** Atomically claim seats/capacity for one buyer. All items succeed or none do. */
  async create(
    b: CreateHoldBody,
    ctx: { userId?: string; idempotencyKey?: string },
  ): Promise<HoldResult> {
    const tenantId = await this.ownerOf(b.eventId);
    const delta = {
      units: [] as { id: string; available: boolean }[],
      pools: [] as { id: string; available: number }[],
    };
    const result = await this.dbs.run({ tenantId, userId: ctx.userId ?? null }, async (tx) => {
      if (ctx.idempotencyKey) {
        const prior = await tx.query<{
          id: string;
          expires_at: Date;
          pricing: HoldResult["pricing"] & { items: Claimed[] };
        }>(
          "SELECT id, expires_at, pricing FROM holds WHERE event_id = $1 AND idempotency_key = $2",
          [b.eventId, ctx.idempotencyKey],
        );
        const p = prior.rows[0];
        if (p) {
          const { items, ...pricing } = p.pricing;
          return {
            holdId: p.id,
            expiresAt: new Date(p.expires_at).toISOString(),
            items,
            pricing,
            replayed: true,
          } satisfies HoldResult;
        }
      }
      // Free anything that has lapsed on this event first, so capacity is real.
      delta.pools.push(...(await this.releaseExpiredForEvent(tx, b.eventId, delta.units)));

      const ev = (
        await tx.query<{ currency: string; settings: { holdMinutes?: number }; country: string }>(
          "SELECT e.currency, e.settings, (SELECT country FROM tenant_public(e.tenant_id)) AS country FROM events e WHERE e.id = $1",
          [b.eventId],
        )
      ).rows[0]!;
      const holdMinutes = ev.settings?.holdMinutes ?? DEFAULT_HOLD_MINUTES;
      const tts = (
        await tx.query<TTRow & { hidden: boolean; capacity: number | null }>(TT_SQL, [b.eventId])
      ).rows;
      const ttById = new Map(tts.map((r) => [r.id, r]));

      const token = randomToken();
      const hold = (
        await tx.query<{ id: string; expires_at: Date }>(
          `INSERT INTO holds (tenant_id, event_id, channel, user_id, phone_e164, token_hash, idempotency_key, expires_at, pricing)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(mins => $8), '{}'::jsonb) RETURNING id, expires_at`,
          [
            tenantId,
            b.eventId,
            b.channel,
            ctx.userId ?? null,
            b.contact?.phone ?? null,
            sha256(token),
            ctx.idempotencyKey ?? null,
            holdMinutes,
          ],
        )
      ).rows[0]!;

      const claimed: Claimed[] = [];
      const seatIds: string[] = [];
      for (const it of b.items) {
        if (it.type === "seat") seatIds.push(...it.unitIds);
        if (it.type === "best") {
          const ids = await this.pickBest(tx, b.eventId, it.ticketTypeId, it.quantity);
          if (ids.length < it.quantity) {
            throw new AppError("SEAT_UNAVAILABLE", "Not enough seats left together", {
              ticketTypeId: it.ticketTypeId,
              available: ids.length,
            });
          }
          seatIds.push(...ids);
        }
      }
      if (new Set(seatIds).size !== seatIds.length)
        throw new AppError("VALIDATION_FAILED", "The same seat is listed twice");

      if (seatIds.length) {
        // The race-proof step: only rows still free are taken; a concurrent buyer gets 0 rows.
        const got = await tx.query<{ id: string; ticket_type_id: string; key: string }>(
          `UPDATE inventory_units SET status = 'held', hold_id = $3, held_until = $4, version = version + 1
            WHERE event_id = $1 AND id = ANY($2::uuid[]) AND ticket_type_id IS NOT NULL
              AND (status = 'available' OR (status = 'held' AND held_until < now()))
           RETURNING id, ticket_type_id, key`,
          [b.eventId, seatIds, hold.id, hold.expires_at],
        );
        if (got.rows.length !== seatIds.length) {
          const ok = new Set(got.rows.map((r) => r.id));
          throw new AppError("SEAT_UNAVAILABLE", "Some seats were just taken", {
            unavailable: seatIds.filter((id) => !ok.has(id)),
          });
        }
        for (const r of got.rows) {
          claimed.push({ ticketTypeId: r.ticket_type_id, unitId: r.id, qty: 1, label: r.key });
          delta.units.push({ id: r.id, available: false });
        }
      }

      for (const it of b.items) {
        if (it.type !== "ga") continue;
        const tt = ttById.get(it.ticketTypeId);
        if (!tt || tt.hidden) throw new AppError("NOT_FOUND", "Ticket type not found");
        const pools = await this.poolsFor(tx, tenantId, b.eventId, tt);
        let left = it.quantity;
        // A tier may sell from several zones; fill from the first with room, all-or-nothing overall.
        for (const p of pools) {
          if (left === 0) break;
          const take = Math.min(left, p.free);
          if (take <= 0) continue;
          const upd = await tx.query<{ capacity: number; held: number; sold: number }>(
            "UPDATE ga_pools SET held = held + $2 WHERE id = $1 AND capacity - held - sold >= $2 RETURNING capacity, held, sold",
            [p.id, take],
          );
          if (!upd.rows[0]) continue; // lost a race on this pool; try the next
          left -= take;
          claimed.push({ ticketTypeId: tt.id, poolId: p.id, qty: take, label: p.label });
          const r = upd.rows[0];
          delta.pools.push({ id: p.id, available: r.capacity - r.held - r.sold });
        }
        if (left > 0) {
          throw new AppError(
            "SEAT_UNAVAILABLE",
            `Only ${it.quantity - left} ${tt.name} tickets left`,
            {
              ticketTypeId: tt.id,
              available: it.quantity - left,
            },
          );
        }
      }

      // Price with the same engine as the public quote; limits are enforced here too.
      const cart: CartLine[] = [];
      const qtyByTt = new Map<string, number>();
      for (const c of claimed)
        qtyByTt.set(c.ticketTypeId, (qtyByTt.get(c.ticketTypeId) ?? 0) + c.qty);
      for (const [ticketTypeId, qty] of qtyByTt) cart.push({ ticketTypeId, qty });
      for (const it of b.items)
        if (it.type === "add_on") cart.push({ addOnId: it.addOnId, qty: it.quantity });
      const addOns = (
        await tx.query<{
          id: string;
          name: string;
          price_minor: string;
          stock: number | null;
          sold: number;
        }>("SELECT id, name, price_minor, stock, sold FROM add_ons WHERE event_id = $1", [
          b.eventId,
        ])
      ).rows.map((a) => ({
        id: a.id,
        name: a.name,
        priceMinor: Number(a.price_minor),
        stock: a.stock,
        sold: a.sold,
      }));
      // Seats already passed the lock; access codes for locked tiers come with checkout (1.5).
      const q = quote(tts.filter((r) => !r.hidden).map(toInput), addOns, cart, {
        now: new Date(),
        currency: ev.currency,
        fee: DEFAULT_FEE,
        tax: taxFor(ev.country),
      });
      if (!q.ok)
        throw new AppError("VALIDATION_FAILED", "These tickets cannot be bought together", {
          errors: q.errors,
        });

      for (const c of claimed) {
        await tx.query(
          "INSERT INTO hold_items (tenant_id, hold_id, ticket_type_id, unit_id, ga_pool_id, qty) VALUES ($1, $2, $3, $4, $5, $6)",
          [tenantId, hold.id, c.ticketTypeId, c.unitId ?? null, c.poolId ?? null, c.qty],
        );
      }
      const pricing = {
        subtotalMinor: q.subtotalMinor,
        feesMinor: q.feesMinor,
        taxMinor: q.taxMinor,
        totalMinor: q.totalMinor,
        currency: q.currency,
      };
      await tx.query("UPDATE holds SET pricing = $2::jsonb WHERE id = $1", [
        hold.id,
        JSON.stringify({ ...pricing, items: claimed, lines: q.lines }),
      ]);
      await writeOutbox(tx, {
        type: "hold.created",
        aggregate: "hold",
        aggregateId: hold.id,
        tenantId,
        payload: {
          eventId: b.eventId,
          channel: b.channel,
          expiresAt: new Date(hold.expires_at).toISOString(),
          totalMinor: q.totalMinor,
        },
      });
      return {
        holdId: hold.id,
        holdToken: token,
        expiresAt: new Date(hold.expires_at).toISOString(),
        items: claimed,
        pricing,
      } satisfies HoldResult;
    });
    if (!result.replayed) this.events.emit({ eventId: b.eventId, ...delta });
    return result;
  }

  /** Best available: N seats side by side, front rows first, as central as possible. */
  private async pickBest(
    tx: Queryable,
    eventId: string,
    ticketTypeId: string,
    n: number,
  ): Promise<string[]> {
    const { rows } = await tx.query<{
      id: string;
      container: string;
      row_label: string | null;
      row_order: number;
      seat_order: number;
    }>(
      `SELECT id, container, row_label, row_order, seat_order FROM inventory_units
        WHERE event_id = $1 AND ticket_type_id = $2 AND (status = 'available' OR (status = 'held' AND held_until < now()))
        ORDER BY container, row_order, seat_order
        FOR UPDATE SKIP LOCKED`,
      [eventId, ticketTypeId],
    );
    const rowsMap = new Map<string, typeof rows>();
    for (const r of rows) {
      const k = `${r.container}|${r.row_label ?? ""}`;
      const arr = rowsMap.get(k) ?? [];
      arr.push(r);
      rowsMap.set(k, arr);
    }
    let best: { ids: string[]; score: number } | null = null;
    for (const seats of rowsMap.values()) {
      const maxOrder = Math.max(...seats.map((s) => s.seat_order));
      const centre = maxOrder / 2;
      for (let i = 0; i + n <= seats.length; i++) {
        const run = seats.slice(i, i + n);
        if (run[n - 1]!.seat_order - run[0]!.seat_order !== n - 1) continue; // not side by side
        const mid = (run[0]!.seat_order + run[n - 1]!.seat_order) / 2;
        const score = run[0]!.row_order * 1000 + Math.abs(mid - centre);
        if (!best || score < best.score) best = { ids: run.map((s) => s.id), score };
      }
    }
    if (best) return best.ids;
    // No block of N together: take the N best single seats (front first).
    return [...rows]
      .sort((a, b) => a.row_order - b.row_order || a.seat_order - b.seat_order)
      .slice(0, n)
      .map((r) => r.id);
  }

  /** Pools a GA tier sells from; a mapless GA tier gets its own pool on first use. */
  private async poolsFor(
    tx: Queryable,
    tenantId: string,
    eventId: string,
    tt: TTRow & { capacity: number | null },
  ) {
    let pools = (
      await tx.query<{ id: string; label: string; free: number }>(
        "SELECT id, label, capacity - held - sold AS free FROM ga_pools WHERE event_id = $1 AND ticket_type_id = $2 ORDER BY key",
        [eventId, tt.id],
      )
    ).rows;
    if (pools.length === 0 && tt.capacity != null) {
      await tx.query(
        `INSERT INTO ga_pools (tenant_id, event_id, key, label, ticket_type_id, capacity, sold)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (event_id, key) DO NOTHING`,
        [tenantId, eventId, `tt:${tt.id}`, tt.name, tt.id, tt.capacity, tt.sold],
      );
      pools = (
        await tx.query<{ id: string; label: string; free: number }>(
          "SELECT id, label, capacity - held - sold AS free FROM ga_pools WHERE event_id = $1 AND ticket_type_id = $2 ORDER BY key",
          [eventId, tt.id],
        )
      ).rows;
    }
    return pools;
  }

  private async verifyToken(tx: Queryable, holdId: string, token: string) {
    const r = await tx.query<{
      token_hash: string;
      status: string;
      event_id: string;
      expired: boolean;
      extended: boolean;
    }>(
      "SELECT token_hash, status::text, event_id, expires_at < now() AS expired, extended FROM holds WHERE id = $1 FOR UPDATE",
      [holdId],
    );
    const h = r.rows[0];
    if (!h || !safeEqual(h.token_hash, sha256(token)))
      throw new AppError("NOT_FOUND", "Hold not found");
    return h;
  }

  /** Buyer gives the seats back early. */
  async release(holdId: string, token: string): Promise<void> {
    const tenantId = await this.lookupTenant(holdId);
    const out = await this.dbs.run({ tenantId }, async (tx) => {
      const h = await this.verifyToken(tx, holdId, token);
      if (h.status !== "active") return { eventId: h.event_id, units: [], pools: [] };
      const units: { id: string; available: boolean }[] = [];
      const pools = await this.releaseHolds(tx, [holdId], "released", units);
      return { eventId: h.event_id, units, pools };
    });
    this.events.emit(out);
  }

  /** One extra 5 minutes while the buyer is at the payment page (Req 3.2.6). */
  async extend(holdId: string, token: string): Promise<{ expiresAt: string }> {
    const tenantId = await this.lookupTenant(holdId);
    return this.dbs.run({ tenantId }, async (tx) => {
      const h = await this.verifyToken(tx, holdId, token);
      if (h.status !== "active" || h.expired)
        throw new AppError("HOLD_EXPIRED", "This hold has ended");
      if (h.extended) throw new AppError("CONFLICT", "A hold can only be extended once");
      const r = await tx.query<{ expires_at: Date }>(
        "UPDATE holds SET expires_at = expires_at + make_interval(mins => $2), extended = true WHERE id = $1 RETURNING expires_at",
        [holdId, EXTEND_MINUTES],
      );
      const exp = r.rows[0]!.expires_at;
      await tx.query(
        "UPDATE inventory_units SET held_until = $2 WHERE hold_id = $1 AND status = 'held'",
        [holdId, exp],
      );
      return { expiresAt: new Date(exp).toISOString() };
    });
  }

  async get(holdId: string, token: string) {
    const tenantId = await this.lookupTenant(holdId);
    return this.dbs.run({ tenantId }, async (tx) => {
      await this.verifyToken(tx, holdId, token);
      const r = await tx.query<{
        status: string;
        expires_at: Date;
        pricing: Record<string, unknown>;
        extended: boolean;
      }>("SELECT status::text, expires_at, pricing, extended FROM holds WHERE id = $1", [holdId]);
      const h = r.rows[0]!;
      return {
        holdId,
        status: h.status,
        expiresAt: new Date(h.expires_at).toISOString(),
        extended: h.extended,
        ...h.pricing,
      };
    });
  }

  private async lookupTenant(holdId: string): Promise<string> {
    const tid = await this.dbs.anonymous((tx) =>
      tx.query<{ tenant_id: string }>("SELECT tenant_id FROM hold_owner($1)", [holdId]),
    );
    const t = tid.rows[0]?.tenant_id;
    if (!t) throw new AppError("NOT_FOUND", "Hold not found");
    return t;
  }

  /** Close holds and give their seats and capacity back. Returns pool availability after. */
  private async releaseHolds(
    tx: Queryable,
    holdIds: string[],
    status: "released" | "expired",
    unitsOut: { id: string; available: boolean }[],
  ): Promise<{ id: string; available: number }[]> {
    const closed = (
      await tx.query<{ id: string }>(
        "UPDATE holds SET status = $2::hold_status, closed_at = now() WHERE id = ANY($1::uuid[]) AND status = 'active' RETURNING id",
        [holdIds, status],
      )
    ).rows.map((r) => r.id);
    if (closed.length === 0) return [];
    const units = await tx.query<{ id: string }>(
      `UPDATE inventory_units SET status = 'available', hold_id = NULL, held_until = NULL, version = version + 1
        WHERE hold_id = ANY($1::uuid[]) AND status = 'held' RETURNING id`,
      [closed],
    );
    for (const u of units.rows) unitsOut.push({ id: u.id, available: true });
    // Resale listings locked by these holds go back on the market.
    await tx.query(
      "UPDATE resale_listings SET status = 'listed', hold_id = NULL WHERE hold_id = ANY($1::uuid[]) AND status = 'held'",
      [closed],
    );
    const pools = await tx.query<{ id: string; capacity: number; held: number; sold: number }>(
      `UPDATE ga_pools p SET held = p.held - x.q
         FROM (SELECT ga_pool_id, sum(qty)::int AS q FROM hold_items WHERE hold_id = ANY($1::uuid[]) AND ga_pool_id IS NOT NULL GROUP BY 1) x
        WHERE p.id = x.ga_pool_id RETURNING p.id, p.capacity, p.held, p.sold`,
      [closed],
    );
    for (const id of closed) {
      await writeOutbox(tx, {
        type: status === "expired" ? "hold.expired" : "hold.released",
        aggregate: "hold",
        aggregateId: id,
        payload: {},
      });
    }
    return pools.rows.map((p) => ({ id: p.id, available: p.capacity - p.held - p.sold }));
  }

  private async releaseExpiredForEvent(
    tx: Queryable,
    eventId: string,
    unitsOut: { id: string; available: boolean }[],
  ) {
    const ids = (
      await tx.query<{ id: string }>(
        "SELECT id FROM holds WHERE event_id = $1 AND status = 'active' AND expires_at < now() FOR UPDATE SKIP LOCKED LIMIT 500",
        [eventId],
      )
    ).rows.map((r) => r.id);
    return ids.length ? this.releaseHolds(tx, ids, "expired", unitsOut) : [];
  }

  /** Background sweeper: release every lapsed hold within seconds (Req 3.2.5). */
  async sweepExpired(): Promise<number> {
    const tenants = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string }>("SELECT * FROM tenants_with_expired_holds(100)"),
      )
    ).rows;
    let total = 0;
    for (const { tenant_id } of tenants) {
      try {
        const out = await this.dbs.run({ tenantId: tenant_id }, async (tx) => {
          const holds = (
            await tx.query<{ id: string; event_id: string }>(
              "SELECT id, event_id FROM holds WHERE status = 'active' AND expires_at < now() ORDER BY expires_at FOR UPDATE SKIP LOCKED LIMIT 1000",
            )
          ).rows;
          const byEvent = new Map<string, string[]>();
          for (const h of holds)
            byEvent.set(h.event_id, [...(byEvent.get(h.event_id) ?? []), h.id]);
          const deltas = [];
          for (const [eventId, ids] of byEvent) {
            const units: { id: string; available: boolean }[] = [];
            const pools = await this.releaseHolds(tx, ids, "expired", units);
            deltas.push({ eventId, units, pools });
          }
          return { n: holds.length, deltas };
        });
        total += out.n;
        for (const d of out.deltas) this.events.emit(d);
      } catch (err) {
        log.error({ err, tenant_id }, "hold sweep failed for tenant");
      }
    }
    return total;
  }
}
