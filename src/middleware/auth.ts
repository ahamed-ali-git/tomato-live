import type { RequestHandler } from 'express';
import { UnauthorizedError } from '../utils/errors.js';
import { verifyAccessToken } from '../utils/jwt.js';

export const authenticate: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    next(new UnauthorizedError('Missing or malformed Authorization header'));
    return;
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    next(new UnauthorizedError('Empty Bearer token'));
    return;
  }

  try {
    const claims = verifyAccessToken(token);
    req.user = {
      id: claims.sub,
      role: claims.role,
      email: claims.email,
      ...(claims.riderId ? { riderId: claims.riderId } : {}),
      ...(claims.restaurantId ? { restaurantId: claims.restaurantId } : {}),
    };
    next();
  } catch (err) {
    next(err);
  }
};
