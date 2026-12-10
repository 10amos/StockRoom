import { Router } from 'express';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { requireAuth, requireRoles, assertSiteAccess } from '../../middleware/auth';
import { withRedisLock } from '../../utils/lock';
import { emitUnitStatusChanged } from '../../realtime/socket';
import { appendMovement, StockStatus } from '../../services/movement-ledger.service';

const router = Router();

router.get('/service-centre', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'SERVICE_RETURNS', 'STORE_MANAGER'), async (req, res) => {
  const auth = req.auth!;
  const { rows } = await pgPool.query(
    `SELECT u.id AS "unitId", u.product_id AS "productId",
            u.imei_primary AS "imeiPrimary", u.imei_secondary AS "imeiSecondary",
            u.serial_number AS "serialNumber", p.sku, p.brand,
            p.model_name AS "modelName", p.variant_spec AS "variantSpec",
            source.code AS "siteCode", source.name AS "siteName",
            service.metadata->>'serviceCentreName' AS "serviceCentreName",
            service.metadata->>'jobSheetNumber' AS "jobSheetNumber",
            service.started_at AS "serviceSince",
            FLOOR(EXTRACT(EPOCH FROM (NOW() - service.started_at)) / 86400)::int AS "daysOutstanding"
     FROM inventory_units u
     JOIN products p ON p.id = u.product_id AND p.company_id = u.company_id
     JOIN LATERAL (
       SELECT h.from_site_id, h.metadata, h.created_at AS started_at
       FROM unit_history h
       WHERE h.unit_id = u.id AND h.company_id = u.company_id
         AND h.to_status = 'AT_SERVICE_CENTRE'
       ORDER BY h.created_at DESC
       LIMIT 1
     ) service ON TRUE
     LEFT JOIN sites source ON source.id = service.from_site_id AND source.company_id = u.company_id
     WHERE u.company_id = $1 AND u.status = 'AT_SERVICE_CENTRE'
       AND ($3::boolean OR service.from_site_id = ANY($2::uuid[]))
     ORDER BY service.started_at ASC`,
    [auth.companyId, auth.assignedSiteIds, auth.role === 'ADMINISTRATOR']
  );
  const configuredThreshold = Number.parseInt(process.env.SERVICE_CENTRE_TURNAROUND_DAYS || '14', 10);
  const turnaroundThresholdDays =
    Number.isFinite(configuredThreshold) && configuredThreshold > 0
      ? configuredThreshold
      : 14;
  res.json({ items: rows, turnaroundThresholdDays });
});

router.post('/:id/mark-faulty', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'SERVICE_RETURNS'), async (req, res) => {
  const { companyId, userId } = req.auth!;
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const unitRes = await client.query(
      `SELECT id, product_id, site_id, location_id, status FROM inventory_units
       WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [req.params.id, companyId]
    );
    if (unitRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const unit = unitRes.rows[0];
    if (!unit.site_id || !assertSiteAccess(req.auth!, unit.site_id)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized for unit site' });
      return;
    }
    if (!['AVAILABLE', 'SEALED', 'OPEN_BOX', 'DEMO'].includes(unit.status)) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Only AVAILABLE, SEALED, OPEN_BOX, or DEMO units can be marked FAULTY (current=${unit.status})` });
      return;
    }

    await client.query(
      `UPDATE inventory_units SET status = 'FAULTY', updated_at = NOW() WHERE id = $1`,
      [unit.id]
    );
    await client.query(
      `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, from_site_id, to_site_id, reason, actor_user_id)
       VALUES ($1, $2, $3, 'FAULTY', $4, $4, $5, $6)`,
      [companyId, unit.id, unit.status, unit.site_id, 'Marked faulty for service assessment', userId]
    );
    await appendMovement(client, {
      companyId,
      siteId: unit.site_id,
      locationId: unit.location_id,
      productId: unit.product_id,
      movementType: 'FAULTY_MARK',
      stockStatus: unit.status === 'AVAILABLE' ? 'SEALED' : unit.status as StockStatus,
      deltaQty: -1,
      unitId: unit.id,
      actorUserId: userId,
      referenceType: 'UNIT_LIFECYCLE',
      referenceId: unit.id,
      notes: 'Marked faulty for service assessment',
    });
    await appendMovement(client, {
      companyId,
      siteId: unit.site_id,
      locationId: unit.location_id,
      productId: unit.product_id,
      movementType: 'FAULTY_MARK',
      stockStatus: 'FAULTY',
      deltaQty: 1,
      unitId: unit.id,
      actorUserId: userId,
      referenceType: 'UNIT_LIFECYCLE',
      referenceId: unit.id,
      notes: 'Marked faulty for service assessment',
    });
    await client.query('COMMIT');
    emitUnitStatusChanged(companyId, {
      unitId: unit.id,
      status: 'FAULTY',
      previousStatus: unit.status,
      siteId: unit.site_id,
    });
    res.json({ unitId: unit.id, status: 'FAULTY' });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Failed to mark unit faulty' });
  } finally {
    client.release();
  }
});

