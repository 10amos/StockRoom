"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.withRedisLock = withRedisLock;
const crypto_1 = require("crypto");
const db_1 = require("../config/db");
const RELEASE_SCRIPT = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;
async function withRedisLock(lockKey, ttlMs, fn) {
    const token = (0, crypto_1.randomUUID)();
    const acquired = await db_1.redis.set(lockKey, token, 'PX', ttlMs, 'NX');
    if (acquired !== 'OK') {
        const err = new Error('Resource is currently locked by another operation');
        err.statusCode = 409;
        throw err;
    }
    try {
        return await fn();
    }
    finally {
        await db_1.redis.eval(RELEASE_SCRIPT, 1, lockKey, token);
    }
}
