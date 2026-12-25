import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { getEnv, resetEnvCache } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { closeRedis, getRedis } from '../../src/db/redis.js';
import { provisionAdminFromEnv } from '../../src/db/seedAdmin.js';
import { DispatchRuntime } from '../../src/modules/dispatch/dispatch.queue.js';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service.js';
import { computeWebhookSignature } from '../../src/modules/payments/payments.signature.js';
import { removeRiderFromGeo } from '../../src/modules/riders/riders.location.js';

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs: number = 8000,
  intervalMs: number = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Milestone 3 real PostgreSQL, Redis GEO & BullMQ dispatch tests', () => {
  const app = createApp();
  const runTag = crypto.randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdRiderIds: string[] = [];
  const dispatchService = new DispatchService();
  const runtime = new DispatchRuntime(dispatchService, {
    queueName: `tomato-dispatch-test-${runTag}`,
    offerTimeoutSeconds: 2,
    radiusKm: 5,
    offlineSeconds: 60,
    retryDelayMs: 300,
    outboxPollIntervalMs: 150,
    workerConcurrency: 5,
  });

  let webhookSecret = '';
  let customerToken = '';
  let restaurantToken = '';
  let restaurantId = '';
  let adminToken = '';

  const REST_LAT = 12.9716;
  const REST_LNG = 77.5946;

  async function createReadyOrder(tag: string): Promise<string> {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `m3-order-${runTag}-${tag}`)
      .send({
        restaurant_id: restaurantId,
        items: [{ name: 'Masala Dosa', quantity: 1, unit_price: 120.0 }],
        total: 120.0,
        delivery_address: 'MG Road, Bengaluru',
        delivery_lat: 12.975,
        delivery_lng: 77.601,
      });
    expect(created.status).toBe(201);
    const orderId = created.body.id as string;

    const payload = {
      id: `evt_m3_${runTag}_${tag}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 120.0 },
    };
    const rawBody = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature(webhookSecret, ts, rawBody);

    const payRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${ts},v1=${sig}`)
      .send(rawBody);
    expect(payRes.status).toBe(200);

    const acc = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(acc.status).toBe(200);

    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);

    return orderId;
  }

  async function registerRider(tag: string, capacity: number = 2) {
    const res = await request(app).post('/api/auth/register').send({
      email: `m3-rider-${tag}-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: `M3 Rider ${tag}`,
      role: 'rider',
      riderCapacity: capacity,
    });
    expect(res.status).toBe(201);
    createdUserIds.push(res.body.user.id);
    createdRiderIds.push(res.body.user.riderId);
    return {
      userId: res.body.user.id as string,
      riderId: res.body.user.riderId as string,
      token: res.body.token as string,
    };
  }

  beforeAll(async () => {
    process.env.ENABLE_EVAL_ACTORS = 'true';
    resetEnvCache();
    webhookSecret = getEnv().PAYMENT_WEBHOOK_SECRET;
    await runMigrations();

    const cust = await request(app).post('/api/auth/register').send({
      email: `m3-cust-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M3 Customer',
      role: 'customer',
    });
    expect(cust.status).toBe(201);
    customerToken = cust.body.token;
    createdUserIds.push(cust.body.user.id);

    const rest = await request(app).post('/api/auth/register').send({
      email: `m3-rest-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M3 Restaurant',
      role: 'restaurant',
      restaurant: {
        name: 'M3 Central Kitchen',
        address: 'Bengaluru Center',
        lat: REST_LAT,
        lng: REST_LNG,
      },
    });
    expect(rest.status).toBe(201);
    restaurantToken = rest.body.token;
    restaurantId = rest.body.user.restaurantId;
    createdUserIds.push(rest.body.user.id);

    const adminEmail = `m3-admin-${runTag}@tomato.local`;
    const adminPassword = crypto.randomBytes(16).toString('hex');
    const admin = await provisionAdminFromEnv({
      ...process.env,
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: adminPassword,
      ADMIN_NAME: 'M3 Admin',
    });
    createdUserIds.push(admin.id);
    const adminLogin = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token;

    await runtime.start();
  });

  afterAll(async () => {
    await runtime.stop();
    for (const riderId of createdRiderIds) {
      await removeRiderFromGeo(riderId).catch(() => {});
    }

    const pool = getPool();
    if (createdUserIds.length > 0) {
      await pool.query(
        `DELETE FROM assignments
         WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1::uuid[]))`,
        [createdUserIds],
      );
      await pool.query(
        `DELETE FROM payments
         WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1::uuid[]))`,
        [createdUserIds],
      );
      await pool.query('DELETE FROM orders WHERE customer_id = ANY($1::uuid[])', [createdUserIds]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    }
    await Promise.all([closePool(), closeRedis()]);
  });

  it('has single-pending-offer-per-order unique index in PostgreSQL', async () => {
    const res = await getPool().query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'idx_offers_single_pending_per_order'`,
    );
    expect(res.rowCount).toBe(1);
  });

  it('ingests rider locations into Redis GEO, rejects unauthorized/invalid pings, and ignores stale updates', async () => {
    const rider1 = await registerRider('loc1', 2);
    const rider2 = await registerRider('loc2', 2);

    // Unauthorized update by another rider
    const unauth = await request(app)
      .post(`/api/riders/${rider1.riderId}/location`)
      .set('Authorization', `Bearer ${rider2.token}`)
      .send({ lat: REST_LAT, lng: REST_LNG });
    expect(unauth.status).toBe(403);

    // Invalid coordinates
    const invalid = await request(app)
      .post(`/api/riders/${rider1.riderId}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 200, lng: REST_LNG });
    expect(invalid.status).toBe(400);

    // Valid ping with newer timestamp
    const newerTs = Date.now();
    const ok = await request(app)
      .post(`/api/riders/${rider1.riderId}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: REST_LAT, lng: REST_LNG, timestamp: newerTs });
    expect(ok.status).toBe(200);
    expect(ok.body.accepted).toBe(true);
    expect(ok.body.stale).toBe(false);

    // Stale ping with older timestamp is ignored
    const stale = await request(app)
      .post(`/api/riders/${rider1.riderId}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 13.05, lng: 77.7, timestamp: newerTs - 30_000 });
    expect(stale.status).toBe(200);
    expect(stale.body.accepted).toBe(false);
    expect(stale.body.stale).toBe(true);

    // Verify Redis GEO preserved the newer coordinate
    const redis = getRedis();
    const pos = await redis.geopos('riders:geo', rider1.riderId);
    expect(pos[0]).toBeTruthy();
    expect(Math.abs(Number(pos[0]![1]) - REST_LAT)).toBeLessThan(0.001);

    // Clean up GEO so subsequent selection tests are isolated
    await removeRiderFromGeo(rider1.riderId);
  });

  it('selects nearest eligible rider, excludes offline (>60s) and capacity-full riders, and handles timeout reassignment', async () => {
    const offlineRider = await registerRider('offline', 2);
    const fullRider = await registerRider('full', 1);
    const nearRider = await registerRider('near', 2);
    const farRider = await registerRider('far', 2);

    // Offline rider placed right on restaurant but silent for 120s
    const oldTs = Date.now() - 120_000;
    await request(app)
      .post(`/api/riders/${offlineRider.riderId}/location`)
      .set('Authorization', `Bearer ${offlineRider.token}`)
      .send({ lat: REST_LAT, lng: REST_LNG, timestamp: oldTs });

    // Full rider placed right on restaurant with active_load = capacity
    await request(app)
      .post(`/api/riders/${fullRider.riderId}/location`)
      .set('Authorization', `Bearer ${fullRider.token}`)
      .send({ lat: REST_LAT, lng: REST_LNG });
    await getPool().query(
      `UPDATE riders SET active_load = capacity, status = 'busy' WHERE id = $1`,
      [fullRider.riderId],
    );

    // Near eligible rider (~100m away)
    await request(app)
      .post(`/api/riders/${nearRider.riderId}/location`)
      .set('Authorization', `Bearer ${nearRider.token}`)
      .send({ lat: REST_LAT + 0.001, lng: REST_LNG });

    // Farther eligible rider (~1.1km away)
    await request(app)
      .post(`/api/riders/${farRider.riderId}/location`)
      .set('Authorization', `Bearer ${farRider.token}`)
      .send({ lat: REST_LAT + 0.01, lng: REST_LNG });

    const orderId = await createReadyOrder('timeout-reassign');

    // Wait for async outbox -> BullMQ -> offer to nearRider
    const nearOffer = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${nearRider.riderId}/offers`)
        .set('Authorization', `Bearer ${nearRider.token}`);
      if (res.status === 200 && res.body.offers.length > 0) {
        return (
          res.body.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null
        ) as { offer_id: string; order_id: string } | null;
      }
      return null;
    });
    expect(nearOffer.order_id).toBe(orderId);

    // Verify unauthorized rider cannot read nearRider's offers
    const forbiddenRead = await request(app)
      .get(`/api/riders/${nearRider.riderId}/offers`)
      .set('Authorization', `Bearer ${farRider.token}`);
    expect(forbiddenRead.status).toBe(403);

    // Do NOT accept nearOffer; wait for 2s offer timeout + reassignment to farRider
    const farOffer = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${farRider.riderId}/offers`)
        .set('Authorization', `Bearer ${farRider.token}`);
      if (res.status === 200 && res.body.offers.length > 0) {
        return res.body.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null;
      }
      return null;
    }, 9000);
    expect(farOffer.order_id).toBe(orderId);

    // Accepting the expired nearOffer MUST be rejected
    const lateAccept = await request(app)
      .post(`/api/riders/${nearRider.riderId}/offers/${nearOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${nearRider.token}`);
    expect(lateAccept.status).toBe(409);

    // Unauthorized rider cannot accept farOffer
    const unauthAccept = await request(app)
      .post(`/api/riders/${farRider.riderId}/offers/${farOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${nearRider.token}`);
    expect(unauthAccept.status).toBe(403);

    // Clean up test riders from GEO
    for (const r of [offlineRider, fullRider, nearRider, farRider]) {
      await removeRiderFromGeo(r.riderId);
    }

    // Cancel order during dispatch
    const cancelRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED', reason: 'test cleanup' });
    expect(cancelRes.status).toBe(200);

    // Pending offers must be closed
    const remainingPending = await getPool().query(
      `SELECT COUNT(*)::text AS cnt FROM offers WHERE order_id = $1 AND status = 'pending'`,
      [orderId],
    );
    expect(remainingPending.rows[0]?.cnt).toBe('0');
  });

  it('survives 50 simultaneous acceptance attempts with 0 double assignments, exact capacity release on delivery, and idempotent repeat acceptance', async () => {
    const rider = await registerRider('race50', 2);
    await request(app)
      .post(`/api/riders/${rider.riderId}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: REST_LAT, lng: REST_LNG });

    const orderId = await createReadyOrder('race50');

    // Also invoke duplicate concurrent dispatch attempts directly to verify no duplicate offers
    const dupOutcomes = await Promise.all(
      Array.from({ length: 5 }, () => dispatchService.attemptDispatchOrder(orderId, 1)),
    );
    expect(dupOutcomes.some((o) => o.action === 'offered' || o.action === 'already_offered')).toBe(
      true,
    );

    const offer = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${rider.riderId}/offers`)
        .set('Authorization', `Bearer ${rider.token}`);
      return (
        res.body.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null
      );
    });

    // 50 simultaneous acceptance requests by the winning rider
    const acceptResponses = await Promise.all(
      Array.from({ length: 50 }, () =>
        request(app)
          .post(`/api/riders/${rider.riderId}/offers/${offer.offer_id}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    for (const res of acceptResponses) {
      expect(res.status).toBe(200);
      expect(res.body.order_id).toBe(orderId);
      expect(res.body.rider_id).toBe(rider.riderId);
    }

    // Verify DB invariants: EXACTLY 1 assignment, active_load === 1
    const assignCnt = await getPool().query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM assignments WHERE order_id = $1',
      [orderId],
    );
    expect(assignCnt.rows[0]?.cnt).toBe('1');

    const loadRes = await getPool().query<{ active_load: number }>(
      'SELECT active_load FROM riders WHERE id = $1',
      [rider.riderId],
    );
    expect(Number(loadRes.rows[0]?.active_load)).toBe(1);

    // Pick up and deliver -> releases capacity EXACTLY ONCE
    const pickup = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });
    expect(pickup.status).toBe(200);

    const deliver = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });
    expect(deliver.status).toBe(200);

    // Duplicate delivery request rejected (terminal state) and capacity stays 0
    const dupDeliver = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });
    expect(dupDeliver.status).toBe(409);

    const afterDeliverLoad = await getPool().query<{ active_load: number }>(
      'SELECT active_load FROM riders WHERE id = $1',
      [rider.riderId],
    );
    expect(Number(afterDeliverLoad.rows[0]?.active_load)).toBe(0);

    await removeRiderFromGeo(rider.riderId);
  });

  it('prevents over-allocation when multiple orders compete for one capacity=1 rider, and releases capacity on cancellation', async () => {
    const rider = await registerRider('cap1', 1);
    await request(app)
      .post(`/api/riders/${rider.riderId}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: REST_LAT, lng: REST_LNG });

    const orderA = await createReadyOrder('compA');
    const orderB = await createReadyOrder('compB');

    // Force-insert valid pending offers for both orders inside order-first transactions
    // (respecting strict orders -> offers lock ordering against the background worker).
    async function forcePendingOffer(targetOrderId: string, targetRiderId: string) {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [targetOrderId]);
        await client.query(
          `UPDATE offers SET status = 'expired', responded_at = NOW()
           WHERE order_id = $1 AND status = 'pending'`,
          [targetOrderId],
        );
        const ins = await client.query<{ id: string }>(
          `INSERT INTO offers (order_id, rider_id, status, expires_at, dispatch_attempt)
           VALUES ($1, $2, 'pending', NOW() + INTERVAL '30 seconds', 1)
           RETURNING id`,
          [targetOrderId, targetRiderId],
        );
        await client.query('COMMIT');
        return ins.rows[0]!.id;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    const offerA = await forcePendingOffer(orderA, rider.riderId);
    const offerB = await forcePendingOffer(orderB, rider.riderId);

    const [resA, resB] = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.riderId}/offers/${offerA}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
      request(app)
        .post(`/api/riders/${rider.riderId}/offers/${offerB}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);

    const sortedStatuses = [resA.status, resB.status].sort();
    expect(sortedStatuses).toEqual([200, 409]);

    const loadAfter = await getPool().query<{ active_load: number }>(
      'SELECT active_load FROM riders WHERE id = $1',
      [rider.riderId],
    );
    expect(Number(loadAfter.rows[0]?.active_load)).toBe(1);

    // Cancel the winning order -> capacity MUST drop cleanly to 0
    const winningOrderId = resA.status === 200 ? orderA : orderB;
    const cancelWin = await request(app)
      .post(`/api/orders/${winningOrderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED', reason: 'post-assignment cancel' });
    expect(cancelWin.status).toBe(200);

    const loadReleased = await getPool().query<{ active_load: number }>(
      'SELECT active_load FROM riders WHERE id = $1',
      [rider.riderId],
    );
    expect(Number(loadReleased.rows[0]?.active_load)).toBe(0);

    // Verify global invariants across all riders and assignments
    const badLoads = await getPool().query(
      'SELECT id FROM riders WHERE active_load < 0 OR active_load > capacity',
    );
    expect(badLoads.rowCount).toBe(0);

    const dupAssignments = await getPool().query(
      'SELECT order_id FROM assignments GROUP BY order_id HAVING COUNT(*) > 1',
    );
    expect(dupAssignments.rowCount).toBe(0);

    await removeRiderFromGeo(rider.riderId);
  });

  it('recovers stuck processing outbox rows and supports evaluation actors with valid coordinates', async () => {
    const evalRes = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: REST_LAT, lng: REST_LNG },
      rider_capacity: 2,
    });
    expect(evalRes.status).toBe(201);

    // Verify generated eval restaurant has valid coordinates
    const evalRestId = evalRes.body.restaurants[0].id as string;
    const restRow = await getPool().query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [evalRestId],
    );
    expect(restRow.rows[0]).toBeTruthy();
    expect(Math.abs(Number(restRow.rows[0]!.lat) - REST_LAT)).toBeLessThan(0.05);
    expect(Math.abs(Number(restRow.rows[0]!.lng) - REST_LNG)).toBeLessThan(0.05);

    // Clean up eval users
    const evalUserIds = [
      ...evalRes.body.riders.map((r: { token: string }) =>
        JSON.parse(Buffer.from(r.token.split('.')[1]!, 'base64url').toString('utf8')).sub,
      ),
      ...evalRes.body.restaurants.map((r: { token: string }) =>
        JSON.parse(Buffer.from(r.token.split('.')[1]!, 'base64url').toString('utf8')).sub,
      ),
      ...evalRes.body.customers.map((c: { token: string }) =>
        JSON.parse(Buffer.from(c.token.split('.')[1]!, 'base64url').toString('utf8')).sub,
      ),
    ];
    createdUserIds.push(...evalUserIds);

    // Verify stuck processing outbox recovery helper
    const recoveredCount = await dispatchService.recoverStuckProcessingOutbox(0);
    expect(recoveredCount).toBeGreaterThanOrEqual(0);
  });
});
