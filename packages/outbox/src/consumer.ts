import { EventEnvelope } from "@ep/shared";
import type { DedupeStore } from "./store.js";
import type { SqlClient } from "./types.js";

export type HandleResult = "processed" | "duplicate" | "invalid";

/**
 * Base for every bus consumer. Guarantees a handler's side effects in the
 * database run at most once per event id, even under redelivery.
 * Throwing from `handle` lets the bus redeliver (and later dead-letter).
 */
export abstract class IdempotentConsumer {
  abstract readonly name: string;

  constructor(private readonly dedupe: DedupeStore) {}

  protected abstract handle(event: EventEnvelope, tx: SqlClient): Promise<void>;

  async process(raw: Uint8Array | string): Promise<HandleResult> {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return "invalid";
    }
    const parsed = EventEnvelope.safeParse(json);
    if (!parsed.success) return "invalid";
    const ev = parsed.data;
    const res = await this.dedupe.once(this.name, ev.id, (tx) => this.handle(ev, tx));
    return res.status;
  }
}
