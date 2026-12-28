-- Wave 1.3: events, sessions, ticket types, price windows, add-ons, access codes (Req 3.1).

CREATE TYPE event_status AS ENUM ('draft', 'published', 'paused', 'ended', 'cancelled');
CREATE TYPE event_sector AS ENUM ('music', 'sport', 'food', 'culture', 'corporate', 'nightlife', 'community');
CREATE TYPE ticket_kind AS ENUM ('reserved', 'ga', 'table', 'timed', 'pass', 'bundle', 'donation');
CREATE TYPE fee_mode AS ENUM ('pass_on', 'absorb');

CREATE TABLE events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  venue_id      uuid NULL REFERENCES venues(id),
  space_id      uuid NULL REFERENCES spaces(id),
  slug          text NOT NULL CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$'),
  title         text NOT NULL,
  description   text NOT NULL DEFAULT '',
  sector        event_sector NOT NULL,
  status        event_status NOT NULL DEFAULT 'draft',
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  timezone      text NOT NULL DEFAULT 'Africa/Johannesburg',
  currency      char(3) NOT NULL,
  city          text NULL,                      -- copied from venue for fast discovery
  image_key     text NULL,
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,  -- hold_minutes, qr_rotation_s, otp_required…
  published_at  timestamptz NULL,
  search        tsvector GENERATED ALWAYS AS (
                  setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
                  setweight(to_tsvector('simple', coalesce(city, '')), 'B') ||
                  setweight(to_tsvector('simple', coalesce(description, '')), 'C')) STORED,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (tenant_id, slug)
);
CREATE INDEX events_search_idx ON events USING gin (search);
CREATE INDEX events_discovery_idx ON events (starts_at, id) WHERE status = 'published';

CREATE TABLE event_sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  event_id   uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  label      text NOT NULL,
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,
  capacity   int NULL CHECK (capacity > 0),
  CHECK (ends_at > starts_at)
);

CREATE TABLE ticket_types (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  event_id            uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name                text NOT NULL,
  kind                ticket_kind NOT NULL,
  fee_mode            fee_mode NOT NULL DEFAULT 'pass_on',
  capacity            int NULL CHECK (capacity > 0),       -- GA pool size; NULL for seated (from map)
  max_per_order       int NOT NULL DEFAULT 10 CHECK (max_per_order BETWEEN 1 AND 100),
  max_per_account     int NULL CHECK (max_per_account > 0),
  min_donation_minor  bigint NULL CHECK (min_donation_minor >= 0),
  rules               jsonb NOT NULL DEFAULT '{}'::jsonb,   -- minPerOrder, requiresAnyOf, accessCodeRequired, group
  sold                int NOT NULL DEFAULT 0 CHECK (sold >= 0),
  hidden              boolean NOT NULL DEFAULT false,
  sort                int NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, name),
  CHECK (capacity IS NULL OR sold <= capacity)
);

CREATE TABLE price_windows (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  ticket_type_id  uuid NOT NULL REFERENCES ticket_types(id) ON DELETE CASCADE,
  label           text NOT NULL,
  price_minor     bigint NOT NULL CHECK (price_minor >= 0),
  starts_at       timestamptz NULL,
  ends_at         timestamptz NULL,
  qty_threshold   int NULL CHECK (qty_threshold > 0),
  priority        int NOT NULL DEFAULT 0,
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);

CREATE TABLE add_ons (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  event_id     uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name         text NOT NULL,
  kind         text NOT NULL DEFAULT 'merch',   -- merch | parking | voucher
  variants     jsonb NOT NULL DEFAULT '[]'::jsonb,
  price_minor  bigint NOT NULL CHECK (price_minor >= 0),
  stock        int NULL CHECK (stock >= 0),
  sold         int NOT NULL DEFAULT 0 CHECK (sold >= 0),
  CHECK (stock IS NULL OR sold <= stock)
);

-- Codes are stored hashed; only the hash is ever compared.
CREATE TABLE access_codes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  event_id         uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  code_hash        text NOT NULL,
  label            text NOT NULL,
  unlocks          uuid[] NOT NULL,             -- ticket type ids
  max_uses         int NULL CHECK (max_uses > 0),
  used             int NOT NULL DEFAULT 0,
  expires_at       timestamptz NULL,
  UNIQUE (event_id, code_hash)
);

-- ---------------------------------------------------------------- RLS
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['events','event_sessions','ticket_types','price_windows','add_ons','access_codes']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = app_tenant_id() OR app_is_platform_admin())
      WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin())$f$, t);
  END LOOP;
END $$;

-- Published events and their public parts are readable by everyone (discovery, checkout, WhatsApp).
CREATE POLICY events_public ON events FOR SELECT USING (status = 'published');
CREATE POLICY event_sessions_public ON event_sessions FOR SELECT
  USING (EXISTS (SELECT 1 FROM events e WHERE e.id = event_id AND e.status = 'published'));
CREATE POLICY ticket_types_public ON ticket_types FOR SELECT
  USING (NOT hidden AND EXISTS (SELECT 1 FROM events e WHERE e.id = event_id AND e.status = 'published'));
CREATE POLICY price_windows_public ON price_windows FOR SELECT
  USING (EXISTS (SELECT 1 FROM ticket_types t JOIN events e ON e.id = t.event_id
                 WHERE t.id = ticket_type_id AND e.status = 'published'));
CREATE POLICY add_ons_public ON add_ons FOR SELECT
  USING (EXISTS (SELECT 1 FROM events e WHERE e.id = event_id AND e.status = 'published'));
-- access_codes: no public policy.

-- Unlock check for buyers without exposing the table.
CREATE OR REPLACE FUNCTION redeem_access_code_preview(p_event uuid, p_hash text)
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.unlocks FROM access_codes a JOIN events e ON e.id = a.event_id
   WHERE a.event_id = p_event AND a.code_hash = p_hash AND e.status = 'published'
     AND (a.expires_at IS NULL OR a.expires_at > now())
     AND (a.max_uses IS NULL OR a.used < a.max_uses)
$$;

-- Public organizer fields for listings (name, hub slug, country for tax).
CREATE OR REPLACE FUNCTION tenant_public(p_id uuid)
RETURNS TABLE (slug text, display_name text, country char(2))
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT slug, display_name, country FROM tenants WHERE id = p_id
$$;

GRANT EXECUTE ON FUNCTION tenant_public(uuid) TO ep_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON events, event_sessions, ticket_types, price_windows, add_ons, access_codes TO ep_app;
GRANT EXECUTE ON FUNCTION redeem_access_code_preview(uuid, text) TO ep_app;
