import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addElements, emptyLayout, generateSection, generateTable } from "@ep/layout";
import { HoldsService } from "../src/inventory/holds.service.js";
import { InventoryEvents, type SeatmapDelta } from "../src/inventory/inventory-events.js";
import {
  bearer,
  createTenant,
  createTestApp,
  login,
  type Session,
  type TestApp,
} from "./helpers.js";

let t: TestApp;
let olu: Session;
let eventId: string;
const tt: Record<string, string> = {};
let seatsByKey: Map<string, { id: string; available: boolean; ticketTypeId: string | null }>;

const CHANNELS = ["web", "app", "whatsapp", "kiosk", "box_office", "api"] as const;
const hold = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  t
    .http()
    .post("/v1/holds")
    .set(headers)
    .send({ eventId, channel: "web", ...body });
const seat = (k: string) => seatsByKey.get(k)!.id;
const key = (row: string, n: number) => `sec:101|row:${row}|seat:${n}`;

async function refreshSeats() {
  const r = await t.http().get(`/v1/public/events/${eventId}/seatmap`).expect(200);
  seatsByKey = new Map(
    r.body.seats.map(
      (s: { key: string; id: string; available: boolean; ticketTypeId: string | null }) => [
        s.key,
        s,
      ],
    ),
  );
  return r.body as {
    doc: unknown;
    seats: unknown[];
    pools: { id: string; label: string; available: number }[];
  };
}

beforeAll(async () => {
  t = await createTestApp();
  // Venue owner publishes a hall with a 5×10 block, one gala table and a 50-person floor.
  const vera = await login(t, "vera@hall.co.za");
  await createTenant(t, vera, "vera-hall", "venue_owner");
  const v = await t
    .http()
    .post("/v1/venues")
    .set(bearer(vera))
    .send({ name: "River Hall", address: { line1: "2 Quay", city: "Durban", country: "ZA" } })
    .expect(201);
  const space = await t
    .http()
    .post(`/v1/venues/${v.body.id}/spaces`)
    .set(bearer(vera))
    .send({ name: "Hall" })
    .expect(201);
  const layout = await t
    .http()
    .post(`/v1/spaces/${space.body.id}/layouts`)
    .set(bearer(vera))
    .send({ name: "Mixed" })
    .expect(201);
  const doc = addElements(emptyLayout(), [
    generateSection({ label: "101", x: 0, y: 0, rows: 5, seatsPerRow: 10 }),
    generateTable({ label: "1", x: 1200, y: 0, seats: 8 }),
    {
      id: "floor",
      type: "ga_zone",
      label: "Floor",
      x: 0,
      y: 800,
      rotation: 0,
      points: [
        [0, 0],
        [500, 0],
        [500, 300],
      ],
      capacity: 50,
    },
  ]);
  await t
    .http()
    .post(`/v1/layouts/${layout.body.id}/versions`)
    .set(bearer(vera))
    .send({ doc })
    .expect(201);
  await t
    .http()
    .patch(`/v1/venues/${v.body.id}`)
    .set(bearer(vera))
    .send({ published: true })
    .expect(200);

  // Verified organizer builds the event on it.
  olu = await login(t, "olu@gigs.co.za");
  await createTenant(t, olu, "olu-gigs");
  await t.db.query("UPDATE tenants SET verification_status = 'approved' WHERE slug = 'olu-gigs'");
  const e = await t
    .http()
    .post("/v1/events")
    .set(bearer(olu))
    .send({
      title: "River Sessions",
      sector: "music",
      startsAt: "2027-04-01T19:00:00+02:00",
      endsAt: "2027-04-01T23:00:00+02:00",
      venueId: v.body.id,
      spaceId: space.body.id,
    })
    .expect(201);
  eventId = e.body.id;
  const mk = async (
    name: string,
    kind: string,
    priceMinor: number,
    extra: Record<string, unknown> = {},
  ) =>
    (tt[name] = (
      await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({ name, kind, windows: [{ label: "Std", priceMinor }], ...extra })
        .expect(201)
    ).body.id);
  await mk("Reserved", "reserved", 50000);
  await mk("Table", "table", 120000);
  await mk("Floor", "ga", 30000, { capacity: 50 });
  await mk("Late entry", "ga", 15000, { capacity: 20 });

  const att = await t
    .http()
    .post(`/v1/events/${eventId}/seatmap`)
    .set(bearer(olu))
    .send({ layoutId: layout.body.id })
    .expect(201);
  expect(att.body).toMatchObject({ seats: 58, zones: [{ label: "Floor", capacity: 50 }] });
  const m = await t
    .http()
    .put(`/v1/events/${eventId}/tier-mapping`)
    .set(bearer(olu))
    .send({
      assignments: [
        {
          ticketTypeId: tt.Reserved,
          rows: ["A", "B", "C", "D"].map((row) => ({ section: "101", row })),
        },
        { ticketTypeId: tt.Table, tables: ["1"] },
        { ticketTypeId: tt.Floor, zones: ["Floor"] },
      ],
    })
    .expect(200);
  expect(m.body).toMatchObject({ updatedSeats: 48, updatedZones: 1, unmappedSeats: 10 });
  await t
    .http()
    .put(`/v1/events/${eventId}/tier-mapping`)
    .set(bearer(olu))
    .send({ assignments: [{ ticketTypeId: tt.Floor, sections: ["101"] }] })
    .expect(422);

  // Sponsor seats come off sale before publishing.
  const oh = await t
    .http()
    .post(`/v1/events/${eventId}/org-holds`)
    .set(bearer(olu))
    .send({ unitKeys: [key("D", 1), key("D", 2)], label: "Sponsor" })
    .expect(200);
  expect(oh.body.changed).toBe(2);

  const warn = await t
    .http()
    .post(`/v1/events/${eventId}/publish`)
    .set(bearer(olu))
    .send({})
    .expect(422);
  expect(warn.body.unmappedSeats).toBe(10);
  await t
    .http()
    .post(`/v1/events/${eventId}/publish`)
    .set(bearer(olu))
    .send({ confirmUnmapped: true })
    .expect(200);
  await refreshSeats();
});
afterAll(() => t.close());

