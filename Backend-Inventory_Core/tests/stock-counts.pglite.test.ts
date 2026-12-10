import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const pool = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn() }));
vi.mock('../Src/config/db', () => ({ pgPool: pool }));

import { signToken } from '../Src/middleware/auth';
import counts from '../Src/routes/v1/counts.routes';

describe('stock count variance reads and approval', () => {
  const db = new PGlite();
  const app = express();
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const userId = randomUUID();
  const siteId = randomUUID();
  const locationId = randomUUID();
  const productId = randomUUID();
  const variantId = randomUUID();
  let adminToken: string;
  let otherToken: string;

  beforeAll(async () => {
    const directory = join(process.cwd(), 'migrations');
    for (const file of readdirSync(directory).filter((name) => name.endsWith('.sql') && !name.startsWith('004')).sort()) {
      await db.exec(readFileSync(join(directory, file), 'utf8')
        .replace('CREATE EXTENSION IF NOT EXISTS "pgcrypto";', ''));
    }
    pool.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const result = await db.query(sql, values);
      return { ...result, rowCount: result.rows.length || result.affectedRows || 0 };
    });
    pool.connect.mockImplementation(async () => ({ query: pool.query, release: () => undefined }));

    await db.query(`INSERT INTO companies (id, code, name) VALUES ($1, 'A', 'A'), ($2, 'B', 'B')`, [companyId, otherCompanyId]);
    await db.query(
      `INSERT INTO users (id, company_id, email, full_name, password_hash, role)
       VALUES ($1, $2, 'admin@example.test', 'Admin', 'unused', 'ADMINISTRATOR')`,
      [userId, companyId],
    );
    await db.query(`INSERT INTO sites (id, company_id, code, name, site_type) VALUES ($1, $2, 'S1', 'Store 1', 'STORE')`, [siteId, companyId]);
    await db.query(
      `INSERT INTO locations (id, company_id, site_id, code, name, is_default) VALUES ($1, $2, $3, 'MAIN', 'Main', TRUE)`,
      [locationId, companyId, siteId],
    );
    await db.query(
      `INSERT INTO products (id, company_id, item_code, sku, brand, category, model_name, is_serialized)
       VALUES ($1, $2, 'P1', 'P1', 'Acme', 'Smartphone', 'Phone', TRUE)`,
      [productId, companyId],
    );
    await db.query(
      `INSERT INTO item_variants (id, company_id, product_id, item_code, sku, variant_name, is_serialized)
       VALUES ($1, $2, $3, 'P1', 'P1', 'Base', TRUE)`,
      [variantId, companyId, productId],
    );
    for (const serial of ['SN-KEEP', 'SN-LOST']) {
      const unitId = randomUUID();
      await db.query(
        `INSERT INTO inventory_units (id, company_id, product_id, site_id, location_id, serial_number, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'AVAILABLE')`,
        [unitId, companyId, productId, siteId, locationId, serial],
      );
      await db.query(
        `INSERT INTO stock_movements (company_id, site_id, location_id, item_variant_id, product_id,
           movement_type, stock_status, delta_qty, unit_id, actor_user_id)
         VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 'SEALED', 1, $6, $7)`,
        [companyId, siteId, locationId, variantId, productId, unitId, userId],
      );
    }
    await db.query(
      `INSERT INTO stock_ledger (company_id, product_id, site_id, txn_type, quantity_delta, running_balance, actor_user_id)
       VALUES ($1, $2, $3, 'RECEIPT', 2, 2, $4)`,
      [companyId, productId, siteId, userId],
    );
    app.use(express.json());
    app.use('/counts', counts);
    adminToken = signToken({ userId, companyId, role: 'ADMINISTRATOR', assignedSiteIds: [] });
    const otherUserId = randomUUID();
    await db.query(
      `INSERT INTO users (id, company_id, email, full_name, password_hash, role)
       VALUES ($1, $2, 'other@example.test', 'Other', 'unused', 'ADMINISTRATOR')`,
      [otherUserId, otherCompanyId],
    );
    otherToken = signToken({ userId: otherUserId, companyId: otherCompanyId, role: 'ADMINISTRATOR', assignedSiteIds: [] });
  }, 30000);

  afterAll(async () => db.close());

  it('exposes variance and an approval preview without changing stock, then applies it on approval', async () => {
    const auth = { type: 'bearer' } as const;
    const draft = await request(app).post('/counts').auth(adminToken, auth).send({
      siteId,
      locationId,
      scopeLabel: 'FLOOR',
      lines: [{ productId, countedQty: 2, countedIdentifiers: ['sn-keep', 'sn-found'] }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id: string = draft.body.countId;

    const draftDetail = await request(app).get(`/counts/${id}`).auth(adminToken, auth);
    expect(draftDetail.body.lines[0]).toMatchObject({ expectedQuantity: null, variance: null, adjustments: [] });

    const submit = await request(app).post(`/counts/${id}/submit`).auth(adminToken, auth);
    expect(submit.body.status).toBe('PENDING_APPROVAL');

    const detail = await request(app).get(`/counts/${id}`).auth(adminToken, auth);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.lines[0]).toMatchObject({
      expectedQuantity: 2,
      countedQuantity: 2,
      variance: 0,
      missingSerials: ['SN-LOST'],
      unexpectedSerials: ['SN-FOUND'],
    });
    expect(detail.body.lines[0].adjustments.map((entry: { kind: string }) => entry.kind).sort())
      .toEqual(['MARK_MISSING', 'REGISTER_FOUND']);

    const pending = await request(app).get('/counts').query({ status: 'PENDING_APPROVAL' }).auth(adminToken, auth);
    expect(pending.body.items.map((item: { id: string }) => item.id)).toContain(id);
    expect(pending.body.items.find((item: { id: string }) => item.id === id).varianceCount).toBe(1);

    const lost = await db.query(`SELECT status FROM inventory_units WHERE serial_number = 'SN-LOST'`);
    expect(lost.rows[0]).toMatchObject({ status: 'AVAILABLE' });

    const foreign = await request(app).get(`/counts/${id}`).auth(otherToken, auth);
    expect(foreign.status).toBe(404);
    const foreignList = await request(app).get('/counts').auth(otherToken, auth);
    expect(foreignList.body.items).toEqual([]);

    const approved = await request(app).post(`/counts/${id}/approve`).auth(adminToken, auth);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const after = await db.query(`SELECT serial_number, status FROM inventory_units WHERE serial_number IN ('SN-LOST', 'SN-FOUND') ORDER BY serial_number`);
    expect(after.rows).toEqual([
      { serial_number: 'SN-FOUND', status: 'AVAILABLE' },
      { serial_number: 'SN-LOST', status: 'MISSING' },
    ]);

    const again = await request(app).post(`/counts/${id}/approve`).auth(adminToken, auth);
    expect(again.status).toBe(409);
  }, 30000);
});
