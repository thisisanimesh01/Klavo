import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Sprint from "../src/models/Sprint.js";
import Task from "../src/models/Task.js";

const MONGO_URI = process.env.MONGO_URI;
const RUN_REAL_INFRA = process.env.KLAVO_RUN_REAL_INFRA === "true";

test("REAL-DB-01: Concurrent sprint activation, atomic task transition, and IXSCAN explain plans", async (t) => {
  if (!RUN_REAL_INFRA || !MONGO_URI) {
    t.skip("KLAVO_RUN_REAL_INFRA=true and MONGO_URI required — skipping when offline");
    return;
  }

  await mongoose.connect(MONGO_URI);

  try {
    await Sprint.syncIndexes();
    await Task.syncIndexes();

    const projectId = new mongoose.Types.ObjectId();
    const teamId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();

    // 1. Concurrent active sprint creation must allow at most ONE active sprint per project
    const results = await Promise.allSettled([
      Sprint.create({ name: "Sprint A", status: "active", projectId, teamId, createdBy: userId }),
      Sprint.create({ name: "Sprint B", status: "active", projectId, teamId, createdBy: userId }),
      Sprint.create({ name: "Sprint C", status: "active", projectId, teamId, createdBy: userId }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "Exactly one active sprint should succeed");
    assert.equal(rejected.length, 2, "Competing active sprints must fail unique partial index");

    // 2. Atomic conditional task transition prevents double-transition race
    const task = await Task.create({
      title: "Atomic Transition Task",
      status: "todo",
      projectId,
      teamId,
      createdBy: userId,
    });

    const [t1, t2] = await Promise.all([
      Task.findOneAndUpdate(
        { _id: task._id, status: "todo" },
        { $set: { status: "in-progress" } },
        { new: true }
      ),
      Task.findOneAndUpdate(
        { _id: task._id, status: "todo" },
        { $set: { status: "in-progress" } },
        { new: true }
      ),
    ]);

    const winners = [t1, t2].filter(Boolean);
    assert.equal(winners.length, 1, "Only one concurrent caller should win conditional transition");

    // 3. Query explain plan verification (IXSCAN on projectId + status)
    const explain = await Task.find({ projectId, status: "in-progress" }).explain("executionStats");
    const stageStr = JSON.stringify(explain.queryPlanner?.winningPlan || {});
    assert.match(stageStr, /IXSCAN/, "High-volume task query must use an index scan (IXSCAN)");

    await Sprint.deleteMany({ projectId });
    await Task.deleteMany({ projectId });
  } finally {
    await mongoose.disconnect();
  }
});