describe("seat map (Req 2.2, 1.4.6)", () => {
  it("shows geometry and buy-able seats only", async () => {
    const m = await refreshSeats();
    expect(m.doc).toBeTruthy();
    expect(seatsByKey.get(key("A", 1))).toMatchObject({
      available: true,
      ticketTypeId: tt.Reserved,
    });
    expect(seatsByKey.get(key("E", 1))!.available).toBe(false); // unmapped
    expect(seatsByKey.get(key("D", 1))!.available).toBe(false); // sponsor hold
    expect(m.pools.find((p) => p.label === "Floor")!.available).toBe(50);
  });
});

describe("holds (Req 3.2)", () => {
  it("holds seats for 10 minutes and refuses them to a second channel", async () => {
    const a = await hold({
      items: [{ type: "seat", unitIds: [seat(key("A", 9)), seat(key("A", 10))] }],
    }).expect(201);
    expect(a.body.holdToken).toBeTruthy();
    const mins = (new Date(a.body.expiresAt).getTime() - Date.now()) / 60000;
    expect(mins).toBeGreaterThan(9.5);
    expect(mins).toBeLessThanOrEqual(10.05);
    expect(a.body.pricing).toMatchObject({ currency: "ZAR", subtotalMinor: 100000 });

    const b = await hold({
      channel: "whatsapp",
      items: [{ type: "seat", unitIds: [seat(key("A", 10))] }],
    }).expect(409);
    expect(b.body).toMatchObject({ code: "SEAT_UNAVAILABLE", unavailable: [seat(key("A", 10))] });
  });

  it("refuses unmapped and sponsor-held seats", async () => {
    await hold({ items: [{ type: "seat", unitIds: [seat(key("E", 3))] }] }).expect(409);
    await hold({ items: [{ type: "seat", unitIds: [seat(key("D", 1))] }] }).expect(409);
  });

  it("concurrent requests from all channels never double-sell a seat (Req 3.2.3)", async () => {
    const targets = Array.from({ length: 10 }, (_, i) => seat(key("B", i + 1)));
    const results = await Promise.all(
      Array.from({ length: 120 }, (_, i) =>
        hold({
          channel: CHANNELS[i % CHANNELS.length],
          items: [{ type: "seat", unitIds: [targets[i % 10]!] }],
        }),
      ),
    );
    const ok = results.filter((r) => r.status === 201);
    expect(ok).toHaveLength(10);
    expect(results.filter((r) => r.status === 409)).toHaveLength(110);
    const owned = ok.map((r) => r.body.items[0].unitId);
    expect(new Set(owned).size).toBe(10);
    const { rows } = await t.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM inventory_units WHERE id = ANY($1::uuid[]) AND status = 'held'",
      [targets],
    );
    expect(rows[0]!.n).toBe(10);
  });

  it("never holds more GA than the zone holds (Req 3.2.4)", async () => {
    const results = await Promise.all(
      Array.from({ length: 80 }, (_, i) =>
        hold({
          channel: CHANNELS[i % CHANNELS.length],
          items: [{ type: "ga", ticketTypeId: tt.Floor, quantity: 1 }],
        }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(50);
    const last = results.find((r) => r.status === 409)!;
    expect(last.body.code).toBe("SEAT_UNAVAILABLE");
    const { rows } = await t.db.query<{ held: number; capacity: number }>(
      "SELECT held, capacity FROM ga_pools WHERE label = 'Floor'",
    );
    expect(rows[0]).toEqual({ held: 50, capacity: 50 });
  });

  it("GA without a map gets its own pool; limits roll the whole hold back", async () => {
    const r = await hold({
      items: [{ type: "ga", ticketTypeId: tt["Late entry"], quantity: 4 }],
    }).expect(201);
    expect(r.body.items[0]).toMatchObject({ qty: 4, label: "Late entry" });
    const tooMany = await hold({
      items: [{ type: "ga", ticketTypeId: tt["Late entry"], quantity: 11 }],
    }).expect(422);
    expect(tooMany.body.errors[0].code).toBe("MAX_PER_ORDER");
    const { rows } = await t.db.query<{ held: number }>(
      "SELECT held FROM ga_pools WHERE label = 'Late entry'",
    );
    expect(rows[0]!.held).toBe(4); // the failed request left nothing behind
  });

  it("best available picks seats side by side near the front (Req 2.2.5)", async () => {
    const r = await hold({
      items: [{ type: "best", ticketTypeId: tt.Reserved, quantity: 4 }],
    }).expect(201);
    const ids: string[] = r.body.items.map((i: { unitId: string }) => i.unitId);
    const { rows } = await t.db.query<{ row_label: string; seat_order: number }>(
      "SELECT row_label, seat_order FROM inventory_units WHERE id = ANY($1::uuid[]) ORDER BY seat_order",
      [ids],
    );
    expect(new Set(rows.map((x) => x.row_label))).toEqual(new Set(["A"]));
    const orders = rows.map((x) => x.seat_order);
    expect(orders[3]! - orders[0]!).toBe(3);
    // Row A has 8 free seats (9 and 10 are held), so the block is centred on those.
    expect(orders[0]).toBe(2);
  });

  it("replays the same hold for the same Idempotency-Key", async () => {
    const h = { "Idempotency-Key": "wa-msg-0001-abcdef" };
    const a = await hold(
      { channel: "whatsapp", items: [{ type: "seat", unitIds: [seat(key("C", 5))] }] },
      h,
    ).expect(201);
    const b = await hold(
      { channel: "whatsapp", items: [{ type: "seat", unitIds: [seat(key("C", 5))] }] },
      h,
    ).expect(201);
    expect(b.body).toMatchObject({ holdId: a.body.holdId, replayed: true });
    expect(b.body.holdToken).toBeUndefined();
  });

  it("extends once, needs the token, and releases seats back", async () => {
    const a = await hold({ items: [{ type: "seat", unitIds: [seat(key("C", 1))] }] }).expect(201);
    const tok = { "X-Hold-Token": a.body.holdToken };
    await t
      .http()
      .post(`/v1/holds/${a.body.holdId}/extend`)
      .set({ "X-Hold-Token": "x".repeat(43) })
      .expect(404);
    const ext = await t.http().post(`/v1/holds/${a.body.holdId}/extend`).set(tok).expect(200);
    expect(new Date(ext.body.expiresAt).getTime() - new Date(a.body.expiresAt).getTime()).toBe(
      5 * 60_000,
    );
    await t.http().post(`/v1/holds/${a.body.holdId}/extend`).set(tok).expect(409);
    const got = await t.http().get(`/v1/holds/${a.body.holdId}`).set(tok).expect(200);
    expect(got.body).toMatchObject({ status: "active", extended: true });

    await t.http().delete(`/v1/holds/${a.body.holdId}`).set(tok).expect(204);
    await refreshSeats();
    expect(seatsByKey.get(key("C", 1))!.available).toBe(true);
  });

  it("expired holds come back: lazily on the next claim, and via the sweeper (Req 3.2.5)", async () => {
    const a = await hold({
      items: [
        { type: "seat", unitIds: [seat(key("C", 8))] },
        { type: "ga", ticketTypeId: tt["Late entry"], quantity: 2 },
      ],
    }).expect(201);
    await t.db.query("UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1", [
      a.body.holdId,
    ]);
    await t.db.query(
      "UPDATE inventory_units SET held_until = now() - interval '1 second' WHERE hold_id = $1",
      [a.body.holdId],
    );
    // Someone else can take the lapsed seat straight away.
    const b = await hold({
      channel: "app",
      items: [{ type: "seat", unitIds: [seat(key("C", 8))] }],
    }).expect(201);
    expect(b.body.items[0].unitId).toBe(seat(key("C", 8)));
    const { rows } = await t.db.query<{ status: string }>(
      "SELECT status::text FROM holds WHERE id = $1",
      [a.body.holdId],
    );
    expect(rows[0]!.status).toBe("expired");
    const pool = await t.db.query<{ held: number }>(
      "SELECT held FROM ga_pools WHERE label = 'Late entry'",
    );
    expect(pool.rows[0]!.held).toBe(4);

    const c = await hold({ items: [{ type: "seat", unitIds: [seat(key("C", 9))] }] }).expect(201);
    await t.db.query("UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1", [
      c.body.holdId,
    ]);
    const swept = await t.app.get(HoldsService).sweepExpired();
    expect(swept).toBeGreaterThanOrEqual(1);
    await refreshSeats();
    expect(seatsByKey.get(key("C", 9))!.available).toBe(true);
  });

  it("pushes live seat changes to the stream", async () => {
    const seen: SeatmapDelta[] = [];
    const sub = t.app
      .get(InventoryEvents)
      .stream(eventId)
      .subscribe((m) => seen.push(m.data));
    const r = await hold({ items: [{ type: "seat", unitIds: [seat(key("C", 10))] }] }).expect(201);
    sub.unsubscribe();
    expect(seen.at(-1)).toMatchObject({
      eventId,
      units: [{ id: r.body.items[0].unitId, available: false }],
    });
  });

  it("organizer sees held counts per status", async () => {
    const s = await t.http().get(`/v1/events/${eventId}/inventory`).set(bearer(olu)).expect(200);
    expect(s.body.seats.org_hold).toBe(2);
    expect(s.body.seats.held).toBeGreaterThan(10);
    expect(s.body.pools.find((p: { label: string }) => p.label === "Floor")).toMatchObject({
      held: 50,
      capacity: 50,
    });
  });
});
