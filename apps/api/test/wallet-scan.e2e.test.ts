import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { qrStep, rotatingCode, rotatingPayload } from "@ep/shared";
import { stripeSignature } from "../src/payments/providers/stripe.js";
import { staticQrPayload } from "../src/tickets/pass.js";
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
let olu: Session;
let eventId: string;
let orderId: string;
const tt: Record<string, string> = {};
const gate: Record<string, string> = {};
const buyerEmail = "fan@example.com";

const iso = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

async function buy(ticketTypeId: string, qty: number) {
  const h = await t
    .http()
    .post("/v1/holds")
    .send({ eventId, channel: "web", items: [{ type: "ga", ticketTypeId, quantity: qty }] })
    .expect(201);
  const o = await t
    .http()
    .post("/v1/checkout")
    .send({
      holdId: h.body.holdId,
      holdToken: h.body.holdToken,
      buyer: { name: "Sipho Ndlovu", email: buyerEmail },
    })
    .expect(201);
  const sid = `cs_ws_${o.body.orderId.slice(0, 8)}`;
  t.httpOut.on(
    (u, i) => u.endsWith("/checkout/sessions") && i?.method === "POST",
    () => new Response(JSON.stringify({ id: sid, url: "https://checkout.stripe.com/x" })),
  );
  const p = await t
    .http()
    .post(`/v1/orders/${o.body.orderId}/payment-intents`)
    .set("x-order-token", o.body.orderToken)
    .send({ provider: "stripe" })
    .expect(201);
  const raw = JSON.stringify({
    id: `evt_${sid}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id: sid,
        client_reference_id: p.body.intentId,
        payment_status: "paid",
        amount_total: o.body.totalMinor,
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  await t
    .http()
    .post("/webhooks/payments/stripe")
    .set("content-type", "application/json")
    .set(
      "stripe-signature",
      `t=${ts},v1=${stripeSignature(t.config.stripe.webhookSecret, ts, raw)}`,
    )
    .send(raw)
    .expect(200);
  return o.body.orderId as string;
}

const scan = (s: Session, g: string, payload: string, direction: "in" | "out" = "in") =>
  t
    .http()
    .post(`/v1/scanner/events/${eventId}/gates/${g}/scan`)
    .set(bearer(s))
    .send({ payload, direction });

beforeAll(async () => {
  t = await createTestApp();
  olu = await login(t, "olu@gate.co.za");
  await createTenant(t, olu, "olu-gate");
  await t.db.query("UPDATE tenants SET verification_status = 'approved' WHERE slug = 'olu-gate'");
  eventId = (
    await t
      .http()
      .post("/v1/events")
      .set(bearer(olu))
      .send({
        title: "Tomorrow Fest",
        sector: "music",
        startsAt: iso(24),
        endsAt: iso(32),
        settings: { reentry: "with_exit", qrRotationSec: 20 },
      })
      .expect(201)
  ).body.id;
  for (const name of ["General", "VIP"]) {
    tt[name] = (
      await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({ name, kind: "ga", capacity: 100, windows: [{ label: "Std", priceMinor: 20000 }] })
        .expect(201)
    ).body.id;
  }
  await t.http().post(`/v1/events/${eventId}/publish`).set(bearer(olu)).send({}).expect(200);
  gate.Main = (
    await t
      .http()
      .post(`/v1/events/${eventId}/gates`)
      .set(bearer(olu))
      .send({ name: "Main", allowedTicketTypeIds: [tt.General] })
      .expect(201)
  ).body.id;
  gate.VIP = (
    await t
      .http()
      .post(`/v1/events/${eventId}/gates`)
      .set(bearer(olu))
      .send({ name: "VIP lane", allowedTicketTypeIds: [tt.VIP] })
      .expect(201)
  ).body.id;
  orderId = await buy(tt.General!, 2);
});
afterAll(() => t.close());

describe("wallet (Req 1.6)", () => {
  let fan: Session;
  let ids: string[];

  it("emails the confirmation and links guest tickets once the email is verified", async () => {
    expect(t.notifier.last("order_confirmation", buyerEmail)?.data.orderId).toBe(orderId);
    fan = await login(t, buyerEmail);
    const w = await t.http().get("/v1/me/tickets").set(bearer(fan)).expect(200);
    expect(w.body.upcoming).toHaveLength(2);
    expect(w.body.upcoming[0]).toMatchObject({
      event: "Tomorrow Fest",
      ticketType: "General",
      status: "valid",
      rotatingQr: true,
      organizer: "olu gate",
    });
    ids = w.body.upcoming.map((x: { id: string }) => x.id);
  });

  it("gives the rotating-QR secret only to the owner, only inside 72 hours", async () => {
    const s = await t.http().get(`/v1/me/tickets/${ids[0]}/qr-seed`).set(bearer(fan)).expect(200);
    expect(s.body).toMatchObject({ ticketId: ids[0], periodSec: 20 });
    expect(s.body.secret).toMatch(/^[\w-]{43}$/);
    const other = await login(t, "someone@else.com");
    await t.http().get(`/v1/me/tickets/${ids[0]}/qr-seed`).set(bearer(other)).expect(404);

    await t
      .http()
      .patch(`/v1/events/${eventId}`)
      .set(bearer(olu))
      .send({ startsAt: iso(24 * 10), endsAt: iso(24 * 10 + 8) })
      .expect(200);
    const early = await t
      .http()
      .get(`/v1/me/tickets/${ids[0]}/qr-seed`)
      .set(bearer(fan))
      .expect(409);
    expect(early.body.opensAt).toBeTruthy();
    await t
      .http()
      .patch(`/v1/events/${eventId}`)
      .set(bearer(olu))
      .send({ startsAt: iso(24), endsAt: iso(32) })
      .expect(200);
  });

  it("updates profile and marketing consent", async () => {
    await t.http().patch("/v1/me").set(bearer(fan)).send({ name: "Sipho N." }).expect(200);
    const c = await t
      .http()
      .put("/v1/me/consents")
      .set(bearer(fan))
      .send({ channel: "email", purpose: "marketing", state: "opt_in" })
      .expect(200);
    expect(c.body).toEqual([
      expect.objectContaining({ channel: "email", purpose: "marketing", state: "opt_in" }),
    ]);
  });

  describe("gate scanning (Req 3.4, 6.2)", () => {
    let secret: string;

    it("admits a live rotating code once, then handles exit and re-entry", async () => {
      secret = (await t.http().get(`/v1/me/tickets/${ids[0]}/qr-seed`).set(bearer(fan)).expect(200))
        .body.secret;
      const code = await rotatingPayload(secret, ids[0]!, Date.now(), 20);
      expect((await scan(olu, gate.Main!, code).expect(200)).body).toMatchObject({
        result: "admitted",
        ticket: { ticketType: "General", holder: "Sipho Ndlovu" },
      });
      const again = await scan(olu, gate.Main!, code).expect(200);
      expect(again.body.result).toBe("duplicate");
      expect(again.body.reason).toContain("Main");
      expect((await scan(olu, gate.Main!, code, "out").expect(200)).body.result).toBe("exit");
      expect((await scan(olu, gate.Main!, code).expect(200)).body.result).toBe("admitted");
    });

    it("rejects screenshots of old codes and forged codes", async () => {
      const oldStep = qrStep(Date.now(), 20) - 5;
      const old = `TKT1.${ids[0]}.${oldStep}.${await rotatingCode(secret, ids[0]!, oldStep)}`;
      expect((await scan(olu, gate.Main!, old).expect(200)).body.result).toBe("expired_qr");
      const forged = `TKT1.${ids[1]}.${qrStep(Date.now(), 20)}.AAAAAAAAAAAAAA`;
      expect((await scan(olu, gate.Main!, forged).expect(200)).body.result).toBe("invalid");
      expect((await scan(olu, gate.Main!, "hello-not-a-ticket").expect(200)).body.result).toBe(
        "invalid",
      );
    });

    it("accepts the static PDF/WhatsApp QR until the ticket is re-issued", async () => {
      const pdfQr = staticQrPayload(ids[1]!, 1, t.config.qrSigningKey);
      expect((await scan(olu, gate.Main!, pdfQr).expect(200)).body.result).toBe("admitted");
      await t.db.query("UPDATE tickets SET secret_version = 2 WHERE id = $1", [ids[1]]);
      const r = await scan(olu, gate.Main!, pdfQr).expect(200);
      expect(r.body).toMatchObject({ result: "rejected" });
      expect(r.body.reason).toContain("replaced");
    });

    it("sends people to the right gate (Req 6.2.8)", async () => {
      const code = await rotatingPayload(secret, ids[0]!, Date.now(), 20);
      const r = await scan(olu, gate.VIP!, code).expect(200);
      expect(r.body).toMatchObject({ result: "wrong_gate", correctGates: ["Main"] });
    });

    it("a gate-scoped scanner can only scan at its gate (Req 1.4.4)", async () => {
      const roles = await t.http().get("/v1/roles").set(bearer(olu)).expect(200);
      const scannerRole = roles.body.find((r: { name: string }) => r.name === "Gate Scanner").id;
      await t
        .http()
        .post("/v1/members")
        .set(bearer(olu))
        .send({
          email: "gate@olu.co.za",
          roleId: scannerRole,
          scope: { eventIds: [eventId], gateIds: [gate.Main] },
        })
        .expect(201);
      const g = await login(t, "gate@olu.co.za");
      const code = await rotatingPayload(secret, ids[0]!, Date.now(), 20);
      expect((await scan(g, gate.Main!, code).expect(200)).body.result).toBe("duplicate");
      await scan(g, gate.VIP!, code).expect(403);
      await t.http().get("/v1/dashboard").set(bearer(g)).expect(403);
    });
  });
});

describe("dashboards (Req 1.3.5, 1.2.1)", () => {
  it("shows the organizer sales, net from the ledger, check-ins and channels", async () => {
    const d = await t.http().get("/v1/dashboard").set(bearer(olu)).expect(200);
    const e = d.body.events.find((x: { id: string }) => x.id === eventId);
    expect(e).toMatchObject({ sold: 2, checkedIn: 2, channels: { web: 1 } });
    expect(e.grossMinor).toBeGreaterThan(40000);
    expect(e.netMinor).toBe(40000 - 800); // face value minus 2% commission
    expect(d.body.totals.sold).toBe(2);
  });

  it("gives platform admins GMV, platform revenue and tenant counts", async () => {
    const pre = await login(t, "root@gate.platform");
    await t.db.query("UPDATE users SET is_platform_admin = true WHERE id = $1", [pre.userId]);
    const admin = await withMfa(t, await login(t, "root@gate.platform"));
    const o = await t.http().get("/v1/admin/overview").set(bearer(admin)).expect(200);
    const zar = o.body.byCurrency.find((c: { currency: string }) => c.currency === "ZAR");
    expect(zar.ordersPaid).toBe(1);
    expect(zar.platformRevenueMinor).toBeGreaterThan(0);
    expect(o.body.tenants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "organizer", verification_status: "approved" }),
      ]),
    );
    await t.http().get("/v1/admin/overview").set(bearer(olu)).expect(403);
  });
});
