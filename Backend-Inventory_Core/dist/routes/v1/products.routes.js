"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const db_1 = require("../../config/db");
const auth_1 = require("../../middleware/auth");
const router = (0, express_1.Router)();
router.get('/', auth_1.requireAuth, async (req, res) => {
    const companyId = req.auth.companyId;
    const search = String(req.query.search || '').trim();
    if (!search) {
        const { rows } = await db_1.pgPool.query(`SELECT id, sku, brand, category, model_name, variant_spec, hsn_code, mrp, is_serialized, is_discontinued
       FROM products WHERE company_id = $1 ORDER BY brand, model_name LIMIT 100`, [companyId]);
        res.json({ items: rows });
        return;
    }
    // Check if search matches an exact serial/IMEI or 5-digit suffix first
    const unitMatch = await db_1.pgPool.query(`SELECT u.id AS unit_id, u.imei_primary, u.imei_secondary, u.serial_number, u.status, u.site_id,
            s.code AS site_code, s.name AS site_name,
            p.id AS product_id, p.sku, p.brand, p.category, p.model_name, p.variant_spec, p.mrp, p.is_serialized, p.is_discontinued
     FROM inventory_units u
     JOIN products p ON p.id = u.product_id
     LEFT JOIN sites s ON s.id = u.site_id
     WHERE u.company_id = $1
       AND (
         u.imei_primary = $2 OR u.imei_secondary = $2 OR u.serial_number = $2
         OR (LENGTH($2) = 5 AND (
           RIGHT(u.imei_primary, 5) = $2 OR RIGHT(u.imei_secondary, 5) = $2 OR RIGHT(u.serial_number, 5) = $2
         ))
       )
     LIMIT 25`, [companyId, search]);
    const productMatch = await db_1.pgPool.query(`SELECT id, sku, brand, category, model_name, variant_spec, hsn_code, mrp, is_serialized, is_discontinued
     FROM products
     WHERE company_id = $1
       AND (
         model_name ILIKE $2 OR brand ILIKE $2 OR sku ILIKE $2 OR COALESCE(variant_spec, '') ILIKE $2
       )
     ORDER BY brand, model_name
     LIMIT 50`, [companyId, `%${search}%`]);
    res.json({
        items: productMatch.rows,
        matchedUnits: unitMatch.rows,
    });
});
exports.default = router;
