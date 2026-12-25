import type { Request, RequestHandler } from 'express';
import { getEnv } from '../config/env.js';
import { getRedis } from '../db/redis.js';
import { logger } from '../utils/logger.js';

const RATE_LIMIT_LUA = `
local key = KEYS[1]
local windowSec = tonumber(ARGV[1])
local count = redis.call('INCR', key)
if count == 1 then
  redis.call('EXPIRE', key, windowSec)
end
local ttl = redis.call('TTL', key)
if ttl < 0 then ttl = windowSec end
return {count, ttl}
`;

export interface RateLimitOptions {
  scope: string;
  windowSeconds: number;
  getMax: () => number;
  keyStrategy?: 'ip' | 'actor';
  getKey?: (req: Request) => string;
}

export function createRedisRateLimiter(options: RateLimitOptions): RequestHandler {
  return async (req, res, next) => {
    const env = getEnv();
    if (!env.ENABLE_RATE_LIMITING) {
      next();
      return;
    }

    const max = options.getMax();
    const subject = options.getKey
      ? options.getKey(req)
      : options.keyStrategy === 'actor' && req.user?.id
        ? `actor:${req.user.id}`
        : `ip:${req.ip || 'unknown'}`;

    const key = `rl:${options.scope}:${subject}`;

    try {
      const redis = getRedis();
      if (redis.status === 'wait') {
        await redis.connect();
      }
      const result = (await redis.eval(
        RATE_LIMIT_LUA,
        1,
        key,
        String(options.windowSeconds),
      )) as [number, number];

      const count = Number(result[0]);
      const ttl = Math.max(1, Number(result[1]));
      const remaining = Math.max(0, max - count);

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      if (count > max) {
        res.setHeader('Retry-After', String(ttl));
        res.status(429).json({
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests; please retry later',
            retryAfterSeconds: ttl,
            ...(req.requestId ? { requestId: req.requestId } : {}),
          },
        });
        return;
      }
      next();
    } catch (err) {
      // Fail open on transient Redis outage so core traffic stays available.
      logger.warn({ err, scope: options.scope }, 'Rate limiter skipped due to Redis error');
      next();
    }
  };
}
