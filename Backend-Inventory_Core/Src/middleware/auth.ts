import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { pgPool } from '../config/db';

export type UserRole =
  | 'ADMINISTRATOR'
  | 'CENTRAL_STORE'
  | 'SERVICE_ADMIN'
  | 'SERVICE_RETURNS'
  | 'STORE_MANAGER'
  | 'STORE_STAFF'
  | 'VIEWER';

export interface AuthPayload {
  userId: string;
  companyId: string;
  role: UserRole;
  assignedSiteIds: string[];
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthPayload;
    }
  }
}

const JWT_SECRET = process.env.JWT_SECRET || 'stockroom_dev_secret_change_in_prod';

export function signToken(payload: AuthPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '12h' });
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid Authorization header' });
    return;
  }

  let decoded: AuthPayload;
  try {
    const token = header.slice(7);
    decoded = jwt.verify(token, JWT_SECRET) as AuthPayload;
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }

  try {
    const userRes = await pgPool.query<{ is_active: boolean; role: UserRole }>(
      `SELECT is_active, role
       FROM users
       WHERE id = $1 AND company_id = $2`,
      [decoded.userId, decoded.companyId],
    );

    const user = userRes.rows[0];
    if (!user || !user.is_active) {
      res.status(401).json({ error: 'Account is inactive or no longer authorized' });
      return;
    }

    const siteRes = await pgPool.query<{ site_id: string }>(
      `SELECT us.site_id
       FROM user_sites us
       JOIN sites s ON s.id = us.site_id
       WHERE us.user_id = $1 AND s.company_id = $2`,
      [decoded.userId, decoded.companyId],
    );

    req.auth = {
      userId: decoded.userId,
      companyId: decoded.companyId,
      role: user.role,
      assignedSiteIds: siteRes.rows.map((r) => r.site_id),
    };
    next();
  } catch {
    res.status(500).json({ error: 'Failed to verify session state' });
  }
}

export function requireRoles(...allowed: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth || !allowed.includes(req.auth.role)) {
      res.status(403).json({ error: 'Insufficient role permissions' });
      return;
    }
    next();
  };
}

export function assertSiteAccess(auth: AuthPayload, siteId: string): boolean {
  if (auth.role === 'ADMINISTRATOR' || auth.role === 'CENTRAL_STORE') return true;
  return auth.assignedSiteIds.includes(siteId);
}