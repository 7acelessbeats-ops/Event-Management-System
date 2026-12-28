import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addElements, emptyLayout, generateSection, generateTableGrid } from "@ep/layout";
import {
  bearer,
  createTenant,
  createTestApp,
  login,
  type Session,
  type TestApp,
} from "./helpers.js";

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());

describe("password sign-in (Req 1.1.3)", () => {
  it("sets a password, signs in with it, and enforces the policy", async () => {
    const s = await login(t, "pw.user@example.com");
    const weak = await t
      .http()
      .post("/v1/auth/password")
      .set(bearer(s))
      .send({ password: "short" })
      .expect(422);
    expect(weak.body.reason).toBe("too_short");
    const common = await t
      .http()
      .post("/v1/auth/password")
      .set(bearer(s))
      .send({ password: "password123" })
      .expect(422);
    expect(common.body.reason).toBe("too_common");
    await t
      .http()
      .post("/v1/auth/password")
      .set(bearer(s))
      .send({ password: "Kirstenbosch-sunset-2027" })
      .expect(204);

    const ok = await t
      .http()
      .post("/v1/auth/password/login")
      .send({ email: "PW.User@example.com", password: "Kirstenbosch-sunset-2027" })
      .expect(200);
    expect(ok.body.userId).toBe(s.userId);

    // Changing needs the current password.
    await t
      .http()
      .post("/v1/auth/password")
      .set(bearer(ok.body))
      .send({ password: "Another-long-phrase-99" })
      .expect(403);
    await t
      .http()
      .post("/v1/auth/password")
      .set(bearer(ok.body))
      .send({ password: "Another-long-phrase-99", currentPassword: "Kirstenbosch-sunset-2027" })
      .expect(204);
    // Other sessions were signed out by the change.
    await t.http().get("/v1/me").set(bearer(s)).expect(401);
    await t.http().get("/v1/me").set(bearer(ok.body)).expect(200);
  });

  it("gives the same answer for unknown users and locks after 5 wrong tries", async () => {
    const unknown = await t
      .http()
      .post("/v1/auth/password/login")
      .send({ email: "nobody@example.com", password: "whatever-123456" })
      .expect(401);
    expect(unknown.body.code).toBe("OTP_INVALID");
    const s = await login(t, "lock.me@example.com");
    await t
      .http()
      .post("/v1/auth/password")
      .set(bearer(s))
      .send({ password: "Durban-beach-front-1" })
      .expect(204);
    for (let i = 0; i < 4; i++) {
      await t
        .http()
        .post("/v1/auth/password/login")
        .send({ email: "lock.me@example.com", password: "wrong-wrong-wrong" })
        .expect(401);
    }
    await t
      .http()
      .post("/v1/auth/password/login")
      .send({ email: "lock.me@example.com", password: "wrong-wrong-wrong" })
      .expect(429);
    // Even the right password waits out the lock.
    await t
      .http()
      .post("/v1/auth/password/login")
      .send({ email: "lock.me@example.com", password: "Durban-beach-front-1" })
      .expect(429);
  });
});

