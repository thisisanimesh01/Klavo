import test from "node:test";
import assert from "node:assert/strict";
import { RedisCoordinator } from "../src/utils/redisCoordinator.js";

const REDIS_URL = process.env.REDIS_URL;
const RUN_REAL_INFRA = process.env.KLAVO_RUN_REAL_INFRA === "true";

test("REAL-REDIS-01: Binary/UTF-8 safe RESP, locks, rate limits, and cross-instance Pub/Sub", async (t) => {
  if (!RUN_REAL_INFRA || !REDIS_URL) {
    t.skip("KLAVO_RUN_REAL_INFRA=true and REDIS_URL required — skipping when offline");
    return;
  }

  const pubClient = new RedisCoordinator({ url: REDIS_URL });
  const subClient = new RedisCoordinator({ url: REDIS_URL });

  const ok1 = await pubClient.connect();
  const ok2 = await subClient.connect();
  assert.equal(ok1, true, "pubClient must connect to real Redis");
  assert.equal(ok2, true, "subClient must connect to real Redis");

  try {
    // 1. UTF-8 multi-byte bulk string roundtrip
    const utf8Value = "Klavo 🚀 — Collaboration & Café";
    await pubClient.sendCommand(["SET", "klavo:test:utf8", utf8Value, "EX", "30"]);
    const got = await pubClient.sendCommand(["GET", "klavo:test:utf8"]);
    assert.equal(got, utf8Value);

    // 2. Distributed lock mutual exclusion + safe token-checked release
    const lockKey = `test-lock-${Date.now()}`;
    const acqA = await pubClient.acquireLock(lockKey, "token-A", 5000);
    const acqB = await subClient.acquireLock(lockKey, "token-B", 5000);
    assert.equal(acqA, true);
    assert.equal(acqB, false, "Second instance must not acquire held lock");

    const wrongRelease = await subClient.releaseLock(lockKey, "token-B");
    assert.equal(wrongRelease, false, "Wrong token must not release lock");

    const rightRelease = await pubClient.releaseLock(lockKey, "token-A");
    assert.equal(rightRelease, true);

    const acqBAfter = await subClient.acquireLock(lockKey, "token-B", 5000);
    assert.equal(acqBAfter, true, "Second instance must acquire lock after release");
    await subClient.releaseLock(lockKey, "token-B");

    // 3. Cross-instance Pub/Sub delivery
    const received = [];
    await subClient.subscribe("docSyncUpdate", (payload) => {
      received.push(payload);
    });
    // Allow Redis SUBSCRIBE handshake to complete
    await new Promise((r) => setTimeout(r, 100));

    const testEvent = { documentId: "doc-123", update: "AQID", epoch: 2, senderPodId: "pod-1" };
    const pubOk = await pubClient.publish("docSyncUpdate", testEvent);
    assert.equal(pubOk, true);

    await new Promise((r) => setTimeout(r, 150));
    assert.ok(received.length >= 1, "Subscriber instance must receive published message");
    assert.equal(received[0].documentId, "doc-123");
    assert.equal(received[0].epoch, 2);

    // 4. Sliding-window Redis rate limiter
    const rlKey = `rl-${Date.now()}`;
    const r1 = await pubClient.checkRateLimit(rlKey, 5000, 2);
    const r2 = await pubClient.checkRateLimit(rlKey, 5000, 2);
    const r3 = await pubClient.checkRateLimit(rlKey, 5000, 2);
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, false);
  } finally {
    await pubClient.close();
    await subClient.close();
  }
});
