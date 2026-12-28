/* eslint-disable @typescript-eslint/no-explicit-any -- Cloud API payloads are loosely shaped in assertions */
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { metaSignature, flowToken } from "../src/whatsapp/crypto.js";
import { WaIngress } from "../src/whatsapp/ingress.service.js";
import { WaSender } from "../src/whatsapp/sender.service.js";
import { WaDelivery } from "../src/whatsapp/delivery.service.js";
import { WaWorker } from "../src/whatsapp/worker.js";
import { stripeSignature } from "../src/payments/providers/stripe.js";
import { bearer, createTenant, createTestApp, login, withMfa, type TestApp } from "./helpers.js";

let t: TestApp;
let eventId: string;
const tt: Record<string, string> = {};
const PHONE = "27820001111";
let msgSeq = 0;
let waSeq = 0;
let mediaSeq = 0;
let graphStatus = 200;
let graphError: { code: number; message: string } | null = null;

const ingress = () => t.app.get(WaIngress);
const sender = () => t.app.get(WaSender);

function signed(path: string, body: unknown) {
  const raw = JSON.stringify(body);
  return t
    .http()
    .post(path)
    .set("content-type", "application/json")
    .set("x-hub-signature-256", metaSignature(t.config.whatsapp.appSecret, raw))
    .send(raw);
}

function webhook(value: Record<string, unknown>) {
  return signed("/webhooks/whatsapp", {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: t.config.whatsapp.phoneNumberId },
              ...value,
            },
          },
        ],
      },
    ],
  });
}

async function say(msg: Record<string, unknown>, from = PHONE) {
  const id = `wamid.in.${++msgSeq}`;
  await webhook({
    contacts: [{ wa_id: from, profile: { name: "Thandi Mokoena" } }],
    messages: [{ id, from, timestamp: "1", ...msg }],
  }).expect(200);
  await ingress().drain();
  return id;
}
const text = (body: string, from?: string) => say({ type: "text", text: { body } }, from);
const tap = (id: string, from?: string) =>
  say(
    { type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: id } } },
    from,
  );
const pick = (id: string, from?: string) =>
  say(
    { type: "interactive", interactive: { type: "list_reply", list_reply: { id, title: id } } },
    from,
  );

async function lastOut(phone = `+${PHONE}`) {
  const r = await t.db.query<{
    payload: Record<string, any>;
    status: string;
    purpose: string;
    id: string;
  }>(
    "SELECT id, payload, status::text, purpose FROM wa_outbound WHERE phone_e164 = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
    [phone],
  );
  return r.rows[0]!;
}

beforeAll(async () => {
  t = await createTestApp();
  // Meta Graph API stub.
  t.httpOut.on(/\/messages$/, () =>
    graphError
      ? new Response(JSON.stringify({ error: graphError }), { status: graphStatus })
      : new Response(JSON.stringify({ messages: [{ id: `wamid.out.${++waSeq}` }] }), {
          status: 200,
        }),
  );
  t.httpOut.on(
    /\/media$/,
    () => new Response(JSON.stringify({ id: `media-${++mediaSeq}` }), { status: 200 }),
  );

  const olu = await login(t, "olu@wa.co.za");
  await createTenant(t, olu, "olu-wa");
  await t.db.query("UPDATE tenants SET verification_status = 'approved' WHERE slug = 'olu-wa'");
  eventId = (
    await t
      .http()
      .post("/v1/events")
      .set(bearer(olu))
      .send({
        title: "Durban Jazz Night",
        description: "Live jazz on the beachfront",
        sector: "music",
        startsAt: "2027-07-01T19:00:00+02:00",
        endsAt: "2027-07-01T23:00:00+02:00",
      })
      .expect(201)
  ).body.id;
  for (const [name, cap] of [
    ["General", 300],
    ["Last one", 1],
  ] as const) {
    tt[name] = (
      await t
        .http()
        .post(`/v1/events/${eventId}/ticket-types`)
        .set(bearer(olu))
        .send({ name, kind: "ga", capacity: cap, windows: [{ label: "Std", priceMinor: 25000 }] })
        .expect(201)
    ).body.id;
  }
  await t.http().post(`/v1/events/${eventId}/publish`).set(bearer(olu)).send({}).expect(200);
  await t.db.query(
    "UPDATE wa_templates SET status = 'approved' WHERE name IN ('order_confirmation', 'hold_reminder')",
  );
});
afterAll(() => t.close());

