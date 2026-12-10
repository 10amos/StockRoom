import { Router } from 'express';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { assertSiteAccess, requireAuth, requireRoles } from '../../middleware/auth';
import { emitStockUpdated } from '../../realtime/socket';
import {
  appendMovement,
  deriveStockOnHand,
  listMovements,
  MovementType,
  reconcileStockWithLedger,
  StockStatus,
} from '../../services/movement-ledger.service';

const router = Router();

const MOVEMENT_TYPES = [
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
  'REVERSAL',
] as const satisfies readonly MovementType[];

const STOCK_STATUSES = [
  'SEALED',
  'DEMO',
  'OPEN_BOX',
  'IN_TRANSIT',
  'FAULTY',
  'AT_SERVICE_CENTRE',
] as const satisfies readonly StockStatus[];

const createMovementSchema = z
  .object({
    siteId: z.string().uuid(),
    locationId: z.string().uuid().nullable().optional(),
    itemVariantId: z.string().uuid().optional(),
    productId: z.string().uuid().optional(),
    movementType: z.enum(MOVEMENT_TYPES),
    stockStatus: z.enum(STOCK_STATUSES).default('SEALED'),
    deltaQty: z.number().int().refine((v) => v !== 0, {
      message: 'deltaQty must be a non-zero integer',
    }),
    unitId: z.string().uuid().nullable().optional(),
    referenceType: z.string().trim().max(48).nullable().optional(),
    referenceId: z.string().trim().max(100).nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
  })
  .refine((data) => Boolean(data.itemVariantId || data.productId), {
    message: 'Either itemVariantId or productId must be provided',
  })
  .refine((data) => !(data.itemVariantId && data.productId), {
    message: 'Provide either itemVariantId or productId, not both',
  })
  .refine((data) => data.movementType !== 'RECEIPT' || data.deltaQty > 0, {
    message: 'Receipt quantity must be positive',
  })
  .refine((data) => data.movementType !== 'RECEIPT' || Boolean(data.referenceId?.trim()), {
    message: 'Receipt referenceId is required',
  });

const listMovementsQuerySchema = z.object({
  siteId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),
  itemVariantId: z.string().uuid().optional(),
  productId: z.string().uuid().optional(),
  unitId: z.string().uuid().optional(),
  movementType: z.enum(MOVEMENT_TYPES).optional(),
  actorUserId: z.string().uuid().optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const stockOnHandQuerySchema = z.object({
  siteId: z.string().uuid().optional(),
  locationId: z.string().uuid().optional(),
  itemVariantId: z.string().uuid().optional(),
  productId: z.string().uuid().optional(),
  stockStatus: z.enum(STOCK_STATUSES).optional(),
  includeReconciliation: z.enum(['true', 'false']).optional(),
});

function hasCompanyWideSiteAccess(role: string): boolean {
  return role === 'ADMINISTRATOR' || role === 'CENTRAL_STORE';
}

router.post(
  '/movements',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF', 'SERVICE_RETURNS'),
  async (req, res) => {
    const parsed = createMovementSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid movement payload', details: parsed.error.flatten() });
      return;
    }

    const { companyId, userId } = req.auth!;
    if (!assertSiteAccess(req.auth!, parsed.data.siteId)) {
      res.status(403).json({ error: 'Not authorized for this site' });
      return;
    }

    try {
      {
        const product = await pgPool.query<{ isSerialized: boolean }>(
          `SELECT p.is_serialized AS "isSerialized"
           FROM products p
           WHERE p.company_id = $1
             AND (
               ($2::uuid IS NOT NULL AND p.id = $2)
               OR ($2::uuid IS NULL AND EXISTS (
                 SELECT 1
                 FROM item_variants iv
                 WHERE iv.id = $3 AND iv.product_id = p.id AND iv.company_id = $1
               ))
             )
           LIMIT 1`,
          [companyId, parsed.data.productId ?? null, parsed.data.itemVariantId ?? null],
        );
        if (!product.rows[0]) {
          res.status(404).json({ error: 'Product not found' });
          return;
        }
        if (product.rows[0].isSerialized || parsed.data.unitId) {
          res.status(400).json({
            error: 'Serialized stock movements must use the unit lifecycle, transfer, receipt, or count workflow',
          });
          return;
        }
      }

      const result = await appendMovement(pgPool, {
        companyId,
        siteId: parsed.data.siteId,
        locationId: parsed.data.locationId ?? null,
        itemVariantId: parsed.data.itemVariantId,
        productId: parsed.data.productId,
        movementType: parsed.data.movementType,
        stockStatus: parsed.data.stockStatus,
        deltaQty: parsed.data.deltaQty,
        unitId: parsed.data.unitId ?? null,
        actorUserId: userId,
        referenceType: parsed.data.referenceType ?? null,
        referenceId: parsed.data.referenceId ?? null,
        notes: parsed.data.notes ?? null,
      });

      emitStockUpdated(companyId, {
        source: 'ledger_movement',
        productId: result.movement.productId ?? undefined,
        siteId: result.movement.siteId,
        quantityDelta: result.movement.deltaQty,
        referenceNo: result.movement.referenceId ?? undefined,
      });
      res.status(201).json(result);
    } catch (err: unknown) {
      const statusCode =
        typeof err === 'object' && err !== null && 'statusCode' in err
          ? Number((err as { statusCode?: number }).statusCode)
          : 500;
      const message = err instanceof Error ? err.message : 'Failed to record movement';
      res.status(statusCode || 500).json({ error: message });
    }
  },
);

