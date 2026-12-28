import { Inject, Injectable } from "@nestjs/common";
import { createLogger } from "@ep/observability";
import { CONFIG, NOTIFIER } from "../tokens.js";
import type { AppConfig } from "../config.js";
import type { Notifier } from "../common/notifier.js";
import { DbService } from "../common/db.service.js";
import { templateMessage } from "./templates.js";

const log = createLogger({ service: "whatsapp" });
const MAX_ATTEMPTS = 5;
/** Meta error codes we retry: rate limits and temporary failures. */
const RETRYABLE = new Set([4, 80007, 130429, 131016, 131048, 131056, 133004]);
/** Re-engagement: the 24-hour window is closed, only templates go through. */
const CSW_CLOSED = 131047;

export interface EnqueueOpts {
  purpose: string;
  /** Template + params to use if the 24-hour window is closed. */
  fallbackTemplate?: {
    name: string;
    params: string[];
    header?: { type: "document" | "image"; mediaId: string; filename?: string };
  };
  orderId?: string;
  ticketId?: string;
}

interface OutRow {
  id: string;
  phone_e164: string;
  purpose: string;
  payload: Record<string, unknown>;
  template: string | null;
  template_params: {
    params: string[];
    header?: { type: "document" | "image"; mediaId: string; filename?: string };
  } | null;
  attempts: number;
  csw_open: boolean;
  opted_out: boolean;
}

