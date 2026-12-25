# Architecture — Tomato Live

## Overview

Tomato Live is designed as a modular TypeScript/Express monolith backed by PostgreSQL (source of truth and transactional invariants) and Redis (geospatial indexing, ephemeral freshness, and future BullMQ dispatch queues).

## Milestone 1 Folder Structure

```text
src/
  app.ts                      # Express app factory (injectable repositories for testing)
  server.ts                   # HTTP server entrypoint & graceful shutdown
  config/env.ts               # Zod-validated environment configuration
  db/
    pool.ts                   # PostgreSQL connection pool & health check
    redis.ts                  # ioredis client & health check
    migrate.ts                # Transactional SQL migration runner
    seedAdmin.ts              # Secure CLI admin provisioning script (env-driven)
    migrations/
      001_initial_schema.sql  # Full schema for M1–M7
  docs/
    openapi.ts                # OpenAPI 3.0.3 specification
  middleware/
    auth.ts                   # Bearer JWT authentication
    rbac.ts                   # Role-based & ownership authorization
    validate.ts               # Zod request validation middleware
    errorHandler.ts           # Centralized error formatting & 404 handler
  modules/
    auth/                     # Register, login, /me, RBAC & ownership check routes
    eval/                     # POST /api/eval/actors provisioning hook
    health/                   # GET /health dependency checks
  types/                      # Shared domain & Express type augmentations
  utils/                      # Typed errors, JWT helpers, structured Pino logger
tests/
  unit/                       # Config & JWT unit tests
  integration/                # Supertest API integration tests
```

## Key Design Decisions

1. **Database-Enforced Invariants Early**:
   - `assignments.order_id` has a `UNIQUE` constraint so an order can never be assigned to multiple riders.
   - `riders` enforces `CHECK (active_load >= 0 AND active_load <= capacity)`.
   - `offers` includes a partial unique index preventing duplicate pending offers for the same `(order_id, rider_id)`.
   - `payments.event_id` is `UNIQUE` for webhook replay protection (M6).
   - `idempotency_records` has `UNIQUE (idempotency_key, actor_id, endpoint)` (M2).

2. **Consistent Error Envelope**:
   All error responses follow:
   ```json
   {
     "error": {
       "code": "VALIDATION_ERROR",
       "message": "Request validation failed",
       "details": [],
       "requestId": "uuid"
     }
   }
   ```

3. **Dependency Injection for Testability**:
   `createApp()` accepts optional repository and health check dependencies so integration tests exercise real HTTP routing, Zod validation, JWT auth, RBAC, and error handling deterministically without requiring live Postgres/Redis.

4. **Strict Environment Gating & No Public Admin Registration**:
   - `POST /api/auth/register` accepts only `PUBLIC_USER_ROLES` (`customer`, `restaurant`, `rider`). Public registration with `role: "admin"` is rejected with `400 VALIDATION_ERROR`.
   - Admin accounts are provisioned out-of-band via `src/db/seedAdmin.ts` (`npm run admin:create`), which validates `ADMIN_EMAIL`, `ADMIN_PASSWORD` (minimum 12 characters), and `ADMIN_NAME` from environment variables, is idempotent for existing admins, and refuses to escalate non-admin accounts.
   - `verifyAccessToken()` validates the decoded `role` claim against `USER_ROLES` in addition to verifying the HS256 signature and expiration.
   - `POST /api/eval/actors` requires no auth header for automated challenge evaluation, so it is disabled by default (`ENABLE_EVAL_ACTORS=false`) and returns `403 FORBIDDEN` unless explicitly enabled. Eval actors receive cryptographically random per-run password hashes instead of hardcoded credentials.

5. **Dual Integration Test Strategy**:
   - `tests/integration/m1-api.test.ts` exercises HTTP routing, Zod validation, JWT auth, RBAC, ownership, and error handling deterministically with in-memory repositories.
   - `tests/integration/postgres-redis.test.ts` verifies the real PostgreSQL 16 schema (tables, constraints, indexes), Redis connectivity, `PostgresAuthRepository`, `provisionAdminFromEnv()`, `PostgresEvalActorsRepository`, and `GET /health` end-to-end against live containers.
