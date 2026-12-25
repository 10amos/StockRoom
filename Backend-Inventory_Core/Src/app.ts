import 'dotenv/config';
import express from 'express';
import v1Router from './routes/v1';
import { pgPool, redis } from './config/db';

export function createApp(): express.Express {
  const app = express();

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

  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const statusCode =
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
    const message =
      error instanceof Error ? error.message : 'Internal server error';
    res.status(statusCode).json({ error: message });
  });

  return app;
}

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
