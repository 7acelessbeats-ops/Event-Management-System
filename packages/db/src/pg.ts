import pg from "pg";
import type { Database, Queryable } from "./types.js";

/** Production database backed by a `pg` pool. */
export class PgDatabase implements Database {
  constructor(private readonly pool: pg.Pool) {}

  static fromUrl(url: string, max = 20): PgDatabase {
    return new PgDatabase(new pg.Pool({ connectionString: url, max }));
  }

  async query<R>(text: string, params?: readonly unknown[]) {
    const r = await this.pool.query(text, params as unknown[] | undefined);
    return { rows: r.rows as R[], rowCount: r.rowCount };
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tx: Queryable = {
        query: async <R>(text: string, params?: readonly unknown[]) => {
          const r = await client.query(text, params as unknown[] | undefined);
          return { rows: r.rows as R[], rowCount: r.rowCount };
        },
      };
      const out = await fn(tx);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
