import { Inject, Injectable } from "@nestjs/common";
import { AppError, format, money } from "@ep/shared";
import { DbService } from "../common/db.service.js";
import { EventsService } from "../events/events.service.js";
import { HoldsService } from "../inventory/holds.service.js";
import { InventoryService } from "../inventory/inventory.service.js";
import { CheckoutService } from "../payments/checkout.service.js";

export interface TierAvailability {
  id: string;
  name: string;
  kind: string;
  priceMinor: number | null;
  available: number;
  label: string;
}

/** Shared buying logic for chat buttons and Flows: live availability, reserve, pay link (Req 4.1.2, 4.2.1–4.2.3). */
@Injectable()
export class WaShop {
  constructor(
    @Inject(EventsService) private readonly events: EventsService,
    @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(HoldsService) private readonly holds: HoldsService,
    @Inject(CheckoutService) private readonly checkout: CheckoutService,
    @Inject(DbService) private readonly dbs: DbService,
  ) {}

  static availabilityLabel(n: number): string {
    if (n <= 0) return "Sold out";
    if (n < 20) return "Few left";
    return `${n} left`;
  }

  static rand(minor: number, currency = "ZAR"): string {
    return format(money(minor, currency));
  }

  /** Read at message time from the same inventory the website uses. */
  async tiers(eventId: string) {
    const ev = await this.events.publicEvent(eventId);
    const map = await this.inventory.publicSeatmap(eventId);
    const tiers: TierAvailability[] = ev.ticketTypes
      .filter((t) => !t.locked)
      .map((t) => {
        let available: number;
        if (t.kind === "reserved" || t.kind === "table") {
          available = map.seats.filter((s) => s.ticketTypeId === t.id && s.available).length;
        } else {
          const pools = map.pools.filter((p) => p.ticketTypeId === t.id);
          available = pools.length
            ? pools.reduce((a, p) => a + p.available, 0)
            : (t.remaining ?? 0);
        }
        return {
          id: t.id,
          name: t.name,
          kind: t.kind,
          priceMinor: t.price?.priceMinor ?? null,
          available,
          label: WaShop.availabilityLabel(t.price ? available : 0),
        };
      });
    return { event: ev, tiers };
  }

  /** Hold → order → one-time payment link, all on the WhatsApp channel. */
  async reserve(
    eventId: string,
    ticketTypeId: string,
    qty: number,
    buyer: { phone: string; name: string },
  ) {
    const { event, tiers } = await this.tiers(eventId);
    const tier = tiers.find((t) => t.id === ticketTypeId);
    if (!tier) throw new AppError("NOT_FOUND", "That ticket type is not on sale");
    const seated = tier.kind === "reserved" || tier.kind === "table";
    const hold = await this.holds.create(
      {
        eventId,
        channel: "whatsapp",
        items: [
          seated
            ? { type: "best", ticketTypeId, quantity: qty }
            : { type: "ga", ticketTypeId, quantity: qty },
        ],
        contact: { phone: buyer.phone },
      },
      {},
    );
    const order = await this.checkout.createOrder(
      {
        holdId: hold.holdId,
        holdToken: hold.holdToken!,
        buyer: { name: buyer.name, phone: buyer.phone },
      },
      {},
    );
    const link = await this.checkout.createPaymentLink(order.orderId, order.orderToken);
    return { event, tier, hold, order, link };
  }

  /** The buyer's upcoming valid tickets, matched by phone (Req 4.3.7, 4.3.8). */
  async ticketsFor(phone: string) {
    const r = await this.dbs.anonymous((tx) =>
      tx.query<{
        ticket_id: string;
        event_title: string;
        starts_at: Date;
        ticket_type: string;
        code: string;
      }>("SELECT * FROM tickets_for_phone($1)", [phone]),
    );
    return r.rows;
  }
}
