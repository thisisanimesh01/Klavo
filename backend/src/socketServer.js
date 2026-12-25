import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import { env } from "./config/env.js";
import { User } from "./models/User.js";
import { checkTeamAccess, checkProjectAccess } from "./utils/authHelpers.js";
import { initNotificationSockets } from "./sockets/notifications.js";
import { initCommentSockets } from "./sockets/comments.js";
import { initReactionSockets } from "./sockets/reactions.js";
import { initDocumentSockets } from "./sockets/documents.js";
import { initPresenceSockets } from "./sockets/presence.js";
import { initTaskSockets } from "./sockets/tasks.js";
import { logger } from "./utils/logger.js";
import { metrics } from "./utils/metrics.js";

/**
 * Attaches and configures the Socket.IO server onto an HTTP server and Express app.
 * Shared between production startup (`src/index.js`) and E2E/integration test harnesses
 * so authentication, room authorization, and CRDT handlers are identical.
 */
export function attachSocketIO(server, app) {
  const io = new Server(server, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || !env.isProduction) {
          return callback(null, true);
        }
        if (env.ALLOWED_ORIGINS.includes(origin) || env.FRONTEND_URL === origin) {
          return callback(null, true);
        }
        return callback(new Error("Socket CORS policy violation: Origin not allowed"), false);
      },
      credentials: true,
    },
  });

  if (app) {
    app.set("io", io);
  }

  // Socket.IO Authentication Middleware
  io.use(async (socket, next) => {
    try {
      let token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, "");

      if (!token && socket.handshake.headers?.cookie) {
        const cookies = socket.handshake.headers.cookie.split(";");
        for (const c of cookies) {
          const [k, ...v] = c.trim().split("=");
          if (k === "token") {
            token = decodeURIComponent(v.join("="));
            break;
          }
        }
      }

      if (!token) {
        return next(new Error("Authentication error: No token provided"));
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const user = await User.findById(decoded.id).select("-password");
      if (!user) {
        return next(new Error("Authentication error: User not found"));
      }

      socket.user = user;
      next();
    } catch (err) {
      next(new Error("Authentication error: Invalid token"));
    }
  });

  io.on("connection", (socket) => {
    metrics.recordSocketConnect();
    logger.debug("Socket.IO client connected", {
      socketId: socket.id,
      userId: socket.user?._id?.toString(),
    });

    if (socket.user?._id) {
      socket.join(`user_${socket.user._id}`);
    }

    initNotificationSockets(io, socket);
    initCommentSockets(io, socket);
    initReactionSockets(io, socket);
    initDocumentSockets(io, socket);
    initPresenceSockets(io, socket);
    initTaskSockets(io, socket);

    socket.on("joinTeam", async ({ teamId }) => {
      if (!teamId || !socket.user) return;
      const { isMember } = await checkTeamAccess(teamId, socket.user._id);
      if (isMember) {
        socket.join(`team_${teamId}`);
      } else {
        socket.emit("error", { message: "Unauthorized to join this team room" });
      }
    });

    socket.on("leaveTeam", ({ teamId }) => {
      if (teamId) socket.leave(`team_${teamId}`);
    });

    socket.on("joinProject", async ({ projectId }) => {
      if (!projectId || !socket.user) return;
      const { hasAccess } = await checkProjectAccess(projectId, socket.user._id);
      if (hasAccess) {
        socket.join(`project_${projectId}`);
      } else {
        socket.emit("error", { message: "Unauthorized to join this project room" });
      }
    });

    socket.on("leaveProject", ({ projectId }) => {
      if (projectId) socket.leave(`project_${projectId}`);
    });

    socket.on("disconnect", () => {
      metrics.recordSocketDisconnect();
      logger.debug("Socket.IO client disconnected", { socketId: socket.id });
    });
  });

  return io;
}
