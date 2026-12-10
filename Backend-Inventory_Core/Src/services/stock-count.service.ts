import type { PoolClient } from 'pg';
import { pgPool } from '../config/db';
import type { UserRole } from '../middleware/auth';
import { emitUnitStatusChanged } from '../realtime/socket';
import { isValidImei15 } from '../utils/imei';
import { appendMovement, type StockStatus } from './movement-ledger.service';

export interface StockCountLineInput {
  productId: string;
  countedQty: number;
  countedIdentifiers: string[];
  adjustmentReason?: string;
  reasonNote?: string;
}

export interface StockCountActor {
  companyId: string;
  userId: string;
  role: UserRole;
  assignedSiteIds: string[];
}

export interface StockCountResult {
  countId: string;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  requiresEscalation: boolean;
  siteId?: string;
  scopeLabel?: string;
  varianceCount?: number;
  variances?: Array<{
    productId: string;
    expectedQuantity: number;
    countedQuantity: number;
    variance: number;
    missingIdentifiers: string[];
    unexpectedIdentifiers: string[];
  }>;
}

interface ExpectedUnitSnapshot {
  unitId: string;
  identifiers: string[];
  status: string;
  siteId: string;
  locationId: string | null;
}

interface CountLineRow {
  id: string;
  product_id: string;
  is_serialized: boolean;
  system_qty: number;
  counted_qty: number;
  expected_units: unknown;
  counted_identifiers: unknown;
  adjustment_reason: string | null;
  reason_note: string | null;
}

interface UnitRow {
  id: string;
  product_id: string;
  site_id: string | null;
  location_id: string | null;
  status: string;
  imei_primary: string | null;
  imei_secondary: string | null;
  serial_number: string | null;
  needs_correction: boolean;
}

export class StockCountError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'StockCountError';
  }
}

function fail(message: string, statusCode: number): never {
  throw new StockCountError(message, statusCode);
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function normalizeIdentifier(identifier: string): string {
  return identifier.trim().toUpperCase();
}

function readJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === 'string') {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed as T[];
  }
  fail('Stored count item data is invalid', 500);
}

function unitIdentifiers(unit: Pick<UnitRow, 'imei_primary' | 'imei_secondary' | 'serial_number'>): string[] {
  return [unit.imei_primary, unit.imei_secondary, unit.serial_number]
    .filter((identifier): identifier is string => Boolean(identifier))
    .map(normalizeIdentifier);
}

function stockBucketForUnitStatus(status: string): StockStatus | null {
  switch (status) {
    case 'AVAILABLE':
    case 'SEALED':
      return 'SEALED';
    case 'OPEN_BOX':
    case 'DEMO':
    case 'FAULTY':
    case 'AT_SERVICE_CENTRE':
    case 'IN_TRANSIT':
      return status;
    default:
      return null;
  }
}

async function findUnitByIdentifier(
  client: PoolClient,
  companyId: string,
  identifier: string,
  lock = false,
): Promise<UnitRow | undefined> {
  const result = await client.query<UnitRow>(
    `SELECT id, product_id, site_id, location_id, status,
            imei_primary, imei_secondary, serial_number, needs_correction
     FROM inventory_units
     WHERE company_id = $1
       AND (
         UPPER(imei_primary) = $2
         OR UPPER(imei_secondary) = $2
         OR UPPER(serial_number) = $2
       )
     ORDER BY id
     LIMIT 1
     ${lock ? 'FOR UPDATE' : ''}`,
    [companyId, identifier],
  );
  return result.rows[0];
}

