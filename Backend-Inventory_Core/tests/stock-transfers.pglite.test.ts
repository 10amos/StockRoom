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
import ledger from '../Src/routes/v1/ledger.routes';
import stock from '../Src/routes/v1/stock.routes';
import transfers from '../Src/routes/v1/transfers.routes';

describe('two-step stock transfers', () => {
  const db = new PGlite();
  const app = express();
  const companyId = randomUUID();
  const userId = randomUUID();
  const sourceSiteId = randomUUID();
  const destinationSiteId = randomUUID();
  const sourceLocationId = randomUUID();
  const destinationLocationId = randomUUID();
  let token: string;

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

    await db.query(`INSERT INTO companies (id, code, name) VALUES ($1, 'TEST', 'Test')`, [companyId]);
    await db.query(
      `INSERT INTO users (id, company_id, email, full_name, password_hash, role)
       VALUES ($1, $2, 'test@example.test', 'Test', 'unused', 'ADMINISTRATOR')`,
      [userId, companyId],
    );
    for (const [siteId, locationId, code] of [
      [sourceSiteId, sourceLocationId, 'SOURCE'],
      [destinationSiteId, destinationLocationId, 'DEST'],
    ]) {
      await db.query(
        `INSERT INTO sites (id, company_id, code, name, site_type)
         VALUES ($1, $2, $3, $3, 'STORE')`,
        [siteId, companyId, code],
      );
      await db.query(
        `INSERT INTO locations (id, company_id, site_id, code, name, is_default)
         VALUES ($1, $2, $3, 'MAIN', 'Main', TRUE)`,
        [locationId, companyId, siteId],
      );
    }
    app.use(express.json());
    app.use('/transfers', transfers);
    app.use('/ledger', ledger);
    app.use('/stock', stock);
    token = signToken({ userId, companyId, role: 'ADMINISTRATOR', assignedSiteIds: [] });
  }, 30000);

  afterAll(async () => db.close());

  async function createDraft(extraUnit = false, toSiteId = destinationSiteId, seedLegacy = true) {
    const productId = randomUUID();
    const variantId = randomUUID();
    const unitId = randomUUID();
    const sku = `T-${productId}`;
    await db.query(
      `INSERT INTO products (id, company_id, item_code, sku, brand, category, model_name, is_serialized)
       VALUES ($1, $2, $3, $3, 'Test', 'Smartphone', 'Test', TRUE)`,
      [productId, companyId, sku],
    );
    await db.query(
      `INSERT INTO item_variants (id, company_id, product_id, item_code, sku, variant_name, is_serialized)
       VALUES ($1, $2, $3, $4, $4, 'Test', TRUE)`,
      [variantId, companyId, productId, sku],
    );
    for (const id of extraUnit ? [unitId, randomUUID()] : [unitId]) {
      await db.query(
        `INSERT INTO inventory_units (id, company_id, product_id, site_id, location_id, serial_number, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'AVAILABLE')`,
        [id, companyId, productId, sourceSiteId, sourceLocationId, `SERIAL-${id}`],
      );
      await db.query(
        `INSERT INTO stock_movements (company_id, site_id, location_id, item_variant_id, product_id,
           movement_type, stock_status, delta_qty, unit_id, actor_user_id)
         VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 'SEALED', 1, $6, $7)`,
        [companyId, sourceSiteId, sourceLocationId, variantId, productId, id, userId],
      );
    }
    if (seedLegacy) {
      const quantity = extraUnit ? 2 : 1;
      await db.query(
        `INSERT INTO stock_ledger (company_id, product_id, site_id, txn_type, quantity_delta, running_balance, actor_user_id)
         VALUES ($1, $2, $3, 'RECEIPT', $4, $4, $5)`,
        [companyId, productId, sourceSiteId, quantity, userId],
      );
    }
    const draft = await request(app).post('/transfers').auth(token, { type: 'bearer' }).send({
      transferNo: `TRANSFER-${randomUUID()}`,
      fromSiteId: sourceSiteId,
      toSiteId,
      items: [{ productId, unitId, quantity: 1 }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body.transfer.status).toBe('draft');
    expect(draft.body.transfer.stockInTransit).toBe(0);
    const id: string = draft.body.transfer.id;
    const detail = await request(app).get(`/transfers/${id}`).auth(token, { type: 'bearer' });
    expect(detail.status).toBe(200);
    expect(detail.body.items).toHaveLength(1);
    return { id, productId, unitId, itemId: String(detail.body.items[0].transferItemId) };
  }

  async function bucket(productId: string, siteId: string, locationId: string | undefined, stockStatus: string) {
    const query: Record<string, string> = { productId, siteId, stockStatus };
    if (locationId) query.locationId = locationId;
    const response = await request(app).get('/ledger/stock-on-hand').query(query).auth(token, { type: 'bearer' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.items.reduce((total: number, row: { quantity: number }) => total + row.quantity, 0);
  }

  async function movementCount(unitId: string) {
    const result = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM stock_movements WHERE company_id = $1 AND unit_id = $2',
      [companyId, unitId],
    );
    return result.rows[0].count;
  }

  async function legacyBalance(productId: string, siteId: string) {
    const result = await db.query<{ balance: number }>(
      `SELECT running_balance AS balance FROM stock_ledger WHERE company_id = $1 AND product_id = $2 AND site_id = $3
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [companyId, productId, siteId],
    );
    return result.rows[0]?.balance ?? 0;
  }

  async function expectReconciled(productId: string) {
    const response = await request(app).get('/ledger/stock-on-hand').query({ includeReconciliation: 'true' })
      .auth(token, { type: 'bearer' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.reconciliation.discrepancies.filter((entry: { productId: string }) => entry.productId === productId)).toEqual([]);
  }

  it('has transfer and ledger timestamps plus lowercase draft status after migrations', async () => {
    const columns = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('transfers', 'stock_ledger')
         AND column_name = 'created_at'
       ORDER BY table_name`,
    );
    expect(columns.rows.map((row) => row.table_name)).toEqual(['stock_ledger', 'transfers']);

    const statusConstraint = await db.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conrelid = 'transfers'::regclass
         AND conname = 'transfers_status_check'`,
    );
    expect(statusConstraint.rows[0]?.definition).toContain("'draft'");
    expect(statusConstraint.rows[0]?.definition).toContain("'dispatched'");
  });

  it('can safely rerun the transfer and ledger timestamp repair migration', async () => {
    const migration = readFileSync(
      join(process.cwd(), 'migrations', '013_repair_transfer_ledger_timestamps.sql'),
      'utf8',
    );
    await db.exec(migration);

    const columns = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('transfers', 'stock_ledger')
         AND column_name = 'created_at'
       ORDER BY table_name`,
    );
    expect(columns.rows.map((row) => row.table_name)).toEqual(['stock_ledger', 'transfers']);
  });

  it('moves exactly one unit from its source location to transit, then to the destination', async () => {
    const transfer = await createDraft(true);
    expect(await bucket(transfer.productId, sourceSiteId, sourceLocationId, 'SEALED')).toBe(2);
    expect(await bucket(transfer.productId, destinationSiteId, destinationLocationId, 'SEALED')).toBe(0);

    const dispatch = await request(app).post(`/transfers/${transfer.id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatch.status, JSON.stringify(dispatch.body)).toBe(200);
    expect(dispatch.body.transfer.status).toBe('dispatched');
    expect(dispatch.body.stockInTransit).toBe(1);
    expect(await bucket(transfer.productId, sourceSiteId, sourceLocationId, 'SEALED')).toBe(1);
    expect(await bucket(transfer.productId, sourceSiteId, undefined, 'IN_TRANSIT')).toBe(1);
    expect(await legacyBalance(transfer.productId, sourceSiteId)).toBe(1);
    await expectReconciled(transfer.productId);
    expect(await bucket(transfer.productId, destinationSiteId, destinationLocationId, 'SEALED')).toBe(0);
    const inTransitUnit = await db.query(
      'SELECT status, site_id, location_id FROM inventory_units WHERE company_id = $1 AND id = $2',
      [companyId, transfer.unitId],
    );
    expect(inTransitUnit.rows[0]).toMatchObject({ status: 'IN_TRANSIT', site_id: null, location_id: null });
    const dispatchDetail = await request(app).get(`/transfers/${transfer.id}`).auth(token, { type: 'bearer' });
    expect(dispatchDetail.body.transfer.stockInTransit).toBe(1);
    const transitStock = await request(app).get('/stock').query({ productId: transfer.productId }).auth(token, { type: 'bearer' });
    expect(transitStock.body.inTransit).toBe(1);

    const receipt = await request(app).post(`/transfers/${transfer.id}/receive`).auth(token, { type: 'bearer' })
      .send({ items: [{ transferItemId: transfer.itemId, receivedQty: 1 }] });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    expect(receipt.body).toMatchObject({ status: 'received', stockInTransit: 0 });
    expect(await bucket(transfer.productId, sourceSiteId, sourceLocationId, 'SEALED')).toBe(1);
    expect(await bucket(transfer.productId, sourceSiteId, undefined, 'IN_TRANSIT')).toBe(0);
    expect(await bucket(transfer.productId, destinationSiteId, destinationLocationId, 'SEALED')).toBe(1);
    expect(await legacyBalance(transfer.productId, destinationSiteId)).toBe(1);
    await expectReconciled(transfer.productId);
    const receivedUnit = await db.query(
      'SELECT status, site_id, location_id FROM inventory_units WHERE company_id = $1 AND id = $2',
      [companyId, transfer.unitId],
    );
    expect(receivedUnit.rows[0]).toMatchObject({
      status: 'SEALED', site_id: destinationSiteId, location_id: destinationLocationId,
    });
    const receivedDetail = await request(app).get(`/transfers/${transfer.id}`).auth(token, { type: 'bearer' });
    expect(receivedDetail.body.transfer.stockInTransit).toBe(0);
    const finalStock = await request(app).get('/stock').query({ productId: transfer.productId }).auth(token, { type: 'bearer' });
    expect(finalStock.body.inTransit).toBe(0);
  }, 30000);

  it('rejects receiving a draft without touching its unit or ledger', async () => {
    const transfer = await createDraft();
    const before = await movementCount(transfer.unitId);
    const response = await request(app).post(`/transfers/${transfer.id}/receive`).auth(token, { type: 'bearer' })
      .send({ items: [{ transferItemId: transfer.itemId, receivedQty: 1 }] });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatch(/draft.*only dispatched/i);
    expect(await movementCount(transfer.unitId)).toBe(before);
    expect(await bucket(transfer.productId, sourceSiteId, sourceLocationId, 'SEALED')).toBe(1);
    const detail = await request(app).get(`/transfers/${transfer.id}`).auth(token, { type: 'bearer' });
    expect(detail.body.transfer).toMatchObject({ status: 'draft', stockInTransit: 0 });
  });

  it('rejects duplicate dispatch and receipt without posting extra movements', async () => {
    const transfer = await createDraft();
    const dispatch = await request(app).post(`/transfers/${transfer.id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatch.status, JSON.stringify(dispatch.body)).toBe(200);
    const afterDispatch = await movementCount(transfer.unitId);
    const repeatDispatch = await request(app).post(`/transfers/${transfer.id}/dispatch`).auth(token, { type: 'bearer' });
    expect(repeatDispatch.status).toBe(409);
    expect(repeatDispatch.body.error).toMatch(/dispatched.*only draft/i);
    expect(await movementCount(transfer.unitId)).toBe(afterDispatch);

    const payload = { items: [{ transferItemId: transfer.itemId, receivedQty: 1 }] };
    const receipt = await request(app).post(`/transfers/${transfer.id}/receive`).auth(token, { type: 'bearer' }).send(payload);
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    const afterReceipt = await movementCount(transfer.unitId);
    const repeatReceipt = await request(app).post(`/transfers/${transfer.id}/receive`).auth(token, { type: 'bearer' }).send(payload);
    expect(repeatReceipt.status).toBe(409);
    expect(repeatReceipt.body.error).toMatch(/received.*only dispatched/i);
    const dispatchReceived = await request(app).post(`/transfers/${transfer.id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatchReceived.status).toBe(409);
    expect(dispatchReceived.body.error).toMatch(/received.*only draft/i);
    expect(await movementCount(transfer.unitId)).toBe(afterReceipt);
    expect(await bucket(transfer.productId, destinationSiteId, destinationLocationId, 'SEALED')).toBe(1);
  });

  it('rejects over-receipt and duplicate item entries while keeping stock in transit', async () => {
    const transfer = await createDraft();
    const dispatch = await request(app).post(`/transfers/${transfer.id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatch.status, JSON.stringify(dispatch.body)).toBe(200);
    const before = await movementCount(transfer.unitId);
    const overReceipt = await request(app).post(`/transfers/${transfer.id}/receive`).auth(token, { type: 'bearer' })
      .send({ items: [{ transferItemId: transfer.itemId, receivedQty: 2 }] });
    expect(overReceipt.status).toBe(400);
    expect(overReceipt.body.error).toMatch(/cannot exceed/i);
    const duplicate = await request(app).post(`/transfers/${transfer.id}/receive`).auth(token, { type: 'bearer' })
      .send({ items: [{ transferItemId: transfer.itemId, receivedQty: 1 }, { transferItemId: transfer.itemId, receivedQty: 1 }] });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error).toMatch(/each transfer item exactly once/i);
    expect(await movementCount(transfer.unitId)).toBe(before);
    expect(await bucket(transfer.productId, sourceSiteId, undefined, 'IN_TRANSIT')).toBe(1);
    expect(await bucket(transfer.productId, destinationSiteId, destinationLocationId, 'SEALED')).toBe(0);
  });

  it('rolls back receipt if the destination has no default location', async () => {
    const siteId = randomUUID();
    await db.query(
      `INSERT INTO sites (id, company_id, code, name, site_type)
       VALUES ($1, $2, $3, 'No default location', 'STORE')`,
      [siteId, companyId, `NO-${siteId.slice(0, 8)}`],
    );
    const transfer = await createDraft(false, siteId);
    const dispatch = await request(app).post(`/transfers/${transfer.id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatch.status, JSON.stringify(dispatch.body)).toBe(200);
    const before = await movementCount(transfer.unitId);
    const receipt = await request(app).post(`/transfers/${transfer.id}/receive`).auth(token, { type: 'bearer' })
      .send({ items: [{ transferItemId: transfer.itemId, receivedQty: 1 }] });
    expect(receipt.status).toBe(409);
    expect(receipt.body.error).toMatch(/no active default location/i);
    expect(await movementCount(transfer.unitId)).toBe(before);
    expect(await bucket(transfer.productId, sourceSiteId, undefined, 'IN_TRANSIT')).toBe(1);
    const detail = await request(app).get(`/transfers/${transfer.id}`).auth(token, { type: 'bearer' });
    expect(detail.body.transfer).toMatchObject({ status: 'dispatched', stockInTransit: 1 });
    expect(detail.body.items[0].receivedQty).toBeNull();
  });

  it('updates legacy balances for multiple serialized units of the same product', async () => {
    const first = await createDraft(true);
    const units = await db.query<{ id: string }>(
      'SELECT id FROM inventory_units WHERE company_id = $1 AND product_id = $2 ORDER BY id',
      [companyId, first.productId],
    );
    const draft = await request(app).post('/transfers').auth(token, { type: 'bearer' }).send({
      transferNo: `MULTI-${randomUUID()}`, fromSiteId: sourceSiteId, toSiteId: destinationSiteId,
      items: units.rows.map(({ id }) => ({ productId: first.productId, unitId: id })),
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.transfer.id;
    const detail = await request(app).get(`/transfers/${id}`).auth(token, { type: 'bearer' });
    const dispatch = await request(app).post(`/transfers/${id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatch.status, JSON.stringify(dispatch.body)).toBe(200);
    expect(await legacyBalance(first.productId, sourceSiteId)).toBe(0);
    await expectReconciled(first.productId);
    const receipt = await request(app).post(`/transfers/${id}/receive`).auth(token, { type: 'bearer' })
      .send({ items: detail.body.items.map((item: { transferItemId: string }) => ({ transferItemId: item.transferItemId, receivedQty: 1 })) });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    expect(await legacyBalance(first.productId, destinationSiteId)).toBe(2);
    const audit = await db.query<{ unit_id: string; txn_type: string }>(
      `SELECT unit_id, txn_type FROM stock_ledger WHERE company_id = $1 AND product_id = $2 AND txn_type IN ('TRANSFER_OUT', 'TRANSFER_IN')`,
      [companyId, first.productId],
    );
    expect(audit.rows).toHaveLength(4);
    expect(new Set(audit.rows.map((row) => row.unit_id))).toEqual(new Set(units.rows.map((unit) => unit.id)));
    await expectReconciled(first.productId);
  });

  it('rejects serialized dispatch when the legacy balance is inconsistent and rolls back movements', async () => {
    const transfer = await createDraft(false, destinationSiteId, false);
    const before = await movementCount(transfer.unitId);
    const dispatch = await request(app).post(`/transfers/${transfer.id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatch.status).toBe(409);
    expect(dispatch.body.error).toMatch(/origin site ledger/i);
    expect(await movementCount(transfer.unitId)).toBe(before);
    const unit = await db.query<{ status: string }>('SELECT status FROM inventory_units WHERE id = $1', [transfer.unitId]);
    expect(unit.rows[0].status).toBe('AVAILABLE');
  });

  it('transfers multiple quantity lines from named and unassigned locations to the destination default', async () => {
    const productId = randomUUID();
    const variantId = randomUUID();
    const secondLocationId = randomUUID();
    const sku = `Q-${productId}`;
    await db.query(
      `INSERT INTO locations (id, company_id, site_id, code, name) VALUES ($1, $2, $3, $4, 'Second')`,
      [secondLocationId, companyId, sourceSiteId, `BIN-${secondLocationId.slice(0, 8)}`],
    );
    await db.query(
      `INSERT INTO products (id, company_id, item_code, sku, brand, category, model_name, is_serialized)
       VALUES ($1, $2, $3, $3, 'Test', 'Accessory', 'Test', FALSE)`,
      [productId, companyId, sku],
    );
    await db.query(
      `INSERT INTO item_variants (id, company_id, product_id, item_code, sku, variant_name, is_serialized)
       VALUES ($1, $2, $3, $4, $4, 'Test', FALSE)`,
      [variantId, companyId, productId, sku],
    );
    for (const [locationId, quantity] of [[sourceLocationId, 4], [secondLocationId, 3], [null, 2]] as const) {
      await db.query(
        `INSERT INTO stock_movements (company_id, site_id, location_id, item_variant_id, product_id,
         movement_type, stock_status, delta_qty, actor_user_id) VALUES ($1, $2, $3, $4, $5, 'RECEIPT', 'SEALED', $6, $7)`,
        [companyId, sourceSiteId, locationId, variantId, productId, quantity, userId],
      );
    }
    await db.query(
      `INSERT INTO stock_ledger (company_id, product_id, site_id, txn_type, quantity_delta, running_balance, actor_user_id)
       VALUES ($1, $2, $3, 'RECEIPT', 9, 9, $4)`,
      [companyId, productId, sourceSiteId, userId],
    );
    const base = { fromSiteId: sourceSiteId, toSiteId: destinationSiteId };
    const badDraft = await request(app).post('/transfers').auth(token, { type: 'bearer' }).send({
      ...base, transferNo: `BAD-${randomUUID()}`,
      items: [{ productId, sourceLocationId: destinationLocationId, quantity: 1 }],
    });
    expect(badDraft.status).toBe(400);

    const insufficientDraft = await request(app).post('/transfers').auth(token, { type: 'bearer' }).send({
      ...base, transferNo: `SHORT-${randomUUID()}`,
      items: [{ productId, sourceLocationId, quantity: 5 }],
    });
    expect(insufficientDraft.status).toBe(201);
    const insufficient = await request(app).post(`/transfers/${insufficientDraft.body.transfer.id}/dispatch`)
      .auth(token, { type: 'bearer' });
    expect(insufficient.status).toBe(409);
    expect(insufficient.body.error).toMatch(/insufficient derived stock/i);
    expect(await legacyBalance(productId, sourceSiteId)).toBe(9);
    expect(await bucket(productId, sourceSiteId, sourceLocationId, 'SEALED')).toBe(4);
    const unchanged = await request(app).get(`/transfers/${insufficientDraft.body.transfer.id}`).auth(token, { type: 'bearer' });
    expect(unchanged.body.transfer.status).toBe('draft');

    const draft = await request(app).post('/transfers').auth(token, { type: 'bearer' }).send({
      ...base, transferNo: `QTY-${randomUUID()}`,
      items: [
        { productId, sourceLocationId, quantity: 3 },
        { productId, sourceLocationId: secondLocationId, quantity: 2 },
        { productId, quantity: 1 },
      ],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const id = draft.body.transfer.id;
    const detail = await request(app).get(`/transfers/${id}`).auth(token, { type: 'bearer' });
    expect(detail.body.items.map((item: { sourceLocationId: string | null }) => item.sourceLocationId).sort())
      .toEqual([null, sourceLocationId, secondLocationId].sort());
    await db.query('UPDATE locations SET is_active = FALSE WHERE id = $1', [secondLocationId]);
    const inactiveDispatch = await request(app).post(`/transfers/${id}/dispatch`).auth(token, { type: 'bearer' });
    expect(inactiveDispatch.status).toBe(409);
    expect(inactiveDispatch.body.error).toMatch(/source location/i);
    expect(await legacyBalance(productId, sourceSiteId)).toBe(9);
    expect(await bucket(productId, sourceSiteId, sourceLocationId, 'SEALED')).toBe(4);
    await db.query('UPDATE locations SET is_active = TRUE WHERE id = $1', [secondLocationId]);
    const dispatch = await request(app).post(`/transfers/${id}/dispatch`).auth(token, { type: 'bearer' });
    expect(dispatch.status, JSON.stringify(dispatch.body)).toBe(200);
    expect(dispatch.body.stockInTransit).toBe(6);
    expect(await legacyBalance(productId, sourceSiteId)).toBe(3);
    expect(await bucket(productId, sourceSiteId, sourceLocationId, 'SEALED')).toBe(1);
    expect(await bucket(productId, sourceSiteId, secondLocationId, 'SEALED')).toBe(1);
    const unassigned = await db.query<{ quantity: number }>(
      `SELECT SUM(delta_qty)::int AS quantity FROM stock_movements WHERE company_id = $1 AND product_id = $2
       AND site_id = $3 AND location_id IS NULL AND stock_status = 'SEALED'`,
      [companyId, productId, sourceSiteId],
    );
    expect(unassigned.rows[0].quantity).toBe(1);
    await expectReconciled(productId);
    const receipt = await request(app).post(`/transfers/${id}/receive`).auth(token, { type: 'bearer' })
      .send({ items: detail.body.items.map((item: { transferItemId: string; dispatchedQty: number }) =>
        ({ transferItemId: item.transferItemId, receivedQty: item.dispatchedQty })) });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    expect(await bucket(productId, destinationSiteId, destinationLocationId, 'SEALED')).toBe(6);
    expect(await bucket(productId, sourceSiteId, undefined, 'IN_TRANSIT')).toBe(0);
    expect(await legacyBalance(productId, destinationSiteId)).toBe(6);
    await expectReconciled(productId);
  });

  it('lists only transferable units', async () => {
    const transfer = await createDraft(true);
    for (const [status, needsCorrection] of [['DEMO', false], ['OPEN_BOX', false], ['SEALED', true]] as const) {
      const id = randomUUID();
      await db.query(
        `INSERT INTO inventory_units (id, company_id, product_id, site_id, location_id, serial_number, status, needs_correction)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, companyId, transfer.productId, sourceSiteId, sourceLocationId, `SERIAL-${id}`, status, needsCorrection],
      );
    }
    const response = await request(app).get('/transfers/available-units')
      .query({ siteId: sourceSiteId, productId: transfer.productId }).auth(token, { type: 'bearer' });
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(2);
    expect(response.body.items.some((unit: { unitId: string }) => unit.unitId === transfer.unitId)).toBe(true);
  });
});
