import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setTenant, withDbContext } from "../src/index.js";
import { createTestDatabase, TEST_APP_ROLE, type PgliteDatabase } from "../src/testing.js";

/** Tables that have tenant_id but are deliberately not tenant-filtered. Keep this list short. */
const RLS_EXEMPT = new Set(["outbox"]);

let db: PgliteDatabase;
const opts = { appRole: TEST_APP_ROLE };

async function makeUser(email: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO users (email) VALUES ($1) RETURNING id",
    [email],
  );
  return rows[0]!.id;
}

async function makeTenant(userId: string, slug: string): Promise<string> {
  const id = randomUUID();
  await withDbContext(
    db,
    { userId, tenantId: id },
    async (tx) => {
      await tx.query(
        `INSERT INTO tenants (id, type, slug, display_name, country, default_currency, created_by)
         VALUES ($1, 'organizer', $2, $2, 'ZA', 'ZAR', $3)`,
        [id, slug, userId],
      );
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO roles (tenant_id, name, builtin_key) VALUES ($1, 'Owner', 'owner') RETURNING id",
        [id],
      );
      await tx.query("INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1, $2, $3)", [
        id,
        userId,
        rows[0]!.id,
      ]);
    },
    opts,
  );
  return id;
}

let alice: string, bob: string, tA: string, tB: string;

beforeAll(async () => {
  db = await createTestDatabase();
  alice = await makeUser("alice@example.com");
  bob = await makeUser("bob@example.com");
  tA = await makeTenant(alice, "alpha-events");
  tB = await makeTenant(bob, "bravo-venues");
}, 60_000);

afterAll(() => db.close());

describe("RLS coverage (fails CI if a tenant table lacks RLS — Req 1.1.2)", () => {
  it("every table with tenant_id has row level security enabled", async () => {
    const { rows } = await db.query<{ table_name: string; rls: boolean }>(
      `SELECT c.relname AS table_name, c.relrowsecurity AS rls
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
        WHERE n.nspname = 'public' AND c.relkind = 'r'`,
    );
    expect(rows.length).toBeGreaterThan(3);
    const missing = rows
      .filter((r) => !r.rls && !RLS_EXEMPT.has(r.table_name))
      .map((r) => r.table_name);
    expect(missing).toEqual([]);
  });

  it("the app role cannot bypass RLS", async () => {
    const { rows } = await db.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1",
      [TEST_APP_ROLE],
    );
    expect(rows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });
});

describe("tenant isolation", () => {
  it("a tenant only sees its own rows", async () => {
    const roles = await withDbContext(
      db,
      { userId: alice, tenantId: tA },
      async (tx) => (await tx.query<{ tenant_id: string }>("SELECT tenant_id FROM roles")).rows,
      opts,
    );
    expect(roles.length).toBeGreaterThan(0);
    expect(roles.every((r) => r.tenant_id === tA)).toBe(true);
  });

  it("cannot read another tenant even by id (Req 1.1.4)", async () => {
    const rows = await withDbContext(
      db,
      { userId: alice, tenantId: tA },
      async (tx) => (await tx.query("SELECT id FROM tenants WHERE id = $1", [tB])).rows,
      opts,
    );
    expect(rows).toEqual([]);
  });

  it("cannot write into another tenant", async () => {
    await expect(
      withDbContext(
        db,
        { userId: alice, tenantId: tA },
        (tx) => tx.query("INSERT INTO roles (tenant_id, name) VALUES ($1, 'Sneaky')", [tB]),
        opts,
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("no context means no tenant rows", async () => {
    const rows = await withDbContext(
      db,
      {},
      async (tx) => (await tx.query("SELECT id FROM memberships")).rows,
      opts,
    );
    expect(rows).toEqual([]);
  });

  it("users see their own memberships across tenants (Req 1.1.6)", async () => {
    // Bob joins Alpha as a second tenant.
    await withDbContext(
      db,
      { userId: alice, tenantId: tA },
      async (tx) => {
        const { rows } = await tx.query<{ id: string }>(
          "INSERT INTO roles (tenant_id, name) VALUES ($1, 'Scanner') RETURNING id",
          [tA],
        );
        await tx.query(
          "INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1, $2, $3)",
          [tA, bob, rows[0]!.id],
        );
      },
      opts,
    );
    const mine = await withDbContext(
      db,
      { userId: bob },
      async (tx) =>
        (await tx.query<{ tenant_id: string }>("SELECT tenant_id FROM memberships")).rows,
      opts,
    );
    expect(new Set(mine.map((m) => m.tenant_id))).toEqual(new Set([tA, tB]));
    const tenants = await withDbContext(
      db,
      { userId: bob },
      async (tx) => (await tx.query("SELECT id FROM tenants")).rows,
      opts,
    );
    expect(tenants).toHaveLength(2);
  });

  it("platform admin sees all tenants", async () => {
    const rows = await withDbContext(
      db,
      { userId: alice, platformAdmin: true },
      async (tx) => (await tx.query("SELECT id FROM tenants")).rows,
      opts,
    );
    expect(rows.length).toBe(2);
  });

  it("audit log is append-only for the app", async () => {
    await withDbContext(
      db,
      { userId: alice, tenantId: tA },
      (tx) => tx.query("INSERT INTO audit_log (tenant_id, action) VALUES ($1, 'test')", [tA]),
      opts,
    );
    await expect(
      withDbContext(
        db,
        { userId: alice, tenantId: tA },
        (tx) => tx.query("DELETE FROM audit_log"),
        opts,
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("slugs", () => {
  it("is case-insensitive unique and resolves old slugs as redirects (Req 1.3.2, 1.3.3)", async () => {
    await expect(makeTenant(bob, "ALPHA-EVENTS".toLowerCase())).rejects.toThrow(
      /unique|duplicate/i,
    );
    await withDbContext(
      db,
      { userId: alice, tenantId: tA },
      async (tx) => {
        await tx.query(
          "INSERT INTO tenant_slug_history (tenant_id, old_slug) VALUES ($1, 'alpha-events')",
          [tA],
        );
        await tx.query("UPDATE tenants SET slug = 'alpha-live' WHERE id = $1", [tA]);
      },
      opts,
    );
    const r = await withDbContext(
      db,
      {},
      async (tx) =>
        (
          await tx.query<{ tenant_id: string; current_slug: string; is_redirect: boolean }>(
            "SELECT * FROM resolve_tenant_slug($1)",
            ["Alpha-Events"],
          )
        ).rows,
      opts,
    );
    expect(r[0]).toMatchObject({ tenant_id: tA, current_slug: "alpha-live", is_redirect: true });
    const free = await withDbContext(
      db,
      {},
      async (tx) =>
        (await tx.query<{ ok: boolean }>("SELECT slug_is_available($1) AS ok", ["alpha-events"]))
          .rows[0],
      opts,
    );
    expect(free?.ok).toBe(false);
  });

  it("setTenant switches context inside a transaction", async () => {
    const seen = await withDbContext(
      db,
      { userId: alice },
      async (tx) => {
        await setTenant(tx, tA);
        return (await tx.query("SELECT id FROM roles")).rows.length;
      },
      opts,
    );
    expect(seen).toBeGreaterThan(0);
  });
});
