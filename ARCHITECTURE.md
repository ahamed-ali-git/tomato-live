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
   - `tests/integration/postgres-redis.test.ts` and `tests/integration/m2-orders-payments.test.ts` verify real PostgreSQL 16 schemas, Redis connectivity, concurrency-safe idempotency, row-level locking, outbox creation, and signed webhooks end-to-end against live containers.

6. **Concurrency-Safe Idempotency (Milestone 2)**:
   - `POST /api/orders` requires an `Idempotency-Key` header scoped to `(idempotency_key, actor_id, endpoint)` in `idempotency_records` (`UNIQUE`).
   - Request bodies are deterministically hashed with recursive sorted-key canonical JSON + SHA-256 (`src/utils/hash.ts`).
   - A transaction-scoped PostgreSQL advisory lock (`pg_advisory_xact_lock(hashtextextended(...))`) serializes concurrent requests sharing the same `(actor_id, endpoint, idempotency_key)`. Same hash replays the stored order (`x-idempotent-replay: true`); different hash returns `409 CONFLICT`.

7. **Order State Machine & Row-Level Locking (Milestone 2)**:
   - Legal lifecycle: `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`.
   - Terminal states (`DELIVERED`, `CANCELLED`) reject all further transitions.
   - `ACCEPTED` requires `orders.payment_status = 'captured'`.
   - Cancellation rules: customer may cancel `PLACED`; owning restaurant may cancel `PLACED` or `ACCEPTED`; admin may cancel any non-terminal state (to be coordinated with assignment cleanup and rider capacity release in Milestone 3).
   - Transitions run inside a PostgreSQL transaction using `SELECT ... FROM orders WHERE id = $1 FOR UPDATE OF o` and append an audit record to `order_events`.

8. **Transactional Dispatch Outbox (Milestone 2)**:
   - Migration `002_milestone2_schema.sql` adds `dispatch_outbox` with `UNIQUE (order_id, event_type)`.
   - Transitioning an order to `READY` inserts a `pending` `order.ready` outbox record in the same PostgreSQL transaction (`ON CONFLICT DO NOTHING`), ensuring durable, at-most-once dispatch intent without assigning riders inside the HTTP request.

9. **HMAC-SHA256 Payment Webhook & Replay Protection (Milestone 2)**:
   - `POST /api/payments/webhook` is mounted with `express.raw({ type: 'application/json' })` **before** global `express.json()` so HMAC-SHA256 is computed over the exact transmitted bytes (`<timestamp>.<raw_request_body>`).
   - Signatures are validated with `crypto.timingSafeEqual` and a configurable timestamp replay window (`PAYMENT_WEBHOOK_TOLERANCE_SECONDS`, default `300`).
   - Event deduplication uses a `UNIQUE` constraint on `payments.event_id`, amounts are compared in integer paise, and payment capture updates `orders.payment_status = 'captured'` and writes an `order_events` entry atomically.

10. **Redis GEO Presence & Stale-Ping Protection (Milestone 3)**:
    - Rider coordinates are indexed in Redis GEO (`riders:geo`) with timestamps in `rider:last_seen`.
    - An atomic Lua script rejects out-of-order pings whose timestamp is older than the stored `last_seen_ms`.
    - Nearest-rider queries use `GEOSEARCH ... FROMLONLAT ... BYRADIUS ... ASC WITHDIST` and filter out riders silent beyond `RIDER_OFFLINE_SECONDS` (default `60`).

11. **BullMQ Dispatch & Outbox Recovery (Milestone 3)**:
    - A polling outbox publisher claims `pending` rows with `FOR UPDATE SKIP LOCKED`, marks them `processing`, and publishes deterministic BullMQ jobs (`outbox-<id>`).
    - Failed publishes reset back to `pending` with backoff; startup recovery re-queues stuck `processing` outbox rows and overdue `pending` offers.
    - Delayed `expire-offer` jobs enforce `OFFER_TIMEOUT_SECONDS` (default `30`), always trusting PostgreSQL `expires_at <= NOW()`.

12. **Deadlock-Free Lock Ordering & Database Invariants (Milestone 3)**:
    - All assignment, acceptance, expiration, delivery, and cancellation transactions acquire row locks in strict ascending order: **`orders` -> `offers` -> `riders` -> `assignments`**.
    - Migration `003_milestone3_schema.sql` enforces **at most one active pending offer per order** (`UNIQUE (order_id) WHERE status = 'pending'`).
    - `assignments.order_id` is `UNIQUE`, and `riders` enforces `CHECK (active_load >= 0 AND active_load <= capacity)`.
    - **Database vs. Redis responsibilities**: Redis accelerates geospatial discovery and async job scheduling (BullMQ); PostgreSQL is the sole source of truth for assignments, offers, order state, outbox durability, and rider capacity invariants.

