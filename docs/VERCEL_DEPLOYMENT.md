# Klavo Deployment Architecture (Vercel + Persistent Real-Time Service)

## 1. Local Verified Collaboration vs. Public Vercel Deployment
- **Local / Docker Persistent Mode (Verified)**: Running `backend/src/index.js` (or `docker compose up -d`) with MongoDB 7 and Redis 7 provides full stateful Socket.IO, Yjs CRDT multi-user editing, cross-instance Redis Pub/Sub, and REST APIs.
- **Public Vercel Deployment (`klavoworkspace.vercel.app` / `klavo-backend.vercel.app`)**: Vercel serverless functions host the **stateless REST API only**. **No publicly hosted persistent WebSocket endpoint (`VITE_SOCKET_URL`) is currently provisioned or verified**, so live multi-user Socket.IO/Yjs collaboration is **local/Docker-verified only** until a stateful WebSocket host is deployed and configured via `VITE_SOCKET_URL`.

## 2. Client Degraded-Mode Behavior
`frontend/src/utils/collabSocketProvider.js` tracks connection state (`connecting`, `connected`, `disconnected`, `unavailable`) via `onStatusChange` and `onError`, and triggers `docSyncResync` automatically on reconnect. Live collaboration is never faked when the WebSocket service is unreachable.

## 3. Reproducible Local Deployment
```bash
docker compose up -d
```
Starts `mongo:7`, `redis:7-alpine`, `backend` (`:5050`), and `frontend` (`:5173`) with `VITE_BACKEND_URL` and `VITE_SOCKET_URL` wired.
