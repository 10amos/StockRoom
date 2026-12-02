BEGIN;

ALTER TABLE import_batches
  ADD COLUMN IF NOT EXISTS uploaded_by_user_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'COMPLETED',
  ADD COLUMN IF NOT EXISTS skipped_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_idempotent_replay BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS error_message TEXT,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS file_data BYTEA;

UPDATE import_batches
SET uploaded_by_user_id = COALESCE(uploaded_by_user_id, created_by),
    skipped_count = GREATEST(skipped_count, excluded_count),
    completed_at = COALESCE(completed_at, created_at)
WHERE status = 'COMPLETED';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'import_batches_status_check'
      AND conrelid = 'import_batches'::regclass
  ) THEN
    ALTER TABLE import_batches
      ADD CONSTRAINT import_batches_status_check
      CHECK (status IN ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED'));
  END IF;
END $$;

ALTER TABLE import_batch_rows
  ADD COLUMN IF NOT EXISTS status VARCHAR(16),
  ADD COLUMN IF NOT EXISTS normalized_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS item_variant_id UUID REFERENCES item_variants(id),
  ADD COLUMN IF NOT EXISTS unit_id UUID REFERENCES inventory_units(id),
  ADD COLUMN IF NOT EXISTS row_key VARCHAR(64),
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE import_batch_rows
SET status = CASE disposition
      WHEN 'LOADED' THEN 'LOADED'
      WHEN 'LOADED_WITH_CORRECTION' THEN 'CORRECTED'
      ELSE 'SKIPPED'
    END,
    reason = COALESCE(NULLIF(reason, ''), notes, '');

ALTER TABLE import_batch_rows
  ALTER COLUMN status SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'import_batch_rows_status_check'
      AND conrelid = 'import_batch_rows'::regclass
  ) THEN
    ALTER TABLE import_batch_rows
      ADD CONSTRAINT import_batch_rows_status_check
      CHECK (status IN ('LOADED', 'CORRECTED', 'SKIPPED'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_import_batches_company_created
  ON import_batches (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_import_batch_rows_batch_status
  ON import_batch_rows (batch_id, status, row_number);

CREATE UNIQUE INDEX IF NOT EXISTS uq_import_batch_rows_loaded_row_key
  ON import_batch_rows (batch_id, row_key)
  WHERE row_key IS NOT NULL AND status IN ('LOADED', 'CORRECTED');

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_movements_import_reference
  ON stock_movements (company_id, reference_type, reference_id)
  WHERE reference_type = 'IMPORT_BATCH';

COMMIT;
