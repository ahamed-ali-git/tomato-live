# Deployment Guide — Tomato Live

## Zero-Cost Public Deployment (Railway Free + Vercel Hobby)

### Architecture (Exactly 3 Railway Services + 1 Vercel Static Site)

- **Vercel Hobby (`$0/mo`, non-commercial):** Hosts the React + Vite static SPA (`frontend/`). Connects directly to Railway via `VITE_API_BASE_URL` (no Vercel Functions proxy for SSE).
- **Railway Free (`$0/mo`, max 3 services in 1 project):**
  1. `postgres` — PostgreSQL 16 (private networking, persistent volume)
  2. `redis` — Redis 7 (private networking, persistent volume)
  3. `api` — Root `Dockerfile`, `startCommand: node dist/server.js`, **`ENABLE_EMBEDDED_WORKER=true`** (single embedded BullMQ worker runtime — no separate worker or Nginx service!)

### Required Railway `api` Environment Variables

```env
NODE_ENV=production
PORT=3000
DATABASE_URL=${{postgres.DATABASE_URL}}
REDIS_URL=${{redis.REDIS_URL}}
DB_POOL_MAX=10
JWT_SECRET=<generate-64-char-random-hex>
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
CORS_ALLOWED_ORIGINS=https://<your-vercel-domain>.vercel.app
LOG_LEVEL=info
```

### Vercel Hobby Frontend Configuration

- **Framework:** Vite
- **Root Directory:** `frontend`
- **Install Command:** `npm ci`
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **Environment Variable:** `VITE_API_BASE_URL=https://<your-railway-domain>.up.railway.app`
- Never set `JWT_SECRET`, `GEMINI_API_KEY`, or `PAYMENT_WEBHOOK_SECRET` in Vercel.

### Verified Free-Tier Limits & Availability Risk (Through January 31, 2027)

- **Railway 30-day Trial:** `$5` one-time credits, expires after 30 days (**starting Dec 25, 2026 -> expires ~Jan 24, 2027**, 7 days *before* Jan 31, 2027!).
- **Railway Permanent Free Plan:** `$5/month` recurring credits, max 3 services / 1 project, 1 vCPU / 0.5 GB RAM per service, 0.5 GB volume. **Services sleep when idle (~5–10 min)** and wake automatically on incoming requests (databases retain data).
- **Vercel Hobby:** Non-commercial only, `100 GB` bandwidth/month, `1M` CDN requests/month, static SPA never sleeps.

---

## Alternative: Recommended Continuous Hosting (Active Through January 31, 2027)

Because Tomato Live requires **PostgreSQL 16**, **Redis 7**, an **Express API** (with unbuffered SSE streaming), and a **continuously running BullMQ dispatch worker** (must **not** sleep or scale to zero during inactivity), deploy using a persistent container host or VPS:

| Option | Why It Fits | Notes |
| --- | --- | --- |
| **Single VPS (Hetzner / DigitalOcean / AWS EC2 / Lightsail / GCP Compute Engine)** | Runs `docker compose -f docker-compose.prod.yml up -d --build` continuously 24/7 with zero worker hibernation. | Recommended: 2 vCPU, 4 GB RAM, Ubuntu 24.04 LTS + Caddy/Let's Encrypt for automatic HTTPS. |
| **Railway / Render / Fly.io (Always-On Services)** | Native managed Postgres + Redis + separate always-on API and Worker services. | Ensure the worker service uses an **always-on** plan (not free sleep-on-idle tiers). |

> **Do not** deploy the BullMQ worker to serverless functions or scale-to-zero containers, as delayed offer-expiration jobs and outbox polling require a continuously active runtime.

## Production Docker Compose Architecture

[docker-compose.prod.yml](docker-compose.prod.yml) orchestrates 6 services with **zero duplicate worker runtimes**:

1. `postgres` (`postgres:16-alpine`) — **private** (no public port binding), persistent volume `postgres_data`.
2. `redis` (`redis:7-alpine`, AOF enabled) — **private** (no public port binding), persistent volume `redis_data`.
3. `migrate` — one-shot container running `node dist/db/migrate.js` before `api` and `worker` start.
4. `api` — Express HTTP + SSE server with **`ENABLE_EMBEDDED_WORKER=false`**.
5. `worker` — Dedicated BullMQ dispatch & outbox publisher (`node dist/worker.js`).
6. `frontend` — Multi-stage React + Vite static bundle served by `nginx:1.27-alpine` with **same-origin** reverse proxying for `/api`, `/health`, `/docs`, and **unbuffered SSE** on `/api/orders/:id/track`.

## Required Production Environment Variables

```env
DB_NAME=tomato_live
DB_USER=tomato
DB_PASSWORD=<strong-random-password>
JWT_SECRET=<strong-random-64-char-hex-secret>
JWT_EXPIRES_IN=24h
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
ENABLE_EVAL_ACTORS=true
AI_PROVIDER=gemini
GEMINI_API_KEY=<your-gemini-api-key>
GEMINI_MODEL=gemini-2.5-flash
HTTP_PORT=80
```

Never commit `.env` or any real secret to Git.

## Deploy, Verify & Restart Commands

```bash
# Build and start all services cleanly
docker compose -f docker-compose.prod.yml up -d --build

# Check container health
docker compose -f docker-compose.prod.yml ps

# Follow API or worker logs
docker compose -f docker-compose.prod.yml logs -f api worker

# Verify readiness & docs
curl -fsS http://localhost/health/ready
curl -fsS http://localhost/docs/openapi.json | head -c 200

# Zero-downtime rebuild after pulling updates
docker compose -f docker-compose.prod.yml up -d --build migrate api worker frontend
```

## Local Production Acceptance Verification (Verified)

The isolated stack (`docker compose -p tomato-prod-acc -f docker-compose.prod.yml --env-file .env up -d --build`) was built and verified end-to-end:

- **Containers:** All 6 healthy (`postgres`, `redis`, `api`, `worker`, `frontend`, and `migrate` exited `0`).
- **Private Data Stores:** PostgreSQL (`5432/tcp`) and Redis (`6379/tcp`) have **no public port bindings**.
- **Single Worker Runtime:** Confirmed PID 1 `node dist/worker.js` in `worker` container and PID 1 `node dist/server.js` in `api` container (`ENABLE_EMBEDDED_WORKER=false`).
- **Unbuffered SSE Through Nginx:** `200`, `content-type: text/event-stream`, `x-accel-buffering: no` — all 8 live events delivered end-to-end (`order.snapshot` through `order.delivered`).
- **Security Boundaries:** Eval actor admin check `403`, unauthenticated `POST /api/ops/demo/pay` `401`, wrong-customer `POST /api/ops/demo/pay` `403`, owner `200`, `0` secrets in frontend bundle, `0` secrets in full Git history.
- **Live AI Support Through Nginx:** `llm_tool_calling` verified with live Gemini 2.5 Flash.

## HTTPS & Reverse Proxy (SSE-Safe)

When placing Caddy or host Nginx in front of `frontend:80` for TLS termination:
- Disable response buffering (`flush_interval -1` in Caddy, or `proxy_buffering off;` + `proxy_read_timeout 3600s;` in Nginx) on `/api/orders/*/track`.
- Because `frontend` proxies `/api`, `/health`, and `/docs` on the **same origin**, no browser CORS workarounds are needed.