export async function createStockCountDraft(
  actor: StockCountActor,
  input: {
    siteId: string;
    locationId: string;
    scopeLabel: string;
    lines: StockCountLineInput[];
  },
): Promise<StockCountResult> {
  return transaction(async (client) => {
    const locationResult = await client.query(
      `SELECT id
       FROM locations
       WHERE id = $1 AND company_id = $2 AND site_id = $3 AND is_active = TRUE`,
      [input.locationId, actor.companyId, input.siteId],
    );
    if (locationResult.rowCount === 0) {
      fail('Location is not active or does not belong to the selected site', 400);
    }

    const productIds = input.lines.map((line) => line.productId);
    if (new Set(productIds).size !== productIds.length) {
      fail('A product may appear only once in a stock count', 400);
    }
    const productResult = await client.query<{ id: string; is_serialized: boolean }>(
      `SELECT id, is_serialized
       FROM products
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [actor.companyId, productIds],
    );
    const products = new Map(productResult.rows.map((product) => [product.id, product]));
    if (products.size !== productIds.length) {
      fail('One or more products were not found in this company', 404);
    }

    const seenIdentifiers = new Set<string>();
    for (const line of input.lines) {
      const product = products.get(line.productId)!;
      if (line.adjustmentReason === 'OTHER' && !line.reasonNote?.trim()) {
        fail("Reason 'OTHER' requires an explanatory note", 400);
      }
      if (product.is_serialized && line.countedQty !== line.countedIdentifiers.length) {
        fail('Serialized item count must match the number of scanned identifiers', 400);
      }
      if (!product.is_serialized && line.countedIdentifiers.length > 0) {
        fail('Non-serialized products cannot include unit identifiers', 400);
      }
      for (const rawIdentifier of line.countedIdentifiers) {
        const identifier = normalizeIdentifier(rawIdentifier);
        if (!identifier || seenIdentifiers.has(identifier)) {
          fail('Counted serial/IMEI values must be non-empty and unique', 400);
        }
        seenIdentifiers.add(identifier);
      }
    }

    const countResult = await client.query<{ id: string }>(
      `INSERT INTO stock_counts (
         company_id, site_id, location_id, scope_label, status, created_by
       ) VALUES ($1, $2, $3, $4, 'DRAFT', $5)
       RETURNING id`,
      [actor.companyId, input.siteId, input.locationId, input.scopeLabel, actor.userId],
    );
    const countId = countResult.rows[0].id;

    for (const line of input.lines) {
      const countedIdentifiers = line.countedIdentifiers.map(normalizeIdentifier);
      await client.query(
        `INSERT INTO count_lines (
           count_id, product_id, scanned_identifier, system_qty, counted_qty,
           expected_units, counted_identifiers, adjustment_reason, reason_note
         ) VALUES ($1, $2, $3, 0, $4, '[]'::jsonb, $5::jsonb, $6, $7)`,
        [
          countId,
          line.productId,
          countedIdentifiers[0] ?? null,
          line.countedQty,
          JSON.stringify(countedIdentifiers),
          line.adjustmentReason ?? null,
          line.reasonNote?.trim() || null,
        ],
      );
    }

    return { countId, status: 'DRAFT', requiresEscalation: false };
  });
}

export async function submitStockCount(
  actor: StockCountActor,
  countId: string,
): Promise<StockCountResult> {
  return transaction(async (client) => {
    const countResult = await client.query(
      `SELECT id, site_id, location_id, scope_label, status
       FROM stock_counts
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [countId, actor.companyId],
    );
    if (countResult.rowCount === 0) fail('Stock count not found', 404);
    const count = countResult.rows[0];
    if (count.status !== 'DRAFT') {
      fail(`Only DRAFT counts can be submitted (current=${count.status})`, 409);
    }
    if (!count.location_id) fail('Stock count has no location', 409);
    if (
      actor.role !== 'ADMINISTRATOR' &&
      actor.role !== 'CENTRAL_STORE' &&
      !actor.assignedSiteIds.includes(count.site_id)
    ) {
      fail('Not authorized for this site', 403);
    }

    const linesResult = await client.query<CountLineRow>(
      `SELECT cl.id, cl.product_id, cl.system_qty, cl.counted_qty,
              cl.expected_units, cl.counted_identifiers,
              cl.adjustment_reason, cl.reason_note, p.is_serialized
       FROM count_lines cl
       JOIN products p ON p.id = cl.product_id AND p.company_id = $2
       WHERE cl.count_id = $1
       ORDER BY cl.product_id, cl.id
       FOR UPDATE OF cl`,
      [countId, actor.companyId],
    );
    if (linesResult.rowCount === 0) fail('A stock count must contain at least one item', 409);

    const productIds = [...new Set(linesResult.rows.map((line) => line.product_id))].sort();
    for (const productId of productIds) {
      const product = await client.query(
        'SELECT id FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE',
        [productId, actor.companyId],
      );
      if (product.rowCount === 0) fail('Counted product no longer exists', 409);
    }

    let hasVariance = false;
    let requiresEscalation = false;
    let varianceCount = 0;
    const variances: NonNullable<StockCountResult['variances']> = [];

    for (const line of linesResult.rows) {
      const countedIdentifiers = readJsonArray<string>(line.counted_identifiers)
        .map(normalizeIdentifier);
      let expectedQuantity: number;
      let expectedUnits: ExpectedUnitSnapshot[] = [];
      let missingIdentifiers: string[] = [];
      let unexpectedIdentifiers: string[] = [];

      if (line.is_serialized) {
        const expectedResult = await client.query<UnitRow>(
          `SELECT u.id, u.product_id, u.site_id, u.location_id, u.status,
                  u.imei_primary, u.imei_secondary, u.serial_number, u.needs_correction
           FROM inventory_units u
           WHERE u.company_id = $1 AND u.product_id = $2
             AND u.site_id = $3 AND u.location_id = $4
             AND u.status IN ('AVAILABLE', 'SEALED', 'OPEN_BOX', 'DEMO', 'FAULTY')
             AND EXISTS (
               SELECT 1
               FROM stock_movements sm
               WHERE sm.company_id = u.company_id AND sm.unit_id = u.id
                 AND sm.site_id = u.site_id
                 AND sm.location_id IS NOT DISTINCT FROM u.location_id
                 AND sm.stock_status = CASE u.status
                   WHEN 'AVAILABLE' THEN 'SEALED'
                   WHEN 'SEALED' THEN 'SEALED'
                   ELSE u.status
                 END
               GROUP BY sm.unit_id, sm.stock_status
               HAVING SUM(sm.delta_qty) > 0
             )
           ORDER BY u.id
           FOR UPDATE OF u`,
          [actor.companyId, line.product_id, count.site_id, count.location_id],
        );
        const identifierToUnit = new Map<string, ExpectedUnitSnapshot>();
        expectedUnits = expectedResult.rows.map((unit) => {
          const snapshot: ExpectedUnitSnapshot = {
            unitId: unit.id,
            identifiers: unitIdentifiers(unit),
            status: unit.status,
            siteId: unit.site_id!,
            locationId: unit.location_id,
          };
          for (const identifier of snapshot.identifiers) {
            if (identifierToUnit.has(identifier)) {
              fail('System contains duplicate serial/IMEI identifiers for this product', 409);
            }
            identifierToUnit.set(identifier, snapshot);
          }
          return snapshot;
        });
        expectedQuantity = expectedUnits.length;

        const matchedUnitIds = new Set<string>();
        for (const identifier of countedIdentifiers) {
          const expectedUnit = identifierToUnit.get(identifier);
          if (expectedUnit) {
            if (matchedUnitIds.has(expectedUnit.unitId)) {
              fail('One serialized unit was scanned more than once', 400);
            }
            matchedUnitIds.add(expectedUnit.unitId);
          } else {
            unexpectedIdentifiers.push(identifier);
          }
        }
        missingIdentifiers = expectedUnits
          .filter((unit) => !matchedUnitIds.has(unit.unitId))
          .map((unit) => unit.identifiers[0] ?? unit.unitId);
        if (missingIdentifiers.length > 0) requiresEscalation = true;

        for (const identifier of unexpectedIdentifiers) {
          const knownUnit = await findUnitByIdentifier(client, actor.companyId, identifier);
          if (knownUnit && knownUnit.product_id !== line.product_id) {
            fail(`Identifier ${identifier} belongs to a different product`, 400);
          }
          if (knownUnit && matchedUnitIds.has(knownUnit.id)) {
            fail('One serialized unit was scanned more than once', 400);
          }
          if (knownUnit) matchedUnitIds.add(knownUnit.id);
          if (knownUnit && (knownUnit.site_id !== count.site_id || knownUnit.location_id !== count.location_id)) {
            requiresEscalation = true;
          }
        }
      } else {
        const expectedResult = await client.query<{ quantity: number }>(
          `SELECT COALESCE(SUM(delta_qty), 0)::int AS quantity
           FROM stock_movements
           WHERE company_id = $1 AND product_id = $2
             AND site_id = $3 AND location_id = $4`,
          [actor.companyId, line.product_id, count.site_id, count.location_id],
        );
        expectedQuantity = expectedResult.rows[0]?.quantity ?? 0;
        if (expectedQuantity < 0) fail('Stock movement ledger has a negative location balance', 409);
      }

      const variance = line.counted_qty - expectedQuantity;
      const lineHasVariance =
        variance !== 0 ||
        missingIdentifiers.length > 0 ||
        unexpectedIdentifiers.length > 0;
      if (lineHasVariance) hasVariance = true;
      varianceCount += line.is_serialized
        ? missingIdentifiers.length + unexpectedIdentifiers.length
        : Math.abs(variance);
      variances.push({
        productId: line.product_id,
        expectedQuantity,
        countedQuantity: line.counted_qty,
        variance,
        missingIdentifiers,
        unexpectedIdentifiers,
      });

      await client.query(
        `UPDATE count_lines
         SET system_qty = $1, variance = $2, expected_units = $3::jsonb
         WHERE id = $4`,
        [expectedQuantity, variance, JSON.stringify(expectedUnits), line.id],
      );
    }

    const status = hasVariance ? 'PENDING_APPROVAL' : 'APPROVED';
    await client.query(
      `UPDATE stock_counts
       SET status = $1::text,
           requires_escalation = $2,
           submitted_by = $3::uuid,
           submitted_at = clock_timestamp(),
           approved_by = CASE WHEN $1::text = 'APPROVED' THEN $3::uuid ELSE NULL END,
           approved_at = CASE WHEN $1::text = 'APPROVED' THEN NOW() ELSE NULL END
       WHERE id = $4`,
      [status, requiresEscalation, actor.userId, countId],
    );

    return {
      countId,
      status,
      requiresEscalation,
      siteId: count.site_id,
      scopeLabel: count.scope_label,
      varianceCount,
      variances: hasVariance ? variances.filter((item) =>
        item.variance !== 0 ||
        item.missingIdentifiers.length > 0 ||
        item.unexpectedIdentifiers.length > 0
      ) : [],
    };
  });
}