describe("webhook security (Req 4.4.1–4.4.5)", () => {
  it("answers Meta's verification challenge only with the right token", async () => {
    const ok = await t
      .http()
      .get("/webhooks/whatsapp")
      .query({
        "hub.mode": "subscribe",
        "hub.verify_token": "dev-verify-token",
        "hub.challenge": "12345",
      })
      .expect(200);
    expect(ok.text).toBe("12345");
    await t
      .http()
      .get("/webhooks/whatsapp")
      .query({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "1" })
      .expect(403);
  });

  it("rejects bad signatures and drops duplicate deliveries", async () => {
    await t
      .http()
      .post("/webhooks/whatsapp")
      .set("x-hub-signature-256", "sha256=" + "0".repeat(64))
      .send({ entry: [] })
      .expect(401);
    const body = {
      contacts: [],
      messages: [{ id: "wamid.dup.1", from: PHONE, type: "text", text: { body: "hi" } }],
    };
    const a = await webhook(body).expect(200);
    const b = await webhook(body).expect(200);
    expect(a.body).toEqual({ accepted: 1, duplicates: 0 });
    expect(b.body).toEqual({ accepted: 0, duplicates: 1 });
    await ingress().drain();
    const { rows } = await t.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM wa_outbound WHERE phone_e164 = $1",
      [`+${PHONE}`],
    );
    expect(rows[0]!.n).toBe(1); // one menu reply, not two
  });
});

