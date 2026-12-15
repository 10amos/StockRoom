import { Pool, type PoolClient } from 'pg';
import { pgPool } from '../config/db';

export type DbExecutor = Pool | PoolClient;

export type MovementType =
  | 'RECEIPT'
  | 'TRANSFER_OUT'
  | 'TRANSFER_IN'
  | 'SALE'
  | 'DEMO_MARK'
  | 'OPEN_BOX_CONVERT'
  | 'FAULTY_MARK'
  | 'SERVICE_OUT'
  | 'REPLACEMENT_IN'
  | 'COUNT_ADJUSTMENT'
  | 'LEGACY_IMPORT'
  | 'REVERSAL';

export type StockStatus =
  | 'SEALED'
  | 'DEMO'
  | 'OPEN_BOX'
  | 'IN_TRANSIT'
  | 'FAULTY'
  | 'AT_SERVICE_CENTRE';

export interface AppendMovementInput {
  companyId: string;
  siteId: string;
  locationId?: string | null;
  itemVariantId?: string;
  productId?: string;
  movementType: MovementType;
  stockStatus?: StockStatus;
  deltaQty: number;
  unitId?: string | null;
  actorUserId: string;
  referenceType?: string | null;
  referenceId?: string | null;
  notes?: string | null;
}

export interface MovementRecord {
  id: string;
  companyId: string;
  siteId: string;
  locationId: string | null;
  itemVariantId: string;
  productId: string | null;
  movementType: MovementType;
  stockStatus: StockStatus;
  deltaQty: number;
  unitId: string | null;
  actorUserId: string;
  referenceType: string | null;
  referenceId: string | null;
  notes: string | null;
  createdAt: string;
  siteCode?: string;
  siteName?: string;
  locationCode?: string | null;
  locationName?: string | null;
  itemCode?: string;
  sku?: string;
  variantName?: string;
  brand?: string | null;
  modelName?: string | null;
  actorName?: string;
  actorEmail?: string;
}

export interface StockOnHandFilter {
  siteId?: string;
  allowedSiteIds?: string[];
  locationId?: string | null;
  itemVariantId?: string;
  productId?: string;
  stockStatus?: StockStatus;
}

export interface StockOnHandRow {
  companyId: string;
  siteId: string;
  siteCode: string;
  siteName: string;
  siteType?: string;
  locationId: string | null;
  locationCode: string | null;
  locationName: string | null;
  itemVariantId: string;
  itemCode: string;
  sku: string;
  variantName: string;
  productId: string | null;
  brand: string | null;
  modelName: string | null;
  stockStatus: StockStatus;
  quantity: number;
}