async function currentStockLedgerBalance(
  client: PoolClient,
  companyId: string,
  productId: string,
  siteId: string,
  balances: Map<string, number>,
): Promise<number> {
  const key = `${siteId}:${productId}`;
  const cachedBalance = balances.get(key);
  if (cachedBalance !== undefined) return cachedBalance;
  const result = await client.query<{ balance: number }>(
    `SELECT COALESCE(running_balance, 0)::int AS balance
     FROM stock_ledger
     WHERE company_id = $1 AND product_id = $2 AND site_id = $3
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [companyId, productId, siteId],
  );
  const balance = result.rows[0]?.balance ?? 0;
  balances.set(key, balance);
  return balance;
}

async function appendLegacyStockAdjustment(
  client: PoolClient,
  input: {
    companyId: string;
    productId: string;
    siteId: string;
    locationId: string | null;
    unitId: string | null;
    delta: number;
    countId: string;
    userId: string;
    balances: Map<string, number>;
  },
): Promise<void> {
  const balance = await currentStockLedgerBalance(
    client,
    input.companyId,
    input.productId,
    input.siteId,
    input.balances,
  );
  const nextBalance = balance + input.delta;
  if (nextBalance < 0) fail('Adjustment would result in negative stock on hand', 422);

  await client.query(
    `INSERT INTO stock_ledger (
       company_id, product_id, site_id, location_id, unit_id,
       txn_type, quantity_delta, running_balance, reason_code,
       notes, reference_no, actor_user_id
     ) VALUES ($1, $2, $3, $4, $5, 'COUNT_ADJUSTMENT', $6, $7,
               'COUNT_ADJUSTMENT', 'Approved stock count', $8, $9)`,
    [
      input.companyId,
      input.productId,
      input.siteId,
      input.locationId,
      input.unitId,
      input.delta,
      nextBalance,
      input.countId,
      input.userId,
    ],
  );
  input.balances.set(`${input.siteId}:${input.productId}`, nextBalance);
}

async function appendCountMovement(
  client: PoolClient,
  input: {
    companyId: string;
    productId: string;
    siteId: string;
    locationId: string | null;
    unitId: string | null;
    status: StockStatus;
    delta: number;
    countId: string;
    userId: string;
    note: string;
  },
): Promise<void> {
  await appendMovement(client, {
    companyId: input.companyId,
    siteId: input.siteId,
    locationId: input.locationId,
    productId: input.productId,
    movementType: 'COUNT_ADJUSTMENT',
    stockStatus: input.status,
    deltaQty: input.delta,
    unitId: input.unitId,
    actorUserId: input.userId,
    referenceType: 'STOCK_COUNT',
    referenceId: input.countId,
    notes: input.note,
  });
}

async function assertNoPostSubmissionMovement(
  client: PoolClient,
  companyId: string,
  unitId: string,
  submittedAt: Date,
): Promise<void> {
  const result = await client.query<{ changed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM stock_movements
       WHERE company_id = $1 AND unit_id = $2 AND created_at > $3
     ) AS changed`,
    [companyId, unitId, submittedAt],
  );
  if (result.rows[0]?.changed) {
    fail('A counted unit changed after submission; submit a fresh count before approval', 409);
  }
}

