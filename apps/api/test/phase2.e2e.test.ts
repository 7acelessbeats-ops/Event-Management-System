import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stripeSignature } from "../src/payments/providers/stripe.js";
import { BookingsService } from "../src/bookings/bookings.service.js";
import {
  bearer,
  createTenant,
  createTestApp,
  login,
  type Session,
  type TestApp,
} from "./helpers.js";

let t: TestApp;
let sid = 0;

/** Pay a hold through Stripe end to end; returns the order id. */
async function pay(holdId: string, holdToken: string, buyer: { name: string; email: string }) {
  const o = await t.http().post("/v1/checkout").send({ holdId, holdToken, buyer }).expect(201);
  const s = `cs_p2_${++sid}`;
  t.httpOut.on(
    (u, i) => u.endsWith("/checkout/sessions") && i?.method === "POST",
    () => new Response(JSON.stringify({ id: s, url: "https://checkout.stripe.com/x" })),
  );
  const p = await t
    .http()
    .post(`/v1/orders/${o.body.orderId}/payment-intents`)
    .set("x-order-token", o.body.orderToken)
    .send({ provider: "stripe" })
    .expect(201);
  const raw = JSON.stringify({
    id: `evt_${s}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: s,
        client_reference_id: p.body.intentId,
        payment_status: "paid",
        amount_total: o.body.totalMinor,
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  const r = await t
    .http()
    .post("/webhooks/payments/stripe")
    .set("content-type", "application/json")
    .set(
      "stripe-signature",
      `t=${ts},v1=${stripeSignature(t.config.stripe.webhookSecret, ts, raw)}`,
    )
    .send(raw)
    .expect(200);
  expect(r.body.outcome).toBe("paid");
  return o.body.orderId as string;
}

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());

describe("hardening (Req 7.3.4, 7.3.1, 1.6.5)", () => {
  it("rate-limits sign-in attempts per IP and sends security headers", async () => {
    const strict = await createTestApp({ configure: (c) => (c.rateLimitMultiplier = 1) });
    try {
      const h = await strict.http().get("/healthz").expect(200);
      expect(h.headers).toMatchObject({
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      });
      expect(h.headers["x-powered-by"]).toBeUndefined();
      const codes: number[] = [];
      for (let i = 0; i < 22; i++)
        codes.push(
          (
            await strict
              .http()
              .post("/v1/auth/otp/request")
              .send({ email: `rl${i}@example.com` })
          ).status,
        );
      expect(codes.filter((c) => c === 202)).toHaveLength(20);
      const last = await strict
        .http()
        .post("/v1/auth/otp/request")
        .send({ email: "rl-last@example.com" })
        .expect(429);
      expect(last.body.code).toBe("RATE_LIMITED");
      expect(Number(last.headers["retry-after"])).toBeGreaterThan(0);
    } finally {
      await strict.close();
    }
  });

  it("exports a person's data and erases it on request", async () => {
    const me = await login(t, "popia@example.com");
    const ex = await t.http().get("/v1/me/export").set(bearer(me)).expect(200);
    expect(ex.body.profile.email).toBe("popia@example.com");
    expect(ex.body.profile.mfa_secret_enc).toBeUndefined();
    expect(ex.body.consents).toEqual([]);
    await t.http().delete("/v1/me").set(bearer(me)).send({ confirm: "yes" }).expect(422);
    await t.http().delete("/v1/me").set(bearer(me)).send({ confirm: "DELETE MY DATA" }).expect(200);
    await t.http().get("/v1/me").set(bearer(me)).expect(401); // sessions revoked
    const u = await t.db.query<{ email: string; name: string | null }>(
      "SELECT email, name FROM users WHERE id = $1",
      [me.userId],
    );
    expect(u.rows[0]!.email).toMatch(/^erased\+.*@invalid\.example$/);
  });

  it("a sole owner must hand over before erasing", async () => {
    const owner = await login(t, "solo@example.com");
    await createTenant(t, owner, "solo-org");
    await t
      .http()
      .delete("/v1/me")
      .set(bearer(owner))
      .send({ confirm: "DELETE MY DATA" })
      .expect(409);
  });
});

describe("venue calendar (Req 2.3, 1.5.7)", () => {
  let vera: Session;
  let olu: Session;
  let hall: string;
  let room: string;
  let venueId: string;
  const at = (h: number) => `2027-08-01T${String(h).padStart(2, "0")}:00:00+02:00`;
  const entry = (space: string, kind: string, s: number, e: number, title = "Booking") =>
    t
      .http()
      .post(`/v1/spaces/${space}/calendar-entries`)
      .set(bearer(vera))
      .send({ kind, title, startsAt: at(s), endsAt: at(e) });

  beforeAll(async () => {
    vera = await login(t, "vera@cal.co.za");
    await createTenant(t, vera, "vera-cal", "venue_owner");
    olu = await login(t, "olu@cal.co.za");
    await createTenant(t, olu, "olu-cal");
    venueId = (
      await t
        .http()
        .post("/v1/venues")
        .set(bearer(vera))
        .send({
          name: "Expo Centre",
          address: { line1: "1 Expo Rd", city: "Johannesburg", country: "ZA" },
        })
        .expect(201)
    ).body.id;
    hall = (
      await t
        .http()
        .post(`/v1/venues/${venueId}/spaces`)
        .set(bearer(vera))
        .send({ name: "Hall 1", setupBufferMin: 60, strikeBufferMin: 60 })
        .expect(201)
    ).body.id;
    room = (
      await t
        .http()
        .post(`/v1/venues/${venueId}/spaces`)
        .set(bearer(vera))
        .send({ name: "Room 1A", parentSpaceId: hall })
        .expect(201)
    ).body.id;
    await t
      .http()
      .patch(`/v1/venues/${venueId}`)
      .set(bearer(vera))
      .send({ published: true })
      .expect(200);
  });

  it("ranks 1st, 2nd, 3rd holds and refuses a 4th", async () => {
    const k = [];
    for (let i = 0; i < 3; i++) k.push((await entry(hall, "hold", 10, 14).expect(201)).body.kind);
    expect(k).toEqual(["hold_1", "hold_2", "hold_3"]);
    expect((await entry(hall, "hold", 11, 13).expect(409)).body.code).toBe("CALENDAR_CONFLICT");
  });

  it("promotes 2nd → 1st when the 1st is released, and only the 1st can confirm (Req 2.3.4)", async () => {
    const cal = (await t.http().get(`/v1/spaces/${hall}/calendar`).set(bearer(vera)).expect(200))
      .body as { id: string; kind: string }[];
    const h1 = cal.find((c) => c.kind === "hold_1")!;
    const h2 = cal.find((c) => c.kind === "hold_2")!;
    await t.http().post(`/v1/calendar-entries/${h2.id}/confirm`).set(bearer(vera)).expect(409);
    await t.http().delete(`/v1/calendar-entries/${h1.id}`).set(bearer(vera)).expect(200);
    const after = (await t.http().get(`/v1/spaces/${hall}/calendar`).set(bearer(vera)).expect(200))
      .body as { id: string; kind: string }[];
    expect(after.find((c) => c.id === h2.id)!.kind).toBe("hold_1");
    expect(after.map((c) => c.kind).sort()).toEqual(["hold_1", "hold_2"]);
    await t.http().post(`/v1/calendar-entries/${h2.id}/confirm`).set(bearer(vera)).expect(200);
  });

  it("blocks overlaps through set-up/strike buffers and through parent/child spaces", async () => {
    // Confirmed 10–14 with 60-min buffers blocks 09–15. 15:30 start (14:30 with set-up) clashes.
    expect((await entry(hall, "confirmed", 15, 18).expect(409)).body.code).toBe(
      "CALENDAR_CONFLICT",
    );
    await entry(hall, "confirmed", 16, 18).expect(201);
    // The child room cannot be booked while its parent hall is booked (Req 1.5.7).
    expect((await entry(room, "confirmed", 11, 12).expect(409)).body.detail).toContain("Hall 1");
    await entry(room, "confirmed", 20, 22).expect(201);
    // …and the hall cannot be booked over the room.
    await entry(hall, "confirmed", 21, 23).expect(409);
  });

  it("a challenge forces the 1st hold to decide; the sweeper promotes the 2nd (Req 2.3.5)", async () => {
    await entry(hall, "hold", 3, 5).expect(201);
    const second = (await entry(hall, "hold", 3, 5).expect(201)).body;
    const c = await t
      .http()
      .post(`/v1/calendar-entries/${second.id}/challenge`)
      .set(bearer(vera))
      .send({ hours: 24 })
      .expect(200);
    await t.db.query(
      "UPDATE calendar_entries SET challenge_deadline = now() - interval '1 minute' WHERE id = $1",
      [c.body.challenged],
    );
    expect(await t.app.get(BookingsService).sweep()).toBeGreaterThanOrEqual(1);
    const cal = (await t.http().get(`/v1/spaces/${hall}/calendar`).set(bearer(vera)).expect(200))
      .body as { id: string; kind: string }[];
    expect(cal.find((x) => x.id === second.id)!.kind).toBe("hold_1");
    expect(cal.find((x) => x.id === c.body.challenged)).toBeUndefined();
  });

  it("RFP: organizer asks, venue quotes a Door Deal, accepting puts a hold in the venue calendar (Req 1.5.4, 1.5.5)", async () => {
    const inq = await t
      .http()
      .post("/v1/inquiries")
      .set(bearer(olu))
      .send({
        venueId,
        startsAt: "2027-09-10T18:00:00+02:00",
        endsAt: "2027-09-10T23:00:00+02:00",
        headcount: 800,
        budgetMinor: 5_000_000,
        requirements: "PA + bar",
      })
      .expect(201);
    const inbox = (await t.http().get("/v1/inquiries").set(bearer(vera)).expect(200)).body;
    expect(inbox.find((i: { id: string }) => i.id === inq.body.id)).toMatchObject({
      incoming: true,
      headcount: 800,
    });
    await t
      .http()
      .post(`/v1/inquiries/${inq.body.id}/quotes`)
      .set(bearer(vera))
      .send({ spaceId: hall, pricingModel: "door_deal" })
      .expect(422);
    const q = await t
      .http()
      .post(`/v1/inquiries/${inq.body.id}/quotes`)
      .set(bearer(vera))
      .send({
        spaceId: hall,
        pricingModel: "door_deal",
        doorDealBps: 1500,
        doorDealMinMinor: 2_000_000,
      })
      .expect(201);
    await t.http().post(`/v1/quotes/${q.body.id}/accept`).set(bearer(vera)).expect(404); // not the organizer
    const acc = await t.http().post(`/v1/quotes/${q.body.id}/accept`).set(bearer(olu)).expect(200);
    expect(acc.body.hold.kind).toBe("hold_1");
    const cal = (
      await t
        .http()
        .get(`/v1/spaces/${hall}/calendar`)
        .set(bearer(vera))
        .query({ from: "2027-09-10T00:00:00Z", to: "2027-09-11T00:00:00Z" })
        .expect(200)
    ).body;
    expect(cal[0]).toMatchObject({ kind: "hold_1", title: "olu cal (quote)" });
    const mine = (await t.http().get("/v1/inquiries").set(bearer(olu)).expect(200)).body;
    expect(mine.find((i: { id: string }) => i.id === inq.body.id)).toMatchObject({
      status: "accepted",
      incoming: false,
    });
  });

  it("publishes an iCal feed and imports one, skipping clashing events (Req 2.3.8)", async () => {
    const ex = await t.http().post(`/v1/spaces/${hall}/ical-export`).set(bearer(vera)).expect(201);
    const path = new URL(ex.body.url).pathname;
    const ics = await t.http().get(path).expect(200);
    expect(ics.headers["content-type"]).toContain("text/calendar");
    expect(ics.text).toContain("BEGIN:VEVENT");
    expect(ics.text).toContain("STATUS:CONFIRMED");

    const feed = await t
      .http()
      .post(`/v1/spaces/${hall}/ical-imports`)
      .set(bearer(vera))
      .send({ url: "https://calendar.example.com/hall.ics" })
      .expect(201);
    t.httpOut.on(
      /calendar\.example\.com/,
      () =>
        new Response(
          [
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT",
            "UID:a1",
            "SUMMARY:Wedding",
            "DTSTART:20271001T100000Z",
            "DTEND:20271001T150000Z",
            "END:VEVENT",
            "BEGIN:VEVENT",
            "UID:a2",
            "SUMMARY:Clash",
            "DTSTART:20270801T090000Z",
            "DTEND:20270801T100000Z",
            "END:VEVENT",
            "END:VCALENDAR",
          ].join("\r\n"),
          { headers: { etag: '"v1"' } },
        ),
    );
    const s = await t
      .http()
      .post(`/v1/ical-imports/${feed.body.id}/sync`)
      .set(bearer(vera))
      .expect(200);
    expect(s.body).toEqual({ imported: 1, skipped: 1 });
  });
});

describe("transfers and resale (Req 4.3.9, 3.6, 3.4.5)", () => {
  let eventId: string;
  let ticketId: string;
  let olu: Session;

  beforeAll(async () => {
    olu = await login(t, "olu@resale.co.za");
    await createTenant(t, olu, "olu-resale");
    await t.db.query(
      "UPDATE tenants SET verification_status = 'approved' WHERE slug = 'olu-resale'",
    );
    eventId = (
      await t
        .http()
        .post("/v1/events")
        .set(bearer(olu))
        .send({
          title: "Resale Rave",
          sector: "nightlife",
          startsAt: "2027-10-01T21:00:00+02:00",
          endsAt: "2027-10-02T04:00:00+02:00",
        })
        .expect(201)
    ).body.id;
    const tt = (
      await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({
          name: "GA",
          kind: "ga",
          capacity: 10,
          windows: [{ label: "Std", priceMinor: 30000 }],
        })
        .expect(201)
    ).body.id;
    await t.http().post(`/v1/events/${eventId}/publish`).set(bearer(olu)).send({}).expect(200);
    const h = await t
      .http()
      .post("/v1/holds")
      .send({ eventId, channel: "web", items: [{ type: "ga", ticketTypeId: tt, quantity: 1 }] })
      .expect(201);
    await pay(h.body.holdId, h.body.holdToken, { name: "Ann Seller", email: "ann@example.com" });
  });

  it("transfers only after the holder confirms a code, and old QR codes die", async () => {
    const ann = await login(t, "ann@example.com");
    const w = (await t.http().get("/v1/me/tickets").set(bearer(ann)).expect(200)).body.upcoming;
    ticketId = w[0].id;
    const before = (
      await t.db.query<{ v: number }>("SELECT secret_version AS v FROM tickets WHERE id = $1", [
        ticketId,
      ])
    ).rows[0]!.v;
    const st = await t
      .http()
      .post(`/v1/me/tickets/${ticketId}/transfers`)
      .set(bearer(ann))
      .send({ toEmail: "ben@example.com" })
      .expect(201);
    expect(st.body.sentTo).toContain("•••");
    const wrong = st.body.devCode === "000000" ? "111111" : "000000";
    await t
      .http()
      .post(`/v1/me/transfers/${st.body.transferId}/confirm`)
      .set(bearer(ann))
      .send({ code: wrong })
      .expect(401);
    await t
      .http()
      .post(`/v1/me/transfers/${st.body.transferId}/confirm`)
      .set(bearer(ann))
      .send({ code: st.body.devCode })
      .expect(200);
    expect(
      (await t.http().get("/v1/me/tickets").set(bearer(ann)).expect(200)).body.upcoming,
    ).toHaveLength(0);
    const after = (
      await t.db.query<{ v: number }>("SELECT secret_version AS v FROM tickets WHERE id = $1", [
        ticketId,
      ])
    ).rows[0]!.v;
    expect(after).toBe(before + 1);
    expect(t.notifier.last("ticket_received", "ben@example.com")).toBeDefined();
    const ben = await login(t, "ben@example.com");
    expect(
      (await t.http().get("/v1/me/tickets").set(bearer(ben)).expect(200)).body.upcoming[0].id,
    ).toBe(ticketId);
  });

  it("resells at no more than what was paid, through the normal checkout", async () => {
    const ben = await login(t, "ben@example.com");
    const over = await t
      .http()
      .post(`/v1/me/tickets/${ticketId}/resale`)
      .set(bearer(ben))
      .send({ priceMinor: 40000 })
      .expect(422);
    expect(over.body).toMatchObject({ code: "PRICE_ABOVE_CAP", capMinor: 31400 }); // R300 + R14 fee
    const l = await t
      .http()
      .post(`/v1/me/tickets/${ticketId}/resale`)
      .set(bearer(ben))
      .send({ priceMinor: 30000 })
      .expect(201);
    expect(l.body.buyerPaysMinor).toBe(31500); // 5% resale fee
    await t
      .http()
      .post(`/v1/me/tickets/${ticketId}/resale`)
      .set(bearer(ben))
      .send({ priceMinor: 30000 })
      .expect(409);

    const pub = (await t.http().get(`/v1/public/events/${eventId}/resale`).expect(200)).body;
    expect(pub).toEqual([
      expect.objectContaining({ listingId: l.body.listingId, priceMinor: 31500 }),
    ]);

    const h = await t.http().post(`/v1/resale/${l.body.listingId}/hold`).expect(201);
    await t.http().post(`/v1/resale/${l.body.listingId}/hold`).expect(409); // someone is buying it
    expect((await t.http().get(`/v1/public/events/${eventId}/resale`).expect(200)).body).toEqual(
      [],
    );
    const orderId = await pay(h.body.holdId, h.body.holdToken, {
      name: "Cara Buyer",
      email: "cara@example.com",
    });

    const cara = await login(t, "cara@example.com");
    expect(
      (await t.http().get("/v1/me/tickets").set(bearer(cara)).expect(200)).body.upcoming[0].id,
    ).toBe(ticketId);
    expect(
      (await t.http().get("/v1/me/tickets").set(bearer(ben)).expect(200)).body.upcoming,
    ).toHaveLength(0);
    const seller = await t.db.query<{ n: string }>(
      `SELECT sum(e.amount_minor) AS n FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id JOIN ledger_transactions lt ON lt.id = e.transaction_id
        WHERE a.code = 'resale_seller_payable' AND lt.order_id = $1 AND e.direction = 'credit'`,
      [orderId],
    );
    expect(Number(seller.rows[0]!.n)).toBe(30000);
    const listing = await t.db.query<{ status: string }>(
      "SELECT status FROM resale_listings WHERE id = $1",
      [l.body.listingId],
    );
    expect(listing.rows[0]!.status).toBe("sold");
  });
});
