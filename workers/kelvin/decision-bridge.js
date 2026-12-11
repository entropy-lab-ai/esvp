// The decision endpoint the Kelvin executor gives to `kelvin run --decision openai`.
//
// Kelvin Decision asks an OpenAI-compatible chooser for each action: it POSTs a chat
// completion request carrying the current frame (a PNG data URL) to
// <endpoint>/chat/completions and executes the one JSON action of the reply, observes its
// effect, and seals every decision in its package. This bridge plays the chooser for an
// ESVP session: it holds each request open until the session's next action arrives, then
// answers with that action. A new request therefore means Kelvin has executed the previous
// action and waited for the screen to settle.
//
// It listens on 127.0.0.1 only (Kelvin refuses cleartext endpoints elsewhere). Any local
// process can reach a loopback port, so every request must carry
// `Authorization: Bearer <token>`, a random per-session token. The executor hands it to
// Kelvin through the environment variable BRIDGE_KEY_ENV (`--decision-key-env`), never on
// the command line (other users can read argv) and never in the transcript (Kelvin does not
// record keys). A request without the token is refused with 401 before it is read, so it
// can neither supersede Kelvin's pending request nor plant a frame.

import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";

/** Environment variable through which Kelvin receives the bridge token. */
export const BRIDGE_KEY_ENV = "ESVP_KELVIN_DECISION_KEY";

const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

/** Width and height of a PNG from its IHDR chunk, or null. */
export function pngSize(bytes) {
  if (!bytes || bytes.length < 24) return null;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!bytes.subarray(0, 8).equals(signature) || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** The last PNG data URL of a chat completion request (the current frame). */
export function frameFromRequest(body) {
  let last = null;
  const walk = (value) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== "object") return;
    const url = value.image_url?.url ?? (value.type === "image_url" ? value.url : undefined);
    if (typeof url === "string" && url.startsWith("data:image/png;base64,")) last = url;
    for (const v of Object.values(value)) if (v && typeof v === "object") walk(v);
  };
  walk(body?.messages);
  if (!last) return null;
  const bytes = Buffer.from(last.slice("data:image/png;base64,".length), "base64");
  return { bytes, size: pngSize(bytes) };
}

export class DecisionBridge {
  constructor() {
    this.token = randomBytes(32).toString("base64url");
    this.server = null;
    this.port = null;
    this.pending = null;
    this.requestCount = 0;
    this.lastFrame = null;
    this.failure = null;
    this.waiters = new Set();
  }

  get endpoint() {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    // Kelvin waits for the reply as long as --decision-timeout says; the bridge never cuts it.
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
    await new Promise((resolveListen, rejectListen) => {
      this.server.once("error", rejectListen);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", rejectListen);
        resolveListen();
      });
    });
    this.port = this.server.address().port;
    return this.endpoint;
  }

  /** True when the request carries this bridge's bearer token. */
  authorized(req) {
    const header = String(req.headers.authorization || "");
    const expected = Buffer.from(`Bearer ${this.token}`, "utf8");
    const given = Buffer.from(header, "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  handle(req, res) {
    if (!this.authorized(req)) {
      this.unauthorized = (this.unauthorized || 0) + 1;
      req.resume();
      return this.send(res, 401, { error: { message: "unauthorized" } });
    }
    const path = (req.url || "").split("?")[0];
    if (req.method === "GET" && path.endsWith("/models")) {
      return this.send(res, 200, { object: "list", data: [{ id: "esvp-bridge", object: "model" }] });
    }
    if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
      return this.send(res, 404, { error: { message: "not found" } });
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return this.send(res, 413, { error: { message: "request too large" } });
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return this.send(res, 400, { error: { message: "invalid JSON" } });
      }
      // A newer request replaces one Kelvin abandoned (its own timeout).
      if (this.pending && !this.pending.res.writableEnded) this.send(this.pending.res, 503, { error: { message: "superseded" } });
      const frame = frameFromRequest(body);
      this.requestCount += 1;
      const pending = { res, frame, receivedAt: Date.now(), index: this.requestCount };
      if (frame) this.lastFrame = frame;
      this.pending = pending;
      res.on("close", () => {
        if (this.pending === pending && !res.writableEnded) this.pending = null;
      });
      for (const waiter of [...this.waiters]) waiter.resolve(pending);
    });
  }

  send(res, status, body) {
    if (res.writableEnded) return;
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  }

  /** Resolves with the open request: at once if one is waiting, else when the next arrives. */
  waitForRequest(timeoutMs, { after = 0 } = {}) {
    if (this.pending && this.pending.index > after) return Promise.resolve(this.pending);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolveWait, rejectWait) => {
      const waiter = {
        resolve: (pending) => {
          if (pending.index <= after) return;
          cleanup();
          resolveWait(pending);
        },
        reject: (error) => {
          cleanup();
          rejectWait(error);
        },
      };
      const timer = setTimeout(() => waiter.reject(new Error(`Kelvin asked for no decision within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
      };
      this.waiters.add(waiter);
    });
  }

  /** Answers the open request with one action in Kelvin's JSON action space. */
  answer(action) {
    const pending = this.pending;
    if (!pending || pending.res.writableEnded) throw new Error("Kelvin is not waiting for a decision");
    this.pending = null;
    this.send(pending.res, 200, {
      id: `esvp-${pending.index}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "esvp-bridge",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(action) } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
    return pending.index;
  }

  /** Rejects every waiter from now on (Kelvin exited). */
  fail(error) {
    this.failure = error;
    for (const waiter of [...this.waiters]) waiter.reject(error);
  }

  async close() {
    if (this.pending && !this.pending.res.writableEnded) this.send(this.pending.res, 503, { error: { message: "session closed" } });
    this.pending = null;
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolveClose) => this.server.close(() => resolveClose()));
    this.server = null;
  }
}
