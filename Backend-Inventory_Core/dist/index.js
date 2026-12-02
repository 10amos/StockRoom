import 'dotenv/config';
import http from 'http';
import express from 'express';
import v1Router from './routes/v1';
import { initSocketServer } from './realtime/socket';
const app = express();
const server = http.createServer(app);
const PORT = Number(process.env.PORT) || 4000;
app.use(cors());
app.use(express.json());
app.get('/', (_req, res) => {
    res.json({ message: 'StockRoom Inventory Core API is running' });
});
app.use('/api/v1', v1Router);
initSocketServer(server);
server.listen(PORT, () => {
    console.log(`StockRoom API listening on http://localhost:${PORT}`);
});
function cors() {
    return (_req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (_req.method === 'OPTIONS') {
            res.sendStatus(204);
            return;
        }
        next();
    };
}
