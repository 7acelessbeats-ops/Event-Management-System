import { describe, expect, it } from "vitest";
import {
  parseRotating,
  qrSecondsLeft,
  qrStep,
  rotatingPayload,
  verifyRotating,
} from "../src/rotating-qr.js";

const secret = "q8vVvYc1o4m0hN2b3VYk1o3nqk7m9x0Zp7cXv1oA2bE";
const id = "11111111-2222-4333-8444-555555555555";

describe("rotating QR (Req 3.4.1–3.4.3)", () => {
  it("changes every period and accepts ±1 step only", async () => {
    const t0 = 1_800_000_000_000;
    const a = await rotatingPayload(secret, id, t0, 20);
    const b = await rotatingPayload(secret, id, t0 + 20_000, 20);
    expect(a).not.toBe(b);
    const p = parseRotating(a)!;
    expect(p.ticketId).toBe(id);
    expect(await verifyRotating(p, secret, t0, 20)).toBe("ok");
    expect(await verifyRotating(p, secret, t0 + 20_000, 20)).toBe("ok"); // drift
    expect(await verifyRotating(p, secret, t0 + 60_000, 20)).toBe("expired"); // screenshot
  });

  it("rejects a forged code and garbage", async () => {
    const p = parseRotating(await rotatingPayload(secret, id, Date.now()))!;
    expect(
      await verifyRotating(
        { ...p, code: "AAAAAAAAAAAAAA".slice(0, p.code.length) },
        secret,
        Date.now(),
      ),
    ).toBe("bad");
    expect(await verifyRotating(p, "x" + secret.slice(1), Date.now())).toBe("bad");
    expect(parseRotating("hello")).toBeNull();
  });

  it("counts down to the next code", () => {
    expect(qrSecondsLeft(41_000, 20)).toBe(19);
    expect(qrStep(41_000, 20)).toBe(2);
  });
});
