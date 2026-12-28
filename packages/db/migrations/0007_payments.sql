-- Wave 1.5: orders, payments, links, tickets, double-entry ledger, refunds (Req 3.1, 5.1, 5.2).

CREATE TYPE order_status AS ENUM ('pending_payment', 'paid', 'partially_refunded', 'refunded', 'cancelled', 'failed');
CREATE TYPE intent_status AS ENUM ('created', 'pending', 'succeeded', 'failed', 'cancelled');
CREATE TYPE ticket_status AS ENUM ('valid', 'used', 'transferred', 'refunded', 'void');

CREATE TABLE orders (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  event_id             uuid NOT NULL REFERENCES events(id),
  hold_id              uuid NOT NULL UNIQUE REFERENCES holds(id),
  user_id              uuid NULL REFERENCES users(id),
  buyer                jsonb NOT NULL,           -- {name, email, phone, company?, taxNumber?, address?}
  channel              sales_channel NOT NULL,
  currency             char(3) NOT NULL,
  subtotal_minor       bigint NOT NULL,
  fees_minor           bigint NOT NULL,
  absorbed_fees_minor  bigint NOT NULL DEFAULT 0,
  tax_minor            bigint NOT NULL,
  total_minor          bigint NOT NULL CHECK (total_minor >= 0),
  refunded_minor       bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  token_hash           text NOT NULL,             -- buyer's order token
  status               order_status NOT NULL DEFAULT 'pending_payment',
  failure_reason       text NULL,
  paid_at              timestamptz NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  version              int NOT NULL DEFAULT 0,
  CHECK (refunded_minor <= total_minor)
);
CREATE INDEX orders_event_idx ON orders (event_id, status);
CREATE INDEX orders_phone_idx ON orders ((buyer->>'phone'));

CREATE TABLE order_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  order_id          uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('ticket', 'add_on')),
  ticket_type_id    uuid NULL REFERENCES ticket_types(id),
  add_on_id         uuid NULL REFERENCES add_ons(id),
  unit_id           uuid NULL REFERENCES inventory_units(id),
  ga_pool_id        uuid NULL REFERENCES ga_pools(id),
  label             text NOT NULL,
  qty               int NOT NULL CHECK (qty > 0),
  unit_price_minor  bigint NOT NULL,
  unit_fee_minor    bigint NOT NULL DEFAULT 0,
  fee_mode          fee_mode NOT NULL DEFAULT 'pass_on'
);

CREATE TABLE payment_intents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  order_id      uuid NOT NULL REFERENCES orders(id),
  provider      text NOT NULL,
  provider_ref  text NULL,
  amount_minor  bigint NOT NULL,
  currency      char(3) NOT NULL,
  status        intent_status NOT NULL DEFAULT 'created',
  method        text NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref)
);
CREATE INDEX intents_pending_idx ON payment_intents (updated_at) WHERE status IN ('created', 'pending');

-- One-time links for WhatsApp/SMS buyers (Req 4.2.3). Only the hash is stored.
CREATE TABLE payment_links (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  order_id    uuid NOT NULL REFERENCES orders(id),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Gateway webhook de-duplication (platform-wide; no tenant until matched).
CREATE TABLE provider_events (
  provider      text NOT NULL,
  event_id      text NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  payload       jsonb NOT NULL,
  processed_at  timestamptz NULL,
  outcome       text NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE tickets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  event_id        uuid NOT NULL REFERENCES events(id),
  order_id        uuid NOT NULL REFERENCES orders(id),
  order_item_id   uuid NOT NULL REFERENCES order_items(id),
  ticket_type_id  uuid NOT NULL REFERENCES ticket_types(id),
  unit_id         uuid NULL REFERENCES inventory_units(id),
  code            text NOT NULL UNIQUE,            -- short code printed on the pass
  holder_name     text NULL,
  owner_user_id   uuid NULL REFERENCES users(id),
  owner_phone     text NULL,
  owner_email     text NULL,
  status          ticket_status NOT NULL DEFAULT 'valid',
  secret_enc      text NOT NULL,
  secret_version  int NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tickets_owner_phone_idx ON tickets (owner_phone) WHERE status = 'valid';
CREATE INDEX tickets_order_idx ON tickets (order_id);

CREATE TABLE refunds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  order_id      uuid NOT NULL REFERENCES orders(id),
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  reason        text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  provider_ref  text NULL,
  created_by    uuid NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- ledger (Req 5.2)
CREATE TYPE ledger_kind AS ENUM ('asset', 'liability', 'revenue', 'expense');

CREATE TABLE ledger_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NULL REFERENCES tenants(id),       -- NULL = platform account
  code        text NOT NULL,                           -- organizer_payable, platform_fee_revenue, gateway_clearing:stripe …
  kind        ledger_kind NOT NULL,
  currency    char(3) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_accounts_uq ON ledger_accounts (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), code, currency);

CREATE TABLE ledger_transactions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),  -- whose business event this is
  kind             text NOT NULL,                         -- order_paid | refund | …
  order_id         uuid NULL REFERENCES orders(id),
  refund_id        uuid NULL REFERENCES refunds(id),
  idempotency_key  text NOT NULL UNIQUE,
  memo             text NULL,
  occurred_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  transaction_id  uuid NOT NULL REFERENCES ledger_transactions(id),
  account_id      uuid NOT NULL REFERENCES ledger_accounts(id),
  direction       text NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0)
);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id);
CREATE INDEX ledger_entries_tx_idx ON ledger_entries (transaction_id);

