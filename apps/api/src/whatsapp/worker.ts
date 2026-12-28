import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { createLogger } from "@ep/observability";
import { CONFIG } from "../tokens.js";
import type { AppConfig } from "../config.js";
import { DbService } from "../common/db.service.js";
import { WaIngress } from "./ingress.service.js";
import { WaSender } from "./sender.service.js";

const log = createLogger({ service: "whatsapp" });

/** Background loops for WhatsApp: inbound queue, outbound queue, reminders, delivery watchdog. Off in tests. */
@Injectable()
export class WaWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timers: NodeJS.Timeout[] = [];
  private busy = new Set<string>();

  constructor(
    @Inject(WaIngress) private readonly ingress: WaIngress,
    @Inject(WaSender) private readonly sender: WaSender,
    @Inject(DbService) private readonly dbs: DbService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap() {
    await this.ingress.seedTemplates();
    if (this.config.env === "test") return;
    this.every("inbound", 500, () => this.ingress.drain());
    this.every("outbound", 500, () => this.sender.flush());
    this.every("reminders", 30_000, () => this.holdReminders());
    this.every("stale", 60_000, () => this.sender.checkStaleDeliveries());
  }

  onApplicationShutdown() {
    this.timers.forEach(clearInterval);
  }

  private every(name: string, ms: number, fn: () => Promise<unknown>) {
    const t = setInterval(async () => {
      if (this.busy.has(name)) return;
      this.busy.add(name);
      try {
        await fn();
      } catch (err) {
        log.error({ err, loop: name }, "whatsapp loop failed");
      } finally {
        this.busy.delete(name);
      }
    }, ms);
    t.unref();
    this.timers.push(t);
  }

  /** One nudge when a WhatsApp hold has 2 minutes left and is unpaid (Req 4.2.8). */
  async holdReminders(): Promise<number> {
    const due = (
      await this.dbs.anonymous((tx) =>
        tx.query<{ hold_id: string; tenant_id: string; phone_e164: string }>(
          "SELECT * FROM wa_holds_due_reminder()",
        ),
      )
    ).rows;
    for (const h of due) {
      const claimed = await this.dbs.run({ tenantId: h.tenant_id }, (tx) =>
        tx.query(
          "UPDATE holds SET reminded_at = now() WHERE id = $1 AND reminded_at IS NULL RETURNING id",
          [h.hold_id],
        ),
      );
      if (!claimed.rows[0]) continue;
      // Free-form inside the 24h window only; no template so nothing is sent if it closed.
      await this.sender.enqueue(
        h.phone_e164,
        {
          type: "text",
          text: {
            body: "⏳ 2 minutes left to pay for your tickets. Tap the Pay button above to finish.",
          },
        },
        { purpose: "hold_reminder" },
      );
    }
    return due.length;
  }
}
