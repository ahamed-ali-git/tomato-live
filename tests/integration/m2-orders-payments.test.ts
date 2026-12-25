import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { getEnv, resetEnvCache } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closePool, getPool } from '../../src/db/pool.js';
import { closeRedis } from '../../src/db/redis.js';
import { provisionAdminFromEnv } from '../../src/db/seedAdmin.js';
import { computeWebhookSignature } from '../../src/modules/payments/payments.signature.js';

function buildSignedWebhook(
  secret: string,
  payload: Record<string, unknown>,
  timestamp: number = Math.floor(Date.now() / 1000),
) {
  const rawBody = JSON.stringify(payload);
  const sig = computeWebhookSignature(secret, timestamp, rawBody);
  return { rawBody, header: `t=${timestamp},v1=${sig}` };
}

describe('Milestone 2 real PostgreSQL & Redis integration tests (Orders & Payments)', () => {
  const app = createApp();
  const runTag = crypto.randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  let webhookSecret = '';

  let customerToken = '';
  let otherCustomerToken = '';
  let restaurantToken = '';
  let otherRestaurantToken = '';
  let restaurantId = '';
  let riderId = '';
  let riderToken = '';
  let otherRiderToken = '';
  let adminToken = '';

  beforeAll(async () => {
    resetEnvCache();
    webhookSecret = getEnv().PAYMENT_WEBHOOK_SECRET;
    await runMigrations();

    // Provision customers, restaurants, riders, and admin
    const cust1 = await request(app).post('/api/auth/register').send({
      email: `m2-cust1-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M2 Customer 1',
      role: 'customer',
    });
    expect(cust1.status).toBe(201);
    customerToken = cust1.body.token;
    createdUserIds.push(cust1.body.user.id);

    const cust2 = await request(app).post('/api/auth/register').send({
      email: `m2-cust2-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M2 Customer 2',
      role: 'customer',
    });
    expect(cust2.status).toBe(201);
    otherCustomerToken = cust2.body.token;
    createdUserIds.push(cust2.body.user.id);

    const rest1 = await request(app).post('/api/auth/register').send({
      email: `m2-rest1-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M2 Restaurant Owner 1',
      role: 'restaurant',
      restaurant: {
        name: 'M2 Biryani House',
        address: 'Koramangala, Bengaluru',
        lat: 12.9352,
        lng: 77.6245,
      },
    });
    expect(rest1.status).toBe(201);
    restaurantToken = rest1.body.token;
    restaurantId = rest1.body.user.restaurantId;
    createdUserIds.push(rest1.body.user.id);

    const rest2 = await request(app).post('/api/auth/register').send({
      email: `m2-rest2-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M2 Restaurant Owner 2',
      role: 'restaurant',
      restaurant: {
        name: 'M2 Other Kitchen',
        address: 'HSR Layout, Bengaluru',
        lat: 12.9121,
        lng: 77.6446,
      },
    });
    expect(rest2.status).toBe(201);
    otherRestaurantToken = rest2.body.token;
    createdUserIds.push(rest2.body.user.id);

    const r1 = await request(app).post('/api/auth/register').send({
      email: `m2-rider1-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M2 Rider 1',
      role: 'rider',
      riderCapacity: 2,
    });
    expect(r1.status).toBe(201);
    riderId = r1.body.user.riderId;
    riderToken = r1.body.token;
    createdUserIds.push(r1.body.user.id);

    const r2 = await request(app).post('/api/auth/register').send({
      email: `m2-rider2-${runTag}@tomato.local`,
      password: 'StrongPassword123!',
      name: 'M2 Rider 2',
      role: 'rider',
      riderCapacity: 2,
    });
    expect(r2.status).toBe(201);
    otherRiderToken = r2.body.token;
    createdUserIds.push(r2.body.user.id);

    const adminEmail = `m2-admin-${runTag}@tomato.local`;
    const adminPassword = crypto.randomBytes(16).toString('hex');
    const admin = await provisionAdminFromEnv({
      ...process.env,
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: adminPassword,
      ADMIN_NAME: 'M2 Admin',
    });
    createdUserIds.push(admin.id);

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.token;
  });

  afterAll(async () => {
    const pool = getPool();
    // Delete dependent rows before users (orders/payments reference users with RESTRICT)
    if (createdUserIds.length > 0) {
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

  function orderPayload(overrides: Record<string, unknown> = {}) {
    return {
      restaurant_id: restaurantId,
      items: [
        { name: 'Hyderabadi Biryani', quantity: 1, unit_price: 250.0 },
        { name: 'Raita', quantity: 1, unit_price: 49.5 },
      ],
      total: 299.5,
      delivery_address: '100 Feet Road, Indiranagar, Bengaluru',
      delivery_lat: 12.9716,
      delivery_lng: 77.5946,
      ...overrides,
    };
  }

  it('has dispatch_outbox table and orders.payment_status column', async () => {
    const pool = getPool();
    const tableRes = await pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'dispatch_outbox'`,
    );
    expect(tableRes.rowCount).toBe(1);

    const colRes = await pool.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'payment_status'`,
    );
    expect(colRes.rowCount).toBe(1);
  });

  it('rejects missing Idempotency-Key, non-customer actors, and invalid order payloads (with no dangling idempotency record)', async () => {
    const missingKey = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send(orderPayload());
    expect(missingKey.status).toBe(400);

    const restaurantCreates = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${restaurantToken}`)
      .set('Idempotency-Key', `rest-blocked-${runTag}`)
      .send(orderPayload());
    expect(restaurantCreates.status).toBe(403);

    const badTotalKey = `bad-total-${runTag}`;
    const badTotal = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', badTotalKey)
      .send(orderPayload({ total: 100.0 }));
    expect(badTotal.status).toBe(400);

    const missingRestKey = `missing-rest-${runTag}`;
    const missingRest = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', missingRestKey)
      .send(orderPayload({ restaurant_id: crypto.randomUUID() }));
    expect(missingRest.status).toBe(404);

    // Transaction rollback check: no idempotency record saved for rolled-back creation
    const idemCheck = await getPool().query(
      'SELECT 1 FROM idempotency_records WHERE idempotency_key = $1',
      [missingRestKey],
    );
    expect(idemCheck.rowCount).toBe(0);
  });

  it('handles duplicate idempotency keys, payload mismatch (409), and 50 concurrent duplicate requests', async () => {
    const key = `concurrent-50-${runTag}`;
    const payload = orderPayload();

    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', key)
          .send(payload),
      ),
    );

    const ids = new Set<string>();
    let replayCount = 0;
    for (const res of responses) {
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('PLACED');
      expect(res.body.payment_status).toBe('pending');
      expect(res.body.total).toBe(299.5);
      ids.add(res.body.id);
      if (res.headers['x-idempotent-replay'] === 'true') {
        replayCount += 1;
      }
    }

    expect(ids.size).toBe(1);
    expect(replayCount).toBe(49);

    const orderId = Array.from(ids)[0]!;
    const countRes = await getPool().query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM orders WHERE id = $1',
      [orderId],
    );
    expect(countRes.rows[0]?.cnt).toBe('1');

    // Same key with different payload -> 409 Conflict
    const conflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', key)
      .send(orderPayload({ delivery_address: 'Different Address' }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('CONFLICT');
  });

  it('enforces payment webhook signatures, replay window, amount match, concurrency, full lifecycle, RBAC, and READY outbox', async () => {
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `lifecycle-${runTag}`)
      .send(orderPayload());
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id as string;

    // Authorization checks on GET /api/orders/:id
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${customerToken}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${restaurantToken}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${adminToken}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${otherCustomerToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${otherRestaurantToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${otherRiderToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/orders/${crypto.randomUUID()}`).set('Authorization', `Bearer ${adminToken}`)).status,
    ).toBe(404);

    // Unpaid order acceptance MUST be rejected
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);

    // Webhook signature rejections
    const webhookBody = {
      id: `evt_ok_${runTag}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 299.5 },
    };

    // Missing signature
    const missingSig = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(webhookBody));
    expect(missingSig.status).toBe(401);

    // Forged signature
    const forgedSig = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}`)
      .send(JSON.stringify(webhookBody));
    expect(forgedSig.status).toBe(401);

    // Expired signature (10 minutes ago, tolerance 300s)
    const expired = buildSignedWebhook(
      webhookSecret,
      webhookBody,
      Math.floor(Date.now() / 1000) - 600,
    );
    const expiredRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', expired.header)
      .send(expired.rawBody);
    expect(expiredRes.status).toBe(401);

    // Modified raw request body (whitespace changed after signing)
    const signedOriginal = buildSignedWebhook(webhookSecret, webhookBody);
    const modifiedRaw = signedOriginal.rawBody + ' ';
    const modifiedRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signedOriginal.header)
      .send(modifiedRaw);
    expect(modifiedRes.status).toBe(401);

    // Wrong payment amount -> 400 (rolls back cleanly, order stays pending)
    const wrongAmount = buildSignedWebhook(webhookSecret, {
      id: `evt_bad_amt_${runTag}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 150.0 },
    });
    const wrongAmtRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', wrongAmount.header)
      .send(wrongAmount.rawBody);
    expect(wrongAmtRes.status).toBe(400);

    // 5 concurrent identical valid webhook events -> exactly 1 succeeds (200), 4 conflict (409)
    const valid = buildSignedWebhook(webhookSecret, webhookBody);
    const webhookResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', valid.header)
          .send(valid.rawBody),
      ),
    );
    const statuses = webhookResults.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409]);

    const paymentCount = await getPool().query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM payments WHERE order_id = $1',
      [orderId],
    );
    expect(paymentCount.rows[0]?.cnt).toBe('1');

    // Second distinct event for already-paid order -> 409
    const secondEvent = buildSignedWebhook(webhookSecret, {
      id: `evt_dup_paid_${runTag}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 299.5 },
    });
    const secondRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', secondEvent.header)
      .send(secondEvent.rawBody);
    expect(secondRes.status).toBe(409);

    // Illegal jump PLACED -> READY blocked
    const skipRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(skipRes.status).toBe(409);

    // Other restaurant cannot accept
    const otherRestAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${otherRestaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(otherRestAccept.status).toBe(403);

    // Owning restaurant accepts paid order
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');

    // Owning restaurant marks READY -> creates dispatch_outbox row exactly once
    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');

    const outboxRes = await getPool().query<{ cnt: string; status: string }>(
      `SELECT COUNT(*)::text AS cnt, MIN(status) AS status
       FROM dispatch_outbox
       WHERE order_id = $1 AND event_type = 'order.ready'`,
      [orderId],
    );
    expect(outboxRes.rows[0]?.cnt).toBe('1');
    expect(outboxRes.rows[0]?.status).toBe('pending');

    // Backward transition READY -> ACCEPTED rejected
    const backward = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(backward.status).toBe(409);

    // Simulate Milestone 3 rider assignment directly in DB to verify PICKED_UP & DELIVERED auth
    await getPool().query('UPDATE orders SET assigned_rider_id = $1 WHERE id = $2', [
      riderId,
      orderId,
    ]);

    // Unassigned rider blocked
    const unassignedPickup = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${otherRiderToken}`)
      .send({ status: 'PICKED_UP' });
    expect(unassignedPickup.status).toBe(403);

    // Assigned rider can view, pick up, and deliver
    const riderView = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${riderToken}`);
    expect(riderView.status).toBe(200);

    const pickedUp = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'PICKED_UP' });
    expect(pickedUp.status).toBe(200);
    expect(pickedUp.body.status).toBe('PICKED_UP');

    const delivered = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'DELIVERED' });
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');

    // Terminal state cannot change
    const afterTerminal = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED' });
    expect(afterTerminal.status).toBe(409);

    // Audit trail recorded all transitions + payment event
    const eventsRes = await getPool().query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM order_events WHERE order_id = $1',
      [orderId],
    );
    expect(Number(eventsRes.rows[0]?.cnt)).toBeGreaterThanOrEqual(6);
  });

  it('enforces cancellation rules (customer cancels PLACED, admin cancels non-terminal)', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', `cancel-${runTag}`)
      .send(orderPayload());
    expect(res.status).toBe(201);
    const orderId = res.body.id as string;

    const otherCannotCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${otherCustomerToken}`)
      .send({ status: 'CANCELLED', reason: 'Nope' });
    expect(otherCannotCancel.status).toBe(403);

    const cancelled = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED', reason: 'Changed my mind' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');

    const afterCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACCEPTED' });
    expect(afterCancel.status).toBe(409);
  });
});
