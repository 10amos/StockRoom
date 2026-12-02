import { Pool } from 'pg';
import Redis from 'ioredis';
export const pgPool = new Pool({
    connectionString: process.env.DATABASE_URL,
});
export const redis = new Redis({
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
    maxRetriesPerRequest: 2,
});
redis.on('error', (err) => {
    console.error('[Redis Error]', err.message);
});
