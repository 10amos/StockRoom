import { Router } from 'express';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { requireAuth, requireRoles, assertSiteAccess } from '../../middleware/auth';
import { withRedisLock } from '../../utils/lock';
import { emitStockUpdated, emitTransferUpdated } from '../../realtime/socket';
import { appendMovement } from '../../services/movement-ledger.service';
import {
  assertStandardAllocatableStatus,
  assertValidUnitTransition,
  UnitStatus,
} from '../../services/unit-lifecycle.service';

const router = Router();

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
       AND u.status IN ('SEALED', 'OPEN_BOX')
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
  mode: z.enum(['DRAFT', 'IMMEDIATE']).default('IMMEDIATE'),
  items: z.array(
    z.object({
      productId: z.string().uuid(),
      unitId: z.string().uuid().optional(),
      quantity: z.number().int().positive().default(1),
    })
  ).min(1),
});

router.get('/:id', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const { rows } = await pgPool.query(
    `SELECT t.id, t.transfer_no AS "transferNo", t.status,
            t.vehicle_ref AS "vehicleRef", t.from_site_id AS "fromSiteId",
            fs.code AS "fromSiteCode", fs.name AS "fromSiteName",
            t.to_site_id AS "toSiteId", ts.code AS "toSiteCode",
            ts.name AS "toSiteName", t.manager_note AS "managerNote",
            ti.id AS "transferItemId", ti.product_id AS "productId",
            ti.unit_id AS "unitId", ti.dispatched_qty AS "dispatchedQty",
            ti.received_qty AS "receivedQty", ti.discrepancy_note AS "discrepancyNote",
            p.sku, p.brand, p.model_name AS "modelName",
            p.variant_spec AS "variantSpec", p.is_serialized AS "isSerialized",
            u.imei_primary AS "imeiPrimary", u.imei_secondary AS "imeiSecondary",
            u.serial_number AS "serialNumber"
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
  if (!assertSiteAccess(req.auth!, rows[0].toSiteId)) {
    res.status(403).json({ error: 'Not authorized to receive at destination site' });
    return;
  }

  const { transferItemId: _itemId, productId: _productId, unitId: _unitId,
    dispatchedQty: _dispatchedQty, receivedQty: _receivedQty,
    discrepancyNote: _discrepancyNote, sku: _sku, brand: _brand,
    modelName: _modelName, variantSpec: _variantSpec, isSerialized: _isSerialized,
    imeiPrimary: _imeiPrimary, imeiSecondary: _imeiSecondary, serialNumber: _serialNumber,
    ...transfer } = rows[0];
  const items = rows.map((row) => ({
    transferItemId: row.transferItemId,
    productId: row.productId,
    unitId: row.unitId,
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
  }));
  const stockInTransit =
    transfer.status === 'IN_TRANSIT' || transfer.status === 'DISPATCHED'
      ? items.reduce((sum, item) => sum + Number(item.dispatchedQty || 0), 0)
      : 0;
  res.json({ transfer: { ...transfer, stockInTransit }, items });
});

interface DispatchLineInput {
  companyId: string;
  userId: string;
  transferId: string;
  transferNo: string;
  fromSiteId: string;
  productId: string;
  unitId?: string | null;
  quantity: number;
  insertTransferItem: boolean;
  trackInTransitLedger: boolean;
}

async function dispatchTransferLine(client: import('pg').PoolClient, input: DispatchLineInput): Promise<void> {
  const {
    companyId,
    userId,
    transferId,
    transferNo,
    fromSiteId,
    productId,
    unitId,
    quantity,
    insertTransferItem,
    trackInTransitLedger,
  } = input;

  if (unitId) {
    const uRes = await client.query(
      `SELECT id, status, site_id, needs_correction
       FROM inventory_units
       WHERE id = $1 AND company_id = $2 AND product_id = $3
       FOR UPDATE`,
      [unitId, companyId, productId]
    );
    if (uRes.rowCount === 0) {
      throw Object.assign(new Error('Not found'), { statusCode: 404 });
    }
    const unit = uRes.rows[0] as { id: string; status: UnitStatus; site_id: string | null; needs_correction: boolean };
    if (unit.site_id !== fromSiteId) {
      throw Object.assign(new Error(`Unit is not located at origin site (status=${unit.status})`), { statusCode: 409 });
    }
    if (unit.needs_correction) {
      throw Object.assign(new Error('Unit is quarantined for IMEI/serial correction'), { statusCode: 422 });
    }
    assertStandardAllocatableStatus(unit.status, 'standard stock transfer/allocation');
    assertValidUnitTransition(unit.status, 'IN_TRANSIT');

    await client.query(
      `UPDATE inventory_units SET status = 'IN_TRANSIT', site_id = NULL, location_id = NULL, updated_at = NOW() WHERE id = $1`,
      [unit.id]
    );

    if (insertTransferItem) {
      await client.query(
        `INSERT INTO transfer_items (transfer_id, product_id, unit_id, dispatched_qty)
         VALUES ($1, $2, $3, 1)`,
        [transferId, productId, unit.id]
      );
    }

    await client.query(
      `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, from_site_id, reason, actor_user_id)
       VALUES ($1, $2, $3, 'IN_TRANSIT', $4, $5, $6)`,
      [companyId, unit.id, unit.status, fromSiteId, `Dispatched on transfer ${transferNo}`, userId]
    );

    const priorStatus = unit.status === 'OPEN_BOX' ? 'OPEN_BOX' : 'SEALED';
    await appendMovement(client, {
      companyId,
      siteId: fromSiteId,
      productId,
      movementType: 'TRANSFER_OUT',
      stockStatus: priorStatus,
      deltaQty: -1,
      unitId: unit.id,
      actorUserId: userId,
      referenceType: 'TRANSFER',
      referenceId: transferNo,
    });

    if (trackInTransitLedger) {
      await appendMovement(client, {
        companyId,
        siteId: fromSiteId,
        productId,
        movementType: 'TRANSFER_OUT',
        stockStatus: 'IN_TRANSIT',
        deltaQty: 1,
        unitId: unit.id,
        actorUserId: userId,
        referenceType: 'TRANSFER',
        referenceId: transferNo,
      });
    }
  } else {
    const balRes = await client.query(
      `SELECT COALESCE(running_balance, 0)::int AS bal
       FROM stock_ledger WHERE company_id = $1 AND product_id = $2 AND site_id = $3
       ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
      [companyId, productId, fromSiteId]
    );
    const currentBal = balRes.rows[0]?.bal ?? 0;
    if (currentBal < quantity) {
      throw Object.assign(new Error('Insufficient stock at origin site'), { statusCode: 409 });
    }
    const newBal = currentBal - quantity;
    await client.query(
      `INSERT INTO stock_ledger (
         company_id, product_id, site_id, txn_type, quantity_delta, running_balance,
         reason_code, reference_no, actor_user_id
       ) VALUES ($1, $2, $3, 'TRANSFER_OUT', $4, $5, 'TRANSFER_DISPATCH', $6, $7)`,
      [companyId, productId, fromSiteId, -quantity, newBal, transferNo, userId]
    );
    await appendMovement(client, {
      companyId,
      siteId: fromSiteId,
      productId,
      movementType: 'TRANSFER_OUT',
      stockStatus: 'SEALED',
      deltaQty: -quantity,
      actorUserId: userId,
      referenceType: 'TRANSFER',
      referenceId: transferNo,
    });
    if (trackInTransitLedger) {
      await appendMovement(client, {
        companyId,
        siteId: fromSiteId,
        productId,
        movementType: 'TRANSFER_OUT',
        stockStatus: 'IN_TRANSIT',
        deltaQty: quantity,
        actorUserId: userId,
        referenceType: 'TRANSFER',
        referenceId: transferNo,
      });
    }
    if (insertTransferItem) {
      await client.query(
        `INSERT INTO transfer_items (transfer_id, product_id, dispatched_qty) VALUES ($1, $2, $3)`,
        [transferId, productId, quantity]
      );
    }
  }
}

