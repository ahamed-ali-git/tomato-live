import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1).default('postgresql://tomato:tomato_dev_password@localhost:5432/tomato_live'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters long'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  ENABLE_EVAL_ACTORS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  PAYMENT_WEBHOOK_SECRET: z
    .string()
    .min(12, 'PAYMENT_WEBHOOK_SECRET must be at least 12 characters long'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().max(100).default(5),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  OFFER_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(600).default(30),
  DISPATCH_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  DISPATCH_RETRY_DELAY_MS: z.coerce.number().int().min(100).max(60_000).default(5000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(30_000).default(1000),
  AVERAGE_RIDER_SPEED_KMH: z.coerce.number().positive().max(120).default(25),
  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
  AI_PROVIDER: z.enum(['gemini', 'none']).default('gemini'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(15_000),
  AI_MAX_TOOL_ITERATIONS: z.coerce.number().int().min(1).max(10).default(4),
  // Bonus feature flags (Milestone 5)
  ENABLE_ROUTE_BATCHING: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  BATCH_MAX_DETOUR_KM: z.coerce.number().positive().max(20).default(2.0),
  ENABLE_SURGE_AWARE_DISPATCH: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  SURGE_DEMAND_SUPPLY_RATIO: z.coerce.number().positive().max(50).default(1.5),
  ENABLE_RATE_LIMITING: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().min(1).max(10_000).default(120),
  RATE_LIMIT_SUPPORT_MAX: z.coerce.number().int().min(1).max(10_000).default(30),
  RATE_LIMIT_ORDERS_MAX: z.coerce.number().int().min(1).max(10_000).default(120),
  RATE_LIMIT_EVAL_MAX: z.coerce.number().int().min(1).max(10_000).default(60),
  RATE_LIMIT_LOCATION_MAX: z.coerce.number().int().min(1).max(10_000).default(60),
  ENABLE_EMBEDDED_WORKER: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  RUN_MIGRATIONS_ON_STARTUP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  CORS_ALLOWED_ORIGINS: z.string().optional().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Env = z.infer<typeof envSchema>;

let cachedEnv: Env | null = null;

export function getEnv(): Env {
  if (!cachedEnv) {
    const parsed = envSchema.safeParse(process.env);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid environment configuration: ${details}`);
    }
    cachedEnv = parsed.data;
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
