# Deployment Guide — Tomato Live

## Recommended Continuous Hosting (Active Through January 31, 2027)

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
