import net from "net";
import tls from "tls";
import { EventEmitter } from "events";
import { logger } from "./logger.js";

/**
 * Klavo Lightweight Production Redis Client (Zero-Dependency RESP Protocol).
 * Implements Redis Serialization Protocol (RESP) over native Node.js TCP sockets.
 *
 * Capabilities:
 * - Ping, Get, Set (with PX/EX/NX), Del, Eval
 * - Pub/Sub subscription and broadcasting (SUBSCRIBE, PUBLISH)
 * - Automatic fallback when Redis is unconfigured or unreachable
 */
export class RedisCoordinator extends EventEmitter {
  constructor(options = {}) {
    super();
    this.url = options.url || process.env.REDIS_URL || null;
    this.host = options.host || "127.0.0.1";
    this.port = Number(options.port) || 6379;
    this.password = options.password || null;
    this.tls = options.tls || false;
    this.connected = false;
    this.reconnecting = false;
    this.socket = null;
    this.subSocket = null;
    this.subscribers = new Map();
    this.pendingCommands = [];
    this.commandBuffer = Buffer.alloc(0);
    this.subBuffer = Buffer.alloc(0);
    this.forceConnect = options.forceConnect || false;
    this.transport = options.transport || null; // Optional mock transport for in-process isolated tests

    if (this.url) {
      try {
        const parsed = new URL(this.url);
        this.host = parsed.hostname || this.host;
        this.port = Number(parsed.port) || this.port;
        if (parsed.password) {
          this.password = decodeURIComponent(parsed.password);
        }
        if (parsed.protocol === "rediss:") {
          this.tls = true;
        }
      } catch (e) {
        logger.warn("Invalid REDIS_URL provided, using defaults", { error: e.message });
      }
    }
  }

  async connect() {
    if (this.transport) {
      this.connected = true;
      this.socket = this.transport;
      this.transport.on("data", (data) =>
        this._handleResponse(Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"))
      );
      this.emit("connect");
      return true;
    }

    if (!this.url && !process.env.REDIS_URL && !this.forceConnect) {
      return false;
    }

    return new Promise((resolve) => {
      try {
        const connectOptions = { host: this.host, port: this.port };
        const onConnected = () => {
          this.connected = true;
          this.reconnecting = false;
          logger.info("Connected to Redis coordinator", { host: this.host, port: this.port, tls: this.tls });
          if (this.password) {
            this.sendCommand(["AUTH", this.password]).catch(() => {});
          }
          this.emit("connect");
          resolve(true);
        };

        if (this.tls) {
          this.socket = tls.connect(connectOptions, onConnected);
        } else {
          this.socket = net.createConnection(connectOptions, onConnected);
        }

        this.socket.on("error", (err) => {
          this.connected = false;
          this._rejectPending(err);
          logger.warn("Redis coordinator connection error", { message: err.message });
          this.emit("error", err);
          resolve(false);
        });

        this.socket.on("close", () => {
          this.connected = false;
          this._rejectPending(new Error("Redis connection closed"));
          this.emit("close");
        });

        this.socket.on("data", (data) => {
          this._handleResponse(Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
        });
      } catch (err) {
        this.connected = false;
        resolve(false);
      }
    });
  }

  _rejectPending(err) {
    while (this.pendingCommands.length > 0) {
      const cmd = this.pendingCommands.shift();
      if (cmd) cmd.reject(err);
    }
    this.commandBuffer = Buffer.alloc(0);
  }

  _formatCommand(args) {
    const chunks = [Buffer.from(`*${args.length}\r\n`, "utf8")];
    for (const arg of args) {
      const buf = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), "utf8");
      chunks.push(Buffer.from(`$${buf.length}\r\n`, "utf8"), buf, Buffer.from("\r\n", "utf8"));
    }
    return Buffer.concat(chunks);
  }

  async sendCommand(args) {
    if (!this.connected || !this.socket) {
      throw new Error("Redis coordinator is not connected");
    }

    return new Promise((resolve, reject) => {
      this.pendingCommands.push({ resolve, reject });
      this.socket.write(this._formatCommand(args));
    });
  }

  _parseRespFrame(buf) {
    if (!buf || buf.length === 0) return null;
    const firstChar = String.fromCharCode(buf[0]);
    const newlineIdx = buf.indexOf("\r\n");
    if (newlineIdx === -1) return null;

    const line = buf.subarray(1, newlineIdx).toString("utf8");

    if (firstChar === "+") {
      return { value: line, rest: buf.subarray(newlineIdx + 2) };
    }
    if (firstChar === "-") {
      return { error: new Error(line), rest: buf.subarray(newlineIdx + 2) };
    }
    if (firstChar === ":") {
      return { value: Number(line), rest: buf.subarray(newlineIdx + 2) };
    }
    if (firstChar === "$") {
      const len = Number(line);
      if (len === -1) {
        return { value: null, rest: buf.subarray(newlineIdx + 2) };
      }
      const expectedEnd = newlineIdx + 2 + len + 2;
      if (buf.length < expectedEnd) return null;
      const val = buf.subarray(newlineIdx + 2, newlineIdx + 2 + len).toString("utf8");
      return { value: val, rest: buf.subarray(expectedEnd) };
    }
    if (firstChar === "*") {
      const count = Number(line);
      if (count === -1) {
        return { value: null, rest: buf.subarray(newlineIdx + 2) };
      }
      let cursor = buf.subarray(newlineIdx + 2);
      const elements = [];
      for (let i = 0; i < count; i++) {
        const parsed = this._parseRespFrame(cursor);
        if (!parsed) return null;
        if (parsed.error) return { error: parsed.error, rest: parsed.rest };
        elements.push(parsed.value);
        cursor = parsed.rest;
      }
      return { value: elements, rest: cursor };
    }
    return { value: line, rest: buf.subarray(newlineIdx + 2) };
  }

