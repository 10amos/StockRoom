import { Router } from 'express';
import { z } from 'zod';
import { pgPool } from '../../config/db';
import { requireAuth } from '../../middleware/auth';

const router = Router();
const uuidSchema = z.string().uuid();

function canAccessAllSites(role: string): boolean {
  return role === 'ADMINISTRATOR' || role === 'CENTRAL_STORE';
}

router.get('/', requireAuth, async (req, res) => {
  const { companyId, role, assignedSiteIds } = req.auth!;
  try {
    const { rows } = await pgPool.query(
      `SELECT id, code, name, site_type AS "siteType", city
       FROM sites
       WHERE company_id = $1 AND is_active = TRUE
         AND ($3::boolean OR id = ANY($2::uuid[]))
       ORDER BY site_type, code`,
      [companyId, assignedSiteIds, canAccessAllSites(role)],
    );
    res.json({ items: rows });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Unable to list sites',
    });
  }
});

router.get('/:siteId/locations', requireAuth, async (req, res) => {
  const { companyId, role, assignedSiteIds } = req.auth!;
  const siteId = uuidSchema.safeParse(req.params.siteId);
  if (!siteId.success) {
    res.status(400).json({ error: 'siteId must be a UUID' });
    return;
  }
  if (!canAccessAllSites(role) && !assignedSiteIds.includes(siteId.data)) {
    res.status(403).json({ error: 'Not authorized for this site' });
    return;
  }

  try {
    const { rows } = await pgPool.query(
      `SELECT id, code, name, location_type AS "locationType", is_default AS "isDefault"
       FROM locations
       WHERE company_id = $1 AND site_id = $2 AND is_active = TRUE
       ORDER BY is_default DESC, code`,
      [companyId, siteId.data],
    );
    res.json({ items: rows });
  } catch (error) {
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Unable to list locations',
    });
  }
});

export default router;
