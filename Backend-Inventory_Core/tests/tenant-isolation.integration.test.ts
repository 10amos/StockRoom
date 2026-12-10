import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('PostgreSQL tenant isolation and unit lifecycle', () => {
  const app = express();
  const a = { company: randomUUID(), user: randomUUID(), site: randomUUID(), location: randomUUID(), product: randomUUID() };
  const b = { company: randomUUID(), user: randomUUID(), site: randomUUID(), location: randomUUID(), product: randomUUID(), variant: randomUUID(), unit: randomUUID() };
  const serial = `ISOLATION-${randomUUID()}`;
  let tokenA: string;
  let tokenB: string;
  let db: typeof import('../Src/config/db');

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!url.pathname.toLowerCase().endsWith('_test') || process.env.ALLOW_TEST_LEDGER_WRITES !== '1') {
      throw new Error('TEST_DATABASE_URL must name a dedicated *_test database and ALLOW_TEST_LEDGER_WRITES must be 1');
    }
    process.env.DATABASE_URL = databaseUrl;
    db = await import('../Src/config/db');
    const { signToken } = await import('../Src/middleware/auth');
    const products = (await import('../Src/routes/v1/products.routes')).default;
    const stock = (await import('../Src/routes/v1/stock.routes')).default;
    const units = (await import('../Src/routes/v1/units.routes')).default;
    const ledger = (await import('../Src/routes/v1/ledger.routes')).default;
    app.use(express.json());
    app.use('/products', products);
    app.use('/stock', stock);
    app.use('/units', units);
    app.use('/ledger', ledger);

    for (const tenant of [a, b]) {
      await db.pgPool.query('INSERT INTO companies (id, code, name) VALUES ($1, $2, $3)', [tenant.company, tenant.company.slice(0, 30), 'Integration test']);
      await db.pgPool.query(
        `INSERT INTO users (id, company_id, email, full_name, password_hash, role)
         VALUES ($1, $2, $3, 'Integration test', 'unused', 'ADMINISTRATOR')`,
        [tenant.user, tenant.company, `${tenant.user}@example.test`],
      );
      await db.pgPool.query(
        `INSERT INTO sites (id, company_id, code, name, site_type) VALUES ($1, $2, 'TEST', 'Test', 'STORE')`,
        [tenant.site, tenant.company],
      );
      await db.pgPool.query(
        `INSERT INTO locations (id, company_id, site_id, code, name, is_default)
         VALUES ($1, $2, $3, 'TEST', 'Test', TRUE)`,
        [tenant.location, tenant.company, tenant.site],
      );
      await db.pgPool.query(
        `INSERT INTO products (id, company_id, item_code, sku, brand, category, model_name, is_serialized)
         VALUES ($1, $2, 'TEST', 'TEST', 'Test', 'Smartphone', 'Test', TRUE)`,
        [tenant.product, tenant.company],
      );
    }
    await db.pgPool.query(
      `INSERT INTO item_variants (id, company_id, product_id, item_code, sku, variant_name, is_serialized)
       VALUES ($1, $2, $3, 'TEST', 'TEST', 'Test', TRUE)`,
      [b.variant, b.company, b.product],
    );
    await db.pgPool.query(
      `INSERT INTO inventory_units (id, company_id, product_id, site_id, location_id, serial_number, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'AVAILABLE')`,
      [b.unit, b.company, b.product, b.site, b.location, serial],
    );
    await db.pgPool.query(
      `INSERT INTO stock_movements (company_id, site_id, location_id, item_variant_id, product_id,
         movement_type, stock_status, delta_qty, unit_id, actor_user_id)
       VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 'SEALED', 1, $6, $7)`,
      [b.company, b.site, b.location, b.variant, b.product, b.unit, b.user],
    );
    tokenA = signToken({ userId: a.user, companyId: a.company, role: 'ADMINISTRATOR', assignedSiteIds: [] });
    tokenB = signToken({ userId: b.user, companyId: b.company, role: 'ADMINISTRATOR', assignedSiteIds: [] });
  });

  afterAll(async () => {
    if (db) {
      db.redis.disconnect();
      await db.pgPool.end();
    }
  });

  it('only exposes stock belonging to the authenticated company', async () => {
    const own = await request(app).get('/stock').query({ productId: b.product }).auth(tokenB, { type: 'bearer' });
    expect(own.status).toBe(200);
    expect(own.body.sites[0].sellable_qty).toBe(1);
    const foreign = await request(app).get('/stock').query({ productId: b.product, companyId: b.company }).auth(tokenA, { type: 'bearer' });
    expect([403, 404]).toContain(foreign.status);
  });

  it('does not disclose another tenant’s serial or unit history', async () => {
    const own = await request(app).get('/products').query({ search: serial }).auth(tokenB, { type: 'bearer' });
    expect(own.body.matchedUnits).toHaveLength(1);
    const foreign = await request(app).get('/products').query({ search: serial, companyId: b.company }).auth(tokenA, { type: 'bearer' });
    expect(foreign.status).toBe(200);
    expect(foreign.body.matchedUnits).toEqual([]);
    expect(foreign.body.items).toEqual([]);
    const history = await request(app).get(`/units/${b.unit}/history`).auth(tokenA, { type: 'bearer' });
    expect([403, 404]).toContain(history.status);
  });

  it('does not disclose another tenant’s movements or ledger balances', async () => {
    for (const path of ['/ledger/movements', '/ledger/stock-on-hand']) {
      const own = await request(app).get(path).query({ productId: b.product }).auth(tokenB, { type: 'bearer' });
      expect(own.status).toBe(200);
      expect(own.body.items).toHaveLength(1);
      const foreign = await request(app).get(path).query({ productId: b.product, companyId: b.company }).auth(tokenA, { type: 'bearer' });
      expect(foreign.status).toBe(200);
      expect(foreign.body.items).toEqual([]);
    }
  });

  it('blocks manual serialized movements and enforces the faulty-service-return path', async () => {
    const manual = await request(app).post('/ledger/movements').auth(tokenB, { type: 'bearer' })
      .send({ siteId: b.site, productId: b.product, unitId: b.unit, movementType: 'SALE', deltaQty: -1 });
    expect(manual.status).toBe(400);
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
  });
});
