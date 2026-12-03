"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const db_1 = require("../../config/db");
const auth_routes_1 = __importDefault(require("./auth.routes"));
const products_routes_1 = __importDefault(require("./products.routes"));
const stock_routes_1 = __importDefault(require("./stock.routes"));
const receipts_routes_1 = __importDefault(require("./receipts.routes"));
const transfers_routes_1 = __importDefault(require("./transfers.routes"));
const counts_routes_1 = __importDefault(require("./counts.routes"));
const units_routes_1 = __importDefault(require("./units.routes"));
const imports_routes_1 = __importDefault(require("./imports.routes"));
const admin_routes_1 = __importDefault(require("./admin.routes"));
const ledger_routes_1 = __importDefault(require("./ledger.routes"));
const sites_routes_1 = __importDefault(require("./sites.routes"));
const v1 = (0, express_1.Router)();
v1.get('/health', async (_req, res) => {
    try {
        await db_1.pgPool.query('SELECT 1');
        const pong = await db_1.redis.ping();
        res.status(200).json({ status: 'ok', postgres: 'up', redis: pong });
    }
    catch {
        res.status(503).json({ status: 'degraded', postgres: 'unavailable' });
    }
});
v1.use('/auth', auth_routes_1.default);
v1.use('/products', products_routes_1.default);
v1.use('/stock', stock_routes_1.default);
v1.use('/receipts', receipts_routes_1.default);
v1.use('/transfers', transfers_routes_1.default);
v1.use('/counts', counts_routes_1.default);
v1.use('/units', units_routes_1.default);
v1.use('/imports', imports_routes_1.default);
v1.use('/admin', admin_routes_1.default);
v1.use('/ledger', ledger_routes_1.default);
v1.use('/sites', sites_routes_1.default);
exports.default = v1;
