import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { URL } from "node:url";

import { ESVPReferenceSessionManager } from "./session-manager.js";

export const SERVER_NAME = "esvp-server-reference";
export const SERVER_VERSION = "0.1.0";

export async function createServer(options = {}) {
  const config = buildServerConfig(options);
  const manager = new ESVPReferenceSessionManager({
    rootDir: config.rootDir,
    transcriptVersion: config.transcriptVersion,
    trustedKeyFiles: config.trustedKeyFiles,
    managedProxyBindHost: config.managedProxyBindHost,
    managedProxyAdvertiseHost: config.managedProxyAdvertiseHost,
  });
  await manager.init();

  const server = http.createServer(async (req, res) => {
    try {
      await routeRequest(req, res, manager, config);
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      }, config, req);
    }
  });

  return { server, manager, config };
}

export async function startServer(options = {}) {
  const config = buildServerConfig(options);
  const { server, manager } = await createServer(config);
  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });

  const address = server.address();
  const resolvedPort =
    address && typeof address === "object" && "port" in address
      ? Number(address.port)
      : config.port;
  const resolvedHost =
    address && typeof address === "object" && "address" in address
      ? String(address.address)
      : config.host;

  return {
    server,
    manager,
    config,
    url: `http://${resolvedHost}:${resolvedPort}`,
  };
}

export async function stopServer(server, manager = null) {
  if (manager) await manager.close();
  if (!server) return;
  await new Promise((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) {
        rejectClose(error);
        return;
      }
      resolveClose();
    });
  });
}

function buildServerConfig(options = {}) {
  return {
    host: options.host || "127.0.0.1",
    port: Number.isFinite(options.port) ? Number(options.port) : 8787,
    rootDir: options.rootDir,
    apiToken: typeof options.apiToken === "string" && options.apiToken.trim() ? options.apiToken.trim() : null,
    maxBodyBytes: Number.isFinite(options.maxBodyBytes) ? Number(options.maxBodyBytes) : 10 * 1024 * 1024,
    corsOrigins: normalizeCorsOrigins(options.corsOrigins),
    transcriptVersion: options.transcriptVersion === "v0" ? "v0" : "v1",
    trustedKeyFiles: normalizeList(options.trustedKeyFiles),
    managedProxyBindHost:
      typeof options.managedProxyBindHost === "string" && options.managedProxyBindHost.trim()
        ? options.managedProxyBindHost.trim()
        : "127.0.0.1",
    managedProxyAdvertiseHost:
      typeof options.managedProxyAdvertiseHost === "string" && options.managedProxyAdvertiseHost.trim()
        ? options.managedProxyAdvertiseHost.trim()
        : null,
  };
}

