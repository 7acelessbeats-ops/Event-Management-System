-- Wave 1.6 wallet + Wave 1.8 online scanning (Req 1.6, 3.4, 6.2).

CREATE TABLE gates (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL REFERENCES tenants(id),
  event_id                 uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name                     text NOT NULL,
  allowed_ticket_type_ids  uuid[] NOT NULL DEFAULT '{}',   -- empty = every ticket type
  UNIQUE (event_id, name)
);

CREATE TYPE scan_result AS ENUM ('admitted', 'exit', 'rejected', 'duplicate', 'wrong_gate', 'expired_qr', 'invalid');

CREATE TABLE scan_events (
  id             bigserial PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  event_id       uuid NOT NULL REFERENCES events(id),
  ticket_id      uuid NULL REFERENCES tickets(id),
  gate_id        uuid NULL REFERENCES gates(id),
  device_id      text NULL,
  scanned_by     uuid NULL REFERENCES users(id),
  result         scan_result NOT NULL,
  reason         text NULL,
  mode           text NOT NULL DEFAULT 'online' CHECK (mode IN ('online', 'offline')),
  scanned_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scan_events_ticket_idx ON scan_events (ticket_id, scanned_at DESC);
CREATE INDEX scan_events_event_idx ON scan_events (event_id, result);

ALTER TABLE gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE scan_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON gates
  USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY tenant_isolation ON scan_events
  USING (tenant_id = app_tenant_id() OR app_is_platform_admin()) WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin());

-- Wallet: an attendee's tickets across all organizers (Req 1.6.1). Only owned tickets.
CREATE OR REPLACE FUNCTION wallet_tickets(p_user uuid)
RETURNS TABLE (ticket_id uuid, tenant_id uuid, event_id uuid, event_title text, starts_at timestamptz, ends_at timestamptz,
               venue text, ticket_type text, code text, status text, seat text, organizer text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.tenant_id, t.event_id, e.title, e.starts_at, e.ends_at,
         (SELECT v.name FROM venues v WHERE v.id = e.venue_id), tt.name, t.code, t.status::text,
         (SELECT coalesce(u.container || ' ', '') || coalesce('Row ' || u.row_label || ' ', '') || 'Seat ' || u.seat_label FROM inventory_units u WHERE u.id = t.unit_id),
         (SELECT display_name FROM tenants WHERE id = t.tenant_id)
    FROM tickets t JOIN events e ON e.id = t.event_id JOIN ticket_types tt ON tt.id = t.ticket_type_id
   WHERE t.owner_user_id = p_user
   ORDER BY e.starts_at
$$;

-- Guest purchases join the account once the email/phone is verified (Req 1.6.6).
CREATE OR REPLACE FUNCTION link_guest_purchases(p_user uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE u record; n int;
BEGIN
  SELECT email, email_verified_at, phone_e164, phone_verified_at INTO u FROM users WHERE id = p_user;
  UPDATE tickets t SET owner_user_id = p_user
   WHERE t.owner_user_id IS NULL AND t.status = 'valid'
     AND ((u.email_verified_at IS NOT NULL AND lower(t.owner_email) = lower(u.email))
       OR (u.phone_verified_at IS NOT NULL AND t.owner_phone = u.phone_e164));
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE orders o SET user_id = p_user
   WHERE o.user_id IS NULL
     AND ((u.email_verified_at IS NOT NULL AND lower(o.buyer->>'email') = lower(u.email))
       OR (u.phone_verified_at IS NOT NULL AND o.buyer->>'phone' = u.phone_e164));
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION ticket_for_owner(p_ticket uuid, p_user uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id FROM tickets WHERE id = p_ticket AND owner_user_id = p_user
$$;

-- Platform overview for the admin panel (Req 1.2.1).
CREATE OR REPLACE FUNCTION platform_overview(p_from timestamptz, p_to timestamptz)
RETURNS TABLE (orders_paid bigint, gmv_minor bigint, fees_minor bigint, refunds_minor bigint, tickets_sold bigint, currency char(3))
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT count(*), coalesce(sum(o.total_minor), 0)::bigint, coalesce(sum(o.fees_minor + o.absorbed_fees_minor), 0)::bigint,
         coalesce(sum(o.refunded_minor), 0)::bigint,
         (SELECT count(*) FROM tickets t WHERE t.created_at >= p_from AND t.created_at < p_to), o.currency
    FROM orders o WHERE o.paid_at >= p_from AND o.paid_at < p_to GROUP BY o.currency
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON gates TO ep_app;
GRANT SELECT, INSERT ON scan_events TO ep_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ep_app;
GRANT EXECUTE ON FUNCTION wallet_tickets(uuid), link_guest_purchases(uuid), ticket_for_owner(uuid, uuid),
  platform_overview(timestamptz, timestamptz) TO ep_app;
-- Admin overview is also guarded in the API (platform admin + MFA).
REVOKE EXECUTE ON FUNCTION platform_overview(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_overview(timestamptz, timestamptz) TO ep_app;
