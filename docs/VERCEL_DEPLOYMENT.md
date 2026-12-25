# Klavo Deployment Architecture (Vercel + Persistent Real-Time Service)

## 1. Separated Architecture
Stateless serverless functions (Vercel) cannot host persistent WebSocket rooms or in-process `setInterval` schedulers. Klavo separates:
1. **Frontend SPA (Vercel / GitHub Pages)**: Configured via `VITE_BACKEND_URL` (REST API) and `VITE_SOCKET_URL` (optional dedicated WebSocket/Socket.IO endpoint, falling back to `VITE_BACKEND_URL`).
2. **Stateless REST API (Vercel)**: Express app (`backend/src/app.js`).
3. **Persistent Real-Time & Worker Service (Docker / VPS / Render / Fly.io)**: Runs `backend/src/index.js` with Socket.IO, Yjs rooms, `recurringScheduler`, and `RedisCoordinator`.
4. **Data Stores**: MongoDB 7 + Redis 7.

## 2. Client Degraded-Mode Behavior
`frontend/src/utils/collabSocketProvider.js` tracks connection state (`connecting`, `connected`, `disconnected`, `unavailable`) via `onStatusChange` and `onError`, and triggers `docSyncResync` automatically on reconnect. Live collaboration is never faked when the WebSocket service is unreachable.

## 3. Reproducible Local Deployment
```bash
docker compose up -d
```
Starts `mongo:7`, `redis:7-alpine`, `backend` (`:5050`), and `frontend` (`:5173`) with `VITE_BACKEND_URL` and `VITE_SOCKET_URL` wired.
