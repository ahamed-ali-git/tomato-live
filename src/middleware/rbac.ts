import type { Request, RequestHandler } from 'express';
import type { UserRole } from '../types/auth.js';
import { ForbiddenError, UnauthorizedError } from '../utils/errors.js';

export function requireRoles(...allowedRoles: UserRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      next(
        new ForbiddenError(
          `Role '${req.user.role}' is not authorized to access this resource`,
        ),
      );
      return;
    }
    next();
  };
}

/**
 * Ensures the authenticated user owns the target resource (by ID extractor),
 * or is an admin.
 */
export function requireOwnership(
  getOwnerId: (req: Request) => string | undefined,
  options: { allowAdmin?: boolean; resourceLabel?: string } = {},
): RequestHandler {
  const { allowAdmin = true, resourceLabel = 'resource' } = options;

  return (req, _res, next) => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }

    if (allowAdmin && req.user.role === 'admin') {
      next();
      return;
    }

    const ownerId = getOwnerId(req);
    const actorIds = [req.user.id, req.user.riderId, req.user.restaurantId].filter(
      (id): id is string => Boolean(id),
    );

    if (!ownerId || !actorIds.includes(ownerId)) {
      next(new ForbiddenError(`You do not own this ${resourceLabel}`));
      return;
    }

    next();
  };
}
