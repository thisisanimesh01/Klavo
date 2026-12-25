# Klavo Placement & Production Readiness Roadmap

1. **Hygiene & Baseline (`KLAVO-PLACEMENT-01`)**: Untrack `node_modules/`, `.DS_Store`, `FETCH_HEAD`, build/report artifacts; verify `npm ci` across root, backend, and frontend; run `npm audit`.
2. **Functionality & Security (`KLAVO-PLACEMENT-02`, `07`, `08`)**: Audit all routes/buttons/forms, JWT/cookies/SAML/OIDC/IDOR/XSS/uploads, and MongoDB indexes/atomic updates/concurrency.
3. **Real-Time & Distributed (`KLAVO-PLACEMENT-03`, `04`, `05`, `06`, `09`)**: Fix E2E Socket.IO + MongoDB fixture, dual-browser Playwright Yjs CRDT editing, 2-instance Redis Pub/Sub & lock tests, `VITE_SOCKET_URL` separation, and worker separation.
4. **Performance, UI/A11y & Observability (`KLAVO-PLACEMENT-10`..`15`)**: Measure real HTTP/MongoDB/Socket p50/p95/p99 benchmarks, optimize bundle/queries, capture desktop/mobile screenshots, and verify backup/restore & correlation IDs.
5. **Coverage, CI, Docs & Audit (`KLAVO-PLACEMENT-16`..`19`)**: Measure backend/frontend coverage, expand CI, reconcile all documentation, and publish PR.
