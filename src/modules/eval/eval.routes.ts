import { Router } from 'express';
import { getEnv } from '../../config/env.js';
import { createRedisRateLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { ForbiddenError } from '../../utils/errors.js';
import { evalActorsRequestSchema } from './eval.schemas.js';
import type { EvalActorsRepository } from './eval.service.js';

export function createEvalRouter(repo: EvalActorsRepository): Router {
  const router = Router();
  const evalLimiter = createRedisRateLimiter({
    scope: 'eval',
    windowSeconds: 60,
    getMax: () => getEnv().RATE_LIMIT_EVAL_MAX,
    keyStrategy: 'ip',
  });

  router.post(
    '/actors',
    evalLimiter,
    (_req, _res, next) => {
      if (!getEnv().ENABLE_EVAL_ACTORS) {
        next(new ForbiddenError('Evaluation actor provisioning is disabled'));
        return;
      }
      next();
    },
    validate({ body: evalActorsRequestSchema }),
    async (req, res, next) => {
      try {
        const provisioned = await repo.provisionActors(req.body);
        res.status(201).json(provisioned);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
