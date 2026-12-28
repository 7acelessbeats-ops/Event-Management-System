import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pfSignature } from "../src/payments/providers/payfast.js";
import { stripeSignature } from "../src/payments/providers/stripe.js";
import { CheckoutService } from "../src/payments/checkout.service.js";
import { HoldsService } from "../src/inventory/holds.service.js";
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
let oluMfa: Session;
let eventId: string;
const tt: Record<string, string> = {};
let parking: string;

const buyer = { name: "Thandi Mokoena", email: "thandi@example.com", phone: "+27821112222" };

async function holdAndOrder(ticket: string, qty = 2, extra: Record<string, unknown>[] = []) {
  const h = await t
    .http()
    .post("/v1/holds")
    .send({
      eventId,
      channel: "web",
      items: [{ type: "ga", ticketTypeId: tt[ticket], quantity: qty }, ...extra],
    })
    .expect(201);
  const o = await t
    .http()
    .post("/v1/checkout")
    .send({ holdId: h.body.holdId, holdToken: h.body.holdToken, buyer })
    .expect(201);
  return {
    hold: h.body,
    order: o.body as { orderId: string; orderToken: string; totalMinor: number },
  };
}

let sessionSeq = 0;
function stubStripeSession() {
  const id = `cs_test_${++sessionSeq}`;
  t.httpOut.on(
    (u, i) => u.endsWith("/checkout/sessions") && i?.method === "POST",
    () =>
      new Response(JSON.stringify({ id, url: `https://checkout.stripe.com/c/pay/${id}` }), {
        status: 200,
      }),
  );
  return id;
}

function stripeWebhook(
  payload: Record<string, unknown>,
  opts: { secret?: string; ts?: number } = {},
) {
  const raw = JSON.stringify(payload);
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  const sig = stripeSignature(opts.secret ?? t.config.stripe.webhookSecret, ts, raw);
  return t
    .http()
    .post("/webhooks/payments/stripe")
    .set("content-type", "application/json")
    .set("stripe-signature", `t=${ts},v1=${sig}`)
    .send(raw);
}

const paidEvent = (
  sessionId: string,
  intentId: string,
  amount: number,
  id = `evt_${sessionId}`,
) => ({
  id,
  type: "checkout.session.completed",
  data: {
    object: {
      id: sessionId,
      client_reference_id: intentId,
      payment_status: "paid",
      amount_total: amount,
    },
  },
});

async function ledgerBalanced() {
  const r = await t.db.query<{ d: string; c: string }>(
    "SELECT sum(amount_minor) FILTER (WHERE direction = 'debit') AS d, sum(amount_minor) FILTER (WHERE direction = 'credit') AS c FROM ledger_entries",
  );
  return { debits: Number(r.rows[0]!.d), credits: Number(r.rows[0]!.c) };
}

beforeAll(async () => {
  t = await createTestApp();
  olu = await login(t, "olu@pay.co.za");
  await createTenant(t, olu, "olu-pay");
  await t.db.query("UPDATE tenants SET verification_status = 'approved' WHERE slug = 'olu-pay'");
  const e = await t
    .http()
    .post("/v1/events")
    .set(bearer(olu))
    .send({
      title: "Jazz on the Lake",
      sector: "music",
      startsAt: "2027-05-01T18:00:00+02:00",
      endsAt: "2027-05-01T23:00:00+02:00",
    })
    .expect(201);
  eventId = e.body.id;
  for (const [name, cap, price] of [
    ["General", 500, 30000],
    ["Tiny", 1, 10000],
    ["Absorbed", 100, 20000],
  ] as const) {
    tt[name] = (
      await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({
          name,
          kind: "ga",
          capacity: cap,
          feeMode: name === "Absorbed" ? "absorb" : "pass_on",
          windows: [{ label: "Std", priceMinor: price }],
        })
        .expect(201)
    ).body.id;
  }
  parking = (
    await t
      .http()
      .post(`/v1/events/${eventId}/add-ons`)
      .set(bearer(olu))
      .send({ name: "Parking", kind: "parking", priceMinor: 5000, stock: 10 })
      .expect(201)
  ).body.id;
  await t.http().post(`/v1/events/${eventId}/publish`).set(bearer(olu)).send({}).expect(200);
  oluMfa = await withMfa(t, olu);
});
afterAll(() => t.close());