router.post('/:id/send-to-service-centre', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'SERVICE_RETURNS'), async (req, res) => {
  const schema = z.object({
    serviceCentreName: z.string().trim().min(2),
    jobSheetNumber: z.string().trim().min(1),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Service centre name and job sheet / RMA number are required' });
    return;
  }

  const { companyId, userId } = req.auth!;
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const unitRes = await client.query(
      `SELECT id, product_id, site_id, location_id, status FROM inventory_units
       WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [req.params.id, companyId]
    );
    if (unitRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const unit = unitRes.rows[0];
    if (!unit.site_id || !assertSiteAccess(req.auth!, unit.site_id)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized for unit site' });
      return;
    }
    if (unit.status !== 'FAULTY') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Only FAULTY units can be dispatched to a service centre (current=${unit.status})` });
      return;
    }

    await client.query(
      `UPDATE inventory_units SET status = 'AT_SERVICE_CENTRE', site_id = NULL, location_id = NULL, updated_at = NOW()
       WHERE id = $1`,
      [unit.id]
    );
    await client.query(
      `INSERT INTO unit_history (
         company_id, unit_id, from_status, to_status, from_site_id, reason, metadata, actor_user_id
       ) VALUES ($1, $2, 'FAULTY', 'AT_SERVICE_CENTRE', $3, $4, $5::jsonb, $6)`,
      [
        companyId,
        unit.id,
        unit.site_id,
        `Sent to service centre ${parsed.data.serviceCentreName}`,
        JSON.stringify({
          serviceCentreName: parsed.data.serviceCentreName,
          jobSheetNumber: parsed.data.jobSheetNumber,
          locationId: unit.location_id,
        }),
        userId,
      ]
    );
    await appendMovement(client, {
      companyId,
      siteId: unit.site_id,
      locationId: unit.location_id,
      productId: unit.product_id,
      movementType: 'SERVICE_OUT',
      stockStatus: 'FAULTY',
      deltaQty: -1,
      unitId: unit.id,
      actorUserId: userId,
      referenceType: 'SERVICE_CENTRE',
      referenceId: parsed.data.jobSheetNumber || unit.id,
      notes: `Sent to service centre ${parsed.data.serviceCentreName}`,
    });
    await client.query('COMMIT');
    emitUnitStatusChanged(companyId, {
      unitId: unit.id,
      status: 'AT_SERVICE_CENTRE',
      previousStatus: 'FAULTY',
      siteId: unit.site_id,
    });
    res.json({ unitId: unit.id, status: 'AT_SERVICE_CENTRE' });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Service centre dispatch failed' });
  } finally {
    client.release();
  }
});

