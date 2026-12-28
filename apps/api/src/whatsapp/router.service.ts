import { Inject, Injectable } from "@nestjs/common";
import { AppError } from "@ep/shared";
import { createLogger } from "@ep/observability";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import { EventsService } from "../events/events.service.js";
import { WaSender } from "./sender.service.js";
import { WaShop } from "./shop.service.js";
import { WaDelivery } from "./delivery.service.js";
import { flowToken } from "./crypto.js";

const log = createLogger({ service: "whatsapp" });

/** One inbound message from the Cloud API webhook. */
export interface WaMessage {
  id: string;
  from: string; // digits, no +
  timestamp?: string;
  type: string;
  text?: { body: string };
  interactive?: {
    type: string;
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string };
    nfm_reply?: { response_json: string };
  };
  button?: { payload: string; text: string };
}

const STOP_WORDS = new Set(["stop", "unsubscribe", "opt out", "optout", "stopp", "cancel", "end"]);
const MENU_WORDS = new Set([
  "hi",
  "hello",
  "hey",
  "menu",
  "start over",
  "0",
  "sawubona",
  "molo",
  "dumela",
  "howzit",
]);

const short = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1) + "…");
const when = (d: Date | string) =>
  new Date(d).toLocaleString("en-ZA", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Africa/Johannesburg",
  });

