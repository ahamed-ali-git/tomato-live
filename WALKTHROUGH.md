# Interview Walkthrough — Tomato Live (32 Grounded Q&As)

Prepared for the **15–20 minute AI Open Round 2 technical interview**. Every answer reflects the actual Tomato Live codebase.

## Architecture & Core Flow

**1. Walk me through the high-level architecture of Tomato Live.**
Modular TypeScript/Express API backed by PostgreSQL 16 (source of truth and transactional invariants) and Redis 7 (GEO indexing, Pub/Sub SSE fanout, fixed-window rate limiting, and BullMQ queues). In production (`docker-compose.prod.yml`), the API runs with `ENABLE_EMBEDDED_WORKER=false` alongside a dedicated `node dist/worker.js` BullMQ runtime behind Nginx (same-origin + unbuffered SSE).

**2. Why PostgreSQL + Redis instead of just one datastore?**
PostgreSQL guarantees ACID transactions, row-level locks (`FOR UPDATE`), `UNIQUE` constraints, and `CHECK` constraints (`active_load <= capacity`). Redis excels at low-latency ephemeral work: `GEOSEARCH`, atomic Lua stale-ping guards, Pub/Sub fanout, rate limiting, and BullMQ scheduling.

**3. What was your biggest failure during development and how did you fix it?**
Three real issues caught during verification:
1. Public `POST /api/auth/register` initially allowed `role: "admin"` -> fixed by introducing `PUBLIC_USER_ROLES` and an env-driven CLI script (`src/db/seedAdmin.ts`).
2. Local Windows native PostgreSQL occupied `0.0.0.0:5432`, causing Node to hit host Postgres instead of Docker -> isolated Docker Postgres on `127.0.0.1:5433`.
3. Live Gemini 2.5 Flash smoke test failed on turn 1 (`gemini-2.0-flash` returned `404`) and turn 2 (`role: 'function'` returned `400`) -> upgraded default model to `gemini-2.5-flash`, changed `functionResponse` turn role to `'user'`, and preserved `rawParts` (`thoughtSignature`).

## Authentication, RBAC & Security

**4. How do you prevent public admin registration?**
`registerSchema` uses `PUBLIC_USER_ROLES = ['customer', 'restaurant', 'rider']`. Submitting `role: 'admin'` returns `400 VALIDATION_ERROR`. Admins are created strictly out-of-band via `npm run admin:create` reading `ADMIN_EMAIL`, `ADMIN_PASSWORD` (min 12 chars), and `ADMIN_NAME` from environment variables.

**5. How does JWT verification defend against tampered role claims?**
`verifyAccessToken()` enforces `algorithms: ['HS256']`, validates expiration, and checks `USER_ROLES.includes(decoded.role)` before attaching `req.user`.

**6. How does `POST /api/eval/actors` stay safe?**
It requires no auth header for automated evaluation, so it is gated strictly by `ENABLE_EVAL_ACTORS=true` (returning `403 FORBIDDEN` when `false`). Generated eval actors receive cryptographically random per-run bcrypt-hashed passwords instead of static credentials.

**7. How do you avoid leaking secrets in logs and the frontend?**
Pino redacts `req.headers.authorization`, `req.headers["x-signature"]`, `password`, `passwordHash`, `token`, `apiKey`, `GEMINI_API_KEY`, `JWT_SECRET`, and `PAYMENT_WEBHOOK_SECRET`. The frontend never touches `PAYMENT_WEBHOOK_SECRET`, `GEMINI_API_KEY`, or `JWT_SECRET`; demo payments call `POST /api/ops/demo/pay` server-side.

**8. How did you handle `npm audit` vulnerabilities?**
Instead of blindly running `npm audit fix --force`, I audited each advisory: upgraded runtime `zod` from `3.24` to `4.6.7` (fixing `GHSA-mrhx-c7xc-m3w5` and bringing `npm audit --omit=dev` to **`0 vulnerabilities`**), while documenting the 3 remaining dev-only `vitest` advisories.

## Idempotency & Orders

