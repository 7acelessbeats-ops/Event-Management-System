import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { loadMigrations, migrate } from "./migrate.js";
import { MIGRATION_DIRS } from "./paths.js";
import { PgDatabase } from "./pg.js";
import type { Database, Queryable } from "./types.js";

/** In-process Postgres 16 (PGlite) for tests. Real SQL, real RLS, no Docker. */
export class PgliteDatabase implements Database {
  constructor(readonly pg: PGlite) {}

  async query<R>(text: string, params?: readonly unknown[]) {
    const r = await this.pg.query<R>(text, params as unknown[] | undefined);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  }

  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }

  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (t) => {
      const tx: Queryable = {
        query: async <R>(text: string, params?: readonly unknown[]) => {
          // PGlite's parameterless query() runs one statement; exec() runs many.
          if (!params || params.length === 0) {
            const res = await t.exec(text);
            const last = res[res.length - 1];
            return { rows: (last?.rows ?? []) as R[], rowCount: last?.affectedRows ?? 0 };
          }
          const r = await t.query<R>(text, params as unknown[]);
          return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
        },
      };
      return fn(tx);
    });
  }

  close(): Promise<void> {
    return this.pg.close();
  }
}

/** Fresh database with every migration applied. */
export async function createTestDatabase(): Promise<PgliteDatabase> {
  const db = new PgliteDatabase(new PGlite({ extensions: { btree_gist } }));
  await migrate(db, await loadMigrations(MIGRATION_DIRS));
  return db;
}

/** Role tests and the API should act as, so RLS applies. */
export const TEST_APP_ROLE = "ep_app";

/**
 * Real Postgres for tests that need true parallel connections (race tests in CI).
 * Wipes the `public` schema, so it refuses any database whose name lacks "test".
 */
export async function createPgTestDatabase(url: string, poolSize = 30): Promise<PgDatabase> {
  const name = new URL(url).pathname.replace(/^\//, "");
  if (!/test/i.test(name))
    throw new Error(`Refusing to reset database "${name}": its name must contain "test"`);
  const db = PgDatabase.fromUrl(url, poolSize);
  await db.exec("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await migrate(db, await loadMigrations(MIGRATION_DIRS));
  return db;
}
