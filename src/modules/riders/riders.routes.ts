import { Router } from 'express';
import { getEnv } from '../../config/env.js';
import { authenticate } from '../../middleware/auth.js';
import { createRedisRateLimiter } from '../../middleware/rateLimit.js';
import { requireRoles } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import {
  riderIdParamSchema,
  riderOfferParamsSchema,
  updateLocationSchema,
} from './riders.schemas.js';
import { RidersService } from './riders.service.js';

export function createRidersRouter(service: RidersService = new RidersService()): Router {
  const router = Router();
  const locationLimiter = createRedisRateLimiter({
    scope: 'rider_location',
    windowSeconds: 60,
    getMax: () => getEnv().RATE_LIMIT_LOCATION_MAX,
    keyStrategy: 'actor',
  });

  router.post(
    '/:id/location',
    authenticate,
    requireRoles('rider'),
    locationLimiter,
    validate({ params: riderIdParamSchema, body: updateLocationSchema }),
    async (req, res, next) => {
      try {
        const result = await service.updateLocation(
          req.user!,
          req.params.id as string,
          req.body,
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id/offers',
    authenticate,
    requireRoles('rider'),
    validate({ params: riderIdParamSchema }),
    async (req, res, next) => {
      try {
        const result = await service.getActiveOffers(req.user!, req.params.id as string);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/offers/:offerId/accept',
    authenticate,
    requireRoles('rider'),
    validate({ params: riderOfferParamsSchema }),
    async (req, res, next) => {
      try {
        const result = await service.acceptOffer(
          req.user!,
          req.params.id as string,
          req.params.offerId as string,
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
