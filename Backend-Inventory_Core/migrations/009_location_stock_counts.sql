BEGIN;

ALTER TABLE stock_counts
  ADD COLUMN location_id UUID REFERENCES locations(id),
  ADD COLUMN submitted_by UUID REFERENCES users(id),
  ADD COLUMN submitted_at TIMESTAMPTZ,
  ADD COLUMN rejected_by UUID REFERENCES users(id),
  ADD COLUMN rejected_at TIMESTAMPTZ,
  ADD COLUMN rejection_reason TEXT;

ALTER TABLE stock_counts
  DROP CONSTRAINT IF EXISTS stock_counts_status_check;

UPDATE stock_counts
SET status = CASE status
  WHEN 'OPEN' THEN 'DRAFT'
  WHEN 'SUBMITTED' THEN 'PENDING_APPROVAL'
  ELSE status
END;

ALTER TABLE stock_counts
  ALTER COLUMN status TYPE VARCHAR(24),
  ALTER COLUMN status SET DEFAULT 'DRAFT',
  ADD CONSTRAINT stock_counts_status_check
    CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'));

ALTER TABLE count_lines
  ADD COLUMN expected_units JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN counted_identifiers JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN variance INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_stock_counts_company_status_created
  ON stock_counts (company_id, status, created_at DESC);

CREATE INDEX idx_count_lines_count_product
  ON count_lines (count_id, product_id);

ALTER TABLE inventory_units
  DROP CONSTRAINT IF EXISTS inventory_units_status_check,
  ADD CONSTRAINT inventory_units_status_check
    CHECK (status IN (
      'AVAILABLE',
      'SEALED',
      'OPEN_BOX',
      'DEMO',
      'IN_TRANSIT',
      'FAULTY',
      'AT_SERVICE_CENTRE',
      'RETURNED_TO_BRAND',
      'SOLD',
      'MISSING'
    ));

COMMIT;