-- Every transaction must balance at commit (Req 5.2.4).
CREATE OR REPLACE FUNCTION ledger_check_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d bigint; c bigint;
BEGIN
  SELECT coalesce(sum(amount_minor) FILTER (WHERE direction = 'debit'), 0),
         coalesce(sum(amount_minor) FILTER (WHERE direction = 'credit'), 0)
    INTO d, c FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF d <> c THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced: debits % credits %', NEW.transaction_id, d, c
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER ledger_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check_balance();

-- ---------------------------------------------------------------- RLS
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['orders','order_items','payment_intents','payment_links','tickets','refunds',
                           'ledger_transactions','ledger_entries']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = app_tenant_id() OR app_is_platform_admin())
      WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin())$f$, t);
  END LOOP;
END $$;

ALTER TABLE ledger_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY ledger_accounts_access ON ledger_accounts
  USING (tenant_id IS NULL OR tenant_id = app_tenant_id() OR app_is_platform_admin())
  WITH CHECK (tenant_id IS NULL OR tenant_id = app_tenant_id() OR app_is_platform_admin());

-- Webhooks and links arrive before we know the tenant; these map them without exposing rows.
CREATE OR REPLACE FUNCTION intent_owner(p_provider text, p_ref text, p_intent uuid)
RETURNS TABLE (intent_id uuid, tenant_id uuid, order_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id, tenant_id, order_id FROM payment_intents
   WHERE (p_intent IS NOT NULL AND id = p_intent) OR (p_ref IS NOT NULL AND provider = p_provider AND provider_ref = p_ref)
   LIMIT 1
$$;

CREATE OR REPLACE FUNCTION link_owner(p_hash text) RETURNS TABLE (tenant_id uuid, order_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id, order_id FROM payment_links WHERE token_hash = p_hash
$$;

CREATE OR REPLACE FUNCTION order_owner(p_order uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id FROM orders WHERE id = p_order
$$;

CREATE OR REPLACE FUNCTION stale_intents(p_minutes int, p_limit int)
RETURNS TABLE (intent_id uuid, tenant_id uuid, provider text, provider_ref text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id, tenant_id, provider, provider_ref FROM payment_intents
   WHERE status IN ('created', 'pending') AND provider_ref IS NOT NULL
     AND updated_at < now() - make_interval(mins => p_minutes)
   ORDER BY updated_at LIMIT p_limit
$$;

-- A buyer's valid upcoming tickets by phone (WhatsApp self-service), across organizers.
CREATE OR REPLACE FUNCTION tickets_for_phone(p_phone text)
RETURNS TABLE (ticket_id uuid, tenant_id uuid, event_id uuid, event_title text, starts_at timestamptz, ticket_type text, code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.tenant_id, t.event_id, e.title, e.starts_at, tt.name, t.code
    FROM tickets t JOIN events e ON e.id = t.event_id JOIN ticket_types tt ON tt.id = t.ticket_type_id
   WHERE t.owner_phone = p_phone AND t.status = 'valid' AND e.ends_at > now()
   ORDER BY e.starts_at LIMIT 20
$$;

CREATE OR REPLACE FUNCTION ticket_owner(p_ticket uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id FROM tickets WHERE id = p_ticket
$$;
GRANT EXECUTE ON FUNCTION ticket_owner(uuid) TO ep_app;

GRANT SELECT, INSERT, UPDATE ON orders, order_items, payment_intents, payment_links, tickets, refunds TO ep_app;
GRANT SELECT, INSERT, UPDATE ON provider_events TO ep_app;
GRANT SELECT, INSERT ON ledger_accounts, ledger_transactions, ledger_entries TO ep_app;   -- append-only
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ep_app;
GRANT EXECUTE ON FUNCTION intent_owner(text, text, uuid), link_owner(text), order_owner(uuid),
  stale_intents(int, int), tickets_for_phone(text) TO ep_app;
