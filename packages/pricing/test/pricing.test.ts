import { describe, expect, it } from "vitest";
import {
  activePrice,
  quote,
  taxFor,
  ticketFee,
  type QuoteContext,
  type TicketTypeInput,
} from "../src/index.js";

const d = (s: string) => new Date(s);
const ctx = (over: Partial<QuoteContext> = {}): QuoteContext => ({
  now: d("2027-02-01T10:00:00Z"),
  currency: "ZAR",
  fee: { fixedMinor: 500, bps: 300 }, // R5 + 3%
  tax: { rateBps: 1500, inclusive: true },
  ...over,
});

const ga = (over: Partial<TicketTypeInput> = {}): TicketTypeInput => ({
  id: "ga",
  name: "General",
  kind: "ga",
  feeMode: "pass_on",
  maxPerOrder: 10,
  sold: 0,
  windows: [
    {
      id: "eb",
      label: "Early bird",
      priceMinor: 30000,
      endsAt: d("2027-02-15T00:00:00Z"),
      qtyThreshold: 100,
      priority: 0,
    },
    { id: "std", label: "Standard", priceMinor: 45000, priority: 1 },
  ],
  ...over,
});

describe("price windows (Req 3.1.2)", () => {
  it("uses early bird until the date or the quantity runs out", () => {
    expect(activePrice(ga(), d("2027-02-01T00:00:00Z"))?.window.id).toBe("eb");
    expect(activePrice(ga(), d("2027-02-16T00:00:00Z"))?.window.id).toBe("std");
    expect(activePrice(ga({ sold: 100 }), d("2027-02-01T00:00:00Z"))?.window.id).toBe("std");
  });

  it("is not on sale before the first window opens", () => {
    const tt = ga({
      windows: [
        {
          id: "w",
          label: "Main",
          priceMinor: 100,
          startsAt: d("2027-03-01T00:00:00Z"),
          priority: 0,
        },
      ],
    });
    expect(activePrice(tt, d("2027-02-01T00:00:00Z"))).toBeNull();
    expect(quote([tt], [], [{ ticketTypeId: "w", qty: 1 }], ctx()).ok).toBe(false);
    expect(quote([tt], [], [{ ticketTypeId: tt.id, qty: 1 }], ctx()).errors[0]?.code).toBe(
      "NOT_ON_SALE",
    );
  });
});

describe("fees and VAT (Req 3.1.7, 5.2.2)", () => {
  it("computes fee as fixed + %, none on free tickets, with a cap", () => {
    expect(ticketFee(30000, { fixedMinor: 500, bps: 300 })).toBe(1400);
    expect(ticketFee(0, { fixedMinor: 500, bps: 300 })).toBe(0);
    expect(ticketFee(1_000_000, { fixedMinor: 500, bps: 300, capMinor: 5000 })).toBe(5000);
  });

  it("splits 15% VAT inside an inclusive price, or adds it on top", () => {
    expect(taxFor(11500, { rateBps: 1500, inclusive: true })).toEqual({ gross: 11500, tax: 1500 });
    expect(taxFor(10000, { rateBps: 1500, inclusive: false })).toEqual({ gross: 11500, tax: 1500 });
  });

  it("passes fees on, or lets the organizer absorb them", () => {
    const on = quote([ga()], [], [{ ticketTypeId: "ga", qty: 2 }], ctx());
    expect(on).toMatchObject({
      ok: true,
      subtotalMinor: 60000,
      feesMinor: 2800,
      totalMinor: 62800,
      absorbedFeesMinor: 0,
    });
    const off = quote([ga({ feeMode: "absorb" })], [], [{ ticketTypeId: "ga", qty: 2 }], ctx());
    expect(off).toMatchObject({
      ok: true,
      totalMinor: 60000,
      feesMinor: 0,
      absorbedFeesMinor: 2800,
    });
  });

  it("totals always add up (property check)", () => {
    for (let i = 0; i < 300; i++) {
      const price = Math.floor(Math.random() * 500_000);
      const qty = 1 + Math.floor(Math.random() * 10);
      const inclusive = Math.random() < 0.5;
      const q = quote(
        [
          ga({
            windows: [{ id: "w", label: "x", priceMinor: price, priority: 0 }],
            feeMode: Math.random() < 0.5 ? "absorb" : "pass_on",
          }),
        ],
        [{ id: "park", name: "Parking", priceMinor: 5000, sold: 0 }],
        [
          { ticketTypeId: "ga", qty },
          { addOnId: "park", qty: 1 },
        ],
        ctx({ tax: { rateBps: 1500, inclusive } }),
      );
      expect(q.totalMinor).toBe(q.lines.reduce((a, l) => a + l.lineTotalMinor, 0));
      expect(q.taxMinor).toBeLessThanOrEqual(q.subtotalMinor);
      expect(Number.isInteger(q.totalMinor)).toBe(true);
    }
  });
});

