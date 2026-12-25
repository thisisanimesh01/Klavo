import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import mongoose from "mongoose";
import { io as ioc } from "socket.io-client";
import * as Y from "yjs";
import { createApp } from "../src/app.js";
import { attachSocketIO } from "../src/socketServer.js";
import { activeDocRooms, persistDocumentState } from "../src/sockets/documents.js";
import Document from "../src/models/Document.js";

const MONGO_URI = process.env.MONGO_URI;
const REDIS_URL = process.env.REDIS_URL;
const RUN_REAL_INFRA = process.env.KLAVO_RUN_REAL_INFRA === "true";

function connectClient(baseUrl, token) {
  return new Promise((resolve, reject) => {
    const client = ioc(baseUrl, {
      auth: { token },
      transports: ["websocket"],
      forceNew: true,
    });
    client.on("connect", () => resolve(client));
    client.on("connect_error", reject);
  });
}

function waitForEvent(socket, eventName, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${eventName}`)), timeoutMs);
    socket.once(eventName, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function spawnBackendProcess(port, mongoUri, redisUrl, jwtSecret) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["src/index.js"], {
      cwd: path.resolve(process.cwd(), "backend"),
      env: {
        ...process.env,
        NODE_ENV: "development",
        PORT: String(port),
        MONGO_URI: mongoUri,
        REDIS_URL: redisUrl,
        JWT_SECRET: jwtSecret,
        BACKUP_SCHEDULE_ENABLED: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderrBuf = "";
    let settled = false;
    child.stderr.on("data", (c) => {
      stderrBuf += c.toString("utf8");
    });

    const deadline = Date.now() + 15000;
    const poll = async () => {
      if (settled) return;
      if (Date.now() > deadline) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Backend process on port ${port} timed out. stderr: ${stderrBuf}`));
        return;
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health/live`);
        if (res.ok) {
          settled = true;
          resolve(child);
          return;
        }
      } catch {
        // retry
      }
      setTimeout(poll, 150);
    };

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Backend process on port ${port} exited early (${code}): ${stderrBuf}`));
      }
    });

    setTimeout(poll, 200);
  });
}