describe("checkout (Req 1.5.1, 3.2.6)", () => {
  it("turns a hold into an order with the hold's prices", async () => {
    const { hold, order } = await holdAndOrder("General", 2, [
      { type: "add_on", addOnId: parking, quantity: 1 },
    ]);
    // 2 × R300 + fee (R5 + 3% = R14) each + R50 parking.
    expect(order).toMatchObject({
      status: "pending_payment",
      totalMinor: 60000 + 2800 + 5000,
      currency: "ZAR",
    });
    expect(hold.pricing.totalMinor).toBe(order.totalMinor);
    await t
      .http()
      .post("/v1/checkout")
      .send({ holdId: hold.holdId, holdToken: hold.holdToken, buyer })
      .expect(409);
    await t
      .http()
      .post("/v1/checkout")
      .send({ holdId: hold.holdId, holdToken: "x".repeat(43), buyer })
      .expect(404);
  });

  it("starting payment extends the hold once by 5 minutes", async () => {
    const { hold, order } = await holdAndOrder("General", 1);
    stubStripeSession();
    const p = await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-intents`)
      .set("x-order-token", order.orderToken)
      .send({ provider: "stripe" })
      .expect(201);
    expect(p.body.redirectUrl).toMatch(/^https:\/\/checkout\.stripe\.com/);
    const h = await t
      .http()
      .get(`/v1/holds/${hold.holdId}`)
      .set("x-hold-token", hold.holdToken)
      .expect(200);
    expect(h.body.extended).toBe(true);
    expect(new Date(h.body.expiresAt).getTime() - new Date(hold.expiresAt).getTime()).toBe(
      5 * 60_000,
    );
    const sent = t.httpOut.callsTo(/checkout\/sessions/).at(-1)!;
    expect(sent.body).toContain(
      `line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=${order.totalMinor}`,
    );
    expect((sent.init?.headers as Record<string, string>)["idempotency-key"]).toBe(p.body.intentId);
  });
});

describe("Stripe webhooks (Req 5.1.4, 5.2.1)", () => {
  it("pays the order once, issues tickets and posts a balanced ledger", async () => {
    const { order } = await holdAndOrder("General", 2);
    const sid = stubStripeSession();
    const p = await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-intents`)
      .set("x-order-token", order.orderToken)
      .send({ provider: "stripe" })
      .expect(201);

    const ok = await stripeWebhook(paidEvent(sid, p.body.intentId, order.totalMinor)).expect(200);
    expect(ok.body.outcome).toBe("paid");
    const dup = await stripeWebhook(paidEvent(sid, p.body.intentId, order.totalMinor)).expect(200);
    expect(dup.body.duplicate).toBe(true);

    const o = await t
      .http()
      .get(`/v1/orders/${order.orderId}`)
      .set("x-order-token", order.orderToken)
      .expect(200);
    expect(o.body.status).toBe("paid");
    expect(o.body.tickets).toHaveLength(2);
    const pool = await t.db.query<{ held: number; sold: number }>(
      "SELECT held, sold FROM ga_pools WHERE ticket_type_id = $1",
      [tt.General],
    );
    expect(pool.rows[0]!.sold).toBe(2);

    const b = await ledgerBalanced();
    expect(b.debits).toBe(b.credits);
    // Organizer gets face value minus 2% commission (free plan); the platform keeps the fees.
    const olu2 = oluMfa;
    const bal = await t.http().get("/v1/finance/balances").set(bearer(olu2)).expect(200);
    expect(
      bal.body.find((x: { code: string }) => x.code === "organizer_payable").balanceMinor,
    ).toBe(60000 - 1200);

    const pdf = await t
      .http()
      .get(`/v1/orders/${order.orderId}/tickets/${o.body.tickets[0].id}/pass.pdf`)
      .set("x-order-token", order.orderToken)
      .expect(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.body.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("rejects bad or stale signatures and wrong amounts", async () => {
    await stripeWebhook(paidEvent("cs_x", "00000000-0000-4000-8000-000000000000", 1), {
      secret: "whsec_wrong",
    }).expect(401);
    await stripeWebhook(paidEvent("cs_x", "00000000-0000-4000-8000-000000000000", 1), {
      ts: Math.floor(Date.now() / 1000) - 3600,
    }).expect(401);
    const { order } = await holdAndOrder("General", 1);
    const sid = stubStripeSession();
    const p = await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-intents`)
      .set("x-order-token", order.orderToken)
      .send({ provider: "stripe" })
      .expect(201);
    const r = await stripeWebhook(paidEvent(sid, p.body.intentId, 100)).expect(200);
    expect(r.body.outcome).toBe("amount_mismatch");
    const o = await t
      .http()
      .get(`/v1/orders/${order.orderId}`)
      .set("x-order-token", order.orderToken)
      .expect(200);
    expect(o.body.status).toBe("pending_payment");
  });
});

describe("PayFast ITN (Req 4.2.4, 5.1.4)", () => {
  it("signs the payment form and accepts a valid, server-confirmed ITN", async () => {
    const { order } = await holdAndOrder("General", 1);
    const p = await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-intents`)
      .set("x-order-token", order.orderToken)
      .send({ provider: "payfast" })
      .expect(201);
    expect(p.body.redirectUrl).toBe("https://sandbox.payfast.co.za/eng/process");
    const fields: [string, string][] = p.body.formFields;
    const sig = fields.find(([k]) => k === "signature")![1];
    expect(sig).toBe(pfSignature(fields, t.config.payfast.passphrase));
    expect(Object.fromEntries(fields).amount).toBe((order.totalMinor / 100).toFixed(2));

    t.httpOut.on(/\/eng\/query\/validate$/, () => new Response("VALID"));
    const itn: [string, string][] = [
      ["m_payment_id", p.body.intentId],
      ["pf_payment_id", "1089250"],
      ["payment_status", "COMPLETE"],
      ["item_name", "Jazz on the Lake tickets"],
      ["amount_gross", (order.totalMinor / 100).toFixed(2)],
      ["amount_fee", "-9.13"],
      ["amount_net", "300.00"],
      ["custom_str1", order.orderId],
      ["merchant_id", t.config.payfast.merchantId],
    ];
    const body = new URLSearchParams([
      ...itn,
      ["signature", pfSignature(itn, t.config.payfast.passphrase)],
    ]).toString();
    const r = await t
      .http()
      .post("/webhooks/payments/payfast")
      .set("content-type", "application/x-www-form-urlencoded")
      .send(body)
      .expect(200);
    expect(r.body.outcome).toBe("paid");

    const forged = new URLSearchParams([...itn, ["signature", "0".repeat(32)]]).toString();
    await t
      .http()
      .post("/webhooks/payments/payfast")
      .set("content-type", "application/x-www-form-urlencoded")
      .send(forged)
      .expect(401);
  });

  it("refuses an ITN that PayFast does not confirm", async () => {
    t.httpOut.on(/\/eng\/query\/validate$/, () => new Response("INVALID"));
    const itn: [string, string][] = [
      ["m_payment_id", "x"],
      ["pf_payment_id", "9"],
      ["payment_status", "COMPLETE"],
      ["amount_gross", "1.00"],
    ];
    const body = new URLSearchParams([
      ...itn,
      ["signature", pfSignature(itn, t.config.payfast.passphrase)],
    ]).toString();
    await t
      .http()
      .post("/webhooks/payments/payfast")
      .set("content-type", "application/x-www-form-urlencoded")
      .send(body)
      .expect(401);
    t.httpOut.on(/\/eng\/query\/validate$/, () => new Response("VALID"));
  });
});

describe("late payments (Req 3.2.7, 3.2.8)", () => {
  it("completes when the lapsed seats are still free", async () => {
    const { hold, order } = await holdAndOrder("Tiny", 1);
    const sid = stubStripeSession();
    const p = await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-intents`)
      .set("x-order-token", order.orderToken)
      .send({ provider: "stripe" })
      .expect(201);
    await t.db.query("UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1", [
      hold.holdId,
    ]);
    await t.app.get(HoldsService).sweepExpired();
    const r = await stripeWebhook(paidEvent(sid, p.body.intentId, order.totalMinor)).expect(200);
    expect(r.body.outcome).toBe("paid");
  });

  it("refunds in full and tells the buyer when someone else took the seats", async () => {
    // Free the only Tiny ticket again by refunding the order above.
    const olu2 = oluMfa;
    const paid = await t.db.query<{ id: string }>(
      "SELECT o.id FROM orders o JOIN order_items i ON i.order_id = o.id WHERE i.ticket_type_id = $1 AND o.status = 'paid'",
      [tt.Tiny],
    );
    t.httpOut.json(/\/checkout\/sessions\/cs_test_\d+$/, { payment_intent: "pi_123" });
    t.httpOut.json(/\/v1\/refunds$/, { id: "re_1" });
    await t
      .http()
      .post(`/v1/orders/${paid.rows[0]!.id}/refunds`)
      .set(bearer(olu2))
      .send({ reason: "Organizer freed the seat" })
      .expect(201);

    const a = await holdAndOrder("Tiny", 1);
    const sid = stubStripeSession();
    const pa = await t
      .http()
      .post(`/v1/orders/${a.order.orderId}/payment-intents`)
      .set("x-order-token", a.order.orderToken)
      .send({ provider: "stripe" })
      .expect(201);
    await t.db.query("UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1", [
      a.hold.holdId,
    ]);
    await t.app.get(HoldsService).sweepExpired();
    await holdAndOrder("Tiny", 1); // a second buyer takes the last ticket

    const refundsBefore = t.httpOut.callsTo(/\/v1\/refunds$/).length;
    const r = await stripeWebhook(paidEvent(sid, pa.body.intentId, a.order.totalMinor)).expect(200);
    expect(r.body.outcome).toBe("refunded_inventory_gone");
    expect(t.httpOut.callsTo(/\/v1\/refunds$/).length).toBe(refundsBefore + 1);
    const o = await t
      .http()
      .get(`/v1/orders/${a.order.orderId}`)
      .set("x-order-token", a.order.orderToken)
      .expect(200);
    expect(o.body).toMatchObject({ status: "failed", tickets: [] });
    expect(t.notifier.last("payment_refunded", buyer.email)).toBeDefined();
    const pool = await t.db.query<{ held: number; sold: number; capacity: number }>(
      "SELECT held, sold, capacity FROM ga_pools WHERE ticket_type_id = $1",
      [tt.Tiny],
    );
    expect(pool.rows[0]!.held + pool.rows[0]!.sold).toBeLessThanOrEqual(1);
  });
});

describe("one-time payment links (Req 4.2.3, 4.2.7)", () => {
  it("opens, starts once, then reports expired", async () => {
    const { order } = await holdAndOrder("General", 1);
    const l = await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-links`)
      .set("x-order-token", order.orderToken)
      .expect(201);
    const token = l.body.url.split("/").pop();
    const open = await t.http().get(`/v1/pay/links/${token}`).expect(200);
    expect(open.body).toMatchObject({
      orderId: order.orderId,
      totalMinor: order.totalMinor,
      event: { title: "Jazz on the Lake" },
    });
    stubStripeSession();
    await t.http().post(`/v1/pay/links/${token}/start`).send({ provider: "stripe" }).expect(201);
    const again = await t
      .http()
      .post(`/v1/pay/links/${token}/start`)
      .send({ provider: "stripe" })
      .expect(410);
    expect(again.body.code).toBe("HOLD_EXPIRED");
    await t.http().get(`/v1/pay/links/${token}`).expect(410);
  });
});

