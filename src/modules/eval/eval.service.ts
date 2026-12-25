import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { getEnv } from '../../config/env.js';
import { getPool } from '../../db/pool.js';
import { signAccessToken } from '../../utils/jwt.js';
import type { EvalActorsRequest, EvalActorsResponse } from './eval.schemas.js';

export interface EvalActorsRepository {
  provisionActors(request: EvalActorsRequest): Promise<EvalActorsResponse>;
}

/**
 * Generates deterministic small coordinate jitter (~100-500m) near the requested center.
 */
function offsetCoord(base: number, index: number, seed: number): number {
  const angle = (index * 137.508 + seed) * (Math.PI / 180);
  const radius = 0.001 + (index % 5) * 0.0008;
  return Number((base + Math.sin(angle) * radius).toFixed(6));
}

export class PostgresEvalActorsRepository implements EvalActorsRepository {
  async provisionActors(request: EvalActorsRequest): Promise<EvalActorsResponse> {
    const env = getEnv();
    const runId = crypto.randomUUID().slice(0, 8);
    // Random per-run password hash so eval accounts never use a hardcoded password.
    const randomPassword = crypto.randomBytes(24).toString('hex');
    const passwordHash = await bcrypt.hash(randomPassword, Math.min(env.BCRYPT_ROUNDS, 8));

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');

      const riders: EvalActorsResponse['riders'] = [];
      for (let i = 0; i < request.riders; i++) {
        const email = `eval-rider-${runId}-${i}@tomato.local`;
        const userRes = await client.query(
          `INSERT INTO users (email, password_hash, role, name, is_eval)
           VALUES ($1, $2, 'rider', $3, TRUE)
           RETURNING id`,
          [email, passwordHash, `Eval Rider ${i + 1}`],
        );
        const userId = userRes.rows[0].id as string;
        const lat = offsetCoord(request.near.lat, i, 17);
        const lng = offsetCoord(request.near.lng, i, 73);

        const riderRes = await client.query(
          `INSERT INTO riders (user_id, capacity, active_load, status, current_lat, current_lng, last_seen_at)
           VALUES ($1, $2, 0, 'available', $3, $4, NOW())
           RETURNING id, capacity`,
          [userId, request.rider_capacity, lat, lng],
        );
        const riderId = riderRes.rows[0].id as string;
        const capacity = riderRes.rows[0].capacity as number;

        const token = signAccessToken({
          sub: userId,
          role: 'rider',
          email,
          riderId,
        });
        riders.push({ id: riderId, token, capacity });
      }

      const restaurants: EvalActorsResponse['restaurants'] = [];
      for (let i = 0; i < request.restaurants; i++) {
        const email = `eval-restaurant-${runId}-${i}@tomato.local`;
        const userRes = await client.query(
          `INSERT INTO users (email, password_hash, role, name, is_eval)
           VALUES ($1, $2, 'restaurant', $3, TRUE)
           RETURNING id`,
          [email, passwordHash, `Eval Restaurant Owner ${i + 1}`],
        );
        const userId = userRes.rows[0].id as string;
        const lat = offsetCoord(request.near.lat, i, 31);
        const lng = offsetCoord(request.near.lng, i, 91);

        const restRes = await client.query(
          `INSERT INTO restaurants (owner_user_id, name, address, lat, lng, is_active)
           VALUES ($1, $2, $3, $4, $5, TRUE)
           RETURNING id`,
          [userId, `Eval Restaurant ${i + 1}`, `Near ${request.near.lat}, ${request.near.lng}`, lat, lng],
        );
        const restaurantId = restRes.rows[0].id as string;

        const token = signAccessToken({
          sub: userId,
          role: 'restaurant',
          email,
          restaurantId,
        });
        restaurants.push({ id: restaurantId, token });
      }

      const customers: EvalActorsResponse['customers'] = [];
      for (let i = 0; i < request.customers; i++) {
        const email = `eval-customer-${runId}-${i}@tomato.local`;
        const userRes = await client.query(
          `INSERT INTO users (email, password_hash, role, name, is_eval)
           VALUES ($1, $2, 'customer', $3, TRUE)
           RETURNING id`,
          [email, passwordHash, `Eval Customer ${i + 1}`],
        );
        const userId = userRes.rows[0].id as string;
        const token = signAccessToken({
          sub: userId,
          role: 'customer',
          email,
        });
        customers.push({ id: userId, token });
      }

      await client.query('COMMIT');
      return { riders, restaurants, customers };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
