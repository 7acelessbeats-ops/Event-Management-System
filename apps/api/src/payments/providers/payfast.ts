import { createHash } from "node:crypto";
import type { FetchLike, PayFastConfig } from "../../config.js";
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

/** PHP urlencode, which PayFast uses for signatures: spaces become +, and !'()*~ are escaped. */
export function pfEncode(v: string): string {
  return encodeURIComponent(v)
    .replace(/[!'()*~]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");
}

/** MD5 signature over fields in the given order, skipping empties, plus the passphrase. */
export function pfSignature(fields: readonly [string, string][], passphrase: string): string {
  const parts = fields
    .filter(([k, v]) => k !== "signature" && v !== "")
    .map(([k, v]) => `${k}=${pfEncode(v.trim())}`);
  if (passphrase) parts.push(`passphrase=${pfEncode(passphrase.trim())}`);
  return createHash("md5").update(parts.join("&")).digest("hex");
}

const host = (sandbox: boolean) =>
  sandbox ? "https://sandbox.payfast.co.za" : "https://www.payfast.co.za";
const toRand = (minor: number) => (minor / 100).toFixed(2);

/** PayFast (South Africa): cards, Instant EFT, SnapScan, Apple/Google Pay where enabled (Req 4.2.4). */
export class PayFastProvider implements PaymentProvider {
  readonly code = "payfast" as const;
  readonly currencies = ["ZAR"] as const;

  constructor(
    private readonly cfg: PayFastConfig,
    private readonly http: FetchLike,
  ) {}

  async createIntent(i: CreateIntentInput): Promise<CreatedIntent> {
    if (i.currency !== "ZAR") throw new Error("PayFast only takes ZAR");
    const [first, ...rest] = i.buyer.name.trim().split(/\s+/);
    const fields: [string, string][] = [
      ["merchant_id", this.cfg.merchantId],
      ["merchant_key", this.cfg.merchantKey],
      ["return_url", i.returnUrl],
      ["cancel_url", i.cancelUrl],
      ["notify_url", i.notifyUrl],
      ["name_first", first ?? ""],
      ["name_last", rest.join(" ")],
      ["email_address", i.buyer.email],
      ["m_payment_id", i.intentId],
      ["amount", toRand(i.amountMinor)],
      ["item_name", i.description.slice(0, 100)],
      ["custom_str1", i.orderId],
    ];
    const signed = fields.filter(([, v]) => v !== "");
    signed.push(["signature", pfSignature(signed, this.cfg.passphrase)]);
    return { redirectUrl: `${host(this.cfg.sandbox)}/eng/process`, formFields: signed };
  }

  /** ITN checks: source IP, signature, then PayFast's own server confirms the data. */
  async verifyWebhook(w: WebhookInput): Promise<ProviderEvent | null> {
    if (this.cfg.allowedIps.length && !this.cfg.allowedIps.includes(w.ip.replace(/^::ffff:/, ""))) {
      throw new WebhookRejected("ITN from an unknown IP");
    }
    const body = w.raw.toString("utf8");
    const fields = [...new URLSearchParams(body).entries()];
    const got = fields.find(([k]) => k === "signature")?.[1] ?? "";
    if (!got || !safeEqual(got, pfSignature(fields, this.cfg.passphrase)))
      throw new WebhookRejected("Bad ITN signature");

    const paramString = fields
      .filter(([k]) => k !== "signature")
      .map(([k, v]) => `${k}=${pfEncode(v)}`)
      .join("&");
    const res = await this.http(`${host(this.cfg.sandbox)}/eng/query/validate`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: paramString,
    });
    if ((await res.text()).trim() !== "VALID")
      throw new WebhookRejected("PayFast did not confirm the ITN");

    const f = Object.fromEntries(fields);
    const status = f.payment_status;
    const type: ProviderEventType =
      status === "COMPLETE"
        ? "succeeded"
        : status === "FAILED" || status === "CANCELLED"
          ? "failed"
          : "pending";
    return {
      eventId: `${f.pf_payment_id}:${status}`,
      type,
      providerRef: f.pf_payment_id,
      intentId: f.m_payment_id,
      amountMinor: Math.round(parseFloat(f.amount_gross ?? "0") * 100),
    };
  }

  /** Signed headers for the PayFast API (query and refunds). */
  private apiHeaders(body: Record<string, string>): Record<string, string> {
    const ts = new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
    const all: Record<string, string> = {
      "merchant-id": this.cfg.merchantId,
      version: "v1",
      timestamp: ts,
      passphrase: this.cfg.passphrase,
      ...body,
    };
    const sig = createHash("md5")
      .update(
        Object.keys(all)
          .sort()
          .map((k) => `${k}=${pfEncode(all[k]!)}`)
          .join("&"),
      )
      .digest("hex");
    return { "merchant-id": this.cfg.merchantId, version: "v1", timestamp: ts, signature: sig };
  }

  async fetchStatus(ref: string): Promise<ProviderEventType> {
    const res = await this.http(
      `https://api.payfast.co.za/process/query/${encodeURIComponent(ref)}${this.cfg.sandbox ? "?testing=true" : ""}`,
      {
        headers: this.apiHeaders({}),
      },
    );
    if (!res.ok) return "pending";
    const j = (await res.json()) as { data?: { response?: { status?: string } } };
    const s = j.data?.response?.status;
    return s === "COMPLETE"
      ? "succeeded"
      : s === "FAILED" || s === "CANCELLED"
        ? "failed"
        : "pending";
  }

  async refund(ref: string, amountMinor: number, reason: string): Promise<{ providerRef: string }> {
    const body = { amount: String(amountMinor), reason: reason.slice(0, 100) };
    const res = await this.http(
      `https://api.payfast.co.za/refunds/${encodeURIComponent(ref)}${this.cfg.sandbox ? "?testing=true" : ""}`,
      {
        method: "POST",
        headers: { ...this.apiHeaders(body), "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) throw new Error(`PayFast refund failed: ${res.status}`);
    return { providerRef: `${ref}:refund:${amountMinor}` };
  }
}
