import { describe, expect, it } from "vitest";
import { add, allocate, bps, format, money, multiply, sum } from "../src/money.js";

describe("money", () => {
  it("rejects floats and bad currency codes", () => {
    expect(() => money(10.5, "ZAR")).toThrow();
    expect(() => money(10, "zar")).toThrow();
  });

  it("refuses to mix currencies", () => {
    expect(() => add(money(1, "ZAR"), money(1, "USD"))).toThrow(/mismatch/);
  });

  it("adds, multiplies and sums", () => {
    expect(multiply(money(50000, "ZAR"), 3).amountMinor).toBe(150000n);
    expect(sum([money(1, "ZAR"), money(2, "ZAR")], "ZAR").amountMinor).toBe(3n);
  });

  it("computes basis points with half-up rounding", () => {
    expect(bps(money(50000, "ZAR"), 500).amountMinor).toBe(2500n); // 5% of R500
    expect(bps(money(1, "ZAR"), 5000).amountMinor).toBe(1n); // 0.5 -> 1
    expect(bps(money(-1, "ZAR"), 5000).amountMinor).toBe(-1n);
  });

  it("allocate always sums to the total (property check)", () => {
    for (let i = 0; i < 500; i++) {
      const total = BigInt(Math.floor(Math.random() * 10_000_000) - 2_000_000);
      const n = 1 + Math.floor(Math.random() * 6);
      const weights: number[] = Array.from({ length: n }, () => Math.floor(Math.random() * 1000));
      if (!weights.some((w) => w > 0)) weights[0] = 1;
      const parts = allocate(money(total, "ZAR"), weights);
      expect(parts.reduce<bigint>((a, p) => a + p.amountMinor, 0n)).toBe(total);
      expect(parts).toHaveLength(n);
    }
  });

  it("allocate splits R100 three ways exactly", () => {
    const parts = allocate(money(10000, "ZAR"), [1, 1, 1]).map((p) => p.amountMinor);
    expect(parts).toEqual([3334n, 3333n, 3333n]);
  });

  it("formats for display", () => {
    expect(format(money(105000, "ZAR"))).toMatch(/1.?050,00|1.?050\.00/);
  });
});
