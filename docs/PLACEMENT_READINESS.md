# Klavo Placement Readiness & Engineering Interview Guide

## 1. Architecture Summary
Klavo is a full-stack collaborative project management platform built with **React 18 + Redux Toolkit + Vite + Tailwind + Tiptap**, **Node.js + Express + MongoDB/Mongoose**, **Socket.IO + Yjs CRDT**, and a **custom zero-dependency RESP Redis coordinator**.

```mermaid
flowchart LR
    Client["React SPA + Tiptap + Y.Doc"] -->|REST + JWT| API["Express API (app.js)"]
    Client -->|WebSocket + JWT| WS["Socket.IO (socketServer.js)"]
    API --> Mongo[("MongoDB 7")]
    WS --> Mongo
    WS <-->|Pub/Sub & Locks| Redis[("Redis 7")]
```

## 2. Evidence-Backed Resume Highlights
- Engineered conflict-free real-time rich-text collaboration using **Yjs CRDT** over **Socket.IO** (`0.39 ms` median propagation latency) with `restoreEpoch` stale-snapshot gating, `2 MB` payload bounds, and immediate active-session permission revocation.
- Built a binary/UTF-8 safe **Redis RESP coordinator** supporting `SUBSCRIBE`/`PUBLISH` cross-instance sync, `SET NX PX` + Lua `EVAL` distributed locks, and atomic sliding-window rate limiting verified against `redis:7-alpine`.
- Hardened authentication & tenant isolation: closed client-profile Google OAuth bypass, failed-closed unverified SAML/OIDC assertions, enforced HMAC-SHA256 GitHub webhook verification, and added MongoDB `$`-operator sanitization.
- Enforced database-level invariants with partial unique indexes (at most 1 active sprint per project), atomic conditional task transitions, and `IXSCAN` query verification on `MongoDB 7`.
- Split Vite production chunks (`index` `899.98 kB` -> `624.14 kB`; `collabSocketProvider` `582.24 kB` -> `44.88 kB`) and benchmarked real MongoDB workloads up to `377.93 req/s` (`GET /api/projects`) and `238.43 req/s` (`POST /api/tasks`) with `0%` error rate.

## 3. 30+ Systems & Engineering Interview Questions & Answers

1. **Why use Yjs CRDT instead of Operational Transformation (OT) or last-write-wins?**
   Yjs guarantees Strong Eventual Consistency (SEC) without a central serialization bottleneck; concurrent inserts/deletes at different positions converge deterministically across disconnected clients.
2. **How do you prevent stale in-flight edits from corrupting a restored document version?**
   `activeDocRooms` maintains a monotonic `restoreEpoch`. Restoring a version increments `restoreEpoch` and broadcasts `docResetState`; any `docSyncUpdate` with `epoch < room.restoreEpoch` is rejected and triggers `docSyncInit` resync.
3. **Why did you separate `attachSocketIO` into `backend/src/socketServer.js`?**
   So production (`src/index.js`) and E2E tests (`e2e/fixtures/testEnvironment.js`) share the exact same JWT handshake, room ACLs, and CRDT handlers.
4. **How do you enforce immediate permission revocation for connected WebSocket users?**
   `revokeDocumentUserAccess` mutates or evicts the collaborator entry in `activeDocRooms` immediately on role change rather than waiting for socket disconnect.
5. **What bug did you find in your custom Redis RESP parser?**
   RESP bulk strings specify byte length (`$len`), not UTF-16 character length. String slicing corrupted multi-byte UTF-8 payloads; switching `commandBuffer` to `Buffer` fixed framing.
6. **Why does `RedisCoordinator` use a separate `subSocket` for `SUBSCRIBE`?**
   Once a Redis TCP connection enters Pub/Sub mode (`SUBSCRIBE`), it can only execute Pub/Sub commands, so `SET`/`EVAL`/`PUBLISH` must remain on the primary command socket.
7. **How does `releaseLock` avoid deleting another worker's lock after TTL expiry?**
   A Lua `EVAL` script atomically compares `redis.call('get', KEYS[1]) == ARGV[1]` before calling `del`.
8. **What bug occurred in sliding-window Redis rate limiting under high concurrency?**
   Using `Date.now()` as both score and ZSET member caused same-millisecond requests to overwrite the same member; appending a random suffix per request fixed `ZCARD` counting.
9. **How do you prevent two sprints in the same project from becoming active simultaneously?**
   A MongoDB partial unique index `{ projectId: 1 }` with `partialFilterExpression: { status: "active" }` enforces uniqueness atomically at the storage engine level.