describe("discovery and booking in chat (Req 4.1, 4.2)", () => {
  let payUrl: string;

  it("greets with a menu and records consent", async () => {
    await text("hello");
    const m = await lastOut();
    expect(m.payload.interactive.type).toBe("button");
    expect(m.payload.interactive.body.text).toContain("Thandi");
    const c = await t.db.query(
      "SELECT 1 FROM consents WHERE phone_e164 = $1 AND channel = 'whatsapp'",
      [`+${PHONE}`],
    );
    expect(c.rows).toHaveLength(1);
  });

  it("finds events by keyword and city, then shows live availability", async () => {
    await text("jazz durban");
    const list = await lastOut();
    expect(list.payload.interactive.type).toBe("list");
    const row = list.payload.interactive.action.sections[0].rows[0];
    expect(row).toMatchObject({ id: `ev:${eventId}`, title: "Durban Jazz Night" });
    expect(row.description).toContain("R");

    await pick(`ev:${eventId}`);
    const d = await lastOut();
    expect(d.payload.interactive.body.text).toContain("*General*");
    expect(d.payload.interactive.body.text).toContain("300 left");
    expect(d.payload.interactive.body.text).toContain("Few left"); // "Last one"
    expect(d.payload.interactive.action.buttons[0].reply.id).toBe(`buy:${eventId}`);

    await text("rugby in mars");
    expect((await lastOut()).payload.interactive.body.text).toContain("No upcoming events");
  });

  it("reserves with the same 10-minute hold and sends a one-time pay link", async () => {
    await tap(`buy:${eventId}`);
    expect((await lastOut()).payload.interactive.type).toBe("list");
    await pick(`tt:${eventId}:${tt.General}`);
    await tap(`q:${eventId}:${tt.General}:2`);
    const cta = await lastOut();
    expect(cta.payload.interactive.type).toBe("cta_url");
    payUrl = cta.payload.interactive.action.parameters.url;
    expect(payUrl).toMatch(/\/pay\/l\/[\w-]{43}$/);
    expect(cta.payload.interactive.body.text).toMatch(/R\s525,00/); // 2 × (R250 + R12.50 fee)
    const h = await t.db.query<{ channel: string; phone_e164: string; mins: number }>(
      "SELECT channel::text, phone_e164, extract(epoch FROM expires_at - created_at) / 60 AS mins FROM holds ORDER BY created_at DESC LIMIT 1",
    );
    expect(h.rows[0]).toMatchObject({ channel: "whatsapp", phone_e164: `+${PHONE}` });
    expect(Math.round(h.rows[0]!.mins)).toBe(10);
  });

  it("loses a race to a web buyer gracefully (Req 4.2.2)", async () => {
    await t
      .http()
      .post("/v1/holds")
      .send({
        eventId,
        channel: "web",
        items: [{ type: "ga", ticketTypeId: tt["Last one"], quantity: 1 }],
      })
      .expect(201);
    await tap(`q:${eventId}:${tt["Last one"]}:1`);
    const r = await t.db.query<{ payload: Record<string, any> }>(
      "SELECT payload FROM wa_outbound WHERE phone_e164 = $1 ORDER BY created_at DESC LIMIT 2",
      [`+${PHONE}`],
    );
    const texts = r.rows.map((x) => JSON.stringify(x.payload));
    expect(texts.some((s) => s.includes("just taken"))).toBe(true);
  });

  it("delivers QR + PDF in chat after payment, and tracks delivery (Req 4.2.5, 4.4.9)", async () => {
    const token = payUrl.split("/").pop()!;
    t.httpOut.on(
      (u, i) => u.endsWith("/checkout/sessions") && i?.method === "POST",
      () => new Response(JSON.stringify({ id: "cs_wa_1", url: "https://checkout.stripe.com/x" })),
    );
    const start = await t
      .http()
      .post(`/v1/pay/links/${token}/start`)
      .send({ provider: "stripe" })
      .expect(201);
    const order = await t.db.query<{ total_minor: string }>(
      "SELECT o.total_minor FROM orders o JOIN payment_intents i ON i.order_id = o.id WHERE i.id = $1",
      [start.body.intentId],
    );
    const raw = JSON.stringify({
      id: "evt_wa_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_wa_1",
          client_reference_id: start.body.intentId,
          payment_status: "paid",
          amount_total: Number(order.rows[0]!.total_minor),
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
    await t.app.get(WaDelivery).idle();

    const out = await t.db.query<{ id: string; purpose: string; payload: Record<string, any> }>(
      "SELECT id, purpose, payload FROM wa_outbound WHERE purpose IN ('ticket_image', 'ticket_delivery') ORDER BY created_at",
    );
    expect(out.rows.filter((r) => r.purpose === "ticket_image")).toHaveLength(2);
    expect(out.rows.filter((r) => r.purpose === "ticket_delivery")).toHaveLength(2);
    expect(out.rows[0]!.payload.image.id).toMatch(/^media-/);
    expect(t.httpOut.callsTo(/\/media$/).length).toBeGreaterThanOrEqual(4);

    await sender().flush();
    const sent = await t.db.query<{ meta_message_id: string; status: string }>(
      "SELECT meta_message_id, status::text FROM wa_outbound WHERE purpose = 'ticket_delivery' ORDER BY created_at",
    );
    expect(sent.rows.every((r) => r.status === "sent")).toBe(true);

    // Meta says the first PDF arrived and the second failed → SMS + email fallback for that one.
    await webhook({
      statuses: [
        { id: sent.rows[0]!.meta_message_id, status: "delivered", recipient_id: PHONE },
        {
          id: sent.rows[1]!.meta_message_id,
          status: "failed",
          recipient_id: PHONE,
          errors: [{ code: 131026 }],
        },
      ],
    }).expect(200);
    await ingress().drain();
    const after = await t.db.query<{ status: string }>(
      "SELECT status::text FROM wa_outbound WHERE purpose = 'ticket_delivery' ORDER BY created_at",
    );
    expect(after.rows.map((r) => r.status)).toEqual(["delivered", "fallback"]);
    expect(t.notifier.last("ticket_fallback", `+${PHONE}`)?.data.channel).toBe("sms");
  });

  it("re-sends tickets from 'my tickets' only to the owner (Req 4.3.7, 4.3.8)", async () => {
    await text("my tickets");
    const l = await lastOut();
    expect(l.payload.interactive.type).toBe("list");
    const tkId = l.payload.interactive.action.sections[0].rows[0].id;
    const before = (
      await t.db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM wa_outbound WHERE purpose = 'ticket_delivery'",
      )
    ).rows[0]!.n;
    await pick(tkId);
    const afterN = (
      await t.db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM wa_outbound WHERE purpose = 'ticket_delivery'",
      )
    ).rows[0]!.n;
    expect(afterN).toBe(before + 1);
    await pick(tkId, "27829999999"); // someone else
    expect((await lastOut("+27829999999")).payload.text.body).toContain("isn't linked");
  });

  it("STOP opts out of marketing (Req 4.4.7)", async () => {
    await text("STOP");
    const c = await t.db.query<{ marketing_opt_in: boolean; opted_out: boolean }>(
      "SELECT marketing_opt_in, opted_out_at IS NOT NULL AS opted_out FROM wa_contacts WHERE phone_e164 = $1",
      [`+${PHONE}`],
    );
    expect(c.rows[0]).toEqual({ marketing_opt_in: false, opted_out: true });
    const id = await sender().enqueue(
      `+${PHONE}`,
      { type: "text", text: { body: "Sale!" } },
      { purpose: "marketing" },
    );
    await sender().flush();
    const r = await t.db.query<{ status: string; error: { reason: string } }>(
      "SELECT status::text, error FROM wa_outbound WHERE id = $1",
      [id],
    );
    expect(r.rows[0]).toMatchObject({ status: "failed", error: { reason: "opted_out" } });
  });
});