router.post('/:id/return-from-service', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'SERVICE_RETURNS'), async (req, res) => {
  const parsed = z.object({
    locationId: z.string().uuid(),
    outcome: z.enum(['REPAIRED', 'STILL_FAULTY']),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'A destination location and service outcome are required' });
    return;
  }
  const { companyId, userId } = req.auth!;
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, product_id, status FROM inventory_units
       WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [req.params.id, companyId],
    );
    if (!result.rows[0]) throw Object.assign(new Error('Unit not found'), { statusCode: 404 });
    const unit = result.rows[0];
    if (unit.status !== 'AT_SERVICE_CENTRE') {
      throw Object.assign(new Error('Only units at a service centre can be returned'), { statusCode: 409 });
    }
    const service = await client.query<{ from_site_id: string }>(
      `SELECT from_site_id FROM unit_history
       WHERE company_id = $1 AND unit_id = $2 AND to_status = 'AT_SERVICE_CENTRE'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [companyId, unit.id],
    );
    const siteId = service.rows[0]?.from_site_id;
    if (!siteId) throw Object.assign(new Error('Original service site not found'), { statusCode: 409 });
    if (!assertSiteAccess(req.auth!, siteId)) {
      throw Object.assign(new Error('Not authorized for the original site'), { statusCode: 403 });
    }
    const location = await client.query(
      `SELECT id FROM locations
       WHERE id = $1 AND company_id = $2 AND site_id = $3 AND is_active = TRUE`,
      [parsed.data.locationId, companyId, siteId],
    );
    if (!location.rowCount) throw Object.assign(new Error('Invalid return location'), { statusCode: 400 });
    const status = parsed.data.outcome === 'REPAIRED' ? 'AVAILABLE' : 'FAULTY';
    await client.query(
      `UPDATE inventory_units SET status = $1, site_id = $2, location_id = $3, updated_at = NOW()
       WHERE id = $4 AND company_id = $5`,
      [status, siteId, parsed.data.locationId, unit.id, companyId],
    );
    await client.query(
      `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, to_site_id, reason, actor_user_id)
       VALUES ($1, $2, 'AT_SERVICE_CENTRE', $3, $4, $5, $6)`,
      [companyId, unit.id, status, siteId, `Returned from service: ${parsed.data.outcome}`, userId],
    );
    await appendMovement(client, {
      companyId, siteId, locationId: parsed.data.locationId, productId: unit.product_id,
      movementType: 'REVERSAL', stockStatus: status === 'AVAILABLE' ? 'SEALED' : 'FAULTY',
      deltaQty: 1, unitId: unit.id, actorUserId: userId,
      referenceType: 'SERVICE_CENTRE', referenceId: unit.id,
      notes: `Returned from service: ${parsed.data.outcome}`,
    });
    await client.query('COMMIT');
    emitUnitStatusChanged(companyId, { unitId: unit.id, previousStatus: 'AT_SERVICE_CENTRE', status, siteId });
    res.json({ unitId: unit.id, status, siteId, locationId: parsed.data.locationId });
  } catch (error: unknown) {
    await client.query('ROLLBACK');
    const status = typeof error === 'object' && error !== null && 'statusCode' in error
      ? Number(error.statusCode) : 500;
    if (status === 500) console.error('[Service return]', error);
    res.status(status).json({ error: error instanceof Error ? error.message : 'Service return failed' });
  } finally {
    client.release();
  }
});

router.post('/:id/brand-replacement', requireAuth, requireRoles('ADMINISTRATOR', 'CENTRAL_STORE', 'SERVICE_RETURNS'), async (req, res) => {
  const schema = z.object({
    imeiPrimary: z.string().trim().min(1).optional(),
    imeiSecondary: z.string().trim().min(1).optional(),
    serialNumber: z.string().trim().min(1).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || (!parsed.data.imeiPrimary && !parsed.data.imeiSecondary && !parsed.data.serialNumber)) {
    res.status(400).json({ error: 'At least one replacement IMEI or serial number is required' });
    return;
  }

  const { companyId, userId } = req.auth!;
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const unitRes = await client.query(
      `SELECT id, product_id, status FROM inventory_units
       WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [req.params.id, companyId]
    );
    if (unitRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const original = unitRes.rows[0];
    if (original.status !== 'AT_SERVICE_CENTRE') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Only units AT_SERVICE_CENTRE can be closed as RETURNED_TO_BRAND (current=${original.status})` });
      return;
    }

    const serviceRes = await client.query(
      `SELECT from_site_id FROM unit_history
       WHERE company_id = $1 AND unit_id = $2 AND to_status = 'AT_SERVICE_CENTRE'
       ORDER BY created_at DESC LIMIT 1`,
      [companyId, original.id]
    );
    const returnSiteId = serviceRes.rows[0]?.from_site_id;
    if (!returnSiteId) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'Original site could not be determined for the replacement unit' });
      return;
    }
    if (!assertSiteAccess(req.auth!, returnSiteId)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized for the original unit site' });
      return;
    }
    const locationRes = await client.query<{ id: string }>(
      `SELECT id FROM locations WHERE company_id = $1 AND site_id = $2
         AND is_active = TRUE AND is_default = TRUE ORDER BY id LIMIT 1`,
      [companyId, returnSiteId],
    );
    if (!locationRes.rows[0]) {
      throw Object.assign(new Error('Original site has no active default location'), { statusCode: 409 });
    }
    const returnLocationId = locationRes.rows[0].id;

    const replacementRes = await client.query(
      `INSERT INTO inventory_units (
         company_id, product_id, site_id, imei_primary, imei_secondary, serial_number, status, location_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 'SEALED', $7)
       RETURNING id`,
      [
        companyId,
        original.product_id,
        returnSiteId,
        parsed.data.imeiPrimary || null,
        parsed.data.imeiSecondary || null,
        parsed.data.serialNumber || null,
        returnLocationId,
      ]
    );
    const replacementUnitId = replacementRes.rows[0].id;

    await client.query(
      `UPDATE inventory_units SET status = 'RETURNED_TO_BRAND', site_id = NULL, updated_at = NOW()
       WHERE id = $1`,
      [original.id]
    );
    await client.query(
      `INSERT INTO unit_history (
         company_id, unit_id, from_status, to_status, reason, metadata, actor_user_id
       ) VALUES ($1, $2, 'AT_SERVICE_CENTRE', 'RETURNED_TO_BRAND', $3, $4::jsonb, $5)`,
      [
        companyId,
        original.id,
        'Returned to brand and replaced after service centre assessment',
        JSON.stringify({ replacementUnitId }),
        userId,
      ]
    );
    await client.query(
      `INSERT INTO unit_history (
         company_id, unit_id, from_status, to_status, from_site_id, to_site_id, reason, metadata, actor_user_id
       ) VALUES ($1, $2, NULL, 'SEALED', $3, $3, $4, $5::jsonb, $6)`,
      [
        companyId,
        replacementUnitId,
        returnSiteId,
        `Brand replacement for unit ${original.id}`,
        JSON.stringify({ replacesUnitId: original.id }),
        userId,
      ]
    );
    await appendMovement(client, {
      companyId,
      siteId: returnSiteId,
      locationId: returnLocationId,
      productId: original.product_id,
      movementType: 'REPLACEMENT_IN',
      stockStatus: 'SEALED',
      deltaQty: 1,
      unitId: replacementUnitId,
      actorUserId: userId,
      referenceType: 'BRAND_REPLACEMENT',
      referenceId: original.id,
      notes: `Brand replacement for unit ${original.id}`,
    });

    await client.query('COMMIT');
    emitUnitStatusChanged(companyId, {
      unitId: original.id,
      status: 'RETURNED_TO_BRAND',
      previousStatus: 'AT_SERVICE_CENTRE',
      siteId: returnSiteId,
      productId: original.product_id,
      replacementUnitId,
    });
    res.status(201).json({
      originalUnitId: original.id,
      originalStatus: 'RETURNED_TO_BRAND',
      replacementUnitId,
      replacementStatus: 'SEALED',
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    if (err?.code === '23505') {
      res.status(409).json({ error: 'Replacement serial or IMEI already exists in this company' });
      return;
    }
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Brand replacement could not be recorded' });
  } finally {
    client.release();
  }
});

// GET /api/v1/units/:id/history (R30)
router.get('/:id/history', requireAuth, async (req, res) => {
  const companyId = req.auth!.companyId;
  const unitRes = await pgPool.query(
    `SELECT u.*, p.sku, p.brand, p.model_name, p.variant_spec, s.code AS site_code, s.name AS site_name
     FROM inventory_units u
     JOIN products p ON p.id = u.product_id AND p.company_id = u.company_id
     LEFT JOIN sites s ON s.id = u.site_id AND s.company_id = u.company_id
     WHERE u.id = $1 AND u.company_id = $2`,
    [req.params.id, companyId]
  );

  if (unitRes.rowCount === 0) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  const histRes = await pgPool.query(
    `SELECT h.*, usr.full_name AS actor_name
     FROM unit_history h
     LEFT JOIN users usr ON usr.id = h.actor_user_id AND usr.company_id = h.company_id
     WHERE h.unit_id = $1 AND h.company_id = $2
     ORDER BY h.created_at ASC`,
    [req.params.id, companyId]
  );

  res.json({ unit: unitRes.rows[0], history: histRes.rows });
});

// POST /api/v1/units/:id/mark-demo (R31: Store Manager marks SEALED -> DEMO)
router.post('/:id/mark-demo', requireAuth, requireRoles('ADMINISTRATOR', 'STORE_MANAGER'), async (req, res) => {
  const { companyId, userId } = req.auth!;
  const unitId = String(req.params.id);

  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const uRes = await client.query(
      'SELECT id, product_id, site_id, location_id, status FROM inventory_units WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [unitId, companyId]
    );
    if (uRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const unit = uRes.rows[0];
    if (!unit.site_id || !assertSiteAccess(req.auth!, unit.site_id)) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Not authorized for unit site' });
      return;
    }
    if (unit.status !== 'SEALED' && unit.status !== 'AVAILABLE') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Only AVAILABLE or SEALED units can be marked DEMO (current=${unit.status})` });
      return;
    }

    await client.query(`UPDATE inventory_units SET status = 'DEMO', updated_at = NOW() WHERE id = $1`, [unitId]);
    await client.query(
      `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, from_site_id, to_site_id, reason, actor_user_id)
       VALUES ($1, $2, $4, 'DEMO', $3, $3, 'Marked as store demo unit', $5)`,
      [companyId, unitId, unit.site_id, unit.status, userId]
    );
    await appendMovement(client, {
      companyId,
      siteId: unit.site_id,
      locationId: unit.location_id,
      productId: unit.product_id,
      movementType: 'DEMO_MARK',
      stockStatus: 'SEALED',
      deltaQty: -1,
      unitId,
      actorUserId: userId,
      referenceType: 'UNIT_LIFECYCLE',
      referenceId: unitId,
      notes: 'Marked as store demo unit',
    });
    await appendMovement(client, {
      companyId,
      siteId: unit.site_id,
      locationId: unit.location_id,
      productId: unit.product_id,
      movementType: 'DEMO_MARK',
      stockStatus: 'DEMO',
      deltaQty: 1,
      unitId,
      actorUserId: userId,
      referenceType: 'UNIT_LIFECYCLE',
      referenceId: unitId,
      notes: 'Marked as store demo unit',
    });
    await client.query('COMMIT');
    emitUnitStatusChanged(companyId, {
      unitId: unit.id,
      status: 'DEMO',
      previousStatus: unit.status,
      siteId: unit.site_id,
    });
    res.json({ unitId, status: 'DEMO' });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err?.message || 'Failed to mark demo' });
  } finally {
    client.release();
  }
});

