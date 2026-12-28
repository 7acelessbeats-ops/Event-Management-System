import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Database } from "./types.js";

export interface MigrationFile {
  name: string;
  sql: string;
}

/** Read `*.sql` files from each directory. Files are ordered globally by name (0001_, 0002_…). */
export async function loadMigrations(dirs: readonly string[]): Promise<MigrationFile[]> {
  const files: MigrationFile[] = [];
  for (const dir of dirs) {
    for (const f of (await readdir(dir)).filter((x) => x.endsWith(".sql"))) {
      files.push({ name: f, sql: await readFile(join(dir, f), "utf8") });
    }
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.name)) throw new Error(`Duplicate migration name ${f.name}`);
    seen.add(f.name);
  }
  return files;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Apply pending migrations in order. Refuses to run if an applied file was edited. */
export async function migrate(db: Database, files: readonly MigrationFile[]): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const { rows } = await db.query<{ name: string; checksum: string }>(
    "SELECT name, checksum FROM schema_migrations",
  );
  const applied = new Map(rows.map((r) => [r.name, r.checksum]));
  const done: string[] = [];
  for (const f of files) {
    const sum = sha(f.sql);
    const prev = applied.get(f.name);
    if (prev) {
      if (prev !== sum) throw new Error(`Migration ${f.name} changed after it was applied`);
      continue;
    }
    await db.transaction(async (tx) => {
      // Multi-statement SQL without params is allowed by both pg and PGlite.
      await tx.query(f.sql);
      await tx.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [
        f.name,
        sum,
      ]);
    });
    done.push(f.name);
  }
  return done;
}
