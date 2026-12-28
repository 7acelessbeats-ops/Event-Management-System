-- Wave 1.1: identity, tenancy, RBAC, audit, consent (Req 1.1–1.4, 7.3).
-- The API connects as role ep_app. ep_app is NOT the table owner and has no BYPASSRLS,
-- so every policy below applies to it. Migrations run as the owner.

DO $$ BEGIN
  CREATE ROLE ep_app NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

GRANT USAGE ON SCHEMA public TO ep_app;

-- ---------------------------------------------------------------- context helpers
CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_is_platform_admin() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.is_platform_admin', true), '') = 'true'
$$;

-- ---------------------------------------------------------------- users (global identity)
-- No tenant_id: one person can belong to many tenants (Req 1.1.6).
CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              text NULL,
  email_verified_at  timestamptz NULL,
  phone_e164         text NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  phone_verified_at  timestamptz NULL,
  name               text NULL,
  locale             text NOT NULL DEFAULT 'en-ZA',
  mfa_secret_enc     text NULL,
  mfa_enabled        boolean NOT NULL DEFAULT false,
  is_platform_admin  boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR phone_e164 IS NOT NULL)
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX users_phone_uq ON users (phone_e164) WHERE phone_e164 IS NOT NULL;

CREATE TABLE sessions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users(id),
  refresh_token_hash  text NOT NULL UNIQUE,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  revoked_at          timestamptz NULL,
  user_agent          text NULL,
  ip                  text NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE otp_challenges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destination  text NOT NULL,              -- normalised email or E.164 phone
  purpose      text NOT NULL,              -- login | step_up | transfer
  code_hash    text NOT NULL,
  attempts     int  NOT NULL DEFAULT 0,
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_dest_idx ON otp_challenges (destination, created_at DESC);

-- ---------------------------------------------------------------- tenants
CREATE TYPE tenant_type AS ENUM ('organizer', 'venue_owner');
CREATE TYPE verification_status AS ENUM ('pending', 'approved', 'rejected', 'suspended');
CREATE TYPE plan_tier AS ENUM ('free', 'pro');

CREATE TABLE tenants (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type                 tenant_type NOT NULL,
  slug                 text NOT NULL CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$'),
  display_name         text NOT NULL,
  legal_name           text NULL,
  country              char(2) NOT NULL,
  default_currency     char(3) NOT NULL,
  verification_status  verification_status NOT NULL DEFAULT 'pending',
  plan                 plan_tier NOT NULL DEFAULT 'free',
  custom_domain        text NULL,
  branding             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by           uuid NULL REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX tenants_slug_uq ON tenants (lower(slug));
CREATE UNIQUE INDEX tenants_domain_uq ON tenants (lower(custom_domain)) WHERE custom_domain IS NOT NULL;

-- Old slugs keep redirecting (Req 1.3.3). A retired slug cannot be taken by another tenant.
CREATE TABLE tenant_slug_history (
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  old_slug    text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, old_slug)
);
CREATE UNIQUE INDEX tenant_slug_history_uq ON tenant_slug_history (lower(old_slug));

-- ---------------------------------------------------------------- RBAC
CREATE TABLE roles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  name         text NOT NULL,
  builtin_key  text NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX roles_name_uq ON roles (tenant_id, lower(name));

CREATE TABLE role_permissions (
  tenant_id        uuid NOT NULL,
  role_id          uuid NOT NULL,
  permission_code  text NOT NULL,
  PRIMARY KEY (role_id, permission_code),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id) ON DELETE CASCADE
);

CREATE TYPE membership_status AS ENUM ('active', 'removed');

CREATE TABLE memberships (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  role_id     uuid NOT NULL,
  scope       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"eventIds":[...],"gateIds":[...]}
  status      membership_status NOT NULL DEFAULT 'active',
  invited_by  uuid NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  removed_at  timestamptz NULL,
  UNIQUE (tenant_id, user_id),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id) WHERE status = 'active';

-- Tenants the current user belongs to. SECURITY DEFINER so it can read memberships
-- without the tenant filter; it only ever returns the caller's own rows.
CREATE OR REPLACE FUNCTION app_user_tenant_ids() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT tenant_id FROM memberships WHERE user_id = app_user_id() AND status = 'active'
$$;

-- Public brand-hub routing (Req 1.3.1, 1.3.3): returns the tenant and whether to redirect.
-- Returns public fields only.
CREATE OR REPLACE FUNCTION resolve_tenant_slug(p_slug text)
RETURNS TABLE (tenant_id uuid, current_slug text, is_redirect boolean, display_name text,
               tenant_type tenant_type, branding jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.slug, false, t.display_name, t.type, t.branding
    FROM tenants t WHERE lower(t.slug) = lower(p_slug)
  UNION ALL
  SELECT t.id, t.slug, true, t.display_name, t.type, t.branding
    FROM tenant_slug_history h JOIN tenants t ON t.id = h.tenant_id
   WHERE lower(h.old_slug) = lower(p_slug)
  LIMIT 1
$$;

-- Slug is free if no tenant uses it now and none used it before (cross-tenant check).
CREATE OR REPLACE FUNCTION slug_is_available(p_slug text, p_tenant uuid DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT NOT EXISTS (SELECT 1 FROM tenants WHERE lower(slug) = lower(p_slug) AND id IS DISTINCT FROM p_tenant)
     AND NOT EXISTS (SELECT 1 FROM tenant_slug_history WHERE lower(old_slug) = lower(p_slug)
                      AND tenant_id IS DISTINCT FROM p_tenant)
$$;

-- ---------------------------------------------------------------- verification (KYC/KYB)
CREATE TYPE kyc_status AS ENUM ('pending', 'approved', 'rejected');

CREATE TABLE kyc_submissions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  documents     jsonb NOT NULL,
  status        kyc_status NOT NULL DEFAULT 'pending',
  submitted_by  uuid NOT NULL REFERENCES users(id),
  reviewer_id   uuid NULL REFERENCES users(id),
  reason        text NULL,
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz NULL
);
CREATE INDEX kyc_pending_idx ON kyc_submissions (submitted_at) WHERE status = 'pending';

-- ---------------------------------------------------------------- impersonation (Req 1.1.5)
CREATE TABLE impersonation_sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id  uuid NOT NULL REFERENCES users(id),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  reason         text NOT NULL CHECK (length(trim(reason)) >= 10),
  started_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  ended_at       timestamptz NULL,
  CHECK (expires_at <= started_at + interval '60 minutes')
);