// POST /api/v1/units/:id/convert-open-box (R33: Admin only converts DEMO -> OPEN_BOX with reason)
router.post('/:id/convert-open-box', requireAuth, requireRoles('ADMINISTRATOR'), async (req, res) => {
  const schema = z.object({ reason: z.string().trim().min(3) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Reason is required to convert demo unit to open box' });
    return;
  }

  const { companyId, userId } = req.auth!;
  const unitId = String(req.params.id);
  const client = await pgPool.connect();
  try {
    await client.query('BEGIN');
    const uRes = await client.query(
      'SELECT id, product_id, site_id, location_id, status FROM inventory_units WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [unitId, companyId]
    );
    if (uRes.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const unit = uRes.rows[0];
    if (unit.status !== 'DEMO') {
      await client.query('ROLLBACK');
      res.status(409).json({ error: `Only DEMO units can be converted to OPEN_BOX (current=${unit.status})` });
      return;
    }

    await client.query(`UPDATE inventory_units SET status = 'OPEN_BOX', updated_at = NOW() WHERE id = $1`, [unitId]);
    await client.query(
      `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, from_site_id, to_site_id, reason, actor_user_id)
       VALUES ($1, $2, 'DEMO', 'OPEN_BOX', $3, $3, $4, $5)`,
      [companyId, unitId, unit.site_id, parsed.data.reason, userId]
    );
    await appendMovement(client, {
      companyId,
      siteId: unit.site_id,
      locationId: unit.location_id,
      productId: unit.product_id,
      movementType: 'OPEN_BOX_CONVERT',
      stockStatus: 'DEMO',
      deltaQty: -1,
      unitId,
      actorUserId: userId,
      referenceType: 'UNIT_LIFECYCLE',
      referenceId: unitId,
      notes: parsed.data.reason,
    });
    await appendMovement(client, {
      companyId,
      siteId: unit.site_id,
      locationId: unit.location_id,
      productId: unit.product_id,
      movementType: 'OPEN_BOX_CONVERT',
      stockStatus: 'OPEN_BOX',
      deltaQty: 1,
      unitId,
      actorUserId: userId,
      referenceType: 'UNIT_LIFECYCLE',
      referenceId: unitId,
      notes: parsed.data.reason,
    });
    await client.query('COMMIT');
    emitUnitStatusChanged(companyId, {
      unitId: unit.id,
      status: 'OPEN_BOX',
      previousStatus: 'DEMO',
      siteId: unit.site_id,
    });
    res.json({ unitId, status: 'OPEN_BOX' });
  } catch (err: any) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err?.message || 'Conversion failed' });
  } finally {
    client.release();
  }
});

