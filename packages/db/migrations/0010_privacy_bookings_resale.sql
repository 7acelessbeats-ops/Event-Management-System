-- Wave 1.9 privacy (Req 1.6.5, 7.3.1) + Phase 2 calendar, RFP, iCal (Req 1.5.4–1.5.7, 2.3) + transfers/resale (Req 3.6, 4.3.9).
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------- privacy
-- Data export: everything we hold about one person, across organizers.
CREATE OR REPLACE FUNCTION export_user(p_user uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'profile', (SELECT to_jsonb(u) - 'mfa_secret_enc' - 'password_hash' FROM users u WHERE u.id = p_user),
    'memberships', (SELECT coalesce(jsonb_agg(jsonb_build_object('tenant', t.display_name, 'since', m.created_at, 'status', m.status)), '[]') FROM memberships m JOIN tenants t ON t.id = m.tenant_id WHERE m.user_id = p_user),
    'orders', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'event', e.title, 'total_minor', o.total_minor, 'currency', o.currency, 'status', o.status, 'buyer', o.buyer, 'paid_at', o.paid_at)), '[]') FROM orders o JOIN events e ON e.id = o.event_id WHERE o.user_id = p_user),
    'tickets', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'event', e.title, 'code', t.code, 'status', t.status)), '[]') FROM tickets t JOIN events e ON e.id = t.event_id WHERE t.owner_user_id = p_user),
    'consents', (SELECT coalesce(jsonb_agg(jsonb_build_object('channel', c.channel, 'purpose', c.purpose, 'state', c.state, 'at', c.at, 'wording', c.wording)), '[]') FROM consents c WHERE c.user_id = p_user),
    'sessions', (SELECT coalesce(jsonb_agg(jsonb_build_object('created_at', s.created_at, 'ip', s.ip, 'user_agent', s.user_agent)), '[]') FROM sessions s WHERE s.user_id = p_user)
  )
$$;

-- Erasure: personal data goes; money records stay (tax law) with the buyer anonymised.
CREATE OR REPLACE FUNCTION erase_user(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE u record;
BEGIN
  SELECT email, phone_e164 INTO u FROM users WHERE id = p_user;
  UPDATE orders SET buyer = jsonb_build_object('name', 'Deleted user', 'erased', true) WHERE user_id = p_user
     OR (u.email IS NOT NULL AND lower(buyer->>'email') = lower(u.email)) OR (u.phone_e164 IS NOT NULL AND buyer->>'phone' = u.phone_e164);
  UPDATE tickets SET holder_name = NULL, owner_email = NULL, owner_phone = NULL WHERE owner_user_id = p_user;
  DELETE FROM wa_conversations WHERE phone_e164 = u.phone_e164;
  UPDATE wa_contacts SET profile_name = NULL, user_id = NULL WHERE phone_e164 = u.phone_e164;
  UPDATE sessions SET revoked_at = now() WHERE user_id = p_user AND revoked_at IS NULL;
  UPDATE memberships SET status = 'removed', removed_at = now() WHERE user_id = p_user AND status = 'active';
  UPDATE users SET email = 'erased+' || id || '@invalid.example', email_verified_at = NULL, phone_e164 = NULL, phone_verified_at = NULL,
         name = NULL, mfa_secret_enc = NULL, mfa_enabled = false, password_hash = NULL, updated_at = now() WHERE id = p_user;
END $$;

-- Tenants where this user is the only active Owner (erasure must wait for a hand-over).
CREATE OR REPLACE FUNCTION sole_owner_tenants(p_user uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT m.tenant_id FROM memberships m JOIN roles r ON r.id = m.role_id AND r.builtin_key = 'owner'
   WHERE m.user_id = p_user AND m.status = 'active'
     AND NOT EXISTS (SELECT 1 FROM memberships m2 WHERE m2.tenant_id = m.tenant_id AND m2.role_id = m.role_id
                      AND m2.user_id <> p_user AND m2.status = 'active')
$$;
GRANT EXECUTE ON FUNCTION sole_owner_tenants(uuid) TO ep_app;
-- ---------------------------------------------------------------- venue calendar (Req 2.3)
CREATE TYPE calendar_kind AS ENUM ('hold_1', 'hold_2', 'hold_3', 'confirmed', 'blocked', 'external');

CREATE TABLE calendar_entries (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),       -- venue owner
  space_id            uuid NOT NULL REFERENCES spaces(id),
  kind                calendar_kind NOT NULL,
  holder_tenant_id    uuid NULL REFERENCES tenants(id),           -- organizer the hold is for
  title               text NOT NULL,
  period              tstzrange NOT NULL CHECK (NOT isempty(period)),
  blocked_period      tstzrange NOT NULL,                         -- period widened by setup/strike buffers
  expires_at          timestamptz NULL,
  challenge_deadline  timestamptz NULL,
  quote_id            uuid NULL,
  ical_feed_id        uuid NULL,
  external_uid        text NULL,
  created_at          timestamptz NOT NULL DEFAULT now()
);
-- No double booking, including buffers (Req 2.3.6, 2.3.7).
ALTER TABLE calendar_entries ADD CONSTRAINT no_double_confirm
  EXCLUDE USING gist (space_id WITH =, blocked_period WITH &&) WHERE (kind IN ('confirmed', 'blocked', 'external'));
-- One 1st, one 2nd, one 3rd hold per overlapping period (Req 2.3.2). Deferred so promotion can swap ranks.
ALTER TABLE calendar_entries ADD CONSTRAINT one_hold_per_rank
  EXCLUDE USING gist (space_id WITH =, kind WITH =, blocked_period WITH &&) WHERE (kind IN ('hold_1', 'hold_2', 'hold_3'))
  DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX calendar_space_idx ON calendar_entries USING gist (space_id, blocked_period);

CREATE TABLE ical_feeds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  space_id      uuid NOT NULL REFERENCES spaces(id),
  direction     text NOT NULL CHECK (direction IN ('import', 'export')),
  url           text NULL,                 -- import source
  token_hash    text NULL UNIQUE,          -- export feed token
  etag          text NULL,
  last_synced_at timestamptz NULL,
  last_error    text NULL
);

