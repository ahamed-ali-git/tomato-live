import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { getPool } from '../../db/pool.js';
import { authenticate } from '../../middleware/auth.js';
import { createRedisRateLimiter } from '../../middleware/rateLimit.js';
import { requireRoles } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { PaymentsService } from '../payments/payments.service.js';

const demoPaySchema = z.object({
  order_id: z.string().uuid(),
  amount: z.number().finite().positive().max(1_000_000),
});

export function createOpsRouter(): Router {
  const router = Router();
  const paymentsService = new PaymentsService();

  const overviewLimiter = createRedisRateLimiter({
    scope: 'ops_overview',
    windowSeconds: 60,
    getMax: () => 120,
    keyStrategy: 'ip',
  });
  const demoPayLimiter = createRedisRateLimiter({
    scope: 'demo_pay',
    windowSeconds: 60,
    getMax: () => getEnv().RATE_LIMIT_ORDERS_MAX,
    keyStrategy: 'actor',
  });

  // Aggregate-only operational metrics derived strictly from PostgreSQL.
  // Contains zero customer PII, emails, addresses, or order IDs.
  router.get('/overview', overviewLimiter, async (_req, res, next) => {
    try {
      const env = getEnv();
      const pool = getPool();

      const [ordersAgg, ridersAgg, outboxAgg] = await Promise.all([
        pool.query<{
          total_orders: string;
          placed_orders: string;
          accepted_orders: string;
          ready_orders: string;
          assigned_orders: string;
          picked_up_orders: string;
          delivered_orders: string;
          cancelled_orders: string;
        }>(`
          SELECT
            COUNT(*)::text AS total_orders,
            COUNT(*) FILTER (WHERE status = 'placed')::text AS placed_orders,
            COUNT(*) FILTER (WHERE status = 'accepted')::text AS accepted_orders,
            COUNT(*) FILTER (WHERE status = 'ready')::text AS ready_orders,
            COUNT(*) FILTER (WHERE assigned_rider_id IS NOT NULL AND status IN ('ready', 'picked_up'))::text AS assigned_orders,
            COUNT(*) FILTER (WHERE status = 'picked_up')::text AS picked_up_orders,
            COUNT(*) FILTER (WHERE status = 'delivered')::text AS delivered_orders,
            COUNT(*) FILTER (WHERE status = 'cancelled')::text AS cancelled_orders
          FROM orders
        `),
        pool.query<{
          total_riders: string;
          online_riders: string;
          total_capacity: string;
          active_load: string;
        }>(
          `SELECT
             COUNT(*)::text AS total_riders,
             COUNT(*) FILTER (
               WHERE status <> 'offline'::rider_status
                 AND last_seen_at IS NOT NULL
                 AND last_seen_at >= NOW() - make_interval(secs => $1)
             )::text AS online_riders,
             COALESCE(SUM(capacity), 0)::text AS total_capacity,
             COALESCE(SUM(active_load), 0)::text AS active_load
           FROM riders`,
          [env.RIDER_OFFLINE_SECONDS],
        ),
        pool.query<{
          pending: string;
          processing: string;
          dispatched: string;
        }>(`
          SELECT
            COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
            COUNT(*) FILTER (WHERE status = 'processing')::text AS processing,
            COUNT(*) FILTER (WHERE status = 'dispatched')::text AS dispatched
          FROM dispatch_outbox
        `),
      ]);

      const o = ordersAgg.rows[0]!;
      const r = ridersAgg.rows[0]!;
      const q = outboxAgg.rows[0]!;
      const totalCapacity = Number(r.total_capacity);
      const activeLoad = Number(r.active_load);

      res.status(200).json({
        orders: {
          total: Number(o.total_orders),
          placed: Number(o.placed_orders),
          accepted: Number(o.accepted_orders),
          ready: Number(o.ready_orders),
          assigned: Number(o.assigned_orders),
          picked_up: Number(o.picked_up_orders),
          delivered: Number(o.delivered_orders),
          cancelled: Number(o.cancelled_orders),
        },
        riders: {
          total: Number(r.total_riders),
          online: Number(r.online_riders),
          total_capacity: totalCapacity,
          active_load: activeLoad,
          utilization_percent:
            totalCapacity > 0 ? Number(((activeLoad / totalCapacity) * 100).toFixed(1)) : 0,
        },
        dispatch_queue: {
          pending: Number(q.pending),
          processing: Number(q.processing),
          dispatched: Number(q.dispatched),
        },
        features: {
          eval_actors: env.ENABLE_EVAL_ACTORS,
          route_batching: env.ENABLE_ROUTE_BATCHING,
          surge_aware_dispatch: env.ENABLE_SURGE_AWARE_DISPATCH,
          rate_limiting: env.ENABLE_RATE_LIMITING,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  // Server-side demo payment helper so PAYMENT_WEBHOOK_SECRET is NEVER exposed to frontend JS.
  // Requires ENABLE_EVAL_ACTORS=true, authenticated customer JWT, and strict order ownership.
  router.post(
    '/demo/pay',
    (_req, _res, next) => {
      if (!getEnv().ENABLE_EVAL_ACTORS) {
        next(new ForbiddenError('Demo payment helper is only enabled when ENABLE_EVAL_ACTORS=true'));
        return;
      }
      next();
    },
    authenticate,
    requireRoles('customer'),
    demoPayLimiter,
    validate({ body: demoPaySchema }),
    async (req, res, next) => {
      try {
        const orderId = req.body.order_id as string;
        const ownerRes = await getPool().query<{ customer_id: string }>(
          'SELECT customer_id FROM orders WHERE id = $1 LIMIT 1',
          [orderId],
        );
        const orderRow = ownerRes.rows[0];
        if (!orderRow) {
          throw new NotFoundError('Order not found');
        }
        if (orderRow.customer_id !== req.user!.id) {
          throw new ForbiddenError('You can only simulate payment for your own order');
        }

        const eventId = `evt_demo_${crypto.randomUUID().slice(0, 12)}`;
        const event = {
          id: eventId,
          type: 'payment.succeeded',
          data: {
            order_id: orderId,
            amount: Number(req.body.amount),
          },
        };
        const result = await paymentsService.processWebhook(event, event);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