describe("rules (Req 3.1.3)", () => {
  it("enforces per-order, per-account and min limits across merged lines", () => {
    const tt = ga({ maxPerOrder: 4, maxPerAccount: 6, rules: { minPerOrder: 2 } });
    expect(
      quote(
        [tt],
        [],
        [
          { ticketTypeId: "ga", qty: 3 },
          { ticketTypeId: "ga", qty: 2 },
        ],
        ctx(),
      ).errors.map((e) => e.code),
    ).toEqual(["MAX_PER_ORDER"]);
    expect(quote([tt], [], [{ ticketTypeId: "ga", qty: 1 }], ctx()).errors[0]?.code).toBe(
      "MIN_PER_ORDER",
    );
    const acct = quote(
      [tt],
      [],
      [{ ticketTypeId: "ga", qty: 3 }],
      ctx({ accountBought: new Map([["ga", 4]]) }),
    );
    expect(acct.errors[0]?.code).toBe("MAX_PER_ACCOUNT");
  });

  it("locks access-code tiers and requires a parent ticket", () => {
    const vip = ga({ id: "vip", name: "VIP", rules: { accessCodeRequired: true } });
    const park = ga({ id: "camp", name: "Camping", rules: { requiresAnyOf: ["ga"] } });
    expect(quote([vip], [], [{ ticketTypeId: "vip", qty: 1 }], ctx()).errors[0]?.code).toBe(
      "LOCKED",
    );
    expect(
      quote([vip], [], [{ ticketTypeId: "vip", qty: 1 }], ctx({ unlocked: new Set(["vip"]) })).ok,
    ).toBe(true);
    expect(quote([ga(), park], [], [{ ticketTypeId: "camp", qty: 1 }], ctx()).errors[0]?.code).toBe(
      "REQUIRES_TICKET",
    );
    expect(
      quote(
        [ga(), park],
        [],
        [
          { ticketTypeId: "camp", qty: 1 },
          { ticketTypeId: "ga", qty: 1 },
        ],
        ctx(),
      ).ok,
    ).toBe(true);
  });

  it("handles donations and add-on stock", () => {
    const don = ga({
      id: "don",
      kind: "donation",
      minDonationMinor: 5000,
      windows: [{ id: "w", label: "Give", priceMinor: 0, priority: 0 }],
    });
    expect(
      quote([don], [], [{ ticketTypeId: "don", qty: 1, amountMinor: 1000 }], ctx()).errors[0]?.code,
    ).toBe("DONATION_TOO_LOW");
    const ok = quote([don], [], [{ ticketTypeId: "don", qty: 1, amountMinor: 20000 }], ctx());
    expect(ok).toMatchObject({ ok: true, totalMinor: 20000, feesMinor: 0 });
    const merch = { id: "tee", name: "T-shirt", priceMinor: 25000, stock: 10, sold: 9 };
    expect(quote([], [merch], [{ addOnId: "tee", qty: 2 }], ctx()).errors[0]?.code).toBe(
      "OUT_OF_STOCK",
    );
  });
});
