import { randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { Subject } from "rxjs";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { writeOutbox } from "@ep/outbox";
import { AppError, E164, allocate, money } from "@ep/shared";
import { createLogger } from "@ep/observability";
import { CONFIG, NOTIFIER } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import type { Notifier } from "../common/notifier.js";
import type { AuthUser, TenantAccess } from "../common/auth-types.js";
import { encrypt, randomToken, safeEqual, sha256 } from "../auth/crypto.js";
import { ticketCode } from "../tickets/pass.js";
import { reissueTicket } from "../resale/resale.service.js";
import { ACCOUNTS, commissionBps, postLedger } from "./ledger.js";
import { PayFastProvider } from "./providers/payfast.js";
import { StripeProvider } from "./providers/stripe.js";
import { WebhookRejected, type PaymentProvider, type ProviderEvent } from "./providers/types.js";

const log = createLogger({ service: "api" });

export const CheckoutBody = z.object({
  holdId: z.string().uuid(),
  holdToken: z.string().min(20).max(100),
  buyer: z
    .object({
      name: z.string().trim().min(2).max(120),
      email: z.string().email().max(254).optional(),
      phone: E164.optional(),
    })
    .refine((b) => b.email || b.phone, "email or phone is required"),
  invoice: z
    .object({
      company: z.string().trim().min(2).max(160),
      taxNumber: z.string().trim().min(4).max(30),
      address: z.string().trim().max(300).optional(),
    })
    .optional(),
});
export type CheckoutBody = z.infer<typeof CheckoutBody>;

export const ProviderBody = z.object({ provider: z.enum(["payfast", "stripe"]) });
export const RefundBody = z.object({
  amountMinor: z.number().int().positive().optional(),
  reason: z.string().trim().min(3).max(300),
});

export interface OrderPaid {
  orderId: string;
  tenantId: string;
  eventId: string;
  channel: string;
}

/** Fan-out after an order is paid (ticket delivery on WhatsApp/email listens here). */
@Injectable()
export class OrderEvents {
  readonly paid = new Subject<OrderPaid>();
  readonly failed = new Subject<{ orderId: string; tenantId: string; reason: string }>();
}

class InventoryGone extends Error {}

interface OrderRow {
  id: string;
  tenant_id: string;
  event_id: string;
  hold_id: string;
  status: string;
  total_minor: string;
  subtotal_minor: string;
  fees_minor: string;
  absorbed_fees_minor: string;
  refunded_minor: string;
  currency: string;
  channel: string;
  buyer: { name: string; email?: string; phone?: string };
  token_hash: string;
}

@Injectable()
export class CheckoutService {
  readonly providers: Record<string, PaymentProvider>;

  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
    @Inject(OrderEvents) private readonly orderEvents: OrderEvents,
  ) {
    this.providers = {
      payfast: new PayFastProvider(config.payfast, (u, i) => config.fetch(u, i)),
      stripe: new StripeProvider(config.stripe, (u, i) => config.fetch(u, i)),
    };
  }

  private provider(code: string): PaymentProvider {
    const p = this.providers[code];
    if (!p) throw new AppError("NOT_FOUND", "Unknown payment provider");
    return p;
  }

  private async tenantOf(fn: string, arg: string): Promise<string> {
    const r = await this.dbs.anonymous((tx) =>
      tx.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${fn}($1)`, [arg]),
    );
    const t = r.rows[0]?.tenant_id;
    if (!t) throw new AppError("NOT_FOUND", "Not found");
    return t;
  }

  private async loadOrder(tx: Queryable, id: string, lock = false): Promise<OrderRow> {
    const r = await tx.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
      [id],
    );
    if (!r.rows[0]) throw new AppError("NOT_FOUND", "Order not found");
    return r.rows[0];
  }

  private checkOrderToken(o: OrderRow, token: string) {
    if (!token || !safeEqual(o.token_hash, sha256(token)))
      throw new AppError("NOT_FOUND", "Order not found");
  }

  // ------------------------------------------------------------ order from hold (Req 1.5.1)

  async createOrder(b: CheckoutBody, ctx: { userId?: string }) {
    const tenantId = await this.tenantOf("hold_owner", b.holdId);
    const token = randomToken();
    return this.dbs.run({ tenantId, userId: ctx.userId ?? null }, async (tx) => {
      const h = (
        await tx.query<{
          id: string;
          event_id: string;
          token_hash: string;
          status: string;
          expired: boolean;
          channel: string;
          pricing: HoldPricing;
        }>(
          "SELECT id, event_id, token_hash, status::text, expires_at < now() AS expired, channel::text, pricing FROM holds WHERE id = $1 FOR UPDATE",
          [b.holdId],
        )
      ).rows[0];
      if (!h || !safeEqual(h.token_hash, sha256(b.holdToken)))
        throw new AppError("NOT_FOUND", "Hold not found");
      if (h.status !== "active" || h.expired)
        throw new AppError("HOLD_EXPIRED", "Your seats were released. Please choose again.");
      const existing = await tx.query<{ id: string }>("SELECT id FROM orders WHERE hold_id = $1", [
        h.id,
      ]);
      if (existing.rows[0])
        throw new AppError("CONFLICT", "An order already exists for this hold", {
          orderId: existing.rows[0].id,
        });

      const p = h.pricing;
      const absorbed = (p.lines ?? [])
        .filter((l) => l.kind === "ticket" && l.feeMode === "absorb")
        .reduce((a, l) => a + l.unitFeeMinor * l.qty, 0);
      const buyer = {
        ...b.buyer,
        ...(b.invoice
          ? {
              company: b.invoice.company,
              taxNumber: b.invoice.taxNumber,
              address: b.invoice.address,
            }
          : {}),
      };
      const o = (
        await tx.query<{ id: string }>(
          `INSERT INTO orders (tenant_id, event_id, hold_id, user_id, buyer, channel, currency, subtotal_minor, fees_minor, absorbed_fees_minor,
                               tax_minor, total_minor, token_hash)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
          [
            tenantId,
            h.event_id,
            h.id,
            ctx.userId ?? null,
            JSON.stringify(buyer),
            h.channel,
            p.currency,
            p.subtotalMinor,
            p.feesMinor,
            absorbed,
            p.taxMinor,
            p.totalMinor,
            sha256(token),
          ],
        )
      ).rows[0]!;
      const lineFor = (ttId: string) =>
        (p.lines ?? []).find((l) => l.kind === "ticket" && l.itemId === ttId);
      for (const it of p.items ?? []) {
        const l = lineFor(it.ticketTypeId);
        await tx.query(
          `INSERT INTO order_items (tenant_id, order_id, kind, ticket_type_id, unit_id, ga_pool_id, label, qty, unit_price_minor, unit_fee_minor, fee_mode)
           VALUES ($1,$2,'ticket',$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            tenantId,
            o.id,
            it.ticketTypeId,
            it.unitId ?? null,
            it.poolId ?? null,
            it.label,
            it.qty,
            l?.unitPriceMinor ?? 0,
            l?.unitFeeMinor ?? 0,
            l?.feeMode ?? "pass_on",
          ],
        );
      }
      for (const l of (p.lines ?? []).filter((x) => (x.kind as string) === "resale")) {
        await tx.query(
          `INSERT INTO order_items (tenant_id, order_id, kind, resale_listing_id, label, qty, unit_price_minor, unit_fee_minor)
           VALUES ($1,$2,'resale',$3,$4,1,$5,$6)`,
          [tenantId, o.id, l.itemId, l.name, l.unitPriceMinor, l.unitFeeMinor],
        );
      }
      for (const l of (p.lines ?? []).filter((x) => x.kind === "add_on")) {
        await tx.query(
          `INSERT INTO order_items (tenant_id, order_id, kind, add_on_id, label, qty, unit_price_minor) VALUES ($1,$2,'add_on',$3,$4,$5,$6)`,
          [tenantId, o.id, l.itemId, l.name, l.qty, l.unitPriceMinor],
        );
      }
      await writeOutbox(tx, {
        type: "order.created",
        aggregate: "order",
        aggregateId: o.id,
        tenantId,
        payload: { holdId: h.id, totalMinor: p.totalMinor },
      });
      return {
        orderId: o.id,
        orderToken: token,
        status: "pending_payment",
        totalMinor: p.totalMinor,
        currency: p.currency,
      };
    });
  }

  async getOrder(orderId: string, token: string) {
    const tenantId = await this.tenantOf("order_owner", orderId);
    return this.dbs.run({ tenantId }, async (tx) => {
      const o = await this.loadOrder(tx, orderId);
      this.checkOrderToken(o, token);
      const tickets = (
        await tx.query<{ id: string; code: string; status: string; ticket_type_id: string }>(
          "SELECT id, code, status::text, ticket_type_id FROM tickets WHERE order_id = $1 ORDER BY created_at",
          [orderId],
        )
      ).rows;
      return {
        orderId,
        status: o.status,
        currency: o.currency,
        totalMinor: Number(o.total_minor),
        refundedMinor: Number(o.refunded_minor),
        tickets: tickets.map((t) => ({
          id: t.id,
          code: t.code,
          status: t.status,
          ticketTypeId: t.ticket_type_id,
        })),
      };
    });
  }

  // ------------------------------------------------------------ paying

  /** Start payment with a gateway. Gives the buyer 5 more minutes once (Req 3.2.6). */
  async startPayment(orderId: string, token: string, providerCode: string) {
    const provider = this.provider(providerCode);
    const tenantId = await this.tenantOf("order_owner", orderId);
    const prep = await this.dbs.run({ tenantId }, async (tx) => {
      const o = await this.loadOrder(tx, orderId, true);
      this.checkOrderToken(o, token);
      return this.prepareIntent(tx, o, provider);
    });
    return this.finishIntent(tenantId, prep, provider);
  }

  private async prepareIntent(tx: Queryable, o: OrderRow, provider: PaymentProvider) {
    if (o.status !== "pending_payment") throw new AppError("CONFLICT", `Order is ${o.status}`);
    if (!provider.currencies.includes(o.currency))
      throw new AppError("VALIDATION_FAILED", `${provider.code} does not take ${o.currency}`);
    const h = (
      await tx.query<{ status: string; expired: boolean; extended: boolean }>(
        "SELECT status::text, expires_at < now() AS expired, extended FROM holds WHERE id = $1 FOR UPDATE",
        [o.hold_id],
      )
    ).rows[0]!;
    if (h.status !== "active" || h.expired)
      throw new AppError("HOLD_EXPIRED", "Your seats were released. Please choose again.");
    if (!h.extended) {
      const r = await tx.query<{ expires_at: Date }>(
        "UPDATE holds SET expires_at = expires_at + interval '5 minutes', extended = true WHERE id = $1 RETURNING expires_at",
        [o.hold_id],
      );
      await tx.query(
        "UPDATE inventory_units SET held_until = $2 WHERE hold_id = $1 AND status = 'held'",
        [o.hold_id, r.rows[0]!.expires_at],
      );
    }
    const ev = (
      await tx.query<{ title: string }>("SELECT title FROM events WHERE id = $1", [o.event_id])
    ).rows[0]!;
    const intent = (
      await tx.query<{ id: string }>(
        "INSERT INTO payment_intents (tenant_id, order_id, provider, amount_minor, currency) VALUES ($1,$2,$3,$4,$5) RETURNING id",
        [o.tenant_id, o.id, provider.code, o.total_minor, o.currency],
      )
    ).rows[0]!;
    return { intentId: intent.id, order: o, title: ev.title };
  }

  private async finishIntent(
    tenantId: string,
    prep: { intentId: string; order: OrderRow; title: string },
    provider: PaymentProvider,
  ) {
    const o = prep.order;
    const created = await provider.createIntent({
      intentId: prep.intentId,
      orderId: o.id,
      amountMinor: Number(o.total_minor),
      currency: o.currency,
      description: `${prep.title} — tickets`,
      buyer: { name: o.buyer.name, email: o.buyer.email ?? "" },
      returnUrl: `${this.config.publicBaseUrl}/orders/${o.id}/thanks`,
      cancelUrl: `${this.config.publicBaseUrl}/orders/${o.id}/cancelled`,
      notifyUrl: `${this.config.apiBaseUrl}/webhooks/payments/${provider.code}`,
    });
    await this.dbs.run({ tenantId }, (tx) =>
      tx.query(
        "UPDATE payment_intents SET provider_ref = coalesce($2, provider_ref), status = 'pending', updated_at = now() WHERE id = $1",
        [prep.intentId, created.providerRef ?? null],
      ),
    );
    return { intentId: prep.intentId, provider: provider.code, ...created };
  }

  /** One-time payment link for WhatsApp/SMS buyers; dies with the hold (Req 4.2.3). */
  async createPaymentLink(orderId: string, token: string) {
    const tenantId = await this.tenantOf("order_owner", orderId);
    return this.dbs.run({ tenantId }, async (tx) => {
      const o = await this.loadOrder(tx, orderId);
      this.checkOrderToken(o, token);
      return this.createPaymentLinkTx(tx, o);
    });
  }

  async createPaymentLinkTx(
    tx: Queryable,
    o: { id: string; tenant_id: string; hold_id: string; status: string },
  ) {
    if (o.status !== "pending_payment") throw new AppError("CONFLICT", `Order is ${o.status}`);
    const h = (
      await tx.query<{ expires_at: Date }>("SELECT expires_at FROM holds WHERE id = $1", [
        o.hold_id,
      ])
    ).rows[0]!;
    const t = randomBytes(32).toString("base64url");
    await tx.query(
      "INSERT INTO payment_links (tenant_id, order_id, token_hash, expires_at) VALUES ($1,$2,$3,$4)",
      [o.tenant_id, o.id, sha256(t), h.expires_at],
    );
    return {
      url: `${this.config.publicBaseUrl}/pay/l/${t}`,
      token: t,
      expiresAt: new Date(h.expires_at).toISOString(),
    };
  }

  async openLink(linkToken: string) {
    const owner = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string; order_id: string }>("SELECT * FROM link_owner($1)", [
          sha256(linkToken),
        ]),
      )
    ).rows[0];
    if (!owner) throw new AppError("NOT_FOUND", "Link not found");
    return this.dbs.run({ tenantId: owner.tenant_id }, async (tx) => {
      const l = (
        await tx.query<{ used: boolean; expired: boolean }>(
          "SELECT used_at IS NOT NULL AS used, expires_at < now() AS expired FROM payment_links WHERE token_hash = $1",
          [sha256(linkToken)],
        )
      ).rows[0]!;
      if (l.used || l.expired)
        throw new AppError(
          "HOLD_EXPIRED",
          "This payment link has expired. Start again in WhatsApp.",
        );
      const o = await this.loadOrder(tx, owner.order_id);
      const ev = (
        await tx.query<{ title: string; starts_at: Date }>(
          "SELECT title, starts_at FROM events WHERE id = $1",
          [o.event_id],
        )
      ).rows[0]!;
      const items = (
        await tx.query(
          'SELECT label, qty, unit_price_minor::int AS "unitPriceMinor" FROM order_items WHERE order_id = $1',
          [o.id],
        )
      ).rows;
      return {
        orderId: o.id,
        event: { title: ev.title, startsAt: ev.starts_at },
        items,
        totalMinor: Number(o.total_minor),
        currency: o.currency,
        providers: Object.keys(this.providers),
      };
    });
  }

  /** The link works once: the first start uses it up. */
  async startFromLink(linkToken: string, providerCode: string) {
    const provider = this.provider(providerCode);
    const owner = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string; order_id: string }>("SELECT * FROM link_owner($1)", [
          sha256(linkToken),
        ]),
      )
    ).rows[0];
    if (!owner) throw new AppError("NOT_FOUND", "Link not found");
    const prep = await this.dbs.run({ tenantId: owner.tenant_id }, async (tx) => {
      const used = await tx.query(
        "UPDATE payment_links SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING id",
        [sha256(linkToken)],
      );
      if (!used.rows[0])
        throw new AppError(
          "HOLD_EXPIRED",
          "This payment link has expired. Start again in WhatsApp.",
        );
      return this.prepareIntent(tx, await this.loadOrder(tx, owner.order_id, true), provider);
    });
    return this.finishIntent(owner.tenant_id, prep, provider);
  }

  // ------------------------------------------------------------ webhooks (Req 5.1.4)

  async handleWebhook(
    providerCode: string,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
    ip: string,
  ) {
    const provider = this.provider(providerCode);
    let ev: ProviderEvent | null;
    try {
      ev = await provider.verifyWebhook({ raw, headers, ip });
    } catch (err) {
      if (err instanceof WebhookRejected) {
        log.warn(
          { provider: providerCode, reason: err.message },
          "security: payment webhook rejected",
        );
        throw new AppError("UNAUTHENTICATED", "Webhook signature is not valid");
      }
      throw err;
    }
    if (!ev) return { ignored: true };
    const fresh = await this.dbs.anonymous((tx) =>
      tx.query(
        "INSERT INTO provider_events (provider, event_id, payload) VALUES ($1, $2, $3::jsonb) ON CONFLICT DO NOTHING RETURNING event_id",
        [providerCode, ev.eventId, JSON.stringify(ev)],
      ),
    );
    if (!fresh.rows[0]) return { duplicate: true };
    const outcome = await this.processEvent(providerCode, ev);
    await this.dbs.anonymous((tx) =>
      tx.query(
        "UPDATE provider_events SET processed_at = now(), outcome = $3 WHERE provider = $1 AND event_id = $2",
        [providerCode, ev.eventId, outcome],
      ),
    );
    return { outcome };
  }

  async processEvent(providerCode: string, ev: ProviderEvent): Promise<string> {
    const owner = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ intent_id: string; tenant_id: string; order_id: string }>(
          "SELECT * FROM intent_owner($1, $2, $3)",
          [
            providerCode,
            ev.providerRef ?? null,
            ev.intentId && /^[0-9a-f-]{36}$/.test(ev.intentId) ? ev.intentId : null,
          ],
        ),
      )
    ).rows[0];
    if (!owner) return "unknown_intent";
    const res = await this.dbs.run({ tenantId: owner.tenant_id }, async (tx) => {
      const i = (
        await tx.query<{ amount_minor: string; status: string }>(
          "SELECT amount_minor, status::text FROM payment_intents WHERE id = $1 FOR UPDATE",
          [owner.intent_id],
        )
      ).rows[0]!;
      if (i.status === "succeeded") return "already_succeeded";
      if (ev.type === "pending") return "pending";
      if (ev.type === "failed") {
        await tx.query(
          "UPDATE payment_intents SET status = 'failed', updated_at = now() WHERE id = $1",
          [owner.intent_id],
        );
        return "failed";
      }
      if (ev.amountMinor != null && ev.amountMinor !== Number(i.amount_minor)) {
        log.warn(
          { intent: owner.intent_id, got: ev.amountMinor, want: i.amount_minor },
          "security: payment amount mismatch",
        );
        return "amount_mismatch";
      }
      await tx.query(
        "UPDATE payment_intents SET status = 'succeeded', provider_ref = coalesce(provider_ref, $2), updated_at = now() WHERE id = $1",
        [owner.intent_id, ev.providerRef ?? null],
      );
      return "succeeded";
    });
    if (res !== "succeeded") return res;
    return this.convert(owner.tenant_id, owner.order_id, owner.intent_id, providerCode);
  }

  // ------------------------------------------------------------ conversion (Req 3.2.7, 3.2.8, 5.2.1)

  async convert(
    tenantId: string,
    orderId: string,
    intentId: string,
    providerCode: string,
  ): Promise<string> {
    try {
      const done = await this.dbs.run({ tenantId }, (tx) =>
        this.convertTx(tx, tenantId, orderId, providerCode),
      );
      if (done) {
        this.orderEvents.paid.next(done);
        return "paid";
      }
      return "already_converted";
    } catch (err) {
      if (!(err instanceof InventoryGone)) throw err;
      await this.failAndRefund(tenantId, orderId, intentId, providerCode, err.message);
      return "refunded_inventory_gone";
    }
  }

  private async convertTx(
    tx: Queryable,
    tenantId: string,
    orderId: string,
    providerCode: string,
  ): Promise<OrderPaid | null> {
    const o = await this.loadOrder(tx, orderId, true);
    if (o.status !== "pending_payment") return null;
    const hold = (
      await tx.query<{ status: string }>(
        "SELECT status::text FROM holds WHERE id = $1 FOR UPDATE",
        [o.hold_id],
      )
    ).rows[0]!;
    const stillOurs = hold.status === "active";
    const items = (
      await tx.query<{
        id: string;
        kind: string;
        ticket_type_id: string | null;
        add_on_id: string | null;
        unit_id: string | null;
        ga_pool_id: string | null;
        resale_listing_id: string | null;
        qty: number;
      }>(
        "SELECT id, kind, ticket_type_id, add_on_id, unit_id, ga_pool_id, resale_listing_id, qty FROM order_items WHERE order_id = $1",
        [orderId],
      )
    ).rows;

    const unitIds = items.filter((i) => i.unit_id).map((i) => i.unit_id!);
    if (unitIds.length) {
      // Our hold (even if lapsed but not yet swept) — or, after release, seats nobody else took.
      const r = stillOurs
        ? await tx.query(
            "UPDATE inventory_units SET status = 'sold', hold_id = NULL, held_until = NULL, version = version + 1 WHERE id = ANY($1::uuid[]) AND hold_id = $2 AND status = 'held'",
            [unitIds, o.hold_id],
          )
        : await tx.query(
            "UPDATE inventory_units SET status = 'sold', hold_id = NULL, held_until = NULL, version = version + 1 WHERE id = ANY($1::uuid[]) AND (status = 'available' OR (status = 'held' AND held_until < now()))",
            [unitIds],
          );
      if ((r.rowCount ?? 0) !== unitIds.length)
        throw new InventoryGone("Seats were sold to someone else after the hold ended");
    }
    for (const i of items.filter((x) => x.ga_pool_id)) {
      const r = stillOurs
        ? await tx.query(
            "UPDATE ga_pools SET held = held - $2, sold = sold + $2 WHERE id = $1 AND held >= $2",
            [i.ga_pool_id, i.qty],
          )
        : await tx.query(
            "UPDATE ga_pools SET sold = sold + $2 WHERE id = $1 AND capacity - held - sold >= $2",
            [i.ga_pool_id, i.qty],
          );
      if (!r.rowCount) throw new InventoryGone("Tickets sold out after the hold ended");
    }
    for (const i of items.filter((x) => x.kind === "add_on")) {
      const r = await tx.query(
        "UPDATE add_ons SET sold = sold + $2 WHERE id = $1 AND (stock IS NULL OR stock - sold >= $2)",
        [i.add_on_id, i.qty],
      );
      if (!r.rowCount) throw new InventoryGone("An add-on sold out");
    }
    const resale = items.filter((x) => x.kind === "resale");
    for (const i of resale) {
      // Ours while our hold lives; after it lapses, only if nobody else grabbed the listing.
      const l = (
        await tx.query<{ ticket_id: string }>(
          `UPDATE resale_listings SET status = 'sold', buyer_order_id = $3
            WHERE id = $1 AND ((status = 'held' AND hold_id = $2) OR status = 'listed') RETURNING ticket_id`,
          [i.resale_listing_id, o.hold_id, orderId],
        )
      ).rows[0];
      if (!l) throw new InventoryGone("That resale ticket was sold to someone else");
      await reissueTicket(tx, this.config.ticketKey, l.ticket_id, {
        email: o.buyer.email,
        phone: o.buyer.phone,
        name: o.buyer.name,
      });
      await writeOutbox(tx, {
        type: "ticket.resold",
        aggregate: "ticket",
        aggregateId: l.ticket_id,
        tenantId,
        payload: { orderId },
      });
    }
    await tx.query("UPDATE holds SET status = 'converted', closed_at = now() WHERE id = $1", [
      o.hold_id,
    ]);
    for (const i of items.filter((x) => x.kind === "ticket")) {
      await tx.query("UPDATE ticket_types SET sold = sold + $2 WHERE id = $1", [
        i.ticket_type_id,
        i.qty,
      ]);
      for (let n = 0; n < i.qty; n++) {
        await tx.query(
          `INSERT INTO tickets (tenant_id, event_id, order_id, order_item_id, ticket_type_id, unit_id, code, holder_name, owner_user_id, owner_phone, owner_email, secret_enc)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            tenantId,
            o.event_id,
            orderId,
            i.id,
            i.ticket_type_id,
            i.unit_id,
            ticketCode(),
            o.buyer.name,
            null,
            o.buyer.phone ?? null,
            o.buyer.email ?? null,
            encrypt(this.config.ticketKey, randomBytes(32).toString("base64url")),
          ],
        );
      }
    }
    await tx.query(
      "UPDATE orders SET status = 'paid', paid_at = now(), version = version + 1 WHERE id = $1",
      [orderId],
    );

    // Ledger: gateway clearing = organizer payable + platform fees + commission (Req 5.2.1).
    const plan =
      (await tx.query<{ plan: string }>("SELECT plan::text FROM tenants WHERE id = $1", [tenantId]))
        .rows[0]?.plan ?? "free";
    const total = Number(o.total_minor);
    const subtotal = Number(o.subtotal_minor);
    const fees = Number(o.fees_minor) + Number(o.absorbed_fees_minor);
    const commission = resale.length ? 0 : Math.round((subtotal * commissionBps(plan)) / 10_000);
    const organizer = resale.length ? 0 : total - fees - commission;
    const sellerShare = resale.length ? subtotal : 0;
    await postLedger(tx, {
      tenantId,
      kind: "order_paid",
      orderId,
      idempotencyKey: `order_paid:${orderId}`,
      currency: o.currency,
      lines: [
        { account: ACCOUNTS.gatewayClearing(providerCode), direction: "debit", amountMinor: total },
        ...(organizer >= 0
          ? [
              {
                account: ACCOUNTS.organizerPayable(tenantId),
                direction: "credit" as const,
                amountMinor: organizer,
              },
            ]
          : [
              {
                account: ACCOUNTS.organizerPayable(tenantId),
                direction: "debit" as const,
                amountMinor: -organizer,
              },
            ]),
        { account: ACCOUNTS.platformFeeRevenue(), direction: "credit", amountMinor: fees },
        { account: ACCOUNTS.platformCommission(), direction: "credit", amountMinor: commission },
        {
          account: ACCOUNTS.resaleSellerPayable(tenantId),
          direction: "credit",
          amountMinor: sellerShare,
        },
      ],
    });
    await writeOutbox(tx, {
      type: "order.paid",
      aggregate: "order",
      aggregateId: orderId,
      tenantId,
      payload: { eventId: o.event_id, totalMinor: total, channel: o.channel },
    });
    return { orderId, tenantId, eventId: o.event_id, channel: o.channel };
  }

  /** Payment arrived but the seats are gone: refund in full and tell the buyer (Req 3.2.7). */
  private async failAndRefund(
    tenantId: string,
    orderId: string,
    intentId: string,
    providerCode: string,
    reason: string,
  ) {
    const o = await this.dbs.run({ tenantId }, async (tx) => {
      const o = await this.loadOrder(tx, orderId, true);
      await tx.query(
        "UPDATE orders SET status = 'failed', failure_reason = $2 WHERE id = $1 AND status = 'pending_payment'",
        [orderId, reason],
      );
      return o;
    });
    const ref = (
      await this.dbs.run({ tenantId }, (tx) =>
        tx.query<{ provider_ref: string }>(
          "SELECT provider_ref FROM payment_intents WHERE id = $1",
          [intentId],
        ),
      )
    ).rows[0]?.provider_ref;
    let status: "succeeded" | "failed" = "failed";
    let providerRef: string | null = null;
    try {
      if (ref) {
        providerRef = (
          await this.provider(providerCode).refund(
            ref,
            Number(o.total_minor),
            "Tickets no longer available",
            `late:${orderId}`,
          )
        ).providerRef;
        status = "succeeded";
      }
    } catch (err) {
      log.error({ err, orderId }, "automatic refund failed; needs manual action");
    }
    await this.dbs.run({ tenantId }, async (tx) => {
      await tx.query(
        "INSERT INTO refunds (tenant_id, order_id, amount_minor, reason, status, provider_ref) VALUES ($1,$2,$3,$4,$5,$6)",
        [tenantId, orderId, o.total_minor, "Late payment: " + reason, status, providerRef],
      );
      await writeOutbox(tx, {
        type: "order.failed",
        aggregate: "order",
        aggregateId: orderId,
        tenantId,
        payload: { reason, refund: status },
      });
    });
    for (const to of [o.buyer.email, o.buyer.phone].filter((x): x is string => Boolean(x))) {
      await this.notifier.send({ to, template: "payment_refunded", data: { orderId, reason } });
    }
    this.orderEvents.failed.next({ orderId, tenantId, reason });
  }

  // ------------------------------------------------------------ refunds (Req 5.2.5)

  async refund(auth: AuthUser, t: TenantAccess, orderId: string, b: z.infer<typeof RefundBody>) {
    const prep = await this.dbs.forTenant(auth, t, async (tx) => {
      const o = await this.loadOrder(tx, orderId, true);
      if (o.tenant_id !== t.tenantId) throw new AppError("NOT_FOUND", "Order not found");
      if (!["paid", "partially_refunded"].includes(o.status))
        throw new AppError("CONFLICT", `Order is ${o.status}`);
      const left = Number(o.total_minor) - Number(o.refunded_minor);
      const amount = b.amountMinor ?? left;
      if (amount > left) throw new AppError("VALIDATION_FAILED", `At most ${left} can be refunded`);
      const intent = (
        await tx.query<{ provider: string; provider_ref: string }>(
          "SELECT provider, provider_ref FROM payment_intents WHERE order_id = $1 AND status = 'succeeded' LIMIT 1",
          [orderId],
        )
      ).rows[0];
      if (!intent) throw new AppError("CONFLICT", "No captured payment to refund");
      const r = (
        await tx.query<{ id: string }>(
          "INSERT INTO refunds (tenant_id, order_id, amount_minor, reason, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id",
          [t.tenantId, orderId, amount, b.reason, auth.userId],
        )
      ).rows[0]!;
      return { refundId: r.id, amount, left, intent, order: o };
    });

    let providerRef: string;
    try {
      providerRef = (
        await this.provider(prep.intent.provider).refund(
          prep.intent.provider_ref,
          prep.amount,
          b.reason,
          `refund:${prep.refundId}`,
        )
      ).providerRef;
    } catch (err) {
      await this.dbs.forTenant(auth, t, (tx) =>
        tx.query("UPDATE refunds SET status = 'failed' WHERE id = $1", [prep.refundId]),
      );
      log.error({ err, orderId }, "refund failed at gateway");
      throw new AppError(
        "INTERNAL",
        "The payment gateway did not accept the refund. Nothing was changed.",
      );
    }

    return this.dbs.forTenant(auth, t, async (tx) => {
      const full = prep.amount === prep.left;
      await tx.query("UPDATE refunds SET status = 'succeeded', provider_ref = $2 WHERE id = $1", [
        prep.refundId,
        providerRef,
      ]);
      await tx.query(
        "UPDATE orders SET refunded_minor = refunded_minor + $2, status = CASE WHEN refunded_minor + $2 >= total_minor THEN 'refunded'::order_status ELSE 'partially_refunded'::order_status END, version = version + 1 WHERE id = $1",
        [orderId, prep.amount],
      );
      // Reverse in proportion to what each account got when the order was paid.
      const credits = (
        await tx.query<{ tenant_id: string | null; code: string; kind: string; net: string }>(
          `SELECT a.tenant_id, a.code, a.kind::text,
                  sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor ELSE -e.amount_minor END) AS net
             FROM ledger_entries e JOIN ledger_transactions lt ON lt.id = e.transaction_id JOIN ledger_accounts a ON a.id = e.account_id
            WHERE lt.idempotency_key = $1 AND a.code NOT LIKE 'gateway_clearing:%'
            GROUP BY a.tenant_id, a.code, a.kind ORDER BY a.code`,
          [`order_paid:${orderId}`],
        )
      ).rows.filter((c) => Number(c.net) > 0);
      const parts = allocate(
        money(prep.amount, prep.order.currency),
        credits.map((c) => Number(c.net)),
      );
      await postLedger(tx, {
        tenantId: t.tenantId,
        kind: "refund",
        orderId,
        refundId: prep.refundId,
        idempotencyKey: `refund:${prep.refundId}`,
        currency: prep.order.currency,
        lines: [
          ...credits.map((c, i) => ({
            account: { tenantId: c.tenant_id, code: c.code, kind: c.kind as "revenue" },
            direction: "debit" as const,
            amountMinor: Number(parts[i]!.amountMinor),
          })),
          {
            account: ACCOUNTS.gatewayClearing(prep.intent.provider),
            direction: "credit",
            amountMinor: prep.amount,
          },
        ],
      });
      if (full) {
        // Full refund: tickets stop working and the inventory can be sold again.
        const tks = await tx.query<{ ticket_type_id: string; unit_id: string | null }>(
          "UPDATE tickets SET status = 'refunded', secret_version = secret_version + 1 WHERE order_id = $1 AND status = 'valid' RETURNING ticket_type_id, unit_id",
          [orderId],
        );
        const units = tks.rows.filter((r) => r.unit_id).map((r) => r.unit_id!);
        if (units.length)
          await tx.query(
            "UPDATE inventory_units SET status = 'available', version = version + 1 WHERE id = ANY($1::uuid[]) AND status = 'sold'",
            [units],
          );
        for (const i of (
          await tx.query<{ ga_pool_id: string; ticket_type_id: string; qty: number }>(
            "SELECT ga_pool_id, ticket_type_id, qty FROM order_items WHERE order_id = $1 AND kind = 'ticket'",
            [orderId],
          )
        ).rows) {
          if (i.ga_pool_id)
            await tx.query("UPDATE ga_pools SET sold = sold - $2 WHERE id = $1", [
              i.ga_pool_id,
              i.qty,
            ]);
          await tx.query("UPDATE ticket_types SET sold = greatest(sold - $2, 0) WHERE id = $1", [
            i.ticket_type_id,
            i.qty,
          ]);
        }
      }
      await audit(tx, auth, {
        tenantId: t.tenantId,
        action: "order.refunded",
        entity: "order",
        entityId: orderId,
        diff: { amountMinor: prep.amount, full },
      });
      await writeOutbox(tx, {
        type: "order.refunded",
        aggregate: "order",
        aggregateId: orderId,
        tenantId: t.tenantId,
        payload: { amountMinor: prep.amount, full },
      });
      return {
        refundId: prep.refundId,
        amountMinor: prep.amount,
        status: full ? "refunded" : "partially_refunded",
      };
    });
  }

  /** Poll gateways for payments whose webhook never came (Req 5.1.5). */
  async pollStale(minutes = 15): Promise<number> {
    const rows = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ intent_id: string; provider: string; provider_ref: string }>(
          "SELECT * FROM stale_intents($1, 50)",
          [minutes],
        ),
      )
    ).rows;
    let n = 0;
    for (const r of rows) {
      try {
        const st = await this.provider(r.provider).fetchStatus(r.provider_ref);
        if (st === "pending") continue;
        await this.processEvent(r.provider, {
          eventId: `poll:${r.provider_ref}:${st}`,
          type: st,
          providerRef: r.provider_ref,
          intentId: r.intent_id,
        });
        n++;
      } catch (err) {
        log.warn({ err, intent: r.intent_id }, "payment status poll failed");
      }
    }
    return n;
  }

  /** Organizer balance per account (Finance view). */
  balances(auth: AuthUser, t: TenantAccess) {
    return this.dbs.forTenant(auth, t, async (tx) =>
      (
        await tx.query(
          `SELECT a.code, a.currency, sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor ELSE -e.amount_minor END)::bigint AS "balanceMinor"
             FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id
            WHERE a.tenant_id = $1 GROUP BY a.code, a.currency ORDER BY a.code`,
          [t.tenantId],
        )
      ).rows.map((r) => ({
        ...r,
        balanceMinor: Number((r as { balanceMinor: string }).balanceMinor),
      })),
    );
  }
}

interface HoldPricing {
  subtotalMinor: number;
  feesMinor: number;
  taxMinor: number;
  totalMinor: number;
  currency: string;
  items?: { ticketTypeId: string; unitId?: string; poolId?: string; qty: number; label: string }[];
  lines?: {
    kind: "ticket" | "add_on" | "resale";
    itemId: string;
    name: string;
    qty: number;
    unitPriceMinor: number;
    unitFeeMinor: number;
    feeMode: "pass_on" | "absorb";
  }[];
}
