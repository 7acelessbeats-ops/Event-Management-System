/** Minimal SQL client shape (compatible with `pg` PoolClient). */
export interface SqlClient {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

/** Runs a callback inside one database transaction. */
export interface TxRunner {
  transaction<T>(fn: (client: SqlClient) => Promise<T>): Promise<T>;
}

/** Bus publisher. `msgId` lets JetStream drop duplicates (Nats-Msg-Id header). */
export interface Publisher {
  publish(subject: string, data: Uint8Array, msgId: string): Promise<void>;
}

export interface OutboxRecord {
  id: bigint;
  eventId: string;
  type: string;
  aggregate: string;
  aggregateId: string;
  tenantId: string | null;
  correlationId: string | null;
  payload: Record<string, unknown>;
  createdAt: Date;
}
