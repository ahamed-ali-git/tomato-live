import { z } from 'zod';
import { getPool } from '../../db/pool.js';
import type { AuthActor } from '../../types/auth.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { buildTrackingEventFromRow, loadOrderTrackingRow, type OrderTrackingRow } from '../tracking/tracking.service.js';
import type { DelayReason } from './support.schemas.js';

export const SUPPORT_TOOL_NAMES = [
  'get_order_status',
  'get_rider_location',
  'get_order_eta',
  'get_order_timeline',
  'get_delay_reason',
] as const;

export type SupportToolName = (typeof SUPPORT_TOOL_NAMES)[number];

const toolArgsSchema = z.object({
  order_id: z.string().uuid(),
});

export interface DelayClassification {
  delay_reason: DelayReason;
  evidence: string[];
}

export function classifyDelayReason(row: OrderTrackingRow, pendingOfferCount: number): DelayClassification {
  const status = String(row.status).toLowerCase();
  const evidence: string[] = [
    `Order status is ${status.toUpperCase()}.`,
    `Payment status is ${String(row.payment_status)}.`,
  ];

  if (status === 'delivered') {
    evidence.push('Order has already been delivered.');
    return { delay_reason: 'NO_DELAY_DETECTED', evidence };
  }

  if (status === 'cancelled') {
    evidence.push('Order is cancelled.');
    return { delay_reason: 'NO_DELAY_DETECTED', evidence };
  }

  if (row.payment_status !== 'captured' && status === 'placed') {
    evidence.push('Order cannot be accepted until payment is verified.');
    return { delay_reason: 'PAYMENT_PENDING', evidence };
  }

  if (status === 'placed' || status === 'accepted') {
    evidence.push('Restaurant has not yet marked the order as READY.');
    return { delay_reason: 'RESTAURANT_PREPARING', evidence };
  }

  if (status === 'ready' && !row.assigned_rider_id) {
    if (pendingOfferCount > 0) {
      evidence.push(`There is currently ${pendingOfferCount} active pending dispatch offer awaiting rider acceptance.`);
    } else {
      evidence.push('No rider is currently assigned to this READY order.');
    }
    return { delay_reason: 'RIDER_NOT_ASSIGNED', evidence };
  }

  if (row.assigned_rider_id && row.rider_is_online === false) {
    evidence.push('Assigned rider has not sent a fresh location update within the online window.');
    return { delay_reason: 'RIDER_OFFLINE', evidence };
  }

  if (status === 'picked_up' || (status === 'ready' && row.assigned_rider_id)) {
    evidence.push(
      status === 'picked_up'
        ? 'Rider has picked up the order and delivery is in progress.'
        : 'Rider is assigned and heading to the restaurant for pickup.',
    );
    return { delay_reason: 'DELIVERY_IN_PROGRESS', evidence };
  }

  return { delay_reason: 'UNKNOWN', evidence };
}

export class SupportToolExecutor {
  /**
   * Validates ownership before exposing ANY order data to a tool or LLM.
   */
  private async loadAuthorizedOrder(actor: AuthActor, rawArgs: unknown): Promise<OrderTrackingRow> {
    const parsed = toolArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new ValidationError('Invalid tool arguments');
    }

    const row = await loadOrderTrackingRow(parsed.data.order_id);
    if (!row) {
      throw new NotFoundError('Order not found');
    }

    if (actor.role !== 'admin' && (actor.role !== 'customer' || row.customer_id !== actor.id)) {
      throw new ForbiddenError('You are not authorized to access this order');
    }

    return row;
  }

  async executeTool(
    actor: AuthActor,
    name: string,
    args: unknown,
    expectedOrderId: string,
  ): Promise<Record<string, unknown>> {
    if (!SUPPORT_TOOL_NAMES.includes(name as SupportToolName)) {
      throw new ValidationError(`Unsupported support tool: ${name}`);
    }

    // Force tool scope to the authorized order_id to prevent cross-order prompt injection.
    const argObj = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
    const requestedOrderId =
      typeof argObj.order_id === 'string' && argObj.order_id.length > 0
        ? argObj.order_id
        : expectedOrderId;

    if (requestedOrderId !== expectedOrderId) {
      throw new ForbiddenError('Tool call cannot access a different order');
    }

    const row = await this.loadAuthorizedOrder(actor, { order_id: requestedOrderId });
    const snapshot = buildTrackingEventFromRow(row, 'order.snapshot');

    switch (name as SupportToolName) {
      case 'get_order_status':
        return {
          order_id: row.id,
          status: snapshot.status,
          payment_status: row.payment_status,
          assigned_rider_id: row.assigned_rider_id,
          updated_at: new Date(row.updated_at).toISOString(),
        };

      case 'get_rider_location':
        return {
          order_id: row.id,
          rider_id: snapshot.rider_id,
          rider_online: snapshot.rider_online,
          rider_location: snapshot.rider_location,
          last_seen_at: row.rider_last_seen_at
            ? new Date(row.rider_last_seen_at).toISOString()
            : null,
        };

      case 'get_order_eta':
        return {
          order_id: row.id,
          eta_seconds: snapshot.eta_seconds,
          eta_minutes: snapshot.eta_minutes,
          distance_remaining_km: snapshot.distance_remaining_km,
          is_estimate: true,
        };

      case 'get_order_timeline': {
        const eventsRes = await getPool().query<{
          from_status: string | null;
          to_status: string;
          actor_role: string;
          created_at: string;
        }>(
          `SELECT from_status, to_status, actor_role, created_at
           FROM order_events
           WHERE order_id = $1
           ORDER BY created_at ASC
           LIMIT 25`,
          [row.id],
        );
        return {
          order_id: row.id,
          events: eventsRes.rows.map((e) => ({
            from_status: e.from_status,
            to_status: e.to_status,
            actor_role: e.actor_role,
            timestamp: new Date(e.created_at).toISOString(),
          })),
        };
      }

      case 'get_delay_reason': {
        const pendingRes = await getPool().query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM offers WHERE order_id = $1 AND status = 'pending' AND expires_at > NOW()`,
          [row.id],
        );
        const pendingCount = Number(pendingRes.rows[0]?.cnt ?? 0);
        const classification = classifyDelayReason(row, pendingCount);
        return {
          order_id: row.id,
          delay_reason: classification.delay_reason,
          evidence: classification.evidence,
        };
      }
    }
  }
}

export const GEMINI_TOOL_DECLARATIONS = [
  {
    name: 'get_order_status',
    description: 'Fetch the current verified status, payment status, and rider assignment for the order.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_location',
    description: 'Fetch the assigned rider online status and latest GPS coordinates if available.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_eta',
    description: 'Fetch the estimated time of arrival and remaining distance for the order.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch the chronological audit timeline of order status transitions.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_delay_reason',
    description: 'Fetch evidence-based delay reason classification derived strictly from live order state.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
];
