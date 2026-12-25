/* eslint-disable no-console */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { getEnv } from '../config/env.js';
import { closePool, getPool } from '../db/pool.js';
import { computeWebhookSignature } from '../modules/payments/payments.signature.js';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseArg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  if (!hit) return fallback;
  const val = Number(hit.slice(prefix.length));
  return Number.isFinite(val) && val >= 0 ? val : fallback;
}

function parseStringArg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

async function timedFetch(
  url: string,
  init: RequestInit,
  latencies: number[],
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const start = performance.now();
  const res = await fetch(url, init);
  const elapsed = performance.now() - start;
  latencies.push(elapsed);

  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function main() {
  const env = getEnv();
  const baseUrl = parseStringArg('url', `http://127.0.0.1:${env.PORT}`);
  const riderCount = parseArg('riders', 100);
  const orderCount = parseArg('orders', 200);
  const durationSec = parseArg('duration', 120);
  const restaurantCount = Math.max(1, parseArg('restaurants', 5));
  const customerCount = Math.max(1, parseArg('customers', 50));
  const riderCapacity = Math.max(1, parseArg('capacity', 2));
  const seed = parseArg('seed', 42);
  const expireRatio = Math.min(0.3, parseArg('expire-ratio', 0.05));
  const sseClients = parseArg('sse-clients', 3);
  const outputPath = parseStringArg('out', '');

  const rng = mulberry32(seed);
  const centerLat = 12.9716;
  const centerLng = 77.5946;
  const runId = crypto.randomUUID().slice(0, 8);

  console.log(
    `Starting Tomato Live simulator: runId=${runId}, riders=${riderCount}, orders=${orderCount}, duration=${durationSec}s, capacity=${riderCapacity}, seed=${seed}`,
  );

  // 1. Provision actors via HTTP eval hook
  const evalRes = await fetch(`${baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      riders: riderCount,
      restaurants: restaurantCount,
      customers: customerCount,
      near: { lat: centerLat, lng: centerLng },
      rider_capacity: riderCapacity,
    }),
  });
  if (!evalRes.ok) {
    throw new Error(`Failed to provision eval actors: HTTP ${evalRes.status} ${await evalRes.text()}`);
  }
  const actors = (await evalRes.json()) as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  const apiLatencies: number[] = [];
  const readyToOfferMs: number[] = [];
  const readyToAssignMs: number[] = [];

  let ordersSubmitted = 0;
  let ordersCreated = 0;
  let failedRequests = 0;
  let expiredOffersCount = 0;
  let sseEventsReceived = 0;
  let sseConnectionsOpened = 0;

  const orderIds: string[] = [];
  const orderCustomerToken = new Map<string, string>();
  const orderReadyAt = new Map<string, number>();
  const orderFirstOfferRecorded = new Set<string>();
  const orderAssigned = new Set<string>();
  const orderDelivered = new Set<string>();
  const intentionallyExpiredOffers = new Set<string>();
  const processedOfferIds = new Set<string>();
  const activeDeliveries = new Map<string, { riderId: string; riderToken: string; startedAt: number }>();

  const riderCoords = actors.riders.map(() => ({
    lat: centerLat + (rng() - 0.5) * 0.02,
    lng: centerLng + (rng() - 0.5) * 0.02,
  }));

  async function sendAllRiderPings() {
    await Promise.all(
      actors.riders.map(async (rider, idx) => {
        const coord = riderCoords[idx]!;
        coord.lat += (rng() - 0.5) * 0.001;
        coord.lng += (rng() - 0.5) * 0.001;
        try {
          const r = await timedFetch(
            `${baseUrl}/api/riders/${rider.id}/location`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify({ lat: Number(coord.lat.toFixed(6)), lng: Number(coord.lng.toFixed(6)) }),
            },
            apiLatencies,
          );
          if (r.status !== 200) failedRequests += 1;
        } catch {
          failedRequests += 1;
        }
      }),
    );
  }

  // Initial location pings so all riders are online in Redis GEO before orders arrive
  await sendAllRiderPings();

  let running = true;
  const pingInterval = setInterval(() => {
    if (running) void sendAllRiderPings();
  }, 5000);

  const sseControllers: AbortController[] = [];
  function attachSse(orderId: string, token: string) {
    const controller = new AbortController();
    sseControllers.push(controller);
    sseConnectionsOpened += 1;
    void (async () => {
      try {
        const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          const matches = text.match(/event:/g);
          if (matches) sseEventsReceived += matches.length;
        }
      } catch {
        // Expected on abort at shutdown
      }
    })();
  }

  async function submitOrder(index: number) {
    ordersSubmitted += 1;
    const customer = actors.customers[index % actors.customers.length]!;
    const restaurant = actors.restaurants[index % actors.restaurants.length]!;
    const price = Number((100 + Math.floor(rng() * 40) * 10).toFixed(2));
    const deliveryLat = Number((centerLat + (rng() - 0.5) * 0.025).toFixed(6));
    const deliveryLng = Number((centerLng + (rng() - 0.5) * 0.025).toFixed(6));

    try {
      const createRes = await timedFetch(
        `${baseUrl}/api/orders`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${customer.token}`,
            'Idempotency-Key': `sim-${runId}-order-${index}`,
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            items: [{ name: 'Sim Meal', quantity: 1, unit_price: price }],
            total: price,
            delivery_address: `Sim Street ${index}`,
            delivery_lat: deliveryLat,
            delivery_lng: deliveryLng,
          }),
        },
        apiLatencies,
      );
      if (createRes.status !== 201 || !createRes.json?.id) {
        failedRequests += 1;
        return;
      }

      ordersCreated += 1;
      const orderId = String(createRes.json.id);
      orderIds.push(orderId);
      orderCustomerToken.set(orderId, customer.token);

      if (sseConnectionsOpened < sseClients) {
        attachSse(orderId, customer.token);
      }

      // Signed payment webhook
      const whPayload = JSON.stringify({
        id: `evt_sim_${runId}_${index}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: price },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, whPayload);
      const whRes = await timedFetch(
        `${baseUrl}/api/payments/webhook`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${ts},v1=${sig}` },
          body: whPayload,
        },
        apiLatencies,
      );
      if (whRes.status !== 200) {
        failedRequests += 1;
        return;
      }

      // Restaurant ACCEPTED -> READY
      const acc = await timedFetch(
        `${baseUrl}/api/orders/${orderId}/status`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: 'ACCEPTED' }),
        },
        apiLatencies,
      );
      if (acc.status !== 200) {
        failedRequests += 1;
        return;
      }

      const ready = await timedFetch(
        `${baseUrl}/api/orders/${orderId}/status`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: 'READY' }),
        },
        apiLatencies,
      );
      if (ready.status === 200) {
        orderReadyAt.set(orderId, performance.now());
      } else {
        failedRequests += 1;
      }
    } catch {
      failedRequests += 1;
    }
  }

  async function riderPollAndAct() {
    await Promise.all(
      actors.riders.map(async (rider) => {
        try {
          const offersRes = await timedFetch(
            `${baseUrl}/api/riders/${rider.id}/offers`,
            { headers: { Authorization: `Bearer ${rider.token}` } },
            apiLatencies,
          );
          if (offersRes.status !== 200 || !offersRes.json?.offers) return;
          const offers = offersRes.json.offers as Array<{ offer_id: string; order_id: string }>;
          for (const offer of offers) {
            if (processedOfferIds.has(offer.offer_id)) continue;

            const readyAt = orderReadyAt.get(offer.order_id);
            if (readyAt && !orderFirstOfferRecorded.has(offer.order_id)) {
              orderFirstOfferRecorded.add(offer.order_id);
              readyToOfferMs.push(performance.now() - readyAt);
            }

            // Intentionally let a small configurable share of first offers expire to test reassignment
            if (
              !intentionallyExpiredOffers.has(offer.order_id) &&
              intentionallyExpiredOffers.size < Math.ceil(orderCount * expireRatio) &&
              rng() < expireRatio * 2
            ) {
              intentionallyExpiredOffers.add(offer.order_id);
              processedOfferIds.add(offer.offer_id);
              expiredOffersCount += 1;
              continue;
            }

            processedOfferIds.add(offer.offer_id);
            const acc = await timedFetch(
              `${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              {
                method: 'POST',
                headers: { Authorization: `Bearer ${rider.token}` },
              },
              apiLatencies,
            );
            if (acc.status === 200) {
              orderAssigned.add(offer.order_id);
              if (readyAt) {
                readyToAssignMs.push(performance.now() - readyAt);
              }
              activeDeliveries.set(offer.order_id, {
                riderId: rider.id,
                riderToken: rider.token,
                startedAt: performance.now(),
              });
            }
          }
        } catch {
          failedRequests += 1;
        }
      }),
    );

    // Complete deliveries for assigned orders after a brief simulated transit
    const toComplete = [...activeDeliveries.entries()].filter(
      ([, info]) => performance.now() - info.startedAt > 1500,
    );
    await Promise.all(
      toComplete.map(async ([orderId, info]) => {
        activeDeliveries.delete(orderId);
        try {
          const pickup = await timedFetch(
            `${baseUrl}/api/orders/${orderId}/status`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${info.riderToken}` },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            },
            apiLatencies,
          );
          if (pickup.status !== 200) {
            failedRequests += 1;
            return;
          }
          const deliver = await timedFetch(
            `${baseUrl}/api/orders/${orderId}/status`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${info.riderToken}` },
              body: JSON.stringify({ status: 'DELIVERED' }),
            },
            apiLatencies,
          );
          if (deliver.status === 200) {
            orderDelivered.add(orderId);
          } else {
            failedRequests += 1;
          }
        } catch {
          failedRequests += 1;
        }
      }),
    );
  }

  let pollerBusy = false;
  const pollInterval = setInterval(() => {
    if (!running || pollerBusy) return;
    pollerBusy = true;
    void riderPollAndAct().finally(() => {
      pollerBusy = false;
    });
  }, 600);

  const testStart = performance.now();
  const spacingMs = durationSec > 0 ? Math.max(20, (durationSec * 1000) / Math.max(orderCount, 1)) : 0;

  const orderPromises: Array<Promise<void>> = [];
  for (let i = 0; i < orderCount; i++) {
    orderPromises.push(submitOrder(i));
    if (spacingMs > 0) {
      await new Promise((r) => setTimeout(r, spacingMs));
    }
  }
  await Promise.all(orderPromises);

  // Snapshot strictly at the configured duration cutoff
  const cutoffElapsedSec = Number(((performance.now() - testStart) / 1000).toFixed(2));
  const cutoffSnapshot = {
    elapsed_seconds: cutoffElapsedSec,
    orders_submitted: ordersSubmitted,
    orders_created: ordersCreated,
    orders_with_offers: orderFirstOfferRecorded.size,
    orders_assigned: orderAssigned.size,
    orders_delivered: orderDelivered.size,
    orders_waiting: Math.max(0, ordersCreated - orderAssigned.size),
    failed_requests: failedRequests,
  };

  // Allow a brief drain window (up to 35s) for in-flight offers/deliveries to finish
  const drainDeadline = performance.now() + 35_000;
  while (performance.now() < drainDeadline && orderDelivered.size < ordersCreated) {
    if (!pollerBusy) {
      pollerBusy = true;
      await riderPollAndAct().finally(() => {
        pollerBusy = false;
      });
    }
    await new Promise((r) => setTimeout(r, 750));
  }

  running = false;
  clearInterval(pingInterval);
  clearInterval(pollInterval);
  for (const c of sseControllers) c.abort();

  // Direct read-only PostgreSQL invariant verification
  const pool = getPool();
  const dupAssignments = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM (
       SELECT order_id FROM assignments GROUP BY order_id HAVING COUNT(*) > 1
     ) t`,
  );
  const capViolations = await pool.query<{ cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM riders WHERE active_load > capacity',
  );
  const negLoads = await pool.query<{ cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM riders WHERE active_load < 0',
  );
  const outboxBacklog = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM dispatch_outbox WHERE status IN ('pending', 'processing')`,
  );

  const report = {
    run_id: runId,
    config: {
      riders: riderCount,
      orders: orderCount,
      duration_seconds: durationSec,
      restaurants: restaurantCount,
      customers: customerCount,
      rider_capacity: riderCapacity,
      seed,
      expire_ratio: expireRatio,
    },
    cutoff_snapshot: cutoffSnapshot,
    final_snapshot: {
      orders_submitted: ordersSubmitted,
      orders_created: ordersCreated,
      orders_with_offers: orderFirstOfferRecorded.size,
      orders_assigned: orderAssigned.size,
      orders_delivered: orderDelivered.size,
      orders_waiting: Math.max(0, ordersCreated - orderAssigned.size),
      failed_requests: failedRequests,
      expired_offers_intentional: expiredOffersCount,
      orders_per_second: Number((ordersCreated / Math.max(cutoffElapsedSec, 1)).toFixed(2)),
      sse_connections_opened: sseConnectionsOpened,
      sse_events_received: sseEventsReceived,
    },
    latency_ms: {
      api_p50: percentile(apiLatencies, 50),
      api_p95: percentile(apiLatencies, 95),
      api_p99: percentile(apiLatencies, 99),
      ready_to_offer_p50: percentile(readyToOfferMs, 50),
      ready_to_offer_p95: percentile(readyToOfferMs, 95),
      ready_to_assign_p50: percentile(readyToAssignMs, 50),
      ready_to_assign_p95: percentile(readyToAssignMs, 95),
    },
    db_invariants: {
      queue_backlog: Number(outboxBacklog.rows[0]?.cnt ?? 0),
      double_assignments: Number(dupAssignments.rows[0]?.cnt ?? 0),
      capacity_violations: Number(capViolations.rows[0]?.cnt ?? 0),
      negative_rider_loads: Number(negLoads.rows[0]?.cnt ?? 0),
    },
  };

  console.log('\n=== SIMULATOR REPORT ===');
  console.log(JSON.stringify(report, null, 2));

  if (outputPath) {
    await fs.writeFile(outputPath, JSON.stringify(report, null, 2), 'utf8');
  }

  await closePool();
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exitCode = 1;
});
