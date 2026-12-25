# Klavo Baseline Audit

- **Audited Commit**: `246abfa5504bf804fc53a4f402f9e886c0211082` (`main`)
- **Audit Date**: 2026-12-25

## Findings at Baseline
1. **Repository Hygiene**: ~580 files inside `node_modules/` plus `.DS_Store`, `FETCH_HEAD`, `frontend/dist/`, `playwright-report/`, and `test-results/` were tracked in Git.
2. **Dependency Vulnerabilities**: `backend` had 21 prod vulnerabilities (4 critical, 11 high, 6 moderate); `frontend` had 22 vulnerabilities.
3. **E2E Real-Time Gap**: `e2e/fixtures/testEnvironment.js` created an HTTP server without attaching Socket.IO, preventing real-time collaboration E2E tests.
4. **Security Defects**:
   - `googleAuthController.js` trusted client-supplied `req.body.profile.email` without token verification.
   - `enterpriseSsoService.js` accepted unverified SAML/OIDC assertions without signature, issuer, audience, or replay checks.
   - `integrationService.js` bypassed GitHub webhook HMAC verification when `signature` or `secret` was absent.
   - `integrationController.js` `listIntegrationActivities` lacked project membership authorization (IDOR).
5. **Functionality Defect**: `taskController.js` `createTask` referenced `storyPoints` without destructuring it from `req.body`, causing `500 {"message":"storyPoints is not defined"}` on `POST /api/tasks`.
6. **Redis Coordinator Gaps**: String-based RESP parsing was unsafe for multi-byte UTF-8, `subscribe()` was unimplemented on `subSocket`, and same-millisecond rate-limit ZSET members collided.
7. **Bundle Size**: Frontend `index` bundle was `899.98 kB` and `collabSocketProvider` was `582.24 kB`.
