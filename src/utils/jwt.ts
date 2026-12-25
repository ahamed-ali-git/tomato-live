import jwt, { type SignOptions } from 'jsonwebtoken';
import { getEnv } from '../config/env.js';
import { USER_ROLES, type JwtClaims, type UserRole } from '../types/auth.js';
import { UnauthorizedError } from '../utils/errors.js';

export function signAccessToken(claims: Omit<JwtClaims, 'iat' | 'exp'>): string {
  const env = getEnv();
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
    algorithm: 'HS256',
  };
  return jwt.sign(claims, env.JWT_SECRET, options);
}

export function verifyAccessToken(token: string): JwtClaims {
  const env = getEnv();
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (
      typeof decoded === 'string' ||
      !decoded.sub ||
      !decoded.role ||
      !decoded.email ||
      !USER_ROLES.includes(decoded.role as UserRole)
    ) {
      throw new UnauthorizedError('Invalid token payload');
    }
    return decoded as unknown as JwtClaims;
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      throw err;
    }
    if (err instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError('Token has expired');
    }
    throw new UnauthorizedError('Invalid authentication token');
  }
}
