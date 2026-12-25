# Klavo Testing Strategy & Execution Guide

## 1. Test Layers
1. **Backend Unit & Mocked Integration (`backend/tests/*.test.js`)**:
   - Auth, RBAC, workflows, automations, analytics, CRDT epoch/permission logic, security regressions (`securityAuditRegression.test.js`).
   - Run: `cd backend && node --experimental-test-coverage --test tests/*.test.js`
2. **Real Infrastructure Integration (MongoDB 7 + Redis 7 + Socket.IO)**:
   - `backend/tests/realRedisCoordinator.test.js` (requires `REDIS_URL`): UTF-8 RESP framing, distributed locks, sliding-window rate limits, cross-instance Pub/Sub.
   - `backend/tests/realCollabIntegration.test.js` (requires `MONGO_URI`): real Express + Socket.IO + MongoDB + Yjs CRDT convergence, outsider rejection, stale epoch rejection, permission revocation, DB persistence.
   - `backend/tests/realDbConcurrency.test.js` (requires `MONGO_URI`): unique partial index on active sprints, atomic conditional task transitions, `.explain("executionStats")` `IXSCAN` verification.
3. **Frontend Unit & Logic Tests (`frontend/tests/*.test.js`)**:
   - `179` tests covering Redux slices, theme tokens, accessibility contrast/focus trap invariants, and workflow models.
   - Run: `cd frontend && node --experimental-test-coverage --test tests/*.test.js`
4. **End-to-End Playwright Suite (`e2e/`)**:
   - Unified HTTP + Express + Socket.IO test server (`e2e/fixtures/testEnvironment.js`).

## 2. Reproducible Docker Verification
Run `docker compose up -d` or use ephemeral `mongo:7` + `redis:7-alpine` containers as configured in `.github/workflows/ci.yml`.