/** Outbound queue with the 24-hour rule, retries, a rate limit and fallback (Req 4.4.8–4.4.10, 4.4.12). */
@Injectable()
export class WaSender {
  private tokens: number;
  private lastRefill = Date.now();

  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(NOTIFIER) private readonly notifier: Notifier,
  ) {
    this.tokens = config.whatsapp.ratePerSec;
  }

  private get wa() {
    return this.config.whatsapp;
  }

  async enqueue(
    phone: string,
    payload: Record<string, unknown>,
    opts: EnqueueOpts,
  ): Promise<string> {
    const r = await this.dbs.anonymous((tx) =>
      tx.query<{ id: string }>(
        `INSERT INTO wa_outbound (phone_e164, purpose, payload, template, template_params, related_order_id, related_ticket_id)
         VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, $6, $7) RETURNING id`,
        [
          phone,
          opts.purpose,
          JSON.stringify(payload),
          opts.fallbackTemplate?.name ?? null,
          opts.fallbackTemplate
            ? JSON.stringify({
                params: opts.fallbackTemplate.params,
                header: opts.fallbackTemplate.header,
              })
            : null,
          opts.orderId ?? null,
          opts.ticketId ?? null,
        ],
      ),
    );
    return r.rows[0]!.id;
  }

  private take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(
      this.wa.ratePerSec,
      this.tokens + ((now - this.lastRefill) / 1000) * this.wa.ratePerSec,
    );
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** Send everything due. Returns how many were attempted. */
  async flush(limit = 50): Promise<number> {
    const rows = (
      await this.dbs.anonymous((tx) =>
        tx.query<OutRow>(
          `SELECT o.id, o.phone_e164, o.purpose, o.payload, o.template, o.template_params, o.attempts,
                  coalesce(c.last_inbound_at > now() - interval '24 hours', false) AS csw_open,
                  c.opted_out_at IS NOT NULL AS opted_out
             FROM wa_outbound o LEFT JOIN wa_contacts c ON c.phone_e164 = o.phone_e164
            WHERE o.status = 'queued' AND o.next_try_at <= now()
            ORDER BY o.created_at LIMIT $1`,
          [limit],
        ),
      )
    ).rows;
    let n = 0;
    for (const r of rows) {
      if (!this.take()) break;
      n++;
      await this.sendOne(r);
    }
    return n;
  }

  private async sendOne(r: OutRow) {
    let body = r.payload;
    const isTemplate = body.type === "template";
    if (!isTemplate && !r.csw_open) {
      // Outside the 24-hour window only an approved template may go (Req 4.4.8).
      if (!r.template || !(await this.templateApproved(r.template)))
        return this.fail(r, { reason: "csw_closed_no_template" });
      body = templateMessage(
        r.template,
        r.template_params?.params ?? [],
        r.template_params?.header,
      );
    } else if (isTemplate) {
      const name = (body.template as { name: string }).name;
      if (!(await this.templateApproved(name)))
        return this.fail(r, { reason: "template_not_approved", template: name });
    }
    if (r.purpose === "marketing" && r.opted_out) return this.fail(r, { reason: "opted_out" });

    let res: Response;
    try {
      res = await this.config.fetch(`${this.wa.graphUrl}/${this.wa.phoneNumberId}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.wa.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: r.phone_e164.replace(/^\+/, ""),
          ...body,
        }),
      });
    } catch (err) {
      return this.retry(r, { reason: "network", message: String(err) });
    }
    const j = (await res.json().catch(() => ({}))) as {
      messages?: { id: string }[];
      error?: { code?: number; message?: string };
    };
    if (res.ok && j.messages?.[0]?.id) {
      await this.dbs.anonymous((tx) =>
        tx.query(
          "UPDATE wa_outbound SET status = 'sent', meta_message_id = $2, attempts = attempts + 1, updated_at = now() WHERE id = $1",
          [r.id, j.messages![0]!.id],
        ),
      );
      return;
    }
    const code = j.error?.code ?? 0;
    if (code === CSW_CLOSED && r.template && body.type !== "template") {
      // Window closed between check and send: switch to the template right away.
      await this.dbs.anonymous((tx) =>
        tx.query("UPDATE wa_outbound SET payload = $2::jsonb, updated_at = now() WHERE id = $1", [
          r.id,
          JSON.stringify(
            templateMessage(
              r.template!,
              r.template_params?.params ?? [],
              r.template_params?.header,
            ),
          ),
        ]),
      );
      return;
    }
    if (res.status === 429 || res.status >= 500 || RETRYABLE.has(code))
      return this.retry(r, { status: res.status, code, message: j.error?.message });
    return this.fail(r, { status: res.status, code, message: j.error?.message });
  }

  private async templateApproved(name: string): Promise<boolean> {
    const r = await this.dbs.anonymous((tx) =>
      tx.query(
        "SELECT 1 FROM wa_templates WHERE name = $1 AND language = 'en' AND status = 'approved'",
        [name],
      ),
    );
    return r.rows.length > 0;
  }

  private async retry(r: OutRow, error: Record<string, unknown>) {
    const attempts = r.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) return this.fail(r, { ...error, gaveUp: true });
    // Exponential backoff with jitter: ~2s, 4s, 8s, 16s.
    const delayMs = Math.round(2 ** attempts * 1000 * (0.75 + Math.random() * 0.5));
    await this.dbs.anonymous((tx) =>
      tx.query(
        "UPDATE wa_outbound SET attempts = $2, next_try_at = now() + make_interval(secs => $3), error = $4::jsonb, updated_at = now() WHERE id = $1",
        [r.id, attempts, delayMs / 1000, JSON.stringify(error)],
      ),
    );
  }

  async fail(
    r: { id: string; purpose: string; phone_e164: string },
    error: Record<string, unknown>,
  ) {
    await this.dbs.anonymous((tx) =>
      tx.query(
        "UPDATE wa_outbound SET status = 'failed', attempts = attempts + 1, error = $2::jsonb, updated_at = now() WHERE id = $1",
        [r.id, JSON.stringify(error)],
      ),
    );
    log.warn({ outbound: r.id, purpose: r.purpose, error }, "whatsapp message failed");
    if (r.purpose === "ticket_delivery") await this.fallback(r.id);
  }

  /** Ticket did not arrive on WhatsApp: send an SMS link and an email instead (Req 4.4.9). */
  async fallback(outboundId: string) {
    const r = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ phone_e164: string; related_order_id: string | null }>(
          "UPDATE wa_outbound SET status = 'fallback', updated_at = now() WHERE id = $1 AND status IN ('failed', 'sent') RETURNING phone_e164, related_order_id",
          [outboundId],
        ),
      )
    ).rows[0];
    if (!r?.related_order_id) return;
    const buyer = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ email: string | null }>(
          "SELECT buyer->>'email' AS email FROM orders_buyer_contact($1)",
          [r.related_order_id],
        ),
      )
    ).rows[0];
    const data = {
      orderId: r.related_order_id,
      url: `${this.config.publicBaseUrl}/orders/${r.related_order_id}`,
    };
    await this.notifier.send({
      to: r.phone_e164,
      template: "ticket_fallback",
      data: { ...data, channel: "sms" },
    });
    if (buyer?.email)
      await this.notifier.send({
        to: buyer.email,
        template: "ticket_fallback",
        data: { ...data, channel: "email" },
      });
  }

  /** Ticket messages "sent" for 5+ minutes without "delivered" also fall back. */
  async checkStaleDeliveries(minutes = 5): Promise<number> {
    const rows = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ id: string }>(
          `SELECT id FROM wa_outbound WHERE purpose = 'ticket_delivery' AND status = 'sent' AND updated_at < now() - make_interval(mins => $1) LIMIT 100`,
          [minutes],
        ),
      )
    ).rows;
    for (const r of rows) await this.fallback(r.id);
    return rows.length;
  }

  /** Upload a file for an image/document message. */
  async uploadMedia(bytes: Buffer, mime: string, filename: string): Promise<string> {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mime);
    form.append("file", new Blob([bytes], { type: mime }), filename);
    const res = await this.config.fetch(`${this.wa.graphUrl}/${this.wa.phoneNumberId}/media`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.wa.accessToken}` },
      body: form,
    });
    const j = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!res.ok || !j.id) throw new Error(`Media upload failed: ${j.error?.message ?? res.status}`);
    return j.id;
  }

  /** Delivery receipts from webhooks (Req 4.4.9). */
  async applyStatus(metaId: string, status: string, errors?: unknown) {
    const map: Record<string, string> = {
      sent: "sent",
      delivered: "delivered",
      read: "read",
      failed: "failed",
    };
    const s = map[status];
    if (!s) return;
    const r = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ id: string; purpose: string; phone_e164: string }>(
          `UPDATE wa_outbound SET status = $2::text::wa_out_status, error = coalesce($3::jsonb, error), updated_at = now()
            WHERE meta_message_id = $1 AND status NOT IN ('fallback') AND
                  (array_position(ARRAY['queued','sent','delivered','read']::text[], status::text) < array_position(ARRAY['queued','sent','delivered','read']::text[], $2::text) OR $2::text = 'failed')
            RETURNING id, purpose, phone_e164`,
          [metaId, s, errors ? JSON.stringify(errors) : null],
        ),
      )
    ).rows[0];
    if (r && s === "failed" && r.purpose === "ticket_delivery") await this.fallback(r.id);
  }
}