router.get('/movements', requireAuth, async (req, res) => {
  const parsed = listMovementsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.flatten() });
    return;
  }

  const { companyId, role, assignedSiteIds } = req.auth!;
  const { siteId } = parsed.data;

  if (siteId && !hasCompanyWideSiteAccess(role) && !assertSiteAccess(req.auth!, siteId)) {
    res.status(403).json({ error: 'Not authorized for this site' });
    return;
  }

  try {
    const result = await listMovements(companyId, {
      ...parsed.data,
      allowedSiteIds: !siteId && !hasCompanyWideSiteAccess(role) ? assignedSiteIds : undefined,
    });
    res.json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to fetch movements';
    res.status(500).json({ error: message });
  }
});

router.get('/stock-on-hand', requireAuth, async (req, res) => {
  const parsed = stockOnHandQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query parameters', details: parsed.error.flatten() });
    return;
  }

  const { companyId, role, assignedSiteIds } = req.auth!;
  const { siteId, includeReconciliation } = parsed.data;

  if (siteId && !hasCompanyWideSiteAccess(role) && !assertSiteAccess(req.auth!, siteId)) {
    res.status(403).json({ error: 'Not authorized for this site' });
    return;
  }

  if (includeReconciliation === 'true' && !siteId && !hasCompanyWideSiteAccess(role)) {
    res.status(403).json({ error: 'Select an authorized site for reconciliation' });
    return;
  }

  try {
    const items = await deriveStockOnHand(companyId, {
      siteId,
      allowedSiteIds: !siteId && !hasCompanyWideSiteAccess(role) ? assignedSiteIds : undefined,
      locationId: parsed.data.locationId,
      itemVariantId: parsed.data.itemVariantId,
      productId: parsed.data.productId,
      stockStatus: parsed.data.stockStatus,
    });

    const reconciliation =
      includeReconciliation === 'true'
        ? await reconcileStockWithLedger(companyId, siteId)
        : undefined;

    res.json({ items, reconciliation });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to derive stock on hand';
    res.status(500).json({ error: message });
  }
});

// Explicit append-only enforcement at HTTP layer
const rejectMutation = (_req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }) => {
  res.status(405).json({
    error: 'Stock movement ledger is append-only; updates and deletes are forbidden. Append a compensating movement instead.',
  });
};

router.put('/movements', requireAuth, rejectMutation);
router.patch('/movements', requireAuth, rejectMutation);
router.delete('/movements', requireAuth, rejectMutation);
router.put('/movements/:id', requireAuth, rejectMutation);
router.patch('/movements/:id', requireAuth, rejectMutation);
router.delete('/movements/:id', requireAuth, rejectMutation);

export default router;