describe("24-hour window, retries, dead letters (Req 4.4.8, 4.4.10, 4.4.11)", () => {
  it("outside the window only approved templates go", async () => {
    const phone = "+27820002222";
    await text("hi", phone.slice(1));
    await sender().flush();
    await t.db.query(
      "UPDATE wa_contacts SET last_inbound_at = now() - interval '25 hours' WHERE phone_e164 = $1",
      [phone],
    );
    const free = await sender().enqueue(
      phone,
      { type: "text", text: { body: "hello again" } },
      { purpose: "reply" },
    );
    const withTpl = await sender().enqueue(
      phone,
      { type: "text", text: { body: "your tickets" } },
      {
        purpose: "reply",
        fallbackTemplate: { name: "order_confirmation", params: ["Jazz", "Fri", "ABC"] },
      },
    );
    await sender().flush();
    const r = await t.db.query<{ id: string; status: string }>(
      "SELECT id, status::text FROM wa_outbound WHERE id = ANY($1::uuid[])",
      [[free, withTpl]],
    );
    expect(Object.fromEntries(r.rows.map((x) => [x.id, x.status]))).toEqual({
      [free]: "failed",
      [withTpl]: "sent",
    });
    const call = t.httpOut.callsTo(/\/messages$/).at(-1)!;
    expect(JSON.parse(call.body)).toMatchObject({
      type: "template",
      template: { name: "order_confirmation" },
    });
  });

  it("retries rate limits with backoff", async () => {
    graphStatus = 429;
    graphError = { code: 130429, message: "Rate limit hit" };
    const id = await sender().enqueue(
      `+${PHONE}`,
      { type: "text", text: { body: "x" } },
      { purpose: "reply" },
    );
    await t.db.query("UPDATE wa_contacts SET last_inbound_at = now() WHERE phone_e164 = $1", [
      `+${PHONE}`,
    ]);
    await sender().flush();
    graphError = null;
    const r = await t.db.query<{ status: string; attempts: number; later: boolean }>(
      "SELECT status::text, attempts, next_try_at > now() AS later FROM wa_outbound WHERE id = $1",
      [id],
    );
    expect(r.rows[0]).toEqual({ status: "queued", attempts: 1, later: true });
  });

  it("dead-letters a poison event and lets an admin replay it", async () => {
    await t.db.query(
      "INSERT INTO wa_inbound_events (meta_id, kind, payload, attempts) VALUES ('poison-1', 'message', '{}'::jsonb, 7)",
    );
    await ingress().drain();
    const pre = await login(t, "root@wa.platform");
    await t.db.query("UPDATE users SET is_platform_admin = true WHERE id = $1", [pre.userId]);
    const admin = await withMfa(t, await login(t, "root@wa.platform"));
    const dl = await t.http().get("/v1/admin/whatsapp/dead-letters").set(bearer(admin)).expect(200);
    expect(dl.body.map((d: { id: string }) => d.id)).toContain("poison-1");
    await t
      .http()
      .post("/v1/admin/whatsapp/dead-letters/poison-1/replay")
      .set(bearer(admin))
      .expect(200);
    const r = await t.db.query<{ dead: boolean; attempts: number }>(
      "SELECT dead, attempts FROM wa_inbound_events WHERE meta_id = 'poison-1'",
    );
    expect(r.rows[0]).toEqual({ dead: false, attempts: 0 });
  });

  it("nudges once when a WhatsApp hold has 2 minutes left (Req 4.2.8)", async () => {
    await tap(`q:${eventId}:${tt.General}:1`);
    await t.db.query(
      "UPDATE holds SET expires_at = now() + interval '90 seconds' WHERE channel = 'whatsapp' AND status = 'active'",
    );
    const n = await t.app.get(WaWorker).holdReminders();
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await t.app.get(WaWorker).holdReminders()).toBe(0);
    expect((await lastOut()).purpose).toBe("hold_reminder");
  });
});

