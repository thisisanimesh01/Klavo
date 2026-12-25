import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import mongoose from "mongoose";
import { io as ioc } from "socket.io-client";
import * as Y from "yjs";
import { createApp } from "../src/app.js";
import { attachSocketIO } from "../src/socketServer.js";

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/klavo_bench";
const CONCURRENCY_LEVELS = [1, 10, 25, 50];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

async function runConcurrentRequests(concurrency, totalRequests, fn) {
  const latencies = [];
  let errors = 0;
  let nextIdx = 0;
  const startAll = performance.now();

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalRequests) break;
      const t0 = performance.now();
      try {
        await fn(idx);
        latencies.push(performance.now() - t0);
      } catch {
        errors++;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - startAll) / 1000;
  latencies.sort((a, b) => a - b);

  return {
    concurrency,
    requests: totalRequests,
    errors,
    errorRate: Number(((errors / totalRequests) * 100).toFixed(2)),
    throughputRps: Number((totalRequests / elapsedSec).toFixed(2)),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
  };
}

async function main() {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "klavo-benchmark-secret";
  await mongoose.connect(MONGO_URI);

  const app = createApp();
  const server = http.createServer(app);
  const io = attachSocketIO(server, app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Bench User",
      email: `bench_${suffix}@klavo.test`,
      password: "Password123!",
    }),
  });
  const { token } = await regRes.json();
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

  const teamRes = await fetch(`${baseUrl}/api/teams`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Bench Team ${suffix}` }),
  });
  const team = await teamRes.json();

  const projRes = await fetch(`${baseUrl}/api/projects`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Bench Project ${suffix}`, teamId: team._id }),
  });
  const project = await projRes.json();

  const docRes = await fetch(`${baseUrl}/api/documents`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: `Bench Doc ${suffix}`, projectId: project._id, content: "" }),
  });
  const doc = await docRes.json();

  // Warmup
  for (let i = 0; i < 10; i++) {
    await fetch(`${baseUrl}/api/projects`, { headers });
  }

  const endpoints = {};

  // 1. Project listing
  endpoints.listProjects = [];
  for (const c of CONCURRENCY_LEVELS) {
    endpoints.listProjects.push(
      await runConcurrentRequests(c, Math.max(50, c * 4), async () => {
        const res = await fetch(`${baseUrl}/api/projects`, { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
    );
  }

  // 2. Task creation (real MongoDB writes)
  endpoints.createTask = [];
  for (const c of CONCURRENCY_LEVELS) {
    endpoints.createTask.push(
      await runConcurrentRequests(c, Math.max(40, c * 3), async (idx) => {
        const res = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            title: `Bench Task ${c}-${idx}`,
            projectId: project._id,
            status: "todo",
            priority: "medium",
          }),
        });
        if (!res.ok) {
          const text = await res.text();
          if (idx === 0) console.error(`createTask failed (c=${c}): ${res.status} ${text}`);
          throw new Error(`HTTP ${res.status}`);
        }
      })
    );
  }

  // 3. Task retrieval / Kanban board load (unpaginated optimized + paginated)
  endpoints.getProjectTasks = [];
  for (const c of CONCURRENCY_LEVELS) {
    endpoints.getProjectTasks.push(
      await runConcurrentRequests(c, Math.max(50, c * 4), async () => {
        const res = await fetch(`${baseUrl}/api/tasks/project/${project._id}`, { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
    );
  }

  endpoints.getProjectTasksPaginated = [];
  for (const c of CONCURRENCY_LEVELS) {
    endpoints.getProjectTasksPaginated.push(
      await runConcurrentRequests(c, Math.max(50, c * 4), async () => {
        const res = await fetch(`${baseUrl}/api/tasks/project/${project._id}?page=1&limit=50`, { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
    );
  }

  // 4. End-to-end Socket.IO CRDT propagation latency
  const connectSock = () =>
    new Promise((resolve, reject) => {
      const s = ioc(baseUrl, { auth: { token }, transports: ["websocket"], forceNew: true });
      s.on("connect", () => resolve(s));
      s.on("connect_error", reject);
    });

  const s1 = await connectSock();
  const s2 = await connectSock();
  await new Promise((resolve) => {
    let inits = 0;
    const onInit = () => {
      inits++;
      if (inits === 2) resolve();
    };
    s1.once("docSyncInit", onInit);
    s2.once("docSyncInit", onInit);
    s1.emit("joinDocumentCollab", { documentId: doc._id });
    s2.emit("joinDocumentCollab", { documentId: doc._id });
  });

  const crdtLatencies = [];
  const ydoc = new Y.Doc();
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    const waitP = new Promise((resolve) => s2.once("docSyncUpdate", resolve));
    ydoc.getText("content").insert(0, `x${i}`);
    const update = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
    s1.emit("docSyncUpdate", { documentId: doc._id, update, epoch: 1 });
    await waitP;
    crdtLatencies.push(performance.now() - t0);
  }
  crdtLatencies.sort((a, b) => a - b);

  s1.disconnect();
  s2.disconnect();

  const mem = process.memoryUsage();
  let gitSha = process.env.GIT_SHA || "unknown";
  if (gitSha === "unknown") {
    try {
      gitSha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    } catch {
      // ignore if git not present in container
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    gitSha,
    environment: {
      nodeVersion: process.version,
      platform: os.platform(),
      arch: os.arch(),
      cpus: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      topology: "Local Docker (Node.js + Express + Socket.IO + MongoDB 7)",
    },
    memoryMb: {
      rss: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      heapTotal: Number((mem.heapTotal / (1024 * 1024)).toFixed(2)),
    },
    endpoints,
    crdtPropagation: {
      samples: crdtLatencies.length,
      p50Ms: percentile(crdtLatencies, 50),
      p95Ms: percentile(crdtLatencies, 95),
      p99Ms: percentile(crdtLatencies, 99),
    },
  };

  const outPath = path.resolve(process.cwd(), "../docs/benchmarks/real_system_benchmark.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  io.close();
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
