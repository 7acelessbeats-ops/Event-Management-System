-- Wave 1.4: event seat maps, inventory, holds (Req 2.2, 3.2).
-- Postgres is the source of truth for holds. Every claim is one conditional UPDATE,
-- so two buyers on any channel can never hold the same seat or overfill a pool.

CREATE TYPE unit_status AS ENUM ('available', 'held', 'sold', 'org_hold', 'killed');
CREATE TYPE hold_status AS ENUM ('active', 'converted', 'expired', 'released');
CREATE TYPE sales_channel AS ENUM ('web', 'app', 'whatsapp', 'kiosk', 'box_office', 'api');

-- Frozen copy of the layout the event sells from (Req 2.2.1).
CREATE TABLE event_seatmaps (
  event_id        uuid PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  layout_id       uuid NOT NULL REFERENCES layouts(id),
  layout_version  int  NOT NULL,
  doc             jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE holds (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  event_id         uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  channel          sales_channel NOT NULL,
  user_id          uuid NULL REFERENCES users(id),
  phone_e164       text NULL,
  token_hash       text NOT NULL,                   -- buyer proves ownership with the hold token
  idempotency_key  text NULL,
  status           hold_status NOT NULL DEFAULT 'active',
  expires_at       timestamptz NOT NULL,
  extended         boolean NOT NULL DEFAULT false,
  pricing          jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz NULL,
  UNIQUE (event_id, idempotency_key)
);
CREATE INDEX holds_expiry_idx ON holds (expires_at) WHERE status = 'active';

-- One row per sellable seat (reserved / table seats).
CREATE TABLE inventory_units (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  event_id        uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  key             text NOT NULL,                    -- "sec:101|row:C|seat:12"
  kind            text NOT NULL CHECK (kind IN ('seat', 'table_seat')),
  container       text NOT NULL,                    -- section or table label
  row_label       text NULL,
  seat_label      text NOT NULL,
  seat_order      int  NOT NULL,                    -- left-to-right index in the row (best-available)
  row_order       int  NOT NULL,                    -- front-to-back index
  attrs           jsonb NOT NULL DEFAULT '{}'::jsonb,
  ticket_type_id  uuid NULL REFERENCES ticket_types(id) ON DELETE SET NULL,
  status          unit_status NOT NULL DEFAULT 'available',
  hold_id         uuid NULL REFERENCES holds(id) ON DELETE SET NULL,
  held_until      timestamptz NULL,
  org_hold_label  text NULL,
  version         int NOT NULL DEFAULT 0,
  UNIQUE (event_id, key),
  CHECK ((status = 'held') = (hold_id IS NOT NULL AND held_until IS NOT NULL))
);
CREATE INDEX units_event_status_idx ON inventory_units (event_id, ticket_type_id, status);
CREATE INDEX units_hold_idx ON inventory_units (hold_id) WHERE hold_id IS NOT NULL;

-- Capacity pools: a standing zone from the map, or a GA ticket type without a map.
CREATE TABLE ga_pools (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  event_id        uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  key             text NOT NULL,                    -- "ga:Floor" or "tt:<ticket type id>"
  label           text NOT NULL,
  ticket_type_id  uuid NULL REFERENCES ticket_types(id) ON DELETE SET NULL,
  capacity        int NOT NULL CHECK (capacity >= 0),
  held            int NOT NULL DEFAULT 0 CHECK (held >= 0),
  sold            int NOT NULL DEFAULT 0 CHECK (sold >= 0),
  UNIQUE (event_id, key),
  CHECK (held + sold <= capacity)                   -- the hard no-oversell guard
);

CREATE TABLE hold_items (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  hold_id         uuid NOT NULL REFERENCES holds(id) ON DELETE CASCADE,
  ticket_type_id  uuid NOT NULL REFERENCES ticket_types(id),
  unit_id         uuid NULL REFERENCES inventory_units(id),
  ga_pool_id      uuid NULL REFERENCES ga_pools(id),
  qty             int NOT NULL CHECK (qty > 0),
  CHECK ((unit_id IS NULL) <> (ga_pool_id IS NULL))
);
CREATE INDEX hold_items_hold_idx ON hold_items (hold_id);

-- ---------------------------------------------------------------- RLS
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['event_seatmaps','holds','inventory_units','ga_pools','hold_items']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = app_tenant_id() OR app_is_platform_admin())
      WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin())$f$, t);
  END LOOP;
END $$;

-- The public seat map shows geometry and whether each seat can be bought, never who holds it.
CREATE OR REPLACE FUNCTION public_seat_status(p_event uuid)
RETURNS TABLE (unit_id uuid, key text, ticket_type_id uuid, available boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id, u.key, u.ticket_type_id,
         u.ticket_type_id IS NOT NULL AND (u.status = 'available' OR (u.status = 'held' AND u.held_until < now()))
    FROM inventory_units u JOIN events e ON e.id = u.event_id
   WHERE u.event_id = p_event AND e.status = 'published'
$$;

CREATE OR REPLACE FUNCTION public_pool_status(p_event uuid)
RETURNS TABLE (pool_id uuid, label text, ticket_type_id uuid, available int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, p.label, p.ticket_type_id, greatest(p.capacity - p.held - p.sold, 0)
    FROM ga_pools p JOIN events e ON e.id = p.event_id
   WHERE p.event_id = p_event AND e.status = 'published'
$$;

CREATE OR REPLACE FUNCTION public_seatmap_doc(p_event uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT m.doc FROM event_seatmaps m JOIN events e ON e.id = m.event_id WHERE m.event_id = p_event AND e.status = 'published'
$$;

-- Tenants with active holds past expiry, for the sweeper (which then works per tenant under RLS).
CREATE OR REPLACE FUNCTION tenants_with_expired_holds(p_limit int) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT h.tenant_id FROM holds h WHERE h.status = 'active' AND h.expires_at < now() LIMIT p_limit
$$;

-- Which tenant owns an event; used to bind the RLS context for buyer actions.
CREATE OR REPLACE FUNCTION event_owner(p_event uuid) RETURNS TABLE (tenant_id uuid, status event_status)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id, status FROM events WHERE id = p_event
$$;

-- Which tenant owns a hold (the buyer still has to prove the hold token).
CREATE OR REPLACE FUNCTION hold_owner(p_hold uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id FROM holds WHERE id = p_hold
$$;
GRANT EXECUTE ON FUNCTION hold_owner(uuid) TO ep_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON event_seatmaps, holds, inventory_units, ga_pools, hold_items TO ep_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ep_app;
GRANT EXECUTE ON FUNCTION public_seat_status(uuid), public_pool_status(uuid), public_seatmap_doc(uuid),
  tenants_with_expired_holds(int), event_owner(uuid) TO ep_app;
