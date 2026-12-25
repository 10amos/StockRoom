import 'dotenv/config';
import http from 'http';
import { createApp } from './app';
import { initSocketServer } from './realtime/socket';
import { startStockListener } from './realtime/stock-listener';
import { pgPool, redis } from './config/db';

const app = createApp();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 4000;
let closeEmbeddedImportWorker: (() => Promise<void>) | null = null;
let closeStockListener: (() => Promise<void>) | null = null;

initSocketServer(server);

async function startServer(): Promise<void> {
  await pgPool.query('SELECT 1');
  const transferSchema = await pgPool.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM pg_constraint
       WHERE conrelid = 'transfers'::regclass
         AND contype = 'c'
         AND pg_get_constraintdef(oid) LIKE '%DRAFT%'
         AND pg_get_constraintdef(oid) LIKE '%DISPATCHED%'
     ) AS present`,
  );
  if (!transferSchema.rows[0].present) {
    throw new Error('Apply migration 007_two_step_transfers_draft_dispatched.sql');
  }
  const ledgerSchema = await pgPool.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'stock_ledger'
         AND column_name = 'created_at'
     ) AS present`,
  );
  if (!ledgerSchema.rows[0].present) {
    throw new Error('Apply migration 007_two_step_transfers_draft_dispatched.sql');
  }
  const sequence = await pgPool.query<{ present: boolean }>(
    `SELECT to_regclass('stock_update_revision_seq') IS NOT NULL AS present`,
  );
  if (!sequence.rows[0].present) throw new Error('Apply migration 008_stock_update_sequence.sql');
  await redis.ping();
  closeStockListener = await startStockListener();

  if (process.env.RUN_IMPORT_WORKER_IN_API === 'true') {
    const { importWorker } = await import('./workers/import.worker');
    closeEmbeddedImportWorker = () => importWorker.close();
    await importWorker.waitUntilReady();
    console.log('[Import worker] Listening inside the API service');
  }

  server.listen(PORT, () => {
    console.log(`StockRoom API listening on port ${PORT}`);
  });
}

async function handleStartupFailure(error: unknown): Promise<void> {
  console.error('[API] Failed to start', error);
  if (closeEmbeddedImportWorker) {
    try {
      await closeEmbeddedImportWorker();
    } catch (closeError) {
      console.error('[API] Failed to close the embedded import worker', closeError);
    }
  }
  if (closeStockListener) {
    try {
      await closeStockListener();
    } catch (closeError) {
      console.error('[API] Failed to close the stock listener', closeError);
    }
  }
  redis.disconnect();
  try {
    await pgPool.end();
  } catch (closeError) {
    console.error('[API] Failed to close the PostgreSQL pool', closeError);
  }
  process.exitCode = 1;
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  console.log(`[API] Received ${signal}; shutting down`);
  const serverClosed = server.listening
    ? new Promise<void>((resolve) => server.close(() => resolve()))
    : Promise.resolve();

  try {
    await Promise.all([
      serverClosed,
      closeEmbeddedImportWorker?.() ?? Promise.resolve(),
      closeStockListener?.() ?? Promise.resolve(),
    ]);
  } finally {
    redis.disconnect();
    await pgPool.end();
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal).catch((error: unknown) => {
      console.error(`[API] Failed to shut down after ${signal}`, error);
      process.exitCode = 1;
    });
  });
}

void startServer().catch((error: unknown) => {
  void handleStartupFailure(error);
});
