"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const zod_1 = require("zod");
const db_1 = require("../../config/db");
const auth_1 = require("../../middleware/auth");
const socket_1 = require("../../realtime/socket");
const movement_ledger_service_1 = require("../../services/movement-ledger.service");
const router = (0, express_1.Router)();
router.get('/sites', auth_1.requireAuth, (0, auth_1.requireRoles)('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'), async (req, res) => {
    const auth = req.auth;
    const { rows } = await db_1.pgPool.query(`SELECT id, code, name, site_type AS "siteType"
     FROM sites
     WHERE company_id = $1 AND is_active = TRUE
       AND ($3::boolean OR id = ANY($2::uuid[]))
     ORDER BY site_type, code`, [auth.companyId, auth.assignedSiteIds, auth.role === 'ADMINISTRATOR']);
    res.json({ items: rows });
});
const createCountSchema = zod_1.z.object({
    siteId: zod_1.z.string().uuid(),
    scopeLabel: zod_1.z.string().trim().min(1),
    lines: zod_1.z.array(zod_1.z.object({
        productId: zod_1.z.string().uuid(),
        scannedIdentifier: zod_1.z.string().trim().optional(),
        countedQty: zod_1.z.number().int().min(0),
        adjustmentReason: zod_1.z
            .enum(['DAMAGED', 'THEFT_SUSPECTED', 'MISCOUNT', 'FOUND', 'WRONG_UNIT_RECEIVED', 'OTHER'])
            .optional(),
        reasonNote: zod_1.z.string().trim().optional(),
    })).min(1),
});
router.post('/', auth_1.requireAuth, (0, auth_1.requireRoles)('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER', 'STORE_STAFF'), async (req, res) => {
    const parsed = createCountSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Invalid count payload', details: parsed.error.flatten() });
        return;
    }
    const { siteId, scopeLabel, lines } = parsed.data;
    const { companyId, userId } = req.auth;
    if (!(0, auth_1.assertSiteAccess)(req.auth, siteId)) {
        res.status(403).json({ error: 'Not authorized for this site' });
        return;
    }
    const client = await db_1.pgPool.connect();
    try {
        await client.query('BEGIN');
        let requiresEscalation = false;
        const countRes = await client.query(`INSERT INTO stock_counts (company_id, site_id, scope_label, status, created_by)
       VALUES ($1, $2, $3, 'SUBMITTED', $4) RETURNING id`, [companyId, siteId, scopeLabel, userId]);
        const countId = countRes.rows[0].id;
        for (const line of lines) {
            if (line.adjustmentReason === 'OTHER' && !line.reasonNote) {
                throw Object.assign(new Error("Reason 'OTHER' requires an explanatory note"), { statusCode: 400 });
            }
            const prodRes = await client.query('SELECT is_serialized FROM products WHERE id = $1 AND company_id = $2', [line.productId, companyId]);
            if (prodRes.rowCount === 0) {
                throw Object.assign(new Error('Not found'), { statusCode: 404 });
            }
            let systemQty = 0;
            if (prodRes.rows[0].is_serialized) {
                const uCnt = await client.query(`SELECT COUNT(*)::int AS cnt FROM inventory_units
           WHERE company_id = $1 AND product_id = $2 AND site_id = $3 AND status IN ('SEALED', 'OPEN_BOX')`, [companyId, line.productId, siteId]);
                systemQty = uCnt.rows[0].cnt;
            }
            else {
                const bRes = await client.query(`SELECT COALESCE(running_balance, 0)::int AS bal FROM stock_ledger
           WHERE company_id = $1 AND product_id = $2 AND site_id = $3
           ORDER BY created_at DESC, id DESC LIMIT 1`, [companyId, line.productId, siteId]);
                systemQty = bRes.rows[0]?.bal ?? 0;
            }
            // Business Rule 6: Missing unit (counted < system) or unit from another site requires escalation
            if (line.countedQty < systemQty || line.adjustmentReason === 'WRONG_UNIT_RECEIVED') {
                requiresEscalation = true;
            }
            await client.query(`INSERT INTO count_lines (count_id, product_id, scanned_identifier, system_qty, counted_qty, adjustment_reason, reason_note)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
                countId,
                line.productId,
                line.scannedIdentifier || null,
                systemQty,
                line.countedQty,
                line.adjustmentReason || null,
                line.reasonNote || null,
            ]);
        }
        await client.query('UPDATE stock_counts SET requires_escalation = $1 WHERE id = $2', [requiresEscalation, countId]);
        await client.query('COMMIT');
        if (requiresEscalation) {
            (0, socket_1.emitCountEscalated)(companyId, {
                countId,
                siteId,
                scopeLabel,
                status: 'SUBMITTED',
                requiresEscalation: true,
            });
        }
        // Blind count: omit systemQty in response to counter
        res.status(201).json({
            countId,
            status: 'SUBMITTED',
            requiresEscalation,
        });
    }
    catch (err) {
        await client.query('ROLLBACK');
        res.status(err?.statusCode || 500).json({ error: err?.message || 'Count submission failed' });
    }
    finally {
        client.release();
    }
});
router.post('/:id/approve', auth_1.requireAuth, (0, auth_1.requireRoles)('ADMINISTRATOR', 'CENTRAL_STORE', 'STORE_MANAGER'), async (req, res) => {
    const countId = req.params.id;
    const { companyId, userId, role } = req.auth;
    const client = await db_1.pgPool.connect();
    try {
        await client.query('BEGIN');
        const cRes = await client.query(`SELECT id, site_id, status, requires_escalation
       FROM stock_counts WHERE id = $1 AND company_id = $2 FOR UPDATE`, [countId, companyId]);
        if (cRes.rowCount === 0) {
            await client.query('ROLLBACK');
            res.status(404).json({ error: 'Not found' });
            return;
        }
        const count = cRes.rows[0];
        if (count.status === 'APPROVED') {
            await client.query('ROLLBACK');
            res.status(409).json({ error: 'Count already approved' });
            return;
        }
        // Acceptance Gate 9 & Business Rule 6: Store Manager cannot approve missing or cross-site unit counts
        if (count.requires_escalation && role === 'STORE_MANAGER') {
            await client.query('ROLLBACK');
            res.status(403).json({
                error: 'Counts with missing or cross-site units must be approved by Central Store In-charge or Administrator',
            });
            return;
        }
        if (!(0, auth_1.assertSiteAccess)(req.auth, count.site_id) && role !== 'CENTRAL_STORE') {
            await client.query('ROLLBACK');
            res.status(403).json({ error: 'Not authorized for this site' });
            return;
        }
        const linesRes = await client.query('SELECT * FROM count_lines WHERE count_id = $1', [countId]);
        for (const line of linesRes.rows) {
            const delta = line.counted_qty - line.system_qty;
            if (delta === 0)
                continue;
            const balRes = await client.query(`SELECT COALESCE(running_balance, 0)::int AS bal FROM stock_ledger
         WHERE company_id = $1 AND product_id = $2 AND site_id = $3
         ORDER BY created_at DESC, id DESC LIMIT 1`, [companyId, line.product_id, count.site_id]);
            const newBal = (balRes.rows[0]?.bal ?? 0) + delta;
            if (newBal < 0) {
                throw Object.assign(new Error('Adjustment would result in negative stock'), { statusCode: 422 });
            }
            await client.query(`INSERT INTO stock_ledger (
           company_id, product_id, site_id, txn_type, quantity_delta, running_balance,
           reason_code, notes, reference_no, actor_user_id
         ) VALUES ($1, $2, $3, 'COUNT_ADJUSTMENT', $4, $5, $6, $7, $8, $9)`, [
                companyId,
                line.product_id,
                count.site_id,
                delta,
                newBal,
                line.adjustment_reason || 'MISCOUNT',
                line.reason_note || null,
                countId,
                userId,
            ]);
            await (0, movement_ledger_service_1.appendMovement)(client, {
                companyId,
                siteId: count.site_id,
                productId: line.product_id,
                movementType: 'COUNT_ADJUSTMENT',
                stockStatus: 'SEALED',
                deltaQty: delta,
                actorUserId: userId,
                referenceType: 'STOCK_COUNT',
                referenceId: String(countId),
                notes: line.reason_note || line.adjustment_reason || null,
            });
        }
        await client.query(`UPDATE stock_counts SET status = 'APPROVED', approved_by = $1, approved_at = NOW() WHERE id = $2`, [userId, countId]);
        await client.query('COMMIT');
        (0, socket_1.emitStockUpdated)(companyId, {
            source: 'count_approve',
            siteId: count.site_id,
            referenceNo: String(countId),
        });
        if (count.requires_escalation) {
            (0, socket_1.emitCountEscalated)(companyId, {
                countId: String(countId),
                siteId: count.site_id,
                status: 'APPROVED',
                requiresEscalation: true,
            });
        }
        res.json({ countId, status: 'APPROVED' });
    }
    catch (err) {
        await client.query('ROLLBACK');
        res.status(err?.statusCode || 500).json({ error: err?.message || 'Count approval failed' });
    }
    finally {
        client.release();
    }
});
exports.default = router;
