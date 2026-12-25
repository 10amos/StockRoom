-- Two-Step Stock Transfer Status Extension
-- Supports DRAFT -> DISPATCHED -> RECEIVED (while preserving IN_TRANSIT & PARTIAL_DISCREPANCY)

BEGIN;

-- Repair databases created from an earlier partial migration state.
ALTER TABLE stock_ledger
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_ledger_product_site_time
  ON stock_ledger (company_id, product_id, site_id, created_at DESC);

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  SELECT conname INTO v_conname
  FROM pg_constraint
  WHERE conrelid = 'transfers'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%status%';

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE transfers DROP CONSTRAINT %I', v_conname);
  END IF;
END $$;

ALTER TABLE transfers
  ADD CONSTRAINT transfers_status_check CHECK (
    status IN (
      'DRAFT',
      'DISPATCHED',
      'IN_TRANSIT',
      'RECEIVED',
      'PARTIAL_DISCREPANCY'
    )
  );

COMMIT;
