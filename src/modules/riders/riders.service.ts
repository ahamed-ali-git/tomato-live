import { getEnv } from '../../config/env.js';
import { getPool } from '../../db/pool.js';
import type { AuthActor } from '../../types/auth.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { isBatchCompatible } from '../dispatch/dispatch.scoring.js';
import { normalizeTimestampMs, recordRiderLocationInRedis } from './riders.location.js';
import {
  publishOrderLifecycleEvent,
  publishRiderLocationForActiveOrders,
} from '../tracking/tracking.service.js';
import type { UpdateLocationInput } from './riders.schemas.js';

export interface AcceptOfferResult {
  offer_id: string;
  order_id: string;
  rider_id: string;
  assignment_id: string;
  status: 'accepted';
  active_load: number;
  replayed?: boolean;
}

function assertOwningRider(actor: AuthActor, riderId: string): void {
  if (actor.role !== 'rider' || actor.riderId !== riderId) {
    throw new ForbiddenError('Only the owning rider can perform this action');
  }
}

export class RidersService {
  async updateLocation(actor: AuthActor, riderId: string, input: UpdateLocationInput) {
    assertOwningRider(actor, riderId);

    const timestampMs = normalizeTimestampMs(input.timestamp);
    const pool = getPool();

    const riderCheck = await pool.query<{ id: string }>(
      'SELECT id FROM riders WHERE id = $1 LIMIT 1',
      [riderId],
    );
    if (!riderCheck.rows[0]) {
      throw new NotFoundError('Rider not found');
    }

    const geoResult = await recordRiderLocationInRedis(riderId, input.lat, input.lng, timestampMs);
    if (!geoResult.updated) {
      return {
        rider_id: riderId,
        accepted: false,
        stale: true,
        last_seen_at: new Date(geoResult.lastSeenMs).toISOString(),
      };
    }

    await pool.query(
      `UPDATE riders
       SET current_lat = $2,
           current_lng = $3,
           last_seen_at = to_timestamp($4 / 1000.0),
           status = CASE
             WHEN active_load >= capacity THEN 'busy'::rider_status
             ELSE 'available'::rider_status
           END,
           updated_at = NOW()
       WHERE id = $1
         AND (last_seen_at IS NULL OR last_seen_at <= to_timestamp($4 / 1000.0))`,
      [riderId, input.lat, input.lng, timestampMs],
    );

    void publishRiderLocationForActiveOrders(riderId, input.lat, input.lng, timestampMs);

    return {
      rider_id: riderId,
      accepted: true,
      stale: false,
      lat: input.lat,
      lng: input.lng,
      last_seen_at: new Date(timestampMs).toISOString(),
    };
  }

  async getActiveOffers(actor: AuthActor, riderId: string) {
    assertOwningRider(actor, riderId);

    const res = await getPool().query<{
      id: string;
      order_id: string;
      expires_at: string;
      status: string;
      dispatch_attempt: number;
    }>(
      `SELECT id, order_id, expires_at, status, dispatch_attempt
       FROM offers
       WHERE rider_id = $1
         AND status = 'pending'
         AND expires_at > NOW()
       ORDER BY created_at ASC`,
      [riderId],
    );

    return {
      offers: res.rows.map((row) => ({
        offer_id: row.id,
        order_id: row.order_id,
        expires_at: new Date(row.expires_at).toISOString(),
        status: row.status,
        dispatch_attempt: Number(row.dispatch_attempt),
      })),
    };
  }

