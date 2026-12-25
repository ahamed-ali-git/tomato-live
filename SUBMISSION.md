# Submission — Tomato Live (India AI Open Round 2)

## Live Links

- **Public GitHub Repository URL:** https://github.com/ahamed-ali-git/tomato-live
- **Public Live Frontend URL (Vercel Hobby):** https://tomato-live-psi.vercel.app/
- **Public Live Backend API URL (Render Free):** https://tomato-live-api-d2x8.onrender.com
- **Swagger UI Documentation:** https://tomato-live-api-d2x8.onrender.com/docs
- **OpenAPI JSON Spec:** https://tomato-live-api-d2x8.onrender.com/docs/openapi.json

## Three-Line Project Description

Tomato Live is a concurrency-safe real-time food delivery dispatch and tracking platform built with TypeScript, Express, PostgreSQL (Neon), Redis/Valkey, BullMQ, and a React + Vite operations dashboard (Vercel). It guarantees idempotent order creation, HMAC-SHA256 payment webhook integrity, atomic single-rider assignment under heavy contention (`0` double assignments across 300 orders / 100 riders), and unbuffered SSE tracking with Haversine ETA. It also integrates live Gemini 2.5 Flash customer support with five read-only, ownership-enforced tools and a clearly labeled deterministic fallback.

## Final Verification Checklist

- [x] `POST /api/eval/actors` (no auth header, gated by `ENABLE_EVAL_ACTORS=true`, exact shape)
- [x] `POST /api/orders` (customer JWT, `Idempotency-Key`, advisory lock + canonical SHA-256 + `UNIQUE`)
- [x] `GET /api/orders/:id` & `GET /api/orders` (strict ownership authorization)
- [x] `POST /api/orders/:id/status` (legal lifecycle, unpaid acceptance rejection, `FOR UPDATE` row lock, `dispatch_outbox`, exact-once capacity release)
- [x] `POST /api/payments/webhook` (raw-body HMAC-SHA256, `timingSafeEqual`, replay window, `UNIQUE(event_id)`, exact paise check)
- [x] `POST /api/riders/:id/location` (Redis GEO + atomic Lua stale-ping rejection, 60s offline exclusion)
- [x] `GET /api/riders/:id/offers` (owning rider only, non-expired pending offers, exact `{ offers: [{ offer_id, order_id }] }` contract)
- [x] `POST /api/riders/:id/offers/:offerId/accept` (strict lock ordering `orders -> offers -> riders -> assignments`, idempotent winning retry)
- [x] `GET /api/orders/:id/track` (authenticated SSE, immediate snapshot, Redis Pub/Sub ref-counted fanout, heartbeats)
- [x] `POST /api/support/ask` (live **Gemini 2.5 Flash** tool calling verified on public Render API)
- [x] `GET /docs`, `GET /docs/openapi.json`, `GET /health`, `GET /health/ready`
- [x] Bonus: Route-aware batching (`ENABLE_ROUTE_BATCHING=true`)
- [x] Bonus: Surge-aware dispatch (`ENABLE_SURGE_AWARE_DISPATCH=true`)
- [x] Bonus: Redis-backed actor-scoped rate limiting (`ENABLE_RATE_LIMITING=true`)
- [x] Bonus: React + Vite + TypeScript Operations Dashboard on Vercel Hobby
- [x] Strict CORS configured for `https://tomato-live-psi.vercel.app` (no wildcard `*`)
- [x] `npm audit --omit=dev`: `found 0 vulnerabilities` (`zod@4.6.7`)
- [x] Local test suite: `11/11` files, `50/50` passed (including targeted audit regression suite `m6-audit-regressions.test.ts`)
- [x] Local 100-rider / 300-order / 120s stress test (`OFFER_TIMEOUT_SECONDS=5` override disclosed): `300/300` delivered, `0` double assignments, `0` capacity violations, `0` negative loads
- [x] Default 30-second offer timeout verified separately against local Docker PostgreSQL 16 + Redis 7
- [x] Public production API & SSE & Gemini acceptance suite passed
- [x] Zero secrets in tracked files, full Git history, or frontend bundle
- [x] Zero paid cloud resources provisioned
