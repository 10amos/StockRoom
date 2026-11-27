-- StockRoom Release 1.0 - PostgreSQL Schema Migration
-- Enforces multi-company isolation, non-negative stock, serial/IMEI uniqueness,
-- last-5-digit lookup performance, immutable audit/ledger history, and legacy import tracking.

BEGIN;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Multi-company & sites
CREATE TABLE IF NOT EXISTS companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  code VARCHAR(32) NOT NULL,
  name VARCHAR(160) NOT NULL,
  site_type VARCHAR(16) NOT NULL CHECK (site_type IN ('CENTRAL', 'STORE')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  email VARCHAR(180) NOT NULL,
  full_name VARCHAR(160) NOT NULL,
  password_hash TEXT NOT NULL,
  role VARCHAR(32) NOT NULL CHECK (
    role IN ('ADMINISTRATOR', 'CENTRAL_STORE', 'SERVICE_RETURNS', 'STORE_MANAGER', 'STORE_STAFF', 'VIEWER')
  ),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, email)
);

CREATE TABLE IF NOT EXISTS user_sites (
  user_id UUID NOT NULL REFERENCES users(id),
  site_id UUID NOT NULL REFERENCES sites(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, site_id)
);

-- 2. Item / Model Master
CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  sku VARCHAR(80) NOT NULL,
  brand VARCHAR(100) NOT NULL,
  category VARCHAR(80) NOT NULL,
  model_name VARCHAR(160) NOT NULL,
  variant_spec VARCHAR(160),
  hsn_code VARCHAR(32),
  mrp NUMERIC(12, 2) CHECK (mrp IS NULL OR mrp >= 0),
  is_serialized BOOLEAN NOT NULL DEFAULT TRUE,
  is_discontinued BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, sku)
);

CREATE INDEX IF NOT EXISTS idx_products_company_search
  ON products (company_id, brand, model_name);

-- 3. Individual Serial / IMEI Units
CREATE TABLE IF NOT EXISTS inventory_units (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  product_id UUID NOT NULL REFERENCES products(id),
  site_id UUID REFERENCES sites(id), -- NULL while IN_TRANSIT or external/returned
  imei_primary VARCHAR(32),
  imei_secondary VARCHAR(32),
  serial_number VARCHAR(80),
  status VARCHAR(24) NOT NULL CHECK (
    status IN (
      'SEALED',
      'OPEN_BOX',
      'DEMO',
      'IN_TRANSIT',
      'FAULTY',
      'AT_SERVICE_CENTRE',
      'RETURNED_TO_BRAND',
      'SOLD'
    )
  ),
  needs_correction BOOLEAN NOT NULL DEFAULT FALSE,
  correction_reason TEXT,
  original_purchase_date DATE,
  bill_number VARCHAR(80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    imei_primary IS NOT NULL
    OR imei_secondary IS NOT NULL
    OR serial_number IS NOT NULL
  ),
  CHECK (
    (status = 'IN_TRANSIT' AND site_id IS NULL)
    OR (status <> 'IN_TRANSIT')
  )
);

-- Prevent duplicate identifiers within a company
CREATE UNIQUE INDEX IF NOT EXISTS uq_units_company_imei_primary
  ON inventory_units (company_id, imei_primary)
  WHERE imei_primary IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_units_company_imei_secondary
  ON inventory_units (company_id, imei_secondary)
  WHERE imei_secondary IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_units_company_serial
  ON inventory_units (company_id, serial_number)
  WHERE serial_number IS NOT NULL;

-- Fast lookup by last 5 digits (supports scanner/manual last-5 habit)
CREATE INDEX IF NOT EXISTS idx_units_last5_imei1
  ON inventory_units (company_id, RIGHT(imei_primary, 5))
  WHERE imei_primary IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_units_last5_imei2
  ON inventory_units (company_id, RIGHT(imei_secondary, 5))
  WHERE imei_secondary IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_units_last5_serial
  ON inventory_units (company_id, RIGHT(serial_number, 5))
  WHERE serial_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_units_company_site_status
  ON inventory_units (company_id, site_id, status);

