# Klavo Engineering Decisions

## ADR-001: Containerized Local Verification on Apple Silicon M1
- **Decision**: Execute Node.js, MongoDB, Redis, and Playwright verification in isolated Docker containers (`node:20-bookworm-slim`, `mongo:7`, `redis:7-alpine`, `mcr.microsoft.com/playwright`) while keeping source edits in `/Users/animeshyadav/Desktop/project/Klavo`.
- **Rationale**: Host macOS does not have native `node` installed and has 8 GB unified RAM; Docker provides reproducible Linux parity with GitHub Actions CI.

## ADR-002: Separating Stateless REST (`VITE_API_URL`) from Persistent WebSockets (`VITE_SOCKET_URL`)
- **Decision**: Introduce optional `VITE_SOCKET_URL` in `frontend/src/socket.js` and `collabSocketProvider.js`, falling back to `VITE_BACKEND_URL` for backward compatibility.
- **Rationale**: Vercel serverless functions cannot host long-lived Socket.IO/Yjs WebSocket connections; separating the endpoints allows REST on Vercel and persistent Socket.IO/Yjs on a stateful Node+Redis host.
