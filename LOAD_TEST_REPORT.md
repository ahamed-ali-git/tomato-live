# Load Test Report — Tomato Live (Milestone 5)

## Test Conditions

- **Run ID:** `118a9102`
- **Command:** `npm run simulate -- --riders=100 --orders=300 --duration=120 --capacity=2 --out=load-test-results.json`
- **Backend:** Compiled production build (`node dist/server.js`)
- **Infrastructure:** Docker PostgreSQL 16 (`127.0.0.1:5433`) + Docker Redis 7 (`localhost:6379`) + BullMQ Worker
- **Server Overrides for Load Run:** `LOG_LEVEL=warn`, **`OFFER_TIMEOUT_SECONDS=5` (explicitly shortened from the required `30s` production default solely for fast local simulation of expiry & reassignment)**, `OUTBOX_POLL_INTERVAL_MS=250`, `DISPATCH_WORKER_CONCURRENCY=10`
- **Production 30-Second Timeout Verification:** Verified separately against local Docker PostgreSQL 16 + Redis 7 in `tests/integration/m6-audit-regressions.test.ts` (`OFFER_TIMEOUT_SECONDS=30` default creates offers expiring within `27–33s`).
- **Actors Provisioned (via `POST /api/eval/actors`):**
  - `100` moving riders (`rider_capacity = 2`, location pings every `5s`)
  - `5` restaurants clustered around Bengaluru `(12.9716, 77.5946)`
  - `50` customers
- **Seed:** `42` (deterministic PRNG)
- **Intentional Offer Expiry Ratio:** `0.05` (`15` offers intentionally allowed to expire to exercise timeout & reassignment)
- **SSE Subscribers:** `3` live customer tracking connections (`GET /api/orders/:id/track`)

> All orders, payments (HMAC-SHA256 signed webhooks), status transitions (`ACCEPTED -> READY -> PICKED_UP -> DELIVERED`), rider location updates, and offer acceptances executed exclusively through the real HTTP APIs and BullMQ worker.

## Results

### Snapshot at Duration Cutoff (`121.92s`)

| Metric | Value |
| --- | ---: |
| Orders submitted | `300` |
| Orders created | `300` |
| Orders receiving offers | `299` |
| Orders assigned | `299` |
| Orders delivered | `294` |
| Orders waiting | `1` |
| Failed HTTP requests | `0` |

### Final Snapshot (After Drain Window)

| Metric | Value |
| --- | ---: |
| Orders submitted | `300` |
| Orders created | `300` |
| Orders receiving offers | `300` |
| Orders assigned | `300` |
| Orders delivered | `300` |
| Orders waiting | `0` |
| Failed HTTP requests | `0` |
| Intentionally expired & reassigned offers | `15` |
| Throughput (`orders/sec`) | `2.46` |
| SSE connections opened | `3` |
| SSE events received | `18` |

### Latency Distribution

| Metric | Value (ms) |
| --- | ---: |
| API latency p50 | `140.81` |
| API latency p95 | `492.30` |
| API latency p99 | `799.52` |
| `READY -> first offer` p50 | `573.96` |
| `READY -> first offer` p95 | `1276.91` |
| `READY -> assigned` p50 | `657.74` |
| `READY -> assigned` p95 | `1907.50` |

### PostgreSQL Invariant Verification

| Invariant | Count | Target | Status |
| --- | ---: | ---: | --- |
| Queue / outbox backlog (`pending`/`processing`) | `0` | `0` | PASS |
| Double assignments (`COUNT(*) > 1` per `order_id`) | `0` | `0` | PASS |
| Capacity violations (`active_load > capacity`) | `0` | `0` | PASS |
| Negative rider loads (`active_load < 0`) | `0` | `0` | PASS |

## Good-to-Have Verification: 100 Riders / 200 Orders (`runId=5ac12930`)

- **Command:** `npm run simulate -- --riders=100 --orders=200 --duration=40 --capacity=2`
- **Cutoff (`41.31s`):** `200/200` created, `194` offered, `193` assigned, `186` delivered, `7` waiting, `0` failed requests.
- **Final (after drain):** `200/200` offered, `200/200` assigned, `200/200` delivered, `0` waiting, `0` failed requests, `10` intentionally expired & reassigned, **`4.84 orders/sec`**, `3` SSE connections / `18` events.
- **Latencies:** API p50 `137.2 ms`, p95 `312.77 ms`, p99 `422.15 ms` | `READY -> first offer` p50 `524.91 ms`, p95 `928.2 ms` | `READY -> assigned` p50 `592.01 ms`, p95 `5618.58 ms` (reflects intentional 5s expiry/reassignment tail).
- **DB Invariants:** `queue_backlog = 0`, `double_assignments = 0`, `capacity_violations = 0`, `negative_rider_loads = 0`.

## Observations & Limitations

- Single-node local Windows host running Docker Desktop, the compiled Express API, BullMQ worker, PostgreSQL 16, Redis 7, and the simulator process simultaneously.
- API p95/p99 latencies include synchronous bcrypt verification only during setup; runtime spikes are driven by bursts of 100 concurrent rider location updates + 100 rider offer polls on a single local event loop.
- Route-aware batching (`ENABLE_ROUTE_BATCHING`) and surge-aware dispatch (`ENABLE_SURGE_AWARE_DISPATCH`) default to `false` to preserve the mandatory nearest-eligible-rider dispatch strategy unless explicitly enabled.

## Running the Bonus Features

```bash
# Enable route-aware batching and surge-aware dispatch
ENABLE_ROUTE_BATCHING=true
BATCH_MAX_DETOUR_KM=2.0
ENABLE_SURGE_AWARE_DISPATCH=true
SURGE_DEMAND_SUPPLY_RATIO=1.5

# Start server and run simulator
npm run build && npm start
npm run simulate -- --riders=100 --orders=300 --duration=120 --capacity=2
```
