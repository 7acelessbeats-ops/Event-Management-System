/** Shape shared by `pg` clients, PGlite and the outbox package. */
export interface Queryable {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface Database extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** Run multi-statement SQL with no parameters (migrations). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** Who is acting. Bound per transaction into Postgres settings read by RLS policies. */
export interface DbContext {
  tenantId?: string | null;
  userId?: string | null;
  platformAdmin?: boolean;
}
