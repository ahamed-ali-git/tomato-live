import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { getEnv } from './config/env.js';
import { openApiSpec } from './docs/openapi.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { PostgresAuthRepository, type AuthRepository } from './modules/auth/auth.service.js';
import { createEvalRouter } from './modules/eval/eval.routes.js';
import {
  PostgresEvalActorsRepository,
  type EvalActorsRepository,
} from './modules/eval/eval.service.js';
import { createHealthRouter, type HealthDependencies } from './modules/health/health.routes.js';
import { createOpsRouter } from './modules/ops/ops.routes.js';
import { createOrdersRouter } from './modules/orders/orders.routes.js';
import { OrdersService } from './modules/orders/orders.service.js';
import { createPaymentsRouter } from './modules/payments/payments.routes.js';
import { PaymentsService } from './modules/payments/payments.service.js';
import { createRidersRouter } from './modules/riders/riders.routes.js';
import { RidersService } from './modules/riders/riders.service.js';
import { createSupportRouter } from './modules/support/support.routes.js';
import { SupportService } from './modules/support/support.service.js';
import { logger } from './utils/logger.js';

export interface AppDependencies {
  authRepo?: AuthRepository;
  evalRepo?: EvalActorsRepository;
  healthDeps?: HealthDependencies;
  ordersService?: OrdersService;
  paymentsService?: PaymentsService;
  ridersService?: RidersService;
  supportService?: SupportService;
}

export function createApp(deps: AppDependencies = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());

  const allowedOrigins = getEnv()
    .CORS_ALLOWED_ORIGINS.split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter((o) => o.length > 0);

  app.use(
    cors({
      origin(origin, callback) {
        // Direct evaluator / server-to-server requests without an Origin header are always allowed.
        if (!origin) {
          callback(null, true);
          return;
        }
        const normalized = origin.replace(/\/+$/, '');
        if (allowedOrigins.includes(normalized)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Signature', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id', 'X-Idempotent-Replay', 'Retry-After'],
      credentials: false,
    }),
  );

  app.use((req, res, next) => {
    const incomingId = req.headers['x-request-id'];
    const requestId =
      typeof incomingId === 'string' && incomingId.trim().length > 0
        ? incomingId.trim()
        : crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    next();
  });

  app.use(
    pinoHttp({
      logger,
      customProps: (req) => ({ requestId: req.requestId }),
    }),
  );

  // Payment webhook MUST be mounted before express.json() so HMAC-SHA256
  // verification uses the exact raw request body bytes.
  app.use('/api/payments', createPaymentsRouter(deps.paymentsService ?? new PaymentsService()));

  app.use(express.json({ limit: '1mb' }));

  // Health & API documentation
  app.use('/health', createHealthRouter(deps.healthDeps));
  app.get('/docs/openapi.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Milestone 1 routes
  app.use('/api/auth', createAuthRouter(deps.authRepo ?? new PostgresAuthRepository()));
  app.use('/api/eval', createEvalRouter(deps.evalRepo ?? new PostgresEvalActorsRepository()));

  // Milestone 2 routes
  app.use('/api/orders', createOrdersRouter(deps.ordersService ?? new OrdersService()));

  // Milestone 3 routes
  app.use('/api/riders', createRidersRouter(deps.ridersService ?? new RidersService()));

  // Milestone 4 routes
  app.use('/api/support', createSupportRouter(deps.supportService ?? new SupportService()));

  // Milestone 6 operational overview & server-side demo payment helper
  app.use('/api/ops', createOpsRouter());

  // Centralized 404 & error handling
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
