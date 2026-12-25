# Deployment Guide — Tomato Live

## Live Zero-Cost Production Deployment

Tomato Live is publicly deployed using **zero paid hosting resources**:

| Component | Platform | Region | Details |
| --- | --- | --- | --- |
| **Frontend (React + Vite)** | **Vercel Hobby** (`$0/mo`) | Global CDN | `https://tomato-live-psi.vercel.app/` |
| **Backend API + Embedded BullMQ Worker** | **Render Free** (`$0/mo`) | Ohio | `https://tomato-live-api-d2x8.onrender.com` (`ENABLE_EMBEDDED_WORKER=true`, `RUN_MIGRATIONS_ON_STARTUP=true`) |
| **Redis / Valkey** | **Render Free Valkey 8.1.13** (`$0/mo`) | Ohio | `noeviction` policy, internal URL (`REDIS_URL`), non-persistent |
| **PostgreSQL** | **Neon Free** (`$0/mo`) | Ohio | Pooled Postgres connection string (`DATABASE_URL`) |

- **Swagger UI:** `https://tomato-live-api-d2x8.onrender.com/docs`
- **OpenAPI Spec:** `https://tomato-live-api-d2x8.onrender.com/docs/openapi.json`
- **Readiness Check:** `https://tomato-live-api-d2x8.onrender.com/health/ready`
- **GitHub Repository:** `https://github.com/ahamed-ali-git/tomato-live`

## Required Render Environment Variables

```env
NODE_ENV=production
PORT=3000
DATABASE_URL=<neon-postgresql-connection-string>
REDIS_URL=<render-internal-valkey-url>
DB_POOL_MAX=10
JWT_SECRET=<64-char-random-hex-secret>
JWT_EXPIRES_IN=24h
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
PAYMENT_WEBHOOK_TOLERANCE_SECONDS=300
ENABLE_EMBEDDED_WORKER=true
RUN_MIGRATIONS_ON_STARTUP=true
ENABLE_EVAL_ACTORS=true
ENABLE_RATE_LIMITING=true
ENABLE_ROUTE_BATCHING=true
ENABLE_SURGE_AWARE_DISPATCH=true
DISPATCH_WORKER_CONCURRENCY=3
OUTBOX_POLL_INTERVAL_MS=1500
DISPATCH_RETRY_DELAY_MS=5000
OFFER_TIMEOUT_SECONDS=30
RIDER_OFFLINE_SECONDS=60
AVERAGE_RIDER_SPEED_KMH=25
AI_PROVIDER=gemini
GEMINI_API_KEY=<your-gemini-api-key>
GEMINI_MODEL=gemini-2.5-flash
CORS_ALLOWED_ORIGINS=https://tomato-live-psi.vercel.app
LOG_LEVEL=info
```

## Vercel Hobby Frontend Configuration

- **Framework:** Vite
- **Root Directory:** `frontend`
- **Install Command:** `npm ci`
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **Environment Variable:** `VITE_API_BASE_URL=https://tomato-live-api-d2x8.onrender.com`
- Never set `JWT_SECRET`, `GEMINI_API_KEY`, or `PAYMENT_WEBHOOK_SECRET` in Vercel.

## Deployment Issues Encountered & Fixes

1. **Local PostgreSQL connection refused on port `5433`:** Replaced `DATABASE_URL` in Render with the **Neon Free PostgreSQL** connection string.
2. **Local Redis connection refused on port `6379`:** Replaced `REDIS_URL` in Render with the **Render Valkey 8.1.13** internal connection URL (`noeviction` policy so BullMQ jobs are never evicted).
3. **Cross-origin browser requests from Vercel:** Configured strict `CORS_ALLOWED_ORIGINS=https://tomato-live-psi.vercel.app` (no wildcard `*`, direct evaluator requests without `Origin` header remain allowed).
4. **Embedded worker startup & schema migrations:** Enabled `ENABLE_EMBEDDED_WORKER=true` and `RUN_MIGRATIONS_ON_STARTUP=true` inside the Render Docker container so schema migrations run automatically on boot with exactly one BullMQ worker runtime.

## Free-Tier Limitations & Availability Disclosures

- **Render Free idle spin-down & cold starts:** Render Free web services spin down after inactivity and incur a cold-start delay (typically 30–60s) on the first waking request.
- **Embedded worker pauses when backend sleeps:** While Render Free is sleeping, the embedded BullMQ worker and outbox poller are paused until the next incoming request wakes the container (no artificial keep-alive traffic is used).
- **Non-persistent free Redis (Valkey):** Render Free Valkey has no disk persistence; Redis GEO coordinates, rate-limit counters, and ephemeral BullMQ queue entries reset on instance restart. PostgreSQL (Neon) remains the durable source of truth, and startup recovery re-queues pending `dispatch_outbox` rows and sweeps overdue offers.
- **Free-tier quotas:** Monitor Neon, Render, Vercel, and Gemini free-tier quotas through **January 31, 2027**.
- **No guaranteed 24/7 SLA:** Zero-cost hosting does not provide continuous 24/7 uptime guarantees.

## Self-Hosted Docker Production Alternative

For always-on self-hosting, use the included multi-stage Docker Compose stack:

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml ps
```

[docker-compose.prod.yml](docker-compose.prod.yml) keeps PostgreSQL and Redis private, runs a one-shot `migrate` container, runs `api` with `ENABLE_EMBEDDED_WORKER=false`, runs a dedicated `worker` container, and serves the React dashboard through Nginx with unbuffered SSE (`proxy_buffering off;`).
