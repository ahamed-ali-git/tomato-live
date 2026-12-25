# AI Usage Disclosure

This project uses AI assistance (Antigravity) during development to accelerate scaffolding, boilerplate generation, database schema design review, OpenAPI documentation, and test authoring for Milestone 1.

## Engineering Review & Guarantees

- All secrets and credentials are loaded from environment variables (`.env`), never hardcoded.
- `ENABLE_EVAL_ACTORS` defaults to `false` to prevent accidental unauthenticated provisioning.
- Evaluation actors are generated with random per-run passwords rather than static credentials.
- Public admin registration was identified during security review and blocked (`PUBLIC_USER_ROLES`); admin accounts are now provisioned exclusively via the env-driven `src/db/seedAdmin.ts` CLI (`npm run admin:create`).
- JWT verification explicitly checks that the `role` claim belongs to `USER_ROLES`.
- Type checking (`npm run typecheck`), linting (`npm run lint`), build (`npm run build`), unit/in-memory API tests, and real PostgreSQL/Redis integration tests (`npm test`) were executed directly in the workspace, and reported results reflect actual command outputs.
- Live HTTP endpoints (`/health`, `/docs/`, `/docs/openapi.json`, `/api/auth/register`, `/api/auth/login`, `/api/auth/me`, `/api/eval/actors`) were verified against the compiled `dist/server.js` connected to Docker PostgreSQL 16 and Redis 7.
- In Milestone 2, AI assistance was used to implement `002_milestone2_schema.sql`, idempotent order creation (`pg_advisory_xact_lock` + canonical SHA-256 request hash + `UNIQUE` constraint), order state machine row-level locking, transactional `dispatch_outbox`, and raw-body HMAC-SHA256 payment webhook verification with replay-window enforcement.
- `npm audit` was investigated and documented rather than blindly running `npm audit fix --force` (all 4 advisories require semver-major upgrades: `zod@4` and `vitest@5`).
- In Milestone 3, AI assistance was used to implement migration `003_milestone3_schema.sql`, Redis GEO location tracking with atomic Lua stale-update protection, BullMQ asynchronous dispatch and outbox recovery, strict lock ordering (`orders -> offers -> riders -> assignments`), atomic offer acceptance, and exact-once capacity release on delivery/cancellation.
- In Milestone 4, AI assistance was used to implement SSE order tracking with Redis Pub/Sub ref-counted fanout, Haversine ETA estimation, evidence-based delay classification, and Gemini REST function/tool calling with clearly labeled deterministic fallback. Because `GEMINI_API_KEY` is not set in the local environment, live Gemini API calls were not executed; mocked tool-calling tests verify the full execution loop, grounding, prompt-injection blocking, and timeout fallback.
- In Milestone 5, `zod` was upgraded to `4.6.7` (eliminating the only production `npm audit --omit=dev` advisory). Live **Gemini 2.5 Flash** tool calling was executed and verified against real PostgreSQL/Redis order data (`mode: "llm_tool_calling"`, 4 tools called, `fallback_reason: null`). The `role: 'user'` requirement for Gemini 2.5 `functionResponse` turns was caught and fixed during live verification. The 100-rider/300-order/120s simulator benchmark recorded in `LOAD_TEST_REPORT.md` reflects actual execution measurements.
