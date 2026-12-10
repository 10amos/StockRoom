import { Router } from 'express';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { pgPool } from '../../config/db';
import { requireAuth, requireRoles, assertSiteAccess } from '../../middleware/auth';
import { emitStockUpdated, emitTransferUpdated } from '../../realtime/socket';
import { appendMovement } from '../../services/movement-ledger.service';

const router = Router();

async function appendTransferLedger(
  client: PoolClient,
  input: { companyId: string; productId: string; siteId: string; delta: number; transferNo: string; userId: string; unitId?: string },
) {
  const { companyId, productId, siteId, delta, transferNo, userId, unitId } = input;
  const balance = await client.query<{ balance: number }>(
    `SELECT running_balance::int AS balance FROM stock_ledger
     WHERE company_id = $1 AND product_id = $2 AND site_id = $3
     ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
    [companyId, productId, siteId],
  );
  const nextBalance = (balance.rows[0]?.balance ?? 0) + delta;
  if (nextBalance < 0) {
    throw Object.assign(new Error('Insufficient stock in the origin site ledger'), { statusCode: 409 });
  }
  // Multiple lines in one transaction must remain ordered for latest-balance readers.
  await client.query(
    `INSERT INTO stock_ledger (
       company_id, product_id, site_id, txn_type, quantity_delta, running_balance,
       reason_code, reference_no, actor_user_id, unit_id, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
       GREATEST(clock_timestamp(), COALESCE(
         (SELECT MAX(created_at) + INTERVAL '1 microsecond' FROM stock_ledger
          WHERE company_id = $1 AND product_id = $2 AND site_id = $3),
         clock_timestamp()
       )))`,
    [companyId, productId, siteId, delta < 0 ? 'TRANSFER_OUT' : 'TRANSFER_IN',
      delta, nextBalance, delta < 0 ? 'TRANSFER_DISPATCH' : 'TRANSFER_RECEIVE', transferNo, userId, unitId ?? null],
  );
}

router.get('/sites', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const { companyId, role, assignedSiteIds } = req.auth!;
  const { rows } = await pgPool.query(
    `SELECT id, code, name, site_type AS "siteType"
     FROM sites
     WHERE company_id = $1 AND is_active = TRUE
       AND ($3::boolean OR id = ANY($2::uuid[]))
     ORDER BY site_type, code`,
    [companyId, assignedSiteIds, role === 'ADMINISTRATOR' || role === 'CENTRAL_STORE']
  );
  res.json({ items: rows });
});

router.get('/available-units', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const siteId = String(req.query.siteId || '');
  const productId = String(req.query.productId || '');
  if (!siteId) {
    res.status(400).json({ error: 'siteId query parameter is required' });
    return;
  }
  if (!assertSiteAccess(req.auth!, siteId)) {
    res.status(403).json({ error: 'Not authorized for origin site' });
    return;
  }

  const { rows } = await pgPool.query(
    `SELECT u.id AS "unitId", u.product_id AS "productId",
            u.imei_primary AS "imeiPrimary", u.imei_secondary AS "imeiSecondary",
            u.serial_number AS "serialNumber", p.sku, p.brand, p.model_name AS "modelName"
     FROM inventory_units u
     JOIN products p ON p.id = u.product_id
     WHERE u.company_id = $1 AND u.site_id = $2
       AND u.status IN ('AVAILABLE', 'SEALED')
       AND u.needs_correction = FALSE
       AND ($3::uuid IS NULL OR u.product_id = $3)
     ORDER BY p.sku, u.created_at`,
    [req.auth!.companyId, siteId, productId || null]
  );
  res.json({ items: rows });
});

const dispatchSchema = z.object({
  transferNo: z.string().trim().min(1),
  fromSiteId: z.string().uuid(),
  toSiteId: z.string().uuid(),
  vehicleRef: z.string().trim().optional(),
  items: z.array(
    z.object({
      productId: z.string().uuid(),
      unitId: z.string().uuid().optional(),
      sourceLocationId: z.string().uuid().nullable().optional(),
      quantity: z.number().int().positive().default(1),
    })
  ).min(1),
});

router.get('/', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const { companyId, role, assignedSiteIds } = req.auth!;
  const companyWideAccess = role === 'ADMINISTRATOR' || role === 'CENTRAL_STORE';
  const { rows } = await pgPool.query(
    `SELECT t.id, t.transfer_no AS "transferNo", t.status,
            t.from_site_id AS "fromSiteId", fs.code AS "fromSiteCode",
            t.to_site_id AS "toSiteId", ts.code AS "toSiteCode",
            t.vehicle_ref AS "vehicleRef",
            COALESCE(SUM(ti.dispatched_qty), 0)::int AS "quantity",
            CASE WHEN t.status = 'dispatched'
              THEN COALESCE(SUM(ti.dispatched_qty), 0)::int
              ELSE 0
            END AS "stockInTransit",
            COALESCE(t.received_at, t.dispatched_at, t.created_at) AS "updatedAt",
            COALESCE((SELECT ARRAY_AGG(DISTINCT l.name ORDER BY l.name)
                      FROM transfer_items sti
                      JOIN locations l ON l.id = sti.source_location_id AND l.company_id = t.company_id
                      WHERE sti.transfer_id = t.id), ARRAY[]::text[]) AS "sourceLocations",
            (SELECT l.name FROM locations l
              WHERE l.company_id = t.company_id AND l.site_id = t.to_site_id
                AND l.is_active = TRUE AND l.is_default = TRUE
              ORDER BY l.id LIMIT 1) AS "destinationLocation"
     FROM transfers t
     JOIN sites fs ON fs.id = t.from_site_id
     JOIN sites ts ON ts.id = t.to_site_id
     LEFT JOIN transfer_items ti ON ti.transfer_id = t.id
     WHERE t.company_id = $1
       AND ($3::boolean OR t.from_site_id = ANY($2::uuid[]) OR t.to_site_id = ANY($2::uuid[]))
     GROUP BY t.id, fs.code, ts.code
     ORDER BY t.created_at DESC
     LIMIT 100`,
    [companyId, assignedSiteIds, companyWideAccess]
  );
  res.json({ items: rows });
});

router.get('/:id', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const { rows } = await pgPool.query(
    `SELECT t.id, t.transfer_no AS "transferNo", t.status,
            t.vehicle_ref AS "vehicleRef", t.from_site_id AS "fromSiteId",
            fs.code AS "fromSiteCode", fs.name AS "fromSiteName",
            t.to_site_id AS "toSiteId", ts.code AS "toSiteCode",
            ts.name AS "toSiteName", t.manager_note AS "managerNote",
            t.dispatched_at AS "dispatchedAt", t.dispatched_by AS "dispatchedBy",
            t.received_at AS "receivedAt", t.received_by AS "receivedBy",
            t.created_at AS "createdAt",
            ti.id AS "transferItemId", ti.product_id AS "productId",
            ti.unit_id AS "unitId", ti.source_location_id AS "sourceLocationId",
            ti.dispatched_qty AS "dispatchedQty",
            ti.received_qty AS "receivedQty", ti.discrepancy_note AS "discrepancyNote",
            p.sku, p.brand, p.model_name AS "modelName",
            p.variant_spec AS "variantSpec", p.is_serialized AS "isSerialized",
            u.imei_primary AS "imeiPrimary", u.imei_secondary AS "imeiSecondary",
            u.serial_number AS "serialNumber", u.status AS "unitStatus"
     FROM transfers t
     JOIN sites fs ON fs.id = t.from_site_id
     JOIN sites ts ON ts.id = t.to_site_id
     JOIN transfer_items ti ON ti.transfer_id = t.id
     JOIN products p ON p.id = ti.product_id
     LEFT JOIN inventory_units u ON u.id = ti.unit_id
     WHERE t.id = $1 AND t.company_id = $2
     ORDER BY ti.id`,
    [req.params.id, req.auth!.companyId]
  );

  if (rows.length === 0) {
    res.status(404).json({ error: 'Transfer not found' });
    return;
  }
  if (
    !assertSiteAccess(req.auth!, rows[0].fromSiteId) &&
    !assertSiteAccess(req.auth!, rows[0].toSiteId)
  ) {
    res.status(403).json({ error: 'Not authorized to view this transfer' });
    return;
  }

  const transitRes = await pgPool.query(
    `SELECT COALESCE(SUM(ti.dispatched_qty), 0)::int AS "stockInTransit"
     FROM transfer_items ti
     JOIN transfers t ON t.id = ti.transfer_id
     WHERE t.id = $1 AND t.company_id = $2 AND t.status = 'dispatched'`,
    [req.params.id, req.auth!.companyId]
  );

  const { transferItemId: _itemId, productId: _productId, unitId: _unitId,
    sourceLocationId: _sourceLocationId,
    dispatchedQty: _dispatchedQty, receivedQty: _receivedQty,
    discrepancyNote: _discrepancyNote, sku: _sku, brand: _brand,
    modelName: _modelName, variantSpec: _variantSpec, isSerialized: _isSerialized,
    imeiPrimary: _imeiPrimary, imeiSecondary: _imeiSecondary, serialNumber: _serialNumber,
    unitStatus: _unitStatus,
    ...transfer } = rows[0];
  const items = rows.map((row) => ({
    transferItemId: row.transferItemId,
    productId: row.productId,
    unitId: row.unitId,
    sourceLocationId: row.sourceLocationId,
    dispatchedQty: row.dispatchedQty,
    receivedQty: row.receivedQty,
    discrepancyNote: row.discrepancyNote,
    sku: row.sku,
    brand: row.brand,
    modelName: row.modelName,
    variantSpec: row.variantSpec,
    isSerialized: row.isSerialized,
    imeiPrimary: row.imeiPrimary,
    imeiSecondary: row.imeiSecondary,
    serialNumber: row.serialNumber,
    unitStatus: row.unitStatus,
  }));
  res.json({ transfer: { ...transfer, stockInTransit: transitRes.rows[0].stockInTransit }, items });
});

router.post('/', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const parsed = dispatchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid transfer payload', details: parsed.error.flatten() });
    return;
  }

  const { transferNo, fromSiteId, toSiteId, vehicleRef, items } = parsed.data;
  const { companyId, userId } = req.auth!;

  if (fromSiteId === toSiteId) {
    res.status(400).json({ error: 'Origin and destination sites must differ' });
    return;
  }
  if (!assertSiteAccess(req.auth!, fromSiteId)) {
    res.status(403).json({ error: 'Not authorized to dispatch from origin site' });
    return;
  }

  const duplicateUnitIds = items.filter((item) => item.unitId).map((item) => item.unitId);
  if (new Set(duplicateUnitIds).size !== duplicateUnitIds.length) {
    res.status(400).json({ error: 'A serialized unit can only appear once in a transfer' });
    return;
  }
  if (items.some((item) => item.unitId && item.quantity !== 1)) {
    res.status(400).json({ error: 'Serialized transfer units must have quantity 1' });
    return;
  }

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const sitesResult = await client.query(
      `SELECT id FROM sites
       WHERE id = ANY($1::uuid[]) AND company_id = $2 AND is_active = TRUE`,
      [[fromSiteId, toSiteId], companyId]
    );
    if (sitesResult.rowCount !== 2) {
      throw Object.assign(new Error('Both transfer sites must be active sites in your company'), { statusCode: 400 });
    }

    const transferResult = await client.query(
      `INSERT INTO transfers (company_id, transfer_no, from_site_id, to_site_id, vehicle_ref)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, transfer_no AS "transferNo", status, from_site_id AS "fromSiteId",
                 to_site_id AS "toSiteId", vehicle_ref AS "vehicleRef", created_at AS "createdAt"`,
      [companyId, transferNo, fromSiteId, toSiteId, vehicleRef || null]
    );
    const transfer = transferResult.rows[0];

    for (const item of items) {
      const productResult = await client.query(
        `SELECT is_serialized FROM products WHERE id = $1 AND company_id = $2`,
        [item.productId, companyId]
      );
      if (productResult.rowCount === 0) {
        throw Object.assign(new Error(`Product ${item.productId} not found`), { statusCode: 404 });
      }
      if (productResult.rows[0].is_serialized !== Boolean(item.unitId)) {
        throw Object.assign(
          new Error(productResult.rows[0].is_serialized
            ? 'A serialized product requires a unit ID'
            : 'Quantity-tracked products cannot include a unit ID'),
          { statusCode: 400 }
        );
      }
      if (item.unitId) {
        if (item.sourceLocationId) {
          throw Object.assign(new Error('Serialized units use their recorded location'), { statusCode: 400 });
        }
        const unitResult = await client.query(
          `SELECT id FROM inventory_units
           WHERE id = $1 AND company_id = $2 AND product_id = $3 AND site_id = $4
             AND status IN ('AVAILABLE', 'SEALED') AND needs_correction = FALSE`,
          [item.unitId, companyId, item.productId, fromSiteId]
        );
        if (unitResult.rowCount === 0) {
          throw Object.assign(new Error('Serialized unit is not available at the origin site'), { statusCode: 409 });
        }
      } else if (item.sourceLocationId) {
        const locationResult = await client.query(
          `SELECT id FROM locations
           WHERE id = $1 AND company_id = $2 AND site_id = $3 AND is_active = TRUE`,
          [item.sourceLocationId, companyId, fromSiteId],
        );
        if (!locationResult.rowCount) {
          throw Object.assign(new Error('Source location is not active or does not belong to the origin site'), { statusCode: 400 });
        }
      }
      await client.query(
        `INSERT INTO transfer_items (transfer_id, product_id, unit_id, dispatched_qty, source_location_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [transfer.id, item.productId, item.unitId || null, item.unitId ? 1 : item.quantity, item.sourceLocationId ?? null]
      );
    }

    await client.query('COMMIT');
    res.status(201).json({ transfer: { ...transfer, stockInTransit: 0 } });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Transfer draft creation failed' });
  } finally {
    client.release();
  }
});

