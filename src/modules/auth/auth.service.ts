import bcrypt from 'bcryptjs';
import { getEnv } from '../../config/env.js';
import { getPool } from '../../db/pool.js';
import type { UserRole } from '../../types/auth.js';
import { ConflictError, UnauthorizedError } from '../../utils/errors.js';
import { signAccessToken } from '../../utils/jwt.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  name: string;
  riderId?: string;
  restaurantId?: string;
  createdAt: string;
}

export interface AuthRepository {
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
  createUser(input: {
    email: string;
    passwordHash: string;
    role: UserRole;
    name: string;
    riderCapacity?: number;
    restaurant?: { name: string; address: string; lat: number; lng: number };
  }): Promise<UserRecord>;
}

export class PostgresAuthRepository implements AuthRepository {
  async findByEmail(email: string): Promise<UserRecord | null> {
    const pool = getPool();
    const result = await pool.query(
      `SELECT u.id, u.email, u.password_hash, u.role, u.name, u.created_at,
              ri.id AS rider_id, re.id AS restaurant_id
       FROM users u
       LEFT JOIN riders ri ON ri.user_id = u.id
       LEFT JOIN restaurants re ON re.owner_user_id = u.id
       WHERE u.email = $1
       LIMIT 1`,
      [email.toLowerCase()],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id as string,
      email: row.email as string,
      passwordHash: row.password_hash as string,
      role: row.role as UserRole,
      name: row.name as string,
      ...(row.rider_id ? { riderId: row.rider_id as string } : {}),
      ...(row.restaurant_id ? { restaurantId: row.restaurant_id as string } : {}),
      createdAt: new Date(row.created_at as string).toISOString(),
    };
  }

  async findById(id: string): Promise<UserRecord | null> {
    const pool = getPool();
    const result = await pool.query(
      `SELECT u.id, u.email, u.password_hash, u.role, u.name, u.created_at,
              ri.id AS rider_id, re.id AS restaurant_id
       FROM users u
       LEFT JOIN riders ri ON ri.user_id = u.id
       LEFT JOIN restaurants re ON re.owner_user_id = u.id
       WHERE u.id = $1
       LIMIT 1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id as string,
      email: row.email as string,
      passwordHash: row.password_hash as string,
      role: row.role as UserRole,
      name: row.name as string,
      ...(row.rider_id ? { riderId: row.rider_id as string } : {}),
      ...(row.restaurant_id ? { restaurantId: row.restaurant_id as string } : {}),
      createdAt: new Date(row.created_at as string).toISOString(),
    };
  }

  async createUser(input: {
    email: string;
    passwordHash: string;
    role: UserRole;
    name: string;
    riderCapacity?: number;
    restaurant?: { name: string; address: string; lat: number; lng: number };
  }): Promise<UserRecord> {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const userRes = await client.query(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, password_hash, role, name, created_at`,
        [input.email.toLowerCase(), input.passwordHash, input.role, input.name],
      );
      const userRow = userRes.rows[0];
      let riderId: string | undefined;
      let restaurantId: string | undefined;

      if (input.role === 'rider') {
        const riderRes = await client.query(
          `INSERT INTO riders (user_id, capacity)
           VALUES ($1, $2)
           RETURNING id`,
          [userRow.id, input.riderCapacity ?? 2],
        );
        riderId = riderRes.rows[0].id as string;
      } else if (input.role === 'restaurant' && input.restaurant) {
        const restRes = await client.query(
          `INSERT INTO restaurants (owner_user_id, name, address, lat, lng)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [
            userRow.id,
            input.restaurant.name,
            input.restaurant.address,
            input.restaurant.lat,
            input.restaurant.lng,
          ],
        );
        restaurantId = restRes.rows[0].id as string;
      }

      await client.query('COMMIT');
      return {
        id: userRow.id as string,
        email: userRow.email as string,
        passwordHash: userRow.password_hash as string,
        role: userRow.role as UserRole,
        name: userRow.name as string,
        ...(riderId ? { riderId } : {}),
        ...(restaurantId ? { restaurantId } : {}),
        createdAt: new Date(userRow.created_at as string).toISOString(),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

export class AuthService {
  constructor(private readonly repo: AuthRepository) {}

  async register(input: RegisterInput) {
    const existing = await this.repo.findByEmail(input.email);
    if (existing) {
      throw new ConflictError('An account with this email already exists');
    }

    const env = getEnv();
    const passwordHash = await bcrypt.hash(input.password, env.BCRYPT_ROUNDS);
    const user = await this.repo.createUser({
      email: input.email.toLowerCase(),
      passwordHash,
      role: input.role,
      name: input.name,
      ...(input.riderCapacity !== undefined ? { riderCapacity: input.riderCapacity } : {}),
      ...(input.restaurant ? { restaurant: input.restaurant } : {}),
    });

    const token = signAccessToken({
      sub: user.id,
      role: user.role,
      email: user.email,
      ...(user.riderId ? { riderId: user.riderId } : {}),
      ...(user.restaurantId ? { restaurantId: user.restaurantId } : {}),
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        name: user.name,
        ...(user.riderId ? { riderId: user.riderId } : {}),
        ...(user.restaurantId ? { restaurantId: user.restaurantId } : {}),
        createdAt: user.createdAt,
      },
      token,
    };
  }

  async login(input: LoginInput) {
    const user = await this.repo.findByEmail(input.email);
    if (!user) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const valid = await bcrypt.compare(input.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedError('Invalid email or password');
    }

    const token = signAccessToken({
      sub: user.id,
      role: user.role,
      email: user.email,
      ...(user.riderId ? { riderId: user.riderId } : {}),
      ...(user.restaurantId ? { restaurantId: user.restaurantId } : {}),
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        name: user.name,
        ...(user.riderId ? { riderId: user.riderId } : {}),
        ...(user.restaurantId ? { restaurantId: user.restaurantId } : {}),
        createdAt: user.createdAt,
      },
      token,
    };
  }
}
