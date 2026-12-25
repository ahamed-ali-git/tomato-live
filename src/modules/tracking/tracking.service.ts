import { getEnv } from '../../config/env.js';
import { getPool } from '../../db/pool.js';
import { NotFoundError } from '../../utils/errors.js';
import { calculateOrderEta } from './eta.service.js';
import {
  publishTrackingEvent,
  type TrackingEventPayload,
  type TrackingEventType,
} from './tracking.events.js';

const DB_STATUS_TO_API: Record<string, string> = {
  placed: 'PLACED',
  accepted: 'ACCEPTED',
  ready: 'READY',
  picked_up: 'PICKED_UP',
  delivered: 'DELIVERED',
  cancelled: 'CANCELLED',
};

export interface OrderTrackingRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: string;
  payment_status: string;
  assigned_rider_id: string | null;
  delivery_lat: number;
  delivery_lng: number;
  rest_lat: number;
  rest_lng: number;
  rider_lat: number | null;
  rider_lng: number | null;
  rider_status: string | null;
  rider_last_seen_at: string | null;
  rider_is_online: boolean | null;
  created_at: string;
  updated_at: string;
}

export async function loadOrderTrackingRow(orderId: string): Promise<OrderTrackingRow | null> {
  const env = getEnv();
  const res = await getPool().query<OrderTrackingRow>(
    `SELECT
       o.id,
       o.customer_id,
       o.restaurant_id,
       o.status,
       o.payment_status,
       o.assigned_rider_id,
       o.delivery_lat,
       o.delivery_lng,
       r.lat AS rest_lat,
       r.lng AS rest_lng,
       ri.current_lat AS rider_lat,
       ri.current_lng AS rider_lng,
       ri.status AS rider_status,
       ri.last_seen_at AS rider_last_seen_at,
       CASE
         WHEN ri.id IS NULL THEN NULL
         WHEN ri.status = 'offline'::rider_status THEN FALSE
         WHEN ri.last_seen_at IS NULL THEN FALSE
         WHEN ri.last_seen_at < NOW() - make_interval(secs => $2) THEN FALSE
         ELSE TRUE
       END AS rider_is_online,
       o.created_at,
       o.updated_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     LEFT JOIN riders ri ON ri.id = o.assigned_rider_id
     WHERE o.id = $1
     LIMIT 1`,
    [orderId, env.RIDER_OFFLINE_SECONDS],
  );
  return res.rows[0] ?? null;
}

export function buildTrackingEventFromRow(
  row: OrderTrackingRow,
  eventType: TrackingEventType,
  timestampIso: string = new Date().toISOString(),
): TrackingEventPayload {
  const env = getEnv();
  const apiStatus = DB_STATUS_TO_API[String(row.status)] ?? String(row.status).toUpperCase();
  const hasLocation = row.rider_lat !== null && row.rider_lng !== null;
  const riderLocation = hasLocation
    ? { lat: Number(row.rider_lat), lng: Number(row.rider_lng) }
    : null;
  const riderOnline = row.assigned_rider_id ? Boolean(row.rider_is_online) : null;

  const eta = calculateOrderEta({
    orderStatus: apiStatus,
    riderLocation,
    riderOnline: riderOnline === true,
    restaurantLocation: { lat: Number(row.rest_lat), lng: Number(row.rest_lng) },
    deliveryLocation: { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) },
    averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
  });

  return {
    event_type: eventType,
    order_id: row.id,
    status: apiStatus,
    rider_id: row.assigned_rider_id,
    rider_location: riderLocation,
    eta_seconds: eta.eta_seconds,
    eta_minutes: eta.eta_minutes,
    distance_remaining_km: eta.distance_remaining_km,
    rider_online: riderOnline,
    timestamp: timestampIso,
  };
}

export async function getOrderTrackingSnapshot(orderId: string): Promise<TrackingEventPayload> {
  const row = await loadOrderTrackingRow(orderId);
  if (!row) {
    throw new NotFoundError('Order not found');
  }
  return buildTrackingEventFromRow(row, 'order.snapshot');
}

