"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv/config");
const express_1 = __importDefault(require("express"));
const v1_1 = __importDefault(require("./routes/v1"));
const app = (0, express_1.default)();
const PORT = Number(process.env.PORT) || 4000;
app.use(cors());
app.use(express_1.default.json());
app.get('/', (_req, res) => {
    res.json({ message: 'StockRoom Inventory Core API is running' });
});
app.use('/api/v1', v1_1.default);
app.listen(PORT, () => {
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
