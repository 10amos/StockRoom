import 'dotenv/config';
import assert from 'node:assert/strict';
import express from 'express';
import { AddressInfo } from 'node:net';
import { pgPool, redis } from '../Src/config/db';
import { signToken } from '../Src/middleware/auth';
import ledgerRoutes from '../Src/routes/v1/ledger.routes';
import { appendMovement, deriveStockOnHand } from '../Src/services/movement-ledger.service';

async function main(): Promise<void> {
  const runId = `verify-${Date.now()}`;
  console.log(`[verify-ledger] Starting verification (${runId})...`);

  // Ensure an isolated test tenant/site/location/user/variant exists for deterministic assertions
  const companyRes = await pgPool.query<{ id: string }>(
    `INSERT INTO companies (code, name, is_active)
     VALUES ($1, $2, TRUE)
     RETURNING id`,
    [`LV_${Date.now()}`, `Ledger Verify ${runId}`],
  );
  const companyId = companyRes.rows[0].id;

  const siteRes = await pgPool.query<{ id: string }>(
    `INSERT INTO sites (company_id, code, name, site_type, is_active)
     VALUES ($1, 'CENTRAL-01', 'Verify Central Store', 'CENTRAL', TRUE)
     RETURNING id`,
    [companyId],
  );
  const siteId = siteRes.rows[0].id;

  const locRes = await pgPool.query<{ id: string }>(
    `INSERT INTO locations (company_id, site_id, code, name, location_type, is_default)
     VALUES ($1, $2, 'MAIN-FLOOR', 'Verify Main Floor', 'MAIN_FLOOR', TRUE)
     RETURNING id`,
    [companyId, siteId],
  );
  const locationId = locRes.rows[0].id;

  const userRes = await pgPool.query<{ id: string }>(
    `INSERT INTO users (company_id, email, full_name, password_hash, role, is_active)
     VALUES ($1, $2, 'Ledger Verifier', '$2b$10$placeholderhashverifyonly', 'ADMINISTRATOR', TRUE)
     RETURNING id`,
    [companyId, `verifier+${Date.now()}@zenmark.test`],
  );
  const userId = userRes.rows[0].id;

  const prodRes = await pgPool.query<{ id: string }>(
    `INSERT INTO products (company_id, item_code, sku, brand, category, model_name, is_serialized)
     VALUES ($1, $2, $3, 'Apple', 'Smartphone', 'Verify Model', FALSE)
     RETURNING id`,
    [companyId, `ITEM-${runId}`, `SKU-${runId}`],
  );
  const productId = prodRes.rows[0].id;

  const varRes = await pgPool.query<{ id: string }>(
    `INSERT INTO item_variants (company_id, product_id, item_code, sku, variant_name, is_serialized)
     VALUES ($1, $2, $3, $4, 'Verify Variant', FALSE)
     RETURNING id`,
    [companyId, productId, `ITEM-${runId}`, `SKU-${runId}`],
  );
  const itemVariantId = varRes.rows[0].id;

  // 1. Append +10 and -4 movements -> verify actor_user_id, created_at, and derived sum = 6
  const inbound = await appendMovement(pgPool, {
    companyId,
    siteId,
    locationId,
    itemVariantId,
    movementType: 'RECEIPT',
    stockStatus: 'SEALED',
    deltaQty: 10,
    actorUserId: userId,
    referenceType: 'VERIFY',
    referenceId: runId,
    notes: 'Initial +10 inbound',
  });
  assert.equal(inbound.movement.actorUserId, userId);
  assert.ok(inbound.movement.createdAt, 'createdAt should be populated');
  assert.equal(inbound.derivedStockOnHand, 10);

  const outbound = await appendMovement(pgPool, {
    companyId,
    siteId,
    locationId,
    itemVariantId,
    movementType: 'SALE',
    stockStatus: 'SEALED',
    deltaQty: -4,
    actorUserId: userId,
    referenceType: 'VERIFY',
    referenceId: runId,
    notes: 'Outbound -4 sale',
  });
  assert.equal(outbound.movement.actorUserId, userId);
  assert.ok(outbound.movement.createdAt, 'createdAt should be populated');
  assert.equal(outbound.derivedStockOnHand, 6);

  const soh = await deriveStockOnHand(companyId, {
    siteId,
    locationId,
    itemVariantId,
    stockStatus: 'SEALED',
  });
  assert.equal(soh.length, 1);
  assert.equal(soh[0].quantity, 6, 'Derived stock on hand should equal 6');
  console.log('[verify-ledger] 1. +10 and -4 movements -> derived SOH = 6 (PASS)');

  // 2a. Verify DB trigger rejects UPDATE and DELETE on stock_movements
  await assert.rejects(
    async () => {
      await pgPool.query(`UPDATE stock_movements SET delta_qty = 99 WHERE id = $1`, [
        inbound.movement.id,
      ]);
    },
    (err: { code?: string; message?: string }) =>
      err.code === '42501' && Boolean(err.message?.includes('append-only')),
    'DB UPDATE on stock_movements must be rejected by trigger',
  );

  await assert.rejects(
    async () => {
      await pgPool.query(`DELETE FROM stock_movements WHERE id = $1`, [inbound.movement.id]);
    },
    (err: { code?: string; message?: string }) =>
      err.code === '42501' && Boolean(err.message?.includes('append-only')),
    'DB DELETE on stock_movements must be rejected by trigger',
  );

  // 2b. Verify HTTP API rejects PUT/DELETE with 405 and supports POST/GET
  const app = express();
  app.use(express.json());
  app.use('/api/v1/ledger', ledgerRoutes);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/api/v1/ledger`;
  const token = signToken({
    userId,
    companyId,
    role: 'ADMINISTRATOR',
    assignedSiteIds: [],
  });

  try {
    const putRes = await fetch(`${baseUrl}/movements/${inbound.movement.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deltaQty: 99 }),
    });
    assert.equal(putRes.status, 405, 'PUT /movements/:id should return 405');

    const delRes = await fetch(`${baseUrl}/movements/${inbound.movement.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 405, 'DELETE /movements/:id should return 405');

    const sohRes = await fetch(`${baseUrl}/stock-on-hand?siteId=${siteId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(sohRes.status, 200);
    const sohBody = (await sohRes.json()) as { items: Array<{ quantity: number }> };
    assert.equal(sohBody.items[0]?.quantity, 6);
    console.log('[verify-ledger] 2. Immutability enforced at DB trigger + HTTP 405 (PASS)');

    // 3. Concurrent stock deductions (12 parallel -1 requests against stock of 6)
    const burst = Array.from({ length: 12 }, (_, idx) =>
      fetch(`${baseUrl}/movements`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          siteId,
          locationId,
          itemVariantId,
          movementType: 'SALE',
          stockStatus: 'SEALED',
          deltaQty: -1,
          referenceType: 'BURST_TEST',
          referenceId: `${runId}-${idx}`,
        }),
      }),
    );

    const responses = await Promise.all(burst);
    const createdCount = responses.filter((r) => r.status === 201).length;
    const conflictCount = responses.filter((r) => r.status === 409).length;

    assert.equal(createdCount, 6, `Expected exactly 6 concurrent deductions to succeed, got ${createdCount}`);
    assert.equal(conflictCount, 6, `Expected 6 concurrent deductions to fail with 409, got ${conflictCount}`);

    const afterBurst = await deriveStockOnHand(companyId, {
      siteId,
      locationId,
      itemVariantId,
      stockStatus: 'SEALED',
    });
    assert.equal(afterBurst.length, 0, 'Derived stock on hand after draining 6 units should be 0 (no non-zero buckets)');
    console.log('[verify-ledger] 3. Concurrent deductions burst: 6 succeeded, 6 rejected (409), final SOH = 0 (PASS)');
  } finally {
    server.closeAllConnections();
    server.close();
    await pgPool.end();
    await redis.quit().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('[verify-ledger] FAILED:', err);
  process.exit(1);
});
