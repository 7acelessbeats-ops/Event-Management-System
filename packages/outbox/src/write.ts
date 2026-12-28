import { randomUUID } from "node:crypto";
import type { SqlClient } from "./types.js";

export interface NewOutboxEvent {
  type: string;
  aggregate: string;
  aggregateId: string;
  tenantId?: string | null;
  correlationId?: string | null;
  payload: Record<string, unknown>;
  eventId?: string;
}

const TYPE_RE = /^[a-z_]+\.[a-z_]+$/;

/**
 * Append an event to the outbox. MUST be called with the same client/transaction
 * that writes the state change, so both commit or neither does.
 */
export async function writeOutbox(client: SqlClient, ev: NewOutboxEvent): Promise<string> {
  if (!TYPE_RE.test(ev.type)) throw new Error(`Invalid event type '${ev.type}' (want 'noun.verb')`);
  const eventId = ev.eventId ?? randomUUID();
  await client.query(
    `INSERT INTO outbox (event_id, type, aggregate, aggregate_id, tenant_id, correlation_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      eventId,
      ev.type,
      ev.aggregate,
      ev.aggregateId,
      ev.tenantId ?? null,
      ev.correlationId ?? null,
      JSON.stringify(ev.payload),
    ],
  );
  return eventId;
}
