import { Router } from 'express';
import type { Response } from 'express';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { requireAuth, requireRoles, assertSiteAccess } from '../../middleware/auth';
import { emitCountEscalated, emitStockUpdated } from '../../realtime/socket';
import {
  approveStockCount,
  createStockCountDraft,
  getStockCountDetail,
  listStockCounts,
  rejectStockCount,
  StockCountError,
  submitStockCount,
} from '../../services/stock-count.service';

const router = Router();

const countLineSchema = z.object({
  productId: z.string().uuid(),
  countedQty: z.number().int().min(0),
  countedIdentifiers: z.array(z.string().trim().min(1).max(80)).optional(),
  scannedIdentifiers: z.array(z.string().trim().min(1).max(80)).optional(),
  scannedIdentifier: z.string().trim().min(1).max(80).optional(),
  adjustmentReason: z
    .enum(['DAMAGED', 'THEFT_SUSPECTED', 'MISCOUNT', 'FOUND', 'WRONG_UNIT_RECEIVED', 'OTHER'])
    .optional(),
  reasonNote: z.string().trim().max(1000).optional(),
});

const createCountSchema = z.object({
  siteId: z.string().uuid(),
  locationId: z.string().uuid(),
  scopeLabel: z.string().trim().min(1).max(160),
  lines: z.array(countLineSchema).min(1),
});

const rejectSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
});

function isUuid(value: unknown): value is string {
  return z.string().uuid().safeParse(value).success;
}

function sendCountError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof StockCountError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  const statusCode = (error as { statusCode?: number; code?: string })?.statusCode;
  if ((error as { code?: string })?.code === '23505') {
    res.status(400).json({ error: 'Duplicate serial or IMEI identifier' });
    return;
  }
  if (statusCode && statusCode >= 400 && statusCode < 600) {
    res.status(statusCode).json({ error: error instanceof Error ? error.message : fallback });
    return;
  }
  console.error(`[Stock count] ${fallback}`, error);
  res.status(500).json({ error: fallback });
}

router.get(
  '/sites',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'),
  async (req, res) => {
    const auth = req.auth!;
    const { rows } = await pgPool.query(
      `SELECT id, code, name, site_type AS "siteType"
       FROM sites
       WHERE company_id = $1 AND is_active = TRUE
         AND ($3::boolean OR id = ANY($2::uuid[]))
       ORDER BY site_type, code`,
      [auth.companyId, auth.assignedSiteIds, auth.role === 'ADMINISTRATOR'],
    );
    res.json({ items: rows });
  },
);

router.get(
  '/',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'),
  async (req, res) => {
    const status = z
      .enum(['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'])
      .optional()
      .safeParse(req.query.status);
    if (!status.success) {
      res.status(400).json({ error: 'Invalid status filter' });
      return;
    }
    try {
      res.json({ items: await listStockCounts(req.auth!, { status: status.data }) });
    } catch (error) {
      sendCountError(res, error, 'Count list failed');
    }
  },
);

router.get(
  '/:id',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'),
  async (req, res) => {
    if (!isUuid(req.params.id)) {
      res.status(400).json({ error: 'Count ID must be a UUID' });
      return;
    }
    try {
      res.json(await getStockCountDetail(req.auth!, req.params.id));
    } catch (error) {
      sendCountError(res, error, 'Count lookup failed');
    }
  },
);

router.post(
  '/',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'),
  async (req, res) => {
    const parsed = createCountSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid count payload', details: parsed.error.flatten() });
      return;
    }

    if (!assertSiteAccess(req.auth!, parsed.data.siteId)) {
      res.status(403).json({ error: 'Not authorized for this site' });
      return;
    }

    try {
      const result = await createStockCountDraft(
        req.auth!,
        {
          ...parsed.data,
          lines: parsed.data.lines.map((line) => ({
            productId: line.productId,
            countedQty: line.countedQty,
            countedIdentifiers:
              line.countedIdentifiers ??
              line.scannedIdentifiers ??
              (line.scannedIdentifier ? [line.scannedIdentifier] : []),
            adjustmentReason: line.adjustmentReason,
            reasonNote: line.reasonNote,
          })),
        },
      );
      res.status(201).json(result);
    } catch (error) {
      sendCountError(res, error, 'Count draft creation failed');
    }
  },
);

router.post(
  '/:id/submit',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'),
  async (req, res) => {
    if (!isUuid(req.params.id)) {
      res.status(400).json({ error: 'Count ID must be a UUID' });
      return;
    }

    try {
      const result = await submitStockCount(req.auth!, req.params.id);
      if (result.status === 'PENDING_APPROVAL' && result.siteId) {
        emitCountEscalated(req.auth!.companyId, {
          countId: result.countId,
          siteId: result.siteId,
          scopeLabel: result.scopeLabel,
          status: 'PENDING_APPROVAL',
          requiresEscalation: result.requiresEscalation,
        });
      }
      res.json(result);
    } catch (error) {
      sendCountError(res, error, 'Count submission failed');
    }
  },
);

router.post(
  '/:id/approve',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'),
  async (req, res) => {
    if (!isUuid(req.params.id)) {
      res.status(400).json({ error: 'Count ID must be a UUID' });
      return;
    }

    try {
      const result = await approveStockCount(req.auth!, req.params.id);
      if (result.adjustedItems > 0) {
        emitStockUpdated(req.auth!.companyId, {
          source: 'count_approve',
          siteId: result.siteId,
          referenceNo: result.countId,
        });
      }
      emitCountEscalated(req.auth!.companyId, {
        countId: result.countId,
        siteId: result.siteId,
        scopeLabel: result.scopeLabel,
        status: 'APPROVED',
        requiresEscalation: result.requiresEscalation,
      });
      res.json(result);
    } catch (error) {
      sendCountError(res, error, 'Count approval failed');
    }
  },
);

router.post(
  '/:id/reject',
  requireAuth,
  requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'),
  async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id);
    const parsed = rejectSchema.safeParse(req.body);
    if (!id.success || !parsed.success) {
      res.status(400).json({
        error: 'Invalid count rejection payload',
        details: parsed.success ? undefined : parsed.error.flatten(),
      });
      return;
    }

    try {
      const result = await rejectStockCount(req.auth!, id.data, parsed.data.reason);
      emitCountEscalated(req.auth!.companyId, {
        countId: result.countId,
        siteId: result.siteId,
        scopeLabel: result.scopeLabel,
        status: 'REJECTED',
        requiresEscalation: false,
      });
      res.json(result);
    } catch (error) {
      sendCountError(res, error, 'Count rejection failed');
    }
  },
);

export default router;
