import crypto from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetEnvCache } from '../../src/config/env.js';
import type { AuthRepository, UserRecord } from '../../src/modules/auth/auth.service.js';
import type {
  EvalActorsRequest,
  EvalActorsResponse,
} from '../../src/modules/eval/eval.schemas.js';
import type { EvalActorsRepository } from '../../src/modules/eval/eval.service.js';
import { signAccessToken, verifyAccessToken } from '../../src/utils/jwt.js';

class InMemoryAuthRepository implements AuthRepository {
  private users = new Map<string, UserRecord>();

  async findByEmail(email: string): Promise<UserRecord | null> {
    const lower = email.toLowerCase();
    for (const user of this.users.values()) {
      if (user.email === lower) return user;
    }
    return null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async createUser(input: {
    email: string;
    passwordHash: string;
    role: UserRecord['role'];
    name: string;
    riderCapacity?: number;
    restaurant?: { name: string; address: string; lat: number; lng: number };
  }): Promise<UserRecord> {
    const id = crypto.randomUUID();
    const record: UserRecord = {
      id,
      email: input.email.toLowerCase(),
      passwordHash: input.passwordHash,
      role: input.role,
      name: input.name,
      ...(input.role === 'rider' ? { riderId: crypto.randomUUID() } : {}),
      ...(input.role === 'restaurant' ? { restaurantId: crypto.randomUUID() } : {}),
      createdAt: new Date().toISOString(),
    };
    this.users.set(id, record);
    return record;
  }
}

class InMemoryEvalActorsRepository implements EvalActorsRepository {
  async provisionActors(req: EvalActorsRequest): Promise<EvalActorsResponse> {
    const riders = Array.from({ length: req.riders }, (_, i) => {
      const userId = crypto.randomUUID();
      const riderId = crypto.randomUUID();
      const token = signAccessToken({
        sub: userId,
        role: 'rider',
        email: `eval-rider-${i}@tomato.local`,
        riderId,
      });
      return { id: riderId, token, capacity: req.rider_capacity };
    });

    const restaurants = Array.from({ length: req.restaurants }, (_, i) => {
      const userId = crypto.randomUUID();
      const restaurantId = crypto.randomUUID();
      const token = signAccessToken({
        sub: userId,
        role: 'restaurant',
        email: `eval-restaurant-${i}@tomato.local`,
        restaurantId,
      });
      return { id: restaurantId, token };
    });

    const customers = Array.from({ length: req.customers }, (_, i) => {
      const userId = crypto.randomUUID();
      const token = signAccessToken({
        sub: userId,
        role: 'customer',
        email: `eval-customer-${i}@tomato.local`,
      });
      return { id: userId, token };
    });

    return { riders, restaurants, customers };
  }
}

const TEST_SECRET = 'integration-test-jwt-secret-at-least-32-chars!';

describe('Milestone 1 API integration tests', () => {
  let authRepo: InMemoryAuthRepository;
  let evalRepo: InMemoryEvalActorsRepository;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = TEST_SECRET;
    process.env.JWT_EXPIRES_IN = '1h';
    process.env.BCRYPT_ROUNDS = '4';
    process.env.ENABLE_EVAL_ACTORS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = 'integration-test-webhook-secret';
    resetEnvCache();

    authRepo = new InMemoryAuthRepository();
    evalRepo = new InMemoryEvalActorsRepository();
  });

  function buildApp(healthStatus: 'up' | 'down' = 'up') {
    return createApp({
      authRepo,
      evalRepo,
      healthDeps: {
        checkDb: async () => healthStatus,
        checkRedis: async () => healthStatus,
      },
    });
  }

