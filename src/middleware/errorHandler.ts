import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError, NotFoundError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`));
};

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const requestId = req.requestId;

  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON in request body',
        ...(requestId ? { requestId } : {}),
      },
    });
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        ...(requestId ? { requestId } : {}),
      },
    });
    return;
  }

  // Postgres unique violation / foreign key errors fallback
  const pgCode = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
  if (pgCode === '23505') {
    res.status(409).json({
      error: {
        code: 'CONFLICT',
        message: 'A resource with the same unique identifier already exists',
        ...(requestId ? { requestId } : {}),
      },
    });
    return;
  }

  if (pgCode === '22P02') {
    res.status(400).json({
      error: {
        code: 'INVALID_INPUT',
        message: 'Invalid identifier format',
        ...(requestId ? { requestId } : {}),
      },
    });
    return;
  }

  logger.error({ err, requestId, path: req.originalUrl }, 'Unhandled server error');

  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred',
      ...(requestId ? { requestId } : {}),
    },
  });
};
