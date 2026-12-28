import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addElements, emptyLayout, generateSection } from "@ep/layout";
import { createPgTestDatabase } from "@ep/db/testing";
import { bearer, createTenant, createTestApp, login, type TestApp } from "./helpers.js";

/**
 * True-parallel race test on a real Postgres with a 30-connection pool (Req 3.2.3, 3.2.4).
 * Runs in CI where TEST_DATABASE_URL points at a throwaway database; skipped elsewhere.
 */
const url = process.env.TEST_DATABASE_URL;
const CHANNELS = ["web", "app", "whatsapp", "kiosk", "box_office", "api"] as const;

describe.skipIf(!url)("real Postgres: no double-selling under parallel load", () => {
  let t: TestApp;
  let eventId: string;
  let reserved: string;
  let ga: string;
  let seatIds: string[];

  beforeAll(async () => {
    t = await createTestApp({ db: await createPgTestDatabase(url!) });
    const vera = await login(t, "vera@race.test");
    await createTenant(t, vera, "race-venue", "venue_owner");
    const v = await t
      .http()
      .post("/v1/venues")
      .set(bearer(vera))
      .send({ name: "Race Hall", address: { line1: "1 Fast St", city: "Durban", country: "ZA" } })
      .expect(201);
    const s = await t
      .http()
      .post(`/v1/venues/${v.body.id}/spaces`)
      .set(bearer(vera))
      .send({ name: "Hall" })
      .expect(201);
    const l = await t
      .http()
      .post(`/v1/spaces/${s.body.id}/layouts`)
      .set(bearer(vera))
      .send({ name: "Block" })
      .expect(201);
    const doc = addElements(emptyLayout(), [
      generateSection({ label: "A", x: 0, y: 0, rows: 2, seatsPerRow: 10 }),
    ]);
    await t
      .http()
      .post(`/v1/layouts/${l.body.id}/versions`)
      .set(bearer(vera))
      .send({ doc })
      .expect(201);
    await t
      .http()
      .patch(`/v1/venues/${v.body.id}`)
      .set(bearer(vera))
      .send({ published: true })
      .expect(200);

    const olu = await login(t, "olu@race.test");
    await createTenant(t, olu, "race-org");
    await t.db.query("UPDATE tenants SET verification_status = 'approved' WHERE slug = 'race-org'");
    eventId = (
      await t
        .http()
        .post("/v1/events")
        .set(bearer(olu))
        .send({
          title: "Race Night",
          sector: "music",
          startsAt: "2027-06-01T19:00:00+02:00",
          endsAt: "2027-06-01T23:00:00+02:00",
          venueId: v.body.id,
          spaceId: s.body.id,
        })
        .expect(201)
    ).body.id;
    reserved = (
      await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({ name: "Seat", kind: "reserved", windows: [{ label: "Std", priceMinor: 10000 }] })
        .expect(201)
    ).body.id;
    ga = (
      await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({
          name: "Floor",
          kind: "ga",
          capacity: 25,
          windows: [{ label: "Std", priceMinor: 5000 }],
        })
        .expect(201)
    ).body.id;
    await t
      .http()
      .post(`/v1/events/${eventId}/seatmap`)
      .set(bearer(olu))
      .send({ layoutId: l.body.id })
      .expect(201);
    await t
      .http()
      .put(`/v1/events/${eventId}/tier-mapping`)
      .set(bearer(olu))
      .send({ assignments: [{ ticketTypeId: reserved, sections: ["A"] }] })
      .expect(200);
    await t.http().post(`/v1/events/${eventId}/publish`).set(bearer(olu)).send({}).expect(200);
    const map = await t.http().get(`/v1/public/events/${eventId}/seatmap`).expect(200);
    seatIds = map.body.seats.map((x: { id: string }) => x.id);
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  it("300 parallel requests for 10 seats: each seat held exactly once", async () => {
    const res = await Promise.all(
      Array.from({ length: 300 }, (_, i) =>
        t
          .http()
          .post("/v1/holds")
          .send({
            eventId,
            channel: CHANNELS[i % 6],
            items: [{ type: "seat", unitIds: [seatIds[i % 10]] }],
          }),
      ),
    );
    const ok = res.filter((r) => r.status === 201);
    expect(ok).toHaveLength(10);
    expect(res.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    expect(new Set(ok.map((r) => r.body.items[0].unitId)).size).toBe(10);
  }, 120_000);

  it("200 parallel requests for a 25-person zone: never more than 25", async () => {
    const res = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        t
          .http()
          .post("/v1/holds")
          .send({
            eventId,
            channel: CHANNELS[i % 6],
            items: [{ type: "ga", ticketTypeId: ga, quantity: 1 + (i % 3) }],
          }),
      ),
    );
    const held = res.filter((r) => r.status === 201).reduce((a, r) => a + r.body.items[0].qty, 0);
    expect(held).toBeLessThanOrEqual(25);
    expect(held).toBeGreaterThanOrEqual(23); // fills up, give or take the last odd-sized request
    const { rows } = await t.db.query<{ held: number; capacity: number }>(
      "SELECT held, capacity FROM ga_pools WHERE ticket_type_id = $1",
      [ga],
    );
    expect(rows[0]!.held).toBe(held);
  }, 120_000);

  it("parallel best-available requests never share a seat", async () => {
    const res = await Promise.all(
      Array.from({ length: 30 }, () =>
        t
          .http()
          .post("/v1/holds")
          .send({
            eventId,
            channel: "web",
            items: [{ type: "best", ticketTypeId: reserved, quantity: 2 }],
          }),
      ),
    );
    // 10 seats are left; 30 buyers want 2 each. At most 5 win and no seat is shared.
    const ok = res.filter((r) => r.status === 201);
    expect(res.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(ok.length).toBeLessThanOrEqual(5);
    const seats = ok.flatMap((r) => r.body.items.map((i: { unitId: string }) => i.unitId));
    expect(new Set(seats).size).toBe(seats.length);
  }, 120_000);
});
