import { Router } from 'express';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { requireAuth, requireRoles, assertSiteAccess } from '../../middleware/auth';
import { isValidImei15 } from '../../utils/imei';
import { emitStockUpdated } from '../../realtime/socket';
import { appendMovement } from '../../services/movement-ledger.service';

const router = Router();

const unitInputSchema = z.object({
  imeiPrimary: z.string().trim().min(1).optional(),
  imeiSecondary: z.string().trim().min(1).optional(),
  serialNumber: z.string().trim().min(1).optional(),
});

const receiptSchema = z.object({
  poId: z.string().uuid(),
  productId: z.string().uuid(),
  quantity: z.number().int().positive(),
  units: z.array(unitInputSchema).optional(),
  distributorList: z.array(z.string().trim()).optional(),
});

router.get('/purchase-orders', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE'), async (req, res) => {
  const auth = req.auth!;
  const { rows } = await pgPool.query(
    `SELECT po.id, po.po_number AS "poNumber",
            po.supplier_name AS "supplierName", po.status,
            po.site_id AS "siteId", s.code AS "siteCode", s.name AS "siteName",
            COALESCE(
              json_agg(
                json_build_object(
                  'productId', p.id,
                  'sku', p.sku,
                  'brand', p.brand,
                  'modelName', p.model_name,
                  'variantSpec', p.variant_spec,
                  'category', p.category,
                  'isSerialized', p.is_serialized,
                  'orderedQty', pol.ordered_qty,
                  'receivedQty', pol.received_qty
                ) ORDER BY p.brand, p.model_name
              ) FILTER (WHERE pol.id IS NOT NULL),
              '[]'::json
            ) AS lines
     FROM purchase_orders po
     JOIN sites s ON s.id = po.site_id
     LEFT JOIN po_lines pol ON pol.po_id = po.id
     LEFT JOIN products p ON p.id = pol.product_id
     WHERE po.company_id = $1
       AND po.status IN ('OPEN', 'PARTIAL', 'PARTIALLY_RECEIVED')
       AND ($3::boolean OR po.site_id = ANY($2::uuid[]))
     GROUP BY po.id, s.id
     ORDER BY po.created_at DESC, po.po_number`,
    [auth.companyId, auth.assignedSiteIds, auth.role === 'ADMINISTRATOR']
  );
  res.json({ items: rows });
});