  /**
   * Atomically accepts a dispatch offer using strict lock ordering:
   * orders -> offers -> riders -> assignments
   */
  async acceptOffer(
    actor: AuthActor,
    riderId: string,
    offerId: string,
  ): Promise<AcceptOfferResult> {
    assertOwningRider(actor, riderId);
    const env = getEnv();
    const pool = getPool();

    // Non-locking lookup to determine order_id so we always lock `orders` first.
    const lookup = await pool.query<{ order_id: string; rider_id: string }>(
      'SELECT order_id, rider_id FROM offers WHERE id = $1 LIMIT 1',
      [offerId],
    );
    const offerRef = lookup.rows[0];
    if (!offerRef) {
      throw new NotFoundError('Offer not found');
    }
    if (offerRef.rider_id !== riderId) {
      throw new ForbiddenError('Offer does not belong to the authenticated rider');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock order row (include restaurant & delivery coords for batch recheck)
      const orderRes = await client.query<{
        id: string;
        status: string;
        assigned_rider_id: string | null;
        delivery_lat: number;
        delivery_lng: number;
        rest_lat: number;
        rest_lng: number;
      }>(
        `SELECT o.id, o.status, o.assigned_rider_id, o.delivery_lat, o.delivery_lng,
                r.lat AS rest_lat, r.lng AS rest_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1
         FOR UPDATE OF o`,
        [offerRef.order_id],
      );
      const order = orderRes.rows[0];
      if (!order) {
        throw new NotFoundError('Order not found');
      }

      // 2. Lock offer row — check actual DB wall-clock time AFTER locks are acquired
      const offerRes = await client.query<{
        id: string;
        order_id: string;
        rider_id: string;
        status: string;
        is_expired: boolean;
      }>(
        `SELECT id, order_id, rider_id, status, (expires_at <= clock_timestamp()) AS is_expired
         FROM offers
         WHERE id = $1
         FOR UPDATE`,
        [offerId],
      );
      const offer = offerRes.rows[0];
      if (!offer) {
        throw new NotFoundError('Offer not found');
      }
      if (offer.rider_id !== riderId) {
        throw new ForbiddenError('Offer does not belong to the authenticated rider');
      }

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
        [riderId, env.RIDER_OFFLINE_SECONDS],
      );
      const rider = riderRes.rows[0];
      if (!rider) {
        throw new NotFoundError('Rider not found');
      }

      // Idempotent repeated acceptance by the winning rider
      if (offer.status === 'accepted' && order.assigned_rider_id === riderId) {
        const existingAssignment = await client.query<{ id: string }>(
          'SELECT id FROM assignments WHERE order_id = $1 AND rider_id = $2 LIMIT 1',
          [order.id, riderId],
        );
        await client.query('COMMIT');
        return {
          offer_id: offer.id,
          order_id: order.id,
          rider_id: riderId,
          assignment_id: existingAssignment.rows[0]?.id ?? '',
          status: 'accepted',
          active_load: Number(rider.active_load),
          replayed: true,
        };
      }

      if (offer.status !== 'pending') {
        throw new ConflictError(`Offer is no longer pending (current status: '${offer.status}')`);
      }

      if (offer.is_expired) {
        await client.query(
          `UPDATE offers SET status = 'expired', responded_at = clock_timestamp() WHERE id = $1`,
          [offerId],
        );
        // Safely trigger redispatch via durable outbox if order is still READY & unassigned,
        // ensuring late acceptance before the BullMQ expiry job never strands the order.
        if (order.status === 'ready' && order.assigned_rider_id === null) {
          await client.query(
            `INSERT INTO dispatch_outbox (order_id, event_type, payload, status, available_at)
             VALUES ($1, 'order.ready', $2::jsonb, 'pending', clock_timestamp())
             ON CONFLICT (order_id, event_type) DO UPDATE
               SET status = 'pending',
                   available_at = clock_timestamp(),
                   processed_at = NULL`,
            [
              order.id,
              JSON.stringify({ order_id: order.id, reason: 'offer_expired_on_accept' }),
            ],
          );
        }
        await client.query('COMMIT');
        throw new ConflictError('Offer has expired');
      }

      if (order.status !== 'ready') {
        throw new ConflictError(`Order is no longer READY (current status: '${order.status}')`);
      }

      if (order.assigned_rider_id !== null) {
        throw new ConflictError('Order has already been assigned to another rider');
      }

      if (rider.status === 'offline' || !rider.is_fresh) {
        throw new ConflictError('Rider is offline or location is stale');
      }

      if (Number(rider.active_load) >= Number(rider.capacity)) {
        throw new ConflictError('Rider capacity is exhausted');
      }

      // Recheck route-batching compatibility atomically under lock when rider already carries orders
      if (env.ENABLE_ROUTE_BATCHING && Number(rider.active_load) > 0) {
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
          [riderId],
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
          if (!compat.compatible) {
            throw new ConflictError('Order is incompatible with rider active batch route');
          }
        }
      }

      // 4. Create assignment (enforced by UNIQUE(order_id))
      const assignmentRes = await client.query<{ id: string }>(
        `INSERT INTO assignments (order_id, rider_id, status)
         VALUES ($1, $2, 'active')
         RETURNING id`,
        [order.id, riderId],
      );
      const assignmentId = assignmentRes.rows[0]!.id;

      await client.query(
        `UPDATE offers SET status = 'accepted', responded_at = NOW() WHERE id = $1`,
        [offer.id],
      );

      // Defense-in-depth: expire any other pending offers for this order
      await client.query(
        `UPDATE offers
         SET status = 'expired', responded_at = NOW()
         WHERE order_id = $1 AND id <> $2 AND status = 'pending'`,
        [order.id, offer.id],
      );

      const updatedRiderRes = await client.query<{ active_load: number }>(
        `UPDATE riders
         SET active_load = active_load + 1,
             status = CASE
               WHEN active_load + 1 >= capacity THEN 'busy'::rider_status
               ELSE 'available'::rider_status
             END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING active_load`,
        [riderId],
      );
      const newLoad = Number(updatedRiderRes.rows[0]!.active_load);

      await client.query(
        `UPDATE orders SET assigned_rider_id = $1, updated_at = NOW() WHERE id = $2`,
        [riderId, order.id],
      );

      await client.query(
        `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
         VALUES ($1, $2, $3, 'ready', 'ready', $4::jsonb)`,
        [
          order.id,
          actor.id,
          actor.role,
          JSON.stringify({
            event: 'offer.accepted',
            offer_id: offer.id,
            rider_id: riderId,
            assignment_id: assignmentId,
          }),
        ],
      );

      await client.query('COMMIT');

      void publishOrderLifecycleEvent(order.id, 'order.rider_assigned');

      return {
        offer_id: offer.id,
        order_id: order.id,
        rider_id: riderId,
        assignment_id: assignmentId,
        status: 'accepted',
        active_load: newLoad,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      const pgCode =
        typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      if (pgCode === '23505') {
        throw new ConflictError('Order has already been assigned');
      }
      if (pgCode === '23514') {
        throw new ConflictError('Rider capacity constraint violated');
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
