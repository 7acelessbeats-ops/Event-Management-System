-- Wave 1.7: WhatsApp (Meta Cloud API + Flows) on the platform number (Req 4.1–4.4).
-- Platform-level tables (no tenant_id): one number serves every organizer.

CREATE TABLE wa_contacts (
  phone_e164        text PRIMARY KEY,
  wa_id             text NOT NULL,
  profile_name      text NULL,
  user_id           uuid NULL REFERENCES users(id),
  locale            text NOT NULL DEFAULT 'en',
  last_inbound_at   timestamptz NULL,            -- 24-hour customer service window starts here
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  marketing_opt_in  boolean NOT NULL DEFAULT false,
  opted_out_at      timestamptz NULL
);

CREATE TABLE wa_conversations (
  phone_e164  text PRIMARY KEY REFERENCES wa_contacts(phone_e164),
  state       text NOT NULL DEFAULT 'menu',
  context     jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Durable inbound queue: insert-first de-duplicates Meta retries (Req 4.4.5).
CREATE TABLE wa_inbound_events (
  meta_id       text PRIMARY KEY,                 -- message id, or "<status id>:<status>"
  kind          text NOT NULL CHECK (kind IN ('message', 'status')),
  payload       jsonb NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz NULL,
  attempts      int NOT NULL DEFAULT 0,
  next_try_at   timestamptz NOT NULL DEFAULT now(),
  last_error    text NULL,
  dead          boolean NOT NULL DEFAULT false   -- dead-letter after max attempts (Req 4.4.11)
);
CREATE INDEX wa_inbound_todo_idx ON wa_inbound_events (next_try_at) WHERE processed_at IS NULL AND NOT dead;

CREATE TYPE wa_out_status AS ENUM ('queued', 'sent', 'delivered', 'read', 'failed', 'fallback');

CREATE TABLE wa_outbound (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164       text NOT NULL,
  purpose          text NOT NULL,                 -- reply | ticket_delivery | hold_reminder | broadcast …
  payload          jsonb NOT NULL,                 -- Cloud API message body (without "to")
  template         text NULL,                      -- name when sending outside the 24-hour window
  template_params  jsonb NULL,
  related_order_id uuid NULL,
  related_ticket_id uuid NULL,
  meta_message_id  text NULL UNIQUE,
  status           wa_out_status NOT NULL DEFAULT 'queued',
  attempts         int NOT NULL DEFAULT 0,
  next_try_at      timestamptz NOT NULL DEFAULT now(),
  error            jsonb NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wa_outbound_todo_idx ON wa_outbound (next_try_at) WHERE status = 'queued';
CREATE INDEX wa_outbound_sent_idx ON wa_outbound (updated_at) WHERE status = 'sent' AND purpose = 'ticket_delivery';

CREATE TABLE wa_templates (
  name        text NOT NULL,
  language    text NOT NULL,
  category    text NOT NULL CHECK (category IN ('utility', 'marketing', 'authentication')),
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'paused')),
  components  jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (name, language)
);

ALTER TABLE holds ADD COLUMN reminded_at timestamptz NULL;

-- WhatsApp holds about to lapse, across tenants, for the 2-minute nudge (Req 4.2.8).
CREATE OR REPLACE FUNCTION wa_holds_due_reminder()
RETURNS TABLE (hold_id uuid, tenant_id uuid, phone_e164 text, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT h.id, h.tenant_id, h.phone_e164, h.expires_at FROM holds h
   WHERE h.channel = 'whatsapp' AND h.status = 'active' AND h.reminded_at IS NULL AND h.phone_e164 IS NOT NULL
     AND h.expires_at > now() AND h.expires_at < now() + interval '2 minutes'
     AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.hold_id = h.id AND o.status <> 'pending_payment')
   LIMIT 200
$$;

CREATE OR REPLACE FUNCTION orders_buyer_contact(p_order uuid) RETURNS TABLE (buyer jsonb, tenant_id uuid, channel text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT buyer, tenant_id, channel::text FROM orders WHERE id = p_order
$$;
GRANT EXECUTE ON FUNCTION orders_buyer_contact(uuid) TO ep_app;

GRANT SELECT, INSERT, UPDATE ON wa_contacts, wa_conversations, wa_inbound_events, wa_outbound, wa_templates TO ep_app;
GRANT EXECUTE ON FUNCTION wa_holds_due_reminder() TO ep_app;