router.post('/', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const parsed = dispatchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid transfer payload', details: parsed.error.flatten() });
    return;
  }

  const { transferNo, fromSiteId, toSiteId, vehicleRef, mode, items } = parsed.data;
  const { companyId, userId } = req.auth!;

  if (fromSiteId === toSiteId) {
    res.status(400).json({ error: 'Origin and destination sites must differ' });
    return;
  }
  if (!assertSiteAccess(req.auth!, fromSiteId)) {
    res.status(403).json({ error: 'Not authorized to dispatch from origin site' });
    return;
  }

  const lockKeys =
    mode === 'IMMEDIATE'
      ? items.filter((i) => i.unitId).map((i) => `lock:unit:${companyId}:${i.unitId}`).sort()
      : [];

  const executeCreate = async () => {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');

      const siteCheckRes = await client.query<{ id: string }>(
        `SELECT id FROM sites WHERE id = ANY($1::uuid[]) AND company_id = $2 AND is_active = TRUE`,
        [[fromSiteId, toSiteId], companyId]
      );
      if (siteCheckRes.rowCount !== 2) {
        throw Object.assign(new Error('Origin or destination site not found in company scope'), { statusCode: 404 });
      }

      const initialStatus = mode === 'DRAFT' ? 'DRAFT' : 'IN_TRANSIT';
      const trRes = await client.query(
        `INSERT INTO transfers (company_id, transfer_no, from_site_id, to_site_id, vehicle_ref, status, dispatched_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, transfer_no, status, dispatched_at`,
        [companyId, transferNo, fromSiteId, toSiteId, vehicleRef || null, initialStatus, userId]
      );
      const transfer = trRes.rows[0];

      if (mode === 'DRAFT') {
        for (const item of items) {
          const prodRes = await client.query(
            `SELECT id, is_serialized FROM products WHERE id = $1 AND company_id = $2`,
            [item.productId, companyId]
          );
          if (prodRes.rowCount === 0) {
            throw Object.assign(new Error('Product not found in company scope'), { statusCode: 404 });
          }
          if (item.unitId) {
            const uRes = await client.query<{ id: string; status: UnitStatus; site_id: string | null }>(
              `SELECT id, status, site_id FROM inventory_units WHERE id = $1 AND company_id = $2 AND product_id = $3`,
              [item.unitId, companyId, item.productId]
            );
            if (uRes.rowCount === 0) {
              throw Object.assign(new Error('Unit not found in company scope'), { statusCode: 404 });
            }
            if (uRes.rows[0].site_id !== fromSiteId) {
              throw Object.assign(new Error('Unit is not located at origin site'), { statusCode: 409 });
            }
            assertStandardAllocatableStatus(uRes.rows[0].status, 'draft transfer creation');
          }
          await client.query(
            `INSERT INTO transfer_items (transfer_id, product_id, unit_id, dispatched_qty)
             VALUES ($1, $2, $3, $4)`,
            [transfer.id, item.productId, item.unitId || null, item.unitId ? 1 : item.quantity]
          );
        }

        await client.query('COMMIT');
        res.status(201).json({ transfer: { ...transfer, stockInTransit: 0 } });
        return;
      }

      for (const item of items) {
        await dispatchTransferLine(client, {
          companyId,
          userId,
          transferId: transfer.id,
          transferNo,
          fromSiteId,
          productId: item.productId,
          unitId: item.unitId,
          quantity: item.quantity,
          insertTransferItem: true,
          trackInTransitLedger: false,
        });
      }

      await client.query('COMMIT');
      emitTransferUpdated(companyId, {
        transferId: transfer.id,
        transferNo,
        status: transfer.status,
        fromSiteId,
        toSiteId,
      });
      emitStockUpdated(companyId, {
        source: 'transfer_dispatch',
        siteId: fromSiteId,
        referenceNo: transferNo,
      });
      res.status(201).json({ transfer });
    } catch (err: any) {
      await client.query('ROLLBACK');
      res.status(err?.statusCode || 500).json({ error: err?.message || 'Transfer creation failed' });
    } finally {
      client.release();
    }
  };

  if (lockKeys.length > 0) {
    try {
      await withRedisLock(lockKeys[0], 5000, executeCreate);
    } catch (err: any) {
      res.status(err?.statusCode || 409).json({ error: err?.message || 'Concurrent operation conflict' });
    }
  } else {
    await executeCreate();
  }
});