**9. How does `POST /api/orders` guarantee exactly one order under 50 concurrent duplicates?**
Inside a PostgreSQL transaction: (1) `pg_advisory_xact_lock(hashtextextended(actorId:endpoint:idempotencyKey, 0))` serializes concurrent duplicates, (2) we check `idempotency_records` with a canonical sorted-key SHA-256 request hash (`src/utils/hash.ts`), (3) same hash replays the stored `OrderResponse` (`x-idempotent-replay: true`), different hash returns `409 CONFLICT`, and (4) the DB `UNIQUE (idempotency_key, actor_id, endpoint)` constraint acts as a second safety net.

**10. How do you store money accurately?**
Orders and payments store integer paise (`total_amount_paise`, `amount_paise`) to avoid floating-point rounding drift. API inputs validate at most 2 decimal places, and totals must equal the exact sum of `quantity * unit_price` in paise.

**11. What prevents accepting an unpaid order?**
`orders.payment_status` defaults to `'pending'`. Under `SELECT ... FOR UPDATE OF o`, `transitionOrderStatus()` rejects `PLACED -> ACCEPTED` with `409 CONFLICT` unless `payment_status === 'captured'`.

**12. What are your cancellation rules?**
Customers may cancel their own `PLACED` orders; owning restaurants may cancel `PLACED` or `ACCEPTED` orders; admins may cancel any non-terminal order. `DELIVERED` and `CANCELLED` are terminal.

## Payment Webhooks

**13. Why is `express.raw()` mounted before `express.json()` on `/api/payments/webhook`?**
HMAC-SHA256 must be computed over `<timestamp>.<exact_raw_request_body>`. Re-serializing parsed JSON would break signatures when whitespace or key order differs.

**14. How do you prevent timing and replay attacks on webhooks?**
Signatures are compared using `crypto.timingSafeEqual` on equal-length hex Buffers, timestamps outside `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (default `300s`) are rejected with `401`, and `payments.event_id` has a PostgreSQL `UNIQUE` constraint rejecting duplicates with `409`.

**15. What happens if 5 identical valid webhooks arrive concurrently?**
Measured in `m2-orders-payments.test.ts`: statuses are `[200, 409, 409, 409, 409]` and PostgreSQL persists exactly **1** row in `payments`.

## Redis GEO, BullMQ & Dispatch

**16. How do you prevent stale out-of-order rider GPS pings?**
An atomic Redis Lua script compares the incoming timestamp against `HGET rider:last_seen <riderId>`. Older timestamps are rejected without overwriting `GEOADD riders:geo`. PostgreSQL mirrors this with `WHERE last_seen_at IS NULL OR last_seen_at <= to_timestamp(...)`.

**17. How are silent/offline riders excluded?**
`findNearbyFreshRiders()` runs `GEOSEARCH ... FROMLONLAT ... BYRADIUS ... ASC WITHDIST`, fetches `HMGET rider:last_seen`, and drops any rider silent longer than `RIDER_OFFLINE_SECONDS` (default `60s`). PostgreSQL re-verifies freshness under the row lock.

**18. Why use a transactional outbox instead of enqueueing BullMQ directly inside the HTTP handler?**
If BullMQ/Redis failed after PostgreSQL committed `READY`, the dispatch intent would be lost. Writing `dispatch_outbox` (`UNIQUE (order_id, event_type)`) in the same transaction guarantees durability; a poller claims rows with `FOR UPDATE SKIP LOCKED`, publishes deterministic BullMQ job IDs, and recovers stuck `processing` rows on restart.

**19. What enforces at most one pending offer per order?**
Migration `003_milestone3_schema.sql` replaced the old `(order_id, rider_id)` unique index with `CREATE UNIQUE INDEX idx_offers_single_pending_per_order ON offers(order_id) WHERE status = 'pending'`.

**20. How do you prevent deadlocks across acceptance, expiry, delivery, and cancellation?**
Every transaction acquires row locks in the strict ascending order: **`orders -> offers -> riders -> assignments`**.

**21. What happens when the winning rider calls accept 50 times concurrently?**
All 50 requests return `200` with the same `order_id` and `rider_id`, PostgreSQL holds exactly **1** assignment, and `active_load` is incremented only once (idempotent replay when `offer.status === 'accepted' && order.assigned_rider_id === riderId`).

**22. How do you handle the accept vs. expire race?**
Both lock `orders` then `offers` (`FOR UPDATE`) and trust PostgreSQL's `expires_at <= NOW()` timestamp rather than delayed job arrival time. Whichever commits first wins; the other cleanly sees the updated status.

**23. How is rider capacity released exactly once on delivery/cancellation?**
Inside the transaction, `UPDATE assignments SET status = ... WHERE order_id = $1 AND status = 'active' RETURNING id` runs first. `riders.active_load` is decremented (`GREATEST(active_load - 1, 0)`) **only if** an active assignment row was actually closed.

**24. How is Tomato Live deployed at zero cost, and what are the trade-offs?**
Publicly deployed on **Vercel Hobby** (`https://tomato-live-psi.vercel.app/`), **Render Free** Docker API + embedded BullMQ worker (`https://tomato-live-api-d2x8.onrender.com`), **Render Free Valkey 8.1.13** (`noeviction`), and **Neon Free PostgreSQL** (all backend services in Ohio). Deployment issues resolved: local Postgres `5433` refused -> Neon connection string; local Redis `6379` refused -> Render internal Valkey URL; strict `CORS_ALLOWED_ORIGINS` for Vercel origin. Trade-offs honestly disclosed: Render Free spins down when idle (pausing the embedded worker until woken), and free Valkey is non-persistent (Neon remains durable truth). For always-on self-hosting, `docker-compose.prod.yml` separates `api` (`ENABLE_EMBEDDED_WORKER=false`) and dedicated `worker`.

