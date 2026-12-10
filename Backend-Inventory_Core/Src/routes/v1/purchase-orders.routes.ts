import { Router } from 'express';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { requireAuth, requireRoles, assertSiteAccess } from '../../middleware/auth';
import { emitStockUpdated } from '../../realtime/socket';
import {
  PurchaseOrderReceiptError,
  receivePurchaseOrder,
} from '../../services/purchase-order-receiving.service';

const router = Router();

const unitSchema = z
  .object({
    imeiPrimary: z.string().trim().min(1).max(32).optional(),
    imeiSecondary: z.string().trim().min(1).max(32).optional(),
    serialNumber: z.string().trim().min(1).max(80).optional(),
  })
  .refine(
    (unit) => Boolean(unit.imeiPrimary || unit.imeiSecondary || unit.serialNumber),
    'Each unit must have an IMEI or serial number',
  );

const receiveSchema = z.object({
  locationId: z.string().uuid().optional(),
  notes: z.string().trim().max(1000).optional(),
  lines: z
    .array(
      z.object({
        poLineId: z.string().uuid(),
        quantity: z.number().int().positive().optional(),
        units: z.array(unitSchema).optional(),
      }),
    )
    .min(1),
});

router.get(
  '/:id',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE'),
  async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json({ error: 'Invalid purchase order ID' });
      return;
    }

    try {
      const { rows } = await pgPool.query(
        `SELECT po.id, po.po_number AS "poNumber", po.supplier_name AS "supplierName",
                po.status, po.site_id AS "siteId", s.code AS "siteCode", s.name AS "siteName"
         FROM purchase_orders po
         JOIN sites s ON s.id = po.site_id AND s.company_id = po.company_id
         WHERE po.id = $1 AND po.company_id = $2`,
        [id.data, req.auth!.companyId],
      );
      if (!rows.length) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (!assertSiteAccess(req.auth!, rows[0].siteId)) {
        res.status(403).json({ error: 'Not authorized for purchase order site' });
        return;
      }

      const lines = await pgPool.query(
        `SELECT pol.id, pol.product_id AS "productId", p.sku,
                p.brand, p.model_name AS "modelName", p.variant_spec AS "variantSpec",
                p.is_serialized AS "isSerialized", pol.ordered_qty AS "orderedQuantity",
                pol.received_qty AS "receivedQuantity"
         FROM po_lines pol
         JOIN purchase_orders po ON po.id = pol.po_id AND po.company_id = $2
         JOIN products p ON p.id = pol.product_id AND p.company_id = po.company_id
         WHERE pol.po_id = $1
         ORDER BY p.brand, p.model_name, pol.id`,
        [id.data, req.auth!.companyId],
      );
      res.json({ purchaseOrder: { ...rows[0], lines: lines.rows } });
    } catch (error) {
      console.error('[Purchase order] Failed to load order', error);
      res.status(500).json({ error: 'Unable to load purchase order' });
    }
  },
);

router.post(
  '/:id/receive',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE'),
  async (req, res) => {
    const idResult = z.string().uuid().safeParse(req.params.id);
    const bodyResult = receiveSchema.safeParse(req.body);
    if (!idResult.success || !bodyResult.success) {
      res.status(400).json({
        error: 'Invalid purchase order receipt payload',
        details: bodyResult.success ? undefined : bodyResult.error.flatten(),
      });
      return;
    }

    try {
      const { rows } = await pgPool.query<{ site_id: string; po_number: string }>(
        `SELECT site_id, po_number
         FROM purchase_orders
         WHERE id = $1 AND company_id = $2`,
        [idResult.data, req.auth!.companyId],
      );
      if (rows.length === 0) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (!assertSiteAccess(req.auth!, rows[0].site_id)) {
        res.status(403).json({ error: 'Not authorized for purchase order site' });
        return;
      }

      const result = await receivePurchaseOrder({
        purchaseOrderId: idResult.data,
        companyId: req.auth!.companyId,
        userId: req.auth!.userId,
        ...bodyResult.data,
      });

      emitStockUpdated(req.auth!.companyId, {
        source: 'receipt',
        siteId: rows[0].site_id,
        quantityDelta: result.lines.reduce((sum, line) => sum + line.receivedQuantity, 0),
        referenceNo: rows[0]?.po_number,
      });
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof PurchaseOrderReceiptError) {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      console.error('[Purchase order receipt] Failed to receive order', error);
      res.status(500).json({ error: 'Purchase order receipt failed' });
    }
  },
);

export default router;
