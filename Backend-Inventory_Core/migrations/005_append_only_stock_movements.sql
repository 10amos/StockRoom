-- Append-Only Stock Movement Ledger & Immutability Triggers
-- Enforces company/site/location/item_variant scoping, signed delta_qty,
-- actor_user_id attribution, and database-level immutability (no UPDATE or DELETE).

BEGIN;

CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  site_id UUID NOT NULL REFERENCES sites(id),
  location_id UUID REFERENCES locations(id) ON DELETE SET NULL,
  item_variant_id UUID NOT NULL REFERENCES item_variants(id),
  product_id UUID REFERENCES products(id),
  movement_type VARCHAR(32) NOT NULL CHECK (
    movement_type IN (
      'RECEIPT',
      'TRANSFER_OUT',
      'TRANSFER_IN',
      'SALE',
      'DEMO_MARK',
      'OPEN_BOX_CONVERT',
      'FAULTY_MARK',
      'SERVICE_OUT',
      'REPLACEMENT_IN',
      'COUNT_ADJUSTMENT',
      'LEGACY_IMPORT',
      'REVERSAL'
    )
  ),
  stock_status VARCHAR(24) NOT NULL DEFAULT 'SEALED' CHECK (
    stock_status IN (
      'SEALED',
      'DEMO',
      'OPEN_BOX',
      'IN_TRANSIT',
      'FAULTY',
      'AT_SERVICE_CENTRE'
    )
  ),
  delta_qty INTEGER NOT NULL CHECK (delta_qty <> 0),
  unit_id UUID REFERENCES inventory_units(id),
  actor_user_id UUID NOT NULL REFERENCES users(id),
  reference_type VARCHAR(48),
  reference_id VARCHAR(100),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_soh
  ON stock_movements (company_id, site_id, location_id, item_variant_id, stock_status);

CREATE INDEX IF NOT EXISTS idx_stock_movements_history
  ON stock_movements (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_stock_movements_unit
  ON stock_movements (company_id, unit_id)
  WHERE unit_id IS NOT NULL;

CREATE OR REPLACE FUNCTION prevent_stock_movement_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only; % operations are forbidden. Append a compensating movement instead.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_stock_movements_immutable ON stock_movements;
CREATE TRIGGER trg_stock_movements_immutable
  BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION prevent_stock_movement_mutation();

DROP TRIGGER IF EXISTS trg_stock_ledger_immutable ON stock_ledger;
CREATE TRIGGER trg_stock_ledger_immutable
  BEFORE UPDATE OR DELETE ON stock_ledger
  FOR EACH ROW
  EXECUTE FUNCTION prevent_stock_movement_mutation();

COMMIT;
