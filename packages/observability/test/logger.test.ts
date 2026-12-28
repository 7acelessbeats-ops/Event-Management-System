import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";
import { enrichContext, getContext, runWithContext } from "../src/context.js";

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()));
      cb();
    },
  });
  return { lines, stream };
}

describe("context", () => {
  it("creates a correlation id and keeps parent fields in nested runs", () => {
    runWithContext({ tenantId: "t1" }, () => {
      const outer = getContext();
      expect(outer?.correlationId).toBeTruthy();
      runWithContext({ orderId: "o1" }, () => {
        expect(getContext()).toMatchObject({
          tenantId: "t1",
          orderId: "o1",
          correlationId: outer?.correlationId,
        });
      });
    });
    expect(getContext()).toBeUndefined();
  });
});

describe("logger", () => {
  it("adds tenant, order and correlation ids to each line", async () => {
    const { lines, stream } = capture();
    const log = createLogger({ service: "test", destination: stream });
    runWithContext({ correlationId: "c-1", tenantId: "t-9" }, () => {
      enrichContext({ orderId: "ord-5" });
      log.info("hello");
    });
    await new Promise((r) => setImmediate(r));
    expect(lines[0]).toMatchObject({
      msg: "hello",
      service: "test",
      level: "info",
      correlation_id: "c-1",
      tenant_id: "t-9",
      order_id: "ord-5",
    });
  });

  it("redacts secrets and personal data", async () => {
    const { lines, stream } = capture();
    const log = createLogger({ service: "test", destination: stream });
    log.info({ buyer: { phone: "+27821234567", email: "a@b.co" }, token: "abc" }, "x");
    await new Promise((r) => setImmediate(r));
    const text = JSON.stringify(lines[0]);
    expect(text).not.toContain("+27821234567");
    expect(text).not.toContain("a@b.co");
    expect(text).not.toContain("abc");
  });
});
