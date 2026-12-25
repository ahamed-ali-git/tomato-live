import { getPool } from '../../db/pool.js';
import type { AuthActor } from '../../types/auth.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../utils/errors.js';
import { computeRequestHash } from '../../utils/hash.js';
import { publishOrderLifecycleEvent } from '../tracking/tracking.service.js';
import type {
  CreateOrderInput,
  OrderResponse,
  OrderStatus,
} from './orders.schemas.js';

const LEGAL_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

const DB_STATUS_TO_API: Record<string, OrderStatus> = {
  placed: 'PLACED',
  accepted: 'ACCEPTED',
  ready: 'READY',
  picked_up: 'PICKED_UP',
  delivered: 'DELIVERED',
  cancelled: 'CANCELLED',
};

const API_STATUS_TO_DB: Record<OrderStatus, string> = {
  PLACED: 'placed',
  ACCEPTED: 'accepted',
  READY: 'ready',
  PICKED_UP: 'picked_up',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

export function toPaise(amount: number): number {
  return Math.round(amount * 100);
}

export function fromPaise(paise: number): number {
  return Number((paise / 100).toFixed(2));
}

function mapOrderRow(row: Record<string, unknown>): OrderResponse {
  const dbStatus = String(row.status);
  const totalPaise = Number(row.total_amount_paise);
  return {
    id: row.id as string,
    customer_id: row.customer_id as string,
    restaurant_id: row.restaurant_id as string,
    assigned_rider_id: (row.assigned_rider_id as string | null) ?? null,
    status: DB_STATUS_TO_API[dbStatus] ?? (dbStatus.toUpperCase() as OrderStatus),
    payment_status: String(row.payment_status),
    items: (row.items as OrderResponse['items']) ?? [],
    total: fromPaise(totalPaise),
    total_amount_paise: totalPaise,
    delivery_address: row.delivery_address as string,
    delivery_lat: Number(row.delivery_lat),
    delivery_lng: Number(row.delivery_lng),
    eta_seconds: row.eta_seconds !== null && row.eta_seconds !== undefined ? Number(row.eta_seconds) : null,
    ready_at: row.ready_at ? new Date(row.ready_at as string).toISOString() : null,
    delivered_at: row.delivered_at ? new Date(row.delivered_at as string).toISOString() : null,
    created_at: new Date(row.created_at as string).toISOString(),
    updated_at: new Date(row.updated_at as string).toISOString(),
  };
}

export interface CreateOrderResult {
  statusCode: number;
  order: OrderResponse;
  replayed: boolean;
}

export class OrdersService {
  async createOrder(
    actor: AuthActor,
    idempotencyKey: string,
    input: CreateOrderInput,
  ): Promise<CreateOrderResult> {
    const computedTotalPaise = input.items.reduce(
      (sum, item) => sum + item.quantity * toPaise(item.unit_price),
      0,
    );
    const requestedTotalPaise = toPaise(input.total);

    if (computedTotalPaise !== requestedTotalPaise) {
      throw new BadRequestError(
        `Order total (${fromPaise(requestedTotalPaise)}) does not match sum of item totals (${fromPaise(computedTotalPaise)})`,
      );
    }

    const endpoint = 'POST /api/orders';
    const requestHash = computeRequestHash(input);
    const client = await getPool().connect();

    try {
      await client.query('BEGIN');

      // Transaction-scoped advisory lock serializes concurrent requests with the same
      // (actor_id, endpoint, idempotency_key) so exactly one order is created.
      const lockKey = `${actor.id}:${endpoint}:${idempotencyKey}`;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);

      const existing = await client.query<{
        request_hash: string;
        response_status: number;
        response_body: OrderResponse;
      }>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_records
         WHERE idempotency_key = $1 AND actor_id = $2 AND endpoint = $3
         LIMIT 1`,
        [idempotencyKey, actor.id, endpoint],
      );

      const record = existing.rows[0];
      if (record) {
        if (record.request_hash !== requestHash) {
          throw new ConflictError(
            'Idempotency-Key has already been used with a different request payload',
          );
        }
        await client.query('COMMIT');
        return {
          statusCode: record.response_status,
          order: record.response_body,
          replayed: true,
        };
      }

      const restRes = await client.query<{ id: string; is_active: boolean }>(
        'SELECT id, is_active FROM restaurants WHERE id = $1 LIMIT 1',
        [input.restaurant_id],
      );
      const restaurant = restRes.rows[0];
      if (!restaurant) {
        throw new NotFoundError('Restaurant not found');
      }
      if (!restaurant.is_active) {
        throw new BadRequestError('Restaurant is currently inactive');
      }

      const orderRes = await client.query<Record<string, unknown>>(
        `INSERT INTO orders (
           customer_id, restaurant_id, status, payment_status,
           items, total_amount_paise, delivery_address, delivery_lat, delivery_lng
         )
         VALUES ($1, $2, 'placed', 'pending', $3::jsonb, $4, $5, $6, $7)
         RETURNING *`,
        [
          actor.id,
          input.restaurant_id,
          JSON.stringify(input.items),
          requestedTotalPaise,
          input.delivery_address,
          input.delivery_lat,
          input.delivery_lng,
        ],
      );
      const insertedOrderRow = orderRes.rows[0];
      if (!insertedOrderRow) {
        throw new Error('Failed to persist order record');
      }
      const order = mapOrderRow(insertedOrderRow);

      await client.query(
        `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
         VALUES ($1, $2, $3, NULL, 'placed', $4::jsonb)`,
        [
          order.id,
          actor.id,
          actor.role,
          JSON.stringify({ idempotency_key: idempotencyKey }),
        ],
      );

      await client.query(
        `INSERT INTO idempotency_records (
           idempotency_key, actor_id, endpoint, request_hash,
           response_status, response_body, expires_at
         )
         VALUES ($1, $2, $3, $4, 201, $5::jsonb, NOW() + INTERVAL '24 hours')`,
        [idempotencyKey, actor.id, endpoint, requestHash, JSON.stringify(order)],
      );

      await client.query('COMMIT');
      return { statusCode: 201, order, replayed: false };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listOrdersForActor(actor: AuthActor, limit: number = 50): Promise<OrderResponse[]> {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const pool = getPool();

    let res;
    if (actor.role === 'admin') {
      res = await pool.query<Record<string, unknown>>(
        'SELECT * FROM orders ORDER BY created_at DESC LIMIT $1',
        [safeLimit],
      );
    } else if (actor.role === 'customer') {
      res = await pool.query<Record<string, unknown>>(
        'SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2',
        [actor.id, safeLimit],
      );
    } else if (actor.role === 'restaurant') {
      res = await pool.query<Record<string, unknown>>(
        `SELECT o.* FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE r.owner_user_id = $1
         ORDER BY o.created_at DESC
         LIMIT $2`,
        [actor.id, safeLimit],
      );
    } else if (actor.role === 'rider' && actor.riderId) {
      res = await pool.query<Record<string, unknown>>(
        'SELECT * FROM orders WHERE assigned_rider_id = $1 ORDER BY created_at DESC LIMIT $2',
        [actor.riderId, safeLimit],
      );
    } else {
      return [];
    }

    return res.rows.map(mapOrderRow);
  }

  async getOrderById(actor: AuthActor, orderId: string): Promise<OrderResponse> {
    const result = await getPool().query<Record<string, unknown>>(
      `SELECT o.*, r.owner_user_id AS restaurant_owner_user_id
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       LIMIT 1`,
      [orderId],
    );

    const row = result.rows[0];
    if (!row) {
      throw new NotFoundError('Order not found');
    }
    const isAdmin = actor.role === 'admin';
    const isOwnerCustomer = row.customer_id === actor.id;
    const isOwnerRestaurant = row.restaurant_owner_user_id === actor.id;
    const isAssignedRider =
      actor.riderId !== undefined && row.assigned_rider_id === actor.riderId;

    if (!isAdmin && !isOwnerCustomer && !isOwnerRestaurant && !isAssignedRider) {
      throw new ForbiddenError('You are not authorized to view this order');
    }

    return mapOrderRow(row);
  }

  async transitionOrderStatus(
    actor: AuthActor,
    orderId: string,
    targetStatus: OrderStatus,
    reason?: string,
  ): Promise<OrderResponse> {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');

      const lockedRes = await client.query<Record<string, unknown>>(
        `SELECT o.*, r.owner_user_id AS restaurant_owner_user_id
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1
         FOR UPDATE OF o`,
        [orderId],
      );

      const row = lockedRes.rows[0];
      if (!row) {
        throw new NotFoundError('Order not found');
      }
      const currentStatus =
        DB_STATUS_TO_API[String(row.status)] ?? (String(row.status).toUpperCase() as OrderStatus);
      const isAdmin = actor.role === 'admin';
      const isOwnerCustomer = row.customer_id === actor.id;
      const isOwnerRestaurant = row.restaurant_owner_user_id === actor.id;
      const isAssignedRider =
        actor.riderId !== undefined && row.assigned_rider_id === actor.riderId;

      if (currentStatus === 'DELIVERED' || currentStatus === 'CANCELLED') {
        throw new ConflictError(`Order is already in terminal state '${currentStatus}'`);
      }

      if (!LEGAL_TRANSITIONS[currentStatus].includes(targetStatus)) {
        throw new ConflictError(
          `Illegal state transition from '${currentStatus}' to '${targetStatus}'`,
        );
      }

      if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
        if (!isOwnerRestaurant) {
          throw new ForbiddenError('Only the owning restaurant can accept or prepare this order');
        }
        if (targetStatus === 'ACCEPTED' && row.payment_status !== 'captured') {
          throw new ConflictError('Cannot accept an order whose payment has not been verified');
        }
      } else if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
        if (!isAssignedRider) {
          throw new ForbiddenError('Only the assigned rider can mark this order as picked up or delivered');
        }
      } else if (targetStatus === 'CANCELLED') {
        const canCancel =
          isAdmin ||
          (isOwnerCustomer && currentStatus === 'PLACED') ||
          (isOwnerRestaurant && (currentStatus === 'PLACED' || currentStatus === 'ACCEPTED'));
        if (!canCancel) {
          throw new ForbiddenError(
            `Role '${actor.role}' cannot cancel an order in state '${currentStatus}'`,
          );
        }
      }

      const dbTargetStatus = API_STATUS_TO_DB[targetStatus];
      const updateRes = await client.query<Record<string, unknown>>(
        `UPDATE orders
         SET status = $1::order_status,
             ready_at = CASE WHEN $1 = 'ready' THEN NOW() ELSE ready_at END,
             delivered_at = CASE WHEN $1 = 'delivered' THEN NOW() ELSE delivered_at END,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [dbTargetStatus, orderId],
      );
      const updatedRow = updateRes.rows[0];
      if (!updatedRow) {
        throw new Error('Failed to update order status');
      }
      const updated = mapOrderRow(updatedRow);

      await client.query(
        `INSERT INTO order_events (order_id, actor_id, actor_role, from_status, to_status, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          orderId,
          actor.id,
          actor.role,
          API_STATUS_TO_DB[currentStatus],
          dbTargetStatus,
          JSON.stringify(reason ? { reason } : {}),
        ],
      );

      // Transactional dispatch outbox: record a durable dispatch intent atomically
      // when transitioning to READY. Actual BullMQ worker handles dispatch.
      if (targetStatus === 'READY') {
        await client.query(
          `INSERT INTO dispatch_outbox (order_id, event_type, payload, status)
           VALUES ($1, 'order.ready', $2::jsonb, 'pending')
           ON CONFLICT (order_id, event_type) DO NOTHING`,
          [
            orderId,
            JSON.stringify({
              order_id: orderId,
              restaurant_id: updated.restaurant_id,
              delivery_lat: updated.delivery_lat,
              delivery_lng: updated.delivery_lng,
            }),
          ],
        );
      }

      // Close pending offers, update assignment status, and release rider capacity
      // EXACTLY ONCE inside the same transaction (strict lock order: orders -> offers -> riders -> assignments).
      if (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') {
        await client.query(
          `SELECT id FROM offers WHERE order_id = $1 AND status = 'pending' FOR UPDATE`,
          [orderId],
        );
        await client.query(
          `UPDATE offers
           SET status = 'expired', responded_at = NOW()
           WHERE order_id = $1 AND status = 'pending'`,
          [orderId],
        );

        const assignedRiderId = row.assigned_rider_id as string | null;
        if (assignedRiderId) {
          await client.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [assignedRiderId]);

          const assignmentTarget = targetStatus === 'DELIVERED' ? 'completed' : 'cancelled';
          const closedAssignment = await client.query<{ id: string }>(
            `UPDATE assignments
             SET status = $1::assignment_status,
                 completed_at = NOW()
             WHERE order_id = $2 AND status = 'active'
             RETURNING id`,
            [assignmentTarget, orderId],
          );

          if (closedAssignment.rows[0]) {
            await client.query(
              `UPDATE riders
               SET active_load = GREATEST(active_load - 1, 0),
                   status = CASE
                     WHEN status = 'offline'::rider_status THEN 'offline'::rider_status
                     ELSE 'available'::rider_status
                   END,
                   updated_at = NOW()
               WHERE id = $1`,
              [assignedRiderId],
            );
          }
        }
      }

      await client.query('COMMIT');

      const trackingEventType =
        targetStatus === 'DELIVERED'
          ? 'order.delivered'
          : targetStatus === 'CANCELLED'
            ? 'order.cancelled'
            : 'order.status_changed';
      void publishOrderLifecycleEvent(orderId, trackingEventType);

      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
