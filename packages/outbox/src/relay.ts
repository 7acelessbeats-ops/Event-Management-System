import type { EventEnvelope } from "@ep/shared";
import type { OutboxStore } from "./store.js";
import type { OutboxRecord, Publisher } from "./types.js";

export interface RelayOptions {
  batchSize?: number;
  /** Idle wait between polls when the outbox is empty. */
  idleMs?: number;
  subjectPrefix?: string;
  onError?: (err: unknown, record?: OutboxRecord) => void;
}

export function toEnvelope(r: OutboxRecord): EventEnvelope {
  return {
    id: r.eventId,
    type: r.type,
    aggregate: r.aggregate,
    aggregateId: r.aggregateId,
    tenantId: r.tenantId,
    occurredAt: r.createdAt.toISOString(),
    ...(r.correlationId ? { correlationId: r.correlationId } : {}),
    payload: r.payload,
  };
}

const encoder = new TextEncoder();

/**
 * Publishes outbox rows in id order. Stops a batch at the first failure so
 * order is kept; rows already sent are marked. Delivery is at-least-once;
 * consumers de-duplicate by event id (Req 7.2.2).
 */
export class OutboxRelay {
  private running = false;
  private readonly batchSize: number;
  private readonly idleMs: number;
  private readonly prefix: string;

  constructor(
    private readonly store: OutboxStore,
    private readonly publisher: Publisher,
    private readonly opts: RelayOptions = {},
  ) {
    this.batchSize = opts.batchSize ?? 100;
    this.idleMs = opts.idleMs ?? 200;
    this.prefix = opts.subjectPrefix ?? "evt";
  }

  subjectFor(r: OutboxRecord): string {
    return `${this.prefix}.${r.type}`;
  }

  /** One poll. Returns how many rows were published. */
  async runOnce(): Promise<number> {
    const out = await this.store.withBatch(this.batchSize, async (rows) => {
      const published: bigint[] = [];
      for (const r of rows) {
        try {
          const data = encoder.encode(JSON.stringify(toEnvelope(r)));
          await this.publisher.publish(this.subjectFor(r), data, r.eventId);
          published.push(r.id);
        } catch (err) {
          this.opts.onError?.(err, r);
          return { published, failed: { id: r.id, error: String(err) } };
        }
      }
      return { published };
    });
    return out.published.length;
  }

  async start(): Promise<void> {
    this.running = true;
    while (this.running) {
      let n = 0;
      try {
        n = await this.runOnce();
      } catch (err) {
        this.opts.onError?.(err);
      }
      if (n < this.batchSize) await new Promise((r) => setTimeout(r, this.idleMs));
    }
  }

  stop(): void {
    this.running = false;
  }
}
