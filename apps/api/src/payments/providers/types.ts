/** Gateway-agnostic payment port (Req 5.1.1). Each gateway is one adapter. */

export interface CreateIntentInput {
  intentId: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  description: string;
  buyer: { name: string; email: string };
  returnUrl: string;
  cancelUrl: string;
  notifyUrl: string;
}

export interface CreatedIntent {
  providerRef?: string;
  redirectUrl: string;
  /** Some gateways (PayFast) take a signed form POST instead of a plain redirect. */
  formFields?: [string, string][];
}

export type ProviderEventType = "succeeded" | "failed" | "pending";

export interface ProviderEvent {
  /** Unique per gateway delivery; used to drop duplicates. */
  eventId: string;
  type: ProviderEventType;
  providerRef?: string;
  intentId?: string;
  amountMinor?: number;
}

export interface WebhookInput {
  raw: Buffer;
  headers: Record<string, string | string[] | undefined>;
  ip: string;
}

export class WebhookRejected extends Error {}

export interface PaymentProvider {
  readonly code: "payfast" | "stripe";
  readonly currencies: readonly string[];
  createIntent(i: CreateIntentInput): Promise<CreatedIntent>;
  /** Throws WebhookRejected on a bad signature. Returns null for events we do not act on. */
  verifyWebhook(w: WebhookInput): Promise<ProviderEvent | null>;
  fetchStatus(providerRef: string): Promise<ProviderEventType>;
  refund(
    providerRef: string,
    amountMinor: number,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ providerRef: string }>;
}
