import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import mongoose from "mongoose";
import { io as ioc } from "socket.io-client";
import * as Y from "yjs";
import { createApp } from "../src/app.js";
import { attachSocketIO } from "../src/socketServer.js";
import { activeDocRooms, revokeDocumentUserAccess, persistDocumentState } from "../src/sockets/documents.js";

const MONGO_URI = process.env.MONGO_URI;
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

function waitForEvent(socket, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${eventName}`)), timeoutMs);
    socket.once(eventName, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

test("REAL-COLLAB-01: Real MongoDB + Socket.IO + Yjs CRDT + Outsider Rejection + Revocation", async (t) => {
  if (!RUN_REAL_INFRA || !MONGO_URI) {
    t.skip("KLAVO_RUN_REAL_INFRA=true and MONGO_URI required — skipping when offline");
    return;
  }

  process.env.JWT_SECRET = process.env.JWT_SECRET || "klavo-real-collab-test-secret";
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
  let outsiderSock;

  try {
    const owner = await register("Owner", `owner_${suffix}@klavo.test`);
    const editor = await register("Editor", `editor_${suffix}@klavo.test`);
    const outsider = await register("Outsider", `outsider_${suffix}@klavo.test`);

    // Create Team
    const teamRes = await fetch(`${baseUrl}/api/teams`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify({ name: `Team ${suffix}` }),
    });
    assert.equal(teamRes.status, 201);
    const team = await teamRes.json();

    // Add Editor to Team
    const addMemberRes = await fetch(`${baseUrl}/api/teams/add-member`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify({ teamId: team._id, email: editor.user.email, role: "member" }),
    });
    assert.ok(addMemberRes.ok);

    // Create Project
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify({ name: `Project ${suffix}`, teamId: team._id }),
    });
    assert.equal(projRes.status, 201);
    const project = await projRes.json();

    // Create Document
    const docRes = await fetch(`${baseUrl}/api/documents`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.token}`,
      },
      body: JSON.stringify({ title: `Spec ${suffix}`, projectId: project._id, content: "" }),
    });
    assert.equal(docRes.status, 201);
    const doc = await docRes.json();
    const documentId = doc._id;

    // Connect 3 authenticated Socket.IO clients
    ownerSock = await connectClient(baseUrl, owner.token);
    editorSock = await connectClient(baseUrl, editor.token);
    outsiderSock = await connectClient(baseUrl, outsider.token);

    // 1. Unauthorized outsider cannot join team, project, or document collab room
    const outsiderTeamErr = waitForEvent(outsiderSock, "error");
    outsiderSock.emit("joinTeam", { teamId: team._id });
    const teamErrPayload = await outsiderTeamErr;
    assert.match(teamErrPayload.message, /Unauthorized/);

    const outsiderDocErr = waitForEvent(outsiderSock, "collabError");
    outsiderSock.emit("joinDocumentCollab", { documentId });
    const docErrPayload = await outsiderDocErr;
    assert.match(docErrPayload.message, /Unauthorized/);

    // 2. Owner and Editor join document room
    const ownerInitP = waitForEvent(ownerSock, "docSyncInit");
    ownerSock.emit("joinDocumentCollab", { documentId });
    const ownerInit = await ownerInitP;
    assert.equal(ownerInit.documentId, documentId);

    const editorInitP = waitForEvent(editorSock, "docSyncInit");
    editorSock.emit("joinDocumentCollab", { documentId });
    const editorInit = await editorInitP;
    assert.equal(editorInit.documentId, documentId);

    // 3. Simultaneous Yjs CRDT edits converge
    const ydocOwner = new Y.Doc();
    const ydocEditor = new Y.Doc();
    Y.applyUpdate(ydocOwner, Uint8Array.from(Buffer.from(ownerInit.update, "base64")));
    Y.applyUpdate(ydocEditor, Uint8Array.from(Buffer.from(editorInit.update, "base64")));

    const editorGotUpdate = waitForEvent(editorSock, "docSyncUpdate");
    const ownerGotUpdate = waitForEvent(ownerSock, "docSyncUpdate");

    ydocOwner.getText("content").insert(0, "Hello ");
    const uOwner = Buffer.from(Y.encodeStateAsUpdate(ydocOwner)).toString("base64");
    ownerSock.emit("docSyncUpdate", { documentId, update: uOwner, epoch: ownerInit.epoch });

    ydocEditor.getText("content").insert(0, "Klavo!");
    const uEditor = Buffer.from(Y.encodeStateAsUpdate(ydocEditor)).toString("base64");
    editorSock.emit("docSyncUpdate", { documentId, update: uEditor, epoch: editorInit.epoch });

    const [fromOwner, fromEditor] = await Promise.all([editorGotUpdate, ownerGotUpdate]);
    Y.applyUpdate(ydocEditor, Uint8Array.from(Buffer.from(fromOwner.update, "base64")));
    Y.applyUpdate(ydocOwner, Uint8Array.from(Buffer.from(fromEditor.update, "base64")));

    assert.equal(ydocOwner.getText("content").toString(), ydocEditor.getText("content").toString());
    assert.ok(ydocOwner.getText("content").toString().includes("Hello "));
    assert.ok(ydocOwner.getText("content").toString().includes("Klavo!"));

    // 4. Stale epoch update is rejected and triggers resync
    const room = activeDocRooms.get(documentId);
    room.restoreEpoch = 5;
    const resyncP = waitForEvent(editorSock, "docSyncInit");
    editorSock.emit("docSyncUpdate", { documentId, update: uEditor, epoch: 1 });
    const resync = await resyncP;
    assert.equal(resync.epoch, 5);

    // 5. Revoking editor permission immediately blocks subsequent docSyncUpdate
    revokeDocumentUserAccess(documentId, editor.user._id, false, true);
    const revokedErrP = waitForEvent(editorSock, "collabError");
    editorSock.emit("docSyncUpdate", { documentId, update: uEditor, epoch: 5 });
    const revokedErr = await revokedErrP;
    assert.match(revokedErr.message, /view-only/);

    // 6. Persist to MongoDB and verify durability
    const persisted = await persistDocumentState(documentId);
    assert.equal(persisted, true);
  } finally {
    ownerSock?.disconnect();
    editorSock?.disconnect();
    outsiderSock?.disconnect();
    io.close();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }
});
