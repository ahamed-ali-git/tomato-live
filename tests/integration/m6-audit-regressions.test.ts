import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { getEnv, resetEnvCache } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { closeRedis } from '../../src/db/redis.js';
import { DispatchRuntime } from '../../src/modules/dispatch/dispatch.queue.js';
import { DispatchService } from '../../src/modules/dispatch/dispatch.service.js';
import { removeRiderFromGeo } from '../../src/modules/riders/riders.location.js';
import type { LlmClient } from '../../src/modules/support/support.llm.js';
import { SupportService } from '../../src/modules/support/support.service.js';
import {
  trackingBroker,
  type TrackingEventPayload,
} from '../../src/modules/tracking/tracking.events.js';
import { publishOfflineEventsForStaleRiders } from '../../src/modules/tracking/tracking.service.js';

describe('Targeted Audit Regression Tests (Findings 1–6)', () => {
  const runTag = crypto.randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdRiderIds: string[] = [];
  const dispatchService = new DispatchService();
  const runtime = new DispatchRuntime(dispatchService, {
    queueName: `tomato-audit-test-${runTag}`,
    offerTimeoutSeconds: 30,
    radiusKm: 5,
    offlineSeconds: 60,
    retryDelayMs: 300,
    outboxPollIntervalMs: 5000,
    workerConcurrency: 3,
  });

  // Mock LLM that refuses to call any tool and returns invented text
  const noToolLlm: LlmClient = {
    async generate() {
      return {
        text: 'Your order is probably stuck in traffic and will arrive in 2 minutes!',
        functionCalls: [],
      };
    },
  };

  const app = createApp({
    supportService: new SupportService(noToolLlm),
  });

  const REST_LAT = 12.9716;
  const REST_LNG = 77.5946;

  let customerToken = '';
  let restaurantId = '';
  let r1Id = '';
  let r1Token = '';
  let r2Id = '';
  let r2Token = '';

  beforeAll(async () => {
    resetEnvCache();
    await runMigrations();

    const cust = await request(app).post('/api/auth/register').send({
      email: `audit-cust-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'Audit Customer',
      role: 'customer',
    });
    customerToken = cust.body.token;
    createdUserIds.push(cust.body.user.id);

    const rest = await request(app).post('/api/auth/register').send({
      email: `audit-rest-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'Audit Restaurant',
      role: 'restaurant',
      restaurant: {
        name: 'Audit Kitchen',
        address: 'Bengaluru',
        lat: REST_LAT,
        lng: REST_LNG,
      },
    });
    restaurantId = rest.body.user.restaurantId;
    createdUserIds.push(rest.body.user.id);

    const r1 = await request(app).post('/api/auth/register').send({
      email: `audit-r1-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'Audit Rider 1',
      role: 'rider',
      riderCapacity: 2,
    });
    r1Id = r1.body.user.riderId;
    r1Token = r1.body.token;
    createdUserIds.push(r1.body.user.id);
    createdRiderIds.push(r1Id);

    const r2 = await request(app).post('/api/auth/register').send({
      email: `audit-r2-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'Audit Rider 2',
      role: 'rider',
      riderCapacity: 2,
    });
    r2Id = r2.body.user.riderId;
    r2Token = r2.body.token;
    createdUserIds.push(r2.body.user.id);
    createdRiderIds.push(r2Id);

    await runtime.start();
  });

  afterAll(async () => {
    await runtime.stop();
    await trackingBroker.close();
    for (const rid of createdRiderIds) {
      await removeRiderFromGeo(rid).catch(() => {});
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

  async function createReadyOrder(tag: string): Promise<string> {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `audit-${runTag}-${tag}`)
      .send({
        restaurant_id: restaurantId,
        items: [{ name: 'Audit Dosa', quantity: 1, unit_price: 100.0 }],
        total: 100.0,
        delivery_address: 'Indiranagar',
        delivery_lat: 12.975,
        delivery_lng: 77.61,
      });
    expect(res.status).toBe(201);
    const orderId = res.body.id as string;
    await getPool().query(
      `UPDATE orders SET payment_status = 'captured', status = 'ready' WHERE id = $1`,
      [orderId],
    );
    return orderId;
  }

  it('Finding 1: late acceptance of expired offer triggers safe redispatch to next eligible rider', async () => {
    await request(app)
      .post(`/api/riders/${r1Id}/location`)
      .set('Authorization', `Bearer ${r1Token}`)
      .send({ lat: REST_LAT + 0.0005, lng: REST_LNG });
    await request(app)
      .post(`/api/riders/${r2Id}/location`)
      .set('Authorization', `Bearer ${r2Token}`)
      .send({ lat: REST_LAT + 0.004, lng: REST_LNG });

    const orderId = await createReadyOrder('late-accept');

    // Insert an already-expired pending offer for r1 (simulating expiry job not yet executed)
    const expiredOfferId = (
      await getPool().query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, status, expires_at, dispatch_attempt)
         VALUES ($1, $2, 'pending', clock_timestamp() - INTERVAL '2 seconds', 1)
         RETURNING id`,
        [orderId, r1Id],
      )
    ).rows[0]!.id;

    // Late acceptance MUST return 409 and enqueue a durable outbox retry
    const late = await request(app)
      .post(`/api/riders/${r1Id}/offers/${expiredOfferId}/accept`)
      .set('Authorization', `Bearer ${r1Token}`);
    expect(late.status).toBe(409);

    const outbox = await getPool().query<{ status: string }>(
      `SELECT status FROM dispatch_outbox WHERE order_id = $1 AND event_type = 'order.ready'`,
      [orderId],
    );
    expect(outbox.rows[0]?.status).toBe('pending');

    // Next maintenance tick redispatches to r2 (next eligible rider)
    await runtime.runMaintenanceTick();
    await new Promise((r) => setTimeout(r, 800));

    const r2Offers = await request(app)
      .get(`/api/riders/${r2Id}/offers`)
      .set('Authorization', `Bearer ${r2Token}`);
    expect(r2Offers.status).toBe(200);
    const offeredOrder = (r2Offers.body.offers as Array<{ order_id: string }>).find(
      (o) => o.order_id === orderId,
    );
    expect(offeredOrder).toBeTruthy();

    await removeRiderFromGeo(r1Id);
    await removeRiderFromGeo(r2Id);
  });

  it('Finding 2: refuses llm_tool_calling mode when zero authorized tools were called', async () => {
    const orderId = await createReadyOrder('ai-zero-tools');
    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ order_id: orderId, question: 'Where is my order?' });
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('deterministic_fallback');
    expect(res.body.tools_used).toEqual([]);
    expect(res.body.fallback_reason).toContain('did not invoke');
    expect(res.body.answer).not.toContain('traffic');
  });

  it('Finding 3: recovers orphaned READY orders after non-persistent Redis queue loss', async () => {
    const orderId = await createReadyOrder('orphan-redis-loss');

    // Simulate queue loss: outbox already marked 'dispatched', no active pending offer
    await getPool().query(
      `INSERT INTO dispatch_outbox (order_id, event_type, status, processed_at)
       VALUES ($1, 'order.ready', 'dispatched', NOW())
       ON CONFLICT (order_id, event_type) DO UPDATE SET status = 'dispatched'`,
      [orderId],
    );

    const orphaned = await dispatchService.findOrphanedReadyOrderIds(50);
    expect(orphaned).toContain(orderId);
  });

  it('Finding 5: emits rider.offline SSE event with null ETA when assigned rider goes silent >60s', async () => {
    const orderId = await createReadyOrder('offline-sse');
    await getPool().query(
      `UPDATE orders SET assigned_rider_id = $1, status = 'picked_up' WHERE id = $2`,
      [r1Id, orderId],
    );
    await getPool().query(
      `UPDATE riders SET last_seen_at = NOW() - INTERVAL '120 seconds', current_lat = $2, current_lng = $3 WHERE id = $1`,
      [r1Id, REST_LAT, REST_LNG],
    );

    const received: TrackingEventPayload[] = [];
    const unsubscribe = await trackingBroker.subscribe(orderId, (ev) => {
      received.push(ev);
    });

    try {
      const emitted = await publishOfflineEventsForStaleRiders();
      expect(emitted).toBeGreaterThanOrEqual(1);
      await new Promise((r) => setTimeout(r, 200));

      const offlineEvent = received.find((e) => e.event_type === 'rider.offline');
      expect(offlineEvent).toBeTruthy();
      expect(offlineEvent?.rider_online).toBe(false);
      expect(offlineEvent?.eta_seconds).toBeNull();
    } finally {
      await unsubscribe();
    }
  });

  it('Finding 6: enforces default 30-second offer expiration window', async () => {
    expect(getEnv().OFFER_TIMEOUT_SECONDS).toBe(30);

    await request(app)
      .post(`/api/riders/${r1Id}/location`)
      .set('Authorization', `Bearer ${r1Token}`)
      .send({ lat: REST_LAT, lng: REST_LNG });

    const orderId = await createReadyOrder('timeout-30s');
    const outcome = await dispatchService.attemptDispatchOrder(orderId, 1);
    expect(outcome.action).toBe('offered');
    if (outcome.action === 'offered') {
      const deltaSeconds = (Date.parse(outcome.expiresAt) - Date.now()) / 1000;
      expect(deltaSeconds).toBeGreaterThanOrEqual(27);
      expect(deltaSeconds).toBeLessThanOrEqual(33);
    }
    await removeRiderFromGeo(r1Id);
  });
});
