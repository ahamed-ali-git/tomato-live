import { createApp } from './app.js';
import { getEnv } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { closeRedis } from './db/redis.js';
import { DispatchRuntime } from './modules/dispatch/dispatch.queue.js';
import { trackingBroker } from './modules/tracking/tracking.events.js';
import { logger } from './utils/logger.js';

const env = getEnv();
const app = createApp();
const dispatchRuntime = env.ENABLE_EMBEDDED_WORKER ? new DispatchRuntime() : null;

async function start() {
  if (env.RUN_MIGRATIONS_ON_STARTUP) {
    logger.info('Running pending PostgreSQL migrations on startup');
    await runMigrations();
  }

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        env: env.NODE_ENV,
        evalActorsEnabled: env.ENABLE_EVAL_ACTORS,
        embeddedWorkerEnabled: env.ENABLE_EMBEDDED_WORKER,
      },
      'Tomato Live server listening',
    );
    if (dispatchRuntime) {
      void dispatchRuntime.start().catch((err) => {
        logger.error({ err }, 'Failed to start BullMQ dispatch runtime');
      });
    }
  });

  async function shutdown(signal: string) {
    logger.info({ signal }, 'Shutting down gracefully');
    server.close(async () => {
      if (dispatchRuntime) {
        await dispatchRuntime.stop();
      }
      await trackingBroker.close();
      await Promise.all([closePool(), closeRedis()]);
      process.exit(0);
    });
  }

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

start().catch((err) => {
  logger.error({ err }, 'Failed to start Tomato Live server');
  process.exit(1);
});
