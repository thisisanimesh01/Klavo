# Klavo Testing Strategy & Execution Guide

## 1. Test Layers & Coverage Scope
1. **Backend Unit & Mocked Integration (`backend/tests/*.test.js`)**:
   - Auth, RBAC, workflows, automations, analytics, CRDT epoch/permission logic, security regressions (`securityAuditRegression.test.js`).
   - Run: `cd backend && node --experimental-test-coverage --test tests/*.test.js`
2. **Real Infrastructure & Multi-Process Distributed Integration (MongoDB 7 + Redis 7 + Socket.IO)**:
   - `backend/tests/realRedisCoordinator.test.js`: UTF-8 RESP framing, distributed locks, sliding-window rate limits, cross-instance Pub/Sub.
   - `backend/tests/realCollabIntegration.test.js`: Express + Socket.IO + MongoDB + Yjs CRDT convergence, outsider rejection, stale epoch rejection, permission revocation, DB persistence.
   - `backend/tests/distributedCollab.test.js`: REST-driven permission/team revocation + concurrent persistence race + stale `yjsSeq` snapshot guard + **two independent Klavo backend child processes** syncing CRDT and revoking access over real Redis + MongoDB.
   - `backend/tests/realDbConcurrency.test.js`: partial unique index on active sprints, atomic conditional task transitions, `.explain("executionStats")` `IXSCAN` verification.
3. **Frontend JavaScript Utility & State Tests (`frontend/tests/*.test.js`)**:
   - `179` tests (`98.52%` line coverage) covering Redux slices, theme tokens, accessibility contrast/focus trap invariants, and workflow models. **Note**: This coverage measures tested JS utilities/slices, not React JSX component rendering; React components are verified via `vite build` and Playwright E2E tests.
4. **End-to-End Playwright Suite (`e2e/`, including `e2e/collaboration.spec.js`)**:
   - Unified HTTP + Express + Socket.IO test server (`e2e/fixtures/testEnvironment.js`), including dual-context concurrent Tiptap `.ProseMirror` editing and reload persistence.

## 2. Reproducible Docker Verification
Run `docker compose up -d` or use ephemeral `mongo:7` + `redis:7-alpine` containers as configured in `.github/workflows/ci.yml`.
