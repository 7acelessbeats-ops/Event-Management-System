import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bearer,
  createTenant,
  createTestApp,
  login,
  withMfa,
  type Session,
  type TestApp,
} from "./helpers.js";

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());

describe("auth (Req 1.1.3, 1.4.6)", () => {
  it("signs in with an email code and returns /v1/me", async () => {
    const s = await login(t, "Owner.One@Example.com");
    const me = await t.http().get("/v1/me").set(bearer(s)).expect(200);
    expect(me.body).toMatchObject({ email: "owner.one@example.com", memberships: [] });
  });

  it("rejects a wrong code, then locks after 5 wrong tries", async () => {
    const r = await t
      .http()
      .post("/v1/auth/otp/request")
      .send({ phone: "+27820000001" })
      .expect(202);
    const wrong = r.body.devCode === "000000" ? "111111" : "000000";
    const first = await t
      .http()
      .post("/v1/auth/otp/verify")
      .send({ challengeId: r.body.challengeId, code: wrong })
      .expect(401);
    expect(first.body.code).toBe("OTP_INVALID");
    expect(first.headers["content-type"]).toMatch(/application\/problem\+json/);
    for (let i = 0; i < 4; i++) {
      await t
        .http()
        .post("/v1/auth/otp/verify")
        .send({ challengeId: r.body.challengeId, code: wrong });
    }
    const locked = await t
      .http()
      .post("/v1/auth/otp/verify")
      .send({ challengeId: r.body.challengeId, code: r.body.devCode })
      .expect(429);
    expect(locked.body.code).toBe("OTP_LOCKED");
  });

  it("limits code requests per destination", async () => {
    for (let i = 0; i < 5; i++)
      await t.http().post("/v1/auth/otp/request").send({ email: "spam@example.com" }).expect(202);
    const r = await t
      .http()
      .post("/v1/auth/otp/request")
      .send({ email: "spam@example.com" })
      .expect(429);
    expect(r.body.code).toBe("OTP_LOCKED");
  });

  it("rotates refresh tokens and rejects reuse; logout kills the session", async () => {
    const s = await login(t, "rotate@example.com");
    const r = await t
      .http()
      .post("/v1/auth/refresh")
      .send({ refreshToken: s.refreshToken })
      .expect(200);
    await t.http().post("/v1/auth/refresh").send({ refreshToken: s.refreshToken }).expect(401);
    await t.http().post("/v1/auth/logout").set(bearer(r.body)).expect(204);
    await t.http().get("/v1/me").set(bearer(r.body)).expect(401);
  });

  it("rejects missing and forged tokens", async () => {
    await t.http().get("/v1/me").expect(401);
    await t.http().get("/v1/me").set({ Authorization: "Bearer abc.def.ghi" }).expect(401);
  });
});

describe("tenants and isolation (Req 1.1, 1.3)", () => {
  let alice: Session;
  let bob: Session;
  let alpha: { id: string };
  let bravo: { id: string };

  beforeAll(async () => {
    alice = await login(t, "alice@example.com");
    bob = await login(t, "bob@example.com");
    alpha = await createTenant(t, alice, "alpha-events");
    bravo = await createTenant(t, bob, "bravo-venues", "venue_owner");
  });

  it("new tenants start pending with 7 built-in roles", async () => {
    const cur = await t.http().get("/v1/tenant").set(bearer(alice)).expect(200);
    expect(cur.body).toMatchObject({
      id: alpha.id,
      verificationStatus: "pending",
      currency: "ZAR",
    });
    const roles = await t.http().get("/v1/roles").set(bearer(alice)).expect(200);
    expect(roles.body.filter((r: { builtin: boolean }) => r.builtin)).toHaveLength(7);
  });

  it("rejects reserved and taken slugs", async () => {
    const res = await t
      .http()
      .post("/v1/tenants")
      .set(bearer(bob))
      .send({
        type: "organizer",
        slug: "admin",
        displayName: "x y",
        country: "ZA",
        currency: "ZAR",
      })
      .expect(422);
    expect(res.body.reason).toBe("reserved");
    const taken = await t
      .http()
      .post("/v1/tenants")
      .set(bearer(bob))
      .send({
        type: "organizer",
        slug: "Alpha-Events",
        displayName: "x y",
        country: "ZA",
        currency: "ZAR",
      })
      .expect(409);
    expect(taken.body.code).toBe("SLUG_TAKEN");
  });

  it("returns 404 for another tenant's data (Req 1.1.4)", async () => {
    await t.http().get("/v1/tenant").set(bearer(alice)).set("X-Tenant-Id", bravo.id).expect(404);
    await t.http().get("/v1/roles").set(bearer(bob)).set("X-Tenant-Id", alpha.id).expect(404);
  });

  it("serves the public hub and needs MFA to change the slug, then redirects the old one", async () => {
    const hub = await t.http().get("/v1/public/hubs/alpha-events").expect(200);
    expect(hub.body).toMatchObject({ tenantId: alpha.id, slug: "alpha-events" });

    const noMfa = await t
      .http()
      .patch("/v1/tenant/slug")
      .set(bearer(alice))
      .send({ slug: "alpha-live" })
      .expect(403);
    expect(noMfa.body.code).toBe("MFA_REQUIRED");

    alice = await withMfa(t, alice);
    await t
      .http()
      .patch("/v1/tenant/slug")
      .set(bearer(alice))
      .send({ slug: "alpha-live" })
      .expect(200);
    const old = await t.http().get("/v1/public/hubs/alpha-events").expect(301);
    expect(old.headers.location).toBe("/v1/public/hubs/alpha-live");
    // Nobody else may take the retired slug.
    await t
      .http()
      .post("/v1/tenants")
      .set(bearer(bob))
      .send({
        type: "organizer",
        slug: "alpha-events",
        displayName: "x y",
        country: "ZA",
        currency: "ZAR",
      })
      .expect(409);
  });

  it("asks which tenant when a user has several", async () => {
    await createTenant(t, alice, "alpha-two");
    const r = await t.http().get("/v1/tenant").set(bearer(alice)).expect(400);
    expect(r.body.code).toBe("TENANT_REQUIRED");
    await t.http().get("/v1/tenant").set(bearer(alice)).set("X-Tenant-Id", alpha.id).expect(200);
  });
});

