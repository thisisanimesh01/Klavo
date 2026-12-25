import "dotenv/config";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { User } from "../src/models/User.js";
import { Team } from "../src/models/Team.js";
import { Project } from "../src/models/Project.js";
import Task from "../src/models/Task.js";
import Sprint from "../src/models/Sprint.js";
import Document from "../src/models/Document.js";
import Comment from "../src/models/Comment.js";
import Notification from "../src/models/Notification.js";
import AutomationRule from "../src/models/AutomationRule.js";

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/klavo_local";

async function seed() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to seed demo data when NODE_ENV=production");
  }

  await mongoose.connect(MONGO_URI);
  console.log("Connected to MongoDB for synthetic demo seed:", MONGO_URI);

  const passwordHash = await bcrypt.hash("DemoPass123!", 10);

  const upsertUser = async (name, email) => {
    let user = await User.findOne({ email });
    if (!user) {
      user = await User.create({ name, email, password: passwordHash, googleUser: false });
    }
    return user;
  };

  const alice = await upsertUser("Alice Chen (Owner)", "alice@klavo.local");
  const bob = await upsertUser("Bob Rivera (Editor)", "bob@klavo.local");
  const charlie = await upsertUser("Charlie Outsider", "charlie@klavo.local");

  let team = await Team.findOne({ name: "Klavo Engineering Demo" });
  if (!team) {
    team = await Team.create({
      name: "Klavo Engineering Demo",
      description: "Synthetic demo workspace for local evaluation",
      owner: alice._id,
      members: [alice._id, bob._id],
      memberRoles: [
        { userId: alice._id, role: "owner" },
        { userId: bob._id, role: "member" },
      ],
    });
  }

  let project = await Project.findOne({ name: "Platform v2 Launch", teamId: team._id });
  if (!project) {
    project = await Project.create({
      name: "Platform v2 Launch",
      description: "Real-time collaboration & distributed systems rollout",
      teamId: team._id,
      createdBy: alice._id,
    });
  }

  let sprint = await Sprint.findOne({ name: "Sprint 1 — Real-Time Core", projectId: project._id });
  if (!sprint) {
    sprint = await Sprint.create({
      name: "Sprint 1 — Real-Time Core",
      goal: "Ship Yjs CRDT + Redis coordination",
      status: "active",
      projectId: project._id,
      teamId: team._id,
      createdBy: alice._id,
      startDate: new Date(),
      endDate: new Date(Date.now() + 14 * 24 * 3600 * 1000),
    });
  }

  const existingTasks = await Task.countDocuments({ projectId: project._id });
  if (existingTasks === 0) {
    const task1 = await Task.create({
      title: "Configure Redis Pub/Sub room sync",
      description: "Verify cross-instance document synchronization",
      status: "in-progress",
      priority: "high",
      projectId: project._id,
      teamId: team._id,
      sprintId: sprint._id,
      createdBy: alice._id,
      assignees: [alice._id, bob._id],
    });

    await Task.create({
      title: "Run multi-user Playwright CRDT tests",
      status: "todo",
      priority: "medium",
      projectId: project._id,
      teamId: team._id,
      sprintId: sprint._id,
      createdBy: bob._id,
      assignees: [bob._id],
    });

    await Comment.create({
      taskId: task1._id,
      userId: bob._id,
      content: "Redis RESP binary framing verified in Docker.",
    });

    await Notification.create({
      userId: bob._id,
      title: "Assigned to Sprint 1 task",
      message: "Alice assigned you to Configure Redis Pub/Sub room sync",
      type: "task_assigned",
    });

    await AutomationRule.create({
      name: "Notify on Urgent Task",
      projectId: project._id,
      teamId: team._id,
      createdBy: alice._id,
      trigger: "task.updated",
      conditions: [{ field: "priority", operator: "equals", value: "urgent" }],
      actions: [{ type: "notify", config: { message: "Urgent task escalated" } }],
      isActive: true,
    });
  }

  const existingDoc = await Document.findOne({ projectId: project._id, title: "Architecture Spec" });
  if (!existingDoc) {
    await Document.create({
      title: "Architecture Spec",
      content: "<p>Welcome to the Klavo real-time collaborative spec.</p>",
      projectId: project._id,
      teamId: team._id,
      createdBy: alice._id,
    });
  }

  console.log("Synthetic demo seed complete:");
  console.log("  Owner:    alice@klavo.local / DemoPass123!");
  console.log("  Editor:   bob@klavo.local / DemoPass123!");
  console.log("  Outsider: charlie@klavo.local / DemoPass123!");
  await mongoose.disconnect();
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
