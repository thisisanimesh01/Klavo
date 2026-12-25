import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import socket from "../socket";

/**
 * Custom lightweight Yjs Provider that uses the application's existing Socket.IO connection.
 * Synchronizes binary CRDT updates, user awareness/cursors, and handles authoritative
 * document state resets with restoreEpoch protection.
 */
export class CollabSocketProvider {
  /**
   * @param {string} documentId
   * @param {Y.Doc} doc
   * @param {object} userInfo - { id, name, email, avatar, color }
   */
  constructor(documentId, doc, userInfo = {}) {
    this.documentId = documentId;
    this.doc = doc;
    this.userInfo = userInfo;
    this.awareness = new Awareness(doc);
    this.connected = false;
    this.status = "connecting";
    this.epoch = 1;
    this.onCollaboratorsChange = null;
    this.onDocumentReset = null;
    this.onStatusChange = null;
    this.onError = null;

    // Set initial awareness state for local user
    this.awareness.setLocalStateField("user", {
      name: userInfo.name || "Anonymous",
      color: userInfo.color || "#6366f1",
      avatar: userInfo.avatar || null,
      id: userInfo.id || null,
    });

    // Bound listeners for clean detachment
    this._handleDocSyncInit = this._handleDocSyncInit.bind(this);
    this._handleDocSyncUpdate = this._handleDocSyncUpdate.bind(this);
    this._handleDocResetState = this._handleDocResetState.bind(this);
    this._handleDocUpdate = this._handleDocUpdate.bind(this);
    this._handleCollabUserJoined = this._handleCollabUserJoined.bind(this);
    this._handleCollabUserLeft = this._handleCollabUserLeft.bind(this);
    this._handleCollabCursorMoved = this._handleCollabCursorMoved.bind(this);
    this._handleConnect = this._handleConnect.bind(this);
    this._handleDisconnect = this._handleDisconnect.bind(this);
    this._handleConnectError = this._handleConnectError.bind(this);
    this._handleCollabError = this._handleCollabError.bind(this);

    this._init();
  }

  _setStatus(status) {
    this.status = status;
    this.connected = status === "connected";
    if (this.onStatusChange) {
      this.onStatusChange(status);
    }
  }

  _handleConnect() {
    this._setStatus("connected");
    socket.emit("joinDocumentCollab", { documentId: this.documentId });
    socket.emit("docSyncResync", { documentId: this.documentId });
  }

  _handleDisconnect() {
    this._setStatus("disconnected");
  }

  _handleConnectError(err) {
    this._setStatus("unavailable");
    if (this.onError) this.onError(err?.message || "Real-time connection unavailable");
  }

  _handleCollabError(payload) {
    if (this.onError) this.onError(payload?.message || "Collaboration error");
  }

  _init() {
    if (!socket.connected) {
      this._setStatus("connecting");
      socket.connect();
    } else {
      this._setStatus("connected");
    }

    // Listen for events from backend
    socket.on("connect", this._handleConnect);
    socket.on("disconnect", this._handleDisconnect);
    socket.on("connect_error", this._handleConnectError);
    socket.on("collabError", this._handleCollabError);
    socket.on("docSyncInit", this._handleDocSyncInit);
    socket.on("docSyncUpdate", this._handleDocSyncUpdate);
    socket.on("docResetState", this._handleDocResetState);
    socket.on("collabUserJoined", this._handleCollabUserJoined);
    socket.on("collabUserLeft", this._handleCollabUserLeft);
    socket.on("collabCursorMoved", this._handleCollabCursorMoved);

    // Listen to local doc updates and broadcast to room
    this.doc.on("update", this._handleDocUpdate);

    // Join document collaboration room
    socket.emit("joinDocumentCollab", { documentId: this.documentId });
  }