describe("refunds and ledger (Req 5.2.4, 5.2.5)", () => {
  it("partial then full refund reverse the ledger in proportion and free the tickets", async () => {
    const { order } = await holdAndOrder("Absorbed", 2);
    const sid = stubStripeSession();
    const p = await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-intents`)
      .set("x-order-token", order.orderToken)
      .send({ provider: "stripe" })
      .expect(201);
    await stripeWebhook(paidEvent(sid, p.body.intentId, order.totalMinor)).expect(200);
    expect(order.totalMinor).toBe(40000); // fees absorbed: buyer pays face value only

    const olu2 = oluMfa;
    t.httpOut.json(/\/checkout\/sessions\/cs_test_\d+$/, { payment_intent: "pi_abs" });
    t.httpOut.json(/\/v1\/refunds$/, { id: "re_2" });
    const scanner = await t.http().get("/v1/roles").set(bearer(olu2)).expect(200);
    expect(scanner.body.length).toBeGreaterThan(0);
    const part = await t
      .http()
      .post(`/v1/orders/${order.orderId}/refunds`)
      .set(bearer(olu2))
      .send({ amountMinor: 10000, reason: "Goodwill" })
      .expect(201);
    expect(part.body.status).toBe("partially_refunded");
    await t
      .http()
      .post(`/v1/orders/${order.orderId}/refunds`)
      .set(bearer(olu2))
      .send({ amountMinor: 40000, reason: "Too much" })
      .expect(422);
    const full = await t
      .http()
      .post(`/v1/orders/${order.orderId}/refunds`)
      .set(bearer(olu2))
      .send({ reason: "Event moved" })
      .expect(201);
    expect(full.body).toMatchObject({ status: "refunded", amountMinor: 30000 });

    const b = await ledgerBalanced();
    expect(b.debits).toBe(b.credits);
    const net = await t.db.query<{ n: string }>(
      `SELECT sum(CASE WHEN e.direction = 'debit' THEN e.amount_minor ELSE -e.amount_minor END) AS n
         FROM ledger_entries e JOIN ledger_transactions lt ON lt.id = e.transaction_id JOIN ledger_accounts a ON a.id = e.account_id
        WHERE lt.order_id = $1 AND a.code LIKE 'gateway_clearing:%'`,
      [order.orderId],
    );
    expect(Number(net.rows[0]!.n)).toBe(0); // all money in for this order went back out
    const o = await t
      .http()
      .get(`/v1/orders/${order.orderId}`)
      .set("x-order-token", order.orderToken)
      .expect(200);
    expect(o.body.tickets.every((x: { status: string }) => x.status === "refunded")).toBe(true);
  });

  it("a sub-user without order.refund cannot refund", async () => {
    const roles = await t.http().get("/v1/roles").set(bearer(oluMfa)).expect(200);
    const em = roles.body.find((r: { name: string }) => r.name === "Event Manager").id;
    await t
      .http()
      .post("/v1/members")
      .set(bearer(oluMfa))
      .send({ email: "em@pay.co.za", roleId: em })
      .expect(201);
    const em1 = await login(t, "em@pay.co.za");
    await t
      .http()
      .post(`/v1/orders/00000000-0000-4000-8000-000000000000/refunds`)
      .set(bearer(em1))
      .send({ reason: "nope nope" })
      .expect(403);
  });

  it("the database refuses an unbalanced ledger transaction", async () => {
    const tenant = (
      await t.db.query<{ id: string }>("SELECT id FROM tenants WHERE slug = 'olu-pay'")
    ).rows[0]!.id;
    const acct = (await t.db.query<{ id: string }>("SELECT id FROM ledger_accounts LIMIT 1"))
      .rows[0]!.id;
    await expect(
      t.db.transaction(async (tx) => {
        const r = await tx.query<{ id: string }>(
          "INSERT INTO ledger_transactions (tenant_id, kind, idempotency_key) VALUES ($1, 'test', 'bad-1') RETURNING id",
          [tenant],
        );
        await tx.query(
          "INSERT INTO ledger_entries (tenant_id, transaction_id, account_id, direction, amount_minor) VALUES ($1, $2, $3, 'debit', 100)",
          [tenant, r.rows[0]!.id, acct],
        );
      }),
    ).rejects.toThrow(/unbalanced/);
  });
});

describe("missed webhooks (Req 5.1.5)", () => {
  it("polls the gateway and completes the order", async () => {
    const { order } = await holdAndOrder("General", 1);
    const sid = stubStripeSession();
    await t
      .http()
      .post(`/v1/orders/${order.orderId}/payment-intents`)
      .set("x-order-token", order.orderToken)
      .send({ provider: "stripe" })
      .expect(201);
    await t.db.query(
      "UPDATE payment_intents SET updated_at = now() - interval '20 minutes' WHERE provider_ref = $1",
      [sid],
    );
    t.httpOut.json(new RegExp(`/checkout/sessions/${sid}$`), {
      status: "complete",
      payment_status: "paid",
      payment_intent: "pi_poll",
    });
    const n = await t.app.get(CheckoutService).pollStale();
    expect(n).toBeGreaterThanOrEqual(1);
    const o = await t
      .http()
      .get(`/v1/orders/${order.orderId}`)
      .set("x-order-token", order.orderToken)
      .expect(200);
    expect(o.body.status).toBe("paid");
  });
});
