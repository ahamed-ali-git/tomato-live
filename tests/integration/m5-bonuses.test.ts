import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetEnvCache } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { closeRedis, getRedis } from '../../src/db/redis.js';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service.js';
import { removeRiderFromGeo } from '../../src/modules/riders/riders.location.js';

describe('Milestone 5 bonus integration tests (Rate Limiting, Batching & Surge Dispatch)', () => {
  const app = createApp();
  const runTag = crypto.randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdRiderIds: string[] = [];
  const dispatchService = new DispatchService();

  let customerToken = '';
  let restaurantToken = '';
  let restaurantId = '';
  let r1Id = '';
  let r1Token = '';
  let r2Id = '';
  let r2Token = '';

  const REST_LAT = 12.9716;
  const REST_LNG = 77.5946;

  beforeAll(async () => {
    process.env.ENABLE_RATE_LIMITING = 'true';
    process.env.RATE_LIMIT_LOCATION_MAX = '3';
    process.env.ENABLE_ROUTE_BATCHING = 'true';
    process.env.BATCH_MAX_DETOUR_KM = '2.0';
    process.env.ENABLE_SURGE_AWARE_DISPATCH = 'true';
    process.env.SURGE_DEMAND_SUPPLY_RATIO = '0.5';
    resetEnvCache();
    await runMigrations();

    const cust = await request(app).post('/api/auth/register').send({
      email: `m5-cust-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M5 Customer',
      role: 'customer',
    });
    customerToken = cust.body.token;
    createdUserIds.push(cust.body.user.id);

    const rest = await request(app).post('/api/auth/register').send({
      email: `m5-rest-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M5 Restaurant',
      role: 'restaurant',
      restaurant: {
        name: 'M5 Kitchen',
        address: 'Bengaluru',
        lat: REST_LAT,
        lng: REST_LNG,
      },
    });
    restaurantToken = rest.body.token;
    restaurantId = rest.body.user.restaurantId;
    createdUserIds.push(rest.body.user.id);

    const r1 = await request(app).post('/api/auth/register').send({
      email: `m5-r1-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M5 Rider 1',
      role: 'rider',
      riderCapacity: 2,
    });
    r1Id = r1.body.user.riderId;
    r1Token = r1.body.token;
    createdUserIds.push(r1.body.user.id);
    createdRiderIds.push(r1Id);

    const r2 = await request(app).post('/api/auth/register').send({
      email: `m5-r2-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M5 Rider 2',
      role: 'rider',
      riderCapacity: 2,
    });
    r2Id = r2.body.user.riderId;
    r2Token = r2.body.token;
    createdUserIds.push(r2.body.user.id);
    createdRiderIds.push(r2Id);
  });

  afterAll(async () => {
    process.env.RATE_LIMIT_LOCATION_MAX = '60';
    process.env.ENABLE_ROUTE_BATCHING = 'false';
    process.env.ENABLE_SURGE_AWARE_DISPATCH = 'false';
    resetEnvCache();

    const redis = getRedis();
    if (redis.status === 'wait') await redis.connect();
    for (const rid of createdRiderIds) {
      await removeRiderFromGeo(rid).catch(() => {});
    }
    for (const uid of createdUserIds) {
      await redis.del(`rl:rider_location:actor:${uid}`).catch(() => {});
    }

    const pool = getPool();
    if (createdUserIds.length > 0) {
      await pool.query(
        `DELETE FROM assignments WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1::uuid[]))`,
        [createdUserIds],
      );
      await pool.query(
        `DELETE FROM payments WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1::uuid[]))`,
        [createdUserIds],
      );
      await pool.query('DELETE FROM orders WHERE customer_id = ANY($1::uuid[])', [createdUserIds]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    }
    await Promise.all([closePool(), closeRedis()]);
  });

  it('enforces Redis actor-based rate limiting with HTTP 429 and Retry-After without blocking other riders', async () => {
    for (let i = 0; i < 3; i++) {
      const ok = await request(app)
        .post(`/api/riders/${r1Id}/location`)
        .set('Authorization', `Bearer ${r1Token}`)
        .send({ lat: REST_LAT, lng: REST_LNG });
      expect(ok.status).toBe(200);
    }

    const blocked = await request(app)
      .post(`/api/riders/${r1Id}/location`)
      .set('Authorization', `Bearer ${r1Token}`)
      .send({ lat: REST_LAT, lng: REST_LNG });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeTruthy();
    expect(blocked.body.error.code).toBe('RATE_LIMITED');

    // Different rider sharing same IP MUST NOT be blocked
    const r2Ok = await request(app)
      .post(`/api/riders/${r2Id}/location`)
      .set('Authorization', `Bearer ${r2Token}`)
      .send({ lat: REST_LAT + 0.005, lng: REST_LNG });
    expect(r2Ok.status).toBe(200);
  });

  it('prefers idle rider over closer loaded rider when surge-aware dispatch is enabled', async () => {
    // r1 is closer (0km) but already has active_load=1; r2 is ~550m away with active_load=0
    await getPool().query(
      `UPDATE riders SET active_load = 1, status = 'available' WHERE id = $1`,
      [r1Id],
    );
    await getPool().query(
      `UPDATE riders SET active_load = 0, status = 'available' WHERE id = $1`,
      [r2Id],
    );

    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `m5-surge-${runTag}`)
      .send({
        restaurant_id: restaurantId,
        items: [{ name: 'Idli', quantity: 1, unit_price: 80.0 }],
        total: 80.0,
        delivery_address: 'Near Center',
        delivery_lat: REST_LAT + 0.005,
        delivery_lng: REST_LNG,
      });
    expect(created.status).toBe(201);
    const orderId = created.body.id as string;

    await getPool().query(
      `UPDATE orders SET payment_status = 'captured', status = 'ready' WHERE id = $1`,
      [orderId],
    );

    const outcome = await dispatchService.attemptDispatchOrder(orderId, 1);
    expect(outcome.action).toBe('offered');
    if (outcome.action === 'offered') {
      expect(outcome.riderId).toBe(r2Id);
    }

    // Confirm restaurant token still works and /health/ready responds 200
    expect(restaurantToken.length).toBeGreaterThan(10);
    const readyRes = await request(app).get('/health/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.ready).toBe(true);
  });
});
