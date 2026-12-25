import { Router } from 'express';
import { checkDatabaseHealth } from '../../db/pool.js';
import { checkRedisHealth } from '../../db/redis.js';

export interface HealthDependencies {
  checkDb: () => Promise<'up' | 'down'>;
  checkRedis: () => Promise<'up' | 'down'>;
}

const defaultDeps: HealthDependencies = {
  checkDb: checkDatabaseHealth,
  checkRedis: checkRedisHealth,
};

export function createHealthRouter(deps: HealthDependencies = defaultDeps): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    const [database, redis] = await Promise.all([deps.checkDb(), deps.checkRedis()]);
    const allUp = database === 'up' && redis === 'up';

    res.status(allUp ? 200 : 503).json({
      status: allUp ? 'ok' : 'degraded',
      service: 'tomato-live',
      milestone: 'M5',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      dependencies: {
        database,
        redis,
      },
    });
  });

  router.get('/ready', async (_req, res) => {
    const [database, redis] = await Promise.all([deps.checkDb(), deps.checkRedis()]);
    const ready = database === 'up' && redis === 'up';
    res.status(ready ? 200 : 503).json({
      ready,
      dependencies: { database, redis },
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}
