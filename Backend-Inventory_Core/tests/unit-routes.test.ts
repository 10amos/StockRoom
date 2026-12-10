import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  status: 'DEMO',
  companyId: '4bc6b6af-0951-4553-a0bc-0f3c1486bf4b',
  unitId: '67110b48-71e4-4724-845d-7dc2752ff466',
  siteId: '2b52d98e-10d7-4964-8e90-2bd23f36a355',
  query: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../Src/config/db', () => ({
  pgPool: {
    query: state.query,
    connect: async () => ({ query: state.query, release: state.release }),
  },
}));
vi.mock('../Src/utils/lock', () => ({
  withRedisLock: async (_key: string, _ttl: number, work: () => Promise<void>) => work(),
}));

import { signToken } from '../Src/middleware/auth';
import units from '../Src/routes/v1/units.routes';

const app = express();
app.use(express.json());
app.use('/units', units);
const token = signToken({
  userId: '995007d0-26ba-4316-9a83-17e95d8ce7e8',
  companyId: state.companyId,
  role: 'ADMINISTRATOR',
  assignedSiteIds: [],
});

describe('unit lifecycle endpoint guards', () => {
  beforeEach(() => {
    state.status = 'DEMO';
    state.query.mockReset();
    state.query.mockImplementation((sql: string) => {
      if (sql.includes('FROM users')) return { rows: [{ is_active: true, role: 'ADMINISTRATOR' }] };
      if (sql.includes('FROM user_sites')) return { rows: [] };
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('FROM inventory_units')) {
        return { rowCount: 1, rows: [{
          id: state.unitId, product_id: 'product', site_id: state.siteId,
          location_id: null, status: state.status, needs_correction: false,
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
  });

  it('rejects selling a demo unit as new', async () => {
    const response = await request(app).post(`/units/${state.unitId}/sell`)
      .auth(token, { type: 'bearer' }).send({ billNumber: 'TEST', saleType: 'NEW' });
    expect(response.status).toBe(422);
    expect(state.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE inventory_units'))).toBe(false);
  });

  it('rejects sending a non-faulty unit to service', async () => {
    state.status = 'AVAILABLE';
    const response = await request(app).post(`/units/${state.unitId}/send-to-service-centre`)
      .auth(token, { type: 'bearer' }).send({ serviceCentreName: 'Test centre', jobSheetNumber: 'TEST' });
    expect(response.status).toBe(409);
    expect(state.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE inventory_units'))).toBe(false);
  });
});
