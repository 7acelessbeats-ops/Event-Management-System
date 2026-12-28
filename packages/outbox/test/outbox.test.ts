import { describe, expect, it } from "vitest";
import type { EventEnvelope } from "@ep/shared";
import {
  IdempotentConsumer,
  OutboxRelay,
  writeOutbox,
  type BatchOutcome,
  type DedupeStore,
  type OutboxRecord,
  type OutboxStore,
  type Publisher,
  type SqlClient,
} from "../src/index.js";

/** In-memory outbox that mimics claim + mark semantics. */
class MemOutbox implements OutboxStore {
  rows: (OutboxRecord & { publishedAt?: Date })[] = [];
  private seq = 0n;

  add(type: string, payload: Record<string, unknown> = {}) {
    this.seq += 1n;
    this.rows.push({
      id: this.seq,
      eventId: `ev-${this.seq}`,
      type,
      aggregate: type.split(".")[0] ?? "x",
      aggregateId: "a1",
      tenantId: null,
      correlationId: null,
      payload,
      createdAt: new Date("2026-12-28T10:00:00Z"),
    });
  }

  async withBatch(limit: number, fn: (rows: OutboxRecord[]) => Promise<BatchOutcome>) {
    const batch = this.rows.filter((r) => !r.publishedAt).slice(0, limit);
    const out = await fn(batch);
    for (const id of out.published) {
      const row = this.rows.find((r) => r.id === id);
      if (row) row.publishedAt = new Date();
    }
    return out;
  }
}

class MemPublisher implements Publisher {
  sent: { subject: string; msgId: string; body: EventEnvelope }[] = [];
  failOn?: string;
  async publish(subject: string, data: Uint8Array, msgId: string) {
    if (this.failOn === msgId) throw new Error("bus down");
    this.sent.push({ subject, msgId, body: JSON.parse(new TextDecoder().decode(data)) });
  }
}

class MemDedupe implements DedupeStore {
  seen = new Set<string>();
  async once<T>(consumer: string, eventId: string, fn: (c: SqlClient) => Promise<T>) {
    const key = `${consumer}|${eventId}`;
    if (this.seen.has(key)) return { status: "duplicate" as const };
    this.seen.add(key);
    try {
      return { status: "processed" as const, result: await fn(fakeClient) };
    } catch (e) {
      this.seen.delete(key); // rollback
      throw e;
    }
  }
}

const fakeClient: SqlClient = { query: async () => ({ rows: [], rowCount: 0 }) };

describe("writeOutbox", () => {
  it("inserts with the caller's client and validates the type", async () => {
    const calls: unknown[][] = [];
    const client: SqlClient = {
      query: async (_t, p) => {
        calls.push([...(p ?? [])]);
        return { rows: [], rowCount: 1 };
      },
    };
    const id = await writeOutbox(client, {
      type: "order.paid",
      aggregate: "order",
      aggregateId: "ord_1",
      tenantId: "11111111-1111-1111-1111-111111111111",
      payload: { totalMinor: 105000 },
    });
    expect(id).toMatch(/[0-9a-f-]{36}/);
    expect(calls[0]?.[1]).toBe("order.paid");
    await expect(
      writeOutbox(client, { type: "OrderPaid", aggregate: "o", aggregateId: "1", payload: {} }),
    ).rejects.toThrow();
  });
});

describe("OutboxRelay", () => {
  it("publishes in order with event id as bus msg id, then marks rows", async () => {
    const store = new MemOutbox();
    store.add("hold.created");
    store.add("order.paid", { totalMinor: 1 });
    const pub = new MemPublisher();
    const relay = new OutboxRelay(store, pub);

    expect(await relay.runOnce()).toBe(2);
    expect(pub.sent.map((s) => s.subject)).toEqual(["evt.hold.created", "evt.order.paid"]);
    expect(pub.sent[1]?.msgId).toBe("ev-2");
    expect(pub.sent[1]?.body).toMatchObject({ type: "order.paid", payload: { totalMinor: 1 } });
    expect(await relay.runOnce()).toBe(0);
  });

  it("stops at first failure, keeps order, and retries the rest later", async () => {
    const store = new MemOutbox();
    store.add("a.one");
    store.add("a.two");
    store.add("a.three");
    const pub = new MemPublisher();
    pub.failOn = "ev-2";
    const errors: unknown[] = [];
    const relay = new OutboxRelay(store, pub, { onError: (e) => errors.push(e) });

    expect(await relay.runOnce()).toBe(1);
    expect(errors).toHaveLength(1);
    pub.failOn = undefined;
    expect(await relay.runOnce()).toBe(2);
    expect(pub.sent.map((s) => s.msgId)).toEqual(["ev-1", "ev-2", "ev-3"]);
  });
});

describe("IdempotentConsumer", () => {
  class CountingConsumer extends IdempotentConsumer {
    readonly name = "ticket-issuer";
    count = 0;
    failNext = false;
    protected async handle() {
      if (this.failNext) {
        this.failNext = false;
        throw new Error("transient");
      }
      this.count += 1;
    }
  }

  const envelope = JSON.stringify({
    id: "ev-9",
    type: "order.paid",
    aggregate: "order",
    aggregateId: "ord_9",
    tenantId: null,
    occurredAt: "2026-12-28T10:00:00.000Z",
    payload: {},
  });

  it("runs side effects once under redelivery", async () => {
    const c = new CountingConsumer(new MemDedupe());
    expect(await c.process(envelope)).toBe("processed");
    expect(await c.process(envelope)).toBe("duplicate");
    expect(c.count).toBe(1);
  });

  it("a failed attempt can be retried", async () => {
    const c = new CountingConsumer(new MemDedupe());
    c.failNext = true;
    await expect(c.process(envelope)).rejects.toThrow("transient");
    expect(await c.process(envelope)).toBe("processed");
    expect(c.count).toBe(1);
  });

  it("rejects malformed messages without throwing", async () => {
    const c = new CountingConsumer(new MemDedupe());
    expect(await c.process("not json")).toBe("invalid");
    expect(await c.process(JSON.stringify({ id: 1 }))).toBe("invalid");
  });
});
