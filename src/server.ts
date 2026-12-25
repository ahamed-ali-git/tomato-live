import { createApp } from './app.js';
import { getEnv } from './config/env.js';
import { closePool } from './db/pool.js';
import { closeRedis } from './db/redis.js';
import { DispatchRuntime } from './modules/dispatch/dispatch.queue.js';
import { trackingBroker } from './modules/tracking/tracking.events.js';
import { logger } from './utils/logger.js';

const env = getEnv();
const app = createApp();
const dispatchRuntime = new DispatchRuntime();

const server = app.listen(env.PORT, () => {
  logger.info(
    {
      port: env.PORT,
      env: env.NODE_ENV,
      evalActorsEnabled: env.ENABLE_EVAL_ACTORS,
    },
    'Tomato Live server listening',
  );
  void dispatchRuntime.start().catch((err) => {
    logger.error({ err }, 'Failed to start BullMQ dispatch runtime');
  });
});

async function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down gracefully');
  server.close(async () => {
    await dispatchRuntime.stop();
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
