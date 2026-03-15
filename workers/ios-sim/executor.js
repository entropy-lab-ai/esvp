import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { sha256Hex, stableStringify } from "../../runtime/reference/util.js";
import { describeExistingArtifactFile } from "../common/storage.js";

const execFileAsync = promisify(execFile);

function nowMs() {
  return Date.now();
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function summarizeError(error) {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

export class IosSimExecutor {
  constructor(options = {}) {
    this.kind = "ios-sim";
    this.target = "ios_simulator";
    this.xcrunPath = options.xcrunPath || "xcrun";
    this.defaultTimeoutMs = options.defaultTimeoutMs || 20000;
    this.networkCapabilities = {
      proxy: false,
      connectivity: false,
      delay: false,
      loss: false,
      trace_attach: true
    };
  }

  async startSession({ runDir, target = this.target, deviceId = null, meta = {} }) {
    await mkdir(resolve(runDir, "artifacts"), { recursive: true });
    await this.ensureXcrunAvailable();

    const resolvedDevice = deviceId ? await this.getDevice(deviceId) : await this.getBootedDevice();
    if (!resolvedDevice) {
      throw new Error("nenhum iOS Simulator bootado encontrado; informe deviceId ou inicialize um Simulator");
    }

    await this.ensureDeviceBooted(resolvedDevice.id);

    return {
      kind: this.kind,
      target,
      runDir,
      deviceId: resolvedDevice.id,
      meta,
      selectorResolver: null,
      startedAtWallMs: nowMs(),
      state: {
        clockMs: 0,
        stepCounter: 0,
        artifactCounter: 0,
        appId: null,
        lastUiHash: null,
        lastScreenHash: null,
        lastAction: null,
        lastActionAtWall: nowMs()
      }
    };
  }

  async executeAction(sessionContext, action) {
    const state = sessionContext.state;
    this.syncStateClockToWall(sessionContext);
    const events = [
      {
        t: state.clockMs,
        type: "action",
        name: action.name,
        args: action.args || {}
      }
    ];

    state.stepCounter += 1;
    const startedWall = nowMs();

    try {
      const actionResult = await this.runAction(sessionContext, action);
      this.bumpClock(state, startedWall);

      if (Array.isArray(actionResult?.events) && actionResult.events.length) {
        for (const event of actionResult.events) {
          event.t = state.clockMs;
          events.push(event);
        }
      }

      if (action.checkpointAfter) {
        const checkpoint = await this.captureCheckpoint(sessionContext, action.checkpointLabel || action.name);
        events.push(checkpoint);
      }

      return {
        events,
        status: "ok"
      };
    } catch (error) {
      this.bumpClock(state, startedWall);
      const failureEvents = await this.captureFailureArtifacts(sessionContext, error);
      events.push(...failureEvents);
      return {
        events,
        status: "failed",
        error: summarizeError(error)
      };
    }
  }

  async captureCheckpoint(sessionContext, label) {
    const state = sessionContext.state;
    const screenshot = await this.captureTransientScreenshot(sessionContext);
    const screenHash = sha256Hex(screenshot);
    const uiHash = screenHash;
    state.lastScreenHash = screenHash;
    state.lastUiHash = uiHash;

    const stateHash = sha256Hex(
      stableStringify({
        deviceId: sessionContext.deviceId,
        appId: state.appId,
        stepCounter: state.stepCounter,
        clockMs: state.clockMs,
        lastAction: state.lastAction,
        uiHash,
        screenHash
      })
    );

    return {
      t: state.clockMs,
      type: "checkpoint",
      ...(label ? { label } : {}),
      ui_hash: uiHash,
      screen_hash: screenHash,
      state_hash: stateHash
    };
  }

  async finishSession() {
    return { status: "ok", events: [] };
  }

  async listDevices() {
    await this.ensureXcrunAvailable();
    const { stdout } = await execFileAsync(this.xcrunPath, ["simctl", "list", "devices", "-j"], {
      timeout: this.defaultTimeoutMs
    });
    const data = JSON.parse(stdout || "{}");
    const devices = [];
    for (const [runtime, entries] of Object.entries(data.devices || {})) {
      const runtimeName = String(runtime || "");
      const osVersion = inferIosVersionFromRuntime(runtimeName);
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry?.isAvailable === false) continue;
        devices.push({
          id: entry.udid,
          name: entry.name,
          state: normalizeSimulatorState(entry.state),
          runtime: runtimeName,
          os_version: osVersion,
          available: entry?.isAvailable !== false
        });
      }
    }
    return devices.sort((a, b) => {
      if (a.state === "Booted" && b.state !== "Booted") return -1;
      if (a.state !== "Booted" && b.state === "Booted") return 1;
      return `${a.name} ${a.os_version || ""}`.localeCompare(`${b.name} ${b.os_version || ""}`);
    });
  }

  async configureNetwork(sessionContext, profile = {}) {
    sessionContext.networkProfile = profile;
    if (profile.capture?.mode === "esvp-managed-proxy" && profile.proxy?.host && Number.isFinite(profile.proxy?.port)) {
      return {
        supported: false,
        applied: false,
        profile,
        capabilities: this.networkCapabilities,
        warnings: [
          "ios-sim registrou o endpoint do proxy gerenciado pelo ESVP no bundle; a aplicação do proxy no Simulator ainda depende de configuração externa/App Lab"
        ]
      };
    }
    return {
      supported: false,
      applied: false,
      profile,
      capabilities: this.networkCapabilities,
      warnings: [
        "ios-sim ainda não aplica proxy/fault injection no runtime; perfil foi registrado no bundle para integração via proxy externo/AppLab"
      ]
    };
  }

  async clearNetwork(sessionContext) {
    sessionContext.networkProfile = null;
    return {
      supported: false,
      cleared: true,
      capabilities: this.networkCapabilities,
      warnings: [
        "ios-sim não tinha mutação de rede aplicada no runtime; perfil registrado foi limpo do contexto da sessão"
      ]
    };
  }

  async runAction(sessionContext, action) {
    const name = action.name;
    const args = action.args || {};
    const state = sessionContext.state;
    state.lastAction = name;
    state.lastActionAtWall = nowMs();

    switch (name) {
      case "launch": {
        if (!args.appId) throw new Error("launch requires args.appId");
        const appId = String(args.appId);
        state.appId = appId;
        await this.launchApp(sessionContext, appId);
        return;
      }

      case "terminate": {
        const appId = String(args.appId || state.appId || "").trim();
        if (!appId) throw new Error("terminate requires args.appId or launched app");
        await this.execSimctl(["terminate", sessionContext.deviceId, appId], { timeoutMs: 10000 });
        if (state.appId === appId) state.appId = null;
        return;
      }

      case "openUrl": {
        const value = String(args.url || args.value || "").trim();
        if (!value) throw new Error("openUrl requires args.url");
        await this.execSimctl(["openurl", sessionContext.deviceId, value], { timeoutMs: 10000 });
        return;
      }

      case "wait": {
        const ms = Number(args.ms ?? 0);
        if (!Number.isFinite(ms) || ms < 0) throw new Error("wait requires non-negative ms");
        await sleep(ms);
        return;
      }

      case "screenshot":
        return { events: [await this.captureScreenshotArtifact(sessionContext, { reason: "action" })] };

      case "screenrecord":
        return { events: [await this.captureVideoArtifact(sessionContext, args, { reason: "action" })] };

      case "network.configure":
        await this.configureNetwork(sessionContext, args);
        return;

      case "network.clear":
        await this.clearNetwork(sessionContext);
        return;

      default:
        throw new Error(`Unsupported action for ios-sim executor: ${name}`);
    }
  }

  async captureFailureArtifacts(sessionContext, error) {
    const state = sessionContext.state;
    const events = [];
    try {
      events.push(await this.captureScreenshotArtifact(sessionContext, { failure: true }));
    } catch {
      // best effort
    }
    try {
      events.push(await this.captureSessionContextArtifact(sessionContext, error));
    } catch {
      // best effort
    }
    for (const event of events) {
      event.t = state.clockMs;
    }
    return events;
  }

  async captureScreenshotArtifact(sessionContext, meta = {}) {
    const state = sessionContext.state;
    state.artifactCounter += 1;
    const relativePath = `artifacts/${String(state.artifactCounter).padStart(3, "0")}-ios-screenshot.png`;
    const absPath = resolve(sessionContext.runDir, relativePath);
    await this.execSimctl(["io", sessionContext.deviceId, "screenshot", absPath], { timeoutMs: 15000 });
    const described = await describeExistingArtifactFile(absPath);
    state.lastScreenHash = described.sha256;
    state.lastUiHash = described.sha256;
    return {
      t: state.clockMs,
      type: "artifact",
      kind: "screenshot",
      path: relativePath,
      sha256: described.sha256,
      bytes: described.bytes,
      ...(Object.keys(meta).length ? { meta } : {})
    };
  }

  async captureSessionContextArtifact(sessionContext, error) {
    const state = sessionContext.state;
    state.artifactCounter += 1;
    const relativePath = `artifacts/${String(state.artifactCounter).padStart(3, "0")}-ios-session-context.json`;
    const absPath = resolve(sessionContext.runDir, relativePath);
    const content = Buffer.from(
      `${JSON.stringify(
        {
          device_id: sessionContext.deviceId,
          target: sessionContext.target,
          app_id: state.appId || null,
          error: summarizeError(error),
          captured_at: new Date().toISOString()
        },
        null,
        2
      )}\n`,
      "utf8"
    );
    await mkdir(resolve(sessionContext.runDir, "artifacts"), { recursive: true });
    await writeFile(absPath, content);
    const described = await describeExistingArtifactFile(absPath);
    return {
      t: state.clockMs,
      type: "artifact",
      kind: "debug_asset",
      path: relativePath,
      sha256: described.sha256,
      bytes: described.bytes,
      meta: {
        debug_asset_kind: "ios_session_context",
        framework: "simctl",
        label: "ios-session-context"
      }
    };
  }

  async captureTransientScreenshot(sessionContext) {
    const tempPath = resolve(sessionContext.runDir, `.tmp-ios-checkpoint-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
    await this.execSimctl(["io", sessionContext.deviceId, "screenshot", tempPath], { timeoutMs: 15000 });
    try {
      return await readFile(tempPath);
    } finally {
      await unlink(tempPath).catch(() => {});
    }
  }

  async captureVideoArtifact(sessionContext, args = {}, meta = {}) {
    const state = sessionContext.state;
    state.artifactCounter += 1;
    const seconds = clampNumber(Number(args.seconds ?? args.durationSec ?? args.timeLimitSec ?? 10), 1, 180);
    const relativePath = `artifacts/${String(state.artifactCounter).padStart(3, "0")}-ios-video.mp4`;
    const absPath = resolve(sessionContext.runDir, relativePath);

    await mkdir(resolve(sessionContext.runDir, "artifacts"), { recursive: true });

    const child = spawn(this.xcrunPath, ["simctl", "io", sessionContext.deviceId, "recordVideo", absPath], {
      stdio: ["ignore", "ignore", "pipe"]
    });

    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk || "");
    });

    await sleep(seconds * 1000);
    child.kill("SIGINT");

    const exitCode = await new Promise((resolveExit, rejectExit) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
      }, 5000);
      child.once("error", (error) => {
        clearTimeout(timeout);
        rejectExit(error);
      });
      child.once("close", (code) => {
        clearTimeout(timeout);
        resolveExit(code ?? 0);
      });
    });

    if (exitCode !== 0 && exitCode !== null) {
      throw new Error(stderr.trim() || `recordVideo failed with code ${exitCode}`);
    }

    const described = await describeExistingArtifactFile(absPath);
    return {
      t: state.clockMs,
      type: "artifact",
      kind: "video",
      path: relativePath,
      sha256: described.sha256,
      bytes: described.bytes,
      ...(Object.keys(meta).length
        ? {
            meta: {
              ...meta,
              seconds
            }
          }
        : {
            meta: { seconds }
          })
    };
  }

  async ensureXcrunAvailable() {
    if (process.platform !== "darwin") {
      throw new Error("ios-sim executor requer macOS");
    }
    await execFileAsync(this.xcrunPath, ["simctl", "help"], { timeout: 10000 });
  }

  async getBootedDevice() {
    const devices = await this.listDevices();
    return devices.find((device) => device.state === "Booted") || null;
  }

  async getDevice(deviceId) {
    const devices = await this.listDevices();
    return devices.find((device) => device.id === deviceId) || null;
  }

  async ensureDeviceBooted(deviceId) {
    const device = await this.getDevice(deviceId);
    if (!device) {
      throw new Error(`iOS Simulator não encontrado: ${deviceId}`);
    }
    if (device.state === "Booted") return device;
    await this.execSimctl(["boot", deviceId], { timeoutMs: 30000, allowAlreadyBooted: true });
    await this.execSimctl(["bootstatus", deviceId, "-b"], { timeoutMs: 120000 });
    return this.getDevice(deviceId);
  }

  async launchApp(sessionContext, appId) {
    try {
      await this.execSimctl(["launch", "--terminate-running-process", sessionContext.deviceId, appId], {
        timeoutMs: 30000
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("unrecognized option")) {
        await this.execSimctl(["launch", sessionContext.deviceId, appId], { timeoutMs: 30000 });
        return;
      }
      throw error;
    }
  }

  async execSimctl(args, options = {}) {
    const timeoutMs = options.timeoutMs || this.defaultTimeoutMs;
    try {
      const { stdout } = await execFileAsync(this.xcrunPath, ["simctl", ...args], { timeout: timeoutMs });
      return stdout;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.allowAlreadyBooted && /Unable to boot device in current state: Booted/i.test(message)) {
        return "";
      }
      throw error;
    }
  }

  syncStateClockToWall(sessionContext) {
    const state = sessionContext.state;
    const elapsed = Math.max(0, nowMs() - sessionContext.startedAtWallMs);
    state.clockMs = Math.max(state.clockMs, elapsed);
  }

  bumpClock(state, startedWall) {
    const elapsed = Math.max(0, nowMs() - startedWall);
    state.clockMs += elapsed;
  }
}

function inferIosVersionFromRuntime(runtimeName) {
  const match = String(runtimeName || "").match(/iOS[- ](\d+(?:[-.]\d+)*)/i);
  return match ? match[1].replace(/-/g, ".") : null;
}

function normalizeSimulatorState(state) {
  const value = String(state || "").trim();
  if (!value) return "Unknown";
  return value;
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}