export async function publishOrderLifecycleEvent(
  orderId: string,
  eventType: TrackingEventType,
): Promise<void> {
  const row = await loadOrderTrackingRow(orderId);
  if (!row) return;
  await publishTrackingEvent(buildTrackingEventFromRow(row, eventType));
}

export async function publishRiderLocationForActiveOrders(
  riderId: string,
  lat: number,
  lng: number,
  timestampMs: number,
): Promise<void> {
  const env = getEnv();
  const isOnline = Date.now() - timestampMs <= env.RIDER_OFFLINE_SECONDS * 1000;
  const timestampIso = new Date(timestampMs).toISOString();

  const res = await getPool().query<{
    id: string;
    status: string;
    delivery_lat: number;
    delivery_lng: number;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.assigned_rider_id = $1
       AND o.status IN ('ready', 'picked_up')`,
    [riderId],
  );

  for (const row of res.rows) {
    const apiStatus = DB_STATUS_TO_API[String(row.status)] ?? String(row.status).toUpperCase();
    const riderLocation = { lat, lng };
    const eta = calculateOrderEta({
      orderStatus: apiStatus,
      riderLocation,
      riderOnline: isOnline,
      restaurantLocation: { lat: Number(row.rest_lat), lng: Number(row.rest_lng) },
      deliveryLocation: { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) },
      averageSpeedKmh: env.AVERAGE_RIDER_SPEED_KMH,
    });

    const base: Omit<TrackingEventPayload, 'event_type'> = {
      order_id: row.id,
      status: apiStatus,
      rider_id: riderId,
      rider_location: riderLocation,
      eta_seconds: eta.eta_seconds,
      eta_minutes: eta.eta_minutes,
      distance_remaining_km: eta.distance_remaining_km,
      rider_online: isOnline,
      timestamp: timestampIso,
    };

    if (!isOnline) {
      await publishTrackingEvent({ ...base, event_type: 'rider.offline' });
    } else {
      await publishTrackingEvent({ ...base, event_type: 'rider.location_updated' });
      await publishTrackingEvent({ ...base, event_type: 'order.eta_updated' });
    }
  }
}

const notifiedOfflineOrders = new Set<string>();

/**
 * Emits a rider.offline SSE event with unavailable ETA when an assigned rider
 * has been silent beyond RIDER_OFFLINE_SECONDS. Deduplicates repeated alerts
 * until the rider sends a fresh location update.
 */
export async function publishOfflineEventsForStaleRiders(): Promise<number> {
  const env = getEnv();
  const res = await getPool().query<OrderTrackingRow>(
    `SELECT
       o.id,
       o.customer_id,
       o.restaurant_id,
       o.status,
       o.payment_status,
       o.assigned_rider_id,
       o.delivery_lat,
       o.delivery_lng,
       r.lat AS rest_lat,
       r.lng AS rest_lng,
       ri.current_lat AS rider_lat,
       ri.current_lng AS rider_lng,
       ri.status AS rider_status,
       ri.last_seen_at AS rider_last_seen_at,
       FALSE AS rider_is_online,
       o.created_at,
       o.updated_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     JOIN riders ri ON ri.id = o.assigned_rider_id
     WHERE o.status IN ('ready', 'picked_up')
       AND (ri.last_seen_at IS NULL OR ri.last_seen_at < NOW() - make_interval(secs => $1))`,
    [env.RIDER_OFFLINE_SECONDS],
  );

  let emitted = 0;
  const currentlyOffline = new Set<string>();
  for (const row of res.rows) {
    currentlyOffline.add(row.id);
    if (!notifiedOfflineOrders.has(row.id)) {
      notifiedOfflineOrders.add(row.id);
      await publishTrackingEvent(buildTrackingEventFromRow(row, 'rider.offline'));
      emitted += 1;
    }
  }

  for (const id of [...notifiedOfflineOrders]) {
    if (!currentlyOffline.has(id)) {
      notifiedOfflineOrders.delete(id);
    }
  }

  return emitted;
}
