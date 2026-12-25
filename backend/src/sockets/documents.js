import * as Y from "yjs";
import Document from "../models/Document.js";
import { checkProjectAccess } from "../utils/authHelpers.js";
import { resolveDocumentAccess } from "../utils/documentPermissions.js";
import { redisCoordinator } from "../utils/redisCoordinator.js";

// Active document room state in memory:
// Map<documentId, {
//   doc: Y.Doc,
//   projectId: string,
//   teamId: string,
//   connectedSockets: Set<string>, // socket.id
//   collaborators: Map<string, { socketId, userId, name, email, avatar, color, role, canEdit, cursor, selection, lastActive }>,
//   debounceTimer: NodeJS.Timeout | null,
//   dirty: boolean,
//   restoreEpoch: number, // Epoch/generation counter to reject pre-restore in-flight updates
// }>
export const activeDocRooms = new Map();

const MAX_YJS_UPDATE_BYTES = 2 * 1024 * 1024; // 2 MB bounded CRDT payload
const POD_ID = `${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
let sharedIoRef = null;
let localSeqCounter = 0;

function nextMonotonicSeq(minSeq = 0) {
  localSeqCounter = (localSeqCounter + 1) % 1000;
  const candidate = Date.now() * 1000 + localSeqCounter;
  return candidate > minSeq ? candidate : minSeq + 1;
}

// Global pub/sub sync listener for cross-pod document editing
if (redisCoordinator && typeof redisCoordinator.on === "function") {
  redisCoordinator.on("docSyncUpdate", ({ documentId, update, epoch, senderSocketId, senderPodId }) => {
    if (senderPodId && senderPodId === POD_ID) return;
    const room = activeDocRooms.get(documentId);
    if (!room) return;
    if (epoch !== undefined && epoch !== null && epoch < (room.restoreEpoch || 1)) return;
    try {
      const updateBuffer = Buffer.from(update, "base64");
      if (updateBuffer.byteLength > MAX_YJS_UPDATE_BYTES) return;
      Y.applyUpdate(room.doc, new Uint8Array(updateBuffer));
      room.version = (room.version || 0) + 1;
      room.dirty = true;
      if (sharedIoRef) {
        sharedIoRef.to(`doc_collab_${documentId}`).emit("docSyncUpdate", {
          documentId,
          update,
          epoch: room.restoreEpoch || 1,
          senderSocketId,
        });
      }
    } catch (e) {
      // Ignored
    }
  });

  redisCoordinator.on("docAccessRevoked", ({ type, documentId, teamId, userId, senderPodId }) => {
    if (senderPodId && senderPodId === POD_ID) return;
    if (type === "workspace" && teamId && userId) {
      revokeWorkspaceUserAccess(teamId, userId, { broadcast: false }).catch(() => {});
    } else if (documentId) {
      refreshDocumentCollaboratorAccess(documentId, userId, { broadcast: false }).catch(() => {});
    }
  });
}

/**
 * Revokes or updates an active collaborator's edit permissions across open rooms.
 * Prevents stale cached permissions from allowing edits after access is revoked.
 */
export const revokeDocumentUserAccess = (documentId, userId, canEdit = false, hasReadAccess = false) => {
  const room = activeDocRooms.get(documentId?.toString());
  if (!room) return;
  const targetUserId = userId?.toString();
  for (const [socketId, collab] of room.collaborators.entries()) {
    if (collab.userId === targetUserId) {
      if (!hasReadAccess) {
        room.connectedSockets.delete(socketId);
        room.collaborators.delete(socketId);
        if (sharedIoRef) {
          const sock = sharedIoRef.sockets?.sockets?.get(socketId);
          if (sock) {
            sock.emit("collabError", { message: "Your access to this document has been revoked" });
            sock.leave(`doc_collab_${documentId}`);
          }
        }
      } else {
        collab.canEdit = Boolean(canEdit);
        collab.role = canEdit ? "editor" : "viewer";
        if (sharedIoRef) {
          const sock = sharedIoRef.sockets?.sockets?.get(socketId);
          if (sock) {
            sock.emit("collabPermissionUpdated", {
              documentId,
              userId: targetUserId,
              role: collab.role,
              canEdit: collab.canEdit,
            });
          }
        }
      }
    }
  }
};

/**
 * Re-evaluates authoritative permissions from MongoDB for active collaborators in a document room
 * and propagates revocation/downgrade across backend instances via Redis.
 */
export const refreshDocumentCollaboratorAccess = async (
  documentId,
  targetUserId = null,
  { broadcast = true } = {}
) => {
  const docIdStr = documentId?.toString();
  if (!docIdStr) return;

  if (broadcast && redisCoordinator.connected) {
    redisCoordinator
      .publish("docAccessRevoked", {
        type: "document",
        documentId: docIdStr,
        userId: targetUserId ? targetUserId.toString() : null,
        senderPodId: POD_ID,
      })
      .catch(() => {});
  }

  const room = activeDocRooms.get(docIdStr);
  if (!room) return;

  const doc = await Document.findById(docIdStr);
  const targetStr = targetUserId ? targetUserId.toString() : null;

  for (const [socketId, collab] of Array.from(room.collaborators.entries())) {
    if (targetStr && collab.userId !== targetStr) continue;
    if (!doc) {
      revokeDocumentUserAccess(docIdStr, collab.userId, false, false);
      continue;
    }
    const perm = await resolveDocumentAccess(doc, collab.userId);
    revokeDocumentUserAccess(docIdStr, collab.userId, perm.canEdit, perm.canRead);
  }
};

/**
 * Evicts a removed team/workspace member from all active document rooms, team rooms, and project rooms,
 * and propagates the revocation across backend instances via Redis.
 */
export const revokeWorkspaceUserAccess = async (teamId, userId, { broadcast = true } = {}) => {
  const teamIdStr = teamId?.toString();
  const userIdStr = userId?.toString();
  if (!teamIdStr || !userIdStr) return;

  if (broadcast && redisCoordinator.connected) {
    redisCoordinator
      .publish("docAccessRevoked", {
        type: "workspace",
        teamId: teamIdStr,
        userId: userIdStr,
        senderPodId: POD_ID,
      })
      .catch(() => {});
  }

  for (const [documentId, room] of activeDocRooms.entries()) {
    if (room.teamId === teamIdStr) {
      revokeDocumentUserAccess(documentId, userIdStr, false, false);
    }
  }

  if (sharedIoRef) {
    for (const sock of sharedIoRef.sockets?.sockets?.values() || []) {
      if (sock.user?._id?.toString() === userIdStr) {
        sock.leave(`team_${teamIdStr}`);
        for (const r of Array.from(sock.rooms || [])) {
          if (r.startsWith("project_")) {
            sock.leave(r);
          }
        }
      }
    }
  }
};

// Color palette for collaborator cursors and avatars
export const COLLAB_COLORS = [
  "#6366f1", // indigo
  "#ec4899", // pink
  "#10b981", // emerald
  "#f59e0b", // amber
  "#3b82f6", // blue
  "#8b5cf6", // violet
  "#06b6d4", // cyan
  "#f97316", // orange
  "#14b8a6", // teal
  "#e11d48", // rose
];

/**
 * Assigns a deterministic or cycling color based on userId or socketId string.
 */
export const getCollaboratorColor = (userIdStr) => {
  if (!userIdStr) return COLLAB_COLORS[0];
  let hash = 0;
  for (let i = 0; i < userIdStr.length; i++) {
    hash = (hash << 5) - hash + userIdStr.charCodeAt(i);
    hash |= 0;
  }
  const index = Math.abs(hash) % COLLAB_COLORS.length;
  return COLLAB_COLORS[index];
};

/**
 * Flushes Y.Doc state to MongoDB if dirty.
 */
export const persistDocumentState = async (documentId) => {
  const room = activeDocRooms.get(documentId);
  if (!room) return true;

  if (room.persistingPromise) {
    room.pendingPersist = true;
    return room.persistingPromise;
  }

  const runPersist = async () => {
    try {
      while ((room.version || 0) > (room.persistedVersion || 0) || room.dirty) {
        room.pendingPersist = false;
        const targetVersion = room.version || 0;
        const updateBytes = Y.encodeStateAsUpdate(room.doc);
        const yjsUpdateBase64 = Buffer.from(updateBytes).toString("base64");
        const nextSeq = nextMonotonicSeq(room.lastPersistedSeq || 0);

        const updated = await Document.findOneAndUpdate(
          {
            _id: documentId,
            $or: [{ yjsSeq: { $exists: false } }, { yjsSeq: { $lt: nextSeq } }],
          },
          {
            $set: {
              yjsUpdate: yjsUpdateBase64,
              yjsSeq: nextSeq,
            },
          },
          { new: true }
        );

        if (updated) {
          room.lastPersistedSeq = updated.yjsSeq || nextSeq;
          room.persistedVersion = Math.max(room.persistedVersion || 0, targetVersion);
          room.dirty = (room.version || 0) > room.persistedVersion;
        } else {
          // A newer snapshot already exists in MongoDB; merge it and retry if needed
          const latest = await Document.findById(documentId).select("yjsUpdate yjsSeq");
          if (latest?.yjsUpdate) {
            Y.applyUpdate(room.doc, new Uint8Array(Buffer.from(latest.yjsUpdate, "base64")));
            room.lastPersistedSeq = latest.yjsSeq || nextSeq;
            room.version = (room.version || 0) + 1;
            room.dirty = true;
          } else {
            return false;
          }
        }

        if (!room.pendingPersist && (room.version || 0) <= (room.persistedVersion || 0)) {
          break;
        }
      }
      return !room.dirty;
    } catch (err) {
      room.dirty = true;
      console.error(`Failed to persist document ${documentId} Yjs state:`, err);
      return false;
    } finally {
      room.persistingPromise = null;
    }
  };

  room.persistingPromise = runPersist();
  return room.persistingPromise;
};

/**
 * Initializes real-time collaborative document Socket.IO event listeners.
 * @param {import("socket.io").Server} io
 * @param {import("socket.io").Socket} socket
 */
export const initDocumentSockets = (io, socket) => {
  sharedIoRef = io;
  // Join a document collaborative editing room with granular permissions check
  socket.on("joinDocumentCollab", async ({ documentId }) => {
    if (!documentId) return;

    try {
      const doc = await Document.findById(documentId);
      if (!doc) {
        socket.emit("collabError", { message: "Document not found" });
        return;
      }

      // Check granular document-level permission (Owner, Editor, Commenter, Viewer)
      if (!socket.user) {
        socket.emit("collabError", {
          message: "Unauthorized: Authentication is required for document collaboration",
        });
        return;
      }

      const perm = await resolveDocumentAccess(doc, socket.user._id);
      if (!perm.canRead) {
        socket.emit("collabError", {
          message: "Unauthorized: You do not have permission to access this document",
        });
        return;
      }

      const roomKey = `doc_collab_${documentId}`;
      socket.join(roomKey);

      // Initialize or retrieve active room
      let room = activeDocRooms.get(documentId);
      if (!room) {
        const ydoc = new Y.Doc();

        // Restore Yjs update from DB if available
        if (doc.yjsUpdate) {
          try {
            const binaryUpdate = Buffer.from(doc.yjsUpdate, "base64");
            Y.applyUpdate(ydoc, new Uint8Array(binaryUpdate));
          } catch (restoreErr) {
            console.error("Failed to restore Yjs binary state:", restoreErr);
          }
        }

        room = {
          doc: ydoc,
          projectId: doc.projectId.toString(),
          teamId: doc.teamId.toString(),
          connectedSockets: new Set(),
          collaborators: new Map(),
          debounceTimer: null,
          dirty: false,
          version: 0,
          persistedVersion: 0,
          lastPersistedSeq: doc.yjsSeq || 0,
          persistingPromise: null,
          pendingPersist: false,
          restoreEpoch: 1,
        };
        activeDocRooms.set(documentId, room);
      }

      room.connectedSockets.add(socket.id);

      // Identity resolution
      const userId = socket.user ? socket.user._id.toString() : `anon_${socket.id.slice(0, 6)}`;
      const userName = socket.user ? socket.user.name : "Anonymous";
      const userEmail = socket.user ? socket.user.email : "";
      const userAvatar = socket.user ? socket.user.avatar : null;
      const userColor = getCollaboratorColor(userId);

      const collaborator = {
        socketId: socket.id,
        userId,
        name: userName,
        email: userEmail,
        avatar: userAvatar,
        color: userColor,
        role: perm.role,
        canEdit: perm.canEdit,
        cursor: null,
        selection: null,
        lastActive: Date.now(),
      };

      room.collaborators.set(socket.id, collaborator);

      // Send initial synchronized document state, authoritative restoreEpoch, and user's resolved role
      const initialUpdate = Y.encodeStateAsUpdate(room.doc);
      socket.emit("docSyncInit", {
        documentId,
        update: Buffer.from(initialUpdate).toString("base64"),
        epoch: room.restoreEpoch || 1,
        collaborators: Array.from(room.collaborators.values()),
        currentUserColor: userColor,
        userPermission: perm,
      });

      // Broadcast new collaborator presence to others in the room
      socket.to(roomKey).emit("collabUserJoined", collaborator);
    } catch (err) {
      console.error("Error in joinDocumentCollab:", err);
      socket.emit("collabError", { message: err.message });
    }
  });

  // Client sent incremental Yjs CRDT update (strictly enforced: canEdit must be true, epoch must match)
  socket.on("docSyncUpdate", async ({ documentId, update, epoch }) => {
    if (!documentId || !update) return;

    const room = activeDocRooms.get(documentId);
    if (!room || !room.connectedSockets.has(socket.id)) return;

    // EPOCH PROTECTION GATE: Reject invalid, missing, or stale pre-restore epochs consistently
    const currentRoomEpoch = room.restoreEpoch || 1;
    if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 1) {
      socket.emit("collabError", {
        message: "Invalid or missing restoreEpoch for CRDT update",
      });
      socket.emit("docSyncInit", {
        documentId,
        update: Buffer.from(Y.encodeStateAsUpdate(room.doc)).toString("base64"),
        epoch: currentRoomEpoch,
        collaborators: Array.from(room.collaborators.values()),
      });
      return;
    }
    if (epoch < currentRoomEpoch) {
      // Discard stale pre-restore update and instruct client to align with current epoch
      socket.emit("docSyncInit", {
        documentId,
        update: Buffer.from(Y.encodeStateAsUpdate(room.doc)).toString("base64"),
        epoch: currentRoomEpoch,
        collaborators: Array.from(room.collaborators.values()),
      });
      return;
    }

    const collaborator = room.collaborators.get(socket.id);
    if (!collaborator || !collaborator.canEdit) {
      socket.emit("collabError", {
        message: "Forbidden: You have view-only access and cannot edit this document",
      });
      return;
    }

    try {
      const updateBuffer = typeof update === "string" ? Buffer.from(update, "base64") : Buffer.from(update);
      if (updateBuffer.byteLength > MAX_YJS_UPDATE_BYTES) {
        socket.emit("collabError", {
          message: "CRDT update exceeds maximum allowed payload size",
        });
        return;
      }
      const updateArray = new Uint8Array(updateBuffer);

      // Apply CRDT update conflict-free
      Y.applyUpdate(room.doc, updateArray);
      room.version = (room.version || 0) + 1;
      room.dirty = true;

      // Broadcast update to all other collaborators in the room with epoch
      socket.to(`doc_collab_${documentId}`).emit("docSyncUpdate", {
        documentId,
        update: typeof update === "string" ? update : updateBuffer.toString("base64"),
        epoch: currentRoomEpoch,
        senderSocketId: socket.id,
      });

      // Cross-pod propagation via Redis when active
      if (redisCoordinator.connected) {
        redisCoordinator.publish("docSyncUpdate", {
          documentId,
          update: typeof update === "string" ? update : updateBuffer.toString("base64"),
          epoch: currentRoomEpoch,
          senderSocketId: socket.id,
          senderPodId: POD_ID,
        }).catch(() => {});
      }

      // Debounce persistence to database
      if (room.debounceTimer) clearTimeout(room.debounceTimer);
      room.debounceTimer = setTimeout(() => {
        persistDocumentState(documentId);
      }, 3000);
    } catch (err) {
      console.error("Error applying docSyncUpdate:", err);
    }
  });

  // Client requests resync/catchup state on reconnection
  socket.on("docSyncResync", ({ documentId }) => {
    if (!documentId) return;
    const room = activeDocRooms.get(documentId);
    if (!room || !room.connectedSockets.has(socket.id)) return;

    const currentRoomEpoch = room.restoreEpoch || 1;
    const stateUpdate = Y.encodeStateAsUpdate(room.doc);
    socket.emit("docSyncInit", {
      documentId,
      update: Buffer.from(stateUpdate).toString("base64"),
      epoch: currentRoomEpoch,
      collaborators: Array.from(room.collaborators.values()),
    });
  });

  // Collaborator cursor and selection movement
  socket.on("collabCursorMove", ({ documentId, cursor, selection }) => {
    if (!documentId) return;

    const room = activeDocRooms.get(documentId);
    if (!room || !room.collaborators.has(socket.id)) return;

    const collaborator = room.collaborators.get(socket.id);
    collaborator.cursor = cursor;
    collaborator.selection = selection;
    collaborator.lastActive = Date.now();

    socket.to(`doc_collab_${documentId}`).emit("collabCursorMoved", {
      socketId: socket.id,
      userId: collaborator.userId,
      name: collaborator.name,
      color: collaborator.color,
      role: collaborator.role,
      cursor,
      selection,
    });
  });

  // Helper function to cleanly handle socket leaving a document room
  const handleLeaveDocRoom = (documentId, socketId) => {
    const room = activeDocRooms.get(documentId);
    if (!room) return;

    if (room.connectedSockets.has(socketId)) {
      room.connectedSockets.delete(socketId);
      room.collaborators.delete(socketId);

      io.to(`doc_collab_${documentId}`).emit("collabUserLeft", {
        socketId,
        remainingCollaborators: Array.from(room.collaborators.values()),
      });

      // If room is now empty, persist and only clean up memory when persistence succeeds
      if (room.connectedSockets.size === 0) {
        if (room.debounceTimer) {
          clearTimeout(room.debounceTimer);
          room.debounceTimer = null;
        }
        persistDocumentState(documentId).then((persisted) => {
          if (persisted && room.connectedSockets.size === 0 && !room.dirty) {
            activeDocRooms.delete(documentId);
          }
        });
      }
    }
  };

  // Explicit leave document room
  socket.on("leaveDocumentCollab", ({ documentId }) => {
    if (!documentId) return;
    socket.leave(`doc_collab_${documentId}`);
    handleLeaveDocRoom(documentId, socket.id);
  });

  // Cleanup on socket disconnect
  socket.on("disconnect", () => {
    for (const [documentId, room] of activeDocRooms.entries()) {
      if (room.connectedSockets.has(socket.id)) {
        handleLeaveDocRoom(documentId, socket.id);
      }
    }
  });
};
