"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv/config");
const http_1 = __importDefault(require("http"));
const express_1 = __importDefault(require("express"));
const v1_1 = __importDefault(require("./routes/v1"));
const socket_1 = require("./realtime/socket");
const db_1 = require("./config/db");
const app = (0, express_1.default)();
const server = http_1.default.createServer(app);
const PORT = Number(process.env.PORT) || 4000;
let closeEmbeddedImportWorker = null;
app.use(cors());
app.use(express_1.default.json());
app.get('/', (_req, res) => {
    res.json({ message: 'StockRoom Inventory Core API is running' });
});
app.get('/health', async (_req, res) => {
    try {
        await db_1.pgPool.query('SELECT 1');
    }
    catch {
        res.status(503).json({ status: 'degraded', postgres: 'unavailable' });
        return;
    }
    try {
        await db_1.redis.ping();
    }
    catch {
        res.status(503).json({ status: 'degraded', postgres: 'up', redis: 'unavailable' });
        return;
    }
    res.status(200).json({ status: 'ok', postgres: 'up', redis: 'up' });
});
app.use('/api/v1', v1_1.default);
(0, socket_1.initSocketServer)(server);
async function startServer() {
    await db_1.pgPool.query('SELECT 1');
    await db_1.redis.ping();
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
async function handleStartupFailure(error) {
    console.error('[API] Failed to start', error);
    if (closeEmbeddedImportWorker) {
        try {
            await closeEmbeddedImportWorker();
        }
        catch (closeError) {
            console.error('[API] Failed to close the embedded import worker', closeError);
        }
    }
    db_1.redis.disconnect();
    try {
        await db_1.pgPool.end();
    }
    catch (closeError) {
        console.error('[API] Failed to close the PostgreSQL pool', closeError);
    }
    process.exitCode = 1;
}
async function shutdown(signal) {
    console.log(`[API] Received ${signal}; shutting down`);
    const serverClosed = server.listening
        ? new Promise((resolve) => server.close(() => resolve()))
        : Promise.resolve();
    try {
        await Promise.all([
            serverClosed,
            closeEmbeddedImportWorker?.() ?? Promise.resolve(),
        ]);
    }
    finally {
        db_1.redis.disconnect();
        await db_1.pgPool.end();
    }
}
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
        void shutdown(signal).catch((error) => {
            console.error(`[API] Failed to shut down after ${signal}`, error);
            process.exitCode = 1;
        });
    });
}
void startServer().catch((error) => {
    void handleStartupFailure(error);
});
function cors() {
    const allowedOrigins = new Set((process.env.FRONTEND_URL || 'http://localhost:5173,http://127.0.0.1:5173')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean));
    return (req, res, next) => {
        const origin = req.headers.origin;
        if (origin && !allowedOrigins.has(origin)) {
            res.status(403).json({ error: 'Origin is not allowed' });
            return;
        }
        if (origin)
            res.setHeader('Access-Control-Allow-Origin', origin);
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
