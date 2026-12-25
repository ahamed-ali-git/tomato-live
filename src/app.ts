import crypto from 'node:crypto';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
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
import { logger } from './utils/logger.js';

export interface AppDependencies {
  authRepo?: AuthRepository;
  evalRepo?: EvalActorsRepository;
  healthDeps?: HealthDependencies;
}

export function createApp(deps: AppDependencies = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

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

  // Health & API documentation
  app.use('/health', createHealthRouter(deps.healthDeps));
  app.get('/docs/openapi.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Milestone 1 routes
  app.use('/api/auth', createAuthRouter(deps.authRepo ?? new PostgresAuthRepository()));
  app.use('/api/eval', createEvalRouter(deps.evalRepo ?? new PostgresEvalActorsRepository()));

  // Centralized 404 & error handling
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