async function assertNoPostSubmissionProductMovement(
  client: PoolClient,
  companyId: string,
  productId: string,
  siteId: string,
  locationId: string,
  submittedAt: Date,
): Promise<void> {
  const result = await client.query<{ changed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM stock_movements
       WHERE company_id = $1 AND product_id = $2
         AND site_id = $3 AND location_id = $4
         AND created_at > $5
     ) AS changed`,
    [companyId, productId, siteId, locationId, submittedAt],
  );
  if (result.rows[0]?.changed) {
    fail('Stock changed after count submission; submit a fresh count before approval', 409);
  }
}

function snapshotIdentifierSet(units: ExpectedUnitSnapshot[]): Map<string, ExpectedUnitSnapshot> {
  const identifiers = new Map<string, ExpectedUnitSnapshot>();
  for (const unit of units) {
    for (const identifier of unit.identifiers) identifiers.set(identifier, unit);
  }
  return identifiers;
}

export async function approveStockCount(
  actor: StockCountActor,
  countId: string,
): Promise<{
  countId: string;
  status: 'APPROVED';
  adjustedItems: number;
  siteId: string;
  scopeLabel: string;
  requiresEscalation: boolean;
}> {
  const unitStatusChanges: Array<{
    unitId: string;
    status: string;
    previousStatus: string;
    siteId: string | null;
  }> = [];
  const result = await transaction(async (client) => {
    const countResult = await client.query(
      `SELECT id, site_id, location_id, scope_label, status, requires_escalation, submitted_at
       FROM stock_counts
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [countId, actor.companyId],
    );
    if (countResult.rowCount === 0) fail('Stock count not found', 404);
    const count = countResult.rows[0];
    if (count.status !== 'PENDING_APPROVAL') {
      fail(`Only PENDING_APPROVAL counts can be approved (current=${count.status})`, 409);
    }
    if (!count.location_id || !count.submitted_at) fail('Stock count submission is incomplete', 409);
    if (
      actor.role !== 'ADMINISTRATOR' &&
      actor.role !== 'CENTRAL_STORE' &&
      !actor.assignedSiteIds.includes(count.site_id)
    ) {
      fail('Not authorized for this site', 403);
    }
    if (count.requires_escalation && actor.role === 'STORE_MANAGER') {
      fail('Counts with missing or cross-site units require Central Store or Administrator approval', 403);
    }

    const linesResult = await client.query<CountLineRow>(
      `SELECT cl.id, cl.product_id, cl.system_qty, cl.counted_qty,
              cl.expected_units, cl.counted_identifiers,
              cl.adjustment_reason, cl.reason_note, p.is_serialized, p.category
       FROM count_lines cl
       JOIN products p ON p.id = cl.product_id AND p.company_id = $2
       WHERE cl.count_id = $1
       ORDER BY cl.product_id, cl.id
       FOR UPDATE OF cl`,
      [countId, actor.companyId],
    );
    if (linesResult.rowCount === 0) fail('Stock count has no items', 409);

    const productIds = [...new Set(linesResult.rows.map((line) => line.product_id))].sort();
    for (const productId of productIds) {
      const product = await client.query(
        'SELECT id FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE',
        [productId, actor.companyId],
      );
      if (product.rowCount === 0) fail('Counted product no longer exists', 409);
    }

    const balances = new Map<string, number>();
    let adjustedItems = 0;

    for (const line of linesResult.rows) {
      if (!line.is_serialized) {
        await assertNoPostSubmissionProductMovement(
          client,
          actor.companyId,
          line.product_id,
          count.site_id,
          count.location_id,
          count.submitted_at,
        );
        const delta = line.counted_qty - line.system_qty;
        if (delta === 0) continue;
        const balance = await currentStockLedgerBalance(
          client,
          actor.companyId,
          line.product_id,
          count.site_id,
          balances,
        );
        if (balance + delta < 0) fail('Adjustment would result in negative stock on hand', 422);
        await appendLegacyStockAdjustment(client, {
          companyId: actor.companyId,
          productId: line.product_id,
          siteId: count.site_id,
          locationId: count.location_id,
          unitId: null,
          delta,
          countId,
          userId: actor.userId,
          balances,
        });
        await appendCountMovement(client, {
          companyId: actor.companyId,
          productId: line.product_id,
          siteId: count.site_id,
          locationId: count.location_id,
          unitId: null,
          status: 'SEALED',
          delta,
          countId,
          userId: actor.userId,
          note: line.reason_note || line.adjustment_reason || 'Approved stock count variance',
        });
        adjustedItems += 1;
        continue;
      }

      const expectedUnits = readJsonArray<ExpectedUnitSnapshot>(line.expected_units);
      const countedIdentifiers = readJsonArray<string>(line.counted_identifiers).map(normalizeIdentifier);
      for (const expectedUnit of expectedUnits) {
        await assertNoPostSubmissionMovement(
          client,
          actor.companyId,
          expectedUnit.unitId,
          count.submitted_at,
        );
      }
      const identifierToExpectedUnit = snapshotIdentifierSet(expectedUnits);
      const countedExpectedUnitIds = new Set<string>();
      const extraIdentifiers: string[] = [];
      for (const identifier of countedIdentifiers) {
        const expectedUnit = identifierToExpectedUnit.get(identifier);
        if (expectedUnit) countedExpectedUnitIds.add(expectedUnit.unitId);
        else extraIdentifiers.push(identifier);
      }
      const missingUnits = expectedUnits.filter((unit) => !countedExpectedUnitIds.has(unit.unitId));

      for (const snapshot of missingUnits) {
        const unitResult = await client.query<UnitRow>(
          `SELECT id, product_id, site_id, location_id, status,
                  imei_primary, imei_secondary, serial_number, needs_correction
           FROM inventory_units
           WHERE id = $1 AND company_id = $2
           FOR UPDATE`,
          [snapshot.unitId, actor.companyId],
        );
        const unit = unitResult.rows[0];
        if (
          !unit ||
          unit.status !== snapshot.status ||
          unit.site_id !== snapshot.siteId ||
          unit.location_id !== snapshot.locationId
        ) {
          fail('A missing unit changed location or state after submission; submit a fresh count', 409);
        }
        await assertNoPostSubmissionMovement(client, actor.companyId, unit.id, count.submitted_at);

        const stockStatus = stockBucketForUnitStatus(unit.status);
        if (!stockStatus || !unit.site_id) {
          fail(`Cannot remove unit ${unit.id} from its current stock state`, 409);
        }
        await appendCountMovement(client, {
          companyId: actor.companyId,
          productId: line.product_id,
          siteId: unit.site_id,
          locationId: unit.location_id,
          unitId: unit.id,
          status: stockStatus,
          delta: -1,
          countId,
          userId: actor.userId,
          note: 'Unit missing during approved stock count',
        });
        await appendLegacyStockAdjustment(client, {
          companyId: actor.companyId,
          productId: line.product_id,
          siteId: unit.site_id,
          locationId: unit.location_id,
          unitId: unit.id,
          delta: -1,
          countId,
          userId: actor.userId,
          balances,
        });
        await client.query(
          `UPDATE inventory_units
           SET status = 'MISSING', location_id = NULL, updated_at = NOW()
           WHERE id = $1`,
          [unit.id],
        );
        await client.query(
          `INSERT INTO unit_history (
             company_id, unit_id, from_status, to_status, from_site_id, to_site_id,
             reason, metadata, actor_user_id
           ) VALUES ($1, $2, $3, 'MISSING', $4, $4, $5, $6::jsonb, $7)`,
          [
            actor.companyId,
            unit.id,
            unit.status,
            unit.site_id,
            'Marked missing during approved stock count',
            JSON.stringify({ countId, previousLocationId: unit.location_id }),
            actor.userId,
          ],
        );
        unitStatusChanges.push({
          unitId: unit.id,
          status: 'MISSING',
          previousStatus: unit.status,
          siteId: unit.site_id,
        });
        adjustedItems += 1;
      }

      for (const identifier of extraIdentifiers) {
        let unit = await findUnitByIdentifier(client, actor.companyId, identifier, true);
        if (unit && unit.product_id !== line.product_id) {
          fail(`Identifier ${identifier} belongs to a different product`, 409);
        }

        if (!unit) {
          const numericImei = /^\d{14,16}$/.test(identifier);
          const needsCorrection = numericImei && !isValidImei15(identifier);
          const inserted = await client.query<UnitRow>(
            `INSERT INTO inventory_units (
               company_id, product_id, site_id, location_id,
               imei_primary, serial_number, status, needs_correction, correction_reason
             ) VALUES ($1, $2, $3, $4, $5, $6, 'AVAILABLE', $7, $8)
             RETURNING id, product_id, site_id, location_id, status,
                       imei_primary, imei_secondary, serial_number, needs_correction`,
            [
              actor.companyId,
              line.product_id,
              count.site_id,
              count.location_id,
              numericImei ? identifier : null,
              numericImei ? null : identifier,
              needsCorrection,
              needsCorrection ? 'IMEI failed 15-digit check-digit validation' : null,
            ],
          );
          unit = inserted.rows[0];
          await appendCountMovement(client, {
            companyId: actor.companyId,
            productId: line.product_id,
            siteId: count.site_id,
            locationId: count.location_id,
            unitId: unit.id,
            status: 'SEALED',
            delta: 1,
            countId,
            userId: actor.userId,
            note: 'Previously unregistered unit found during stock count',
          });
          await appendLegacyStockAdjustment(client, {
            companyId: actor.companyId,
            productId: line.product_id,
            siteId: count.site_id,
            locationId: count.location_id,
            unitId: unit.id,
            delta: 1,
            countId,
            userId: actor.userId,
            balances,
          });
          await client.query(
            `INSERT INTO unit_history (
               company_id, unit_id, from_status, to_status, from_site_id, to_site_id,
               reason, metadata, actor_user_id
             ) VALUES ($1, $2, NULL, 'AVAILABLE', $3, $3, $4, $5::jsonb, $6)`,
            [
              actor.companyId,
              unit.id,
              count.site_id,
              'Registered after being found during an approved stock count',
              JSON.stringify({ countId, locationId: count.location_id }),
              actor.userId,
            ],
          );
          unitStatusChanges.push({
            unitId: unit.id,
            status: 'AVAILABLE',
            previousStatus: '',
            siteId: count.site_id,
          });
          adjustedItems += 1;
          continue;
        }

        await assertNoPostSubmissionMovement(client, actor.companyId, unit.id, count.submitted_at);
        if (['IN_TRANSIT', 'AT_SERVICE_CENTRE', 'RETURNED_TO_BRAND', 'SOLD'].includes(unit.status)) {
          fail(`Identifier ${identifier} is in ${unit.status} and cannot be reconciled by this count`, 409);
        }

        let stockStatus = stockBucketForUnitStatus(unit.status);
        let hasSourceStock = false;
        if (stockStatus && unit.site_id) {
          const sourceBalance = await client.query<{ quantity: number }>(
            `SELECT COALESCE(SUM(delta_qty), 0)::int AS quantity
             FROM stock_movements
             WHERE company_id = $1 AND product_id = $2 AND unit_id = $3
               AND site_id = $4 AND location_id IS NOT DISTINCT FROM $5
               AND stock_status = $6`,
            [
              actor.companyId,
              line.product_id,
              unit.id,
              unit.site_id,
              unit.location_id,
              stockStatus,
            ],
          );
          hasSourceStock = (sourceBalance.rows[0]?.quantity ?? 0) > 0;
        }
        if (!hasSourceStock && unit.status === 'FAULTY') {
          fail(`Faulty unit ${identifier} must be processed through service`, 409);
        }
        if (
          hasSourceStock &&
          unit.site_id === count.site_id &&
          unit.location_id === count.location_id
        ) {
          fail(`Identifier ${identifier} is already present in this location's ledger`, 409);
        }

        const previousSiteId = unit.site_id;
        const previousLocationId = unit.location_id;
        const previousStatus = unit.status;
        const missingHistory = unit.status === 'MISSING'
          ? await client.query<{ from_status: string | null }>(
              `SELECT from_status FROM unit_history
               WHERE company_id = $1 AND unit_id = $2 AND to_status = 'MISSING'
               ORDER BY created_at DESC, id DESC LIMIT 1`,
              [actor.companyId, unit.id],
            )
          : null;
        const wasFaulty = missingHistory?.rows[0]?.from_status === 'FAULTY';
        const nextStatus = hasSourceStock && stockStatus ? unit.status : wasFaulty ? 'FAULTY' : 'AVAILABLE';
        const nextStockStatus = hasSourceStock && stockStatus ? stockStatus : wasFaulty ? 'FAULTY' : 'SEALED';

        if (hasSourceStock && stockStatus && unit.site_id) {
          await appendCountMovement(client, {
            companyId: actor.companyId,
            productId: line.product_id,
            siteId: unit.site_id,
            locationId: unit.location_id,
            unitId: unit.id,
            status: stockStatus,
            delta: -1,
            countId,
            userId: actor.userId,
            note: 'Unit relocated from its recorded location during stock count',
          });
          await appendLegacyStockAdjustment(client, {
            companyId: actor.companyId,
            productId: line.product_id,
            siteId: unit.site_id,
            locationId: unit.location_id,
            unitId: unit.id,
            delta: -1,
            countId,
            userId: actor.userId,
            balances,
          });
        }

        await client.query(
          `UPDATE inventory_units
           SET status = $1, site_id = $2, location_id = $3, updated_at = NOW()
           WHERE id = $4`,
          [nextStatus, count.site_id, count.location_id, unit.id],
        );
        await appendCountMovement(client, {
          companyId: actor.companyId,
          productId: line.product_id,
          siteId: count.site_id,
          locationId: count.location_id,
          unitId: unit.id,
          status: nextStockStatus,
          delta: 1,
          countId,
          userId: actor.userId,
          note: hasSourceStock
            ? 'Unit relocated to its counted location'
            : 'Unit restored to available stock during count',
        });
        await appendLegacyStockAdjustment(client, {
          companyId: actor.companyId,
          productId: line.product_id,
          siteId: count.site_id,
          locationId: count.location_id,
          unitId: unit.id,
          delta: 1,
          countId,
          userId: actor.userId,
          balances,
        });
        await client.query(
          `INSERT INTO unit_history (
             company_id, unit_id, from_status, to_status, from_site_id, to_site_id,
             reason, metadata, actor_user_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
          [
            actor.companyId,
            unit.id,
            previousStatus,
            nextStatus,
            previousSiteId,
            count.site_id,
            'Unit reconciled to physical count location',
            JSON.stringify({ countId, previousLocationId, locationId: count.location_id }),
            actor.userId,
          ],
        );
        unitStatusChanges.push({
          unitId: unit.id,
          status: nextStatus,
          previousStatus,
          siteId: count.site_id,
        });
        adjustedItems += 1;
      }
    }

    await client.query(
      `UPDATE stock_counts
       SET status = 'APPROVED', approved_by = $1, approved_at = NOW()
       WHERE id = $2`,
      [actor.userId, countId],
    );
    return {
      countId,
      status: 'APPROVED' as const,
      adjustedItems,
      siteId: count.site_id,
      scopeLabel: count.scope_label,
      requiresEscalation: count.requires_escalation,
    };
  });

  for (const unit of unitStatusChanges) {
    emitUnitStatusChanged(actor.companyId, unit);
  }
  return result;
}

export async function rejectStockCount(
  actor: StockCountActor,
  countId: string,
  reason: string,
): Promise<{ countId: string; status: 'REJECTED'; siteId: string; scopeLabel: string }> {
  return transaction(async (client) => {
    const countResult = await client.query(
      `SELECT id, site_id, scope_label, status
       FROM stock_counts
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [countId, actor.companyId],
    );
    if (countResult.rowCount === 0) fail('Stock count not found', 404);
    const count = countResult.rows[0];
    if (count.status !== 'PENDING_APPROVAL') {
      fail(`Only PENDING_APPROVAL counts can be rejected (current=${count.status})`, 409);
    }
    if (
      actor.role !== 'ADMINISTRATOR' &&
      actor.role !== 'CENTRAL_STORE' &&
      !actor.assignedSiteIds.includes(count.site_id)
    ) {
      fail('Not authorized for this site', 403);
    }

    await client.query(
      `UPDATE stock_counts
       SET status = 'REJECTED', rejected_by = $1, rejected_at = NOW(), rejection_reason = $2
       WHERE id = $3`,
      [actor.userId, reason, countId],
    );
    return { countId, status: 'REJECTED', siteId: count.site_id, scopeLabel: count.scope_label };
  });
}

