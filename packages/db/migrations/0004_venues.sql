-- Wave 1.2: venues, space hierarchy, amenities, layouts (Req 1.5.1–1.5.3, 2.1).

CREATE TABLE venues (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL,
  address     jsonb NOT NULL,                 -- {line1, city, province, postalCode, country}
  city        text GENERATED ALWAYS AS (lower(address->>'city')) STORED,
  lat         double precision NULL,
  lng         double precision NULL,
  timezone    text NOT NULL DEFAULT 'Africa/Johannesburg',
  published   boolean NOT NULL DEFAULT false,  -- listed in the venue marketplace
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX venues_tenant_idx ON venues (tenant_id);
CREATE INDEX venues_city_idx ON venues (city) WHERE published;

-- Unlimited depth: Venue → Hall A → Room A1. `path` = '/<root id>/<child id>/…/' for subtree queries.
CREATE TABLE spaces (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  venue_id         uuid NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
  parent_space_id  uuid NULL REFERENCES spaces(id),
  path             text NOT NULL,
  depth            int  NOT NULL CHECK (depth BETWEEN 0 AND 20),
  name             text NOT NULL,
  capacities       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {theatre, banquet, cocktail, classroom, standing}
  setup_buffer     interval NOT NULL DEFAULT '0',
  strike_buffer    interval NOT NULL DEFAULT '0',
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (venue_id, parent_space_id, name)
);
CREATE INDEX spaces_path_idx ON spaces (venue_id, path text_pattern_ops);

CREATE TABLE amenity_tags (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  name                 text NOT NULL,
  unit                 text NULL,              -- "each", "hour", "day"
  default_price_minor  bigint NULL CHECK (default_price_minor >= 0)
);
CREATE UNIQUE INDEX amenity_tags_name_uq ON amenity_tags (tenant_id, lower(name));

CREATE TABLE space_amenities (
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  space_id        uuid NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  amenity_tag_id  uuid NOT NULL REFERENCES amenity_tags(id) ON DELETE CASCADE,
  quantity        int  NOT NULL DEFAULT 1 CHECK (quantity > 0),
  price_minor     bigint NULL CHECK (price_minor >= 0),
  PRIMARY KEY (space_id, amenity_tag_id)
);

CREATE TABLE layouts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  space_id    uuid NOT NULL REFERENCES spaces(id),
  name        text NOT NULL,
  cloned_from uuid NULL REFERENCES layouts(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Immutable: rows are inserted, never updated (Req 2.1.4). No UPDATE/DELETE grant below.
CREATE TABLE layout_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  layout_id   uuid NOT NULL REFERENCES layouts(id),
  version     int  NOT NULL CHECK (version > 0),
  doc         jsonb NOT NULL,
  stats       jsonb NOT NULL,
  seat_count  int  NOT NULL,
  capacity    int  NOT NULL,
  created_by  uuid NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (layout_id, version)
);

-- ---------------------------------------------------------------- RLS
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['venues','spaces','amenity_tags','space_amenities','layouts','layout_versions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = app_tenant_id() OR app_is_platform_admin())
      WITH CHECK (tenant_id = app_tenant_id() OR app_is_platform_admin())$f$, t);
  END LOOP;
END $$;

-- Marketplace: anyone (incl. other tenants' organizers) can read published venues and what hangs off them.
CREATE POLICY venues_public ON venues FOR SELECT USING (published);
CREATE POLICY spaces_public ON spaces FOR SELECT
  USING (EXISTS (SELECT 1 FROM venues v WHERE v.id = venue_id AND v.published));
CREATE POLICY amenity_tags_public ON amenity_tags FOR SELECT
  USING (EXISTS (SELECT 1 FROM venues v WHERE v.tenant_id = amenity_tags.tenant_id AND v.published));
CREATE POLICY space_amenities_public ON space_amenities FOR SELECT
  USING (EXISTS (SELECT 1 FROM spaces s JOIN venues v ON v.id = s.venue_id WHERE s.id = space_id AND v.published));
CREATE POLICY layouts_public ON layouts FOR SELECT
  USING (EXISTS (SELECT 1 FROM spaces s JOIN venues v ON v.id = s.venue_id WHERE s.id = space_id AND v.published));
CREATE POLICY layout_versions_public ON layout_versions FOR SELECT
  USING (EXISTS (SELECT 1 FROM layouts l JOIN spaces s ON s.id = l.space_id JOIN venues v ON v.id = s.venue_id
                 WHERE l.id = layout_id AND v.published));

GRANT SELECT, INSERT, UPDATE, DELETE ON venues, spaces, amenity_tags, space_amenities, layouts TO ep_app;
GRANT SELECT, INSERT ON layout_versions TO ep_app;
