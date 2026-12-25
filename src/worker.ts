import { getEnv } from './config/env.js';
import { closePool } from './db/pool.js';
import { closeRedis } from './db/redis.js';
import { DispatchRuntime } from './modules/dispatch/dispatch.queue.js';
import { logger } from './utils/logger.js';

const env = getEnv();
const dispatchRuntime = new DispatchRuntime();

async function main() {
  logger.info(
    {
      concurrency: env.DISPATCH_WORKER_CONCURRENCY,
      radiusKm: env.DISPATCH_RADIUS_KM,
      offerTimeoutSeconds: env.OFFER_TIMEOUT_SECONDS,
      routeBatching: env.ENABLE_ROUTE_BATCHING,
      surgeAware: env.ENABLE_SURGE_AWARE_DISPATCH,
    },
    'Starting standalone Tomato Live BullMQ dispatch worker',
  );
  await dispatchRuntime.start();
}

async function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down standalone worker gracefully');
  await dispatchRuntime.stop();
  await Promise.all([closePool(), closeRedis()]);
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

main().catch((err) => {
  logger.error({ err }, 'Standalone worker failed to start');
  process.exit(1);
});
