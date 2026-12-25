# Klavo Real-Time Collaboration & CRDT Architecture

## 1. Overview
Klavo combines **Socket.IO** for authenticated room signaling, **Yjs CRDT** (`yjs` + `y-protocols`) for conflict-free rich-text document merging, **MongoDB** for durable state snapshots (`yjsUpdate` base64), and **Redis Pub/Sub** (`RedisCoordinator`) for multi-instance synchronization.

```mermaid
sequenceDiagram
    participant C1 as Client A (Y.Doc)
    participant S1 as Backend Instance 1
    participant R as Redis Pub/Sub
    participant S2 as Backend Instance 2
    participant C2 as Client B (Y.Doc)
    participant M as MongoDB

    C1->>S1: joinDocumentCollab (JWT + Doc ACL)
    S1->>M: Load Document.yjsUpdate
    S1-->>C1: docSyncInit (state, restoreEpoch, role)
    C1->>S1: docSyncUpdate (CRDT delta, epoch)
    S1->>S1: Verify canEdit, epoch >= restoreEpoch, <= 2MB
    S1->>R: PUBLISH klavo:channel:docSyncUpdate
    R-->>S2: message (docSyncUpdate)
    S2-->>C2: docSyncUpdate (broadcast to room)
    S1->>M: Debounced persistDocumentState()
```

## 2. Correctness & Durability Guarantees
- **Socket Authentication**: `attachSocketIO` in `backend/src/socketServer.js` enforces JWT verification on every Socket.IO handshake and is shared identically by production (`src/index.js`) and E2E tests (`e2e/fixtures/testEnvironment.js`).
- **Room & Document ACL**: `joinTeam`, `joinProject`, and `joinDocumentCollab` verify membership/document permissions before joining rooms.
- **Stale Snapshot Protection (`restoreEpoch`)**: Restoring a document version increments `room.restoreEpoch` and emits `docResetState`. Any in-flight `docSyncUpdate` with `epoch < room.restoreEpoch` is rejected and triggers `docSyncInit` resync.
- **Immediate Permission Revocation**: `revokeDocumentUserAccess` downgrades or evicts active collaborators in `activeDocRooms` without waiting for disconnect.
- **Safe Room Teardown**: Empty rooms only evict in-memory `Y.Doc` state after `persistDocumentState` confirms MongoDB persistence succeeded (`!room.dirty`).
- **Bounded Payloads**: `docSyncUpdate` rejects CRDT updates exceeding `2 MB`.

## 3. Redis Multi-Instance Coordination
- `backend/src/utils/redisCoordinator.js` uses binary/UTF-8 safe `Buffer` RESP framing, a dedicated `subSocket` for `SUBSCRIBE`, atomic `SET NX PX` + Lua `EVAL` token-checked `releaseLock`, and sliding-window ZSET rate limiting with unique per-request members.
- Single-instance mode operates in-memory when `REDIS_URL` is unset; multi-instance mode requires `REDIS_URL` pointing to Redis.
