import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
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

  router.post(
    '/:id/location',
    authenticate,
    requireRoles('rider'),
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