-- 4. Immutable Stock Ledger & Running Balance
CREATE TABLE IF NOT EXISTS stock_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  product_id UUID NOT NULL REFERENCES products(id),
  site_id UUID NOT NULL REFERENCES sites(id),
  unit_id UUID REFERENCES inventory_units(id),
  txn_type VARCHAR(32) NOT NULL CHECK (
    txn_type IN (
      'RECEIPT',
      'TRANSFER_OUT',
      'TRANSFER_IN',
      'SALE',
      'DEMO_OUT',
      'DEMO_RETURN',
      'DEMO_TO_OPEN_BOX',
      'FAULTY_OUT',
      'REPLACEMENT_IN',
      'COUNT_ADJUSTMENT',
      'REVERSAL',
      'OPENING_LOAD'
    )
  ),
  quantity_delta INTEGER NOT NULL CHECK (quantity_delta <> 0),
  running_balance INTEGER NOT NULL CHECK (running_balance >= 0),
  reason_code VARCHAR(40),
  notes TEXT,
  reference_no VARCHAR(100),
  actor_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_product_site_time
  ON stock_ledger (company_id, product_id, site_id, created_at DESC);

-- 5. Unit Status & Movement Audit History
CREATE TABLE IF NOT EXISTS unit_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  unit_id UUID NOT NULL REFERENCES inventory_units(id),
  from_status VARCHAR(24),
  to_status VARCHAR(24) NOT NULL,
  from_site_id UUID REFERENCES sites(id),
  to_site_id UUID REFERENCES sites(id),
  reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  actor_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_unit_history_unit_time
  ON unit_history (unit_id, created_at DESC);

-- 6. Purchase Orders & Receipts
CREATE TABLE IF NOT EXISTS purchase_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  site_id UUID NOT NULL REFERENCES sites(id),
  po_number VARCHAR(80) NOT NULL,
  supplier_name VARCHAR(160) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PARTIAL', 'CLOSED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, po_number)
);

CREATE TABLE IF NOT EXISTS po_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id UUID NOT NULL REFERENCES purchase_orders(id),
  product_id UUID NOT NULL REFERENCES products(id),
  ordered_qty INTEGER NOT NULL CHECK (ordered_qty > 0),
  received_qty INTEGER NOT NULL DEFAULT 0 CHECK (received_qty >= 0 AND received_qty <= ordered_qty),
  UNIQUE (po_id, product_id)
);

-- 7. Two-Step Transfers
CREATE TABLE IF NOT EXISTS transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  transfer_no VARCHAR(80) NOT NULL,
  from_site_id UUID NOT NULL REFERENCES sites(id),
  to_site_id UUID NOT NULL REFERENCES sites(id),
  vehicle_ref VARCHAR(100),
  status VARCHAR(28) NOT NULL DEFAULT 'IN_TRANSIT'
    CHECK (status IN ('IN_TRANSIT', 'RECEIVED', 'PARTIAL_DISCREPANCY')),
  manager_note TEXT,
  dispatched_by UUID REFERENCES users(id),
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  received_by UUID REFERENCES users(id),
  received_at TIMESTAMPTZ,
  UNIQUE (company_id, transfer_no),
  CHECK (from_site_id <> to_site_id)
);

CREATE TABLE IF NOT EXISTS transfer_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id UUID NOT NULL REFERENCES transfers(id),
  product_id UUID NOT NULL REFERENCES products(id),
  unit_id UUID REFERENCES inventory_units(id),
  dispatched_qty INTEGER NOT NULL CHECK (dispatched_qty > 0),
  received_qty INTEGER CHECK (received_qty IS NULL OR received_qty >= 0),
  discrepancy_note TEXT
);