-- ---------------------------------------------------------------- audit (append-only, Req 7.3.3)
CREATE TABLE audit_log (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NULL,
  actor_user_id    uuid NULL,
  impersonation_id uuid NULL,
  action           text NOT NULL,
  entity           text NULL,
  entity_id        text NULL,
  diff             jsonb NULL,
  ip               text NULL,
  correlation_id   text NULL,
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_tenant_idx ON audit_log (tenant_id, at DESC);

-- ---------------------------------------------------------------- consent (Req 1.6.4, 4.4.6, 7.3.1)
CREATE TYPE consent_channel AS ENUM ('email', 'sms', 'whatsapp', 'push');
CREATE TYPE consent_purpose AS ENUM ('transactional', 'marketing');
CREATE TYPE consent_state AS ENUM ('opt_in', 'opt_out');

CREATE TABLE consents (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NULL REFERENCES tenants(id),   -- NULL = platform-level consent
  user_id     uuid NULL REFERENCES users(id),
  phone_e164  text NULL,
  email       text NULL,
  channel     consent_channel NOT NULL,
  purpose     consent_purpose NOT NULL,
  state       consent_state NOT NULL,
  source      text NOT NULL,                       -- web_checkout | whatsapp | app | import
  wording     text NOT NULL,                       -- exact text shown
  at          timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR phone_e164 IS NOT NULL OR email IS NOT NULL)
);
CREATE INDEX consents_lookup_idx ON consents (channel, phone_e164, at DESC);

-- ---------------------------------------------------------------- row-level security
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenants_read ON tenants FOR SELECT
  USING (id = app_tenant_id() OR id IN (SELECT app_user_tenant_ids()) OR app_is_platform_admin());
CREATE POLICY tenants_create ON tenants FOR INSERT
  WITH CHECK (app_user_id() IS NOT NULL AND created_by = app_user_id());
CREATE POLICY tenants_update ON tenants FOR UPDATE
  USING (id = app_tenant_id() OR app_is_platform_admin())
  WITH CHECK (id = app_tenant_id() OR app_is_platform_admin());

-- Standard tenant policy for every table with tenant_id.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_slug_history','roles','role_permissions','memberships','kyc_submissions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = app_tenant_id() OR app_is_platform_admin())
      WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin())$f$, t);
  END LOOP;
END $$;

-- Tenant creation sets app.tenant_id to the new id first (server-generated), so the
-- standard policy covers seeding its roles and owner membership in the same transaction.
-- Users can see their own memberships in every tenant (tenant switcher).
CREATE POLICY memberships_own ON memberships FOR SELECT USING (user_id = app_user_id());

ALTER TABLE impersonation_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY impersonation_admin ON impersonation_sessions
  USING (app_is_platform_admin()) WITH CHECK (app_is_platform_admin());

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit_log FOR SELECT
  USING (tenant_id = app_tenant_id() OR app_is_platform_admin());
CREATE POLICY audit_write ON audit_log FOR INSERT
  WITH CHECK (tenant_id IS NULL OR tenant_id = app_tenant_id() OR app_is_platform_admin()
              OR tenant_id IN (SELECT app_user_tenant_ids()));

ALTER TABLE consents ENABLE ROW LEVEL SECURITY;
CREATE POLICY consents_access ON consents
  USING (user_id = app_user_id() OR tenant_id = app_tenant_id() OR app_is_platform_admin())
  WITH CHECK (true);

-- ---------------------------------------------------------------- grants
GRANT SELECT, INSERT, UPDATE ON users, sessions, otp_challenges TO ep_app;
GRANT SELECT, INSERT, UPDATE ON tenants, tenant_slug_history, roles, memberships, kyc_submissions,
  impersonation_sessions TO ep_app;
GRANT SELECT, INSERT, DELETE ON role_permissions TO ep_app;
GRANT DELETE ON tenant_slug_history TO ep_app;
-- System tables from 0001 (outbox is exempt from tenant RLS: the relay reads across tenants).
GRANT SELECT, INSERT, UPDATE ON outbox TO ep_app;
GRANT SELECT, INSERT ON processed_events TO ep_app;
GRANT DELETE ON roles TO ep_app;
GRANT SELECT, INSERT ON audit_log, consents TO ep_app;      -- append-only: no UPDATE/DELETE
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ep_app;
GRANT EXECUTE ON FUNCTION app_tenant_id(), app_user_id(), app_is_platform_admin(), app_user_tenant_ids(),
  resolve_tenant_slug(text), slug_is_available(text, uuid) TO ep_app;