export interface MovementHistoryFilter {
  siteId?: string;
  allowedSiteIds?: string[];
  locationId?: string;
  itemVariantId?: string;
  productId?: string;
  unitId?: string;
  movementType?: MovementType;
  actorUserId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface ReconciliationDiscrepancy {
  siteId: string;
  productId: string;
  ledgerDerivedQty: number;
  runningBalanceQty: number;
  variance: number;
}

export interface ReconciliationResult {
  companyId: string;
  siteId: string | null;
  balanced: boolean;
  checkedBuckets: number;
  discrepancies: ReconciliationDiscrepancy[];
}

function httpError(message: string, statusCode: number): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function isPool(executor: DbExecutor): executor is Pool {
  return executor instanceof Pool;
}

async function resolveVariantAndProduct(
  client: PoolClient,
  companyId: string,
  itemVariantId?: string,
  productId?: string,
): Promise<{ itemVariantId: string; productId: string }> {
  if (itemVariantId) {
    const res = await client.query<{ id: string; product_id: string }>(
      `SELECT id, product_id
       FROM item_variants
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [itemVariantId, companyId],
    );
    if (res.rowCount === 0) {
      throw httpError('Item variant not found in company scope', 404);
    }
    if (productId && productId !== res.rows[0].product_id) {
      throw httpError('Item variant does not belong to the specified product', 400);
    }
    return { itemVariantId: res.rows[0].id, productId: res.rows[0].product_id };
  }

  if (!productId) {
    throw httpError('Either itemVariantId or productId is required', 400);
  }

  const existing = await client.query<{ id: string; product_id: string }>(
    `SELECT id, product_id
     FROM item_variants
     WHERE product_id = $1 AND company_id = $2
     ORDER BY created_at ASC
     LIMIT 1
     FOR UPDATE`,
    [productId, companyId],
  );
  if (existing.rowCount && existing.rowCount > 0) {
    return { itemVariantId: existing.rows[0].id, productId: existing.rows[0].product_id };
  }

  // Auto-provision a default item_variant when a product was created without one
  const prodRes = await client.query<{
    id: string;
    item_code: string;
    sku: string;
    model_name: string;
    variant_spec: string | null;
    mrp: string | null;
    is_serialized: boolean;
  }>(
    `SELECT id, item_code, sku, model_name, variant_spec, mrp, is_serialized
     FROM products
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [productId, companyId],
  );
  if (prodRes.rowCount === 0) {
    throw httpError('Product not found in company scope', 404);
  }
  const prod = prodRes.rows[0];
  const created = await client.query<{ id: string; product_id: string }>(
    `INSERT INTO item_variants (
       company_id, product_id, item_code, sku, variant_name, mrp, is_serialized
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (company_id, item_code) DO UPDATE SET sku = EXCLUDED.sku
     RETURNING id, product_id`,
    [
      companyId,
      prod.id,
      prod.item_code,
      prod.sku,
      prod.variant_spec || prod.model_name,
      prod.mrp,
      prod.is_serialized,
    ],
  );
  return { itemVariantId: created.rows[0].id, productId: created.rows[0].product_id };
}

async function appendMovementWithClient(
  client: PoolClient,
  input: AppendMovementInput,
): Promise<{ movement: MovementRecord; derivedStockOnHand: number }> {
  const {
    companyId,
    siteId,
    locationId = null,
    movementType,
    stockStatus = 'SEALED',
    deltaQty,
    unitId = null,
    actorUserId,
    referenceType = null,
    referenceId = null,
    notes = null,
  } = input;

  if (!Number.isInteger(deltaQty) || deltaQty === 0) {
    throw httpError('deltaQty must be a non-zero integer', 400);
  }
  if (!actorUserId) {
    throw httpError('actorUserId is required', 401);
  }

  const siteRes = await client.query(
    `SELECT id FROM sites WHERE id = $1 AND company_id = $2`,
    [siteId, companyId],
  );
  if (siteRes.rowCount === 0) {
    throw httpError('Site not found in company scope', 404);
  }

  if (locationId) {
    const locRes = await client.query(
      `SELECT id FROM locations WHERE id = $1 AND company_id = $2 AND site_id = $3`,
      [locationId, companyId, siteId],
    );
    if (locRes.rowCount === 0) {
      throw httpError('Location not found for site in company scope', 404);
    }
  }

  // Row-level lock on item_variant serializes concurrent stock checks/deductions for this variant
  const resolved = await resolveVariantAndProduct(
    client,
    companyId,
    input.itemVariantId,
    input.productId,
  );

  const productRes = await client.query<{ is_serialized: boolean }>(
    'SELECT is_serialized FROM products WHERE id = $1 AND company_id = $2',
    [resolved.productId, companyId],
  );
  if (!productRes.rows[0]) throw httpError('Product not found in company scope', 404);
  if (productRes.rows[0].is_serialized !== Boolean(unitId)) {
    throw httpError('Serialized movements require a unit; quantity-tracked movements cannot specify one', 400);
  }

  if (unitId) {
    const unitRes = await client.query<{ id: string; status: string; site_id: string | null; location_id: string | null }>(
      `SELECT id, status, site_id, location_id FROM inventory_units
       WHERE id = $1 AND company_id = $2 AND product_id = $3 FOR UPDATE`,
      [unitId, companyId, resolved.productId],
    );
    if (unitRes.rowCount === 0) {
      throw httpError('Inventory unit not found in company scope', 404);
    }
    if (Math.abs(deltaQty) !== 1) {
      throw httpError('A serialized movement must represent exactly one unit', 400);
    }
    if (deltaQty > 0) {
      const unit = unitRes.rows[0];
      const expectedStatus = unit.status === 'AVAILABLE' ? 'SEALED' : unit.status;
      if (expectedStatus !== stockStatus ||
          (unit.status !== 'IN_TRANSIT' &&
            (unit.site_id !== siteId || unit.location_id !== locationId))) {
        throw httpError('Unit state or location does not match the movement', 409);
      }
    }
    const unitBalances = await client.query<{
      site_id: string;
      location_id: string | null;
      stock_status: string;
      quantity: number;
    }>(
      `SELECT site_id, location_id, stock_status, SUM(delta_qty)::int AS quantity
       FROM stock_movements WHERE company_id = $1 AND unit_id = $2
       GROUP BY site_id, location_id, stock_status HAVING SUM(delta_qty) <> 0`,
      [companyId, unitId],
    );
    if (deltaQty > 0 && unitBalances.rows.length !== 0) {
      throw httpError('Unit already has an outstanding stock location or state', 409);
    }
    if (deltaQty < 0 && (
      unitBalances.rows.length !== 1 ||
      unitBalances.rows[0].quantity !== 1 ||
      unitBalances.rows[0].site_id !== siteId ||
      unitBalances.rows[0].location_id !== locationId ||
      unitBalances.rows[0].stock_status !== stockStatus
    )) {
      throw httpError('Unit stock location or state does not match the movement', 409);
    }
  }

  const balRes = await client.query<{ on_hand: number }>(
    `SELECT COALESCE(SUM(delta_qty), 0)::int AS on_hand
     FROM stock_movements
     WHERE company_id = $1
       AND site_id = $2
       AND item_variant_id = $3
       AND stock_status = $4
       AND location_id IS NOT DISTINCT FROM $5`,
    [companyId, siteId, resolved.itemVariantId, stockStatus, locationId],
  );
  const currentOnHand = balRes.rows[0]?.on_hand ?? 0;
  const nextOnHand = currentOnHand + deltaQty;

  if (deltaQty < 0 && nextOnHand < 0) {
    throw httpError(
      `Insufficient derived stock on hand (available=${currentOnHand}, requested=${Math.abs(deltaQty)})`,
      409,
    );
  }

  const insRes = await client.query<MovementRecord>(
    `INSERT INTO stock_movements (
       company_id, site_id, location_id, item_variant_id, product_id,
       movement_type, stock_status, delta_qty, unit_id, actor_user_id,
       reference_type, reference_id, notes
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING
       id,
       company_id AS "companyId",
       site_id AS "siteId",
       location_id AS "locationId",
       item_variant_id AS "itemVariantId",
       product_id AS "productId",
       movement_type AS "movementType",
       stock_status AS "stockStatus",
       delta_qty AS "deltaQty",
       unit_id AS "unitId",
       actor_user_id AS "actorUserId",
       reference_type AS "referenceType",
       reference_id AS "referenceId",
       notes,
       created_at AS "createdAt"`,
    [
      companyId,
      siteId,
      locationId,
      resolved.itemVariantId,
      resolved.productId,
      movementType,
      stockStatus,
      deltaQty,
      unitId,
      actorUserId,
      referenceType,
      referenceId,
      notes,
    ],
  );

  const movement = insRes.rows[0];
  await client.query(
    `SELECT pg_notify('stock_updates', json_build_object(
       'companyId', $1::text,
       'siteId', $2::text,
       'locationId', $3::text,
       'itemId', $4::text,
       'productId', $5::text,
       'stockStatus', $6::text,
       'stock', $7::integer,
       'lastMovementId', $8::text,
       'updatedAt', clock_timestamp(),
       'revision', nextval('stock_update_revision_seq')::text
     )::text)`,
    [
      companyId, siteId, locationId, resolved.itemVariantId, resolved.productId,
      stockStatus, nextOnHand, movement.id,
    ],
  );

  return {
    movement,
    derivedStockOnHand: nextOnHand,
  };
}

/**
 * Appends an immutable movement row to stock_movements with row-level locking
 * so concurrent deductions cannot push derived stock below zero.
 */
export async function appendMovement(
  txOrPool: DbExecutor,
  input: AppendMovementInput,
): Promise<{ movement: MovementRecord; derivedStockOnHand: number }> {
  if (!isPool(txOrPool)) {
    return appendMovementWithClient(txOrPool, input);
  }

  const client = await txOrPool.connect();
  try {
    await client.query('BEGIN');
    const result = await appendMovementWithClient(client, input);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Derives current stock on hand by summing delta_qty from the append-only ledger.
 */
export async function deriveStockOnHand(
  companyId: string,
  filters: StockOnHandFilter = {},
  executor: DbExecutor = pgPool,
): Promise<StockOnHandRow[]> {
  const params: unknown[] = [companyId];
  const conditions: string[] = ['sm.company_id = $1'];

  if (filters.siteId) {
    params.push(filters.siteId);
    conditions.push(`sm.site_id = $${params.length}`);
  } else if (filters.allowedSiteIds) {
    params.push(filters.allowedSiteIds);
    conditions.push(`sm.site_id = ANY($${params.length}::uuid[])`);
  }

  if (filters.locationId !== undefined) {
    if (filters.locationId === null) {
      conditions.push('sm.location_id IS NULL');
    } else {
      params.push(filters.locationId);
      conditions.push(`sm.location_id = $${params.length}`);
    }
  }

  if (filters.itemVariantId) {
    params.push(filters.itemVariantId);
    conditions.push(`sm.item_variant_id = $${params.length}`);
  }

  if (filters.productId) {
    params.push(filters.productId);
    conditions.push(`sm.product_id = $${params.length}`);
  }

  if (filters.stockStatus) {
    params.push(filters.stockStatus);
    conditions.push(`sm.stock_status = $${params.length}`);
  }

  const { rows } = await executor.query<StockOnHandRow>(
    `SELECT
       sm.company_id AS "companyId",
       sm.site_id AS "siteId",
       s.code AS "siteCode",
       s.name AS "siteName",
       s.site_type AS "siteType",
       sm.location_id AS "locationId",
       l.code AS "locationCode",
       l.name AS "locationName",
       sm.item_variant_id AS "itemVariantId",
       iv.item_code AS "itemCode",
       iv.sku,
       iv.variant_name AS "variantName",
       sm.product_id AS "productId",
       p.brand,
       p.model_name AS "modelName",
       sm.stock_status AS "stockStatus",
       SUM(sm.delta_qty)::int AS quantity
     FROM stock_movements sm
     JOIN sites s ON s.id = sm.site_id AND s.company_id = sm.company_id
     LEFT JOIN locations l ON l.id = sm.location_id AND l.company_id = sm.company_id
     JOIN item_variants iv ON iv.id = sm.item_variant_id AND iv.company_id = sm.company_id
     LEFT JOIN products p ON p.id = sm.product_id AND p.company_id = sm.company_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY
       sm.company_id, sm.site_id, s.code, s.name, s.site_type,
       sm.location_id, l.code, l.name,
       sm.item_variant_id, iv.item_code, iv.sku, iv.variant_name,
       sm.product_id, p.brand, p.model_name, sm.stock_status
     HAVING SUM(sm.delta_qty) <> 0
     ORDER BY s.code ASC, iv.sku ASC, sm.stock_status ASC`,
    params,
  );

  return rows;
}

/**
 * Queries paginated append-only movement history ordered newest-first.
 */
export async function listMovements(
  companyId: string,
  filters: MovementHistoryFilter = {},
  executor: DbExecutor = pgPool,
): Promise<{ items: MovementRecord[]; total: number; limit: number; offset: number }> {
  const params: unknown[] = [companyId];
  const conditions: string[] = ['sm.company_id = $1'];

  if (filters.siteId) {
    params.push(filters.siteId);
    conditions.push(`sm.site_id = $${params.length}`);
  } else if (filters.allowedSiteIds) {
    params.push(filters.allowedSiteIds);
    conditions.push(`sm.site_id = ANY($${params.length}::uuid[])`);
  }

  if (filters.locationId) {
    params.push(filters.locationId);
    conditions.push(`sm.location_id = $${params.length}`);
  }

  if (filters.itemVariantId) {
    params.push(filters.itemVariantId);
    conditions.push(`sm.item_variant_id = $${params.length}`);
  }

  if (filters.productId) {
    params.push(filters.productId);
    conditions.push(`sm.product_id = $${params.length}`);
  }

  if (filters.unitId) {
    params.push(filters.unitId);
    conditions.push(`sm.unit_id = $${params.length}`);
  }

  if (filters.movementType) {
    params.push(filters.movementType);
    conditions.push(`sm.movement_type = $${params.length}`);
  }

  if (filters.actorUserId) {
    params.push(filters.actorUserId);
    conditions.push(`sm.actor_user_id = $${params.length}`);
  }

  if (filters.from) {
    params.push(filters.from);
    conditions.push(`sm.created_at >= $${params.length}::timestamptz`);
  }

  if (filters.to) {
    params.push(filters.to);
    conditions.push(`sm.created_at <= $${params.length}::timestamptz`);
  }

  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);

  const countRes = await executor.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM stock_movements sm WHERE ${conditions.join(' AND ')}`,
    params,
  );

  const dataParams = [...params, limit, offset];
  const { rows } = await executor.query<MovementRecord>(
    `SELECT
       sm.id,
       sm.company_id AS "companyId",
       sm.site_id AS "siteId",
       sm.location_id AS "locationId",
       sm.item_variant_id AS "itemVariantId",
       sm.product_id AS "productId",
       sm.movement_type AS "movementType",
       sm.stock_status AS "stockStatus",
       sm.delta_qty AS "deltaQty",
       sm.unit_id AS "unitId",
       sm.actor_user_id AS "actorUserId",
       sm.reference_type AS "referenceType",
       sm.reference_id AS "referenceId",
       sm.notes,
       sm.created_at AS "createdAt",
       s.code AS "siteCode",
       s.name AS "siteName",
       l.code AS "locationCode",
       l.name AS "locationName",
       iv.item_code AS "itemCode",
       iv.sku,
       iv.variant_name AS "variantName",
       p.brand,
       p.model_name AS "modelName",
       u.full_name AS "actorName",
       u.email AS "actorEmail"
     FROM stock_movements sm
     JOIN sites s ON s.id = sm.site_id AND s.company_id = sm.company_id
     LEFT JOIN locations l ON l.id = sm.location_id AND l.company_id = sm.company_id
     JOIN item_variants iv ON iv.id = sm.item_variant_id AND iv.company_id = sm.company_id
     LEFT JOIN products p ON p.id = sm.product_id AND p.company_id = sm.company_id
     JOIN users u ON u.id = sm.actor_user_id AND u.company_id = sm.company_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY sm.created_at DESC, sm.id DESC
     LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams,
  );

  return {
    items: rows,
    total: countRes.rows[0]?.total ?? 0,
    limit,
    offset,
  };
}

/**
 * Compares on-site movements (excluding in-transit stock) with the latest
 * materialized site balance in stock_ledger.
 */
export async function reconcileStockWithLedger(
  companyId: string,
  siteId?: string,
  executor: DbExecutor = pgPool,
): Promise<ReconciliationResult> {
  const params: unknown[] = [companyId];
  const siteClause = siteId ? (params.push(siteId), `AND site_id = $2`) : '';

  const { rows } = await executor.query<ReconciliationDiscrepancy & { any_mismatch: boolean }>(
    `WITH movement_sums AS (
       SELECT site_id, product_id, COALESCE(SUM(delta_qty), 0)::int AS derived_qty
       FROM stock_movements
       WHERE company_id = $1 AND product_id IS NOT NULL AND stock_status <> 'IN_TRANSIT' ${siteClause}
       GROUP BY site_id, product_id
     ),
     latest_running AS (
       SELECT DISTINCT ON (site_id, product_id)
         site_id, product_id, running_balance::int AS running_qty
       FROM stock_ledger
       WHERE company_id = $1 ${siteClause}
       ORDER BY site_id, product_id, created_at DESC, id DESC
     ),
     combined AS (
       SELECT
         COALESCE(m.site_id, l.site_id) AS site_id,
         COALESCE(m.product_id, l.product_id) AS product_id,
         COALESCE(m.derived_qty, 0) AS ledger_derived_qty,
         COALESCE(l.running_qty, 0) AS running_balance_qty
       FROM movement_sums m
       FULL OUTER JOIN latest_running l
         ON l.site_id = m.site_id AND l.product_id = m.product_id
     )
     SELECT
       site_id AS "siteId",
       product_id AS "productId",
       ledger_derived_qty AS "ledgerDerivedQty",
       running_balance_qty AS "runningBalanceQty",
       (ledger_derived_qty - running_balance_qty)::int AS variance
     FROM combined`,
    params,
  );

  const discrepancies = rows.filter((r) => r.variance !== 0);
  return {
    companyId,
    siteId: siteId ?? null,
    balanced: discrepancies.length === 0,
    checkedBuckets: rows.length,
    discrepancies,
  };
}
