-- Transactional outbox + consumer de-duplication (Req 7.2.2, design.md §5.6).
-- Domain code writes to `outbox` inside the same transaction as its state change.
-- The relay publishes rows to the bus and stamps published_at.

CREATE TABLE IF NOT EXISTS outbox (
  id              bigserial PRIMARY KEY,
  event_id        uuid        NOT NULL UNIQUE,
  type            text        NOT NULL,            -- e.g. 'order.paid'
  aggregate       text        NOT NULL,            -- e.g. 'order'
  aggregate_id    text        NOT NULL,
  tenant_id       uuid        NULL,
  correlation_id  text        NULL,
  payload         jsonb       NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz NULL,
  attempts        int         NOT NULL DEFAULT 0,
  last_error      text        NULL
);

-- Relay scans only unpublished rows.
CREATE INDEX IF NOT EXISTS outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- One row per (consumer, event). Insert-first makes handlers idempotent.
CREATE TABLE IF NOT EXISTS processed_events (
  consumer      text        NOT NULL,
  event_id      text        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

-- Housekeeping: published rows older than 7 days can be deleted by a scheduled job.
CREATE INDEX IF NOT EXISTS outbox_published_at_idx ON outbox (published_at) WHERE published_at IS NOT NULL;