describe("WhatsApp Flows endpoint (Req 4.1.4, 4.1.5)", () => {
  const pub = () => createPublicKey(t.config.whatsapp.flowPrivateKey);

  function encrypt(body: unknown) {
    const aesKey = randomBytes(16);
    const iv = randomBytes(16);
    const c = createCipheriv("aes-128-gcm", aesKey, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(body)), c.final(), c.getAuthTag()]);
    return {
      env: {
        encrypted_flow_data: ct.toString("base64"),
        encrypted_aes_key: publicEncrypt(
          { key: pub(), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
          aesKey,
        ).toString("base64"),
        initial_vector: iv.toString("base64"),
      },
      aesKey,
      iv,
    };
  }

  function decrypt(b64: string, aesKey: Buffer, iv: Buffer) {
    const buf = Buffer.from(b64, "base64");
    const d = createDecipheriv("aes-128-gcm", aesKey, Buffer.from(iv.map((x) => ~x & 0xff)));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return JSON.parse(
      Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString(),
    );
  }

  async function call(body: unknown) {
    const e = encrypt(body);
    const r = await signed("/wa/flows/endpoint", e.env).expect(200);
    return decrypt(r.text, e.aesKey, e.iv);
  }

  it("answers health checks", async () => {
    expect(await call({ version: "3.0", action: "ping" })).toEqual({ data: { status: "active" } });
  });

  it("serves live tiers, then holds tickets and sends the pay link", async () => {
    const phone = "+27820003333";
    await text("hi", phone.slice(1));
    const token = flowToken(t.config.whatsapp.appSecret, eventId, phone);
    const init = await call({ version: "3.0", action: "INIT", flow_token: token });
    expect(init.screen).toBe("TIERS");
    expect(init.data.event_title).toBe("Durban Jazz Night");
    expect(init.data.tiers.find((x: { id: string }) => x.id === tt.General).enabled).toBe(true);

    const done = await call({
      version: "3.0",
      action: "data_exchange",
      screen: "TIERS",
      flow_token: token,
      data: { ticket_type_id: tt.General, quantity: "3" },
    });
    expect(done.screen).toBe("SUCCESS");
    expect(done.data.extension_message_response.params.hold_id).toMatch(/[0-9a-f-]{36}/);
    expect((await lastOut(phone)).payload.interactive.type).toBe("cta_url");

    const soldOut = await call({
      version: "3.0",
      action: "data_exchange",
      screen: "TIERS",
      flow_token: token,
      data: { ticket_type_id: tt["Last one"], quantity: "1" },
    });
    expect(soldOut).toMatchObject({ screen: "TIERS", data: { has_error: true } });
  });

  it("rejects forged tokens, bad signatures, and wrong keys (421)", async () => {
    const e = encrypt({
      version: "3.0",
      action: "INIT",
      flow_token: `${eventId}.27820003333.${"A".repeat(22)}`,
    });
    await signed("/wa/flows/endpoint", e.env).expect(401);
    await t
      .http()
      .post("/wa/flows/endpoint")
      .set("x-hub-signature-256", "sha256=00")
      .send(e.env)
      .expect(401);
    const bad = { ...e.env, encrypted_aes_key: Buffer.from("nope").toString("base64") };
    await signed("/wa/flows/endpoint", bad).expect(421);
  });
});