/** Conversation state machine: discovery → live availability → reserve → pay → tickets (Req 4.1, 4.2, 4.3.7). */
@Injectable()
export class WaRouter {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(WaSender) private readonly sender: WaSender,
    @Inject(EventsService) private readonly events: EventsService,
    @Inject(WaShop) private readonly shop: WaShop,
    @Inject(WaDelivery) private readonly delivery: WaDelivery,
  ) {}

  private reply(phone: string, payload: Record<string, unknown>) {
    return this.sender.enqueue(phone, payload, { purpose: "reply" });
  }
  private text(phone: string, body: string) {
    return this.reply(phone, { type: "text", text: { body, preview_url: false } });
  }
  private buttons(phone: string, body: string, buttons: [string, string][]) {
    return this.reply(phone, {
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: body },
        action: {
          buttons: buttons
            .slice(0, 3)
            .map(([id, title]) => ({ type: "reply", reply: { id, title: short(title, 20) } })),
        },
      },
    });
  }
  private list(
    phone: string,
    body: string,
    button: string,
    rows: { id: string; title: string; description?: string }[],
  ) {
    return this.reply(phone, {
      type: "interactive",
      interactive: {
        type: "list",
        body: { text: body },
        action: {
          button: short(button, 20),
          sections: [
            {
              title: "Pick one",
              rows: rows.slice(0, 10).map((r) => ({
                id: r.id,
                title: short(r.title, 24),
                ...(r.description ? { description: short(r.description, 72) } : {}),
              })),
            },
          ],
        },
      },
    });
  }

  /** Record the contact, open the 24h window, and log consent (Req 4.4.6). */
  private async touch(phone: string, waId: string, name?: string) {
    await this.dbs.anonymous(async (tx) => {
      const r = await tx.query<{ first: boolean }>(
        `INSERT INTO wa_contacts (phone_e164, wa_id, profile_name, last_inbound_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (phone_e164) DO UPDATE SET last_inbound_at = now(), profile_name = coalesce(EXCLUDED.profile_name, wa_contacts.profile_name)
         RETURNING (xmax = 0) AS first`,
        [phone, waId, name ?? null],
      );
      if (r.rows[0]?.first) {
        await tx.query(
          "INSERT INTO wa_conversations (phone_e164) VALUES ($1) ON CONFLICT DO NOTHING",
          [phone],
        );
        await tx.query(
          `INSERT INTO consents (phone_e164, channel, purpose, state, source, wording) VALUES ($1, 'whatsapp', 'transactional', 'opt_in', 'whatsapp', $2)`,
          [phone, "Customer started the chat with the platform WhatsApp number."],
        );
      }
    });
  }

  private async setState(phone: string, state: string, context: Record<string, unknown> = {}) {
    await this.dbs.anonymous((tx) =>
      tx.query(
        "UPDATE wa_conversations SET state = $2, context = $3::jsonb, updated_at = now() WHERE phone_e164 = $1",
        [phone, state, JSON.stringify(context)],
      ),
    );
  }

  async handle(m: WaMessage, profileName?: string): Promise<unknown> {
    const phone = `+${m.from}`;
    await this.touch(phone, m.from, profileName);
    const choice =
      m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id ?? m.button?.payload;
    const textRaw = m.text?.body?.trim() ?? "";
    const text = textRaw.toLowerCase();

    try {
      if (m.interactive?.nfm_reply) return; // Flow finished; the Flow endpoint already sent the pay link.
      if (STOP_WORDS.has(text)) return this.optOut(phone);
      if (text === "start" || text === "subscribe") return this.optIn(phone);
      if (!choice && (MENU_WORDS.has(text) || text === "")) return this.menu(phone, profileName);
      if (!choice && (text === "my tickets" || text === "tickets")) return this.myTickets(phone);
      if (!choice && text === "help") return this.help(phone);

      if (choice) {
        const [kind, a, b, c] = choice.split(":");
        if (kind === "find")
          return this.text(
            phone,
            "Type an event name, artist, category or city — for example *jazz Cape Town*.",
          );
        if (kind === "mine") return this.myTickets(phone);
        if (kind === "help") return this.help(phone);
        if (kind === "ev" && a) return this.eventDetail(phone, a);
        if (kind === "buy" && a) return this.startBuy(phone, a);
        if (kind === "tt" && a && b) return this.askQty(phone, a, b);
        if (kind === "q" && a && b && c) return this.reserve(phone, a, b, Number(c), profileName);
        if (kind === "tk" && a) return this.resend(phone, a);
        return this.menu(phone, profileName);
      }
      return this.search(phone, textRaw);
    } catch (err) {
      log.error({ err }, "router error");
      await this.text(
        phone,
        "Sorry, something went wrong on our side. Please try again, or type *menu*.",
      );
    }
  }

  private async menu(phone: string, name?: string) {
    await this.setState(phone, "menu");
    return this.buttons(
      phone,
      `Hi${name ? " " + name.split(" ")[0] : ""} 👋 What would you like to do?\nOr just type an event, artist or city.`,
      [
        ["find", "Find events"],
        ["mine", "My tickets"],
        ["help", "Help"],
      ],
    );
  }

  private help(phone: string) {
    return this.text(
      phone,
      "Type an event or city to search. Type *my tickets* to get your tickets again. Type *stop* to stop marketing messages. Need a person? Email help@platform.com.",
    );
  }

  private async optOut(phone: string) {
    await this.dbs.anonymous(async (tx) => {
      await tx.query(
        "UPDATE wa_contacts SET marketing_opt_in = false, opted_out_at = now() WHERE phone_e164 = $1",
        [phone],
      );
      await tx.query(
        `INSERT INTO consents (phone_e164, channel, purpose, state, source, wording) VALUES ($1, 'whatsapp', 'marketing', 'opt_out', 'whatsapp', 'STOP')`,
        [phone],
      );
    });
    return this.text(
      phone,
      "Done. You will not get marketing messages from us. Ticket updates for events you bought still come through. Type *start* to opt back in.",
    );
  }

  private async optIn(phone: string) {
    await this.dbs.anonymous(async (tx) => {
      await tx.query(
        "UPDATE wa_contacts SET marketing_opt_in = true, opted_out_at = NULL WHERE phone_e164 = $1",
        [phone],
      );
      await tx.query(
        `INSERT INTO consents (phone_e164, channel, purpose, state, source, wording) VALUES ($1, 'whatsapp', 'marketing', 'opt_in', 'whatsapp', $2)`,
        [phone, "Sent START: agreed to event news and offers on WhatsApp."],
      );
    });
    return this.text(
      phone,
      "You're in 🎉 We'll send you event news now and then. Type *stop* any time.",
    );
  }

  /** Keyword / category / city search (Req 4.1.1, 4.1.6). */
  private async search(phone: string, q: string) {
    const sectors = [
      "music",
      "sport",
      "food",
      "culture",
      "corporate",
      "nightlife",
      "community",
    ] as const;
    const sector = sectors.find((s) => q.toLowerCase() === s);
    const r = await this.events.search({ limit: 10, ...(sector ? { sector } : { q }) });
    if (r.items.length === 0) {
      return this.buttons(
        phone,
        `No upcoming events match "${short(q, 40)}". Try a city like *Durban* or a word like *jazz*.`,
        [
          ["find", "Search again"],
          ["mine", "My tickets"],
        ],
      );
    }
    await this.setState(phone, "browsing", { q });
    return this.list(
      phone,
      `Here's what I found for "${short(q, 40)}":`,
      "See events",
      r.items.map((e) => ({
        id: `ev:${e.id}`,
        title: e.title,
        description: [
          when(e.startsAt),
          e.city,
          e.fromPriceMinor != null ? `from ${WaShop.rand(e.fromPriceMinor)}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    );
  }

  /** Live tiers and availability at message time (Req 4.1.2, 4.1.3). */
  private async eventDetail(phone: string, eventId: string) {
    const { event, tiers } = await this.shop.tiers(eventId);
    const lines = tiers.map(
      (t) =>
        `• *${t.name}* — ${t.priceMinor != null ? WaShop.rand(t.priceMinor, String(event.currency)) : "not on sale"} · ${t.label}`,
    );
    const any = tiers.some((t) => t.available > 0 && t.priceMinor != null);
    await this.setState(phone, "event", { eventId });
    return this.buttons(
      phone,
      `*${String(event.title)}*\n${when(event.startsAt as string)}${event.city ? " · " + event.city : ""}\n\n${lines.join("\n")}`,
      [
        ...(any ? ([[`buy:${eventId}`, "Buy tickets"]] as [string, string][]) : []),
        ["find", "Other events"],
      ],
    );
  }

  /** Open the Flow if one is published; otherwise use chat buttons (Req 4.1.4). */
  private async startBuy(phone: string, eventId: string) {
    const wa = this.config.whatsapp;
    if (wa.flowId) {
      return this.reply(phone, {
        type: "interactive",
        interactive: {
          type: "flow",
          body: { text: "Pick your tickets — it only takes a moment." },
          action: {
            name: "flow",
            parameters: {
              flow_message_version: "3",
              flow_token: flowToken(wa.appSecret, eventId, phone),
              flow_id: wa.flowId,
              flow_cta: "Choose tickets",
              flow_action: "data_exchange",
            },
          },
        },
      });
    }
    const { tiers } = await this.shop.tiers(eventId);
    const open = tiers.filter((t) => t.available > 0 && t.priceMinor != null);
    if (!open.length) return this.text(phone, "Sorry, this event is sold out.");
    return this.list(
      phone,
      "Which tickets?",
      "Choose",
      open.map((t) => ({
        id: `tt:${eventId}:${t.id}`,
        title: t.name,
        description: `${WaShop.rand(t.priceMinor!)} · ${t.label}`,
      })),
    );
  }

  private askQty(phone: string, eventId: string, ttId: string) {
    return this.buttons(phone, "How many tickets?", [
      [`q:${eventId}:${ttId}:1`, "1"],
      [`q:${eventId}:${ttId}:2`, "2"],
      [`q:${eventId}:${ttId}:4`, "4"],
    ]);
  }

  /** Same 10-minute inventory lock as the website, then a one-time pay link (Req 4.2.1–4.2.3). */
  private async reserve(phone: string, eventId: string, ttId: string, qty: number, name?: string) {
    try {
      const r = await this.shop.reserve(eventId, ttId, qty, {
        phone,
        name: name ?? "WhatsApp buyer",
      });
      await this.setState(phone, "awaiting_payment", {
        orderId: r.order.orderId,
        holdId: r.hold.holdId,
      });
      return this.sendPayLink(
        phone,
        String(r.event.title),
        r.order.totalMinor,
        r.order.currency,
        r.link.url,
        r.link.expiresAt,
      );
    } catch (err) {
      if (
        err instanceof AppError &&
        (err.code === "SEAT_UNAVAILABLE" || err.code === "VALIDATION_FAILED")
      ) {
        const avail =
          typeof err.extensions.available === "number"
            ? ` Only ${err.extensions.available} left.`
            : "";
        await this.text(
          phone,
          `Those tickets were just taken.${avail} Here's what's still available:`,
        );
        return this.startBuy(phone, eventId);
      }
      throw err;
    }
  }

  sendPayLink(
    phone: string,
    title: string,
    totalMinor: number,
    currency: string,
    url: string,
    expiresAt: string,
  ) {
    const until = new Date(expiresAt).toLocaleTimeString("en-ZA", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Africa/Johannesburg",
    });
    return this.reply(phone, {
      type: "interactive",
      interactive: {
        type: "cta_url",
        body: {
          text: `🎟️ *${short(title, 60)}*\nYour tickets are held until *${until}*.\nTotal: *${WaShop.rand(totalMinor, currency)}*\n\nPay with card, Instant EFT, Apple Pay or Google Pay. The link works once.`,
        },
        action: {
          name: "cta_url",
          parameters: { display_text: `Pay ${WaShop.rand(totalMinor, currency)}`, url },
        },
      },
    });
  }

  private async myTickets(phone: string) {
    const tks = await this.shop.ticketsFor(phone);
    if (!tks.length)
      return this.buttons(phone, "I can't find upcoming tickets for this number.", [
        ["find", "Find events"],
      ]);
    return this.list(
      phone,
      "Your tickets. Pick one to get it again:",
      "My tickets",
      tks.map((t) => ({
        id: `tk:${t.ticket_id}`,
        title: t.event_title,
        description: `${when(t.starts_at)} · ${t.ticket_type} · ${t.code}`,
      })),
    );
  }

  /** Re-send only to the phone that owns the ticket (Req 4.3.8). */
  private async resend(phone: string, ticketId: string) {
    const mine = (await this.shop.ticketsFor(phone)).some((t) => t.ticket_id === ticketId);
    if (!mine) return this.text(phone, "That ticket isn't linked to this number.");
    await this.delivery.deliverTicket(phone, ticketId);
    return this.text(phone, "Sent ✅ Show the QR at the gate.");
  }
}
