# Submission — Tomato Live (India AI Open Round 2)

## Links

- **Public GitHub Repository URL:** `<ADD_PUBLIC_GITHUB_REPO_URL>`
- **Public Live Application URL:** `<ADD_PUBLIC_LIVE_URL_ONCE_DEPLOYED>`

## Three-Line Project Description

Tomato Live is a concurrency-safe real-time food delivery dispatch and tracking backend built with TypeScript, Express, PostgreSQL 16, Redis 7 GEO/Pub/Sub, BullMQ, and a React operations dashboard. It guarantees idempotent order creation, HMAC-SHA256 payment webhook integrity, atomic single-rider assignment under heavy contention (`0` double assignments across 300 orders / 100 riders), and unbuffered SSE tracking with Haversine ETA. It also integrates grounded Gemini 2.5 Flash customer support with five read-only, ownership-enforced tools and a clearly labeled deterministic fallback.

## Final Verification Checklist

- [x] `POST /api/eval/actors` (no auth header, gated by `ENABLE_EVAL_ACTORS=true`, exact shape)
- [x] `POST /api/orders` (customer JWT, `Idempotency-Key`, advisory lock + canonical SHA-256 + `UNIQUE`)
- [x] `GET /api/orders/:id` (strict ownership authorization)
- [x] `POST /api/orders/:id/status` (legal lifecycle, unpaid acceptance rejection, `FOR UPDATE` row lock, `dispatch_outbox`, exact-once capacity release)
- [x] `POST /api/payments/webhook` (raw-body HMAC-SHA256, `timingSafeEqual`, replay window, `UNIQUE(event_id)`, exact paise check)
- [x] `POST /api/riders/:id/location` (Redis GEO + atomic Lua stale-ping rejection, 60s offline exclusion)
- [x] `GET /api/riders/:id/offers` (owning rider only, non-expired pending offers, exact `{ offers: [{ offer_id, order_id }] }` contract)
- [x] `POST /api/riders/:id/offers/:offerId/accept` (strict lock ordering `orders -> offers -> riders -> assignments`, idempotent winning retry)
- [x] `GET /api/orders/:id/track` (authenticated SSE, immediate snapshot, Redis Pub/Sub ref-counted fanout, heartbeats)
- [x] `POST /api/support/ask` (live Gemini 2.5 Flash tool calling verified + deterministic fallback)
- [x] `GET /docs` & `GET /docs/openapi.json` (OpenAPI 3.0.3 Swagger UI)
- [x] `GET /health` & `GET /health/ready`
- [x] Bonus: Route-aware batching (`ENABLE_ROUTE_BATCHING`)
- [x] Bonus: Surge-aware dispatch (`ENABLE_SURGE_AWARE_DISPATCH`)
- [x] Bonus: Redis-backed actor-scoped rate limiting (`ENABLE_RATE_LIMITING`)
- [x] Bonus: React + Vite + TypeScript Operations Dashboard (`frontend/`)
- [x] Multi-stage production Dockerfiles, `nginx.conf` (unbuffered SSE), and `docker-compose.prod.yml`
- [x] `npm audit --omit=dev` -> `found 0 vulnerabilities` (upgraded `zod@4.6.7`)
- [x] Backend tests: `10/10` files, `45/45` passed
- [x] 100-rider / 300-order / 120s stress test: `300/300` delivered, `0` double assignments, `0` capacity violations, `0` negative loads
- [x] Genuine milestone Git commits preserved; `.env` excluded; no secrets committed
- [x] Production stack verified locally (`docker compose -p tomato-prod-acc -f docker-compose.prod.yml up -d --build`): all 6 services healthy, single BullMQ worker, unbuffered SSE through Nginx, live browser E2E click-through passed
- [x] Full Git history secret scan: `0` matches; frontend bundle secret scan: `0` matches; `npm audit --omit=dev`: `0` vulnerabilities
- [ ] Cloud deployment live URL provisioned & publicly verified *(awaiting deployment host authorization)*