test("REST-REVOCATION-01 & CRDT-DURABILITY-01: REST permission revocation, concurrent persist race, stale snapshot guard, and invalid epoch rejection", async (t) => {
  if (!RUN_REAL_INFRA || !MONGO_URI) {
    t.skip("KLAVO_RUN_REAL_INFRA=true and MONGO_URI required");
    return;
  }

  process.env.JWT_SECRET = process.env.JWT_SECRET || "klavo-rest-revocation-test-secret-32";
  await mongoose.connect(MONGO_URI);

  const app = createApp();
  const server = http.createServer(app);
  const io = attachSocketIO(server, app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const register = async (name, email) => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email, password: "Password123!" }),
    });
    assert.equal(res.status, 201);
    return res.json();
  };

  let ownerSock;
  let editorSock;

  try {
    const owner = await register("Owner", `rev_owner_${suffix}@klavo.test`);
    const editor = await register("Editor", `rev_editor_${suffix}@klavo.test`);

    const teamRes = await fetch(`${baseUrl}/api/teams`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ name: `RevTeam ${suffix}` }),
    });
    const team = await teamRes.json();

    await fetch(`${baseUrl}/api/teams/add-member`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ teamId: team._id, email: editor.user.email, role: "member" }),
    });

    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ name: `RevProj ${suffix}`, teamId: team._id }),
    });
    const project = await projRes.json();

    const docRes = await fetch(`${baseUrl}/api/documents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ title: `RevDoc ${suffix}`, projectId: project._id, content: "" }),
    });
    const doc = await docRes.json();
    const documentId = doc._id;

    ownerSock = await connectClient(baseUrl, owner.token);
    editorSock = await connectClient(baseUrl, editor.token);

    const ownerInitP = waitForEvent(ownerSock, "docSyncInit");
    ownerSock.emit("joinDocumentCollab", { documentId });
    const ownerInit = await ownerInitP;

    const editorInitP = waitForEvent(editorSock, "docSyncInit");
    editorSock.emit("joinDocumentCollab", { documentId });
    const editorInit = await editorInitP;

    // 1. Invalid/missing epoch must be rejected consistently
    const badEpochErrP = waitForEvent(editorSock, "collabError");
    const ydoc = new Y.Doc();
    ydoc.getText("content").insert(0, "initial");
    const initialUpdate = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
    editorSock.emit("docSyncUpdate", { documentId, update: initialUpdate }); // missing epoch
    const badEpochErr = await badEpochErrP;
    assert.match(badEpochErr.message, /Invalid or missing restoreEpoch/);

    // 2. Concurrent edit during outstanding persistDocumentState must NOT be lost
    const room = activeDocRooms.get(documentId);
    Y.applyUpdate(room.doc, Buffer.from(initialUpdate, "base64"));
    room.version += 1;
    room.dirty = true;

    const p1 = persistDocumentState(documentId);
    // Mutate room.doc mid-flight while p1 is running
    const ydoc2 = new Y.Doc();
    Y.applyUpdate(ydoc2, Y.encodeStateAsUpdate(room.doc));
    ydoc2.getText("content").insert(0, "midflight-");
    Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(ydoc2));
    room.version += 1;
    room.dirty = true;
    const p2 = persistDocumentState(documentId);
    await Promise.all([p1, p2]);

    const savedDoc = await Document.findById(documentId);
    const verifyDoc = new Y.Doc();
    Y.applyUpdate(verifyDoc, Buffer.from(savedDoc.yjsUpdate, "base64"));
    assert.ok(verifyDoc.getText("content").toString().includes("midflight-"));
    assert.equal(room.dirty, false);

    // 3. Downgrade editor to viewer via actual REST endpoint POST /api/documents/:id/share
    const permUpdatedP = waitForEvent(editorSock, "collabPermissionUpdated");
    const shareRes = await fetch(`${baseUrl}/api/documents/${documentId}/share`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ userId: editor.user._id, role: "viewer" }),
    });
    assert.equal(shareRes.status, 200);
    const permUpdated = await permUpdatedP;
    assert.equal(permUpdated.role, "viewer");

    // Viewer socket can no longer submit docSyncUpdate
    const viewOnlyErrP = waitForEvent(editorSock, "collabError");
    editorSock.emit("docSyncUpdate", { documentId, update: initialUpdate, epoch: editorInit.epoch });
    const viewOnlyErr = await viewOnlyErrP;
    assert.match(viewOnlyErr.message, /view-only/);

    // 4. Remove editor from team via actual REST endpoint DELETE /api/teams/:teamId/members/:memberId
    const revokedErrP = waitForEvent(editorSock, "collabError");
    const removeRes = await fetch(`${baseUrl}/api/teams/${team._id}/members/${editor.user._id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${owner.token}` },
    });
    assert.equal(removeRes.status, 200);
    const revokedErr = await revokedErrP;
    assert.match(revokedErr.message, /revoked/);

    // Removed user must NOT receive subsequent updates from owner
    let receivedAfterRemoval = false;
    editorSock.once("docSyncUpdate", () => {
      receivedAfterRemoval = true;
    });
    ydoc.getText("content").insert(0, "secret-after-removal-");
    ownerSock.emit("docSyncUpdate", {
      documentId,
      update: Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64"),
      epoch: ownerInit.epoch,
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(receivedAfterRemoval, false, "Removed member must not receive protected docSyncUpdate");
  } finally {
    ownerSock?.disconnect();
    editorSock?.disconnect();
    io.close();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }
});

test("DISTRIBUTED-COLLAB-01: Two independent Klavo backend processes sync CRDT and revoke access via Redis + MongoDB", async (t) => {
  if (!RUN_REAL_INFRA || !MONGO_URI || !REDIS_URL) {
    t.skip("KLAVO_RUN_REAL_INFRA=true, MONGO_URI, and REDIS_URL required");
    return;
  }

  const jwtSecret = "klavo-distributed-test-jwt-secret-32chars";
  const port1 = 5151;
  const port2 = 5152;
  const url1 = `http://127.0.0.1:${port1}`;
  const url2 = `http://127.0.0.1:${port2}`;

  const proc1 = await spawnBackendProcess(port1, MONGO_URI, REDIS_URL, jwtSecret);
  const proc2 = await spawnBackendProcess(port2, MONGO_URI, REDIS_URL, jwtSecret);

  let sockA;
  let sockB;

  try {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const reg = async (baseUrl, name, email) => {
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, password: "Password123!" }),
      });
      assert.equal(res.status, 201);
      return res.json();
    };

    const userA = await reg(url1, "DistUserA", `dist_a_${suffix}@klavo.test`);
    const userB = await reg(url2, "DistUserB", `dist_b_${suffix}@klavo.test`);

    const teamRes = await fetch(`${url1}/api/teams`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ name: `DistTeam ${suffix}` }),
    });
    const team = await teamRes.json();

    await fetch(`${url1}/api/teams/add-member`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ teamId: team._id, email: userB.user.email, role: "member" }),
    });

    const projRes = await fetch(`${url1}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ name: `DistProj ${suffix}`, teamId: team._id }),
    });
    const project = await projRes.json();

    const docRes = await fetch(`${url1}/api/documents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ title: `DistDoc ${suffix}`, projectId: project._id, content: "" }),
    });
    const doc = await docRes.json();

    // User A connects to Backend 1, User B connects to Backend 2
    sockA = await connectClient(url1, userA.token);
    sockB = await connectClient(url2, userB.token);

    const initAP = waitForEvent(sockA, "docSyncInit");
    sockA.emit("joinDocumentCollab", { documentId: doc._id });
    const initA = await initAP;

    const initBP = waitForEvent(sockB, "docSyncInit");
    sockB.emit("joinDocumentCollab", { documentId: doc._id });
    await initBP;

    // User A edits on Backend 1 -> User B receives via Redis Pub/Sub on Backend 2
    const ydocA = new Y.Doc();
    ydocA.getText("content").insert(0, "Cross-Pod CRDT Sync!");
    const updatePromise = waitForEvent(sockB, "docSyncUpdate");
    sockA.emit("docSyncUpdate", {
      documentId: doc._id,
      update: Buffer.from(Y.encodeStateAsUpdate(ydocA)).toString("base64"),
      epoch: initA.epoch,
    });
    const remoteUpdate = await updatePromise;
    const ydocB = new Y.Doc();
    Y.applyUpdate(ydocB, Buffer.from(remoteUpdate.update, "base64"));
    assert.equal(ydocB.getText("content").toString(), "Cross-Pod CRDT Sync!");

    // Remove User B via REST on Backend 1 -> Backend 2 immediately revokes User B's socket via Redis
    const revokedP = waitForEvent(sockB, "collabError");
    const delRes = await fetch(`${url1}/api/teams/${team._id}/members/${userB.user._id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    assert.equal(delRes.status, 200);
    const revoked = await revokedP;
    assert.match(revoked.message, /revoked/);
  } finally {
    sockA?.disconnect();
    sockB?.disconnect();
    proc1.kill("SIGTERM");
    proc2.kill("SIGTERM");
  }
});