// POST /api/v1/units/:id/sell (R32 & Acceptance Gates 2 & 3)
router.post('/:id/sell', requireAuth, requireRoles('ADMINISTRATOR', 'STORE_MANAGER', 'STORE_STAFF'), async (req, res) => {
  const schema = z.object({
    billNumber: z.string().trim().min(1),
    saleType: z.enum(['NEW', 'OPEN_BOX']).default('NEW'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'billNumber is required' });
    return;
  }

  const { companyId, userId } = req.auth!;
  const unitId = String(req.params.id);
  const { billNumber, saleType } = parsed.data;

  try {
    await withRedisLock(`lock:unit:${companyId}:${unitId}`, 5000, async () => {
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        const uRes = await client.query(
          `SELECT id, product_id, site_id, location_id, status, needs_correction
           FROM inventory_units WHERE id = $1 AND company_id = $2 FOR UPDATE`,
          [unitId, companyId]
        );
        if (uRes.rowCount === 0) {
          throw Object.assign(new Error('Not found'), { statusCode: 404 });
        }
        const unit = uRes.rows[0];
        if (!unit.site_id || !assertSiteAccess(req.auth!, unit.site_id)) {
          throw Object.assign(new Error('Not authorized for unit site'), { statusCode: 403 });
        }
        if (unit.needs_correction) {
          throw Object.assign(new Error('Unit is quarantined for IMEI/serial correction'), { statusCode: 422 });
        }

        // Strict guard: DEMO can never be sold; OPEN_BOX cannot be sold as NEW
        if (unit.status === 'DEMO') {
          throw Object.assign(new Error('Demo unit cannot be marked sold as new'), { statusCode: 422 });
        }
        if (unit.status !== 'AVAILABLE' && unit.status !== 'SEALED' && unit.status !== 'OPEN_BOX') {
          throw Object.assign(new Error(`Unit is not in a sellable state (status=${unit.status})`), { statusCode: 409 });
        }
        if (unit.status === 'OPEN_BOX' && saleType === 'NEW') {
          throw Object.assign(new Error('Open-box unit cannot be sold as NEW'), { statusCode: 422 });
        }

        await client.query(
          `UPDATE inventory_units SET status = 'SOLD', bill_number = $1, updated_at = NOW() WHERE id = $2`,
          [billNumber, unitId]
        );

        await client.query(
          `INSERT INTO unit_history (company_id, unit_id, from_status, to_status, from_site_id, reason, metadata, actor_user_id)
           VALUES ($1, $2, $3, 'SOLD', $4, $5, $6::jsonb, $7)`,
          [
            companyId,
            unitId,
            unit.status,
            unit.site_id,
            `Sold against retail bill ${billNumber}`,
            JSON.stringify({ billNumber, saleType }),
            userId,
          ]
        );
        await appendMovement(client, {
          companyId,
          siteId: unit.site_id,
          locationId: unit.location_id,
          productId: unit.product_id,
          movementType: 'SALE',
          stockStatus: unit.status === 'AVAILABLE' ? 'SEALED' : unit.status as StockStatus,
          deltaQty: -1,
          unitId,
          actorUserId: userId,
          referenceType: 'RETAIL_SALE',
          referenceId: billNumber,
          notes: `Sold against retail bill ${billNumber} (${saleType})`,
        });

        await client.query('COMMIT');
        emitUnitStatusChanged(companyId, {
          unitId: unit.id,
          status: 'SOLD',
          previousStatus: unit.status,
          siteId: unit.site_id,
          productId: unit.product_id,
          billNumber,
        });
        res.json({ unitId, status: 'SOLD', billNumber });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Sale update failed' });
  }
});

export default router;