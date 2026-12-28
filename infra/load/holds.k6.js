// k6 load test for the hold engine (tasks 1.9.2 / 3.2.7, Req 7.1).
// Run against staging, never production:
//   k6 run -e API=https://api.staging.platform.com -e EVENT=<event id> -e TIER=<ga ticket type id> infra/load/holds.k6.js
// Pass criteria: p95 hold latency < 150 ms, no 5xx, and the GA pool never over-held (checked after the run:
//   SELECT capacity, held, sold FROM ga_pools WHERE ticket_type_id = '<TIER>';  -- held + sold <= capacity)
import http from "k6/http";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";

const API = __ENV.API;
const EVENT = __ENV.EVENT;
const TIER = __ENV.TIER;
const CHANNELS = ["web", "app", "whatsapp", "kiosk", "box_office", "api"];

export const options = {
  scenarios: {
    onsale: {
      executor: "constant-arrival-rate",
      rate: Number(__ENV.RATE || 500), // holds per second (MVP target 500/s; enterprise 2,000/s)
      timeUnit: "1s",
      duration: __ENV.DURATION || "2m",
      preAllocatedVUs: 400,
      maxVUs: 2000,
    },
  },
  thresholds: {
    "http_req_duration{name:hold}": ["p(95)<150"],
    "http_req_failed{name:hold}": ["rate<0.01"], // 409 sold-out is expected and not counted (see below)
    server_errors: ["count==0"],
  },
};

const serverErrors = new Counter("server_errors");
const held = new Counter("tickets_held");
const holdMs = new Trend("hold_ms", true);

export default function () {
  const body = JSON.stringify({
    eventId: EVENT,
    channel: CHANNELS[Math.floor(Math.random() * CHANNELS.length)],
    items: [{ type: "ga", ticketTypeId: TIER, quantity: 1 + Math.floor(Math.random() * 3) }],
  });
  const res = http.post(`${API}/v1/holds`, body, {
    headers: {
      "content-type": "application/json",
      "idempotency-key": `k6-${__VU}-${__ITER}-${Date.now()}`,
    },
    tags: { name: "hold" },
    responseCallback: http.expectedStatuses(201, 409, 429),
  });
  holdMs.add(res.timings.duration);
  if (res.status >= 500) serverErrors.add(1);
  if (res.status === 201) held.add(JSON.parse(res.body).items.reduce((a, i) => a + i.qty, 0));
  check(res, {
    "201 held, 409 sold out or 429 throttled": (r) => [201, 409, 429].includes(r.status),
  });
}
