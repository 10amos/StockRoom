import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../Src/app';
import { pgPool, redis } from '../Src/config/db';

const app = createApp();

describe('Two-Step Stock Transfers (DRAFT -> DISPATCHED -> RECEIVED)', () => {
  const runSuffix = `TR2_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const password = 'TestPassword@123';

  let companyId: string;
  let sourceSiteId: string;
  let destSiteId: string;
  let adminToken: string;
  let laptopProductId: string;
  let accessoryProductId: string;
  let unitId1: string;
  let unitId2: string;

  beforeAll(async () => {
    const code = `TST_${runSuffix}`.slice(0, 32);
    const compRes = await pgPool.query<{ id: string }>(
      `INSERT INTO companies (code, name, is_active) VALUES ($1, $2, TRUE) RETURNING id`,
      [code, `Transfer Test Co ${runSuffix}`],
    );
    companyId = compRes.rows[0].id;

    const srcRes = await pgPool.query<{ id: string }>(
      `INSERT INTO sites (company_id, code, name, site_type, city, is_active)
       VALUES ($1, 'CENTRAL-T', 'Central Warehouse', 'CENTRAL', 'Lagos', TRUE) RETURNING id`,
      [companyId],
    );
    sourceSiteId = srcRes.rows[0].id;

    const dstRes = await pgPool.query<{ id: string }>(
      `INSERT INTO sites (company_id, code, name, site_type, city, is_active)
       VALUES ($1, 'STORE-T', 'Retail Store', 'STORE', 'Abuja', TRUE) RETURNING id`,
      [companyId],
    );
    destSiteId = dstRes.rows[0].id;

    const passwordHash = await bcrypt.hash(password, 10);
    const adminEmail = `tr.admin.${runSuffix}@test.local`;
    await pgPool.query(
      `INSERT INTO users (company_id, email, full_name, password_hash, role, is_active)
       VALUES ($1, $2, 'Transfer Admin', $3, 'ADMINISTRATOR', TRUE)`,
      [companyId, adminEmail, passwordHash],
    );

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: adminEmail, password, companyCode: code });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.token;

    const laptopRes = await pgPool.query<{ id: string }>(
      `INSERT INTO products (
         company_id, sku, item_code, brand, category, model_name, is_serialized
       ) VALUES ($1, $2, $2, 'Dell', 'LAPTOP', 'XPS 13', TRUE) RETURNING id`,
      [companyId, `SKU-XPS-${runSuffix}`],
    );
    laptopProductId = laptopRes.rows[0].id;

    const accRes = await pgPool.query<{ id: string }>(
      `INSERT INTO products (
         company_id, sku, item_code, brand, category, model_name, is_serialized
       ) VALUES ($1, $2, $2, 'Belkin', 'ACCESSORY', 'HDMI Cable', FALSE) RETURNING id`,
      [companyId, `SKU-HDMI-${runSuffix}`],
    );
    accessoryProductId = accRes.rows[0].id;

    const poRes = await pgPool.query<{ id: string }>(
      `INSERT INTO purchase_orders (company_id, site_id, po_number, supplier_name, status)
       VALUES ($1, $2, $3, 'Supplier X', 'OPEN') RETURNING id`,
      [companyId, sourceSiteId, `PO-${runSuffix}`],
    );
    const poId = poRes.rows[0].id;

    await pgPool.query(
      `INSERT INTO po_lines (po_id, product_id, ordered_qty, received_qty)
       VALUES ($1, $2, 5, 0), ($1, $3, 10, 0)`,
      [poId, laptopProductId, accessoryProductId],
    );

    const recLaptop = await request(app)
      .post('/api/v1/receipts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        poId,
        productId: laptopProductId,
        quantity: 2,
        units: [
          { serialNumber: `SN-TR1-${runSuffix}` },
          { serialNumber: `SN-TR2-${runSuffix}` },
        ],
      });
    expect(recLaptop.status).toBe(201);
    unitId1 = recLaptop.body.units[0].id;
    unitId2 = recLaptop.body.units[1].id;

    const recAcc = await request(app)
      .post('/api/v1/receipts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        poId,
        productId: accessoryProductId,
        quantity: 5,
      });
    expect(recAcc.status).toBe(201);
  });

  afterAll(async () => {
    redis.disconnect();
    await pgPool.end();
  });

  it('executes DRAFT -> DISPATCHED -> RECEIVED, deducting source, exposing stockInTransit, and crediting destination', async () => {
    // 1. Create DRAFT transfer (1 serialized laptop + 3 accessories)
    const draftRes = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        transferNo: `TR-2STEP-${runSuffix}`,
        fromSiteId: sourceSiteId,
        toSiteId: destSiteId,
        mode: 'DRAFT',
        items: [
          { productId: laptopProductId, unitId: unitId1, quantity: 1 },
          { productId: accessoryProductId, quantity: 3 },
        ],
      });
    expect(draftRes.status).toBe(201);
    expect(draftRes.body.transfer.status).toBe('DRAFT');
    expect(draftRes.body.transfer.stockInTransit).toBe(0);
    const transferId = draftRes.body.transfer.id;

    // Source stock must NOT be deducted while in DRAFT
    const stockBeforeDispatch = await request(app)
      .get(`/api/v1/stock?productId=${accessoryProductId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stockBeforeDispatch.status).toBe(200);
    expect(stockBeforeDispatch.body.stockInTransit).toBe(0);
    const srcAccBefore = stockBeforeDispatch.body.sites.find((s: { site_id: string }) => s.site_id === sourceSiteId);
    expect(srcAccBefore.sellable_qty).toBe(5);

    // 2. Dispatch DRAFT -> DISPATCHED
    const dispatchRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/dispatch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(dispatchRes.status).toBe(200);
    expect(dispatchRes.body.transfer.status).toBe('DISPATCHED');
    expect(dispatchRes.body.stockInTransit).toBe(4);

    // Verify source stock deducted & stockInTransit exposed for both serialized & accessory
    const laptopStockDuring = await request(app)
      .get(`/api/v1/stock?productId=${laptopProductId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(laptopStockDuring.body.stockInTransit).toBe(1);
    expect(laptopStockDuring.body.sites.find((s: { site_id: string }) => s.site_id === sourceSiteId).sellable_qty).toBe(1);

    const accStockDuring = await request(app)
      .get(`/api/v1/stock?productId=${accessoryProductId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(accStockDuring.body.stockInTransit).toBe(3);
    expect(accStockDuring.body.sites.find((s: { site_id: string }) => s.site_id === sourceSiteId).sellable_qty).toBe(2);

    // Ledger stock-on-hand also exposes IN_TRANSIT
    const transitLedgerDuring = await request(app)
      .get(`/api/v1/ledger/stock-on-hand?siteId=${sourceSiteId}&stockStatus=IN_TRANSIT`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(transitLedgerDuring.status).toBe(200);
    const totalTransitLedger = transitLedgerDuring.body.items.reduce(
      (sum: number, row: { quantity: number }) => sum + row.quantity,
      0,
    );
    expect(totalTransitLedger).toBe(4);

    // Fetch transfer items to get transferItemIds
    const getTransferRes = await request(app)
      .get(`/api/v1/transfers/${transferId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(getTransferRes.status).toBe(200);
    expect(getTransferRes.body.transfer.stockInTransit).toBe(4);
    const transferItems = getTransferRes.body.items as Array<{
      transferItemId: string;
      dispatchedQty: number;
    }>;

    // 3. Receive DISPATCHED -> RECEIVED
    const receiveRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: transferItems.map((item) => ({
          transferItemId: item.transferItemId,
          receivedQty: item.dispatchedQty,
        })),
      });
    expect(receiveRes.status).toBe(200);
    expect(receiveRes.body.status).toBe('RECEIVED');
    expect(receiveRes.body.stockInTransit).toBe(0);

    // Verify stockInTransit is cleared and destination location is credited
    const laptopStockAfter = await request(app)
      .get(`/api/v1/stock?productId=${laptopProductId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(laptopStockAfter.body.stockInTransit).toBe(0);
    expect(laptopStockAfter.body.sites.find((s: { site_id: string }) => s.site_id === destSiteId).sellable_qty).toBe(1);

    const accStockAfter = await request(app)
      .get(`/api/v1/stock?productId=${accessoryProductId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(accStockAfter.body.stockInTransit).toBe(0);
    expect(accStockAfter.body.sites.find((s: { site_id: string }) => s.site_id === destSiteId).sellable_qty).toBe(3);

    const transitLedgerAfter = await request(app)
      .get(`/api/v1/ledger/stock-on-hand?siteId=${sourceSiteId}&stockStatus=IN_TRANSIT`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(transitLedgerAfter.body.items).toEqual([]);
  });

  it('rejects illegal state transitions and invalid edge cases with 400/409/422', async () => {
    // Same origin & destination site -> 400
    const sameSiteRes = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        transferNo: `TR-SAME-${runSuffix}`,
        fromSiteId: sourceSiteId,
        toSiteId: sourceSiteId,
        mode: 'DRAFT',
        items: [{ productId: accessoryProductId, quantity: 1 }],
      });
    expect(sameSiteRes.status).toBe(400);

    // Create a DRAFT transfer
    const draftRes = await request(app)
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        transferNo: `TR-ILL-${runSuffix}`,
        fromSiteId: sourceSiteId,
        toSiteId: destSiteId,
        mode: 'DRAFT',
        items: [{ productId: laptopProductId, unitId: unitId2, quantity: 1 }],
      });
    expect(draftRes.status).toBe(201);
    const transferId = draftRes.body.transfer.id;

    const getRes = await request(app)
      .get(`/api/v1/transfers/${transferId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    const transferItemId = getRes.body.items[0].transferItemId;

    // Illegal: calling /receive on a DRAFT transfer -> 409
    const receiveDraftRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: [{ transferItemId, receivedQty: 1 }],
      });
    expect(receiveDraftRes.status).toBe(409);
    expect(receiveDraftRes.body.error).toMatch(/DRAFT/i);

    // Dispatch DRAFT -> DISPATCHED
    const dispatchRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/dispatch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(dispatchRes.status).toBe(200);

    // Illegal: dispatching an already DISPATCHED transfer -> 409
    const redispatchRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/dispatch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(redispatchRes.status).toBe(409);

    // Illegal: receiving more than dispatchedQty -> 400
    const overReceiveRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: [{ transferItemId, receivedQty: 2 }],
      });
    expect(overReceiveRes.status).toBe(400);

    // Receive DISPATCHED -> RECEIVED
    const receiveOkRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: [{ transferItemId, receivedQty: 1 }],
      });
    expect(receiveOkRes.status).toBe(200);
    expect(receiveOkRes.body.status).toBe('RECEIVED');

    // Illegal: dispatching an already RECEIVED transfer -> 409
    const dispatchReceivedRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/dispatch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(dispatchReceivedRes.status).toBe(409);

    // Illegal: receiving an already RECEIVED transfer -> 409
    const doubleReceiveRes = await request(app)
      .post(`/api/v1/transfers/${transferId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        items: [{ transferItemId, receivedQty: 1 }],
      });
    expect(doubleReceiveRes.status).toBe(409);
  });
});
