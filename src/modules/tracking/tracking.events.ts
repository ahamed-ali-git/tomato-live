import type { Redis } from 'ioredis';
import { createBullRedisConnection, getRedis } from '../../db/redis.js';
import { logger } from '../../utils/logger.js';

export type TrackingEventType =
  | 'order.snapshot'
  | 'order.status_changed'
  | 'order.rider_assigned'
  | 'rider.location_updated'
  | 'order.eta_updated'
  | 'rider.offline'
  | 'order.delivered'
  | 'order.cancelled';

export interface TrackingEventPayload {
  event_type: TrackingEventType;
  order_id: string;
  status: string;
  rider_id: string | null;
  rider_location: { lat: number; lng: number } | null;
  eta_seconds: number | null;
  eta_minutes: number | null;
  distance_remaining_km: number | null;
  rider_online: boolean | null;
  timestamp: string;
}

export type TrackingListener = (event: TrackingEventPayload) => void;

export function orderChannel(orderId: string): string {
  return `order:events:${orderId}`;
}

export async function publishTrackingEvent(event: TrackingEventPayload): Promise<void> {
  try {
    const redis = getRedis();
    if (redis.status === 'wait') {
      await redis.connect();
    }
    await redis.publish(orderChannel(event.order_id), JSON.stringify(event));
  } catch (err) {
    logger.warn({ err, orderId: event.order_id, eventType: event.event_type }, 'Failed to publish tracking event');
  }
}

/**
 * Shared ref-counted Redis Pub/Sub subscriber for SSE fanout across viewers.
 * One Redis channel subscription serves all simultaneous subscribers for an order
 * on this process, preventing listener/memory leaks and redundant DB queries.
 */
class TrackingBroker {
  private sub: Redis | null = null;
  private listeners = new Map<string, Set<TrackingListener>>();
  private connecting: Promise<void> | null = null;

  private async ensureSubscriber(): Promise<Redis> {
    if (this.sub) {
      if (this.connecting) await this.connecting;
      return this.sub;
    }

    const client = createBullRedisConnection();
    this.sub = client;

    client.on('message', (channel, message) => {
      const set = this.listeners.get(channel);
      if (!set || set.size === 0) return;

      let parsed: TrackingEventPayload;
      try {
        parsed = JSON.parse(message) as TrackingEventPayload;
      } catch {
        return;
      }

      for (const listener of set) {
        try {
          listener(parsed);
        } catch (err) {
          logger.warn({ err, channel }, 'Tracking listener error');
        }
      }
    });

    client.on('error', (err) => {
      logger.warn({ err }, 'Tracking Redis subscriber error');
    });

    this.connecting = Promise.resolve();
    await this.connecting;
    return client;
  }

  async subscribe(orderId: string, listener: TrackingListener): Promise<() => Promise<void>> {
    const channel = orderChannel(orderId);
    const sub = await this.ensureSubscriber();

    let set = this.listeners.get(channel);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);

    if (isFirst) {
      await sub.subscribe(channel);
    }

    let cleanedUp = false;
    return async () => {
      if (cleanedUp) return;
      cleanedUp = true;

      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(channel);
        if (this.sub) {
          await this.sub.unsubscribe(channel).catch(() => {});
        }
      }
    };
  }

  getSubscriberCount(orderId: string): number {
    return this.listeners.get(orderChannel(orderId))?.size ?? 0;
  }

  async close(): Promise<void> {
    this.listeners.clear();
    if (this.sub) {
      this.sub.disconnect();
      this.sub = null;
      this.connecting = null;
    }
  }
}

export const trackingBroker = new TrackingBroker();
