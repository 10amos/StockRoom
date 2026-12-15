import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommittedStockUpdate } from '../Src/realtime/socket';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('committed stock updates under concurrency', () => {
  let db: typeof import('../Src/config/db');
  let appendMovement: typeof import('../Src/services/movement-ledger.service').appendMovement;
  let server: http.Server;
  let socketServer: ReturnType<typeof import('../Src/realtime/socket').initSocketServer>;
  let stopListener: () => Promise<void>;
  let ws: WebSocket;
  let companyId: string;
  let siteId: string;
  let itemVariantId: string;
  let actorUserId: string;
  const updates: CommittedStockUpdate[] = [];
  let wake: (() => void) | undefined;

  async function waitForUpdates(count: number): Promise<void> {
    const deadline = Date.now() + 15000;
    while (updates.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Received ${updates.length} of ${count} stock updates`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for stock updates')), remaining);
        wake = () => {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        };
      });
    }
  }

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (!url.pathname.toLowerCase().endsWith('_test') || process.env.ALLOW_TEST_LEDGER_WRITES !== '1') {
      throw new Error('TEST_DATABASE_URL must name a dedicated *_test database and ALLOW_TEST_LEDGER_WRITES must be 1');
    }
    process.env.DATABASE_URL = databaseUrl;
    db = await import('../Src/config/db');
    ({ appendMovement } = await import('../Src/services/movement-ledger.service'));
    const { initSocketServer } = await import('../Src/realtime/socket');
    const { startStockListener } = await import('../Src/realtime/stock-listener');
    const { signToken } = await import('../Src/middleware/auth');
    const suffix = randomUUID();

    companyId = (await db.pgPool.query<{ id: string }>(
      `INSERT INTO companies (code, name) VALUES ($1, 'Concurrency test') RETURNING id`,
      [suffix.slice(0, 32)],
    )).rows[0].id;
    siteId = (await db.pgPool.query<{ id: string }>(
      `INSERT INTO sites (company_id, code, name, site_type)
       VALUES ($1, 'TEST', 'Test site', 'CENTRAL') RETURNING id`, [companyId],
    )).rows[0].id;
    actorUserId = (await db.pgPool.query<{ id: string }>(
      `INSERT INTO users (company_id, email, full_name, password_hash, role)
       VALUES ($1, $2, 'Test', 'unused', 'ADMINISTRATOR') RETURNING id`,
      [companyId, `${suffix}@test.invalid`],
    )).rows[0].id;
    const productId = (await db.pgPool.query<{ id: string }>(
      `INSERT INTO products (company_id, sku, item_code, brand, category, model_name, is_serialized)
       VALUES ($1, 'TEST', 'TEST', 'Test', 'Test', 'Test', false) RETURNING id`, [companyId],
    )).rows[0].id;
    itemVariantId = (await db.pgPool.query<{ id: string }>(
      `INSERT INTO item_variants (company_id, product_id, item_code, sku, variant_name, is_serialized)
       VALUES ($1, $2, 'TEST', 'TEST', 'Test', false) RETURNING id`, [companyId, productId],
    )).rows[0].id;

    server = http.createServer();
    socketServer = initSocketServer(server);
    stopListener = await startStockListener();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const token = signToken({ userId: actorUserId, companyId, role: 'ADMINISTRATOR', assignedSiteIds: [] });
    const port = (server.address() as AddressInfo).port;
    ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Socket connection timed out')), 10000);
      ws.onerror = () => { clearTimeout(timer); reject(new Error('Socket connection failed')); };
      ws.onmessage = (message) => {
        const packet = String(message.data);
        if (packet.startsWith('0')) ws.send(`40${JSON.stringify({ token })}`);
        else if (packet.startsWith('40')) { clearTimeout(timer); resolve(); }
        else if (packet === '2') ws.send('3');
        else if (packet.startsWith('42')) {
          const [event, payload] = JSON.parse(packet.slice(2)) as [string, CommittedStockUpdate];
          if (event === 'stock:updated') {
            updates.push(payload);
            wake?.();
          }
        }
      };
    });
  });

  afterAll(async () => {
    ws?.close();
    if (socketServer) await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    if (stopListener) await stopListener();
    if (db) {
      db.redis.disconnect();
      await db.pgPool.end();
    }
  });

  it('serializes 50 movements, rolls back rejected and aborted entries, and emits committed balances', async () => {
    const common = {
      companyId, siteId, itemVariantId, actorUserId,
      movementType: 'COUNT_ADJUSTMENT' as const,
    };
    const initial = await appendMovement(db.pgPool, { ...common, deltaQty: 5, referenceId: 'initial' });
    await waitForUpdates(1);
    expect(updates[0]).toMatchObject({
      itemId: itemVariantId, stock: 5, lastMovementId: initial.movement.id, siteId,
    });

    const client = await db.pgPool.connect();
    let rolledBackId: string;
    try {
      await client.query('BEGIN');
      rolledBackId = (await appendMovement(client, { ...common, deltaQty: 1, referenceId: 'rollback' })).movement.id;
      expect(updates).toHaveLength(1);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    const committedClient = await db.pgPool.connect();
    let committedId: string;
    try {
      await committedClient.query('BEGIN');
      committedId = (await appendMovement(committedClient, {
        ...common, deltaQty: 1, referenceId: 'committed',
      })).movement.id;
      await committedClient.query('SELECT pg_sleep(0.1)');
      expect(updates).toHaveLength(1);
      await committedClient.query('COMMIT');
    } finally {
      committedClient.release();
    }
    await waitForUpdates(2);
    expect(updates[1]).toMatchObject({ lastMovementId: committedId, stock: 6 });
    expect(updates.some((event) => event.lastMovementId === rolledBackId)).toBe(false);

    const deltas = Array.from({ length: 50 }, (_, index) => index < 10 ? 1 : -1);
    const results = await Promise.allSettled(deltas.map((deltaQty, index) =>
      appendMovement(db.pgPool, { ...common, deltaQty, referenceId: `burst-${index}` }),
    ));
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled.length).toBeGreaterThanOrEqual(16);
    expect(rejected.length).toBeGreaterThanOrEqual(24);
    expect(results.slice(0, 10).every((result) => result.status === 'fulfilled')).toBe(true);
    for (const result of rejected) {
      expect(result.reason).toMatchObject({ statusCode: 409 });
    }
    await waitForUpdates(2 + fulfilled.length);

    const rows = await db.pgPool.query<{ id: string; delta_qty: number; reference_id: string }>(
      `SELECT id, delta_qty, reference_id FROM stock_movements WHERE item_variant_id = $1`, [itemVariantId],
    );
    expect(rows.rows).toHaveLength(2 + fulfilled.length);
    for (const [index, result] of results.entries()) {
      expect(rows.rows.some((row) => row.reference_id === `burst-${index}`)).toBe(result.status === 'fulfilled');
    }
    expect(rows.rows.some((row) => row.id === rolledBackId)).toBe(false);
    expect(updates.some((event) => event.lastMovementId === rolledBackId)).toBe(false);

    const byId = new Map(rows.rows.map((row) => [row.id, row.delta_qty]));
    const ordered = [...updates].sort((a, b) => BigInt(a.revision) < BigInt(b.revision) ? -1 : 1);
    let balance = 0;
    for (const event of ordered) {
      expect(byId.has(event.lastMovementId)).toBe(true);
      balance += byId.get(event.lastMovementId)!;
      expect(event).toMatchObject({ companyId, siteId, itemId: itemVariantId, stock: balance });
      expect(Number.isNaN(Date.parse(event.updatedAt))).toBe(false);
      expect(balance).toBeGreaterThanOrEqual(0);
    }
    expect(balance).toBe(6 + deltas.reduce((sum, delta, index) =>
      sum + (results[index].status === 'fulfilled' ? delta : 0), 0));
    const derived = await import('../Src/services/movement-ledger.service');
    const stock = await derived.deriveStockOnHand(companyId, { siteId, itemVariantId });
    expect(stock[0]?.quantity ?? 0).toBe(balance);
  });
});