-- 8. Stock Counts & Adjustments
CREATE TABLE IF NOT EXISTS stock_counts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  site_id UUID NOT NULL REFERENCES sites(id),
  scope_label VARCHAR(160) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'SUBMITTED', 'APPROVED')),
  requires_escalation BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES users(id),
  approved_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS count_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  count_id UUID NOT NULL REFERENCES stock_counts(id),
  product_id UUID NOT NULL REFERENCES products(id),
  scanned_identifier VARCHAR(80),
  system_qty INTEGER NOT NULL DEFAULT 0,
  counted_qty INTEGER NOT NULL CHECK (counted_qty >= 0),
  adjustment_reason VARCHAR(40) CHECK (
    adjustment_reason IS NULL OR adjustment_reason IN (
      'DAMAGED', 'THEFT_SUSPECTED', 'MISCOUNT', 'FOUND', 'WRONG_UNIT_RECEIVED', 'OTHER'
    )
  ),
  reason_note TEXT
);

-- 9. Idempotent Legacy Data Import Batches & Row Report
CREATE TABLE IF NOT EXISTS import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  file_name VARCHAR(255) NOT NULL,
  file_sha256 VARCHAR(64) NOT NULL,
  total_rows INTEGER NOT NULL DEFAULT 0,
  loaded_count INTEGER NOT NULL DEFAULT 0,
  corrected_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, file_sha256)
);

CREATE TABLE IF NOT EXISTS import_batch_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES import_batches(id),
  company_id UUID NOT NULL REFERENCES companies(id),
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  disposition VARCHAR(28) NOT NULL CHECK (disposition IN ('LOADED', 'LOADED_WITH_CORRECTION', 'EXCLUDED')),
  notes TEXT NOT NULL DEFAULT '',
  raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (batch_id, row_number)
);

-- Backfill compatibility when the earlier import table names are already deployed.
ALTER TABLE import_batches ADD COLUMN IF NOT EXISTS file_name VARCHAR(255);
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'import_batches' AND column_name = 'source_filename'
  ) THEN
    UPDATE import_batches SET file_name = COALESCE(file_name, source_filename);
    ALTER TABLE import_batches ALTER COLUMN source_filename DROP NOT NULL;
  END IF;
END $$;
UPDATE import_batches SET file_name = COALESCE(file_name, 'legacy-import.xlsx');
ALTER TABLE import_batches ALTER COLUMN file_name SET NOT NULL;

ALTER TABLE import_batch_rows ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE import_batch_rows ADD COLUMN IF NOT EXISTS disposition VARCHAR(28);
ALTER TABLE import_batch_rows ADD COLUMN IF NOT EXISTS notes TEXT;
UPDATE import_batch_rows r
SET company_id = b.company_id
FROM import_batches b
WHERE r.batch_id = b.id AND r.company_id IS NULL;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'import_batch_rows' AND column_name = 'outcome'
  ) THEN
    UPDATE import_batch_rows SET disposition = COALESCE(disposition, outcome);
    ALTER TABLE import_batch_rows ALTER COLUMN outcome DROP NOT NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'import_batch_rows' AND column_name = 'detail_reason'
  ) THEN
    UPDATE import_batch_rows SET notes = COALESCE(notes, detail_reason);
    ALTER TABLE import_batch_rows ALTER COLUMN detail_reason DROP NOT NULL;
  END IF;
END $$;
UPDATE import_batch_rows
SET disposition = COALESCE(disposition, 'EXCLUDED'),
    notes = COALESCE(notes, 'Legacy import row; disposition backfilled during migration');
ALTER TABLE import_batch_rows ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE import_batch_rows ALTER COLUMN disposition SET NOT NULL;
ALTER TABLE import_batch_rows ALTER COLUMN notes SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'import_batch_rows_disposition_check'
      AND conrelid = 'import_batch_rows'::regclass
  ) THEN
    ALTER TABLE import_batch_rows
      ADD CONSTRAINT import_batch_rows_disposition_check
      CHECK (disposition IN ('LOADED', 'LOADED_WITH_CORRECTION', 'EXCLUDED'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_import_batch_rows_batch_disposition
  ON import_batch_rows (batch_id, disposition, row_number);

COMMIT;