import { randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import type { Queryable } from "@ep/db";
import { writeOutbox } from "@ep/outbox";
import { AppError, E164 } from "@ep/shared";
import { CONFIG, NOTIFIER } from "../tokens.js";
import type { AppConfig } from "../config.js";
import type { Notifier } from "../common/notifier.js";
import { DbService } from "../common/db.service.js";
import { audit } from "../common/audit.js";
import type { AuthUser } from "../common/auth-types.js";
import { AuthService } from "../auth/auth.service.js";
import { encrypt, randomToken, sha256 } from "../auth/crypto.js";

export const TransferBody = z
  .object({ toEmail: z.string().email().max(254).optional(), toPhone: E164.optional() })
  .refine((b) => b.toEmail || b.toPhone, "email or phone of the new holder is required");
export const ConfirmBody = z.object({ code: z.string().regex(/^\d{6}$/) });
export const ListBody = z.object({ priceMinor: z.number().int().positive() });

interface ResaleSettings {
  enabled?: boolean;
  feeBps?: number;
  cutoffHours?: number;
  /** Hide listings while the same tier still sells at the box office. */
  primaryFirst?: boolean;
}

const HOLD_MINUTES = 10;

/** Re-issue a ticket to someone new: fresh secret, so every old QR (PDF, screenshot, WhatsApp image) dies (Req 3.4.5). */
export async function reissueTicket(
  tx: Queryable,
  ticketKey: Buffer,
  ticketId: string,
  to: { email?: string | null; phone?: string | null; name?: string | null },
) {
  await tx.query(
    `UPDATE tickets SET secret_enc = $2, secret_version = secret_version + 1, owner_user_id = NULL,
            owner_email = $3, owner_phone = $4, holder_name = $5 WHERE id = $1`,
    [
      ticketId,
      encrypt(ticketKey, randomBytes(32).toString("base64url")),
      to.email?.toLowerCase() ?? null,
      to.phone ?? null,
      to.name ?? null,
    ],
  );
  // If the new holder already has a verified account, the ticket lands in their wallet now.
  const u = (
    await tx.query<{ user_id: string }>("SELECT user_id FROM verified_user_for_contact($1, $2)", [
      to.email ?? null,
      to.phone ?? null,
    ])
  ).rows[0];
  if (u)
    await tx.query("UPDATE tickets SET owner_user_id = $2 WHERE id = $1", [ticketId, u.user_id]);
}

/** Verified transfers and the capped, face-value resale marketplace (Req 3.6, 4.3.9). */
@Injectable()
export class ResaleService {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
    @Inject(AuthService) private readonly authService: AuthService,
  ) {}

  private async ownedTicket(auth: AuthUser, ticketId: string) {
    const o = (
      await this.dbs.forUser(auth, (tx) =>
        tx.query<{ tenant_id: string }>("SELECT tenant_id FROM ticket_for_owner($1, $2)", [
          ticketId,
          auth.userId,
        ]),
      )
    ).rows[0];
    if (!o) throw new AppError("NOT_FOUND", "Ticket not found");
    return o.tenant_id;
  }

  private async contactOf(auth: AuthUser) {
    const u = (
      await this.dbs.forUser(auth, (tx) =>
        tx.query<{
          email: string | null;
          email_ok: boolean;
          phone: string | null;
          phone_ok: boolean;
        }>(
          "SELECT email, email_verified_at IS NOT NULL AS email_ok, phone_e164 AS phone, phone_verified_at IS NOT NULL AS phone_ok FROM users WHERE id = $1",
          [auth.userId],
        ),
      )
    ).rows[0]!;
    const dest = u.email_ok ? u.email : u.phone_ok ? u.phone : null;
    if (!dest) throw new AppError("CONFLICT", "Verify your email or phone first");
    return dest;
  }

  // ------------------------------------------------------------ transfers (Req 4.3.9)

  /** Step 1: we send the current holder a code. Nothing moves until it is confirmed. */
  async startTransfer(auth: AuthUser, ticketId: string, b: z.infer<typeof TransferBody>) {
    const tenantId = await this.ownedTicket(auth, ticketId);
    const dest = await this.contactOf(auth);
    const otp = await this.authService.requestOtp(
      dest.includes("@") ? { kind: "email", value: dest } : { kind: "phone", value: dest },
    );
    const t = await this.dbs.run({ tenantId, userId: auth.userId }, async (tx) => {
      const tk = (
        await tx.query<{ status: string }>("SELECT status::text FROM tickets WHERE id = $1", [
          ticketId,
        ])
      ).rows[0]!;
      if (tk.status !== "valid") throw new AppError("CONFLICT", `Ticket is ${tk.status}`);
      const listed = await tx.query(
        "SELECT 1 FROM resale_listings WHERE ticket_id = $1 AND status IN ('listed', 'held')",
        [ticketId],
      );
      if (listed.rows[0]) throw new AppError("CONFLICT", "Take the ticket off resale first");
      return (
        await tx.query<{ id: string }>(
          "INSERT INTO ticket_transfers (tenant_id, ticket_id, from_user_id, to_email, to_phone, otp_challenge_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
          [
            tenantId,
            ticketId,
            auth.userId,
            b.toEmail?.toLowerCase() ?? null,
            b.toPhone ?? null,
            otp.challengeId,
          ],
        )
      ).rows[0]!;
    });
    return {
      transferId: t.id,
      sentTo: dest.replace(/^(.{2}).*(.{2})$/, "$1•••$2"),
      ...(otp.devCode ? { devCode: otp.devCode } : {}),
    };
  }

  /** Step 2: code checks out → the ticket is re-issued to the new holder. */
  async confirmTransfer(auth: AuthUser, transferId: string, code: string) {
    const tenantId = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string }>("SELECT tenant_id FROM transfer_owner($1, $2)", [
          transferId,
          auth.userId,
        ]),
      )
    ).rows[0]?.tenant_id;
    if (!tenantId) throw new AppError("NOT_FOUND", "Transfer not found");
    const tr = (
      await this.dbs.run({ tenantId, userId: auth.userId }, (tx) =>
        tx.query<{
          ticket_id: string;
          to_email: string | null;
          to_phone: string | null;
          otp_challenge_id: string;
          status: string;
        }>(
          "SELECT ticket_id, to_email, to_phone, otp_challenge_id, status FROM ticket_transfers WHERE id = $1",
          [transferId],
        ),
      )
    ).rows[0]!;
    if (tr.status !== "pending") throw new AppError("CONFLICT", `Transfer is ${tr.status}`);
    await this.authService.confirmCode(tr.otp_challenge_id, code, await this.contactOf(auth));
    await this.dbs.run({ tenantId, userId: auth.userId }, async (tx) => {
      const tk = (
        await tx.query<{ owner_user_id: string | null; status: string }>(
          "SELECT owner_user_id, status::text FROM tickets WHERE id = $1 FOR UPDATE",
          [tr.ticket_id],
        )
      ).rows[0]!;
      if (tk.owner_user_id !== auth.userId || tk.status !== "valid")
        throw new AppError("CONFLICT", "This ticket can no longer be transferred");
      await reissueTicket(tx, this.config.ticketKey, tr.ticket_id, {
        email: tr.to_email,
        phone: tr.to_phone,
      });
      await tx.query(
        "UPDATE ticket_transfers SET status = 'completed', completed_at = now() WHERE id = $1",
        [transferId],
      );
      await audit(tx, auth, {
        tenantId,
        action: "ticket.transferred",
        entity: "ticket",
        entityId: tr.ticket_id,
      });
      await writeOutbox(tx, {
        type: "ticket.transferred",
        aggregate: "ticket",
        aggregateId: tr.ticket_id,
        tenantId,
        payload: { transferId },
      });
    });
    await this.notifier.send({
      to: tr.to_email ?? tr.to_phone!,
      template: "ticket_received",
      data: { ticketId: tr.ticket_id },
    });
    return { transferId, status: "completed" };
  }

  // ------------------------------------------------------------ resale (Req 3.6)

  async list(auth: AuthUser, ticketId: string, b: z.infer<typeof ListBody>) {
    const tenantId = await this.ownedTicket(auth, ticketId);
    return this.dbs.run({ tenantId, userId: auth.userId }, async (tx) => {
      const tk = (
        await tx.query<{
          status: string;
          event_id: string;
          settings: { resale?: ResaleSettings };
          starts_at: Date;
          paid: string;
        }>(
          `SELECT t.status::text, t.event_id, e.settings, e.starts_at, (oi.unit_price_minor + oi.unit_fee_minor) AS paid
           FROM tickets t JOIN events e ON e.id = t.event_id JOIN order_items oi ON oi.id = t.order_item_id WHERE t.id = $1`,
          [ticketId],
        )
      ).rows[0]!;
      const rs = tk.settings?.resale ?? {};
      if (rs.enabled === false)
        throw new AppError("FORBIDDEN", "The organizer has turned resale off for this event");
      if (tk.status !== "valid") throw new AppError("CONFLICT", `Ticket is ${tk.status}`);
      const cutoff = new Date(new Date(tk.starts_at).getTime() - (rs.cutoffHours ?? 2) * 3600_000);
      if (Date.now() > cutoff.getTime())
        throw new AppError("CONFLICT", "Resale has closed for this event");
      const cap = Number(tk.paid);
      // Never above what was paid: face value plus original fees (Req 3.6.1, 3.6.2).
      if (b.priceMinor > cap)
        throw new AppError("PRICE_ABOVE_CAP", "Resale price cannot be more than what you paid", {
          capMinor: cap,
        });
      const fee = Math.round((b.priceMinor * (rs.feeBps ?? 500)) / 10_000);
      const r = await tx
        .query<{ id: string }>(
          "INSERT INTO resale_listings (tenant_id, event_id, ticket_id, seller_user_id, price_minor, cap_minor, fee_minor) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
          [tenantId, tk.event_id, ticketId, auth.userId, b.priceMinor, cap, fee],
        )
        .catch((e: { code?: string }) => {
          if (e.code === "23505") throw new AppError("CONFLICT", "This ticket is already listed");
          throw e;
        });
      return {
        listingId: r.rows[0]!.id,
        priceMinor: b.priceMinor,
        buyerPaysMinor: b.priceMinor + fee,
        capMinor: cap,
      };
    });
  }

  async withdraw(auth: AuthUser, listingId: string) {
    const o = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string }>("SELECT tenant_id FROM listing_owner($1)", [listingId]),
      )
    ).rows[0];
    if (!o) throw new AppError("NOT_FOUND", "Listing not found");
    const r = await this.dbs.run({ tenantId: o.tenant_id, userId: auth.userId }, (tx) =>
      tx.query(
        "UPDATE resale_listings SET status = 'withdrawn' WHERE id = $1 AND seller_user_id = $2 AND status = 'listed' RETURNING id",
        [listingId, auth.userId],
      ),
    );
    if (!r.rows[0])
      throw new AppError("CONFLICT", "Listing is not open (or someone is buying it right now)");
    return { withdrawn: listingId };
  }

  publicListings(eventId: string) {
    return this.dbs.anonymous(async (tx) => {
      const ev = (
        await tx.query<{ settings: { resale?: ResaleSettings } }>(
          "SELECT settings FROM events WHERE id = $1 AND status = 'published'",
          [eventId],
        )
      ).rows[0];
      if (!ev) throw new AppError("NOT_FOUND", "Event not found");
      const rows = (
        await tx.query<{ id: string; ticket_type_id: string; price: string; fee: string }>(
          `SELECT r.id, t.ticket_type_id, r.price_minor AS price, r.fee_minor AS fee
           FROM resale_listings r JOIN tickets_public_view($1) t ON t.ticket_id = r.ticket_id
          WHERE r.event_id = $1 AND r.status = 'listed' ORDER BY r.price_minor`,
          [eventId],
        )
      ).rows;
      return rows.map((r) => ({
        listingId: r.id,
        ticketTypeId: r.ticket_type_id,
        priceMinor: Number(r.price) + Number(r.fee),
      }));
    });
  }

  /** Lock a listing for 10 minutes and return a hold the normal checkout can pay (Req 3.6.3). */
  async holdListing(listingId: string, userId?: string) {
    const o = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ tenant_id: string; event_id: string }>(
          "SELECT tenant_id, event_id FROM listing_owner($1)",
          [listingId],
        ),
      )
    ).rows[0];
    if (!o) throw new AppError("NOT_FOUND", "Listing not found");
    const token = randomToken();
    return this.dbs.run({ tenantId: o.tenant_id, userId: userId ?? null }, async (tx) => {
      const l = (
        await tx.query<{
          ticket_id: string;
          price_minor: string;
          fee_minor: string;
          seller_user_id: string;
          currency: string;
        }>(
          `UPDATE resale_listings r SET status = 'held' FROM events e
          WHERE r.id = $1 AND e.id = r.event_id AND e.status = 'published'
            AND (r.status = 'listed' OR (r.status = 'held' AND NOT EXISTS (SELECT 1 FROM holds h WHERE h.id = r.hold_id AND h.status = 'active' AND h.expires_at > now())))
          RETURNING r.ticket_id, r.price_minor, r.fee_minor, r.seller_user_id, e.currency`,
          [listingId],
        )
      ).rows[0];
      if (!l) throw new AppError("SEAT_UNAVAILABLE", "Someone else is buying this ticket");
      if (userId && userId === l.seller_user_id)
        throw new AppError("CONFLICT", "You cannot buy your own listing");
      const price = Number(l.price_minor);
      const fee = Number(l.fee_minor);
      const pricing = {
        subtotalMinor: price,
        feesMinor: fee,
        taxMinor: 0,
        totalMinor: price + fee,
        currency: l.currency,
        items: [],
        lines: [
          {
            kind: "resale",
            itemId: listingId,
            name: "Resale ticket",
            qty: 1,
            unitPriceMinor: price,
            unitFeeMinor: fee,
            feeMode: "pass_on",
          },
        ],
      };
      const h = (
        await tx.query<{ id: string; expires_at: Date }>(
          `INSERT INTO holds (tenant_id, event_id, channel, user_id, token_hash, expires_at, pricing)
         VALUES ($1, $2, 'web', $3, $4, now() + make_interval(mins => $5), $6::jsonb) RETURNING id, expires_at`,
          [
            o.tenant_id,
            o.event_id,
            userId ?? null,
            sha256(token),
            HOLD_MINUTES,
            JSON.stringify(pricing),
          ],
        )
      ).rows[0]!;
      await tx.query("UPDATE resale_listings SET hold_id = $2 WHERE id = $1", [listingId, h.id]);
      return {
        holdId: h.id,
        holdToken: token,
        expiresAt: new Date(h.expires_at).toISOString(),
        pricing: {
          subtotalMinor: price,
          feesMinor: fee,
          taxMinor: 0,
          totalMinor: price + fee,
          currency: l.currency,
        },
      };
    });
  }
}
