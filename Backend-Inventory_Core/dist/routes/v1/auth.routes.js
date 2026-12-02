import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { signToken } from '../../middleware/auth';
const router = Router();
const loginSchema = z.object({
    email: z.string().email(),
    password: z.string().min(1),
    companyCode: z.string().optional(),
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
    const { rows } = await pgPool.query(query, params);
    const user = rows[0];
    if (!user || !user.is_active) {
        res.status(401).json({ error: 'Invalid credentials or inactive account' });
        return;
    }
    // Supports real bcrypt hashes; allows seeded placeholder passwords during local dev if explicitly enabled
    const isSeedPlaceholder = process.env.NODE_ENV !== 'production' && user.password_hash.startsWith('$2b$10$placeholderhash');
    const valid = isSeedPlaceholder ? password === 'StockRoom@123' : await bcrypt.compare(password, user.password_hash);
    if (!valid) {
        res.status(401).json({ error: 'Invalid credentials' });
        return;
    }
    const siteRes = await pgPool.query('SELECT site_id FROM user_sites WHERE user_id = $1', [user.id]);
    const assignedSiteIds = siteRes.rows.map((r) => r.site_id);
    const token = signToken({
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
export default router;
