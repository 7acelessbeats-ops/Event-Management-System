import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { Subscription } from "rxjs";
import { createLogger } from "@ep/observability";
import { DbService } from "../common/db.service.js";
import { OrderEvents, type OrderPaid } from "../payments/checkout.service.js";
import { TicketPassService } from "../tickets/ticket-pass.service.js";
import { WaSender } from "./sender.service.js";

const log = createLogger({ service: "whatsapp" });

/** On payment, send each ticket's QR image and PDF pass into the chat (Req 4.2.5, 4.2.6). */
@Injectable()
export class WaDelivery implements OnModuleInit, OnModuleDestroy {
  private sub?: Subscription;
  /** Deliveries in flight, so tests (and shutdown) can wait for them. */
  readonly pending = new Set<Promise<unknown>>();

  constructor(
    @Inject(OrderEvents) private readonly orders: OrderEvents,
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(TicketPassService) private readonly passes: TicketPassService,
    @Inject(WaSender) private readonly sender: WaSender,
  ) {}

  onModuleInit() {
    this.sub = this.orders.paid.subscribe((e) => {
      const p = this.deliverOrder(e).catch((err) =>
        log.error({ err, order: e.orderId }, "ticket delivery failed"),
      );
      this.pending.add(p);
      void p.finally(() => this.pending.delete(p));
    });
  }

  onModuleDestroy() {
    this.sub?.unsubscribe();
  }

  async idle() {
    await Promise.all([...this.pending]);
  }

  async deliverOrder(e: OrderPaid): Promise<number> {
    const contact = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ buyer: { phone?: string } }>("SELECT buyer FROM orders_buyer_contact($1)", [
          e.orderId,
        ]),
      )
    ).rows[0];
    const phone = contact?.buyer.phone;
    if (!phone) return 0;
    // Only phones that have talked to us (or bought in WhatsApp) get WhatsApp delivery.
    const known = await this.dbs.anonymous((tx) =>
      tx.query("SELECT 1 FROM wa_contacts WHERE phone_e164 = $1", [phone]),
    );
    if (!known.rows[0] && e.channel !== "whatsapp") return 0;
    const tickets = (
      await this.dbs.run({ tenantId: e.tenantId }, (tx) =>
        tx.query<{ id: string }>(
          "SELECT id FROM tickets WHERE order_id = $1 AND status = 'valid' ORDER BY created_at",
          [e.orderId],
        ),
      )
    ).rows;
    for (const t of tickets) await this.deliverTicket(phone, t.id, e.orderId);
    return tickets.length;
  }

  async deliverTicket(phone: string, ticketId: string, orderId?: string) {
    const f = await this.passes.filesFor(ticketId);
    let imageId: string;
    let docId: string;
    try {
      imageId = await this.sender.uploadMedia(f.png, "image/png", `ticket-${f.code}.png`);
      docId = await this.sender.uploadMedia(f.pdf, "application/pdf", `ticket-${f.code}.pdf`);
    } catch (err) {
      log.warn({ err, ticketId }, "media upload failed; falling back");
      const id = await this.sender.enqueue(
        phone,
        { type: "text", text: { body: "" } },
        { purpose: "ticket_delivery", orderId, ticketId },
      );
      await this.sender.fail(
        { id, purpose: "ticket_delivery", phone_e164: phone },
        { reason: "media_upload_failed" },
      );
      return;
    }
    const opts = { purpose: "ticket_delivery", orderId, ticketId };
    // The PDF is the delivery we track and fall back on; the QR image is a convenience inside the 24h window.
    await this.sender.enqueue(
      phone,
      {
        type: "image",
        image: { id: imageId, caption: `🎟️ ${f.title} · ${f.code}\nShow this QR at the gate.` },
      },
      { ...opts, purpose: "ticket_image" },
    );
    await this.sender.enqueue(
      phone,
      { type: "document", document: { id: docId, filename: `ticket-${f.code}.pdf` } },
      {
        ...opts,
        fallbackTemplate: {
          name: "order_confirmation",
          params: [f.title, "your event date", f.code],
          header: { type: "document", mediaId: docId, filename: `ticket-${f.code}.pdf` },
        },
      },
    );
  }
}