describe("venues, spaces and layouts (Req 1.5, 2.1)", () => {
  let vera: Session;
  let olu: Session;
  let venueId: string;
  let hallId: string;
  let layoutId: string;

  beforeAll(async () => {
    vera = await login(t, "vera@venues.co.za");
    await createTenant(t, vera, "vera-venues", "venue_owner");
    olu = await login(t, "olu@promo.co.za");
    await createTenant(t, olu, "olu-promotions");
  });

  it("builds a venue with nested spaces and amenities", async () => {
    const v = await t
      .http()
      .post("/v1/venues")
      .set(bearer(vera))
      .send({
        name: "Harbour Arena",
        address: { line1: "1 Dock Rd", city: "Cape Town", country: "ZA" },
      })
      .expect(201);
    venueId = v.body.id;
    const hall = await t
      .http()
      .post(`/v1/venues/${venueId}/spaces`)
      .set(bearer(vera))
      .send({
        name: "Main Hall",
        capacities: { standing: 5000, theatre: 3200 },
        setupBufferMin: 240,
        strikeBufferMin: 120,
      })
      .expect(201);
    hallId = hall.body.id;
    const room = await t
      .http()
      .post(`/v1/venues/${venueId}/spaces`)
      .set(bearer(vera))
      .send({ name: "VIP Lounge", parentSpaceId: hallId })
      .expect(201);
    expect(room.body.depth).toBe(1);
    await t
      .http()
      .post(`/v1/venues/${venueId}/spaces`)
      .set(bearer(vera))
      .send({ name: "VIP Lounge", parentSpaceId: hallId })
      .expect(409);

    const tag = await t
      .http()
      .post("/v1/amenity-tags")
      .set(bearer(vera))
      .send({ name: "PA system", unit: "day", defaultPriceMinor: 250000 })
      .expect(201);
    await t
      .http()
      .put(`/v1/spaces/${hallId}/amenities`)
      .set(bearer(vera))
      .send([{ amenityTagId: tag.body.id, quantity: 2 }])
      .expect(200);

    const detail = await t.http().get(`/v1/venues/${venueId}`).set(bearer(vera)).expect(200);
    expect(detail.body.spaces[0]).toMatchObject({
      name: "Main Hall",
      setupBufferMin: 240,
      strikeBufferMin: 120,
    });
    expect(detail.body.spaces[0].children[0].name).toBe("VIP Lounge");
  });

  it("saves immutable layout versions and rejects duplicate seats with ids", async () => {
    const l = await t
      .http()
      .post(`/v1/spaces/${hallId}/layouts`)
      .set(bearer(vera))
      .send({ name: "Concert — seated + floor" })
      .expect(201);
    layoutId = l.body.id;
    const doc = addElements(emptyLayout(), [
      generateSection({ label: "101", x: 0, y: 0, rows: 10, seatsPerRow: 20 }),
      ...generateTableGrid({ count: 4, perRow: 2, seats: 10, x: 2000, y: 0 }),
      {
        id: "floor",
        type: "ga_zone",
        label: "Floor",
        x: 0,
        y: 1200,
        rotation: 0,
        points: [
          [0, 0],
          [800, 0],
          [800, 400],
          [0, 400],
        ],
        capacity: 1500,
      },
    ]);
    const v1 = await t
      .http()
      .post(`/v1/layouts/${layoutId}/versions`)
      .set(bearer(vera))
      .send({ doc })
      .expect(201);
    expect(v1.body).toMatchObject({
      version: 1,
      stats: { seats: 240, gaCapacity: 1500, totalCapacity: 1740 },
    });

    const bad = structuredClone(doc);
    const sec = bad.elements[0]!;
    if (sec.type !== "section") throw new Error("setup");
    sec.rows[0]!.seats[1]!.label = sec.rows[0]!.seats[0]!.label;
    const r = await t
      .http()
      .post(`/v1/layouts/${layoutId}/versions`)
      .set(bearer(vera))
      .send({ doc: bad })
      .expect(422);
    expect(r.body.issues[0]).toMatchObject({ code: "DUPLICATE_LABEL" });
    expect(r.body.issues[0].ids).toHaveLength(2);

    const v2 = await t
      .http()
      .post(`/v1/layouts/${layoutId}/versions`)
      .set(bearer(vera))
      .send({ doc })
      .expect(201);
    expect(v2.body.version).toBe(2);
    const latest = await t
      .http()
      .get(`/v1/layouts/${layoutId}/versions/latest`)
      .set(bearer(vera))
      .expect(200);
    expect(latest.body.version).toBe(2);
    expect(
      latest.body.accessible.find((a: { kind: string }) => a.kind === "standing").capacity,
    ).toBe(1500);

    const c = await t
      .http()
      .post(`/v1/layouts/${layoutId}/clone`)
      .set(bearer(vera))
      .send({ name: "Gala variant" })
      .expect(201);
    expect(c.body).toMatchObject({ clonedFrom: layoutId, latestVersion: 1 });
  });

  it("keeps unpublished venues private, then lists them once published", async () => {
    await t.http().get(`/v1/layouts/${layoutId}/versions/latest`).set(bearer(olu)).expect(404);
    expect((await t.http().get("/v1/public/venues?city=cape town").expect(200)).body).toHaveLength(
      0,
    );
    await t
      .http()
      .patch(`/v1/venues/${venueId}`)
      .set(bearer(vera))
      .send({ published: true })
      .expect(200);
    const pub = await t.http().get("/v1/public/venues?city=Cape Town").expect(200);
    expect(pub.body.map((v: { name: string }) => v.name)).toEqual(["Harbour Arena"]);
    // An organizer can read a published venue's map (to map tiers later) but cannot change it.
    await t.http().get(`/v1/layouts/${layoutId}/versions/latest`).set(bearer(olu)).expect(200);
    await t
      .http()
      .patch(`/v1/venues/${venueId}`)
      .set(bearer(olu))
      .send({ name: "Mine now" })
      .expect(404);
  });

  describe("events and tickets (Req 3.1, 1.2.4, 4.1.1)", () => {
    let eventId: string;
    let gaId: string;
    let vipId: string;

    it("only organizers create events", async () => {
      await t
        .http()
        .post("/v1/events")
        .set(bearer(vera))
        .send({
          title: "Not allowed",
          sector: "music",
          startsAt: "2027-03-01T18:00:00+02:00",
          endsAt: "2027-03-01T23:00:00+02:00",
        })
        .expect(403);
    });

    it("creates an event at a published venue with tiers, windows, add-ons and a code", async () => {
      const e = await t
        .http()
        .post("/v1/events")
        .set(bearer(olu))
        .send({
          title: "Amapiano Under the Stars",
          description: "Three stages, fourteen DJs, sunset to sunrise.",
          sector: "music",
          startsAt: "2027-03-12T18:00:00+02:00",
          endsAt: "2027-03-13T04:00:00+02:00",
          venueId,
          spaceId: hallId,
        })
        .expect(201);
      eventId = e.body.id;
      expect(e.body.slug).toBe("amapiano-under-the-stars");

      const ga = await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({
          name: "General",
          kind: "ga",
          capacity: 1500,
          maxPerOrder: 6,
          windows: [
            {
              label: "Early bird",
              priceMinor: 30000,
              endsAt: "2026-12-01T00:00:00Z",
              qtyThreshold: 300,
              priority: 0,
            },
            { label: "Standard", priceMinor: 45000, priority: 1 },
          ],
        })
        .expect(201);
      gaId = ga.body.id;
      const noCap = await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({ name: "Broken", kind: "ga", windows: [{ label: "x", priceMinor: 100 }] })
        .expect(422);
      expect(noCap.body.field).toBe("capacity");

      const vip = await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({
          name: "VIP",
          kind: "ga",
          capacity: 200,
          feeMode: "absorb",
          rules: { accessCodeRequired: true },
          windows: [{ label: "VIP", priceMinor: 120000 }],
        })
        .expect(201);
      vipId = vip.body.id;
      await t
        .http()
        .post(`/v1/events/${eventId}/add-ons`)
        .set(bearer(olu))
        .send({ name: "Parking", kind: "parking", priceMinor: 8000, stock: 400 })
        .expect(201);
      const code = await t
        .http()
        .post(`/v1/events/${eventId}/access-codes`)
        .set(bearer(olu))
        .send({ code: "STARS-VIP", label: "Sponsor list", unlocks: [vipId], maxUses: 50 })
        .expect(201);
      expect(JSON.stringify(code.body)).not.toContain("STARS-VIP");
    });

    it("blocks publishing paid tickets until the organizer is verified (Req 1.2.4)", async () => {
      const r = await t.http().post(`/v1/events/${eventId}/publish`).set(bearer(olu)).expect(422);
      expect(r.body.problems).toContain(
        "Your account must be verified before selling paid tickets",
      );
      await t.http().get(`/v1/public/events/${eventId}`).expect(404);
      await t.db.query(
        "UPDATE tenants SET verification_status = 'approved' WHERE slug = 'olu-promotions'",
      );
      await t.http().post(`/v1/events/${eventId}/publish`).set(bearer(olu)).expect(200);
      const ob = await t.db.query(
        "SELECT 1 FROM outbox WHERE type = 'event.published' AND aggregate_id = $1",
        [eventId],
      );
      expect(ob.rows).toHaveLength(1);
    });

    it("is found by keyword, city and sector, with a from-price", async () => {
      const hit = await t
        .http()
        .get("/v1/public/events")
        .query({ q: "amapiano", city: "cape town" })
        .expect(200);
      expect(hit.body.items).toHaveLength(1);
      expect(hit.body.items[0]).toMatchObject({
        title: "Amapiano Under the Stars",
        organizer: { slug: "olu-promotions" },
      });
      expect(hit.body.items[0].fromPriceMinor).toBeGreaterThan(0);
      expect(
        (await t.http().get("/v1/public/events").query({ q: "rugby" }).expect(200)).body.items,
      ).toHaveLength(0);
      expect(
        (await t.http().get("/v1/public/events").query({ sector: "sport" }).expect(200)).body.items,
      ).toHaveLength(0);
    });

    it("shows live tiers publicly with VIP locked", async () => {
      const r = await t.http().get(`/v1/public/events/${eventId}`).expect(200);
      const general = r.body.ticketTypes.find((x: { id: string }) => x.id === gaId);
      expect(general).toMatchObject({ remaining: 1500, locked: false });
      expect(general.price.label).toBe("Standard"); // early bird date has passed in this test clock
      expect(r.body.ticketTypes.find((x: { id: string }) => x.id === vipId).locked).toBe(true);
    });

    it("quotes with 15% VAT inside the price and the booking fee (Req 3.1.7, 5.2.2)", async () => {
      const q = await t
        .http()
        .post(`/v1/public/events/${eventId}/quote`)
        .send({ items: [{ ticketTypeId: gaId, qty: 2 }] })
        .expect(200);
      // R450 x2; fee R5 + 3% = R18.50 each; VAT 15/115 of R450 = R58.70 each.
      expect(q.body).toMatchObject({
        ok: true,
        currency: "ZAR",
        subtotalMinor: 90000,
        feesMinor: 3700,
        totalMinor: 93700,
        taxMinor: 11740,
      });

      const tooMany = await t
        .http()
        .post(`/v1/public/events/${eventId}/quote`)
        .send({ items: [{ ticketTypeId: gaId, qty: 7 }] })
        .expect(200);
      expect(tooMany.body.errors[0].code).toBe("MAX_PER_ORDER");

      const locked = await t
        .http()
        .post(`/v1/public/events/${eventId}/quote`)
        .send({ items: [{ ticketTypeId: vipId, qty: 1 }] })
        .expect(200);
      expect(locked.body.errors[0].code).toBe("LOCKED");
      await t
        .http()
        .post(`/v1/public/events/${eventId}/quote`)
        .send({ items: [{ ticketTypeId: vipId, qty: 1 }], accessCode: "nope-nope" })
        .expect(422);
      const vip = await t
        .http()
        .post(`/v1/public/events/${eventId}/quote`)
        .send({ items: [{ ticketTypeId: vipId, qty: 1 }], accessCode: " stars-vip " })
        .expect(200);
      expect(vip.body).toMatchObject({ ok: true, totalMinor: 120000, absorbedFeesMinor: 4100 });
    });

    it("an event manager scoped to another event cannot touch this one (Req 1.4.3)", async () => {
      const roles = await t.http().get("/v1/roles").set(bearer(olu)).expect(200);
      const em = roles.body.find((r: { name: string }) => r.name === "Event Manager").id;
      await t
        .http()
        .post("/v1/members")
        .set(bearer(olu))
        .send({
          email: "scoped@promo.co.za",
          roleId: em,
          scope: { eventIds: ["00000000-0000-4000-8000-000000000001"] },
        })
        .expect(201);
      const scoped = await login(t, "scoped@promo.co.za");
      await t.http().get(`/v1/events/${eventId}`).set(bearer(scoped)).expect(403);
      await t
        .http()
        .patch(`/v1/events/${eventId}`)
        .set(bearer(scoped))
        .send({ title: "Hijacked title" })
        .expect(403);
    });
  });
});