router.post('/', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE'), async (req, res) => {
  const parsed = receiptSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid receipt payload', details: parsed.error.flatten() });
    return;
  }

  const { poId, productId, quantity, units = [], distributorList } = parsed.data;
  const { companyId, userId } = req.auth!;

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');

    const poRes = await client.query(
      `SELECT po.id, po.site_id, po.po_number, pol.id AS line_id, pol.ordered_qty, pol.received_qty,
              p.is_serialized, p.category
       FROM purchase_orders po
       JOIN po_lines pol ON pol.po_id = po.id
       JOIN products p ON p.id = pol.product_id
       WHERE po.id = $1 AND po.company_id = $2 AND pol.product_id = $3
       FOR UPDATE OF pol`,
      [poId, companyId, productId]
    );

    if (poRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const line = poRes.rows[0];
    if (!assertSiteAccess(req.auth!, line.site_id)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized for destination site' });
      return;
    }

    // R16: Receiving more than ordered is strictly refused
    if (line.received_qty + quantity > line.ordered_qty) {
      await client.query('ROLLBACK');
      res.status(422).json({
        error: 'Received quantity exceeds Purchase Order ordered quantity',
        orderedQty: line.ordered_qty,
        alreadyReceivedQty: line.received_qty,
        attemptedQty: quantity,
      });
      return;
    }

    if (line.is_serialized && units.length !== quantity) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Serialized receipt requires exact unit serial/IMEI entries matching quantity' });
      return;
    }
    if (!line.is_serialized && units.length > 0) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Quantity-tracked products cannot include serialized units' });
      return;
    }
    const locationResult = await client.query<{ id: string }>(
      `SELECT id FROM locations WHERE company_id = $1 AND site_id = $2
       AND is_active = TRUE AND is_default = TRUE ORDER BY id LIMIT 1`,
      [companyId, line.site_id],
    );
    if (!locationResult.rows[0]) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'Site has no active default location' });
      return;
    }
    const locationId = locationResult.rows[0].id;

    // Current running balance at site
    const balRes = await client.query(
      `SELECT COALESCE(running_balance, 0)::int AS bal
       FROM stock_ledger WHERE company_id = $1 AND product_id = $2 AND site_id = $3
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [companyId, productId, line.site_id]
    );
    let runningBalance = balRes.rows[0]?.bal ?? 0;

    const createdUnits = [];
    for (const u of units) {
      const primaryId = u.imeiPrimary || u.serialNumber;
      if (!primaryId) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Each serialized unit must provide imeiPrimary or serialNumber' });
        return;
      }

      // Business Rule 3: 15-digit IMEI check-digit test; hold failed numbers for correction
      let needsCorrection = false;
      let correctionReason: string | null = null;
      if (line.category === 'MOBILE' || u.imeiPrimary) {
        if (!u.imeiPrimary || !isValidImei15(u.imeiPrimary)) {
          needsCorrection = true;
          correctionReason = 'IMEI failed 15-digit check-digit validation';
        }
      }

      const insUnit = await client.query(
        `INSERT INTO inventory_units (
           company_id, product_id, site_id, imei_primary, imei_secondary, serial_number,
           status, needs_correction, correction_reason, original_purchase_date, location_id
         ) VALUES ($1, $2, $3, $4, $5, $6, 'SEALED', $7, $8, CURRENT_DATE, $9)
         RETURNING id, imei_primary, imei_secondary, serial_number, status, needs_correction`,
        [
          companyId,
          productId,
          line.site_id,
          u.imeiPrimary || null,
          u.imeiSecondary || null,
          u.serialNumber || null,
          needsCorrection,
          correctionReason,
          locationId,
        ]
      );
      const created = insUnit.rows[0];
      createdUnits.push(created);

      runningBalance += 1;
      await client.query(
        `INSERT INTO stock_ledger (
           company_id, product_id, site_id, unit_id, txn_type, quantity_delta, running_balance,
           reason_code, reference_no, actor_user_id
         ) VALUES ($1, $2, $3, $4, 'RECEIPT', 1, $5, 'PO_RECEIPT', $6, $7)`,
        [companyId, productId, line.site_id, created.id, runningBalance, line.po_number, userId]
      );

      await appendMovement(client, {
        companyId,
        siteId: line.site_id,
        locationId,
        productId,
        movementType: 'RECEIPT',
        stockStatus: 'SEALED',
        deltaQty: 1,
        unitId: created.id,
        actorUserId: userId,
        referenceType: 'PO_RECEIPT',
        referenceId: line.po_number,
      });

      await client.query(
        `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, to_site_id, reason, actor_user_id)
         VALUES ($1, $2, NULL, 'SEALED', $3, $4, $5)`,
        [companyId, created.id, line.site_id, `Received against PO ${line.po_number}`, userId]
      );
    }

    if (!line.is_serialized) {
      runningBalance += quantity;
      await client.query(
        `INSERT INTO stock_ledger (
           company_id, product_id, site_id, txn_type, quantity_delta, running_balance,
           reason_code, reference_no, actor_user_id
         ) VALUES ($1, $2, $3, 'RECEIPT', $4, $5, 'PO_RECEIPT', $6, $7)`,
        [companyId, productId, line.site_id, quantity, runningBalance, line.po_number, userId]
      );

      await appendMovement(client, {
        companyId,
        siteId: line.site_id,
        productId,
        movementType: 'RECEIPT',
        stockStatus: 'SEALED',
        deltaQty: quantity,
        actorUserId: userId,
        referenceType: 'PO_RECEIPT',
        referenceId: line.po_number,
      });
    }

    const newReceived = line.received_qty + quantity;
    await client.query('UPDATE po_lines SET received_qty = $1 WHERE id = $2', [newReceived, line.line_id]);
    await client.query(
      `UPDATE purchase_orders SET status = CASE WHEN $1 = $2 THEN 'CLOSED' ELSE 'PARTIAL' END WHERE id = $3`,
      [newReceived, line.ordered_qty, poId]
    );

    await client.query('COMMIT');

    emitStockUpdated(companyId, {
      source: 'receipt',
      productId,
      siteId: line.site_id,
      quantityDelta: quantity,
      referenceNo: line.po_number,
    });

    // Optional R29 distributor list reconciliation
    let reconciliation = undefined;
    if (distributorList && distributorList.length > 0) {
      const scannedSet = new Set(
        units.map((u) => (u.imeiPrimary || u.serialNumber || '').trim()).filter(Boolean)
      );
      const distSet = new Set(distributorList.map((s) => s.trim()).filter(Boolean));
      const missingFromScan = [...distSet].filter((id) => !scannedSet.has(id));
      const extraInScan = [...scannedSet].filter((id) => !distSet.has(id));
      reconciliation = { missingFromScan, extraInScan };
    }

    res.status(201).json({
      poId,
      receivedQty: quantity,
      totalReceivedQty: newReceived,
      units: createdUnits,
      reconciliation,
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Duplicate serial or IMEI detected; unit already exists in system' });
      return;
    }
    res.status(500).json({ error: err?.message || 'Receipt processing failed' });
  } finally {
    client.release();
  }
});

export default router;