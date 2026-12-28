import type { OutboxRecord, SqlClient, TxRunner } from "./types.js";

/** Storage port for the relay. Postgres in production, in-memory in unit tests. */
export interface OutboxStore {
  /**
   * Claim up to `limit` unpublished rows, run `fn` on them, and persist the
   * outcome atomically. Rows locked by another relay are skipped.
   */
  withBatch(
    limit: number,
    fn: (rows: OutboxRecord[]) => Promise<BatchOutcome>,
  ): Promise<BatchOutcome>;
}

export interface BatchOutcome {
  published: bigint[];
  failed?: { id: bigint; error: string };
}

export interface DedupeStore {
  /** Inside one transaction: claim (consumer,eventId); run fn only if newly claimed. */
  once<T>(
    consumer: string,
    eventId: string,
    fn: (client: SqlClient) => Promise<T>,
  ): Promise<{ status: "processed"; result: T } | { status: "duplicate" }>;
}

interface OutboxRow {
  id: string;
  event_id: string;
  type: string;
  aggregate: string;
  aggregate_id: string;
  tenant_id: string | null;
  correlation_id: string | null;
  payload: Record<string, unknown>;
  created_at: Date;
}

export class PgOutboxStore implements OutboxStore {
  constructor(private readonly db: TxRunner) {}

  withBatch(
    limit: number,
    fn: (rows: OutboxRecord[]) => Promise<BatchOutcome>,
  ): Promise<BatchOutcome> {
    return this.db.transaction(async (c) => {
      const { rows } = await c.query<OutboxRow>(
        `SELECT id, event_id, type, aggregate, aggregate_id, tenant_id, correlation_id, payload, created_at
           FROM outbox
          WHERE published_at IS NULL
          ORDER BY id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      const out = await fn(
        rows.map((r) => ({
          id: BigInt(r.id),
          eventId: r.event_id,
          type: r.type,
          aggregate: r.aggregate,
          aggregateId: r.aggregate_id,
          tenantId: r.tenant_id,
          correlationId: r.correlation_id,
          payload: r.payload,
          createdAt: r.created_at,
        })),
      );
      if (out.published.length > 0) {
        await c.query(
          `UPDATE outbox SET published_at = now(), attempts = attempts + 1 WHERE id = ANY($1::bigint[])`,
          [out.published.map(String)],
        );
      }
      if (out.failed) {
        await c.query(`UPDATE outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1`, [
          String(out.failed.id),
          out.failed.error.slice(0, 2000),
        ]);
      }
      return out;
    });
  }
}

export class PgDedupeStore implements DedupeStore {
  constructor(private readonly db: TxRunner) {}

  once<T>(consumer: string, eventId: string, fn: (client: SqlClient) => Promise<T>) {
    return this.db.transaction(async (c) => {
      const res = await c.query(
        `INSERT INTO processed_events (consumer, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [consumer, eventId],
      );
      if (!res.rowCount) return { status: "duplicate" as const };
      // If fn throws, the transaction rolls back and the claim is undone, so a retry runs again.
      const result = await fn(c);
      return { status: "processed" as const, result };
    });
  }
}
