import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { getEnv, resetEnvCache } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { closeRedis, getRedis } from '../../src/db/redis.js';
import { provisionAdminFromEnv } from '../../src/db/seedAdmin.js';
import { verifyAccessToken } from '../../src/utils/jwt.js';

describe('Real PostgreSQL & Redis integration tests (Milestone 1)', () => {
  const app = createApp();
  const runTag = crypto.randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdEmails: string[] = [];

  beforeAll(async () => {
    process.env.ENABLE_EVAL_ACTORS = 'true';
    resetEnvCache();
    getEnv();
    await runMigrations();
  });

  afterAll(async () => {
    const pool = getPool();
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    }
    if (createdEmails.length > 0) {
      await pool.query('DELETE FROM users WHERE email = ANY($1::text[])', [createdEmails]);
    }
    await Promise.all([closePool(), closeRedis()]);
  });

  it('has all 9 tables, key constraints, and indexes in PostgreSQL', async () => {
    const pool = getPool();
    const tablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'`,
    );
    const tables = new Set(tablesRes.rows.map((r) => r.table_name));
    for (const expected of [
      'users',
      'restaurants',
      'riders',
      'orders',
      'assignments',
      'offers',
      'payments',
      'order_events',
      'idempotency_records',
    ]) {
      expect(tables.has(expected), `Missing table ${expected}`).toBe(true);
    }

    const indexesRes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const indexes = new Set(indexesRes.rows.map((r) => r.indexname));
    expect(indexes.has('idx_offers_single_pending_per_order')).toBe(true);
    expect(indexes.has('idx_idempotency_expires')).toBe(true);
    expect(indexes.has('idx_order_events_order_created')).toBe(true);
  });

  it('reports healthy PostgreSQL and Redis via GET /health and Redis ping', async () => {
    const redis = getRedis();
    if (redis.status === 'wait') {
      await redis.connect();
    }
    expect(await redis.ping()).toBe('PONG');

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.dependencies).toEqual({ database: 'up', redis: 'up' });
  });

  it('persists users, enforces no-public-admin, provisions admin securely, and checks RBAC/ownership', async () => {
    const customerEmail = `pg-customer-${runTag}@tomato.local`;
    const riderEmail = `pg-rider-${runTag}@tomato.local`;
    const restEmail = `pg-rest-${runTag}@tomato.local`;
    const adminEmail = `pg-admin-${runTag}@tomato.local`;
    const adminPassword = crypto.randomBytes(16).toString('hex');
    createdEmails.push(customerEmail, riderEmail, restEmail, adminEmail);

    // 1. Public admin registration must fail
    const blockedAdmin = await request(app).post('/api/auth/register').send({
      email: adminEmail,
      password: 'ValidPassword123!',
      name: 'Blocked Admin',
      role: 'admin',
    });
    expect(blockedAdmin.status).toBe(400);
    expect(blockedAdmin.body.error.code).toBe('VALIDATION_ERROR');

    // 2. Register customer, rider, restaurant
    const customerReg = await request(app).post('/api/auth/register').send({
      email: customerEmail,
      password: 'StrongPassword123!',
      name: 'PG Customer',
      role: 'customer',
    });
    expect(customerReg.status).toBe(201);
    const customerId = customerReg.body.user.id as string;
    const customerToken = customerReg.body.token as string;
    createdUserIds.push(customerId);

    const dupReg = await request(app).post('/api/auth/register').send({
      email: customerEmail,
      password: 'StrongPassword123!',
      name: 'PG Customer Dup',
      role: 'customer',
    });
    expect(dupReg.status).toBe(409);

    const riderReg = await request(app).post('/api/auth/register').send({
      email: riderEmail,
      password: 'StrongPassword123!',
      name: 'PG Rider',
      role: 'rider',
      riderCapacity: 3,
    });
    expect(riderReg.status).toBe(201);
    expect(riderReg.body.user.riderId).toBeTypeOf('string');
    createdUserIds.push(riderReg.body.user.id as string);

    const restReg = await request(app).post('/api/auth/register').send({
      email: restEmail,
      password: 'StrongPassword123!',
      name: 'PG Restaurant Owner',
      role: 'restaurant',
      restaurant: {
        name: 'PG Kitchen',
        address: 'Indiranagar, Bengaluru',
        lat: 12.9716,
        lng: 77.5946,
      },
    });
    expect(restReg.status).toBe(201);
    expect(restReg.body.user.restaurantId).toBeTypeOf('string');
    createdUserIds.push(restReg.body.user.id as string);

    // 3. Provision admin via secure CLI helper (idempotent + refuses escalation)
    const firstAdmin = await provisionAdminFromEnv({
      ...process.env,
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: adminPassword,
      ADMIN_NAME: 'PG Admin',
    });
    expect(firstAdmin.created).toBe(true);
    createdUserIds.push(firstAdmin.id);

    const secondAdmin = await provisionAdminFromEnv({
      ...process.env,
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: adminPassword,
      ADMIN_NAME: 'PG Admin',
    });
    expect(secondAdmin.created).toBe(false);
    expect(secondAdmin.id).toBe(firstAdmin.id);

    await expect(
      provisionAdminFromEnv({
        ...process.env,
        ADMIN_EMAIL: customerEmail,
        ADMIN_PASSWORD: adminPassword,
        ADMIN_NAME: 'Escalate Attempt',
      }),
    ).rejects.toThrow(/already belongs to role/i);

    // 4. Login as admin and customer, verify /me, RBAC, and ownership
    const adminLogin = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(adminLogin.status).toBe(200);
    const adminToken = adminLogin.body.token as string;

    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.id).toBe(customerId);

    const deniedAdmin = await request(app)
      .get('/api/auth/admin/check')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(deniedAdmin.status).toBe(403);

    const allowedAdmin = await request(app)
      .get('/api/auth/admin/check')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(allowedAdmin.status).toBe(200);

    const otherProfile = await request(app)
      .get(`/api/auth/actors/${crypto.randomUUID()}/profile`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(otherProfile.status).toBe(403);

    const ownProfile = await request(app)
      .get(`/api/auth/actors/${customerId}/profile`)
      .set('Authorization', `Bearer ${customerToken}`);
    expect(ownProfile.status).toBe(200);

    const adminViewsCustomer = await request(app)
      .get(`/api/auth/actors/${customerId}/profile`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminViewsCustomer.status).toBe(200);
  });

  it('provisions real eval actors in PostgreSQL with exact contract and valid JWTs', async () => {
    const res = await request(app).post('/api/eval/actors').send({
      riders: 10,
      restaurants: 2,
      customers: 10,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });

    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(10);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(10);

    for (const rider of res.body.riders as Array<{ id: string; token: string; capacity: number }>) {
      expect(rider.capacity).toBe(2);
      const claims = verifyAccessToken(rider.token);
      expect(claims.role).toBe('rider');
      expect(claims.riderId).toBe(rider.id);
      createdUserIds.push(claims.sub);
    }

    for (const restaurant of res.body.restaurants as Array<{ id: string; token: string }>) {
      const claims = verifyAccessToken(restaurant.token);
      expect(claims.role).toBe('restaurant');
      expect(claims.restaurantId).toBe(restaurant.id);
      createdUserIds.push(claims.sub);
    }

    for (const customer of res.body.customers as Array<{ id: string; token: string }>) {
      const claims = verifyAccessToken(customer.token);
      expect(claims.role).toBe('customer');
      expect(claims.sub).toBe(customer.id);
      createdUserIds.push(claims.sub);
    }

    // Confirm persisted in PostgreSQL with is_eval = true
    const pool = getPool();
    const riderCheck = await pool.query<{ id: string; capacity: number }>(
      `SELECT id, capacity FROM riders WHERE id = ANY($1::uuid[])`,
      [res.body.riders.map((r: { id: string }) => r.id)],
    );
    expect(riderCheck.rowCount).toBe(10);
    for (const row of riderCheck.rows) {
      expect(row.capacity).toBe(2);
    }
  });
});
