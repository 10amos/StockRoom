"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.redis = exports.pgPool = void 0;
const pg_1 = require("pg");
const ioredis_1 = __importDefault(require("ioredis"));
exports.pgPool = new pg_1.Pool({
    connectionString: process.env.DATABASE_URL,
});
exports.redis = process.env.REDIS_URL
    ? new ioredis_1.default(process.env.REDIS_URL, { maxRetriesPerRequest: 2 })
    : new ioredis_1.default({
        host: process.env.REDIS_HOST || 'localhost',
        port: Number(process.env.REDIS_PORT) || 6379,
        password: process.env.REDIS_PASSWORD || undefined,
        maxRetriesPerRequest: 2,
    });
exports.redis.on('error', (err) => {
    console.error('[Redis Error]', err.message);
});
