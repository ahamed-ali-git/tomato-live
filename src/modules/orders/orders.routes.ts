import { Router } from 'express';
import { getEnv } from '../../config/env.js';
import { authenticate } from '../../middleware/auth.js';
import { createRedisRateLimiter } from '../../middleware/rateLimit.js';
import { requireRoles } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import {
  trackingBroker,
  type TrackingEventPayload,
} from '../tracking/tracking.events.js';
import {
  buildTrackingEventFromRow,
  loadOrderTrackingRow,
} from '../tracking/tracking.service.js';
import {
  createOrderSchema,
  orderIdParamSchema,
  transitionOrderStatusSchema,
} from './orders.schemas.js';
import { OrdersService } from './orders.service.js';

export function createOrdersRouter(service: OrdersService = new OrdersService()): Router {
  const router = Router();
  const orderLimiter = createRedisRateLimiter({
    scope: 'orders',
    windowSeconds: 60,
    getMax: () => getEnv().RATE_LIMIT_ORDERS_MAX,
    keyStrategy: 'actor',
  });

  router.post(
    '/',
    authenticate,
    requireRoles('customer'),
    orderLimiter,
    validate({ body: createOrderSchema }),
    async (req, res, next) => {
      try {
        const rawKey = req.headers['idempotency-key'];
        const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (!idempotencyKey || idempotencyKey.length > 200) {
          throw new BadRequestError('A valid Idempotency-Key header (1-200 chars) is required');
        }

        const result = await service.createOrder(req.user!, idempotencyKey, req.body);
        res.setHeader('x-idempotent-replay', result.replayed ? 'true' : 'false');
        res.status(result.statusCode).json(result.order);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get('/', authenticate, async (req, res, next) => {
    try {
      const orders = await service.listOrdersForActor(req.user!);
      res.status(200).json({ orders });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/:id',
    authenticate,
    validate({ params: orderIdParamSchema }),
    async (req, res, next) => {
      try {
        const order = await service.getOrderById(req.user!, req.params.id as string);
        res.status(200).json(order);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id/track',
    authenticate,
    validate({ params: orderIdParamSchema }),
    async (req, res, next) => {
      try {
        const orderId = req.params.id as string;
        const row = await loadOrderTrackingRow(orderId);
        if (!row) {
          throw new NotFoundError('Order not found');
        }
        if (req.user!.role !== 'customer' || row.customer_id !== req.user!.id) {
          throw new ForbiddenError('Only the owning customer can subscribe to order tracking');
        }

        const env = getEnv();
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const writeEvent = (payload: TrackingEventPayload) => {
          if (res.writableEnded) return;
          res.write(`event: ${payload.event_type}\n`);
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };

        // Subscribe BEFORE loading fresh snapshot so no event is missed in between.
        let snapshotSent = false;
        const buffer: TrackingEventPayload[] = [];
        const unsubscribe = await trackingBroker.subscribe(orderId, (event) => {
          if (!snapshotSent) {
            buffer.push(event);
            return;
          }
          writeEvent(event);
        });

        let cleanedUp = false;
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) {
            res.write(': heartbeat\n\n');
          }
        }, env.SSE_HEARTBEAT_INTERVAL_MS);
        heartbeat.unref?.();

        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          clearInterval(heartbeat);
          void unsubscribe();
        };

        req.on('close', cleanup);
        res.on('close', cleanup);

        const freshRow = await loadOrderTrackingRow(orderId);
        if (freshRow) {
          writeEvent(buildTrackingEventFromRow(freshRow, 'order.snapshot'));
        }
        snapshotSent = true;
        for (const buffered of buffer) {
          writeEvent(buffered);
        }
        buffer.length = 0;
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/status',
    authenticate,
    validate({ params: orderIdParamSchema, body: transitionOrderStatusSchema }),
    async (req, res, next) => {
      try {
        const updated = await service.transitionOrderStatus(
          req.user!,
          req.params.id as string,
          req.body.status,
          req.body.reason,
        );
        res.status(200).json(updated);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
