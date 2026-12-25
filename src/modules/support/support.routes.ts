import { Router } from 'express';
import { getEnv } from '../../config/env.js';
import { authenticate } from '../../middleware/auth.js';
import { createRedisRateLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { supportAskSchema } from './support.schemas.js';
import { SupportService } from './support.service.js';

export function createSupportRouter(service: SupportService = new SupportService()): Router {
  const router = Router();
  const supportLimiter = createRedisRateLimiter({
    scope: 'support',
    windowSeconds: 60,
    getMax: () => getEnv().RATE_LIMIT_SUPPORT_MAX,
    keyStrategy: 'actor',
  });

  router.post(
    '/ask',
    authenticate,
    supportLimiter,
    validate({ body: supportAskSchema }),
    async (req, res, next) => {
    try {
      const result = await service.ask(req.user!, req.body.order_id, req.body.question);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
