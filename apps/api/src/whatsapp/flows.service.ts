import { Inject, Injectable } from "@nestjs/common";
import { AppError } from "@ep/shared";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import { decryptFlow, encryptFlowResponse, readFlowToken, type FlowEnvelope } from "./crypto.js";
import { WaShop } from "./shop.service.js";
import { WaRouter } from "./router.service.js";

/** Flows data-exchange endpoint: live tiers in, hold + pay link out (Req 4.1.4, 4.1.5, design §5.7). */
@Injectable()
export class WaFlows {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(WaShop) private readonly shop: WaShop,
    @Inject(WaRouter) private readonly router: WaRouter,
    @Inject(DbService) private readonly dbs: DbService,
  ) {}

  /** Returns the encrypted response body. Throws FlowDecryptError → HTTP 421 so Meta refreshes the key. */
  async handle(env: FlowEnvelope): Promise<string> {
    const { body, aesKey, iv } = decryptFlow(env, this.config.whatsapp.flowPrivateKey);
    const out = await this.respond(body);
    return encryptFlowResponse(out, aesKey, iv);
  }

  private async tiersScreen(eventId: string, error?: string) {
    const { event, tiers } = await this.shop.tiers(eventId);
    return {
      screen: "TIERS",
      data: {
        event_title: String(event.title),
        tiers: tiers
          .filter((t) => t.priceMinor != null)
          .map((t) => ({
            id: t.id,
            title: `${t.name} · ${WaShop.rand(t.priceMinor!, String(event.currency))}`,
            description: t.label,
            enabled: t.available > 0,
          })),
        quantities: [1, 2, 3, 4, 5, 6].map((n) => ({ id: String(n), title: String(n) })),
        error_message: error ?? "",
        has_error: Boolean(error),
      },
    };
  }

  async respond(body: {
    action: string;
    screen?: string;
    data?: Record<string, unknown>;
    flow_token?: string;
  }): Promise<Record<string, unknown>> {
    if (body.action === "ping") return { data: { status: "active" } };
    if (body.data && "error" in body.data) return { data: { acknowledged: true } }; // client error report
    const tok = readFlowToken(this.config.whatsapp.appSecret, body.flow_token);
    if (!tok) throw new AppError("UNAUTHENTICATED", "Unknown flow token");

    if (body.action === "INIT" || body.action === "BACK") return this.tiersScreen(tok.eventId);

    if (body.action === "data_exchange" && body.screen === "TIERS") {
      const ttId = String(body.data?.ticket_type_id ?? "");
      const qty = Number(body.data?.quantity ?? 0);
      if (!/^[0-9a-f-]{36}$/.test(ttId) || !Number.isInteger(qty) || qty < 1 || qty > 10) {
        return this.tiersScreen(tok.eventId, "Pick a ticket type and how many.");
      }
      const name = (
        await this.dbs.anonymous((tx) =>
          tx.query<{ profile_name: string | null }>(
            "SELECT profile_name FROM wa_contacts WHERE phone_e164 = $1",
            [tok.phone],
          ),
        )
      ).rows[0]?.profile_name;
      try {
        const r = await this.shop.reserve(tok.eventId, ttId, qty, {
          phone: tok.phone,
          name: name ?? "WhatsApp buyer",
        });
        await this.router.sendPayLink(
          tok.phone,
          String(r.event.title),
          r.order.totalMinor,
          r.order.currency,
          r.link.url,
          r.link.expiresAt,
        );
        return {
          screen: "SUCCESS",
          data: {
            extension_message_response: {
              params: {
                flow_token: body.flow_token,
                hold_id: r.hold.holdId,
                order_id: r.order.orderId,
              },
            },
          },
        };
      } catch (err) {
        if (
          err instanceof AppError &&
          (err.code === "SEAT_UNAVAILABLE" || err.code === "VALIDATION_FAILED")
        ) {
          const n =
            typeof err.extensions.available === "number"
              ? ` Only ${err.extensions.available} left.`
              : "";
          return this.tiersScreen(
            tok.eventId,
            `Those tickets were just taken.${n} Please choose again.`,
          );
        }
        throw err;
      }
    }
    return this.tiersScreen(tok.eventId);
  }
}
