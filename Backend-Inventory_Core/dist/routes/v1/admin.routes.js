"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const zod_1 = require("zod");
const db_1 = require("../../config/db");
const auth_1 = require("../../middleware/auth");
const router = (0, express_1.Router)();
router.use(auth_1.requireAuth, (0, auth_1.requireRoles)('ADMINISTRATOR'));
const uuidParamSchema = zod_1.z.string().uuid();
const USER_ROLES = [
    'ADMINISTRATOR',
    'CENTRAL_STORE',
    'SERVICE_RETURNS',
    'STORE_MANAGER',
    'STORE_STAFF',
    'VIEWER',
];
const PRODUCT_SELECT = `
  id,
  sku,
  brand,
  category,
  model_name AS "modelName",
  variant_spec AS "variantSpec",
  hsn_code AS "hsnCode",
  CASE WHEN mrp IS NULL THEN NULL ELSE mrp::float8 END AS mrp,
  is_serialized AS "isSerialized",
  is_discontinued AS "isDiscontinued",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;
const SITE_SELECT = `
  id,
  code,
  name,
  site_type AS "siteType",
  city,
  is_active AS "isActive",
  created_at AS "createdAt"
`;
let ensureCityColumnPromise = null;
async function ensureSiteCityColumn() {
    if (!ensureCityColumnPromise) {
        ensureCityColumnPromise = db_1.pgPool
            .query(`ALTER TABLE sites ADD COLUMN IF NOT EXISTS city VARCHAR(120)`)
            .then(() => undefined)
            .catch((err) => {
            ensureCityColumnPromise = null;
            throw err;
        });
    }
    return ensureCityColumnPromise;
}
function getPgErrorCode(err) {
    if (typeof err === 'object' && err !== null && 'code' in err) {
        const code = err.code;
        return typeof code === 'string' ? code : undefined;
    }
    return undefined;
}
// ============================================================================
// Products / Models CRUD & Discontinuation
// ============================================================================
const createProductSchema = zod_1.z.object({
    sku: zod_1.z.string().trim().min(1, 'SKU is required').max(80),
    brand: zod_1.z.string().trim().min(1, 'Brand is required').max(100),
    category: zod_1.z.string().trim().min(1, 'Category is required').max(80),
    modelName: zod_1.z.string().trim().min(1, 'Model name is required').max(160),
    variantSpec: zod_1.z.string().trim().max(160).nullable().optional(),
    hsnCode: zod_1.z.string().trim().max(32).nullable().optional(),
    mrp: zod_1.z.number().nonnegative().nullable().optional(),
    isSerialized: zod_1.z.boolean().default(true),
    isDiscontinued: zod_1.z.boolean().default(false),
});
const updateProductSchema = zod_1.z
    .object({
    sku: zod_1.z.string().trim().min(1).max(80).optional(),
    brand: zod_1.z.string().trim().min(1).max(100).optional(),
    category: zod_1.z.string().trim().min(1).max(80).optional(),
    modelName: zod_1.z.string().trim().min(1).max(160).optional(),
    variantSpec: zod_1.z.string().trim().max(160).nullable().optional(),
    hsnCode: zod_1.z.string().trim().max(32).nullable().optional(),
    mrp: zod_1.z.number().nonnegative().nullable().optional(),
    isSerialized: zod_1.z.boolean().optional(),
    isDiscontinued: zod_1.z.boolean().optional(),
})
    .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided to update a product',
});
router.get('/products', async (req, res) => {
    const companyId = req.auth.companyId;
    const search = String(req.query.search || '').trim();
    try {
        const { rows } = search
            ? await db_1.pgPool.query(`SELECT ${PRODUCT_SELECT}
           FROM products
           WHERE company_id = $1
             AND (
               sku ILIKE $2
               OR brand ILIKE $2
               OR category ILIKE $2
               OR model_name ILIKE $2
               OR COALESCE(variant_spec, '') ILIKE $2
             )
           ORDER BY is_discontinued ASC, brand ASC, model_name ASC`, [companyId, `%${search}%`])
            : await db_1.pgPool.query(`SELECT ${PRODUCT_SELECT}
           FROM products
           WHERE company_id = $1
           ORDER BY is_discontinued ASC, brand ASC, model_name ASC`, [companyId]);
        res.json({ items: rows });
    }
    catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list products' });
    }
});
router.post('/products', async (req, res) => {
    const parsed = createProductSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({
            error: parsed.error.issues[0]?.message || 'Invalid product payload',
            details: parsed.error.flatten(),
        });
        return;
    }
    const companyId = req.auth.companyId;
    const { sku, brand, category, modelName, variantSpec, hsnCode, mrp, isSerialized, isDiscontinued, } = parsed.data;
    try {
        const { rows } = await db_1.pgPool.query(`INSERT INTO products (
         company_id, sku, brand, category, model_name, variant_spec,
         hsn_code, mrp, is_serialized, is_discontinued
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${PRODUCT_SELECT}`, [
            companyId,
            sku,
            brand,
            category,
            modelName,
            variantSpec || null,
            hsnCode || null,
            mrp ?? null,
            isSerialized,
            isDiscontinued,
        ]);
        res.status(201).json({ item: rows[0] });
    }
    catch (err) {
        if (getPgErrorCode(err) === '23505') {
            res.status(409).json({ error: `SKU "${sku}" already exists for this company` });
            return;
        }
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create product' });
    }
});
router.patch('/products/:id', async (req, res) => {
    const idParsed = uuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
        res.status(404).json({ error: 'Not found' });
        return;
    }
    const parsed = updateProductSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({
            error: parsed.error.issues[0]?.message || 'Invalid product update payload',
            details: parsed.error.flatten(),
        });
        return;
    }
    const companyId = req.auth.companyId;
    const productId = idParsed.data;
    const data = parsed.data;
    const assignments = [];
    const values = [productId, companyId];
    let idx = 3;
    const pushField = (column, value) => {
        assignments.push(`${column} = $${idx}`);
        values.push(value);
        idx += 1;
    };
    if (data.sku !== undefined)
        pushField('sku', data.sku);
    if (data.brand !== undefined)
        pushField('brand', data.brand);
    if (data.category !== undefined)
        pushField('category', data.category);
    if (data.modelName !== undefined)
        pushField('model_name', data.modelName);
    if (data.variantSpec !== undefined)
        pushField('variant_spec', data.variantSpec || null);
    if (data.hsnCode !== undefined)
        pushField('hsn_code', data.hsnCode || null);
    if (data.mrp !== undefined)
        pushField('mrp', data.mrp);
    if (data.isSerialized !== undefined)
        pushField('is_serialized', data.isSerialized);
    if (data.isDiscontinued !== undefined)
        pushField('is_discontinued', data.isDiscontinued);
    assignments.push('updated_at = NOW()');
    try {
        const result = await db_1.pgPool.query(`UPDATE products
       SET ${assignments.join(', ')}
       WHERE id = $1 AND company_id = $2
       RETURNING ${PRODUCT_SELECT}`, values);
        if (result.rowCount === 0) {
            res.status(404).json({ error: 'Not found' });
            return;
        }
        res.json({ item: result.rows[0] });
    }
    catch (err) {
        if (getPgErrorCode(err) === '23505') {
            res.status(409).json({ error: `SKU "${data.sku}" already exists for this company` });
            return;
        }
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update product' });
    }
});
// ============================================================================
// Sites CRUD
// ============================================================================
const createSiteSchema = zod_1.z.object({
    code: zod_1.z.string().trim().min(1, 'Site code is required').max(32),
    name: zod_1.z.string().trim().min(1, 'Site name is required').max(160),
    siteType: zod_1.z.enum(['CENTRAL', 'STORE']),
    city: zod_1.z.string().trim().max(120).nullable().optional(),
    isActive: zod_1.z.boolean().default(true),
});
const updateSiteSchema = zod_1.z
    .object({
    code: zod_1.z.string().trim().min(1).max(32).optional(),
    name: zod_1.z.string().trim().min(1).max(160).optional(),
    siteType: zod_1.z.enum(['CENTRAL', 'STORE']).optional(),
    city: zod_1.z.string().trim().max(120).nullable().optional(),
    isActive: zod_1.z.boolean().optional(),
})
    .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided to update a site',
});
router.get('/sites', async (req, res) => {
    const companyId = req.auth.companyId;
    try {
        await ensureSiteCityColumn();
        const { rows } = await db_1.pgPool.query(`SELECT ${SITE_SELECT}
       FROM sites
       WHERE company_id = $1
       ORDER BY site_type ASC, code ASC`, [companyId]);
        res.json({ items: rows });
    }
    catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list sites' });
    }
});
router.post('/sites', async (req, res) => {
    const parsed = createSiteSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({
            error: parsed.error.issues[0]?.message || 'Invalid site payload',
            details: parsed.error.flatten(),
        });
        return;
    }
    const companyId = req.auth.companyId;
    const { code, name, siteType, city, isActive } = parsed.data;
    try {
        await ensureSiteCityColumn();
        const { rows } = await db_1.pgPool.query(`INSERT INTO sites (company_id, code, name, site_type, city, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${SITE_SELECT}`, [companyId, code.toUpperCase(), name, siteType, city || null, isActive]);
        res.status(201).json({ item: rows[0] });
    }
    catch (err) {
        if (getPgErrorCode(err) === '23505') {
            res.status(409).json({ error: `Site code "${code.toUpperCase()}" already exists` });
            return;
        }
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create site' });
    }
});
router.patch('/sites/:id', async (req, res) => {
    const idParsed = uuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
        res.status(404).json({ error: 'Not found' });
        return;
    }
    const parsed = updateSiteSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({
            error: parsed.error.issues[0]?.message || 'Invalid site update payload',
            details: parsed.error.flatten(),
        });
        return;
    }
    const companyId = req.auth.companyId;
    const siteId = idParsed.data;
    const data = parsed.data;
    const assignments = [];
    const values = [siteId, companyId];
    let idx = 3;
    const pushField = (column, value) => {
        assignments.push(`${column} = $${idx}`);
        values.push(value);
        idx += 1;
    };
    if (data.code !== undefined)
        pushField('code', data.code.toUpperCase());
    if (data.name !== undefined)
        pushField('name', data.name);
    if (data.siteType !== undefined)
        pushField('site_type', data.siteType);
    if (data.city !== undefined)
        pushField('city', data.city || null);
    if (data.isActive !== undefined)
        pushField('is_active', data.isActive);
    try {
        await ensureSiteCityColumn();
        const result = await db_1.pgPool.query(`UPDATE sites
       SET ${assignments.join(', ')}
       WHERE id = $1 AND company_id = $2
       RETURNING ${SITE_SELECT}`, values);
        if (result.rowCount === 0) {
            res.status(404).json({ error: 'Not found' });
            return;
        }
        res.json({ item: result.rows[0] });
    }
    catch (err) {
        if (getPgErrorCode(err) === '23505') {
            res.status(409).json({ error: `Site code "${data.code?.toUpperCase()}" already exists` });
            return;
        }
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update site' });
    }
});
// ============================================================================
// Users & Site Assignments
// ============================================================================
const createUserSchema = zod_1.z.object({
    fullName: zod_1.z.string().trim().min(1, 'Full name is required').max(160),
    email: zod_1.z.string().trim().email('Valid email is required').max(180),
    password: zod_1.z.string().min(6, 'Password must be at least 6 characters').max(128),
    role: zod_1.z.enum(USER_ROLES),
    assignedSiteIds: zod_1.z.array(zod_1.z.string().uuid()).default([]),
    isActive: zod_1.z.boolean().default(true),
});
const updateUserStatusSchema = zod_1.z.object({
    isActive: zod_1.z.boolean(),
});
const updateUserSitesSchema = zod_1.z.object({
    assignedSiteIds: zod_1.z.array(zod_1.z.string().uuid()),
});
async function fetchUserWithSites(companyId, userId) {
    const params = [companyId];
    const userFilter = userId ? `AND u.id = $2` : '';
    if (userId)
        params.push(userId);
    const { rows } = await db_1.pgPool.query(`SELECT u.id,
            u.full_name AS "fullName",
            u.email,
            u.role,
            u.is_active AS "isActive",
            u.created_at AS "createdAt",
            u.updated_at AS "updatedAt",
            COALESCE(
              ARRAY_AGG(us.site_id ORDER BY s.code) FILTER (WHERE us.site_id IS NOT NULL),
              '{}'::uuid[]
            ) AS "assignedSiteIds"
     FROM users u
     LEFT JOIN user_sites us ON us.user_id = u.id
     LEFT JOIN sites s ON s.id = us.site_id AND s.company_id = $1
     WHERE u.company_id = $1 ${userFilter}
     GROUP BY u.id
     ORDER BY u.is_active DESC, u.full_name ASC`, params);
    return rows;
}
router.get('/users', async (req, res) => {
    try {
        const rows = await fetchUserWithSites(req.auth.companyId);
        res.json({ items: rows });
    }
    catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list users' });
    }
});
router.post('/users', async (req, res) => {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({
            error: parsed.error.issues[0]?.message || 'Invalid user payload',
            details: parsed.error.flatten(),
        });
        return;
    }
    const companyId = req.auth.companyId;
    const { fullName, email, password, role, isActive } = parsed.data;
    const uniqueSiteIds = Array.from(new Set(parsed.data.assignedSiteIds));
    const client = await db_1.pgPool.connect();
    try {
        await client.query('BEGIN');
        if (uniqueSiteIds.length > 0) {
            const siteCheck = await client.query(`SELECT id FROM sites WHERE company_id = $1 AND id = ANY($2::uuid[])`, [companyId, uniqueSiteIds]);
            if (siteCheck.rowCount !== uniqueSiteIds.length) {
                await client.query('ROLLBACK');
                res.status(404).json({ error: 'Not found' });
                return;
            }
        }
        const passwordHash = await bcryptjs_1.default.hash(password, 10);
        const insUser = await client.query(`INSERT INTO users (company_id, email, full_name, password_hash, role, is_active)
       VALUES ($1, LOWER($2), $3, $4, $5, $6)
       RETURNING id`, [companyId, email, fullName, passwordHash, role, isActive]);
        const createdUserId = insUser.rows[0].id;
        if (uniqueSiteIds.length > 0) {
            await client.query(`INSERT INTO user_sites (user_id, site_id)
         SELECT $1, site_id FROM UNNEST($2::uuid[]) AS site_id`, [createdUserId, uniqueSiteIds]);
        }
        await client.query('COMMIT');
        const [created] = await fetchUserWithSites(companyId, createdUserId);
        res.status(201).json({ item: created });
    }
    catch (err) {
        await client.query('ROLLBACK');
        if (getPgErrorCode(err) === '23505') {
            res.status(409).json({ error: `A user with email "${email}" already exists in this company` });
            return;
        }
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create user' });
    }
    finally {
        client.release();
    }
});
router.patch('/users/:id/status', async (req, res) => {
    const idParsed = uuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
        res.status(404).json({ error: 'Not found' });
        return;
    }
    const parsed = updateUserStatusSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'isActive boolean is required' });
        return;
    }
    const companyId = req.auth.companyId;
    const targetUserId = idParsed.data;
    const { isActive } = parsed.data;
    if (targetUserId === req.auth.userId && !isActive) {
        res.status(400).json({ error: 'You cannot deactivate your own administrator account' });
        return;
    }
    try {
        const result = await db_1.pgPool.query(`UPDATE users
       SET is_active = $1, updated_at = NOW()
       WHERE id = $2 AND company_id = $3
       RETURNING id`, [isActive, targetUserId, companyId]);
        if (result.rowCount === 0) {
            res.status(404).json({ error: 'Not found' });
            return;
        }
        const [updated] = await fetchUserWithSites(companyId, targetUserId);
        res.json({ item: updated });
    }
    catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update user status' });
    }
});
router.put('/users/:id/sites', async (req, res) => {
    const idParsed = uuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
        res.status(404).json({ error: 'Not found' });
        return;
    }
    const parsed = updateUserSitesSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({
            error: 'assignedSiteIds must be an array of valid site UUIDs',
            details: parsed.error.flatten(),
        });
        return;
    }
    const companyId = req.auth.companyId;
    const targetUserId = idParsed.data;
    const uniqueSiteIds = Array.from(new Set(parsed.data.assignedSiteIds));
    const client = await db_1.pgPool.connect();
    try {
        await client.query('BEGIN');
        const userCheck = await client.query(`SELECT id FROM users WHERE id = $1 AND company_id = $2 FOR UPDATE`, [targetUserId, companyId]);
        if (userCheck.rowCount === 0) {
            await client.query('ROLLBACK');
            res.status(404).json({ error: 'Not found' });
            return;
        }
        if (uniqueSiteIds.length > 0) {
            const siteCheck = await client.query(`SELECT id FROM sites WHERE company_id = $1 AND id = ANY($2::uuid[])`, [companyId, uniqueSiteIds]);
            if (siteCheck.rowCount !== uniqueSiteIds.length) {
                await client.query('ROLLBACK');
                res.status(404).json({ error: 'Not found' });
                return;
            }
        }
        await client.query(`DELETE FROM user_sites WHERE user_id = $1`, [targetUserId]);
        if (uniqueSiteIds.length > 0) {
            await client.query(`INSERT INTO user_sites (user_id, site_id)
         SELECT $1, site_id FROM UNNEST($2::uuid[]) AS site_id`, [targetUserId, uniqueSiteIds]);
        }
        await client.query(`UPDATE users SET updated_at = NOW() WHERE id = $1`, [targetUserId]);
        await client.query('COMMIT');
        const [updated] = await fetchUserWithSites(companyId, targetUserId);
        res.json({ item: updated });
    }
    catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update site assignments' });
    }
    finally {
        client.release();
    }
});
exports.default = router;