CREATE TYPE inquiry_status AS ENUM ('new', 'quoted', 'accepted', 'declined', 'expired');

CREATE TABLE inquiries (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),     -- venue owner (inbox owner)
  organizer_tenant_id  uuid NOT NULL REFERENCES tenants(id),
  venue_id             uuid NOT NULL REFERENCES venues(id),
  space_id             uuid NULL REFERENCES spaces(id),
  period               tstzrange NOT NULL,
  headcount            int NOT NULL CHECK (headcount > 0),
  budget_minor         bigint NULL,
  requirements         text NOT NULL DEFAULT '',
  status               inquiry_status NOT NULL DEFAULT 'new',
  sla_due_at           timestamptz NOT NULL,
  reminded_at          timestamptz NULL,
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE quotes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  inquiry_id          uuid NOT NULL REFERENCES inquiries(id),
  space_id            uuid NOT NULL REFERENCES spaces(id),
  pricing_model       text NOT NULL CHECK (pricing_model IN ('hourly', 'daily', 'weekend', 'min_spend', 'door_deal')),
  amount_minor        bigint NOT NULL DEFAULT 0,
  door_deal_bps       int NULL CHECK (door_deal_bps BETWEEN 0 AND 10000),
  door_deal_min_minor bigint NULL,
  notes               text NOT NULL DEFAULT '',
  valid_until         timestamptz NOT NULL,
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'expired')),
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Organizers see their own inquiries and quotes too (two-sided marketplace rows).
ALTER TABLE calendar_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ical_feeds ENABLE ROW LEVEL SECURITY;
ALTER TABLE inquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON calendar_entries USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY holder_read ON calendar_entries FOR SELECT USING (holder_tenant_id = app_tenant_id());
CREATE POLICY tenant_isolation ON ical_feeds USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY venue_side ON inquiries USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY organizer_side ON inquiries USING (organizer_tenant_id = app_tenant_id()) WITH CHECK (organizer_tenant_id = app_tenant_id());
CREATE POLICY venue_side ON quotes USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY organizer_read ON quotes FOR SELECT USING (EXISTS (SELECT 1 FROM inquiries i WHERE i.id = inquiry_id AND i.organizer_tenant_id = app_tenant_id()));