router.post('/:id/dispatch', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const transferId = String(req.params.id);
  const { companyId, userId } = req.auth!;
  const client = await pgPool.connect();

  try {
    await client.query('BEGIN');
    const transferResult = await client.query(
      `SELECT id, transfer_no, from_site_id, to_site_id, status
       FROM transfers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [transferId, companyId]
    );
    if (transferResult.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Transfer not found' });
      return;
    }

    const transfer = transferResult.rows[0];
    if (!assertSiteAccess(req.auth!, transfer.from_site_id)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized to dispatch from origin site' });
      return;
    }
    if (transfer.status !== 'draft') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Cannot dispatch transfer with status ${transfer.status}; only draft transfers can be dispatched` });
      return;
    }

    const itemResult = await client.query(
      `SELECT id, product_id, unit_id, dispatched_qty, source_location_id
       FROM transfer_items WHERE transfer_id = $1 ORDER BY product_id, id FOR UPDATE`,
      [transferId]
    );
    if (itemResult.rowCount === 0) {
      throw Object.assign(new Error('A transfer must contain at least one item'), { statusCode: 409 });
    }

    const productIds = [...new Set(itemResult.rows.map((item) => item.product_id))].sort();
    const products = new Map<string, { is_serialized: boolean }>();
    for (const productId of productIds) {
      const productResult = await client.query(
        `SELECT id, is_serialized FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [productId, companyId]
      );
      if (productResult.rowCount === 0) {
        throw Object.assign(new Error(`Product ${productId} not found`), { statusCode: 404 });
      }
      products.set(productId, productResult.rows[0]);
    }

    for (const item of itemResult.rows) {
      const product = products.get(item.product_id)!;
      if (item.unit_id) {
        if (!product.is_serialized || item.dispatched_qty !== 1) {
          throw Object.assign(new Error('Serialized transfer items must represent exactly one unit'), { statusCode: 409 });
        }
        const unitResult = await client.query(
          `SELECT id, status, site_id, location_id, needs_correction
           FROM inventory_units
           WHERE id = $1 AND company_id = $2 AND product_id = $3
           FOR UPDATE`,
          [item.unit_id, companyId, item.product_id]
        );
        if (unitResult.rowCount === 0) {
          throw Object.assign(new Error('Serialized unit not found'), { statusCode: 404 });
        }
        const unit = unitResult.rows[0];
        if (unit.site_id !== transfer.from_site_id || !['AVAILABLE', 'SEALED'].includes(unit.status) || unit.needs_correction) {
          throw Object.assign(new Error(`Unit is not transferable from origin site (status=${unit.status})`), { statusCode: 409 });
        }

        await client.query(
          `UPDATE inventory_units SET status = 'IN_TRANSIT', site_id = NULL, location_id = NULL, updated_at = NOW() WHERE id = $1`,
          [unit.id]
        );
        await client.query(
          `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, from_site_id, reason, actor_user_id)
           VALUES ($1, $2, $3, 'IN_TRANSIT', $4, $5, $6)`,
          [companyId, unit.id, unit.status, transfer.from_site_id, `Dispatched on transfer ${transfer.transfer_no}`, userId]
        );
        await appendMovement(client, {
          companyId,
          siteId: transfer.from_site_id,
          locationId: unit.location_id,
          productId: item.product_id,
          movementType: 'TRANSFER_OUT',
          stockStatus: 'SEALED',
          deltaQty: -1,
          unitId: unit.id,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
        await appendMovement(client, {
          companyId,
          siteId: transfer.from_site_id,
          productId: item.product_id,
          movementType: 'TRANSFER_OUT',
          stockStatus: 'IN_TRANSIT',
          deltaQty: 1,
          unitId: unit.id,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
        await appendTransferLedger(client, {
          companyId, productId: item.product_id, siteId: transfer.from_site_id,
          delta: -1, transferNo: transfer.transfer_no, userId, unitId: unit.id,
        });
      } else {
        if (product.is_serialized) {
          throw Object.assign(new Error('Serialized products require a unit ID'), { statusCode: 409 });
        }
        if (item.source_location_id) {
          const location = await client.query(
            `SELECT id FROM locations
             WHERE id = $1 AND company_id = $2 AND site_id = $3 AND is_active = TRUE`,
            [item.source_location_id, companyId, transfer.from_site_id],
          );
          if (!location.rowCount) {
            throw Object.assign(new Error('Source location is not active or does not belong to the origin site'), { statusCode: 409 });
          }
        }
        await appendTransferLedger(client, {
          companyId, productId: item.product_id, siteId: transfer.from_site_id,
          delta: -item.dispatched_qty, transferNo: transfer.transfer_no, userId,
        });
        await appendMovement(client, {
          companyId,
          siteId: transfer.from_site_id,
          locationId: item.source_location_id,
          productId: item.product_id,
          movementType: 'TRANSFER_OUT',
          stockStatus: 'SEALED',
          deltaQty: -item.dispatched_qty,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
        await appendMovement(client, {
          companyId,
          siteId: transfer.from_site_id,
          productId: item.product_id,
          movementType: 'TRANSFER_OUT',
          stockStatus: 'IN_TRANSIT',
          deltaQty: item.dispatched_qty,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
      }
    }

    const updatedResult = await client.query(
      `UPDATE transfers
       SET status = 'dispatched', dispatched_by = $1, dispatched_at = NOW()
       WHERE id = $2
       RETURNING id, transfer_no AS "transferNo", status, from_site_id AS "fromSiteId",
                 to_site_id AS "toSiteId", vehicle_ref AS "vehicleRef",
                 dispatched_by AS "dispatchedBy", dispatched_at AS "dispatchedAt"`,
      [userId, transferId]
    );
    await client.query('COMMIT');

    const dispatchedQuantity = itemResult.rows.reduce((sum, item) => sum + item.dispatched_qty, 0);
    const updatedTransfer = { ...updatedResult.rows[0], stockInTransit: dispatchedQuantity };
    emitTransferUpdated(companyId, {
      transferId,
      transferNo: transfer.transfer_no,
      status: 'dispatched',
      fromSiteId: transfer.from_site_id,
      toSiteId: transfer.to_site_id,
    });
    emitStockUpdated(companyId, {
      source: 'transfer_dispatch',
      siteId: transfer.from_site_id,
      referenceNo: transfer.transfer_no,
    });
    res.json({ transfer: updatedTransfer, stockInTransit: dispatchedQuantity });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Transfer dispatch failed' });
  } finally {
    client.release();
  }
});

const receiveTransferSchema = z.object({
  managerNote: z.string().trim().optional(),
  items: z.array(
    z.object({
      transferItemId: z.string().uuid(),
      receivedQty: z.number().int().min(0),
      discrepancyNote: z.string().trim().optional(),
    })
  ).min(1),
});

router.post('/:id/receive', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const transferId = String(req.params.id);
  const parsed = receiveTransferSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid receive payload', details: parsed.error.flatten() });
    return;
  }

  const { managerNote, items } = parsed.data;
  const { companyId, userId } = req.auth!;

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');

    const trRes = await client.query(
      `SELECT id, transfer_no, from_site_id, to_site_id, status
       FROM transfers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [transferId, companyId]
    );

    if (trRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const transfer = trRes.rows[0];
    if (!assertSiteAccess(req.auth!, transfer.to_site_id)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized to receive at destination site' });
      return;
    }

    if (transfer.status !== 'dispatched') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Cannot receive transfer with status ${transfer.status}; only dispatched transfers can be received` });
      return;
    }

    const tiRes = await client.query(
      `SELECT id, product_id, unit_id, dispatched_qty FROM transfer_items WHERE transfer_id = $1 FOR UPDATE`,
      [transferId]
    );
    const itemMap = new Map(tiRes.rows.map((r) => [r.id, r]));
    const incomingIds = items.map((item) => item.transferItemId);
    if (
      new Set(incomingIds).size !== incomingIds.length ||
      incomingIds.length !== itemMap.size ||
      incomingIds.some((id) => !itemMap.has(id))
    ) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Receipt must include each transfer item exactly once' });
      return;
    }

    let hasShortfall = false;
    for (const incoming of items) {
      const line = itemMap.get(incoming.transferItemId)!;
      if (incoming.receivedQty > line.dispatched_qty || (line.unit_id && incoming.receivedQty > 1)) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: `Received quantity cannot exceed dispatched quantity for item ${line.id}` });
        return;
      }
      if (incoming.receivedQty < line.dispatched_qty) {
        hasShortfall = true;
      }
    }
    if (hasShortfall && !managerNote) {
      await client.query('ROLLBACK');
      res.status(422).json({ error: 'Manager note is required when received quantity is less than dispatched quantity' });
      return;
    }

    const productIds = [...new Set(tiRes.rows.map((line) => line.product_id))].sort();
    for (const productId of productIds) {
      const productResult = await client.query(
        `SELECT id FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [productId, companyId]
      );
      if (productResult.rowCount === 0) {
        throw Object.assign(new Error(`Product ${productId} not found`), { statusCode: 404 });
      }
    }

    let destinationLocationId: string | null = null;
    if (items.some((item) => item.receivedQty > 0)) {
      const destination = await client.query<{ id: string }>(
        `SELECT id FROM locations WHERE company_id = $1 AND site_id = $2
         AND is_active = TRUE AND is_default = TRUE ORDER BY id LIMIT 1`,
        [companyId, transfer.to_site_id],
      );
      if (!destination.rows[0]) throw Object.assign(new Error('Destination has no active default location'), { statusCode: 409 });
      destinationLocationId = destination.rows[0].id;
    }

    for (const incoming of items) {
      const line = itemMap.get(incoming.transferItemId);
      if (!line) {
        throw Object.assign(new Error(`Transfer item ${incoming.transferItemId} not found`), { statusCode: 400 });
      }

      await client.query(
        `UPDATE transfer_items SET received_qty = $1, discrepancy_note = $2 WHERE id = $3`,
        [incoming.receivedQty, incoming.discrepancyNote || null, line.id]
      );

      await appendMovement(client, {
        companyId,
        siteId: transfer.from_site_id,
        productId: line.product_id,
        movementType: 'TRANSFER_IN',
        stockStatus: 'IN_TRANSIT',
        deltaQty: -line.dispatched_qty,
        unitId: line.unit_id,
        actorUserId: userId,
        referenceType: 'TRANSFER',
        referenceId: transfer.transfer_no,
      });

      if (line.unit_id && incoming.receivedQty === 1) {
        const unit = await client.query(
          `SELECT id FROM inventory_units WHERE id = $1 AND company_id = $2
             AND product_id = $3 AND status = 'IN_TRANSIT' FOR UPDATE`,
          [line.unit_id, companyId, line.product_id],
        );
        if (!unit.rowCount) throw Object.assign(new Error('Unit is no longer in transit'), { statusCode: 409 });
        await client.query(
          `UPDATE inventory_units SET status = 'SEALED', site_id = $1, location_id = $2, updated_at = NOW() WHERE id = $3`,
          [transfer.to_site_id, destinationLocationId, line.unit_id]
        );
        await client.query(
          `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, to_site_id, reason, actor_user_id)
           VALUES ($1, $2, 'IN_TRANSIT', 'SEALED', $3, $4, $5)`,
          [companyId, line.unit_id, transfer.to_site_id, `Received transfer ${transfer.transfer_no}`, userId]
        );
        await appendMovement(client, {
          companyId,
          siteId: transfer.to_site_id,
          locationId: destinationLocationId,
          productId: line.product_id,
          movementType: 'TRANSFER_IN',
          stockStatus: 'SEALED',
          deltaQty: 1,
          unitId: line.unit_id,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
        await appendTransferLedger(client, {
          companyId, productId: line.product_id, siteId: transfer.to_site_id,
          delta: 1, transferNo: transfer.transfer_no, userId, unitId: line.unit_id,
        });
      } else if (line.unit_id) {
        const updated = await client.query(
          `UPDATE inventory_units SET status = 'MISSING', location_id = NULL, updated_at = NOW()
           WHERE id = $1 AND company_id = $2 AND product_id = $3 AND status = 'IN_TRANSIT'`,
          [line.unit_id, companyId, line.product_id],
        );
        if (!updated.rowCount) throw Object.assign(new Error('Unit is no longer in transit'), { statusCode: 409 });
        await client.query(
          `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, reason, actor_user_id)
           VALUES ($1, $2, 'IN_TRANSIT', 'MISSING', $3, $4)`,
          [companyId, line.unit_id, `Missing on transfer ${transfer.transfer_no}`, userId],
        );
      } else if (incoming.receivedQty > 0) {
        await appendTransferLedger(client, {
          companyId, productId: line.product_id, siteId: transfer.to_site_id,
          delta: incoming.receivedQty, transferNo: transfer.transfer_no, userId,
        });
        await appendMovement(client, {
          companyId,
          siteId: transfer.to_site_id,
          locationId: destinationLocationId,
          productId: line.product_id,
          movementType: 'TRANSFER_IN',
          stockStatus: 'SEALED',
          deltaQty: incoming.receivedQty,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
      }
    }

    const finalStatus = 'received';
    await client.query(
      `UPDATE transfers SET status = $1, manager_note = $2, received_by = $3, received_at = NOW() WHERE id = $4`,
      [finalStatus, managerNote || null, userId, transferId]
    );

    await client.query('COMMIT');
    emitTransferUpdated(companyId, {
      transferId: transfer.id,
      transferNo: transfer.transfer_no,
      status: finalStatus,
      toSiteId: transfer.to_site_id,
    });
    emitStockUpdated(companyId, {
      source: 'transfer_receive',
      siteId: transfer.to_site_id,
      referenceNo: transfer.transfer_no,
    });
    res.json({ transferId, status: finalStatus, stockInTransit: 0 });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Transfer receive failed' });
  } finally {
    client.release();
  }
});

export default router;