router.post('/:id/dispatch', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
  const transferId = req.params.id;
  const { companyId, userId } = req.auth!;
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');

    const trRes = await client.query<{
      id: string;
      transfer_no: string;
      from_site_id: string;
      to_site_id: string;
      status: string;
    }>(
      `SELECT id, transfer_no, from_site_id, to_site_id, status
       FROM transfers WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [transferId, companyId]
    );
    if (trRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Transfer not found' });
      return;
    }

    const transfer = trRes.rows[0];
    if (!assertSiteAccess(req.auth!, transfer.from_site_id)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized to dispatch from origin site' });
      return;
    }

    if (transfer.status !== 'DRAFT') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Transfer cannot be dispatched from status ${transfer.status}; expected DRAFT` });
      return;
    }

    const tiRes = await client.query<{
      id: string;
      product_id: string;
      unit_id: string | null;
      dispatched_qty: number;
    }>(
      `SELECT id, product_id, unit_id, dispatched_qty
       FROM transfer_items WHERE transfer_id = $1 FOR UPDATE`,
      [transfer.id]
    );

    let stockInTransit = 0;
    for (const line of tiRes.rows) {
      await dispatchTransferLine(client, {
        companyId,
        userId,
        transferId: transfer.id,
        transferNo: transfer.transfer_no,
        fromSiteId: transfer.from_site_id,
        productId: line.product_id,
        unitId: line.unit_id,
        quantity: line.dispatched_qty,
        insertTransferItem: false,
        trackInTransitLedger: true,
      });
      stockInTransit += line.dispatched_qty;
    }

    const updRes = await client.query(
      `UPDATE transfers
       SET status = 'DISPATCHED', dispatched_by = $1, dispatched_at = NOW()
       WHERE id = $2
       RETURNING id, transfer_no AS "transferNo", status, from_site_id AS "fromSiteId", to_site_id AS "toSiteId", dispatched_at AS "dispatchedAt"`,
      [userId, transfer.id]
    );

    await client.query('COMMIT');
    emitTransferUpdated(companyId, {
      transferId: transfer.id,
      transferNo: transfer.transfer_no,
      status: 'DISPATCHED',
      fromSiteId: transfer.from_site_id,
      toSiteId: transfer.to_site_id,
    });
    emitStockUpdated(companyId, {
      source: 'transfer_dispatch',
      siteId: transfer.from_site_id,
      referenceNo: transfer.transfer_no,
    });

    res.json({ transfer: { ...updRes.rows[0], stockInTransit }, stockInTransit });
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
  const transferId = req.params.id;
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

    if (transfer.status === 'DRAFT') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'Cannot receive a DRAFT transfer; dispatch it first' });
      return;
    }

    // Acceptance Gate 6: A transfer cannot be received twice
    if (transfer.status !== 'IN_TRANSIT' && transfer.status !== 'DISPATCHED') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Transfer already closed with status ${transfer.status}` });
      return;
    }

    const tiRes = await client.query(
      `SELECT id, product_id, unit_id, dispatched_qty FROM transfer_items WHERE transfer_id = $1 FOR UPDATE`,
      [transferId]
    );
    const itemMap = new Map(tiRes.rows.map((r) => [r.id, r]));

    let hasShortfall = false;
    for (const incoming of items) {
      const line = itemMap.get(incoming.transferItemId);
      if (!line) {
        throw Object.assign(new Error(`Transfer item ${incoming.transferItemId} not found`), { statusCode: 400 });
      }
      if (incoming.receivedQty > line.dispatched_qty) {
        throw Object.assign(new Error('Received quantity cannot exceed dispatched quantity'), { statusCode: 400 });
      }
      if (incoming.receivedQty < line.dispatched_qty) {
        hasShortfall = true;
      }

      await client.query(
        `UPDATE transfer_items SET received_qty = $1, discrepancy_note = $2 WHERE id = $3`,
        [incoming.receivedQty, incoming.discrepancyNote || null, line.id]
      );

      if (transfer.status === 'DISPATCHED') {
        await appendMovement(client, {
          companyId,
          siteId: transfer.from_site_id,
          productId: line.product_id,
          movementType: 'TRANSFER_IN',
          stockStatus: 'IN_TRANSIT',
          deltaQty: -line.dispatched_qty,
          unitId: line.unit_id ?? null,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
      }

      if (line.unit_id && incoming.receivedQty === 1) {
        await client.query(
          `UPDATE inventory_units SET status = 'SEALED', site_id = $1, updated_at = NOW() WHERE id = $2`,
          [transfer.to_site_id, line.unit_id]
        );
        await client.query(
          `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, to_site_id, reason, actor_user_id)
           VALUES ($1, $2, 'IN_TRANSIT', 'SEALED', $3, $4, $5)`,
          [companyId, line.unit_id, transfer.to_site_id, `Received transfer ${transfer.transfer_no}`, userId]
        );
        await appendMovement(client, {
          companyId,
          siteId: transfer.to_site_id,
          productId: line.product_id,
          movementType: 'TRANSFER_IN',
          stockStatus: 'SEALED',
          deltaQty: 1,
          unitId: line.unit_id,
          actorUserId: userId,
          referenceType: 'TRANSFER',
          referenceId: transfer.transfer_no,
        });
      } else if (!line.unit_id && incoming.receivedQty > 0) {
        const balRes = await client.query(
          `SELECT COALESCE(running_balance, 0)::int AS bal
           FROM stock_ledger WHERE company_id = $1 AND product_id = $2 AND site_id = $3
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          [companyId, line.product_id, transfer.to_site_id]
        );
        const newBal = (balRes.rows[0]?.bal ?? 0) + incoming.receivedQty;
        await client.query(
          `INSERT INTO stock_ledger (
             company_id, product_id, site_id, txn_type, quantity_delta, running_balance,
             reason_code, reference_no, actor_user_id
           ) VALUES ($1, $2, $3, 'TRANSFER_IN', $4, $5, 'TRANSFER_RECEIVE', $6, $7)`,
          [companyId, line.product_id, transfer.to_site_id, incoming.receivedQty, newBal, transfer.transfer_no, userId]
        );
        await appendMovement(client, {
          companyId,
          siteId: transfer.to_site_id,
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

    // Business Rule 5: Shortfall cannot be closed without a manager note
    if (hasShortfall && !managerNote) {
      await client.query('ROLLBACK');
      res.status(422).json({ error: 'Manager note is required when received quantity is less than dispatched quantity' });
      return;
    }

    const finalStatus = hasShortfall ? 'PARTIAL_DISCREPANCY' : 'RECEIVED';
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