export type StockCountStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';

export interface StockCountAdjustmentPreview {
  kind: 'QUANTITY_ADJUSTMENT' | 'MARK_MISSING' | 'REGISTER_FOUND' | 'RELOCATE' | 'RESTORE' | 'BLOCKED';
  identifier: string | null;
  delta: number;
  fromStatus: string | null;
  toStatus: string | null;
  fromLocation: string | null;
  toLocation: string | null;
  note: string;
}

export interface StockCountDetail {
  id: string;
  status: StockCountStatus;
  scopeLabel: string;
  siteId: string;
  siteName: string;
  locationId: string | null;
  locationName: string | null;
  requiresEscalation: boolean;
  submittedAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  lines: Array<{
    id: string;
    productId: string;
    sku: string;
    productName: string;
    isSerialized: boolean;
    // null until submission snapshots the system stock
    expectedQuantity: number | null;
    countedQuantity: number;
    variance: number | null;
    expectedSerials: string[];
    countedSerials: string[];
    missingSerials: string[];
    unexpectedSerials: string[];
    adjustmentReason: string | null;
    reasonNote: string | null;
    adjustments: StockCountAdjustmentPreview[];
  }>;
}

function assertCountSiteAccess(actor: StockCountActor, siteId: string): void {
  if (
    actor.role !== 'ADMINISTRATOR' &&
    actor.role !== 'CENTRAL_STORE' &&
    !actor.assignedSiteIds.includes(siteId)
  ) {
    fail('Not authorized for this site', 403);
  }
}

