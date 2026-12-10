
import 'dotenv/config';
import assert from 'node:assert/strict';
import express from 'express';
import { AddressInfo } from 'node:net';

import { pgPool, redis } from '../Src/config/db';
import { signToken } from '../Src/middleware/auth';
import receiptsRoutes from '../Src/routes/v1/receipts.routes';

async function main(): Promise<void> {
  const runId = `po-verify-${Date.now()}`;

  let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;

  try {
    console.log('[PO Test] Creating test records...');

    // 1. Create test company
    const companyRes = await pgPool.query(
      `INSERT INTO companies (code, name, is_active)
       VALUES ($1, $2, TRUE)
       RETURNING id`,
      [`PO_${Date.now()}`, `PO Test ${runId}`],
    );

    const companyId = companyRes.rows[0].id;

    // 2. Create central store
    const siteRes = await pgPool.query(
      `INSERT INTO sites (company_id, code, name, site_type, is_active)
       VALUES ($1, $2, $3, 'CENTRAL', TRUE)
       RETURNING id`,
      [companyId, `SITE-${Date.now()}`, 'PO Test Central Store'],
    );

    const siteId = siteRes.rows[0].id;

    // 3. Create administrator
    const userRes = await pgPool.query(
      `INSERT INTO users
       (company_id, email, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, 'ADMINISTRATOR', TRUE)
       RETURNING id`,
      [
        companyId,
        `po-test-${Date.now()}@zenmark.test`,
        'PO Test Administrator',
        '$2b$10$placeholderhashverifyonly',
      ],
    );

    const userId = userRes.rows[0].id;

    // 4. Create non-serialized product
    const productRes = await pgPool.query(
      `INSERT INTO products
       (company_id, item_code, sku, brand, category, model_name, is_serialized)
       VALUES ($1, $2, $3, $4, $5, $6, FALSE)
       RETURNING id`,
      [
        companyId,
        `ITEM-${runId}`,
        `SKU-${runId}`,
        'Test Brand',
        'ACCESSORY',
        'Test Product',
      ],
    );

    const productId = productRes.rows[0].id;

    // 5. Create purchase order
    const poRes = await pgPool.query(
      `INSERT INTO purchase_orders
       (company_id, site_id, po_number, supplier_name)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [companyId, siteId, `PO-${runId}`, 'Test Supplier'],
    );

    const poId = poRes.rows[0].id;

    // 6. Add 5 ordered units
    await pgPool.query(
      `INSERT INTO po_lines (po_id, product_id, ordered_qty)
       VALUES ($1, $2, 5)`,
      [poId, productId],
    );

    // 7. Start a local API server
    const app = express();
    app.use(express.json());
    app.use('/api/v1/receipts', receiptsRoutes);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1/receipts`;

    const token = signToken({
      userId,
      companyId,
      role: 'ADMINISTRATOR',
      assignedSiteIds: [],
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // TEST 1: Receive 3 out of 5 units
    const firstReceipt = await fetch(baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        poId,
        productId,
        quantity: 3,
      }),
    });

    assert.equal(firstReceipt.status, 201);

    const firstBody = await firstReceipt.json() as {
      totalReceivedQty: number;
      orderedQty: number;
      remainingQty: number;
    };

    assert.equal(firstBody.totalReceivedQty, 3);
    assert.equal(firstBody.orderedQty, 5);
    assert.equal(firstBody.remainingQty, 2);

    console.log('[PO Test] Partial receipt: 3 received, 2 remaining (PASS)');

    // Check the purchase order GET API
    const getResponse = await fetch(`${baseUrl}/purchase-orders`, {
      headers,
    });

    assert.equal(getResponse.status, 200);

    const getBody = await getResponse.json() as {
      items: Array<{
        id: string;
        status: string;
        lines: Array<{
          productId: string;
          orderedQty: number;
          receivedQty: number;
          remainingQty: number;
        }>;
      }>;
    };

    const testPO = getBody.items.find((po) => po.id === poId);

    assert.ok(testPO, 'Purchase order should appear in the GET response');
    assert.equal(testPO.status, 'PARTIAL');

    const testLine = testPO.lines.find(
      (line) => line.productId === productId,
    );

    assert.ok(testLine, 'Purchase order product line should exist');
    assert.equal(testLine.orderedQty, 5);
    assert.equal(testLine.receivedQty, 3);
    assert.equal(testLine.remainingQty, 2);

    console.log('[PO Test] GET API shows 2 units remaining (PASS)');

    // TEST 2: Try receiving another 3 units
    const secondReceipt = await fetch(baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        poId,
        productId,
        quantity: 3,
      }),
    });

    assert.equal(secondReceipt.status, 422);

    const secondBody = await secondReceipt.json() as {
      error: string;
      alreadyReceivedQty: number;
      attemptedQty: number;
    };

    assert.equal(secondBody.alreadyReceivedQty, 3);
    assert.equal(secondBody.attemptedQty, 3);

    console.log('[PO Test] Over-receipt rejected with 422 (PASS)');

    // Verify the failed receipt did not change the database
    const finalRes = await pgPool.query(
      `SELECT ordered_qty, received_qty
       FROM po_lines
       WHERE po_id = $1 AND product_id = $2`,
      [poId, productId],
    );

    assert.equal(finalRes.rows[0].ordered_qty, 5);
    assert.equal(finalRes.rows[0].received_qty, 3);

    console.log('[PO Test] Database remains at 3 received out of 5 (PASS)');

    console.log('\nALL PURCHASE ORDER RECEIVING TESTS PASSED!');
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    await pgPool.end();
    await redis.quit().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('[PO Test] FAILED:', err);
  process.exit(1);
});