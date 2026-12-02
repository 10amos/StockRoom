import jwt from 'jsonwebtoken';
import { pgPool } from '../config/db';
const JWT_SECRET = process.env.JWT_SECRET || 'stockroom_dev_secret_change_in_prod';
export function signToken(payload) {
    return jwt.sign(payload, JWT_SECRET, { expiresIn: '12h' });
}
export async function requireAuth(req, res, next) {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Missing or invalid Authorization header' });
        return;
    }
    let decoded;
    try {
        const token = header.slice(7);
        decoded = jwt.verify(token, JWT_SECRET);
    }
    catch {
        res.status(401).json({ error: 'Invalid or expired token' });
        return;
    }
    try {
        const userRes = await pgPool.query(`SELECT is_active, role
       FROM users
       WHERE id = $1 AND company_id = $2`, [decoded.userId, decoded.companyId]);
        const user = userRes.rows[0];
        if (!user || !user.is_active) {
            res.status(401).json({ error: 'Account is inactive or no longer authorized' });
            return;
        }
        const siteRes = await pgPool.query(`SELECT us.site_id
       FROM user_sites us
       JOIN sites s ON s.id = us.site_id
       WHERE us.user_id = $1 AND s.company_id = $2`, [decoded.userId, decoded.companyId]);
        req.auth = {
            userId: decoded.userId,
            companyId: decoded.companyId,
            role: user.role,
            assignedSiteIds: siteRes.rows.map((r) => r.site_id),
        };
        next();
    }
    catch {
        res.status(500).json({ error: 'Failed to verify session state' });
    }
}
export function requireRoles(...allowed) {
    return (req, res, next) => {
        if (!req.auth || !allowed.includes(req.auth.role)) {
            res.status(403).json({ error: 'Insufficient role permissions' });
            return;
        }
        next();
    };
}
export function assertSiteAccess(auth, siteId) {
    if (auth.role === 'ADMINISTRATOR')
        return true;
    return auth.assignedSiteIds.includes(siteId);
}