export async function listStockCounts(
  actor: StockCountActor,
  filter: { status?: StockCountStatus },
): Promise<Array<Omit<StockCountDetail, 'lines'> & { lineCount: number; varianceCount: number }>> {
  const unrestricted = actor.role === 'ADMINISTRATOR' || actor.role === 'CENTRAL_STORE';
  const { rows } = await pgPool.query(
    `SELECT sc.id, sc.status, sc.scope_label, sc.site_id, s.name AS site_name,
            sc.location_id, l.name AS location_name, sc.requires_escalation,
            sc.submitted_at, sc.approved_at, sc.rejected_at, sc.rejection_reason,
            (SELECT COUNT(*)::int FROM count_lines cl WHERE cl.count_id = sc.id) AS line_count,
            (SELECT COUNT(*)::int FROM count_lines cl
              WHERE cl.count_id = sc.id AND sc.status <> 'DRAFT'
                AND (cl.variance <> 0
                  OR EXISTS (SELECT 1 FROM jsonb_array_elements(cl.expected_units) e
                             WHERE NOT (e->'identifiers' ?| ARRAY(SELECT jsonb_array_elements_text(cl.counted_identifiers)))))
            ) AS variance_count
     FROM stock_counts sc
     JOIN sites s ON s.id = sc.site_id AND s.company_id = sc.company_id
     LEFT JOIN locations l ON l.id = sc.location_id AND l.company_id = sc.company_id
     WHERE sc.company_id = $1
       AND ($2::text IS NULL OR sc.status = $2)
       AND ($3::boolean OR sc.site_id = ANY($4::uuid[]))
     ORDER BY COALESCE(sc.submitted_at, sc.created_at) DESC
     LIMIT 100`,
    [actor.companyId, filter.status ?? null, unrestricted, actor.assignedSiteIds],
  );
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    scopeLabel: row.scope_label,
    siteId: row.site_id,
    siteName: row.site_name,
    locationId: row.location_id,
    locationName: row.location_name,
    requiresEscalation: row.requires_escalation,
    submittedAt: row.submitted_at ? new Date(row.submitted_at).toISOString() : null,
    approvedAt: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    rejectedAt: row.rejected_at ? new Date(row.rejected_at).toISOString() : null,
    rejectionReason: row.rejection_reason,
    lineCount: row.line_count,
    varianceCount: row.variance_count,
  }));
}