10. **How do you prevent double-transition races on tasks?**
    Conditional `findOneAndUpdate({ _id, status: expectedStatus }, { $set: { status: nextStatus } })` ensures only one concurrent caller wins.
11. **Why is `GET /api/tasks/project/:id` slower at 305 tasks (`~20 req/s`) than `GET /api/projects` (`~377 req/s`)?**
    Returning all 305 documents unpaginated with multiple `.populate()` joins creates serialization and Mongoose hydration overhead; cursor/page limits are the next optimization.
12. **Why did you fail closed on SAML 2.0 and OIDC SSO in `enterpriseSsoService.js`?**
    Parsing base64 XML or JWT claims without XML-DSig X.509 or JWKS signature, issuer, audience, and replay verification allows trivial account takeover.
13. **What was the Google OAuth vulnerability in `googleAuthController.js`?**
    It accepted `req.body.profile.email` directly from the client, bypassing `verifyIdToken` and `userinfo` verification.
14. **What was the GitHub webhook bypass in `integrationService.js`?**
    `if (secret && signature)` skipped HMAC verification whenever `signature` was omitted or `secret` was unset.
15. **How do you mitigate NoSQL `$`-operator injection without breaking valid JSON?**
    `app.js` recursively strips keys starting with `$` plus `__proto__`, `constructor`, and `prototype` from `req.body` and `req.query`.
16. **How do you protect against malicious SVG uploads?**
    `fileRoutes.js` enforces an extension + MIME allowlist, a `25 MB` cap, and `isSafeSvg` post-upload inspection that deletes files containing `<script>` or event handlers.
17. **Why separate `VITE_SOCKET_URL` from `VITE_BACKEND_URL`?**
    Stateless serverless hosts like Vercel cannot maintain persistent Socket.IO rooms; `VITE_SOCKET_URL` lets the SPA target a stateful WebSocket host while keeping REST on Vercel.
18. **How does `CollabSocketProvider` handle WebSocket outages?**
    It emits explicit `connecting`/`connected`/`disconnected`/`unavailable` states via `onStatusChange` and requests `docSyncResync` on reconnect without faking live sync.
19. **How do you prevent OOM or memory leaks in `activeDocRooms`?**
    Updates are bounded to `2 MB`, and empty rooms clean up after `persistDocumentState` succeeds (`!room.dirty`).
20. **How do you verify MongoDB queries aren't doing full collection scans?**
    `realDbConcurrency.test.js` runs `.explain("executionStats")` and asserts `IXSCAN` in `winningPlan`.
21. **How did you reduce the Vite main bundle from `900 kB` to `624 kB`?**
    Configured `manualChunks` in `vite.config.js` to isolate `vendor-editor` (`@tiptap`), `vendor-collab` (`yjs`, `socket.io-client`), `vendor-react`, and `vendor-icons`.
22. **Why keep `node:test` instead of adding Jest?**
    Zero external test-runner dependencies, native ESM support, built-in `--experimental-test-coverage`, and fast execution (`0.37s` frontend, `<35s` backend).
23. **How do you ensure `seedDemo.mjs` never runs against production?**
    It checks `process.env.NODE_ENV === "production"` and aborts immediately before connecting.
24. **How do you handle graceful shutdown in `backend/src/index.js`?**
    `SIGTERM`/`SIGINT` stop schedulers, close Redis, close the HTTP server, close MongoDB, and set a `10s` `.unref()` safety timeout.
25. **What is the difference between `p50`, `p95`, and `p99` latency?**
    `p50` is the median user experience; `p95`/`p99` expose tail-latency spikes from GC pauses, lock contention, or DB saturation.
26. **Why did `POST /api/tasks` fail 100% during the first benchmark run?**
    `createTask` referenced `storyPoints` without destructuring it from `req.body`, throwing `ReferenceError: storyPoints is not defined` — caught immediately by real HTTP+MongoDB benchmarking.
27. **How does Klavo's audit log detect tampering?**
    `AuditEvent` computes a chained SHA-256 hash linking each event to `previousHash`.
28. **How do you prevent path traversal in local file downloads?**
    Storage keys are generated server-side and `path.basename` / sanitized paths prevent escaping `uploadDir`.
29. **What happens if Redis is unavailable at startup?**
    `RedisCoordinator` logs a warning and falls back to single-instance in-memory rate limiting rather than crashing the API, while multi-instance deployments require `REDIS_URL`.
30. **What are Klavo's current production limitations?**
    Enterprise SAML/OIDC requires an external IdP signature library before re-enabling; `GET /api/tasks/project/:id` needs pagination for large projects; `backend` prod dependencies still report 2 upstream critical advisories requiring major-version evaluation.
