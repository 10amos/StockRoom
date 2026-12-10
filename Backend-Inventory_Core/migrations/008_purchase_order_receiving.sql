BEGIN;

ALTER TABLE purchase_orders
  DROP CONSTRAINT IF EXISTS purchase_orders_status_check,
  ADD CONSTRAINT purchase_orders_status_check
    CHECK (status IN ('OPEN', 'PARTIAL', 'CLOSED', 'PARTIALLY_RECEIVED', 'RECEIVED'));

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
      'SOLD'
    ));

CREATE TABLE purchase_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  po_id UUID NOT NULL REFERENCES purchase_orders(id),
  received_by UUID NOT NULL REFERENCES users(id),
  location_id UUID NOT NULL REFERENCES locations(id),
  notes TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_purchase_receipts_company_po_received
  ON purchase_receipts (company_id, po_id, received_at DESC);

CREATE TABLE purchase_receipt_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id UUID NOT NULL REFERENCES purchase_receipts(id),
  po_line_id UUID NOT NULL REFERENCES po_lines(id),
  received_qty INTEGER NOT NULL CHECK (received_qty > 0),
  UNIQUE (receipt_id, po_line_id)
);

ALTER TABLE inventory_units
  ADD COLUMN purchase_receipt_line_id UUID
    REFERENCES purchase_receipt_lines(id) ON DELETE SET NULL;

CREATE INDEX idx_inventory_units_purchase_receipt_line
  ON inventory_units (purchase_receipt_line_id)
  WHERE purchase_receipt_line_id IS NOT NULL;

COMMIT;
