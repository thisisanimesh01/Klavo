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
| `GET /api/projects` | 1 | 50 | 107.66 | 7.10 | 13.47 | 101.64 |
| `GET /api/projects` | 10 | 50 | 264.25 | 35.15 | 53.18 | 67.48 |
| `GET /api/projects` | 25 | 100 | 272.34 | 78.44 | 213.66 | 267.74 |
| `GET /api/projects` | 50 | 200 | 312.48 | 112.10 | 492.83 | 517.97 |
| `POST /api/tasks` | 1 | 40 | 114.98 | 7.71 | 14.59 | 20.18 |
| `POST /api/tasks` | 10 | 40 | 166.38 | 53.44 | 77.23 | 80.02 |
| `POST /api/tasks` | 25 | 75 | 189.48 | 119.31 | 155.53 | 177.68 |
| `POST /api/tasks` | 50 | 150 | 197.23 | 245.51 | 319.76 | 368.70 |
| `GET /api/tasks/project/:id` (305 tasks, optimized) | 1 | 50 | 47.19 | 18.91 | 33.22 | 50.99 |
| `GET /api/tasks/project/:id` (305 tasks, optimized) | 10 | 50 | 56.39 | 173.59 | 206.46 | 211.07 |
| `GET /api/tasks/project/:id` (305 tasks, optimized) | 25 | 100 | 58.26 | 382.00 | 814.57 | 834.02 |
| `GET /api/tasks/project/:id` (305 tasks, optimized) | 50 | 200 | 51.48 | 913.81 | 1438.91 | 1639.89 |
| `GET /api/tasks/project/:id?page=1&limit=50` | 1 | 50 | 116.03 | 7.81 | 14.30 | 18.07 |
| `GET /api/tasks/project/:id?page=1&limit=50` | 10 | 50 | 163.01 | 52.63 | 102.90 | 141.15 |
| `GET /api/tasks/project/:id?page=1&limit=50` | 25 | 100 | 168.81 | 141.75 | 182.99 | 190.83 |
| `GET /api/tasks/project/:id?page=1&limit=50` | 50 | 200 | 114.59 | 412.97 | 717.76 | 1008.10 |

## 3. Before vs After Optimization (`GET /api/tasks/project/:id`, 305 Tasks)
- **Before** (full Mongoose hydration + `$O(N^2)$` subtask filter): `18.36–20.96 req/s` (`p50: 49.79 ms` at `c=1`, `2093.99 ms` at `c=50`).
- **After** (`.lean()`, `-statusHistory` projection, `$O(N)` `Map` subtask aggregation): `47.19–58.26 req/s` (**2.5–2.9x** throughput, `p50: 18.91 ms` at `c=1`, `913.81 ms` at `c=50`).
- **After + Backward-Compatible Pagination (`?page=1&limit=50`)**: `114.59–168.81 req/s` (**5.5–8.3x** throughput, `p50: 7.81 ms` at `c=1`, `412.97 ms` at `c=50`).

## 4. End-to-End Socket.IO Yjs CRDT Propagation (30 Samples)
- **p50**: `0.68 ms`
- **p95**: `1.09 ms`
- **p99**: `4.35 ms`

## 5. Process Memory & Frontend Bundle Optimization
- **Backend Memory (post-benchmark)**: RSS `194.02 MB`, `heapUsed` `67.88 MB`, `heapTotal` `104.59 MB`.
- **Frontend Vite Code Splitting (`frontend/vite.config.js`)**:
  - `index` reduced from `899.98 kB` to `624.14 kB` (`163.87 kB` gzip).
  - `collabSocketProvider` reduced from `582.24 kB` to `44.88 kB` (`9.76 kB` gzip) by splitting `vendor-editor` (`427.01 kB`), `vendor-react` (`215.97 kB`), `vendor-collab` (`147.73 kB`), and `vendor-icons` (`53.57 kB`).