async function routeRequest(req, res, manager, config) {
  const method = req.method || "GET";
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;

  if (method === "OPTIONS") {
    return sendNoContent(res, config, req);
  }

  if (!isPublicRoute(path) && !isAuthorized(req, config.apiToken)) {
    return sendJson(res, 401, { error: "unauthorized" }, config, req);
  }

  if (method === "GET" && path === "/") {
    return sendJson(
      res,
      200,
      {
        ok: true,
        service: SERVER_NAME,
        version: SERVER_VERSION,
        protocol: {
          name: "Entropy Session Virtualization Protocol",
          transcript_versions: ["v0", "v1"],
          writes: config.transcriptVersion,
          v1_canonicalization: "rfc8785",
          spec: "protocols/esvp/v1/README.md",
        },
        docs: {
          readme: "esvp-server-reference/README.md",
          contract: "docs/reference/esvp-public-integration-contract.md",
        },
        endpoints: [
          "GET /health",
          "GET /sessions",
          "POST /sessions",
          "GET /sessions/:id",
          "POST /sessions/:id/actions",
          "POST /sessions/:id/checkpoint",
          "POST /sessions/:id/finish",
          "GET /sessions/:id/transcript",
          "GET /sessions/:id/verification",
          "POST /transcripts",
          "POST /verify/transcript",
          "POST /verify/capsule",
          "GET /sessions/:id/artifacts",
          "GET /sessions/:id/network",
          "POST /sessions/:id/network/profile",
          "POST /sessions/:id/network/clear",
          "POST /sessions/:id/network/trace",
          "POST /sessions/:id/replay-run",
          "GET /sessions/:id/replay-consistency",
          "POST /sessions/:id/replay-validate",
          "GET /devices/adb",
          "GET /devices/ios-sim",
        ],
      },
      config,
      req
    );
  }

  if (method === "GET" && path === "/health") {
    return sendJson(
      res,
      200,
      {
        ok: true,
        service: SERVER_NAME,
        version: SERVER_VERSION,
        auth: {
          enabled: Boolean(config.apiToken),
        },
        limits: {
          max_body_bytes: config.maxBodyBytes,
        },
        managed_proxy: {
          bind_host: config.managedProxyBindHost,
          advertise_host: config.managedProxyAdvertiseHost,
        },
      },
      config,
      req
    );
  }

  if (method === "GET" && path === "/sessions") {
    return sendJson(res, 200, { sessions: manager.listSessions() }, config, req);
  }

  if (method === "POST" && path === "/sessions") {
    const body = await readJson(req, config.maxBodyBytes);
    const session = await manager.createSession(body || {});
    return sendJson(res, 201, { session }, config, req);
  }

  if (method === "POST" && (path === "/transcripts" || path === "/verify/transcript")) {
    const upload = await readTranscriptUpload(req, config.maxBodyBytes);
    if (!upload.bytes.length) {
      return sendJson(res, 400, { error: "transcript vazio" }, config, req);
    }
    if (path === "/verify/transcript") {
      // A verified transcript is a complete session: started, terminated, and of the session
      // and verdict the caller names (when it names them). Every gap fails.
      const verification = manager.verifyTranscriptUpload(upload.bytes, {
        expecting: {
          ...(upload.sessionId !== undefined ? { sessionId: upload.sessionId } : {}),
          ...(upload.status !== undefined ? { status: upload.status } : {}),
        },
      });
      return sendJson(res, verification.ok ? 200 : 422, verification, config, req);
    }
    try {
      const result = await manager.importTranscript(upload.bytes, { sessionId: upload.sessionId, meta: upload.meta });
      return sendJson(res, 201, result, config, req);
    } catch (error) {
      return sendJson(
        res,
        error?.verification ? 422 : 400,
        { error: error instanceof Error ? error.message : String(error), ...(error?.verification ? { verification: error.verification } : {}) },
        config,
        req
      );
    }
  }

  if (method === "POST" && path === "/verify/capsule") {
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const result = await manager.verifyCapsuleUpload({
        files: body.files,
        trustedKeys: body.trusted_keys,
        allowUntrusted: body.allow_untrusted === true,
      });
      const accepted = result.ok || (body.allow_untrusted === true && result.integrity === true && (result.profile ? result.profile.ok : true));
      return sendJson(res, accepted ? 200 : 422, result, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  if (method === "GET" && path === "/devices/adb") {
    try {
      const devices = await manager.listAdbDevices();
      return sendJson(res, 200, { devices }, config, req);
    } catch (error) {
      return sendJson(res, 503, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  if (method === "GET" && path === "/devices/ios-sim") {
    try {
      const devices = await manager.listIosSimDevices();
      return sendJson(res, 200, { devices }, config, req);
    } catch (error) {
      return sendJson(res, 503, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const sessionMatch = path.match(/^\/sessions\/([^/]+)$/);
  if (sessionMatch && method === "GET") {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const session = manager.getSession(sessionId);
    if (!session) {
      return sendJson(res, 404, { error: `sessão não encontrada: ${sessionId}` }, config, req);
    }
    return sendJson(res, 200, { session }, config, req);
  }

  const transcriptMatch = path.match(/^\/sessions\/([^/]+)\/transcript$/);
  if (transcriptMatch && method === "GET") {
    const sessionId = decodeURIComponent(transcriptMatch[1]);
    const format = url.searchParams.get("format") || "json";
    try {
      const data = manager.getSessionTranscript(sessionId);
      if (format === "jsonl") {
        // The exact bytes on disk: the v1 chain is only verifiable on them.
        const text = await readFile(data.transcript_file);
        return sendText(res, 200, text, "application/x-ndjson; charset=utf-8", config, req);
      }
      return sendJson(res, 200, data, config, req);
    } catch (error) {
      return sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const verificationMatch = path.match(/^\/sessions\/([^/]+)\/verification$/);
  if (verificationMatch && method === "GET") {
    const sessionId = decodeURIComponent(verificationMatch[1]);
    try {
      const result = await manager.verifySession(sessionId);
      return sendJson(res, 200, result, config, req);
    } catch (error) {
      return sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const artifactsListMatch = path.match(/^\/sessions\/([^/]+)\/artifacts$/);
  if (artifactsListMatch && method === "GET") {
    const sessionId = decodeURIComponent(artifactsListMatch[1]);
    try {
      const artifacts = manager.listSessionArtifacts(sessionId);
      return sendJson(res, 200, { session_id: sessionId, artifacts }, config, req);
    } catch (error) {
      return sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const artifactFileMatch = path.match(/^\/sessions\/([^/]+)\/artifacts\/(.+)$/);
  if (artifactFileMatch && method === "GET") {
    const sessionId = decodeURIComponent(artifactFileMatch[1]);
    const artifactPath = decodeURIComponent(artifactFileMatch[2]);
    try {
      const resolved = manager.resolveSessionArtifactPath(sessionId, artifactPath);
      const fileStats = await stat(resolved.absPath);
      if (!fileStats.isFile()) {
        return sendJson(res, 404, { error: "artifact is not a file" }, config, req);
      }
      const body = await readFile(resolved.absPath);
      return sendBuffer(res, 200, body, guessContentType(resolved.path), config, req, {
        "x-artifact-path": resolved.path,
      });
    } catch (error) {
      return sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const actionsMatch = path.match(/^\/sessions\/([^/]+)\/actions$/);
  if (actionsMatch && method === "POST") {
    const sessionId = decodeURIComponent(actionsMatch[1]);
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const result = await manager.runActions(sessionId, body.actions, {
        checkpointAfterEach: body.checkpointAfterEach,
        finish: body.finish,
        captureLogcat: body.captureLogcat,
      });
      return sendJson(res, 200, result, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const finishMatch = path.match(/^\/sessions\/([^/]+)\/finish$/);
  if (finishMatch && method === "POST") {
    const sessionId = decodeURIComponent(finishMatch[1]);
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const session = await manager.finishSession(sessionId, {
        captureLogcat: body.captureLogcat,
      });
      return sendJson(res, 200, { session }, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const checkpointMatch = path.match(/^\/sessions\/([^/]+)\/checkpoint$/);
  if (checkpointMatch && method === "POST") {
    const sessionId = decodeURIComponent(checkpointMatch[1]);
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const checkpoint = await manager.captureCheckpoint(sessionId, body.label);
      return sendJson(res, 200, { checkpoint }, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const replayValidateMatch = path.match(/^\/sessions\/([^/]+)\/replay-validate$/);
  if (replayValidateMatch && method === "POST") {
    const sessionId = decodeURIComponent(replayValidateMatch[1]);
    try {
      const validation = manager.validateSessionReplay(sessionId);
      const status = validation.ok ? 200 : validation.supported ? 409 : 422;
      return sendJson(res, status, validation, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const replayConsistencyMatch = path.match(/^\/sessions\/([^/]+)\/replay-consistency$/);
  if (replayConsistencyMatch && method === "GET") {
    const sessionId = decodeURIComponent(replayConsistencyMatch[1]);
    try {
      const result = manager.analyzeReplayConsistency(sessionId);
      return sendJson(res, 200, result, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const replayRunMatch = path.match(/^\/sessions\/([^/]+)\/replay-run$/);
  if (replayRunMatch && method === "POST") {
    const sessionId = decodeURIComponent(replayRunMatch[1]);
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const result = await manager.replaySessionToNewSession(sessionId, {
        executor: body.executor,
        deviceId: body.deviceId ?? body.device_id,
        captureLogcat: body.captureLogcat,
        meta: body.meta,
      });
      return sendJson(res, 200, result, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const networkMatch = path.match(/^\/sessions\/([^/]+)\/network$/);
  if (networkMatch && method === "GET") {
    const sessionId = decodeURIComponent(networkMatch[1]);
    try {
      const result = manager.getSessionNetwork(sessionId);
      return sendJson(res, 200, result, config, req);
    } catch (error) {
      return sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const networkProfileMatch = path.match(/^\/sessions\/([^/]+)\/network\/profile$/);
  if (networkProfileMatch && method === "POST") {
    const sessionId = decodeURIComponent(networkProfileMatch[1]);
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const result = await manager.configureSessionNetwork(sessionId, body);
      return sendJson(res, 200, result, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const networkClearMatch = path.match(/^\/sessions\/([^/]+)\/network\/clear$/);
  if (networkClearMatch && method === "POST") {
    const sessionId = decodeURIComponent(networkClearMatch[1]);
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const result = await manager.clearSessionNetwork(sessionId, body);
      return sendJson(res, 200, result, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  const networkTraceMatch = path.match(/^\/sessions\/([^/]+)\/network\/trace$/);
  if (networkTraceMatch && method === "POST") {
    const sessionId = decodeURIComponent(networkTraceMatch[1]);
    const body = (await readJson(req, config.maxBodyBytes)) || {};
    try {
      const result = await manager.attachSessionNetworkTrace(sessionId, body);
      return sendJson(res, 201, result, config, req);
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, config, req);
    }
  }

  return sendJson(res, 404, { error: "not found" }, config, req);
}

async function readBody(req, maxBodyBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      throw new Error(`request body excede o limite de ${maxBodyBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * A transcript upload: the raw JSONL bytes (content-type application/x-ndjson,
 * application/jsonl or text/plain; session id in ?session_id=), or a JSON object
 * {transcript: "<jsonl text>", session_id?, status?, meta?}.
 */
async function readTranscriptUpload(req, maxBodyBytes) {
  const url = new URL(req.url || "/", "http://localhost");
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  const body = await readBody(req, maxBodyBytes);
  if (contentType.startsWith("application/json")) {
    let parsed;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch (error) {
      throw new Error(`invalid json body: ${error.message}`);
    }
    if (!parsed || typeof parsed.transcript !== "string") {
      throw new Error("body JSON precisa de transcript (texto JSONL)");
    }
    return {
      bytes: Buffer.from(parsed.transcript, "utf8"),
      sessionId: typeof parsed.session_id === "string" ? parsed.session_id : undefined,
      status: typeof parsed.status === "string" ? parsed.status : undefined,
      meta: parsed.meta,
    };
  }
  return {
    bytes: body,
    sessionId: url.searchParams.get("session_id") || undefined,
    status: url.searchParams.get("status") || undefined,
    meta: undefined,
  };
}

async function readJson(req, maxBodyBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      throw new Error(`request body excede o limite de ${maxBodyBytes} bytes`);
    }
    chunks.push(chunk);
  }

  if (!chunks.length) return null;
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid json body: ${error.message}`);
  }
}

function isPublicRoute(path) {
  return path === "/" || path === "/health";
}

function isAuthorized(req, apiToken) {
  if (!apiToken) return true;
  const authHeader = String(req.headers.authorization || "").trim();
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice("Bearer ".length) === apiToken;
  }
  const rawToken = String(req.headers["x-esvp-token"] || "").trim();
  return rawToken === apiToken;
}

function normalizeList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeCorsOrigins(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveAllowedOrigin(req, config) {
  const origin = String(req.headers.origin || "").trim();
  if (!origin || config.corsOrigins.length === 0) return null;
  if (config.corsOrigins.includes("*")) return "*";
  return config.corsOrigins.includes(origin) ? origin : null;
}

function applyCommonHeaders(res, config, req, extraHeaders = {}) {
  const allowedOrigin = resolveAllowedOrigin(req, config);
  const headers = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    ...extraHeaders,
  };

  if (allowedOrigin) {
    headers["access-control-allow-origin"] = allowedOrigin;
    headers["access-control-allow-methods"] = "GET,POST,OPTIONS";
    headers["access-control-allow-headers"] = "authorization,content-type,x-esvp-token";
    headers["vary"] = "Origin";
  }

  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }
}

function sendJson(res, status, body, config, req) {
  const text = JSON.stringify(body, null, 2);
  applyCommonHeaders(res, config, req, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.writeHead(status);
  res.end(text);
}

function sendText(res, status, text, contentType, config, req) {
  applyCommonHeaders(res, config, req, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(text),
  });
  res.writeHead(status);
  res.end(text);
}

function sendBuffer(res, status, body, contentType, config, req, extraHeaders = {}) {
  applyCommonHeaders(res, config, req, {
    "content-type": contentType,
    "content-length": body.byteLength,
    ...extraHeaders,
  });
  res.writeHead(status);
  res.end(body);
}

function sendNoContent(res, config, req) {
  applyCommonHeaders(res, config, req, {
    "content-length": "0",
  });
  res.writeHead(204);
  res.end();
}

function guessContentType(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js" || ext === ".mjs") return "text/javascript; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".jsonl" || ext === ".ndjson") return "application/x-ndjson; charset=utf-8";
  if (ext === ".xml") return "application/xml; charset=utf-8";
  if (ext === ".txt" || ext === ".log") return "text/plain; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".mp4") return "video/mp4";
  return "application/octet-stream";
}