13. **SSE Tracking, Redis Pub/Sub & Haversine ETA (Milestone 4)**:
    - **Why SSE over WebSockets**: Order tracking is strictly unidirectional (server -> client), runs over standard HTTP/1.1 & HTTP/2, works seamlessly with Bearer JWT headers, supports proxy-safe `X-Accel-Buffering: no`, and avoids WebSocket upgrade/heartbeat complexity.
    - **Subscribe-before-snapshot**: `GET /api/orders/:id/track` subscribes to Redis Pub/Sub (`order:events:<orderId>`) and buffers incoming events *before* reading the authoritative PostgreSQL snapshot so no state change is lost during setup.
    - **Ref-counted fanout**: A single shared Redis subscriber serves all simultaneous viewers per order in-process, unsubscribing automatically when the last client disconnects.
    - **ETA assumptions**: Uses Haversine great-circle distance divided by configurable `AVERAGE_RIDER_SPEED_KMH` (default `25`). Before pickup: `rider -> restaurant -> customer`; after pickup: `rider -> customer`; `DELIVERED`: `0`; missing/offline/cancelled: `null`. Always flagged as an estimate (`is_estimate: true`), never claiming live traffic data.

14. **Grounded AI Support & Tool Authorization (Milestone 4)**:
    - `POST /api/support/ask` exposes five read-only tools (`get_order_status`, `get_rider_location`, `get_order_eta`, `get_order_timeline`, `get_delay_reason`).
    - Every tool validates arguments with Zod, pins queries to the authorized `order_id`, and rejects cross-customer access before returning data.
    - Customer questions are wrapped as untrusted input with a strict grounding system prompt, bounded iterations (`AI_MAX_TOOL_ITERATIONS`), and `AbortController` timeout (`AI_REQUEST_TIMEOUT_MS`).
    - When `GEMINI_API_KEY` is missing or the provider errors/times out, the API returns a clearly labeled `mode: "deterministic_fallback"` response computed solely from live PostgreSQL/Redis data.

15. **Bonus Dispatch Strategies & Rate Limiting (Milestone 5)**:
    - **Route-aware batching (`ENABLE_ROUTE_BATCHING`)**: When a rider already carries an active order (`0 < active_load < capacity`), checks Haversine pickup gap and delivery gap against `BATCH_MAX_DETOUR_KM` (default `2.0 km`). Incompatible orders skip that rider.
    - **Surge-aware dispatch (`ENABLE_SURGE_AWARE_DISPATCH`)**: When `ready_unassigned_orders / max(nearby_available_riders, 1) >= SURGE_DEMAND_SUPPLY_RATIO`, ranks eligible riders by `distanceKm + 1.5 * activeLoad` so idle riders are preferred over loaded riders during peak demand.
    - **Redis-backed rate limiting (`ENABLE_RATE_LIMITING`)**: Atomic Lua fixed-window counters (`INCR` + `EXPIRE`), returning `429 RATE_LIMITED` with `Retry-After`. Authenticated endpoints (`POST /api/orders`, `POST /api/support/ask`, `POST /api/riders/:id/location`) use **actor-based keys** (`actor:<userId>`) so 100 riders sharing a simulator IP never throttle each other.
    - **Structured log redaction**: Pino redacts `req.headers.authorization`, `req.headers["x-signature"]`, `password`, `passwordHash`, `token`, `apiKey`, `GEMINI_API_KEY`, `JWT_SECRET`, and `PAYMENT_WEBHOOK_SECRET`.

16. **Public Zero-Cost Production Topology (Ohio)**:
    - **Frontend:** Vercel Hobby static Vite SPA (`https://tomato-live-psi.vercel.app/`) calling Render directly via `VITE_API_BASE_URL` (no Vercel Functions proxy for SSE).
    - **Backend:** Render Free Docker container (`https://tomato-live-api-d2x8.onrender.com`) running Express + **single embedded BullMQ worker** (`ENABLE_EMBEDDED_WORKER=true`) and automatic startup migrations (`RUN_MIGRATIONS_ON_STARTUP=true`).
    - **Data Stores:** Neon Free PostgreSQL (durable source of truth) + Render Free Valkey 8.1.13 (`noeviction` policy, non-persistent; startup recovery sweeps overdue offers, orphaned `READY` unassigned orders via `findOrphanedReadyOrderIds()`, and pending `dispatch_outbox` rows from Neon).
    - **Trade-offs:** Render Free sleeps when idle (cold starts pause the embedded worker until woken), and non-persistent Valkey drops ephemeral GEO/PubSub state on restart. Zero paid resources or artificial keep-alive pings are used.

17. **Post-Deployment Audit Hardening**:
    - Late offer acceptance checks `expires_at <= clock_timestamp()` after locking and atomically resets `dispatch_outbox` to `pending` so the order is always redispatched even before the delayed BullMQ expiry job runs.
    - Surge dispatch sorts candidate rider UUIDs deterministically before acquiring `FOR UPDATE` locks to eliminate AB-BA deadlocks; `acceptOffer()` rechecks route-batching compatibility under lock.
    - `SupportService.ask()` strictly requires at least one executed authorized tool call before returning `mode: "llm_tool_calling"`.
    - `publishOfflineEventsForStaleRiders()` emits deduplicated `rider.offline` SSE events (`rider_online: false`, `eta_seconds: null`) when an assigned rider goes silent beyond `RIDER_OFFLINE_SECONDS`.