-- Accepting a quote: the organizer acts, but the hold lives in the venue's calendar.
CREATE OR REPLACE FUNCTION quote_for_organizer(p_quote uuid, p_org uuid)
RETURNS TABLE (venue_tenant uuid, inquiry_id uuid, space_id uuid, starts_at timestamptz, ends_at timestamptz, status text, valid boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT q.tenant_id, q.inquiry_id, q.space_id, lower(i.period), upper(i.period), q.status, q.valid_until > now()
    FROM quotes q JOIN inquiries i ON i.id = q.inquiry_id WHERE q.id = p_quote AND i.organizer_tenant_id = p_org
$$;

CREATE OR REPLACE FUNCTION ical_feed_owner(p_hash text) RETURNS TABLE (tenant_id uuid, space_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id, space_id FROM ical_feeds WHERE token_hash = p_hash AND direction = 'export'
$$;

CREATE OR REPLACE FUNCTION due_calendar_work() RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT tenant_id FROM calendar_entries
   WHERE kind IN ('hold_1', 'hold_2', 'hold_3') AND (expires_at < now() OR challenge_deadline < now())
  UNION SELECT DISTINCT tenant_id FROM inquiries WHERE status = 'new' AND sla_due_at < now() AND reminded_at IS NULL
$$;

-- ---------------------------------------------------------------- transfers + resale (Req 3.6, 4.3.9)
CREATE TABLE ticket_transfers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  ticket_id     uuid NOT NULL REFERENCES tickets(id),
  from_user_id  uuid NOT NULL REFERENCES users(id),
  to_email      text NULL,
  to_phone      text NULL,
  otp_challenge_id uuid NULL REFERENCES otp_challenges(id),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'cancelled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz NULL,
  CHECK (to_email IS NOT NULL OR to_phone IS NOT NULL)
);

CREATE TABLE resale_listings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  event_id        uuid NOT NULL REFERENCES events(id),
  ticket_id       uuid NOT NULL REFERENCES tickets(id),
  seller_user_id  uuid NOT NULL REFERENCES users(id),
  price_minor     bigint NOT NULL CHECK (price_minor > 0),
  cap_minor       bigint NOT NULL,
  fee_minor       bigint NOT NULL DEFAULT 0,
  status          text NOT NULL DEFAULT 'listed' CHECK (status IN ('listed', 'held', 'sold', 'withdrawn')),
  hold_id         uuid NULL REFERENCES holds(id),
  buyer_order_id  uuid NULL REFERENCES orders(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (price_minor <= cap_minor)
);
CREATE UNIQUE INDEX resale_one_open_per_ticket ON resale_listings (ticket_id) WHERE status IN ('listed', 'held');

ALTER TABLE order_items DROP CONSTRAINT order_items_kind_check;
ALTER TABLE order_items ADD CONSTRAINT order_items_kind_check CHECK (kind IN ('ticket', 'add_on', 'resale'));
ALTER TABLE order_items ADD COLUMN resale_listing_id uuid NULL REFERENCES resale_listings(id);

ALTER TABLE ticket_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE resale_listings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ticket_transfers USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY tenant_isolation ON resale_listings USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY resale_public ON resale_listings FOR SELECT USING (status = 'listed' AND EXISTS (SELECT 1 FROM events e WHERE e.id = event_id AND e.status = 'published'));

CREATE OR REPLACE FUNCTION listing_owner(p_listing uuid) RETURNS TABLE (tenant_id uuid, event_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id, event_id FROM resale_listings WHERE id = p_listing
$$;

CREATE OR REPLACE FUNCTION verified_user_for_contact(p_email text, p_phone text) RETURNS TABLE (user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM users
   WHERE (p_email IS NOT NULL AND lower(email) = lower(p_email) AND email_verified_at IS NOT NULL)
      OR (p_phone IS NOT NULL AND phone_e164 = p_phone AND phone_verified_at IS NOT NULL)
   LIMIT 1
$$;

CREATE OR REPLACE FUNCTION transfer_owner(p_transfer uuid, p_user uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id FROM ticket_transfers WHERE id = p_transfer AND from_user_id = p_user
$$;

CREATE OR REPLACE FUNCTION tickets_public_view(p_event uuid) RETURNS TABLE (ticket_id uuid, ticket_type_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.ticket_type_id FROM tickets t JOIN resale_listings r ON r.ticket_id = t.id AND r.status = 'listed' WHERE t.event_id = p_event
$$;

GRANT EXECUTE ON FUNCTION verified_user_for_contact(text, text), transfer_owner(uuid, uuid), tickets_public_view(uuid) TO ep_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON calendar_entries, ical_feeds, inquiries, quotes TO ep_app;
GRANT SELECT, INSERT, UPDATE ON ticket_transfers, resale_listings TO ep_app;
GRANT EXECUTE ON FUNCTION export_user(uuid), erase_user(uuid), quote_for_organizer(uuid, uuid), ical_feed_owner(text),
  due_calendar_work(), listing_owner(uuid) TO ep_app;
