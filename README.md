# Tomato Live

Real-time food delivery dispatch and tracking backend built for the **India AI Open Round 2 Software Engineer (Backend)** challenge.

## Live Public Deployment (Zero-Cost Stack)

- **GitHub:** https://github.com/ahamed-ali-git/tomato-live
- **Frontend (Vercel Hobby):** https://tomato-live-psi.vercel.app/
- **Backend API (Render Free + Valkey 8.1.13 + Neon Free Postgres, Ohio):** https://tomato-live-api-d2x8.onrender.com
- Swagger UI: https://tomato-live-api-d2x8.onrender.com/docs/
- **OpenAPI JSON:** https://tomato-live-api-d2x8.onrender.com/docs/openapi.json
- **Readiness Check:** https://tomato-live-api-d2x8.onrender.com/health/ready

> **Free-tier notice:** Render Free spins down when idle (cold starts typically 30–60s; embedded BullMQ worker pauses while sleeping), and Render Free Valkey is non-persistent. No paid resources or artificial keep-alive pings are used. See [DEPLOYMENT.md](DEPLOYMENT.md) for details.

## Current Status: Milestones 1–6 Complete

Implemented in Milestones 1–6:
- TypeScript + Express modular backend
- Docker Compose configuration for PostgreSQL 16 and Redis 7
- SQL database migrations covering `users`, `restaurants`, `riders`, `orders`, `assignments`, `offers`, `payments`, `order_events`, and `idempotency_records`
- JWT authentication (`customer`, `restaurant`, `rider`, `admin`) with public registration restricted to `customer`, `restaurant`, and `rider`
- Secure admin provisioning CLI (`npm run admin:create`) reading credentials from environment variables (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`)
- RBAC and resource ownership middleware
- Zod request validation and centralized error handling
- `GET /health` with live PostgreSQL and Redis dependency checks
- OpenAPI 3.0.3 Swagger UI at `/docs` (spec JSON at `/docs/openapi.json`)
- Evaluation provisioning hook at `POST /api/eval/actors` (enabled via `ENABLE_EVAL_ACTORS=true`)
- Unit and integration test suite using Vitest + Supertest (including real PostgreSQL & Redis integration tests)

## Quick Start

```bash
# 1. Copy environment variables
cp .env.example .env
# Edit .env and set a strong JWT_SECRET (>= 32 characters).
# Set ENABLE_EVAL_ACTORS=true only in evaluation/development environments.
# If port 5432 is already occupied by a local PostgreSQL service, set DB_PORT=5433
# and update DATABASE_URL accordingly (e.g. postgresql://tomato:tomato_dev_password@127.0.0.1:5433/tomato_live).

# 2. Install dependencies
npm install

# 3. Start PostgreSQL and Redis
docker compose up -d

# 4. Run database migrations
npm run db:migrate

# 5. (Optional) Provision an admin account securely
# Set ADMIN_EMAIL, ADMIN_PASSWORD (12+ chars), and ADMIN_NAME in your environment
npm run admin:create

# 6. Start development server
npm run dev
```

## Useful Commands

| Command | Description |
| --- | --- |
| `npm run dev` | Start backend with hot reload (`tsx watch`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run compiled production server |
| `npm run typecheck` | Run TypeScript strict type checking |
| `npm run lint` | Run ESLint across `src/` and `tests/` |
| `npm test` | Run Vitest unit, API, and real Postgres/Redis integration tests |
| `npm run db:migrate` | Apply pending PostgreSQL SQL migrations |
| `npm run db:migrate:prod` | Apply pending migrations from compiled `dist/` |
| `npm run admin:create` | Securely provision an admin user from env vars |
| `npm run admin:create:prod` | Securely provision an admin user from compiled `dist/` |

## Verified Milestone 1 Checks

- `npm run typecheck` — passed (0 errors)
- `npm run lint` — passed (0 errors, 0 warnings)
- `npm run build` — passed (`dist/` compiled cleanly)
- `npm test` — 3 test files passed, 18/18 tests passed:
  - `tests/unit/jwt-and-env.test.ts` (6 passed)
  - `tests/integration/m1-api.test.ts` (8 passed)
  - `tests/integration/postgres-redis.test.ts` (4 passed against live PostgreSQL 16 + Redis 7)
- Live endpoints verified against `node dist/server.js`:
  - `GET /health` -> `200` (`database: "up"`, `redis: "up"`)
  - `GET /docs/` -> `200` (Swagger UI served)
  - `GET /docs/openapi.json` -> `200` (OpenAPI 3.0.3)
  - `POST /api/auth/register` -> `201` (customer), `400 VALIDATION_ERROR` (admin blocked)
  - `POST /api/auth/login` -> `200`
  - `GET /api/auth/me` -> `200`
  - `POST /api/eval/actors` -> `201` (exact counts: 10 riders, 2 restaurants, 10 customers, valid JWTs)

## Known Limitations

- Rate limiting, refresh tokens, and token revocation are not yet implemented.
- Local Windows environments running a native PostgreSQL service on `0.0.0.0:5432` should run Docker Postgres on an alternate host port (e.g. `DB_PORT=5433` with `127.0.0.1:5433` in `DATABASE_URL`).
- `npm audit` reported 4 upstream dependency advisories (1 moderate, 1 high, 2 critical) inherited from installed packages; review before production deployment.
- ESLint 9 emitted an upstream deprecation warning during `npm install`.

## API Endpoints (Milestone 1)

- `GET /health` — Service and dependency health check
- `GET /docs` — Swagger UI interactive documentation
- `GET /docs/openapi.json` — Raw OpenAPI 3.0.3 specification
- `POST /api/auth/register` — Register a new user
- `POST /api/auth/login` — Authenticate and receive a JWT token
- `GET /api/auth/me` — Inspect current authenticated actor claims
- `GET /api/auth/admin/check` — Admin-only RBAC verification route
- `GET /api/auth/actors/:ownerId/profile` — Owner-or-admin verification route
- `POST /api/eval/actors` — Provision test riders, restaurants, and customers (requires `ENABLE_EVAL_ACTORS=true`)

## API Endpoints (Milestone 2)

- `POST /api/orders` — Create an order (`customer` JWT + required `Idempotency-Key` header)
- `GET /api/orders/:id` — Retrieve an order (owning customer, owning restaurant, assigned rider, or admin)
- `POST /api/orders/:id/status` — Transition order status (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus cancellation rules)
- `POST /api/payments/webhook` — Process HMAC-SHA256 signed payment webhook events (`X-Signature: t=<unix>,v1=<hex>`)

## API Endpoints (Milestone 3)

- `POST /api/riders/:id/location` — Update owning rider location in Redis GEO (stale-update protected)
- `GET /api/riders/:id/offers` — List active, non-expired pending offers (`{ offers: [{ offer_id, order_id, ... }] }`)
- `POST /api/riders/:id/offers/:offerId/accept` — Atomically accept a pending offer (row-level locking, capacity enforcement, idempotent replay)

## API Endpoints (Milestone 4)

- `GET /api/orders/:id/track` — Real-time Server-Sent Events (SSE) tracking stream (customer Bearer JWT only, immediate snapshot, Redis Pub/Sub fanout, heartbeats)
- `POST /api/support/ask` — Grounded AI customer support with read-only, ownership-enforced tool calling and clearly labeled deterministic fallback

## Milestone 5 Additions

- `GET /health/ready` — Readiness probe checking PostgreSQL and Redis
- Redis-backed rate limiting (`429` + `Retry-After`) with actor-based keys on authenticated routes so 100 riders sharing an IP never block each other
- Optional route-aware order batching (`ENABLE_ROUTE_BATCHING`, `BATCH_MAX_DETOUR_KM`)
- Optional surge-aware dispatch scoring (`ENABLE_SURGE_AWARE_DISPATCH`, `SURGE_DEMAND_SUPPLY_RATIO`)
- Executable TypeScript load simulator: `npm run simulate -- --riders=100 --orders=300 --duration=120`
- Full stress test results documented in [LOAD_TEST_REPORT.md](LOAD_TEST_REPORT.md)
- Upgraded `zod` to `4.6.7`: **`npm audit --omit=dev` reports `0 vulnerabilities`**

## Milestone 6 Additions

- React + Vite + TypeScript Operations Dashboard (`frontend/`) with authenticated fetch-based SSE streaming (no JWTs in query params), Overview, Customer, Restaurant, and Rider views
- Standalone BullMQ worker entrypoint (`src/worker.ts`, `ENABLE_EMBEDDED_WORKER=false` in production)
- `GET /api/orders` (scoped list), `GET /api/ops/overview` (live DB metrics), `POST /api/ops/demo/pay` (server-side demo payment helper gated by `ENABLE_EVAL_ACTORS=true`)
- Multi-stage non-root `Dockerfile`, `Dockerfile.frontend`, `nginx.conf` (unbuffered SSE), and `docker-compose.prod.yml`
- Submission docs: [DEPLOYMENT.md](DEPLOYMENT.md), [SUBMISSION.md](SUBMISSION.md), [WALKTHROUGH.md](WALKTHROUGH.md)
- Zero-cost production deployment live on **Vercel Hobby + Render Free (Express API + embedded BullMQ worker + Valkey 8.1.13 `noeviction`) + Neon Free PostgreSQL**; see [DEPLOYMENT.md](DEPLOYMENT.md) and [SUBMISSION.md](SUBMISSION.md)
- **M4**: Asynchronous nearest-rider dispatch (BullMQ, 30s offers, concurrency-safe capacity)
- **M5**: Real-time SSE tracking & ETA
- **M6**: HMAC-SHA256 payment webhook with replay protection
- **M7**: Grounded AI support assistant with order-data tool calls
