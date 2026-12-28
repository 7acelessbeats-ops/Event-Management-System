import { createHmac } from "node:crypto";
import type { FetchLike, StripeConfig } from "../../config.js";
import { safeEqual } from "../../auth/crypto.js";
import {
  WebhookRejected,
  type CreateIntentInput,
  type CreatedIntent,
  type PaymentProvider,
  type ProviderEvent,
  type ProviderEventType,
  type WebhookInput,
} from "./types.js";

const API = "https://api.stripe.com/v1";
const TOLERANCE_SEC = 300;

/** Stripe's webhook signature: HMAC-SHA256 over "<t>.<raw body>". */
export function stripeSignature(secret: string, timestamp: number, raw: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
}

function form(obj: Record<string, string | number>): string {
  return Object.entries(obj)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
}

/** Stripe Checkout: cards, Apple Pay and Google Pay (Req 4.2.4). */
export class StripeProvider implements PaymentProvider {
  readonly code = "stripe" as const;
  readonly currencies = ["ZAR", "USD", "EUR", "GBP", "KES", "NGN"] as const;

  constructor(
    private readonly cfg: StripeConfig,
    private readonly http: FetchLike,
  ) {}

  private async call<T>(
    path: string,
    method: "GET" | "POST",
    body?: Record<string, string | number>,
    idem?: string,
  ): Promise<T> {
    const res = await this.http(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.cfg.secretKey}`,
        ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(idem ? { "idempotency-key": idem } : {}),
      },
      ...(body ? { body: form(body) } : {}),
    });
    const j = (await res.json()) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(`Stripe ${path} failed: ${j.error?.message ?? res.status}`);
    return j;
  }

  async createIntent(i: CreateIntentInput): Promise<CreatedIntent> {
    const s = await this.call<{ id: string; url: string }>(
      "/checkout/sessions",
      "POST",
      {
        mode: "payment",
        success_url: i.returnUrl,
        cancel_url: i.cancelUrl,
        client_reference_id: i.intentId,
        ...(i.buyer.email ? { customer_email: i.buyer.email } : {}),
        "line_items[0][quantity]": 1,
        "line_items[0][price_data][currency]": i.currency.toLowerCase(),
        "line_items[0][price_data][unit_amount]": i.amountMinor,
        "line_items[0][price_data][product_data][name]": i.description.slice(0, 120),
        "metadata[intent_id]": i.intentId,
        "metadata[order_id]": i.orderId,
        "payment_intent_data[metadata][intent_id]": i.intentId,
      },
      i.intentId,
    );
    return { providerRef: s.id, redirectUrl: s.url };
  }

  async verifyWebhook(w: WebhookInput): Promise<ProviderEvent | null> {
    const header = String(w.headers["stripe-signature"] ?? "");
    const parts = Object.fromEntries(
      header.split(",").map((p) => p.split("=") as [string, string]),
    );
    const t = Number(parts.t);
    const v1s = header
      .split(",")
      .filter((p) => p.startsWith("v1="))
      .map((p) => p.slice(3));
    if (!t || v1s.length === 0) throw new WebhookRejected("Missing Stripe-Signature");
    if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_SEC)
      throw new WebhookRejected("Stale Stripe webhook");
    const want = stripeSignature(this.cfg.webhookSecret, t, w.raw.toString("utf8"));
    if (!v1s.some((s) => safeEqual(s, want))) throw new WebhookRejected("Bad Stripe signature");

    const ev = JSON.parse(w.raw.toString("utf8")) as {
      id: string;
      type: string;
      data: {
        object: {
          id: string;
          client_reference_id?: string;
          payment_status?: string;
          amount_total?: number;
          metadata?: { intent_id?: string };
        };
      };
    };
    const o = ev.data.object;
    const base = {
      eventId: ev.id,
      providerRef: o.id,
      intentId: o.client_reference_id ?? o.metadata?.intent_id,
    };
    switch (ev.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        return o.payment_status === "paid"
          ? {
              ...base,
              type: "succeeded",
              ...(o.amount_total != null ? { amountMinor: o.amount_total } : {}),
            }
          : { ...base, type: "pending" };
      case "checkout.session.async_payment_failed":
      case "checkout.session.expired":
        return { ...base, type: "failed" };
      default:
        return null;
    }
  }

  async fetchStatus(ref: string): Promise<ProviderEventType> {
    const s = await this.call<{ status: string; payment_status: string }>(
      `/checkout/sessions/${encodeURIComponent(ref)}`,
      "GET",
    );
    if (s.payment_status === "paid") return "succeeded";
    return s.status === "expired" ? "failed" : "pending";
  }

  async refund(
    ref: string,
    amountMinor: number,
    reason: string,
    idem: string,
  ): Promise<{ providerRef: string }> {
    const s = await this.call<{ payment_intent: string }>(
      `/checkout/sessions/${encodeURIComponent(ref)}`,
      "GET",
    );
    const r = await this.call<{ id: string }>(
      "/refunds",
      "POST",
      {
        payment_intent: s.payment_intent,
        amount: amountMinor,
        "metadata[reason]": reason.slice(0, 200),
      },
      idem,
    );
    return { providerRef: r.id };
  }
}
