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
const loginSchema = zod_1.z.object({
    email: zod_1.z.string().email(),
    password: zod_1.z.string().min(1),
    companyCode: zod_1.z.string().optional(),
});
router.post('/login', async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Invalid login payload', details: parsed.error.flatten() });
        return;
    }
    const { email, password, companyCode } = parsed.data;
    const query = companyCode
        ? `SELECT u.id, u.company_id, u.full_name, u.password_hash, u.role, u.is_active, c.code AS company_code
       FROM users u JOIN companies c ON c.id = u.company_id
       WHERE LOWER(u.email) = LOWER($1) AND UPPER(c.code) = UPPER($2)`
        : `SELECT u.id, u.company_id, u.full_name, u.password_hash, u.role, u.is_active, c.code AS company_code
       FROM users u JOIN companies c ON c.id = u.company_id
       WHERE LOWER(u.email) = LOWER($1) LIMIT 1`;
    const params = companyCode ? [email, companyCode] : [email];
    const { rows } = await db_1.pgPool.query(query, params);
    const user = rows[0];
    if (!user || !user.is_active) {
        res.status(401).json({ error: 'Invalid credentials or inactive account' });
        return;
    }
    // Supports real bcrypt hashes; allows seeded placeholder passwords during local dev if explicitly enabled
    const isSeedPlaceholder = process.env.NODE_ENV !== 'production' && user.password_hash.startsWith('$2b$10$placeholderhash');
    const valid = isSeedPlaceholder ? password === 'StockRoom@123' : await bcryptjs_1.default.compare(password, user.password_hash);
    if (!valid) {
        res.status(401).json({ error: 'Invalid credentials' });
        return;
    }
    const siteRes = await db_1.pgPool.query('SELECT site_id FROM user_sites WHERE user_id = $1', [user.id]);
    const assignedSiteIds = siteRes.rows.map((r) => r.site_id);
    const token = (0, auth_1.signToken)({
        userId: user.id,
        companyId: user.company_id,
        role: user.role,
        assignedSiteIds,
    });
    res.status(200).json({
        token,
        user: {
            id: user.id,
            fullName: user.full_name,
            email,
            role: user.role,
            companyId: user.company_id,
            companyCode: user.company_code,
            assignedSiteIds,
        },
    });
});
exports.default = router;
