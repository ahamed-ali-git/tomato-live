import { getEnv } from '../../config/env.js';
import { getPool } from '../../db/pool.js';
import { findNearbyFreshRiders } from '../riders/riders.location.js';
import { isBatchCompatible, isSurgeActive, scoreRiderCandidate } from './dispatch.scoring.js';

export type DispatchOutcome =
  | { action: 'offered'; offerId: string; riderId: string; orderId: string; expiresAt: string; dispatchAttempt: number }
  | { action: 'already_offered'; offerId: string; orderId: string }
  | { action: 'no_rider'; orderId: string; dispatchAttempt: number }
  | { action: 'noop'; orderId: string; reason: string };

export type ExpireOutcome =
  | { action: 'expired'; offerId: string; orderId: string; riderId: string; dispatchAttempt: number }
  | { action: 'expired_terminal'; offerId: string; orderId: string }
  | { action: 'not_yet_expired'; offerId: string; orderId: string }
  | { action: 'noop'; offerId: string; reason: string };

export class DispatchService {
  /**
   * Attempts to create a single active pending offer for the nearest eligible
   * online rider with remaining capacity. Strict lock order: orders -> offers -> riders.
   */
  async attemptDispatchOrder(
    orderId: string,
    dispatchAttempt: number = 1,
    options: { offerTimeoutSeconds?: number; radiusKm?: number; offlineSeconds?: number } = {},
  ): Promise<DispatchOutcome> {
    const env = getEnv();
    const offerTimeoutSeconds = options.offerTimeoutSeconds ?? env.OFFER_TIMEOUT_SECONDS;
    const radiusKm = options.radiusKm ?? env.DISPATCH_RADIUS_KM;
    const offlineSeconds = options.offlineSeconds ?? env.RIDER_OFFLINE_SECONDS;

    const pool = getPool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // 1. Lock order row
      const orderRes = await client.query<{
        id: string;
        status: string;
        assigned_rider_id: string | null;
        rest_lat: number;
        rest_lng: number;
        delivery_lat: number;
        delivery_lng: number;
      }>(
        `SELECT o.id, o.status, o.assigned_rider_id, o.delivery_lat, o.delivery_lng,
                r.lat AS rest_lat, r.lng AS rest_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1
         FOR UPDATE OF o`,
        [orderId],
      );
      const order = orderRes.rows[0];
      if (!order) {
        await client.query('COMMIT');
        return { action: 'noop', orderId, reason: 'order_not_found' };
      }
      if (order.status !== 'ready') {
        await client.query('COMMIT');
        return { action: 'noop', orderId, reason: `order_status_${order.status}` };
      }
      if (order.assigned_rider_id !== null) {
        await client.query('COMMIT');
        return { action: 'noop', orderId, reason: 'already_assigned' };
      }

      // 2. Check existing pending offers (lock them)
      const pendingRes = await client.query<{
        id: string;
        is_expired: boolean;
      }>(
        `SELECT id, (expires_at <= NOW()) AS is_expired
         FROM offers
         WHERE order_id = $1 AND status = 'pending'
         FOR UPDATE`,
        [orderId],
      );

      for (const p of pendingRes.rows) {
        if (!p.is_expired) {
          await client.query('COMMIT');
          return { action: 'already_offered', offerId: p.id, orderId };
        }
        await client.query(
          `UPDATE offers SET status = 'expired', responded_at = NOW() WHERE id = $1`,
          [p.id],
        );
      }

      // Avoid repeatedly offering to the same rider within the same dispatch attempt
      const priorOffersRes = await client.query<{ rider_id: string }>(
        `SELECT DISTINCT rider_id
         FROM offers
         WHERE order_id = $1 AND dispatch_attempt = $2`,
        [orderId, dispatchAttempt],
      );
      const excluded = new Set(priorOffersRes.rows.map((r) => r.rider_id));

      // Query Redis GEO for nearby fresh riders sorted by distance ascending
      const nearby = await findNearbyFreshRiders(
        Number(order.rest_lat),
        Number(order.rest_lng),
        radiusKm,
        offlineSeconds,
      );

      const candidates = nearby.filter((n) => !excluded.has(n.riderId));

      let surgeActive = false;
      if (env.ENABLE_SURGE_AWARE_DISPATCH && candidates.length > 0) {
        const demandRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM orders
           WHERE status = 'ready' AND assigned_rider_id IS NULL`,
        );
        const demandCount = Number(demandRes.rows[0]?.cnt ?? 0);
        surgeActive = isSurgeActive(demandCount, candidates.length, env.SURGE_DEMAND_SUPPLY_RATIO);
      }

      // Build scored candidate list.
      // When surge scoring is enabled, sort rider IDs deterministically before acquiring
      // FOR UPDATE row locks to eliminate AB-BA deadlocks across concurrent workers.
      const candidatesForLock = env.ENABLE_SURGE_AWARE_DISPATCH
        ? [...candidates].sort((a, b) => a.riderId.localeCompare(b.riderId))
        : candidates;

      const scoredCandidates: Array<{ riderId: string; score: number }> = [];
      for (const candidate of candidatesForLock) {
        // 3. Lock rider row (always after orders & offers)
        const riderRes = await client.query<{
          id: string;
          capacity: number;
          active_load: number;
          status: string;
          is_fresh: boolean;
        }>(
          `SELECT id, capacity, active_load, status,
                  (last_seen_at IS NOT NULL AND last_seen_at >= NOW() - make_interval(secs => $2)) AS is_fresh
           FROM riders
           WHERE id = $1
           FOR UPDATE`,
          [candidate.riderId, offlineSeconds],
        );
        const rider = riderRes.rows[0];
        if (!rider) continue;
        if (rider.status === 'offline' || !rider.is_fresh) continue;
        const activeLoad = Number(rider.active_load);
        if (activeLoad >= Number(rider.capacity)) continue;

        // Route-aware order batching check when rider already carries active order(s)
        if (env.ENABLE_ROUTE_BATCHING && activeLoad > 0) {
          const activeOrdersRes = await client.query<{
            rest_lat: number;
            rest_lng: number;
            delivery_lat: number;
            delivery_lng: number;
          }>(
            `SELECT r.lat AS rest_lat, r.lng AS rest_lng, o.delivery_lat, o.delivery_lng
             FROM orders o
             JOIN restaurants r ON r.id = o.restaurant_id
             WHERE o.assigned_rider_id = $1 AND o.status IN ('ready', 'picked_up')
             LIMIT 1`,
            [candidate.riderId],
          );
          const existingOrder = activeOrdersRes.rows[0];
          if (existingOrder) {
            const compat = isBatchCompatible(
              {
                pickup: { lat: Number(existingOrder.rest_lat), lng: Number(existingOrder.rest_lng) },
                delivery: { lat: Number(existingOrder.delivery_lat), lng: Number(existingOrder.delivery_lng) },
              },
              {
                pickup: { lat: Number(order.rest_lat), lng: Number(order.rest_lng) },
                delivery: { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) },
              },
              env.BATCH_MAX_DETOUR_KM,
            );
            if (!compat.compatible) continue;
          }
        }

        const score = scoreRiderCandidate({
          distanceKm: candidate.distanceKm,
          activeLoad,
          surgeActive,
        });
        scoredCandidates.push({ riderId: rider.id, score });

        // Fast-path when surge scoring is disabled: candidates are already distance-sorted
        if (!env.ENABLE_SURGE_AWARE_DISPATCH) {
          break;
        }
      }

      scoredCandidates.sort((a, b) => a.score - b.score);
      const selectedRiderId = scoredCandidates[0]?.riderId ?? null;

      if (!selectedRiderId) {
        await client.query('COMMIT');
        return { action: 'no_rider', orderId, dispatchAttempt };
      }

      const offerInsert = await client.query<{ id: string; expires_at: string }>(
        `INSERT INTO offers (order_id, rider_id, status, expires_at, dispatch_attempt)
         VALUES ($1, $2, 'pending', NOW() + make_interval(secs => $3), $4)
         RETURNING id, expires_at`,
        [orderId, selectedRiderId, offerTimeoutSeconds, dispatchAttempt],
      );
      const created = offerInsert.rows[0]!;

      await client.query(
        `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
         VALUES ($1, NULL, 'dispatcher', 'ready', 'ready', $2::jsonb)`,
        [
          orderId,
          JSON.stringify({
            event: 'offer.created',
            offer_id: created.id,
            rider_id: selectedRiderId,
            dispatch_attempt: dispatchAttempt,
          }),
        ],
      );

      await client.query('COMMIT');
      return {
        action: 'offered',
        offerId: created.id,
        riderId: selectedRiderId,
        orderId,
        expiresAt: new Date(created.expires_at).toISOString(),
        dispatchAttempt,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      const pgCode =
        typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      if (pgCode === '23505') {
        // Another worker created a pending offer concurrently.
        return { action: 'noop', orderId, reason: 'concurrent_offer_exists' };
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomically expires an overdue pending offer. Always checks the real
   * PostgreSQL expires_at timestamp rather than trusting delayed job timing.
   * Strict lock order: orders -> offers.
   */
  async expireOffer(offerId: string): Promise<ExpireOutcome> {
    const pool = getPool();
    const lookup = await pool.query<{ order_id: string }>(
      'SELECT order_id FROM offers WHERE id = $1 LIMIT 1',
      [offerId],
    );
    const ref = lookup.rows[0];
    if (!ref) {
      return { action: 'noop', offerId, reason: 'offer_not_found' };
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const orderRes = await client.query<{
        id: string;
        status: string;
        assigned_rider_id: string | null;
      }>('SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE', [
        ref.order_id,
      ]);
      const order = orderRes.rows[0];

      const offerRes = await client.query<{
        id: string;
        order_id: string;
        rider_id: string;
        status: string;
        dispatch_attempt: number;
        is_expired: boolean;
      }>(
        `SELECT id, order_id, rider_id, status, dispatch_attempt, (expires_at <= NOW()) AS is_expired
         FROM offers
         WHERE id = $1
         FOR UPDATE`,
        [offerId],
      );
      const offer = offerRes.rows[0];
      if (!offer || offer.status !== 'pending') {
        await client.query('COMMIT');
        return { action: 'noop', offerId, reason: offer ? `offer_${offer.status}` : 'missing' };
      }

      if (!order || order.status !== 'ready' || order.assigned_rider_id !== null) {
        await client.query(
          `UPDATE offers SET status = 'expired', responded_at = NOW() WHERE id = $1`,
          [offer.id],
        );
        await client.query('COMMIT');
        return { action: 'expired_terminal', offerId: offer.id, orderId: offer.order_id };
      }

      if (!offer.is_expired) {
        await client.query('COMMIT');
        return { action: 'not_yet_expired', offerId: offer.id, orderId: offer.order_id };
      }

      await client.query(
        `UPDATE offers SET status = 'expired', responded_at = NOW() WHERE id = $1`,
        [offer.id],
      );

      await client.query('COMMIT');
      return {
        action: 'expired',
        offerId: offer.id,
        orderId: offer.order_id,
        riderId: offer.rider_id,
        dispatchAttempt: Number(offer.dispatch_attempt),
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Claims a batch of pending outbox records safely across concurrent publishers
   * using FOR UPDATE SKIP LOCKED.
   */
  async claimPendingOutboxBatch(limit: number = 25) {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<{
        id: string;
        order_id: string;
        event_type: string;
        attempts: number;
      }>(
        `WITH claimed AS (
           SELECT id
           FROM dispatch_outbox
           WHERE status = 'pending' AND available_at <= NOW()
           ORDER BY created_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE dispatch_outbox o
         SET status = 'processing',
             attempts = o.attempts + 1
         FROM claimed c
         WHERE o.id = c.id
         RETURNING o.id, o.order_id, o.event_type, o.attempts`,
        [limit],
      );
      await client.query('COMMIT');
      return res.rows;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async markOutboxDispatched(outboxId: string): Promise<void> {
    await getPool().query(
      `UPDATE dispatch_outbox
       SET status = 'dispatched', processed_at = NOW()
       WHERE id = $1`,
      [outboxId],
    );
  }

  async markOutboxRetry(outboxId: string, delayMs: number): Promise<void> {
    await getPool().query(
      `UPDATE dispatch_outbox
       SET status = 'pending',
           available_at = NOW() + make_interval(secs => $2 / 1000.0)
       WHERE id = $1`,
      [outboxId, delayMs],
    );
  }

  async recoverStuckProcessingOutbox(staleAfterSeconds: number = 30): Promise<number> {
    const res = await getPool().query(
      `UPDATE dispatch_outbox
       SET status = 'pending', available_at = NOW()
       WHERE status = 'processing'
         AND created_at <= NOW() - make_interval(secs => $1)`,
      [staleAfterSeconds],
    );
    return res.rowCount ?? 0;
  }

  async findOverduePendingOfferIds(limit: number = 50): Promise<string[]> {
    const res = await getPool().query<{ id: string }>(
      `SELECT id
       FROM offers
       WHERE status = 'pending' AND expires_at <= clock_timestamp()
       ORDER BY expires_at ASC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => r.id);
  }

  /**
   * Bounded recovery for non-persistent Redis restarts: finds READY, unassigned
   * orders with NO active non-expired pending offer and NO pending/processing outbox row.
   */
  async findOrphanedReadyOrderIds(limit: number = 25): Promise<string[]> {
    const res = await getPool().query<{ id: string }>(
      `SELECT o.id
       FROM orders o
       WHERE o.status = 'ready'
         AND o.assigned_rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM offers ofr
           WHERE ofr.order_id = o.id
             AND ofr.status = 'pending'
             AND ofr.expires_at > clock_timestamp()
         )
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_outbox ob
           WHERE ob.order_id = o.id
             AND ob.event_type = 'order.ready'
             AND ob.status IN ('pending', 'processing')
         )
       ORDER BY o.updated_at ASC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => r.id);
  }
}