  _handleDocSyncInit({ documentId, update, epoch, collaborators, currentUserColor }) {
    if (documentId !== this.documentId) return;

    if (epoch !== undefined && epoch !== null) {
      this.epoch = epoch;
    }

    if (currentUserColor && this.awareness) {
      const current = this.awareness.getLocalState()?.user || {};
      this.awareness.setLocalStateField("user", {
        ...current,
        color: currentUserColor,
      });
    }

    if (update) {
      try {
        const binary = Uint8Array.from(atob(update), (c) => c.charCodeAt(0));
        Y.applyUpdate(this.doc, binary, "socket-init");
      } catch (err) {
        console.error("Failed to apply initial doc sync update:", err);
      }
    }

    if (this.onCollaboratorsChange && Array.isArray(collaborators)) {
      this.onCollaboratorsChange(collaborators);
    }
  }

  _handleDocSyncUpdate({ documentId, update, epoch, senderSocketId }) {
    if (documentId !== this.documentId) return;
    if (senderSocketId === socket.id) return; // Ignore own echo

    // Discard stale updates from older epochs
    if (epoch !== undefined && epoch !== null && epoch < this.epoch) {
      return;
    }

    if (epoch && epoch > this.epoch) {
      this.epoch = epoch;
    }

    try {
      const binary = Uint8Array.from(atob(update), (c) => c.charCodeAt(0));
      Y.applyUpdate(this.doc, binary, "socket-remote");
    } catch (err) {
      console.error("Failed to apply remote doc update:", err);
    }
  }

  /**
   * Handles authoritative state reset broadcast (e.g. Version restoration).
   * Notifies caller to rebind provider and TipTap editor cleanly with new epoch.
   */
  _handleDocResetState({ documentId, update, epoch, doc }) {
    if (documentId !== this.documentId) return;

    if (epoch !== undefined && epoch !== null) {
      this.epoch = epoch;
    }

    if (this.onDocumentReset) {
      this.onDocumentReset({ doc, update, epoch });
    }
  }

  _handleDocUpdate(update, origin) {
    // Only send locally initiated transactions (not incoming socket updates or resets)
    if (origin === "socket-init" || origin === "socket-remote" || origin === "socket-reset") return;

    try {
      let binaryString = "";
      const len = update.byteLength;
      for (let i = 0; i < len; i++) {
        binaryString += String.fromCharCode(update[i]);
      }
      const base64Update = btoa(binaryString);

      socket.emit("docSyncUpdate", {
        documentId: this.documentId,
        update: base64Update,
        epoch: this.epoch,
      });
    } catch (err) {
      console.error("Failed to broadcast local doc update:", err);
    }
  }

  _handleCollabUserJoined(collaborator) {
    if (this.onCollaboratorsChange) {
      this.onCollaboratorsChange((prev) => {
        if (!Array.isArray(prev)) return [collaborator];
        if (prev.some((c) => c.socketId === collaborator.socketId)) return prev;
        return [...prev, collaborator];
      });
    }
  }

  _handleCollabUserLeft({ socketId, remainingCollaborators }) {
    if (this.onCollaboratorsChange) {
      if (Array.isArray(remainingCollaborators)) {
        this.onCollaboratorsChange(remainingCollaborators);
      } else {
        this.onCollaboratorsChange((prev) =>
          Array.isArray(prev) ? prev.filter((c) => c.socketId !== socketId) : []
        );
      }
    }
  }

  _handleCollabCursorMoved(data) {
    // Awareness handles cursors through the CollaborationCursor extension
  }

  destroy() {
    this.connected = false;

    // Leave document collaboration room
    socket.emit("leaveDocumentCollab", { documentId: this.documentId });

    // Detach socket listeners
    socket.off("connect", this._handleConnect);
    socket.off("disconnect", this._handleDisconnect);
    socket.off("connect_error", this._handleConnectError);
    socket.off("collabError", this._handleCollabError);
    socket.off("docSyncInit", this._handleDocSyncInit);
    socket.off("docSyncUpdate", this._handleDocSyncUpdate);
    socket.off("docResetState", this._handleDocResetState);
    socket.off("collabUserJoined", this._handleCollabUserJoined);
    socket.off("collabUserLeft", this._handleCollabUserLeft);
    socket.off("collabCursorMoved", this._handleCollabCursorMoved);

    // Detach doc listeners
    this.doc.off("update", this._handleDocUpdate);
    this.awareness.destroy();
  }
}
