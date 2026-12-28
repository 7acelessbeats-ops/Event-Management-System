import { createLogger } from "@ep/observability";

export interface Notification {
  to: string; // email or E.164 phone
  template:
    | "otp"
    | "member_invited"
    | "verification_decided"
    | "payment_refunded"
    | "ticket_fallback"
    | "hold_reminder"
    | "order_confirmation"
    | "inquiry_reminder"
    | "ticket_received"
    | "transfer_code";
  data: Record<string, unknown>;
}

/** Outbound email/SMS. Real providers arrive with the notifications service (Wave 1.6.4). */
export interface Notifier {
  send(n: Notification): Promise<void>;
}

const log = createLogger({ service: "api" });

export class LogNotifier implements Notifier {
  async send(n: Notification): Promise<void> {
    // Never log the code or address; only that a message went out.
    log.info({ template: n.template }, "notification queued");
  }
}

export class MemoryNotifier implements Notifier {
  readonly sent: Notification[] = [];
  async send(n: Notification): Promise<void> {
    this.sent.push(n);
  }
  last(template: Notification["template"], to?: string): Notification | undefined {
    return [...this.sent].reverse().find((n) => n.template === template && (!to || n.to === to));
  }
}
