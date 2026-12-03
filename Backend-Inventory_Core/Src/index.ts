import 'dotenv/config';
import http from 'http';
import express from 'express';
import v1Router from './routes/v1';
import { initSocketServer } from './realtime/socket';
import { pgPool } from './config/db';

const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 4000;

app.use(cors());
app.use(express.json());

app.get('/', (_req, res) => {
  res.json({ message: 'StockRoom Inventory Core API is running' });
});

app.get('/health', async (_req, res) => {
  try {
    await pgPool.query('SELECT 1');
    res.status(200).json({ status: 'ok', postgres: 'up' });
  } catch {
    res.status(503).json({ status: 'degraded', postgres: 'unavailable' });
  }
});

app.use('/api/v1', v1Router);

initSocketServer(server);

server.listen(PORT, () => {
  console.log(`StockRoom API listening on http://localhost:${PORT}`);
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
