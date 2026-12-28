import { Inject, Injectable } from "@nestjs/common";
import { AppError } from "@ep/shared";
import { createLogger } from "@ep/observability";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import { verifyMetaSignature } from "./crypto.js";
import { WaRouter, type WaMessage } from "./router.service.js";
import { WaSender } from "./sender.service.js";
import { TEMPLATES } from "./templates.js";

const log = createLogger({ service: "whatsapp" });
const MAX_ATTEMPTS = 8;

interface WebhookBody {
  object?: string;
  entry?: {
    changes?: {
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: { wa_id: string; profile?: { name?: string } }[];
        messages?: WaMessage[];
        statuses?: { id: string; status: string; recipient_id: string; errors?: unknown[] }[];
      };
    }[];
  }[];
}

/** Webhook intake: verify, de-duplicate, store, answer 200 fast; process from the table (Req 4.4.1–4.4.5, 4.4.11). */
@Injectable()
export class WaIngress {
  constructor(
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(WaRouter) private readonly router: WaRouter,
    @Inject(WaSender) private readonly sender: WaSender,
  ) {}

  verifyChallenge(mode?: string, token?: string, challenge?: string): string {
    if (mode === "subscribe" && token && token === this.config.whatsapp.verifyToken && challenge)
      return challenge;
    throw new AppError("FORBIDDEN", "Verification failed");
  }

  /** Returns counts. Never processes inline, so Meta always gets a quick 200. */
  async accept(
    raw: Buffer,
    signature: string | undefined,
  ): Promise<{ accepted: number; duplicates: number }> {
    if (!verifyMetaSignature(this.config.whatsapp.appSecret, raw, signature)) {
      log.warn({}, "security: whatsapp webhook signature rejected");
      throw new AppError("UNAUTHENTICATED", "Bad signature");
    }
    const body = JSON.parse(raw.toString("utf8")) as WebhookBody;
    let accepted = 0;
    let duplicates = 0;
    for (const e of body.entry ?? []) {
      for (const ch of e.changes ?? []) {
        const v = ch.value ?? {};
        if (
          v.metadata?.phone_number_id &&
          v.metadata.phone_number_id !== this.config.whatsapp.phoneNumberId
        )
          continue;
        const names = new Map((v.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));
        const rows: [string, string, unknown][] = [
          ...(v.messages ?? []).map(
            (m) =>
              [m.id, "message", { message: m, profileName: names.get(m.from) }] as [
                string,
                string,
                unknown,
              ],
          ),
          ...(v.statuses ?? []).map(
            (s) => [`${s.id}:${s.status}`, "status", s] as [string, string, unknown],
          ),
        ];
        for (const [id, kind, payload] of rows) {
          const r = await this.dbs.anonymous((tx) =>
            tx.query(
              "INSERT INTO wa_inbound_events (meta_id, kind, payload) VALUES ($1, $2, $3::jsonb) ON CONFLICT DO NOTHING RETURNING meta_id",
              [id, kind, JSON.stringify(payload)],
            ),
          );
          if (r.rows[0]) accepted++;
          else duplicates++;
        }
      }
    }
    return { accepted, duplicates };
  }

  /** Worker: handle due events in arrival order; retry with backoff; dead-letter after 8 tries. */
  async drain(limit = 50): Promise<number> {
    const rows = (
      await this.dbs.anonymous((tx) =>
        tx.query<{
          meta_id: string;
          kind: string;
          payload: Record<string, unknown>;
          attempts: number;
        }>(
          `SELECT meta_id, kind, payload, attempts FROM wa_inbound_events
            WHERE processed_at IS NULL AND NOT dead AND next_try_at <= now() ORDER BY received_at LIMIT $1`,
          [limit],
        ),
      )
    ).rows;
    for (const r of rows) {
      try {
        if (r.kind === "message") {
          const p = r.payload as { message: WaMessage; profileName?: string };
          await this.router.handle(p.message, p.profileName);
        } else {
          const s = r.payload as { id: string; status: string; errors?: unknown[] };
          await this.sender.applyStatus(s.id, s.status, s.errors);
        }
        await this.dbs.anonymous((tx) =>
          tx.query(
            "UPDATE wa_inbound_events SET processed_at = now(), attempts = attempts + 1 WHERE meta_id = $1",
            [r.meta_id],
          ),
        );
      } catch (err) {
        const attempts = r.attempts + 1;
        const dead = attempts >= MAX_ATTEMPTS;
        await this.dbs.anonymous((tx) =>
          tx.query(
            "UPDATE wa_inbound_events SET attempts = $2, last_error = $3, dead = $4, next_try_at = now() + make_interval(secs => $5) WHERE meta_id = $1",
            [r.meta_id, attempts, String(err).slice(0, 2000), dead, Math.min(300, 2 ** attempts)],
          ),
        );
        if (dead) log.error({ meta_id: r.meta_id, err }, "whatsapp event dead-lettered");
      }
    }
    return rows.length;
  }

  // ------------------------------------------------------------ admin: DLQ and templates

  deadLetters() {
    return this.dbs.anonymous(
      async (tx) =>
        (
          await tx.query(
            `SELECT meta_id AS id, kind, attempts, last_error AS "lastError", received_at AS "receivedAt" FROM wa_inbound_events WHERE dead ORDER BY received_at DESC LIMIT 200`,
          )
        ).rows,
    );
  }

  async replay(id: string) {
    const r = await this.dbs.anonymous((tx) =>
      tx.query(
        "UPDATE wa_inbound_events SET dead = false, attempts = 0, next_try_at = now(), last_error = NULL WHERE meta_id = $1 AND dead RETURNING meta_id",
        [id],
      ),
    );
    if (!r.rows[0]) throw new AppError("NOT_FOUND", "No dead letter with that id");
    return { replayed: id };
  }

  async seedTemplates() {
    await this.dbs.anonymous(async (tx) => {
      for (const t of TEMPLATES) {
        await tx.query(
          "INSERT INTO wa_templates (name, language, category, components) VALUES ($1, 'en', $2, $3::jsonb) ON CONFLICT DO NOTHING",
          [t.name, t.category, JSON.stringify([{ type: "BODY", text: t.body }])],
        );
      }
    });
  }

  templates() {
    return this.dbs.anonymous(
      async (tx) =>
        (
          await tx.query(
            'SELECT name, language, category, status, updated_at AS "updatedAt" FROM wa_templates ORDER BY name',
          )
        ).rows,
    );
  }

  /** Pull approval status from Meta (Req 4.3.1). */
  async syncTemplates() {
    const wa = this.config.whatsapp;
    const res = await this.config.fetch(
      `${wa.graphUrl}/${wa.wabaId}/message_templates?fields=name,language,status,category&limit=200`,
      {
        headers: { authorization: `Bearer ${wa.accessToken}` },
      },
    );
    const j = (await res.json()) as {
      data?: { name: string; language: string; status: string; category: string }[];
    };
    if (!res.ok) throw new AppError("INTERNAL", "Could not read templates from Meta");
    let n = 0;
    await this.dbs.anonymous(async (tx) => {
      for (const t of j.data ?? []) {
        const status = t.status.toLowerCase();
        if (!["pending", "approved", "rejected", "paused"].includes(status)) continue;
        await tx.query(
          `INSERT INTO wa_templates (name, language, category, status) VALUES ($1, $2, $3, $4)
           ON CONFLICT (name, language) DO UPDATE SET status = EXCLUDED.status, updated_at = now()`,
          [t.name, t.language.split("_")[0], t.category.toLowerCase(), status],
        );
        n++;
      }
    });
    return { synced: n };
  }
}
