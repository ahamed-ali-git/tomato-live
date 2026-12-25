import { Pool } from 'pg';
import { getEnv } from '../config/env.js';

let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    const env = getEnv();
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: env.DB_POOL_MAX,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return pool;
}

export async function checkDatabaseHealth(): Promise<'up' | 'down'> {
  try {
    const result = await getPool().query('SELECT 1 AS ok');
    return result.rowCount === 1 ? 'up' : 'down';
  } catch {
    return 'down';
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
