-- Two-step stock transfers: drafts reserve no stock until dispatch.
BEGIN;

ALTER TABLE transfers
  DROP CONSTRAINT IF EXISTS transfers_status_check;

UPDATE transfers
SET status = CASE status
  WHEN 'IN_TRANSIT' THEN 'dispatched'
  WHEN 'RECEIVED' THEN 'received'
  WHEN 'PARTIAL_DISCREPANCY' THEN 'received'
  ELSE status
END;

ALTER TABLE transfers
  ALTER COLUMN status DROP DEFAULT,
  ALTER COLUMN dispatched_at DROP NOT NULL,
  ALTER COLUMN dispatched_at DROP DEFAULT,
  ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE transfers
  ALTER COLUMN status TYPE TEXT USING status::text,
  ALTER COLUMN status SET DEFAULT 'draft';

ALTER TABLE transfers
  ADD CONSTRAINT transfers_status_check_78b7872c
  CHECK (status IN ('draft', 'dispatched', 'received'));

INSERT INTO item_variants (
  company_id, product_id, item_code, sku, variant_name, is_serialized
)
SELECT DISTINCT p.company_id, p.id, p.item_code, p.sku,
       COALESCE(p.variant_spec, p.model_name), p.is_serialized
FROM transfers t
JOIN transfer_items ti ON ti.transfer_id = t.id
JOIN products p ON p.id = ti.product_id
LEFT JOIN item_variants iv ON iv.company_id = t.company_id AND iv.product_id = p.id
WHERE t.status = 'dispatched' AND iv.id IS NULL
ON CONFLICT DO NOTHING;

WITH transit_lines AS (
  SELECT t.company_id, t.from_site_id, t.transfer_no,
         COALESCE(t.dispatched_by, dispatch_movement.actor_user_id) AS actor_user_id,
         COALESCE(t.dispatched_at, t.created_at) AS dispatched_at,
         ti.product_id, ti.unit_id, SUM(ti.dispatched_qty)::int AS quantity
  FROM transfers t
  JOIN transfer_items ti ON ti.transfer_id = t.id
  LEFT JOIN LATERAL (
    SELECT sm.actor_user_id
    FROM stock_movements sm
    WHERE sm.company_id = t.company_id
      AND sm.reference_type = 'TRANSFER'
      AND sm.reference_id = t.transfer_no
      AND sm.product_id = ti.product_id
      AND sm.movement_type = 'TRANSFER_OUT'
      AND sm.stock_status <> 'IN_TRANSIT'
    ORDER BY sm.created_at, sm.id
    LIMIT 1
  ) dispatch_movement ON TRUE
  WHERE t.status = 'dispatched'
    AND COALESCE(t.dispatched_by, dispatch_movement.actor_user_id) IS NOT NULL
  GROUP BY t.company_id, t.from_site_id, t.transfer_no,
           COALESCE(t.dispatched_by, dispatch_movement.actor_user_id),
           t.dispatched_at, t.created_at, ti.product_id, ti.unit_id
)
INSERT INTO stock_movements (
  company_id, site_id, item_variant_id, product_id, movement_type, stock_status,
  delta_qty, unit_id, actor_user_id, reference_type, reference_id, created_at
)
SELECT line.company_id, line.from_site_id, iv.id, line.product_id,
       'TRANSFER_OUT', 'IN_TRANSIT', line.quantity, line.unit_id,
       line.actor_user_id, 'TRANSFER', line.transfer_no, line.dispatched_at
FROM transit_lines line
JOIN LATERAL (
  SELECT id
  FROM item_variants
  WHERE company_id = line.company_id AND product_id = line.product_id
  ORDER BY created_at, id
  LIMIT 1
) iv ON TRUE
WHERE NOT EXISTS (
  SELECT 1
  FROM stock_movements sm
  WHERE sm.company_id = line.company_id
    AND sm.reference_type = 'TRANSFER'
    AND sm.reference_id = line.transfer_no
    AND sm.product_id = line.product_id
    AND sm.unit_id IS NOT DISTINCT FROM line.unit_id
    AND sm.movement_type = 'TRANSFER_OUT'
    AND sm.stock_status = 'IN_TRANSIT'
);

CREATE INDEX idx_transfers_company_status_created
  ON transfers (company_id, status, created_at);

COMMIT;
