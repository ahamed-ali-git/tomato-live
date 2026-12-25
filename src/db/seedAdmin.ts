import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { closePool, getPool } from './pool.js';
import { logger } from '../utils/logger.js';

const adminProvisionSchema = z.object({
  ADMIN_EMAIL: z.string().trim().email('ADMIN_EMAIL must be a valid email').max(254),
  ADMIN_PASSWORD: z
    .string()
    .min(12, 'ADMIN_PASSWORD must be at least 12 characters long')
    .max(128),
  ADMIN_NAME: z.string().trim().min(1, 'ADMIN_NAME is required').max(120),
});

export interface ProvisionAdminResult {
  id: string;
  email: string;
  created: boolean;
}

export async function provisionAdminFromEnv(
  source: NodeJS.ProcessEnv = process.env,
): Promise<ProvisionAdminResult> {
  const parsed = adminProvisionSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid admin provisioning configuration: ${details}`);
  }

  const email = parsed.data.ADMIN_EMAIL.toLowerCase();
  const pool = getPool();
  const existing = await pool.query(
    'SELECT id, role FROM users WHERE email = $1 LIMIT 1',
    [email],
  );

  if (existing.rowCount && existing.rowCount > 0) {
    const row = existing.rows[0] as { id: string; role: string };
    if (row.role !== 'admin') {
      throw new Error(
        `Refusing to provision admin: email '${email}' already belongs to role '${row.role}'`,
      );
    }
    return { id: row.id, email, created: false };
  }

  const env = getEnv();
  const passwordHash = await bcrypt.hash(parsed.data.ADMIN_PASSWORD, env.BCRYPT_ROUNDS);
  const inserted = await pool.query(
    `INSERT INTO users (email, password_hash, role, name, is_eval)
     VALUES ($1, $2, 'admin', $3, FALSE)
     RETURNING id`,
    [email, passwordHash, parsed.data.ADMIN_NAME],
  );

  return {
    id: inserted.rows[0].id as string,
    email,
    created: true,
  };
}

const __filename = fileURLToPath(import.meta.url);
const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  provisionAdminFromEnv()
    .then((result) => {
      if (result.created) {
        logger.info({ id: result.id, email: result.email }, 'Admin account provisioned');
      } else {
        logger.info({ id: result.id, email: result.email }, 'Admin account already exists');
      }
    })
    .catch((err) => {
      logger.error({ err }, 'Admin provisioning failed');
      process.exitCode = 1;
    })
    .finally(async () => {
      await closePool();
    });
}