  _handleResponse(chunk) {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    this.commandBuffer = Buffer.concat([this.commandBuffer, chunkBuf]);

    while (this.commandBuffer.length > 0 && this.pendingCommands.length > 0) {
      const parsed = this._parseRespFrame(this.commandBuffer);
      if (!parsed) break;
      this.commandBuffer = parsed.rest;
      const cmd = this.pendingCommands.shift();
      if (!cmd) continue;
      if (parsed.error) {
        cmd.reject(parsed.error);
      } else {
        cmd.resolve(parsed.value);
      }
    }
  }

  async subscribe(channel, handler) {
    if (!this.connected) return false;
    const fullChannel = `klavo:channel:${channel}`;
    if (!this.subscribers.has(fullChannel)) {
      this.subscribers.set(fullChannel, new Set());
    }
    if (handler) {
      this.subscribers.get(fullChannel).add(handler);
    }

    if (!this.subSocket) {
      await new Promise((resolve) => {
        const connectOptions = { host: this.host, port: this.port };
        const onSubConnected = () => {
          if (this.password) {
            this.subSocket.write(this._formatCommand(["AUTH", this.password]));
          }
          resolve(true);
        };
        this.subSocket = this.tls
          ? tls.connect(connectOptions, onSubConnected)
          : net.createConnection(connectOptions, onSubConnected);

        this.subSocket.on("error", (err) => {
          logger.warn("Redis subscriber socket error", { message: err.message });
          resolve(false);
        });

        this.subSocket.on("data", (data) => {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
          this.subBuffer = Buffer.concat([this.subBuffer, buf]);
          while (this.subBuffer.length > 0) {
            const parsed = this._parseRespFrame(this.subBuffer);
            if (!parsed) break;
            this.subBuffer = parsed.rest;
            const msg = parsed.value;
            if (Array.isArray(msg) && msg[0] === "message" && msg.length >= 3) {
              const ch = msg[1];
              const rawPayload = msg[2];
              let payload = rawPayload;
              try {
                payload = JSON.parse(rawPayload);
              } catch {
                // Keep raw string
              }
              const handlers = this.subscribers.get(ch);
              if (handlers) {
                for (const fn of handlers) fn(payload, ch);
              }
              const shortChannel = ch.startsWith("klavo:channel:") ? ch.slice("klavo:channel:".length) : ch;
              this.emit(shortChannel, payload);
            }
          }
        });
      });
    }

    if (this.subSocket && !this.subSocket.destroyed) {
      this.subSocket.write(this._formatCommand(["SUBSCRIBE", fullChannel]));
      return true;
    }
    return false;
  }

  async acquireLock(key, lockToken, ttlMs = 10000) {
    if (!this.connected) return false;
    try {
      const res = await this.sendCommand(["SET", `klavo:lock:${key}`, lockToken, "NX", "PX", String(ttlMs)]);
      return res === "OK";
    } catch {
      return false;
    }
  }

  async releaseLock(key, lockToken) {
    if (!this.connected) return false;
    try {
      const script =
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
      const res = await this.sendCommand(["EVAL", script, "1", `klavo:lock:${key}`, lockToken]);
      return res === 1 || res === "1";
    } catch {
      return false;
    }
  }

  async publish(channel, message) {
    if (!this.connected) return false;
    try {
      const payload = typeof message === "string" ? message : JSON.stringify(message);
      await this.sendCommand(["PUBLISH", `klavo:channel:${channel}`, payload]);
      return true;
    } catch {
      return false;
    }
  }

  async checkRateLimit(key, windowMs, maxRequests) {
    if (!this.connected) {
      return null;
    }

    try {
      const now = Date.now();
      const member = `${now}:${Math.random().toString(36).slice(2, 10)}`;
      const clearBefore = now - windowMs;
      const redisKey = `klavo:ratelimit:${key}`;

      const script = `
        redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1])
        local current = redis.call('ZCARD', KEYS[1])
        if current < tonumber(ARGV[2]) then
          redis.call('ZADD', KEYS[1], ARGV[3], ARGV[5])
          redis.call('PEXPIRE', KEYS[1], ARGV[4])
          return {1, tonumber(ARGV[2]) - current - 1}
        else
          return {0, 0}
        end
      `;

      const res = await this.sendCommand([
        "EVAL",
        script,
        "1",
        redisKey,
        String(clearBefore),
        String(maxRequests),
        String(now),
        String(windowMs),
        member,
      ]);

      const allowed = Array.isArray(res) ? res[0] === 1 : res === 1;
      return {
        allowed,
        remaining: Array.isArray(res) ? res[1] : 0,
      };
    } catch (e) {
      logger.warn("Redis rate-limit query failed, falling back to local memory", { error: e.message });
      return null;
    }
  }

  async close() {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    if (this.subSocket) {
      this.subSocket.destroy();
      this.subSocket = null;
    }
    this.connected = false;
  }
}

export const redisCoordinator = new RedisCoordinator();