describe("sub-users and permissions (Req 1.4)", () => {
  let owner: Session;
  let tenantId: string;
  const roleId = async (key: string) => {
    const r = await t.http().get("/v1/roles").set(bearer(owner)).expect(200);
    return r.body.find((x: { name: string }) => x.name === key).id as string;
  };

  beforeAll(async () => {
    owner = await login(t, "carol@example.com");
    tenantId = (await createTenant(t, owner, "carol-concerts")).id;
  });

  it("invites a gate scanner who cannot manage roles, and the denial is audited", async () => {
    await t
      .http()
      .post("/v1/members")
      .set(bearer(owner))
      .send({ email: "scanner@example.com", roleId: await roleId("Gate Scanner") })
      .expect(201);
    expect(t.notifier.last("member_invited", "scanner@example.com")).toBeDefined();

    const scanner = await login(t, "scanner@example.com");
    const denied = await t.http().get("/v1/roles").set(bearer(scanner)).expect(403);
    expect(denied.body.code).toBe("FORBIDDEN");

    const { rows } = await t.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'permission.denied'",
      [tenantId],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it("blocks privilege escalation through custom roles", async () => {
    const mgr = await t
      .http()
      .post("/v1/roles")
      .set(bearer(owner))
      .send({
        name: "People Manager",
        permissions: ["tenant.members.manage", "tenant.roles.manage", "event.view"],
      })
      .expect(201);
    await t
      .http()
      .post("/v1/members")
      .set(bearer(owner))
      .send({ email: "pm@example.com", roleId: mgr.body.id })
      .expect(201);
    const pm = await login(t, "pm@example.com");

    const esc = await t
      .http()
      .post("/v1/roles")
      .set(bearer(pm))
      .send({ name: "Sneaky", permissions: ["payout.manage"] })
      .expect(403);
    expect(esc.body.missing).toEqual(["payout.manage"]);
    // Cannot hand out the Finance role either.
    await t
      .http()
      .post("/v1/members")
      .set(bearer(pm))
      .send({ email: "friend@example.com", roleId: await roleId("Finance") })
      .expect(403);
    // Built-in roles are fixed.
    await t
      .http()
      .put(`/v1/roles/${await roleId("Gate Scanner")}/permissions`)
      .set(bearer(owner))
      .send({ permissions: ["scan.perform", "order.view"] })
      .expect(403);
  });

  it("rejects unknown permission codes", async () => {
    const r = await t
      .http()
      .post("/v1/roles")
      .set(bearer(owner))
      .send({ name: "Bad", permissions: ["god.mode"] })
      .expect(422);
    expect(r.body.code).toBe("VALIDATION_FAILED");
  });

  it("removing a member cuts access on the very next request (Req 1.4.7)", async () => {
    const inv = await t
      .http()
      .post("/v1/members")
      .set(bearer(owner))
      .send({ email: "temp@example.com", roleId: await roleId("Event Manager") })
      .expect(201);
    const temp = await login(t, "temp@example.com");
    await t.http().get("/v1/tenant").set(bearer(temp)).expect(200);
    await t.http().delete(`/v1/members/${inv.body.id}`).set(bearer(owner)).expect(204);
    const after = await t
      .http()
      .get("/v1/tenant")
      .set(bearer(temp))
      .set("X-Tenant-Id", tenantId)
      .expect(404);
    expect(after.body.code).toBe("NOT_FOUND");
  });

  it("keeps at least one owner", async () => {
    const members = await t.http().get("/v1/members").set(bearer(owner)).expect(200);
    const me = members.body.find((m: { userId: string }) => m.userId === owner.userId);
    const r = await t.http().delete(`/v1/members/${me.id}`).set(bearer(owner)).expect(409);
    expect(r.body.code).toBe("CONFLICT");
  });
});

describe("platform admin: verification and impersonation (Req 1.1.5, 1.2.3–1.2.5)", () => {
  let admin: Session;
  let owner: Session;
  let tenantId: string;

  beforeAll(async () => {
    owner = await login(t, "dave@example.com");
    tenantId = (await createTenant(t, owner, "dave-dance")).id;
    const pre = await login(t, "root@platform.com");
    await t.db.query("UPDATE users SET is_platform_admin = true WHERE id = $1", [pre.userId]);
    admin = await withMfa(t, await login(t, "root@platform.com"));
  });

  it("non-admins and admins without MFA are refused", async () => {
    await t.http().get("/v1/admin/verifications").set(bearer(owner)).expect(403);
    const plain = await login(t, "root@platform.com");
    const r = await t.http().get("/v1/admin/verifications").set(bearer(plain)).expect(403);
    expect(r.body.code).toBe("MFA_REQUIRED");
  });

  it("tenant submits documents, admin approves, owner is told", async () => {
    owner = await withMfa(t, owner);
    const sub = await t
      .http()
      .post("/v1/verification")
      .set(bearer(owner))
      .send({ documents: [{ kind: "company_registration", fileKey: "kyc/dave/cipc.pdf" }] })
      .expect(201);
    const q = await t.http().get("/v1/admin/verifications").set(bearer(admin)).expect(200);
    expect(q.body.map((x: { id: string }) => x.id)).toContain(sub.body.id);

    await t
      .http()
      .post(`/v1/admin/verifications/${sub.body.id}/decision`)
      .set(bearer(admin))
      .send({ decision: "approve", reason: "Documents match CIPC" })
      .expect(201);
    const cur = await t.http().get("/v1/tenant").set(bearer(owner)).expect(200);
    expect(cur.body.verificationStatus).toBe("approved");
    expect(t.notifier.last("verification_decided", "dave@example.com")?.data.status).toBe(
      "approved",
    );
    const ev = await t.db.query(
      "SELECT 1 FROM outbox WHERE type = 'tenant.verification_decided' AND tenant_id = $1",
      [tenantId],
    );
    expect(ev.rows).toHaveLength(1);
  });

  it("impersonation needs a reason, is limited to one tenant, is fully audited and can end", async () => {
    await t
      .http()
      .post("/v1/admin/impersonations")
      .set(bearer(admin))
      .send({ tenantId, reason: "help" })
      .expect(422);
    const imp = await t
      .http()
      .post("/v1/admin/impersonations")
      .set(bearer(admin))
      .send({ tenantId, reason: "Ticket #4411: owner cannot see roles", minutes: 30 })
      .expect(201);
    const as = { accessToken: imp.body.accessToken };

    const roles = await t.http().get("/v1/roles").set(bearer(as)).expect(200);
    expect(roles.body.length).toBeGreaterThan(0);
    // Impersonating admins do not get admin powers or other tenants.
    await t.http().get("/v1/admin/verifications").set(bearer(as)).expect(403);
    const other = (await createTenant(t, owner, "dave-two")).id;
    await t.http().get("/v1/tenant").set(bearer(as)).set("X-Tenant-Id", other).expect(403);

    const { rows } = await t.db.query<{ action: string }>(
      "SELECT action FROM audit_log WHERE impersonation_id = $1 ORDER BY id",
      [imp.body.impersonationId],
    );
    expect(rows.map((r) => r.action)).toContain("impersonation.request");

    await t
      .http()
      .delete(`/v1/admin/impersonations/${imp.body.impersonationId}`)
      .set(bearer(admin))
      .expect(204);
    await t.http().get("/v1/roles").set(bearer(as)).expect(401);
  });
});
