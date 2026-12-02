-- StockRoom Multi-Tenant Schema Extension
-- Adds sub-site locations, staff_roles & staff_role_assignments, SERVICE_ADMIN role support,
-- and item_variants (plus item_code on products) with company-scoped composite uniqueness.

BEGIN;

-- 1. Extend users.role CHECK constraint to include SERVICE_ADMIN (preserving SERVICE_RETURNS)
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  SELECT conname INTO v_conname
  FROM pg_constraint
  WHERE conrelid = 'users'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%role%';

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', v_conname);
  END IF;
END $$;

ALTER TABLE users
  ADD CONSTRAINT users_role_check CHECK (
    role IN (
      'ADMINISTRATOR',
      'CENTRAL_STORE',
      'STORE_MANAGER',
      'STORE_STAFF',
      'SERVICE_ADMIN',
      'SERVICE_RETURNS',
      'VIEWER'
    )
  );

-- 2. Sub-site Locations (bins / zones / shelves scoped by company_id and site_id)
CREATE TABLE IF NOT EXISTS locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  site_id UUID NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  code VARCHAR(32) NOT NULL,
  name VARCHAR(160) NOT NULL,
  location_type VARCHAR(32) NOT NULL DEFAULT 'STORAGE' CHECK (
    location_type IN ('MAIN_FLOOR', 'BACKROOM', 'QUARANTINE', 'STORAGE', 'DISPLAY', 'SERVICE_BAY')
  ),
  zone VARCHAR(64),
  aisle VARCHAR(32),
  shelf VARCHAR(32),
  bin VARCHAR(32),
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_locations_company_site_code UNIQUE (company_id, site_id, code)
);

CREATE INDEX IF NOT EXISTS idx_locations_company_site_active
  ON locations (company_id, site_id, is_active);

-- Optional location tracking on inventory_units and stock_ledger
ALTER TABLE inventory_units
  ADD COLUMN IF NOT EXISTS location_id UUID REFERENCES locations(id) ON DELETE SET NULL;

ALTER TABLE stock_ledger
  ADD COLUMN IF NOT EXISTS location_id UUID REFERENCES locations(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_units_company_site_location
  ON inventory_units (company_id, site_id, location_id)
  WHERE location_id IS NOT NULL;

-- 3. Staff Roles & Role Assignments (tenant-scoped)
CREATE TABLE IF NOT EXISTS staff_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code VARCHAR(32) NOT NULL CHECK (
    code IN (
      'ADMINISTRATOR',
      'CENTRAL_STORE',
      'STORE_MANAGER',
      'STORE_STAFF',
      'SERVICE_ADMIN',
      'SERVICE_RETURNS',
      'VIEWER'
    )
  ),
  name VARCHAR(100) NOT NULL,
  description TEXT,
  is_system BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_staff_roles_company_code UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS staff_role_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  staff_role_id UUID NOT NULL REFERENCES staff_roles(id) ON DELETE CASCADE,
  site_id UUID REFERENCES sites(id) ON DELETE CASCADE,
  assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_role_assignments_site
  ON staff_role_assignments (company_id, user_id, staff_role_id, site_id)
  WHERE site_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_role_assignments_company_wide
  ON staff_role_assignments (company_id, user_id, staff_role_id)
  WHERE site_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_staff_role_assignments_user
  ON staff_role_assignments (company_id, user_id);

-- 4. Item Codes on Products & Item Variants (strictly unique within each company)
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS item_code VARCHAR(80);

UPDATE products
SET item_code = sku
WHERE item_code IS NULL;

ALTER TABLE products
  ALTER COLUMN item_code SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_products_company_item_code'
      AND conrelid = 'products'::regclass
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT uq_products_company_item_code UNIQUE (company_id, item_code);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS item_variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  item_code VARCHAR(80) NOT NULL,
  sku VARCHAR(80) NOT NULL,
  variant_name VARCHAR(160) NOT NULL,
  color VARCHAR(64),
  storage_capacity VARCHAR(64),
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  mrp NUMERIC(12, 2) CHECK (mrp IS NULL OR mrp >= 0),
  is_serialized BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_item_variants_company_item_code UNIQUE (company_id, item_code),
  CONSTRAINT uq_item_variants_company_sku UNIQUE (company_id, sku)
);

CREATE INDEX IF NOT EXISTS idx_item_variants_company_product
  ON item_variants (company_id, product_id, is_active);

COMMIT;
