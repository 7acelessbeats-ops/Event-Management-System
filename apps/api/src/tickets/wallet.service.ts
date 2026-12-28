import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { Subscription } from "rxjs";
import { z } from "zod";
import { AppError, DEFAULT_QR_PERIOD_SEC } from "@ep/shared";
import { createLogger } from "@ep/observability";
import { CONFIG, NOTIFIER } from "../tokens.js";
import type { AppConfig } from "../config.js";
import type { Notifier } from "../common/notifier.js";
import { DbService } from "../common/db.service.js";
import type { AuthUser } from "../common/auth-types.js";
import { decrypt } from "../auth/crypto.js";
import { OrderEvents } from "../payments/checkout.service.js";

const log = createLogger({ service: "api" });
/** Rotating codes are shown from 72 hours before the event (Req 1.6.2). */
const ROTATION_WINDOW_H = 72;

export const ProfileBody = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    locale: z.enum(["en-ZA", "af-ZA", "zu-ZA", "xh-ZA", "en-GB", "en-US"]).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "nothing to change");

export const ConsentBody = z.object({
  channel: z.enum(["email", "sms", "whatsapp", "push"]),
  purpose: z.literal("marketing"),
  state: z.enum(["opt_in", "opt_out"]),
});

/** Attendee wallet, profile and consents (Req 1.6.1–1.6.4). */
@Injectable()
export class WalletService implements OnModuleInit, OnModuleDestroy {
  private sub?: Subscription;

  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
    @Inject(OrderEvents) private readonly orders: OrderEvents,
  ) {}

  /** Order confirmation by email for every paid order with an email (Req 1.6.4). */
  onModuleInit() {
    this.sub = this.orders.paid.subscribe((e) => {
      this.confirmByEmail(e.orderId).catch((err) =>
        log.error({ err, order: e.orderId }, "confirmation email failed"),
      );
    });
  }

  onModuleDestroy() {
    this.sub?.unsubscribe();
  }

  private async confirmByEmail(orderId: string) {
    const r = await this.dbs.anonymous((tx) =>
      tx.query<{ buyer: { email?: string; name?: string }; tenant_id: string }>(
        "SELECT buyer, tenant_id FROM orders_buyer_contact($1)",
        [orderId],
      ),
    );
    const b = r.rows[0];
    if (!b?.buyer.email) return;
    const codes = (
      await this.dbs.run({ tenantId: b.tenant_id }, (tx) =>
        tx.query<{ id: string; code: string }>(
          "SELECT id, code FROM tickets WHERE order_id = $1 ORDER BY created_at",
          [orderId],
        ),
      )
    ).rows;
    await this.notifier.send({
      to: b.buyer.email,
      template: "order_confirmation",
      data: {
        orderId,
        name: b.buyer.name,
        tickets: codes.map((c) => ({
          code: c.code,
          pdf: `${this.config.apiBaseUrl}/v1/orders/${orderId}/tickets/${c.id}/pass.pdf`,
        })),
      },
    });
  }

  async tickets(auth: AuthUser) {
    const rows = (
      await this.dbs.forUser(auth, (tx) =>
        tx.query<{
          ticket_id: string;
          event_id: string;
          event_title: string;
          starts_at: Date;
          ends_at: Date;
          venue: string | null;
          ticket_type: string;
          code: string;
          status: string;
          seat: string | null;
          organizer: string;
        }>("SELECT * FROM wallet_tickets($1)", [auth.userId]),
      )
    ).rows;
    const now = Date.now();
    const map = (r: (typeof rows)[number]) => ({
      id: r.ticket_id,
      eventId: r.event_id,
      event: r.event_title,
      startsAt: r.starts_at,
      venue: r.venue,
      ticketType: r.ticket_type,
      seat: r.seat,
      organizer: r.organizer,
      code: r.code,
      status: r.status,
      rotatingQr:
        r.status === "valid" &&
        new Date(r.starts_at).getTime() - now <= ROTATION_WINDOW_H * 3600_000 &&
        new Date(r.ends_at).getTime() > now,
    });
    return {
      upcoming: rows.filter((r) => new Date(r.ends_at).getTime() > now).map(map),
      past: rows.filter((r) => new Date(r.ends_at).getTime() <= now).map(map),
    };
  }

  /** Secret for on-device rotation; the app caches it so codes work offline (Req 3.4.6). */
  async qrSeed(auth: AuthUser, ticketId: string) {
    const owner = (
      await this.dbs.forUser(auth, (tx) =>
        tx.query<{ tenant_id: string }>("SELECT tenant_id FROM ticket_for_owner($1, $2)", [
          ticketId,
          auth.userId,
        ]),
      )
    ).rows[0];
    if (!owner) throw new AppError("NOT_FOUND", "Ticket not found");
    return this.dbs.run({ tenantId: owner.tenant_id, userId: auth.userId }, async (tx) => {
      const t = (
        await tx.query<{
          secret_enc: string;
          status: string;
          starts_at: Date;
          ends_at: Date;
          settings: { qrRotationSec?: number };
        }>(
          "SELECT t.secret_enc, t.status::text, e.starts_at, e.ends_at, e.settings FROM tickets t JOIN events e ON e.id = t.event_id WHERE t.id = $1",
          [ticketId],
        )
      ).rows[0]!;
      if (t.status !== "valid") throw new AppError("CONFLICT", `Ticket is ${t.status}`);
      const opensAt = new Date(new Date(t.starts_at).getTime() - ROTATION_WINDOW_H * 3600_000);
      if (Date.now() < opensAt.getTime())
        throw new AppError("CONFLICT", "The live QR appears 72 hours before the event", {
          opensAt: opensAt.toISOString(),
        });
      if (Date.now() > new Date(t.ends_at).getTime())
        throw new AppError("CONFLICT", "This event has ended");
      return {
        ticketId,
        secret: decrypt(this.config.ticketKey, t.secret_enc),
        periodSec: t.settings?.qrRotationSec ?? DEFAULT_QR_PERIOD_SEC,
        validUntil: new Date(t.ends_at).toISOString(),
      };
    });
  }

  /** POPIA/GDPR data export (Req 7.3.1). */
  async exportMe(auth: AuthUser) {
    const r = await this.dbs.forUser(auth, (tx) =>
      tx.query<{ data: unknown }>("SELECT export_user($1) AS data", [auth.userId]),
    );
    return { exportedAt: new Date().toISOString(), ...(r.rows[0]!.data as object) };
  }

  /** Erase personal data; orders stay for tax records with the buyer anonymised (Req 1.6.5). */
  async eraseMe(auth: AuthUser) {
    await this.dbs.forUser(auth, async (tx) => {
      const owner = await tx.query("SELECT tenant_id FROM sole_owner_tenants($1)", [auth.userId]);
      if (owner.rows[0])
        throw new AppError(
          "CONFLICT",
          "You are the only owner of an organization. Hand it over first.",
        );
      await tx.query("SELECT erase_user($1)", [auth.userId]);
    });
    return { erased: true };
  }

  async updateProfile(auth: AuthUser, b: z.infer<typeof ProfileBody>) {
    await this.dbs.forUser(auth, (tx) =>
      tx.query(
        "UPDATE users SET name = coalesce($2, name), locale = coalesce($3, locale), updated_at = now() WHERE id = $1",
        [auth.userId, b.name ?? null, b.locale ?? null],
      ),
    );
    return { ok: true };
  }

  consents(auth: AuthUser) {
    return this.dbs.forUser(
      auth,
      async (tx) =>
        (
          await tx.query(
            `SELECT DISTINCT ON (channel, purpose) channel::text, purpose::text, state::text, at FROM consents
            WHERE user_id = $1 ORDER BY channel, purpose, at DESC`,
            [auth.userId],
          )
        ).rows,
    );
  }

  async setConsent(auth: AuthUser, b: z.infer<typeof ConsentBody>) {
    await this.dbs.forUser(auth, (tx) =>
      tx.query(
        "INSERT INTO consents (user_id, channel, purpose, state, source, wording) VALUES ($1, $2, $3, $4, 'app', $5)",
        [
          auth.userId,
          b.channel,
          b.purpose,
          b.state,
          b.state === "opt_in"
            ? `Agreed to event news and offers by ${b.channel}.`
            : `Stopped marketing by ${b.channel}.`,
        ],
      ),
    );
    return this.consents(auth);
  }
}
