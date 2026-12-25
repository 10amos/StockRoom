-- Repair partially applied transfer migrations without mutating append-only movements.
BEGIN;

ALTER TABLE transfers
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE stock_ledger
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE transfers
  ALTER COLUMN dispatched_at DROP NOT NULL,
  ALTER COLUMN dispatched_at DROP DEFAULT,
  ALTER COLUMN status DROP DEFAULT;

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'transfers'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE transfers DROP CONSTRAINT %I', v_conname);
  END LOOP;
END $$;

UPDATE transfers
SET status = CASE UPPER(status)
  WHEN 'DRAFT' THEN 'draft'
  WHEN 'DISPATCHED' THEN 'dispatched'
  WHEN 'IN_TRANSIT' THEN 'dispatched'
  WHEN 'RECEIVED' THEN 'received'
  WHEN 'PARTIAL_DISCREPANCY' THEN 'received'
  ELSE status
END
WHERE status <> LOWER(status)
   OR UPPER(status) IN ('IN_TRANSIT', 'PARTIAL_DISCREPANCY');

ALTER TABLE transfers
  ALTER COLUMN status SET DEFAULT 'draft',
  ADD CONSTRAINT transfers_status_check
    CHECK (status IN ('draft', 'dispatched', 'received'));

CREATE INDEX IF NOT EXISTS idx_transfers_company_status_created
  ON transfers (company_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_ledger_product_site_time
  ON stock_ledger (company_id, product_id, site_id, created_at DESC);

COMMIT;
