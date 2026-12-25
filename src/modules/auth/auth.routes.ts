import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { createRedisRateLimiter } from '../../middleware/rateLimit.js';
import { requireOwnership, requireRoles } from '../../middleware/rbac.js';
import { validate } from '../../middleware/validate.js';
import { getEnv } from '../../config/env.js';
import { loginSchema, ownerParamSchema, registerSchema } from './auth.schemas.js';
import { AuthService, type AuthRepository } from './auth.service.js';

export function createAuthRouter(repo: AuthRepository): Router {
  const router = Router();
  const service = new AuthService(repo);
  const authLimiter = createRedisRateLimiter({
    scope: 'auth',
    windowSeconds: 60,
    getMax: () => getEnv().RATE_LIMIT_AUTH_MAX,
    keyStrategy: 'ip',
  });

  router.post('/register', authLimiter, validate({ body: registerSchema }), async (req, res, next) => {
    try {
      const result = await service.register(req.body);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', authLimiter, validate({ body: loginSchema }), async (req, res, next) => {
    try {
      const result = await service.login(req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', authenticate, (req, res) => {
    res.status(200).json({ user: req.user });
  });

  // Reference RBAC & ownership check endpoints used for Milestone 1 verification
  router.get('/admin/check', authenticate, requireRoles('admin'), (req, res) => {
    res.status(200).json({ ok: true, role: req.user?.role });
  });

  router.get(
    '/actors/:ownerId/profile',
    authenticate,
    validate({ params: ownerParamSchema }),
    requireOwnership((req) => req.params.ownerId, { resourceLabel: 'actor profile' }),
    (req, res) => {
      res.status(200).json({
        ownerId: req.params.ownerId,
        accessedBy: req.user,
      });
    },
  );

  return router;
}