## Real-Time Tracking & ETA

**25. Why SSE instead of WebSockets?**
Order tracking is strictly unidirectional (server -> client), runs over standard HTTP, accepts `Authorization: Bearer` headers without query-param token leaks, and works cleanly behind Nginx with `proxy_buffering off`.

**26. How do you prevent missing events during SSE connection setup?**
`GET /api/orders/:id/track` subscribes to Redis Pub/Sub (`order:events:<orderId>`) and buffers incoming messages **before** reading the authoritative PostgreSQL snapshot, then flushes the buffer immediately after emitting `order.snapshot`.

**27. How does SSE fanout scale for many viewers?**
A ref-counted in-process `TrackingBroker` shares **one** Redis channel subscription per order across all viewers on a process and unsubscribes automatically when the last client disconnects.

**28. How is ETA calculated?**
Haversine great-circle distance divided by configurable `AVERAGE_RIDER_SPEED_KMH` (`25 km/h`). Before pickup: `rider -> restaurant -> customer`; after pickup: `rider -> customer`; `DELIVERED`: `0`; missing/offline/cancelled: `null`. Always marked `is_estimate: true`.

## Grounded AI Support

**29. How do you stop the LLM from hallucinating or leaking other customers' orders?**
Five read-only tools (`get_order_status`, `get_rider_location`, `get_order_eta`, `get_order_timeline`, `get_delay_reason`) validate arguments with Zod, pin queries strictly to the authorized `order_id`, reject cross-order attempts with `403`, and wrap the user question as untrusted input.

**30. How do you clearly distinguish LLM answers from fallback answers?**
Every `POST /api/support/ask` response explicitly returns `mode: "llm_tool_calling" | "deterministic_fallback"`, `tools_used`, and `fallback_reason` on fallback.

## Bonus Features & Load Testing

**31. How does actor-scoped rate limiting prevent blocking 100 riders on one simulator IP?**
Authenticated routes (`POST /api/orders`, `POST /api/support/ask`, `POST /api/riders/:id/location`) key Redis counters by `actor:<userId>` instead of IP address, returning `429` + `Retry-After` only to the offending actor.

**32. Summarize your 100-rider / 300-order stress test results.**
Using `npm run simulate -- --riders=100 --orders=300 --duration=120 --capacity=2`: at `121.92s` cutoff, `300/300` created, `299` assigned, `294` delivered, `0` failed requests; after drain, `300/300` delivered, `15` intentionally expired & reassigned, API p50 `140.81ms` / p95 `492.30ms` / p99 `799.52ms`, `READY -> assign` p50 `657.74ms` / p95 `1907.50ms`, and `0` double assignments, `0` capacity violations, `0` negative rider loads.
