# Klavo Performance Testing & Benchmarks

## 1. Benchmark Environment & Methodology
- **Script**: `backend/scripts/benchmarkRealSystem.mjs`
- **Raw Artifact**: `docs/benchmarks/real_system_benchmark.json`
- **Topology**: Local Docker (`Node.js v20.20.2`, `linux/arm64`, 8 vCPUs, 3916 MB container memory, `Express`, `Socket.IO 4.8.1`, `MongoDB 7` on Apple Silicon M1)
- **Warmup**: 10 unmeasured `GET /api/projects` requests prior to timed runs.
- **Concurrency Levels**: `1`, `10`, `25`, `50` concurrent clients.
- **Note**: These are local Docker measurements against MongoDB 7, not production Vercel/Atlas capacity claims.

## 2. Measured HTTP + MongoDB Results (0% Error Rate Across All Runs)

| Endpoint | Concurrency | Requests | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) |
|---|---|---|---|---|---|---|
| `GET /api/projects` | 1 | 50 | 173.45 | 5.56 | 8.29 | 11.24 |
| `GET /api/projects` | 10 | 50 | 290.32 | 33.16 | 49.60 | 62.68 |
| `GET /api/projects` | 25 | 100 | 323.24 | 68.21 | 175.72 | 221.04 |
| `GET /api/projects` | 50 | 200 | 377.93 | 89.96 | 412.88 | 431.52 |
| `POST /api/tasks` | 1 | 40 | 124.89 | 7.63 | 11.24 | 14.26 |
| `POST /api/tasks` | 10 | 40 | 189.74 | 47.57 | 64.47 | 65.66 |
| `POST /api/tasks` | 25 | 75 | 238.43 | 98.53 | 127.69 | 148.09 |
| `POST /api/tasks` | 50 | 150 | 218.62 | 195.50 | 343.81 | 359.23 |
| `GET /api/tasks/project/:id` (305 tasks) | 1 | 50 | 18.36 | 49.79 | 82.82 | 120.01 |
| `GET /api/tasks/project/:id` (305 tasks) | 10 | 50 | 19.58 | 512.06 | 673.92 | 855.18 |
| `GET /api/tasks/project/:id` (305 tasks) | 25 | 100 | 20.34 | 1195.18 | 1752.98 | 2198.97 |
| `GET /api/tasks/project/:id` (305 tasks) | 50 | 200 | 20.96 | 2093.99 | 3551.54 | 3979.53 |

## 3. End-to-End Socket.IO Yjs CRDT Propagation (30 Samples)
- **p50**: `0.39 ms`
- **p95**: `0.79 ms`
- **p99**: `2.20 ms`

## 4. Process Memory & Frontend Bundle Optimization
- **Backend Memory (post-benchmark)**: RSS `203.05 MB`, `heapUsed` `59.88 MB`, `heapTotal` `122.09 MB`.
- **Frontend Vite Code Splitting (`frontend/vite.config.js`)**:
  - `index` reduced from `899.98 kB` to `624.14 kB` (`163.87 kB` gzip).
  - `collabSocketProvider` reduced from `582.24 kB` to `44.88 kB` (`9.76 kB` gzip) by splitting `vendor-editor` (`427.01 kB`), `vendor-react` (`215.97 kB`), `vendor-collab` (`147.73 kB`), and `vendor-icons` (`53.57 kB`).
- **Identified Bottleneck**: `GET /api/tasks/project/:id` saturates at ~20 req/s when returning 305 populated tasks without pagination; paginating or slimming `.populate()` projections is the next recommended optimization.
