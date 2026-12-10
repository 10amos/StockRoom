import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const pool = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
}));
vi.mock('../Src/config/db', () => ({ pgPool: pool }));

import { signToken } from '../Src/middleware/auth';
import products from '../Src/routes/v1/products.routes';
import stock from '../Src/routes/v1/stock.routes';
import units from '../Src/routes/v1/units.routes';
import ledger from '../Src/routes/v1/ledger.routes';
import purchaseOrders from '../Src/routes/v1/purchase-orders.routes';

describe('tenant isolation through authenticated HTTP routes', () => {
  const db = new PGlite();
  const app = express();
  const a = { company: randomUUID(), user: randomUUID() };
  const b = { company: randomUUID(), user: randomUUID(), site: randomUUID(), location: randomUUID(), product: randomUUID(), variant: randomUUID(), unit: randomUUID(), po: randomUUID(), poLine: randomUUID() };
  const serial = `PRIVATE-${randomUUID()}`;
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    const directory = join(process.cwd(), 'migrations');
    for (const file of readdirSync(directory).filter((name) => name.endsWith('.sql') && !name.startsWith('004')).sort()) {
      const sql = readFileSync(join(directory, file), 'utf8')
        .replace('CREATE EXTENSION IF NOT EXISTS "pgcrypto";', '');
      await db.exec(sql);
    }
    pool.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const result = await db.query(sql, values);
      return { ...result, rowCount: result.rows.length || result.affectedRows || 0 };
    });
    pool.connect.mockImplementation(async () => ({ query: pool.query, release: () => undefined }));
    for (const tenant of [a, b]) {
      await db.query('INSERT INTO companies (id, code, name) VALUES ($1, $2, $3)', [tenant.company, tenant.company.slice(0, 30), 'Test']);
      await db.query(
        `INSERT INTO users (id, company_id, email, full_name, password_hash, role)
         VALUES ($1, $2, $3, 'Test', 'unused', 'ADMINISTRATOR')`,
        [tenant.user, tenant.company, `${tenant.user}@example.test`],
      );
    }
    await db.query(`INSERT INTO sites (id, company_id, code, name, site_type) VALUES ($1, $2, 'TEST', 'Test', 'STORE')`, [b.site, b.company]);
    await db.query(
      `INSERT INTO locations (id, company_id, site_id, code, name, is_default)
       VALUES ($1, $2, $3, 'TEST', 'Test', TRUE)`, [b.location, b.company, b.site],
    );
    await db.query(
      `INSERT INTO products (id, company_id, item_code, sku, brand, category, model_name, is_serialized)
       VALUES ($1, $2, 'TEST', 'TEST', 'Test', 'Smartphone', 'Test', TRUE)`, [b.product, b.company],
    );
    await db.query(
      `INSERT INTO item_variants (id, company_id, product_id, item_code, sku, variant_name, is_serialized)
       VALUES ($1, $2, $3, 'TEST', 'TEST', 'Test', TRUE)`, [b.variant, b.company, b.product],
    );
    await db.query(
      `INSERT INTO inventory_units (id, company_id, product_id, site_id, location_id, serial_number, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'AVAILABLE')`, [b.unit, b.company, b.product, b.site, b.location, serial],
    );
    await db.query(
      `INSERT INTO stock_movements (company_id, site_id, location_id, item_variant_id, product_id, movement_type,
         stock_status, delta_qty, unit_id, actor_user_id)
       VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 'SEALED', 1, $6, $7)`,
      [b.company, b.site, b.location, b.variant, b.product, b.unit, b.user],
    );
    await db.query(
      `INSERT INTO purchase_orders (id, company_id, site_id, po_number, supplier_name)
       VALUES ($1, $2, $3, 'PO-TEST', 'Test supplier')`,
      [b.po, b.company, b.site],
    );
    await db.query(
      `INSERT INTO po_lines (id, po_id, product_id, ordered_qty, received_qty)
       VALUES ($1, $2, $3, 3, 0)`,
      [b.poLine, b.po, b.product],
    );
    app.use(express.json());
    app.use('/products', products);
    app.use('/stock', stock);
    app.use('/units', units);
    app.use('/ledger', ledger);
    app.use('/purchase-orders', purchaseOrders);
    tokenA = signToken({ userId: a.user, companyId: a.company, role: 'ADMINISTRATOR', assignedSiteIds: [] });
    tokenB = signToken({ userId: b.user, companyId: b.company, role: 'ADMINISTRATOR', assignedSiteIds: [] });
  }, 30000);

  afterAll(async () => db.close());

  it('hides another company’s stock even when companyId is supplied', async () => {
    const own = await request(app).get('/stock').query({ productId: b.product }).auth(tokenB, { type: 'bearer' });
    expect(own.status).toBe(200);
    expect(own.body.sites[0].sellable_qty).toBe(1);
    const foreign = await request(app).get('/stock').query({ productId: b.product, companyId: b.company }).auth(tokenA, { type: 'bearer' });
    expect([403, 404]).toContain(foreign.status);
  });

  it('hides another company’s serial and unit history', async () => {
    const own = await request(app).get('/products').query({ search: serial }).auth(tokenB, { type: 'bearer' });
    expect(own.body.matchedUnits).toHaveLength(1);
    const foreign = await request(app).get('/products').query({ search: serial, companyId: b.company }).auth(tokenA, { type: 'bearer' });
    expect(foreign.status).toBe(200);
    expect(foreign.body.matchedUnits).toEqual([]);
    expect(foreign.body.items).toEqual([]);
    const history = await request(app).get(`/units/${b.unit}/history`).auth(tokenA, { type: 'bearer' });
    expect([403, 404]).toContain(history.status);
  });

  it('hides another company’s movements and ledger stock', async () => {
    for (const path of ['/ledger/movements', '/ledger/stock-on-hand']) {
      const own = await request(app).get(path).query({ productId: b.product }).auth(tokenB, { type: 'bearer' });
      expect(own.status).toBe(200);
      expect(own.body.items).toHaveLength(1);
      const foreign = await request(app).get(path).query({ productId: b.product, companyId: b.company }).auth(tokenA, { type: 'bearer' });
      expect(foreign.status).toBe(200);
      expect(foreign.body.items).toEqual([]);
    }
  });

  it('moves a faulty unit through service before it can return to stock', async () => {
    const premature = await request(app).post(`/units/${b.unit}/return-from-service`).auth(tokenB, { type: 'bearer' })
      .send({ locationId: b.location, outcome: 'REPAIRED' });
    expect(premature.status).toBe(409);
    const faulty = await request(app).post(`/units/${b.unit}/mark-faulty`).auth(tokenB, { type: 'bearer' });
    expect(faulty.status).toBe(200);
    const dispatched = await request(app).post(`/units/${b.unit}/send-to-service-centre`).auth(tokenB, { type: 'bearer' })
      .send({ serviceCentreName: 'Test centre', jobSheetNumber: 'TEST' });
    expect(dispatched.status).toBe(200);
    const returned = await request(app).post(`/units/${b.unit}/return-from-service`).auth(tokenB, { type: 'bearer' })
      .send({ locationId: b.location, outcome: 'REPAIRED' });
    expect(returned.status).toBe(200);
    expect(returned.body.status).toBe('AVAILABLE');
    const balances = await db.query<{ stock_status: string; quantity: number }>(
      `SELECT stock_status, SUM(delta_qty)::int AS quantity FROM stock_movements
       WHERE company_id = $1 AND unit_id = $2 GROUP BY stock_status HAVING SUM(delta_qty) <> 0`,
      [b.company, b.unit],
    );
    expect(balances.rows).toEqual([{ stock_status: 'SEALED', quantity: 1 }]);
  });

  it('scopes PO details by tenant and reflects committed partial receipts', async () => {
    const foreign = await request(app).get(`/purchase-orders/${b.po}`).auth(tokenA, { type: 'bearer' });
    expect(foreign.status).toBe(404);
    const own = await request(app).get(`/purchase-orders/${b.po}`).auth(tokenB, { type: 'bearer' });
    expect(own.status).toBe(200);
    expect(own.body.purchaseOrder).toMatchObject({
      poNumber: 'PO-TEST', supplierName: 'Test supplier', status: 'OPEN', siteId: b.site,
      lines: [{ id: b.poLine, productId: b.product, isSerialized: true, orderedQuantity: 3, receivedQuantity: 0 }],
    });

    const receipt = await request(app).post(`/purchase-orders/${b.po}/receive`).auth(tokenB, { type: 'bearer' })
      .send({ locationId: b.location, lines: [{ poLineId: b.poLine, quantity: 1, units: [{ serialNumber: 'PO-UNIT-1' }] }] });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(201);
    expect(receipt.body).toMatchObject({ status: 'PARTIALLY_RECEIVED', lines: [{ receivedQuantity: 1 }] });
    const movement = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM stock_movements WHERE company_id = $1 AND reference_type = 'PO_RECEIPT' AND reference_id = $2`,
      [b.company, receipt.body.receiptId],
    );
    expect(movement.rows[0].count).toBe(1);
    const refreshed = await request(app).get(`/purchase-orders/${b.po}`).auth(tokenB, { type: 'bearer' });
    expect(refreshed.body.purchaseOrder).toMatchObject({ status: 'PARTIALLY_RECEIVED', lines: [{ receivedQuantity: 1 }] });
    const duplicate = await request(app).post(`/purchase-orders/${b.po}/receive`).auth(tokenB, { type: 'bearer' })
      .send({ locationId: b.location, lines: [{ poLineId: b.poLine, quantity: 1, units: [{ serialNumber: 'po-unit-1' }] }] });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error).toMatch(/already exists/i);
    const over = await request(app).post(`/purchase-orders/${b.po}/receive`).auth(tokenB, { type: 'bearer' })
      .send({ locationId: b.location, lines: [{ poLineId: b.poLine, quantity: 3, units: [
        { serialNumber: 'PO-UNIT-2' }, { serialNumber: 'PO-UNIT-3' }, { serialNumber: 'PO-UNIT-4' },
      ] }] });
    expect(over.status).toBe(400);
    expect(over.body.error).toMatch(/exceeds ordered/i);
  });
});
