import 'dotenv/config';
import http from 'http';
import express from 'express';
import v1Router from './routes/v1';
import { initSocketServer } from './realtime/socket';
import { startStockListener } from './realtime/stock-listener';
import { pgPool, redis } from './config/db';

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 4000;
let closeEmbeddedImportWorker: (() => Promise<void>) | null = null;
let closeStockListener: (() => Promise<void>) | null = null;

app.use(cors());
app.use(express.json());

app.get('/', (_req, res) => {
  res.json({ message: 'StockRoom Inventory Core API is running' });
});

app.get('/health', async (_req, res) => {
  try {
    await pgPool.query('SELECT 1');
  } catch {
    res.status(503).json({ status: 'degraded', postgres: 'unavailable' });
    return;
  }

  try {
    await redis.ping();
  } catch {
    res.status(503).json({ status: 'degraded', postgres: 'up', redis: 'unavailable' });
    return;
  }

  res.status(200).json({ status: 'ok', postgres: 'up', redis: 'up' });
});

app.use('/api/v1', v1Router);

initSocketServer(server);

async function startServer(): Promise<void> {
  await pgPool.query('SELECT 1');
  const sequence = await pgPool.query<{ present: boolean }>(
    `SELECT to_regclass('stock_update_revision_seq') IS NOT NULL AS present`,
  );
  if (!sequence.rows[0].present) throw new Error('Apply migration 012_stock_update_sequence.sql');
  const transferLedgerTimestamps = await pgPool.query<{ present: boolean }>(
    `SELECT COUNT(DISTINCT table_name) = 2 AS present
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name IN ('transfers', 'stock_ledger')
       AND column_name = 'created_at'`,
  );
  if (!transferLedgerTimestamps.rows[0].present) {
    throw new Error('Apply migration 013_repair_transfer_ledger_timestamps.sql');
  }
  await redis.ping();
  closeStockListener = await startStockListener();

  if (process.env.RUN_IMPORT_WORKER_IN_API === 'true') {
    const { importWorker } = await import('./workers/import.worker.js');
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

function cors(): express.RequestHandler {
  const allowedOrigins = new Set(
    (process.env.FRONTEND_URL || 'http://localhost:5173,http://127.0.0.1:5173')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      res.status(403).json({ error: 'Origin is not allowed' });
      return;
    }
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }

    next();
  };
}
