import { Pool } from 'pg';
import Redis from 'ioredis';

export const pgPool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

export const redis = process.env.REDIS_URL
  ? new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 2 })
  : new Redis({
      host: process.env.REDIS_HOST || 'localhost',
      port: Number(process.env.REDIS_PORT) || 6379,
      password: process.env.REDIS_PASSWORD || undefined,
      maxRetriesPerRequest: 2,
    });

redis.on('error', (err) => {
  console.error('[Redis Error]', err.message);
});