export async function getStockCountDetail(
  actor: StockCountActor,
  countId: string,
): Promise<StockCountDetail> {
  const client = await pgPool.connect();
  try {
    const countResult = await client.query(
      `SELECT sc.id, sc.status, sc.scope_label, sc.site_id, s.name AS site_name,
              sc.location_id, l.name AS location_name, sc.requires_escalation,
              sc.submitted_at, sc.approved_at, sc.rejected_at, sc.rejection_reason
       FROM stock_counts sc
       JOIN sites s ON s.id = sc.site_id AND s.company_id = sc.company_id
       LEFT JOIN locations l ON l.id = sc.location_id AND l.company_id = sc.company_id
       WHERE sc.id = $1 AND sc.company_id = $2`,
      [countId, actor.companyId],
    );
    if (countResult.rowCount === 0) fail('Stock count not found', 404);
    const count = countResult.rows[0];
    assertCountSiteAccess(actor, count.site_id);

    const linesResult = await client.query<
      CountLineRow & { sku: string; brand: string; model_name: string }
    >(
      `SELECT cl.id, cl.product_id, cl.system_qty, cl.counted_qty,
              cl.expected_units, cl.counted_identifiers,
              cl.adjustment_reason, cl.reason_note,
              p.is_serialized, p.sku, p.brand, p.model_name
       FROM count_lines cl
       JOIN products p ON p.id = cl.product_id AND p.company_id = $2
       WHERE cl.count_id = $1
       ORDER BY p.sku, cl.id`,
      [countId, actor.companyId],
    );

    const submitted = count.status !== 'DRAFT';
    const pending = count.status === 'PENDING_APPROVAL';
    const locationNames = new Map<string, string>();
    async function locationName(locationId: string | null): Promise<string | null> {
      if (!locationId) return null;
      if (!locationNames.has(locationId)) {
        const found = await client.query<{ name: string }>(
          'SELECT name FROM locations WHERE id = $1 AND company_id = $2',
          [locationId, actor.companyId],
        );
        locationNames.set(locationId, found.rows[0]?.name ?? 'Unknown location');
      }
      return locationNames.get(locationId) ?? null;
    }

    const lines: StockCountDetail['lines'] = [];
    for (const line of linesResult.rows) {
      const countedSerials = readJsonArray<string>(line.counted_identifiers).map(normalizeIdentifier);
      const expectedUnits = submitted ? readJsonArray<ExpectedUnitSnapshot>(line.expected_units) : [];
      const identifierSet = snapshotIdentifierSet(expectedUnits);
      const countedSet = new Set(countedSerials);
      const matched = new Set(
        countedSerials.flatMap((id) => {
          const unit = identifierSet.get(id);
          return unit ? [unit.unitId] : [];
        }),
      );
      const missingUnits = expectedUnits.filter((unit) => !matched.has(unit.unitId));
      const unexpectedSerials = submitted
        ? countedSerials.filter((id) => !identifierSet.has(id))
        : [];
      const missingSerials = missingUnits.map((unit) => unit.identifiers[0] ?? unit.unitId);
      const variance = submitted ? line.counted_qty - line.system_qty : null;

      const adjustments: StockCountAdjustmentPreview[] = [];
      const countLocation = await locationName(count.location_id);
      if (pending) {
        if (!line.is_serialized) {
          if (variance) {
            adjustments.push({
              kind: 'QUANTITY_ADJUSTMENT',
              identifier: null,
              delta: variance,
              fromStatus: null,
              toStatus: null,
              fromLocation: countLocation,
              toLocation: countLocation,
              note: `Ledger adjustment of ${variance > 0 ? '+' : ''}${variance} at ${countLocation ?? 'location'}`,
            });
          }
        } else {
          for (const unit of missingUnits) {
            adjustments.push({
              kind: 'MARK_MISSING',
              identifier: unit.identifiers[0] ?? unit.unitId,
              delta: -1,
              fromStatus: unit.status,
              toStatus: 'MISSING',
              fromLocation: await locationName(unit.locationId),
              toLocation: null,
              note: 'Unit leaves the location and is marked MISSING',
            });
          }
          for (const identifier of unexpectedSerials) {
            const unit = await findUnitByIdentifier(client, actor.companyId, identifier);
            if (!unit) {
              adjustments.push({
                kind: 'REGISTER_FOUND',
                identifier,
                delta: 1,
                fromStatus: null,
                toStatus: 'AVAILABLE',
                fromLocation: null,
                toLocation: countLocation,
                note: 'Unregistered unit is created as AVAILABLE',
              });
            } else if (['IN_TRANSIT', 'AT_SERVICE_CENTRE', 'RETURNED_TO_BRAND', 'SOLD'].includes(unit.status)) {
              adjustments.push({
                kind: 'BLOCKED',
                identifier,
                delta: 0,
                fromStatus: unit.status,
                toStatus: null,
                fromLocation: await locationName(unit.location_id),
                toLocation: countLocation,
                note: `Unit is ${unit.status}; approval will be refused until it is resolved`,
              });
            } else if (unit.status === 'MISSING') {
              adjustments.push({
                kind: 'RESTORE',
                identifier,
                delta: 1,
                fromStatus: 'MISSING',
                toStatus: 'AVAILABLE',
                fromLocation: null,
                toLocation: countLocation,
                note: 'Previously missing unit is restored to stock',
              });
            } else {
              adjustments.push({
                kind: 'RELOCATE',
                identifier,
                delta: 0,
                fromStatus: unit.status,
                toStatus: unit.status,
                fromLocation: await locationName(unit.location_id),
                toLocation: countLocation,
                note: 'Unit is moved from its recorded location to the counted location',
              });
            }
          }
        }
      }

      lines.push({
        id: line.id,
        productId: line.product_id,
        sku: line.sku,
        productName: `${line.brand} ${line.model_name}`,
        isSerialized: line.is_serialized,
        expectedQuantity: submitted ? line.system_qty : null,
        countedQuantity: line.counted_qty,
        variance,
        expectedSerials: expectedUnits.map((unit) => unit.identifiers[0] ?? unit.unitId),
        countedSerials: [...countedSet],
        missingSerials,
        unexpectedSerials,
        adjustmentReason: line.adjustment_reason,
        reasonNote: line.reason_note,
        adjustments,
      });
    }

    const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
    return {
      id: count.id,
      status: count.status,
      scopeLabel: count.scope_label,
      siteId: count.site_id,
      siteName: count.site_name,
      locationId: count.location_id,
      locationName: count.location_name,
      requiresEscalation: count.requires_escalation,
      submittedAt: iso(count.submitted_at),
      approvedAt: iso(count.approved_at),
      rejectedAt: iso(count.rejected_at),
      rejectionReason: count.rejection_reason,
      lines,
    };
  } finally {
    client.release();
  }
}

