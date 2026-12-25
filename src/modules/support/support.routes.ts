import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { supportAskSchema } from './support.schemas.js';
import { SupportService } from './support.service.js';

export function createSupportRouter(service: SupportService = new SupportService()): Router {
  const router = Router();

  router.post('/ask', authenticate, validate({ body: supportAskSchema }), async (req, res, next) => {
    try {
      const result = await service.ask(req.user!, req.body.order_id, req.body.question);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