  describe('GET /health and GET /docs', () => {
    it('returns 200 when database and redis are up', async () => {
      const app = buildApp('up');
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.dependencies).toEqual({ database: 'up', redis: 'up' });
    });

    it('returns 503 when dependencies are down', async () => {
      const app = buildApp('down');
      const res = await request(app).get('/health');
      expect(res.status).toBe(503);
      expect(res.body.status).toBe('degraded');
      expect(res.body.dependencies).toEqual({ database: 'down', redis: 'down' });
    });

    it('serves Swagger UI at /docs and OpenAPI JSON at /docs/openapi.json', async () => {
      const app = buildApp();
      const uiRes = await request(app).get('/docs/');
      expect(uiRes.status).toBe(200);
      expect(uiRes.text).toContain('swagger-ui');

      const specRes = await request(app).get('/docs/openapi.json');
      expect(specRes.status).toBe(200);
      expect(specRes.body.openapi).toBe('3.0.3');
      expect(specRes.body.paths['/api/eval/actors']).toBeDefined();
      expect(specRes.body.paths['/health']).toBeDefined();
    });
  });

  describe('Authentication, RBAC, and ownership', () => {
    it('registers, logs in, and enforces RBAC and ownership checks', async () => {
      const app = buildApp();

      const customerReg = await request(app).post('/api/auth/register').send({
        email: 'customer@tomato.local',
        password: 'StrongPassword123',
        name: 'Alice Customer',
        role: 'customer',
      });
      expect(customerReg.status).toBe(201);
      expect(customerReg.body.user.role).toBe('customer');
      expect(customerReg.body.token).toBeTypeOf('string');

      const duplicate = await request(app).post('/api/auth/register').send({
        email: 'customer@tomato.local',
        password: 'StrongPassword123',
        name: 'Alice Duplicate',
        role: 'customer',
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.error.code).toBe('CONFLICT');

      // Public registration as admin must be rejected
      const adminReg = await request(app).post('/api/auth/register').send({
        email: 'admin@tomato.local',
        password: 'AdminPassword123',
        name: 'Root Admin',
        role: 'admin',
      });
      expect(adminReg.status).toBe(400);
      expect(adminReg.body.error.code).toBe('VALIDATION_ERROR');

      // Provision admin directly via repository (mirrors CLI seedAdmin)
      const adminUser = await authRepo.createUser({
        email: 'admin@tomato.local',
        passwordHash: 'seeded-hash-unused-for-jwt',
        name: 'Root Admin',
        role: 'admin',
      });
      const adminToken = signAccessToken({
        sub: adminUser.id,
        role: 'admin',
        email: adminUser.email,
      });

      // Verify rider and restaurant registration roles
      const riderReg = await request(app).post('/api/auth/register').send({
        email: 'rider@tomato.local',
        password: 'StrongPassword123',
        name: 'Bob Rider',
        role: 'rider',
        riderCapacity: 3,
      });
      expect(riderReg.status).toBe(201);
      expect(riderReg.body.user.role).toBe('rider');
      expect(riderReg.body.user.riderId).toBeTypeOf('string');

      const restaurantReg = await request(app).post('/api/auth/register').send({
        email: 'restaurant@tomato.local',
        password: 'StrongPassword123',
        name: 'Spice Kitchen',
        role: 'restaurant',
        restaurant: {
          name: 'Spice Kitchen',
          address: 'MG Road, Bengaluru',
          lat: 12.9716,
          lng: 77.5946,
        },
      });
      expect(restaurantReg.status).toBe(201);
      expect(restaurantReg.body.user.role).toBe('restaurant');
      expect(restaurantReg.body.user.restaurantId).toBeTypeOf('string');

      const badLogin = await request(app).post('/api/auth/login').send({
        email: 'customer@tomato.local',
        password: 'WrongPassword',
      });
      expect(badLogin.status).toBe(401);

      const goodLogin = await request(app).post('/api/auth/login').send({
        email: 'customer@tomato.local',
        password: 'StrongPassword123',
      });
      expect(goodLogin.status).toBe(200);
      const customerToken = goodLogin.body.token as string;
      const customerId = customerReg.body.user.id as string;

      // /me
      const noAuth = await request(app).get('/api/auth/me');
      expect(noAuth.status).toBe(401);

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${customerToken}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.id).toBe(customerId);

      // RBAC: customer denied admin endpoint, admin allowed
      const customerAdminCheck = await request(app)
        .get('/api/auth/admin/check')
        .set('Authorization', `Bearer ${customerToken}`);
      expect(customerAdminCheck.status).toBe(403);

      const adminCheck = await request(app)
        .get('/api/auth/admin/check')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminCheck.status).toBe(200);

      // Ownership: owner allowed, other user denied, admin allowed
      const otherId = crypto.randomUUID();
      const ownProfile = await request(app)
        .get(`/api/auth/actors/${customerId}/profile`)
        .set('Authorization', `Bearer ${customerToken}`);
      expect(ownProfile.status).toBe(200);

      const otherProfile = await request(app)
        .get(`/api/auth/actors/${otherId}/profile`)
        .set('Authorization', `Bearer ${customerToken}`);
      expect(otherProfile.status).toBe(403);

      const adminViewProfile = await request(app)
        .get(`/api/auth/actors/${customerId}/profile`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminViewProfile.status).toBe(200);
    });

    it('returns consistent Zod validation errors and 404/JSON errors', async () => {
      const app = buildApp();

      const invalidReg = await request(app).post('/api/auth/register').send({
        email: 'not-an-email',
        password: '123',
        name: '',
        role: 'superhero',
      });
      expect(invalidReg.status).toBe(400);
      expect(invalidReg.body.error.code).toBe('VALIDATION_ERROR');
      expect(Array.isArray(invalidReg.body.error.details)).toBe(true);
      expect(invalidReg.body.error.requestId).toBeTypeOf('string');

      const missingRoute = await request(app).get('/api/does-not-exist');
      expect(missingRoute.status).toBe(404);
      expect(missingRoute.body.error.code).toBe('NOT_FOUND');

      const badJson = await request(app)
        .post('/api/auth/login')
        .set('Content-Type', 'application/json')
        .send('{bad json');
      expect(badJson.status).toBe(400);
      expect(badJson.body.error.code).toBe('INVALID_JSON');
    });
  });

  describe('POST /api/eval/actors', () => {
    it('provisions exact counts with valid JWT tokens when ENABLE_EVAL_ACTORS=true', async () => {
      const app = buildApp();
      const payload = {
        riders: 10,
        restaurants: 2,
        customers: 10,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      };

      const res = await request(app).post('/api/eval/actors').send(payload);
      expect(res.status).toBe(201);
      expect(res.body.riders).toHaveLength(10);
      expect(res.body.restaurants).toHaveLength(2);
      expect(res.body.customers).toHaveLength(10);

      for (const rider of res.body.riders) {
        expect(rider.capacity).toBe(2);
        const claims = verifyAccessToken(rider.token);
        expect(claims.role).toBe('rider');
        expect(claims.riderId).toBe(rider.id);
      }

      for (const restaurant of res.body.restaurants) {
        const claims = verifyAccessToken(restaurant.token);
        expect(claims.role).toBe('restaurant');
        expect(claims.restaurantId).toBe(restaurant.id);
      }

      for (const customer of res.body.customers) {
        const claims = verifyAccessToken(customer.token);
        expect(claims.role).toBe('customer');
        expect(claims.sub).toBe(customer.id);
      }
    });

    it('rejects requests when ENABLE_EVAL_ACTORS=false', async () => {
      process.env.ENABLE_EVAL_ACTORS = 'false';
      resetEnvCache();
      const app = buildApp();

      const res = await request(app).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('validates eval actor request payload', async () => {
      const app = buildApp();
      const res = await request(app).post('/api/eval/actors').send({
        riders: -1,
        restaurants: 1,
        customers: 1,
        near: { lat: 999, lng: 77.5946 },
        rider_capacity: 0,
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });
  });
});
