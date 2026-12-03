"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const zod_1 = require("zod");
const db_1 = require("../../config/db");
const auth_1 = require("../../middleware/auth");
const router = (0, express_1.Router)();
router.get('/', auth_1.requireAuth, async (req, res) => {
    const { companyId, role, assignedSiteIds } = req.auth;
    const productId = String(req.query.productId || '').trim();
    const parsedSiteId = zod_1.z.string().uuid().optional().safeParse(req.query.siteId);
    if (!parsedSiteId.success) {
        res.status(400).json({ error: 'siteId must be a UUID' });
        return;
    }
    const siteId = parsedSiteId.data;
    if (siteId && !(0, auth_1.assertSiteAccess)(req.auth, siteId)) {
        res.status(403).json({ error: 'Not authorized for this site' });
        return;
    }
    if (!productId) {
        res.status(400).json({ error: 'productId query parameter is required' });
        return;
    }
    const prodRes = await db_1.pgPool.query(`SELECT id, sku, brand, category, model_name, variant_spec, is_serialized
     FROM products WHERE id = $1 AND company_id = $2`, [productId, companyId]);
    if (prodRes.rowCount === 0) {
        res.status(404).json({ error: 'Not found' });
        return;
    }
    const product = prodRes.rows[0];
    const companyWideAccess = role === 'ADMINISTRATOR' || role === 'CENTRAL_STORE';
    const siteCondition = siteId
        ? 'AND s.id = $3'
        : companyWideAccess
            ? ''
            : 'AND s.id = ANY($3::uuid[])';
    const siteParams = siteId
        ? [productId, companyId, siteId]
        : companyWideAccess
            ? [productId, companyId]
            : [productId, companyId, assignedSiteIds];
    const inTransitSiteCondition = siteId
        ? 'AND site_id = $3'
        : companyWideAccess
            ? ''
            : 'AND site_id = ANY($3::uuid[])';
    if (product.is_serialized) {
        const siteStock = await db_1.pgPool.query(`SELECT s.id AS site_id, s.code AS site_code, s.name AS site_name, s.site_type,
              COUNT(u.id) FILTER (
                WHERE u.status IN ('SEALED', 'OPEN_BOX') AND u.needs_correction = FALSE
              )::int AS sellable_qty,
              COUNT(u.id) FILTER (WHERE u.status = 'DEMO')::int AS demo_qty,
              COUNT(u.id) FILTER (WHERE u.status IN ('FAULTY', 'AT_SERVICE_CENTRE'))::int AS faulty_qty
       FROM sites s
       LEFT JOIN inventory_units u
         ON u.site_id = s.id AND u.product_id = $1 AND u.company_id = $2
       WHERE s.company_id = $2 AND s.is_active = TRUE
         ${siteCondition}
       GROUP BY s.id, s.code, s.name, s.site_type
       ORDER BY s.site_type, s.code`, siteParams);
        const transitRes = await db_1.pgPool.query(`SELECT COUNT(*)::int AS in_transit_qty
       FROM inventory_units
       WHERE company_id = $1 AND product_id = $2 AND status = 'IN_TRANSIT'
         ${inTransitSiteCondition}`, siteId
            ? [companyId, productId, siteId]
            : companyWideAccess
                ? [companyId, productId]
                : [companyId, productId, assignedSiteIds]);
        res.json({
            product,
            sites: siteStock.rows,
            inTransit: transitRes.rows[0].in_transit_qty,
        });
        return;
    }
    // Quantity-tracked product (accessories): latest running_balance per site + open transfers
    const qtyStock = await db_1.pgPool.query(`SELECT s.id AS site_id, s.code AS site_code, s.name AS site_name, s.site_type,
            COALESCE(lb.running_balance, 0)::int AS sellable_qty,
            0 AS demo_qty,
            0 AS faulty_qty
     FROM sites s
     LEFT JOIN LATERAL (
       SELECT running_balance
       FROM stock_ledger sl
       WHERE sl.company_id = $2 AND sl.product_id = $1 AND sl.site_id = s.id
       ORDER BY sl.created_at DESC, sl.id DESC
       LIMIT 1
     ) lb ON TRUE
     WHERE s.company_id = $2 AND s.is_active = TRUE
       ${siteCondition}
     ORDER BY s.site_type, s.code`, siteParams);
    const transitSiteCondition = siteId
        ? 'AND (t.from_site_id = $3 OR t.to_site_id = $3)'
        : companyWideAccess
            ? ''
            : 'AND (t.from_site_id = ANY($3::uuid[]) OR t.to_site_id = ANY($3::uuid[]))';
    const transitQtyRes = await db_1.pgPool.query(`SELECT COALESCE(SUM(ti.dispatched_qty), 0)::int AS in_transit_qty
     FROM transfer_items ti
     JOIN transfers t ON t.id = ti.transfer_id
     WHERE t.company_id = $1 AND ti.product_id = $2 AND t.status = 'IN_TRANSIT'
       ${transitSiteCondition}`, siteId
        ? [companyId, productId, siteId]
        : companyWideAccess
            ? [companyId, productId]
            : [companyId, productId, assignedSiteIds]);
    res.json({
        product,
        sites: qtyStock.rows,
        inTransit: transitQtyRes.rows[0].in_transit_qty,
    });
});
exports.default = router;
