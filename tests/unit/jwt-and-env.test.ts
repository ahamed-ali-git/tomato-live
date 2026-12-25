import { beforeEach, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { getEnv, resetEnvCache } from '../../src/config/env.js';
import { signAccessToken, verifyAccessToken } from '../../src/utils/jwt.js';

const TEST_SECRET = 'test-secret-that-is-at-least-32-characters-long!!';

describe('env & jwt utilities', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = TEST_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';
    process.env.ENABLE_EVAL_ACTORS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = 'unit-test-webhook-secret-value';
    resetEnvCache();
  });

  it('parses environment variables including ENABLE_EVAL_ACTORS boolean', () => {
    const env = getEnv();
    expect(env.ENABLE_EVAL_ACTORS).toBe(true);
    expect(env.JWT_SECRET).toBe(TEST_SECRET);
  });

  it('fails fast when JWT_SECRET is too short', () => {
    process.env.JWT_SECRET = 'short';
    resetEnvCache();
    expect(() => getEnv()).toThrow(/JWT_SECRET/);
  });

  it('signs and verifies a valid JWT token', () => {
    const token = signAccessToken({
      sub: '11111111-1111-4111-8111-111111111111',
      role: 'rider',
      email: 'rider@tomato.local',
      riderId: '22222222-2222-4222-8222-222222222222',
    });

    const claims = verifyAccessToken(token);
    expect(claims.sub).toBe('11111111-1111-4111-8111-111111111111');
    expect(claims.role).toBe('rider');
    expect(claims.riderId).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('rejects a token signed with a different secret', () => {
    const badToken = jwt.sign(
      { sub: '11111111-1111-4111-8111-111111111111', role: 'customer', email: 'c@t.local' },
      'wrong-secret-value-at-least-32-chars-long',
      { algorithm: 'HS256' },
    );
    expect(() => verifyAccessToken(badToken)).toThrow(/Invalid authentication token/);
  });

  it('rejects an expired token', () => {
    const expiredToken = jwt.sign(
      { sub: '11111111-1111-4111-8111-111111111111', role: 'customer', email: 'c@t.local' },
      TEST_SECRET,
      { algorithm: 'HS256', expiresIn: -10 },
    );
    expect(() => verifyAccessToken(expiredToken)).toThrow(/expired/i);
  });

  it('rejects a token with an unrecognized role claim', () => {
    const badRoleToken = jwt.sign(
      { sub: '11111111-1111-4111-8111-111111111111', role: 'superadmin', email: 'c@t.local' },
      TEST_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' },
    );
    expect(() => verifyAccessToken(badRoleToken)).toThrow(/Invalid token payload/i);
  });
});
