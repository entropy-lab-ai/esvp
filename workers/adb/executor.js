import { execFile, spawn } from "node:child_process";
import { mkdir, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

import {
  buildCrashClipArtifactsFromVideoChunks,
  buildCrashClipArtifactsFromLocalVideo,
  normalizeCrashClipConfig
} from "../../runtime/crash-clip.js";
import { sha256Hex, stableStringify } from "../../runtime/reference/util.js";
import { describeExistingArtifactFile, writeArtifactContent } from "../common/storage.js";

const execFileAsync = promisify(execFile);

function nowMs() {
  return Date.now();
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export class AdbExecutor {
  constructor(options = {}) {
    this.kind = "adb";
    this.target = "android_device";
    this.adbPath = options.adbPath || "adb";
    this.defaultTimeoutMs = options.defaultTimeoutMs || 15000;
    this.networkCapabilities = {
      proxy: true,
      connectivity: true,
      delay: false,
      loss: false,
      trace_attach: true
    };
  }

  async startSession({ sessionId, runDir, target = this.target, deviceId = null, meta = {} }) {
    await mkdir(resolve(runDir, "artifacts"), { recursive: true });
    await this.ensureAdbAvailable();
    if (deviceId) {
      await this.execAdb(["-s", deviceId, "get-state"], { timeoutMs: 5000 });
    }

    const context = {
      kind: this.kind,
      target,
      runDir,
      deviceId,
      meta,
      selectorResolver: buildSelectorResolverFromMeta(meta),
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

    try {
      await this.clearLogcat(context);
    } catch {
      // Non-fatal for POC.
    }

    return context;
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
        const cp = await this.captureCheckpoint(sessionContext, action.checkpointLabel || action.name);
        events.push(cp);
      }

      return { events, status: "ok" };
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
    const [uiXml, screenshot] = await Promise.all([
      this.getUiXml(sessionContext),
      this.getScreenshot(sessionContext)
    ]);

    const uiHash = sha256Hex(uiXml);
    const screenHash = sha256Hex(screenshot);
    state.lastUiHash = uiHash;
    state.lastScreenHash = screenHash;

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

  async finishSession(sessionContext, options = {}) {
    const events = [];
    if (options.captureLogcat !== false) {
      try {
        const artifact = await this.captureLogcatArtifact(sessionContext, { reason: "finish" });
        events.push(artifact);
      } catch {
        // Non-fatal in POC.
      }
    }
    return { status: "ok", events };
  }

  async configureNetwork(sessionContext, profile = {}) {
    const applied = [];
    const unsupported = [];
    const warnings = [];

    if (profile.connectivity === "offline") {
      await this.setDeviceConnectivity(sessionContext, "offline");
      applied.push("offline");
    } else if (profile.connectivity === "online" || profile.connectivity === "reset") {
      await this.setDeviceConnectivity(sessionContext, "online");
      applied.push(profile.connectivity);
    }

    if (profile.proxy?.host && Number.isFinite(profile.proxy?.port) && profile.proxy.port > 0) {
      await this.setHttpProxy(sessionContext, profile.proxy);
      applied.push("proxy");
    } else if (profile.proxy === null && profile.connectivity === "reset") {
      await this.clearHttpProxy(sessionContext);
      applied.push("proxy_cleared");
    }

    if (profile.faults?.delay_ms != null) unsupported.push("faults.delay_ms");
    if (profile.faults?.timeout === true) unsupported.push("faults.timeout");
    if (profile.faults?.offline_partial === true) unsupported.push("faults.offline_partial");
    if (profile.faults?.status_code != null) unsupported.push("faults.status_code");
    if (profile.faults?.body_patch != null) unsupported.push("faults.body_patch");
    if (profile.capture?.enabled === true && profile.capture?.mode !== "esvp-managed-proxy") {
      warnings.push("capture.enabled foi registrado no bundle, mas o proxy HTTP externo ainda precisa anexar os traces via /network/trace");
    }
    if (unsupported.length && profile.capture?.mode !== "esvp-managed-proxy") {
      warnings.push("fault injection avançado ainda depende de proxy externo; apenas proxy HTTP global e online/offline foram aplicados no ADB");
    }

    sessionContext.networkProfile = profile;
    return {
      supported: true,
      applied: applied.length > 0,
      applied_features: applied,
      unsupported_features: unsupported,
      warnings,
      capabilities: this.networkCapabilities,
      profile
    };
  }

  async clearNetwork(sessionContext) {
    await this.clearHttpProxy(sessionContext);
    await this.setDeviceConnectivity(sessionContext, "online");
    sessionContext.networkProfile = null;
    return {
      supported: true,
      cleared: true,
      capabilities: this.networkCapabilities,
      warnings: []
    };
  }

  async armMonitor(sessionContext, options = {}) {
    const state = sessionContext.state;
    const appId = String(options.appId || options.app_id || "").trim();
    if (!appId) {
      throw new Error("armMonitor requires appId");
    }

    const launch = options.launch === true;
    state.appId = appId;
    state.lastAction = "monitor.arm";
    state.lastActionAtWall = nowMs();
    sessionContext.appProcessWatcher = createAppProcessWatcher({
      awaitFirstSeen: !launch,
      source: "monitor"
    });

    if (launch) {
      await this.launchApp(sessionContext, appId);
    }

    let appRunning = null;
    try {
      appRunning = await this.isAppProcessRunning(sessionContext, appId);
      if (appRunning && sessionContext.appProcessWatcher) {
        sessionContext.appProcessWatcher.hasSeenRunning = true;
        sessionContext.appProcessWatcher.awaitFirstSeen = false;
        sessionContext.appProcessWatcher.lastSeenRunningAtWallMs = nowMs();
      }
    } catch {
      // Non-fatal for arming; pollSession will retry.
    }

    return {
      armed: true,
      app_id: appId,
      launch,
      app_running: appRunning,
      awaiting_first_seen: Boolean(sessionContext.appProcessWatcher?.awaitFirstSeen)
    };
  }

  async disarmMonitor(sessionContext) {
    const state = sessionContext.state;
    const previousAppId = state?.appId || null;
    state.appId = null;
    state.lastAction = "monitor.disarm";
    state.lastActionAtWall = nowMs();
    sessionContext.appProcessWatcher = createAppProcessWatcher({
      awaitFirstSeen: false,
      source: "monitor"
    });
    sessionContext.appProcessWatcher.crashReported = false;
    return {
      armed: false,
      previous_app_id: previousAppId
    };
  }

  async pollSession(sessionContext) {
    const state = sessionContext.state;
    if (!state?.appId) {
      return { status: "ok", app_running: null };
    }

    const watcher = (sessionContext.appProcessWatcher ||= {
      lastPollWallMs: 0,
      lastSeenRunningAtWallMs: 0,
      consecutiveNotRunning: 0,
      crashReported: false
    });
    if (watcher.crashReported) {
      return { status: "ok", app_running: false, already_reported: true };
    }

    const nowWall = nowMs();
    if (nowWall - watcher.lastPollWallMs < 700) {
      return { status: "ok", skipped: true, reason: "poll_throttled" };
    }
    watcher.lastPollWallMs = nowWall;

    let appRunning;
    try {
      appRunning = await this.isAppProcessRunning(sessionContext, state.appId);
    } catch (error) {
      return {
        status: "ok",
        poll_error: error instanceof Error ? error.message : String(error)
      };
    }

    if (appRunning) {
      watcher.lastSeenRunningAtWallMs = nowWall;
      watcher.hasSeenRunning = true;
      watcher.awaitFirstSeen = false;
      watcher.consecutiveNotRunning = 0;
      return { status: "ok", app_running: true };
    }

    if (watcher.awaitFirstSeen && !watcher.hasSeenRunning) {
      watcher.consecutiveNotRunning = 0;
      return {
        status: "ok",
        app_running: false,
        waiting_for_first_seen: true
      };
    }

    watcher.consecutiveNotRunning += 1;
    const elapsedSinceAction = Math.max(0, nowWall - (state.lastActionAtWall || nowWall));
    if (watcher.consecutiveNotRunning < 2 || elapsedSinceAction < 1200) {
      return {
        status: "ok",
        app_running: false,
        pending_confirmation: true,
        consecutive_not_running: watcher.consecutiveNotRunning
      };
    }

    watcher.crashReported = true;
    this.syncStateClockToWall(sessionContext);
    const error = new Error(`app process não está rodando: ${state.appId} (encerrado inesperadamente)`);
    const events = await this.captureFailureArtifacts(sessionContext, error);
    return {
      status: "failed",
      error: summarizeError(error),
      events,
      app_running: false,
      crash_detected_by: "adb_pidof_poll"
    };
  }

  async startCrashClipCapture(sessionContext, configInput = {}) {
    const state = sessionContext.state;
    if (sessionContext.crashClipCapture?.active) {
      return {
        started: false,
        error: "crash clip capture já está ativa"
      };
    }

    const config = normalizeCrashClipConfig(configInput, {
      enabled: true,
      pre_seconds: 8,
      post_seconds: 3
    });
    if (!config.enabled) {
      return { started: false, skipped: true, reason: "disabled" };
    }

    if (config.strategy !== "single") {
      return this.startCrashClipChunkLoopCapture(sessionContext, config);
    }

    const remotePath = `/sdcard/entropy-poc-crash-buffer-${Date.now()}.mp4`;
    try {
      await this.execAdbForSession(sessionContext, ["shell", "rm", "-f", remotePath], { timeoutMs: 5000 });
    } catch {
      // ignore
    }

    const child = this.spawnAdbForSession(sessionContext, [
      "shell",
      "screenrecord",
      "--time-limit",
      "180",
      remotePath
    ]);

    const capture = {
      active: true,
      remotePath,
      startedAtWallMs: nowMs(),
      startedAtClockMs: state.clockMs,
      config,
      child
    };
    sessionContext.crashClipCapture = capture;

    return {
      started: true,
      remote_path: remotePath,
      pre_seconds: config.pre_seconds,
      post_seconds: config.post_seconds
    };
  }

  async startCrashClipChunkLoopCapture(sessionContext, config) {
    const state = sessionContext.state;
    const chunkSeconds = Math.max(2, Math.min(10, Number(config?.chunk_seconds || 4)));
    // Keep at least one extra chunk as safety margin so trimming can still recover the
    // full pre-window when chunk durations drift slightly above their nominal time.
    const safetySeconds = Math.max(6, chunkSeconds + 2);
    const bufferTargetMs = Math.max(
      16000,
      Math.round((config.pre_seconds + config.post_seconds + safetySeconds) * 1000)
    );
    const capture = {
      active: true,
      mode: "chunk_loop",
      config,
      stopRequested: false,
      startedAtWallMs: nowMs(),
      startedAtClockMs: state.clockMs,
      chunks: [],
      chunkSeq: 0,
      prunedChunkCount: 0,
      chunkErrors: [],
      bufferTargetMs,
      loopStartedAtWallMs: nowMs(),
      loopPromise: null
    };
    capture.loopPromise = this.runCrashClipChunkLoop(sessionContext, capture).catch((error) => {
      capture.loopError = error instanceof Error ? error.message : String(error);
      capture.active = false;
      return { ok: false, error: capture.loopError };
    });
    sessionContext.crashClipCapture = capture;

    return {
      started: true,
      mode: "chunk_loop",
      pre_seconds: config.pre_seconds,
      post_seconds: config.post_seconds,
      chunk_seconds: chunkSeconds,
      buffer_target_ms: bufferTargetMs
    };
  }

  async stopCrashClipCapture(sessionContext, options = {}) {
    const capture = sessionContext.crashClipCapture;
    if (!capture?.active) {
      sessionContext.crashClipCapture = null;
      return { stopped: false, skipped: true, reason: "no_active_capture" };
    }

    if (capture.mode === "chunk_loop") {
      capture.stopRequested = true;
      const loopResult = await settleLoopPromise(capture.loopPromise);
      const deleted = await this.cleanupCrashClipChunkFiles(capture);
      sessionContext.crashClipCapture = null;
      return {
        stopped: true,
        discarded: true,
        mode: "chunk_loop",
        chunks_retained: capture.chunks.length,
        chunks_pruned: capture.prunedChunkCount || 0,
        chunks_deleted: deleted,
        chunk_errors: capture.chunkErrors || [],
        loop: loopResult
      };
    }

    const stopResult = await stopSpawnedAdbScreenrecord(capture.child, {
      graceMs: Number(options.graceMs ?? 5000)
    });
    capture.active = false;
    capture.stoppedAtWallMs = nowMs();
    capture.stopResult = stopResult;

    try {
      await this.execAdbForSession(sessionContext, ["shell", "rm", "-f", capture.remotePath], { timeoutMs: 5000 });
    } catch {
      // ignore cleanup failure
    }

    sessionContext.crashClipCapture = null;
    return {
      stopped: true,
      discarded: true,
      remote_path: capture.remotePath,
      stop: stopResult
    };
  }

  async finalizeCrashClipCaptureOnFailure(sessionContext, options = {}) {
    const state = sessionContext.state;
    const capture = sessionContext.crashClipCapture;
    if (!capture?.active) {
      sessionContext.crashClipCapture = null;
      return {
        generated: false,
        events: [],
        error: "crash clip capture não estava ativa"
      };
    }

    const cfg = normalizeCrashClipConfig(
      {
        enabled: true,
        pre_seconds: options.pre_seconds,
        post_seconds: options.post_seconds
      },
      capture.config || { enabled: true, pre_seconds: 8, post_seconds: 3 }
    );

    if (capture.mode === "chunk_loop") {
      const postStartWall = nowMs();
      await sleep(cfg.post_seconds * 1000);
      this.bumpClock(state, postStartWall);

      capture.stopRequested = true;
      const loopResult = await settleLoopPromise(capture.loopPromise);
      const failureTMs = Number.isInteger(options.failure_t_ms) ? options.failure_t_ms : state.clockMs;
      const sourceIndex = state.artifactCounter + 1;
      const chunksSnapshot = [...(capture.chunks || [])];
      sessionContext.crashClipCapture = null;

      if (!chunksSnapshot.length) {
        return {
          generated: false,
          events: [],
          error: capture.loopError || "chunk loop sem chunks disponíveis",
          mode: "chunk_loop",
          loop: loopResult
        };
      }

      const built = await buildCrashClipArtifactsFromVideoChunks({
        runDir: sessionContext.runDir,
        nextArtifactIndex: sourceIndex,
        chunks: chunksSnapshot.map((chunk) => ({
          abs_path: chunk.localAbsPath,
          seq: chunk.seq,
          started_at_wall_ms: chunk.startedAtWallMs,
          ended_at_wall_ms: chunk.endedAtWallMs,
          duration_ms: chunk.durationMs,
          source: "adb_chunk"
        })),
        captureStartedAtWallMs: capture.startedAtWallMs,
        captureStartedAtClockMs: capture.startedAtClockMs,
        failureTMs,
        preSeconds: cfg.pre_seconds,
        postSeconds: cfg.post_seconds
      });

      const events = built.artifacts.map((artifact) => ({
        t: state.clockMs,
        type: "artifact",
        kind: artifact.kind,
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
        ...(artifact.meta && Object.keys(artifact.meta).length ? { meta: artifact.meta } : {})
      }));

      state.artifactCounter += built.artifacts.length;
      await this.cleanupCrashClipChunkFiles(capture);

      return {
        generated: true,
        events,
        mode: "chunk_loop",
        clip_window: built.clip_window,
        concat: built.concat,
        ffmpeg: built.ffmpeg,
        selected_chunks: built.selected_chunks || [],
        chunk_errors: capture.chunkErrors || [],
        loop: loopResult
      };
    }

    const postStartWall = nowMs();
    await sleep(cfg.post_seconds * 1000);
    this.bumpClock(state, postStartWall);

    const stopResult = await stopSpawnedAdbScreenrecord(capture.child, { graceMs: 5000 });
    capture.active = false;
    capture.stoppedAtWallMs = nowMs();
    capture.stopResult = stopResult;

    const sourceIndex = state.artifactCounter + 1;
    const sourcePath = `artifacts/${String(sourceIndex).padStart(3, "0")}-crash-source.mp4`;
    const sourceAbsPath = resolve(sessionContext.runDir, sourcePath);
    await mkdir(resolve(sessionContext.runDir, "artifacts"), { recursive: true });

    try {
      await this.execAdbForSession(sessionContext, ["pull", capture.remotePath, sourceAbsPath], { timeoutMs: 60000 });
    } finally {
      try {
        await this.execAdbForSession(sessionContext, ["shell", "rm", "-f", capture.remotePath], { timeoutMs: 5000 });
      } catch {
        // ignore
      }
      sessionContext.crashClipCapture = null;
    }

    const sourceDurationMs = Math.max(100, (capture.stoppedAtWallMs || nowMs()) - capture.startedAtWallMs);
    const failureTMs = Number.isInteger(options.failure_t_ms) ? options.failure_t_ms : state.clockMs;

    const built = await buildCrashClipArtifactsFromLocalVideo({
      runDir: sessionContext.runDir,
      nextArtifactIndex: sourceIndex,
      sourceAbsPath,
      sourceArtifactPath: sourcePath,
      sourceDurationMs,
      sourceStartTMs: capture.startedAtClockMs,
      failureTMs,
      preSeconds: cfg.pre_seconds,
      postSeconds: cfg.post_seconds,
      includeSourceArtifact: true,
      sourceArtifactMeta: {
        source: "adb_background_screenrecord",
        stop_result: stopResult
      }
    });

    const events = built.artifacts.map((artifact) => ({
      t: state.clockMs,
      type: "artifact",
      kind: artifact.kind,
      path: artifact.path,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      ...(artifact.meta && Object.keys(artifact.meta).length ? { meta: artifact.meta } : {})
    }));

    state.artifactCounter += built.artifacts.length;

    return {
      generated: true,
      events,
      mode: "single",
      clip_window: built.clip_window,
      ffmpeg: built.ffmpeg,
      stop: stopResult
    };
  }

  async runAction(sessionContext, action) {
    const name = action.name;
    const args = action.args || {};
    const state = sessionContext.state;
    state.lastAction = name;

    switch (name) {
      case "launch": {
        if (!args.appId) throw new Error("launch requires args.appId");
        const appId = String(args.appId);
        state.appId = appId;
        sessionContext.appProcessWatcher = createAppProcessWatcher({
          awaitFirstSeen: false,
          source: "launch_action"
        });
        await this.launchApp(sessionContext, appId);
        return;
      }

      case "tap": {
        let x = args.x;
        let y = args.y;
        if (typeof x !== "number" || typeof y !== "number") {
          const selectorCandidates = resolveActionSelectorCandidates(args, sessionContext);
          if (selectorCandidates.length) {
            const timeoutMs = Number(args.timeoutMs ?? 0);
            const pollMs = Number(args.pollMs ?? 350);
            const resolution =
              timeoutMs > 0
                ? await this.waitForUiSelectorCandidates(sessionContext, selectorCandidates, { timeoutMs, pollMs })
                : await this.findUiNodeBySelectorCandidates(sessionContext, selectorCandidates);
            if (!resolution?.node?.bounds) {
              throw new Error(
                `tap(selector) sem bounds clicável para selector=${resolution?.matched_selector || selectorCandidates[0]?.selector || "n/a"}`
              );
            }
            x = Math.floor((resolution.node.bounds.left + resolution.node.bounds.right) / 2);
            y = Math.floor((resolution.node.bounds.top + resolution.node.bounds.bottom) / 2);
            attachSelectorResolutionToActionArgs(args, resolution, {
              operation: "tap",
              candidate_count: selectorCandidates.length
            });
          } else {
            throw new Error("tap requires numeric args.x and args.y or args.selector/args.selectors for ADB executor");
          }
        }
        await this.execAdbForSession(sessionContext, ["shell", "input", "tap", String(x), String(y)]);
        return;
      }

      case "type": {
        const text = String(args.text ?? "");
        const adbText = escapeAdbText(text);
        await this.execAdbForSession(sessionContext, ["shell", "input", "text", adbText]);
        return;
      }

      case "keyevent": {
        const keycode = normalizeAdbKeyeventCode(args.key ?? args.keycode ?? args.code);
        if (!keycode) {
          throw new Error("keyevent requires args.key/args.keycode/args.code (ex.: ENTER, SEARCH, KEYCODE_ENTER, 66)");
        }
        await this.execAdbForSession(sessionContext, ["shell", "input", "keyevent", keycode]);
        return;
      }

      case "wait": {
        const ms = Number(args.ms ?? 0);
        if (!Number.isFinite(ms) || ms < 0) throw new Error("wait requires non-negative ms");
        await sleep(ms);
        return;
      }

      case "waitFor": {
        const timeoutMs = Number(args.timeoutMs ?? 5000);
        const pollMs = Number(args.pollMs ?? 400);
        const selectorCandidates = resolveActionSelectorCandidates(args, sessionContext);
        if (!selectorCandidates.length) throw new Error("waitFor requires args.selector or args.selectors");
        const resolution = await this.waitForUiSelectorCandidates(sessionContext, selectorCandidates, { timeoutMs, pollMs });
        attachSelectorResolutionToActionArgs(args, resolution, {
          operation: "waitFor",
          candidate_count: selectorCandidates.length
        });
        return;
      }

      case "swipe": {
        const gesture = await this.performSwipeGesture(sessionContext, args);
        attachGestureResolutionToActionArgs(args, {
          operation: "swipe",
          ...gesture
        });
        return;
      }

      case "scrollUntil": {
        const selectorCandidates = resolveActionSelectorCandidates(args, sessionContext);
        if (!selectorCandidates.length) {
          throw new Error("scrollUntil requires args.selector/args.selectors/args.selector_intent");
        }
        const timeoutMs = Number(args.timeoutMs ?? 12000);
        const pollMs = Number(args.pollMs ?? 300);
        const settleMs = Number(args.settleMs ?? args.settle_ms ?? 350);
        const maxSwipes = Math.max(0, Number(args.maxSwipes ?? args.max_swipes ?? 6));
        const resolution = await this.scrollUntilUiSelectorCandidates(sessionContext, selectorCandidates, {
          timeoutMs,
          pollMs,
          settleMs,
          maxSwipes,
          swipeArgs: args
        });
        attachSelectorResolutionToActionArgs(args, resolution, {
          operation: "scrollUntil",
          candidate_count: selectorCandidates.length
        });
        attachGestureResolutionToActionArgs(args, {
          operation: "scrollUntil",
          mode: "scrollUntil",
          direction: resolution.scroll?.direction || null,
          swipes_performed: resolution.scroll?.swipesPerformed ?? 0,
          max_swipes: maxSwipes,
          settle_ms: settleMs,
          last_swipe: resolution.scroll?.lastSwipe || null
        });
        return;
      }

      case "back": {
        await this.execAdbForSession(sessionContext, ["shell", "input", "keyevent", "4"]);
        return;
      }

      case "home": {
        await this.execAdbForSession(sessionContext, ["shell", "input", "keyevent", "3"]);
        state.appId = null;
        sessionContext.appProcessWatcher = createAppProcessWatcher({
          awaitFirstSeen: false,
          source: "home_action"
        });
        return;
      }

      case "screenshot": {
        return { events: [await this.captureScreenshotArtifact(sessionContext, { reason: "action" })] };
      }

      case "getUITree": {
        return { events: [await this.captureUiTreeArtifact(sessionContext, { reason: "action" })] };
      }

      case "screenrecord": {
        if (sessionContext.crashClipCapture?.active) {
          throw new Error("screenrecord action indisponível enquanto Crash Clip Mode está ativo");
        }
        return { events: [await this.captureVideoArtifact(sessionContext, args, { reason: "action" })] };
      }

      case "network.configure": {
        await this.configureNetwork(sessionContext, args);
        return;
      }

      case "network.clear": {
        await this.clearNetwork(sessionContext);
        return;
      }

      default:
        throw new Error(`Unsupported action for ADB executor: ${name}`);
    }
  }

  async captureFailureArtifacts(sessionContext, error) {
    const state = sessionContext.state;
    const events = [];
    try {
      events.push(await this.captureScreenshotArtifact(sessionContext, { failure: true }));
    } catch {}
    try {
      events.push(await this.captureUiTreeArtifact(sessionContext, { failure: true }));
    } catch {}
    try {
      events.push(await this.captureLogcatArtifact(sessionContext, { failure: true, error: summarizeError(error) }));
    } catch {}

    for (const event of events) {
      event.t = state.clockMs;
    }
    return events;
  }

  async captureScreenshotArtifact(sessionContext, meta = {}) {
    const state = sessionContext.state;
    state.artifactCounter += 1;
    const path = `artifacts/${String(state.artifactCounter).padStart(3, "0")}-screenshot.png`;
    const bytes = await this.getScreenshot(sessionContext);
    const written = await writeArtifactContent(sessionContext.runDir, path, bytes);
    state.lastScreenHash = written.sha256;
    return {
      t: state.clockMs,
      type: "artifact",
      kind: "screenshot",
      path,
      sha256: written.sha256,
      bytes: written.bytes,
      ...(Object.keys(meta).length ? { meta } : {})
    };
  }

  async captureUiTreeArtifact(sessionContext, meta = {}) {
    const state = sessionContext.state;
    state.artifactCounter += 1;
    const path = `artifacts/${String(state.artifactCounter).padStart(3, "0")}-ui_tree.xml`;
    const xml = await this.getUiXml(sessionContext);
    const written = await writeArtifactContent(sessionContext.runDir, path, xml);
    state.lastUiHash = written.sha256;
    return {
      t: state.clockMs,
      type: "artifact",
      kind: "ui_tree",
      path,
      sha256: written.sha256,
      bytes: written.bytes,
      ...(Object.keys(meta).length ? { meta } : {})
    };
  }

  async captureLogcatArtifact(sessionContext, meta = {}) {
    const state = sessionContext.state;
    state.artifactCounter += 1;
    const path = `artifacts/${String(state.artifactCounter).padStart(3, "0")}-logcat.txt`;
    const text = await this.execAdbForSession(sessionContext, ["logcat", "-d"], { timeoutMs: 15000 });
    const written = await writeArtifactContent(sessionContext.runDir, path, text);
    return {
      t: state.clockMs,
      type: "artifact",
      kind: "logcat",
      path,
      sha256: written.sha256,
      bytes: written.bytes,
      ...(Object.keys(meta).length ? { meta } : {})
    };
  }

  async captureVideoArtifact(sessionContext, args = {}, meta = {}) {
    const state = sessionContext.state;
    state.artifactCounter += 1;

    const seconds = clampAdbScreenrecordSeconds(args.seconds ?? args.durationSec ?? args.timeLimitSec ?? 10);
    const path = `artifacts/${String(state.artifactCounter).padStart(3, "0")}-video.mp4`;
    const localAbsPath = resolve(sessionContext.runDir, path);
    await mkdir(resolve(sessionContext.runDir, "artifacts"), { recursive: true });

    const remotePath = `/sdcard/entropy-poc-${state.artifactCounter}.mp4`;
    const timeoutMs = seconds * 1000 + 20000;

    try {
      await this.execAdbForSession(sessionContext, ["shell", "rm", "-f", remotePath], { timeoutMs: 5000 });
    } catch {
      // ignore
    }

    await this.execAdbForSession(
      sessionContext,
      ["shell", "screenrecord", "--time-limit", String(seconds), remotePath],
      { timeoutMs }
    );

    await this.execAdbForSession(sessionContext, ["pull", remotePath, localAbsPath], { timeoutMs: 30000 });
    const described = await describeExistingArtifactFile(localAbsPath);

    try {
      await this.execAdbForSession(sessionContext, ["shell", "rm", "-f", remotePath], { timeoutMs: 5000 });
    } catch {
      // ignore
    }

    return {
      t: state.clockMs,
      type: "artifact",
      kind: "video",
      path,
      sha256: described.sha256,
      bytes: described.bytes,
      ...(Object.keys(meta).length ? { meta: { ...meta, seconds } } : { meta: { seconds } })
    };
  }

  async getUiXml(sessionContext, options = {}) {
    const attempts = Math.max(1, Number(options.attempts ?? 2));
    const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? 150));
    let lastText = "";
    let lastError = null;

    for (let i = 0; i < attempts; i += 1) {
      try {
        await this.execAdbForSession(sessionContext, ["shell", "uiautomator", "dump", "/sdcard/entropy-ui.xml"], {
          timeoutMs: 10000
        });
        const xml = await this.execAdbForSession(sessionContext, ["shell", "cat", "/sdcard/entropy-ui.xml"], {
          timeoutMs: 10000
        });
        const text = String(xml || "");
        lastText = text;
        if (text.includes("<hierarchy")) {
          return text;
        }
        lastError = new Error("uiautomator dump retornou XML inválido (sem <hierarchy>)");
      } catch (error) {
        lastError = error;
      }

      if (i < attempts - 1 && retryDelayMs > 0) {
        await sleep(retryDelayMs);
      }
    }

    if (lastError) {
      const msg = lastError instanceof Error ? lastError.message : String(lastError);
      throw new Error(`falha ao obter UI tree via uiautomator dump: ${msg}`);
    }

    throw new Error(`falha ao obter UI tree via uiautomator dump (payload inválido: ${shortText(lastText, 160)})`);
  }

  async launchApp(sessionContext, appId) {
    // POC default: force-stop before launch to reduce state carry-over across sessions/replays.
    try {
      await this.execAdbForSession(sessionContext, ["shell", "am", "force-stop", appId], { timeoutMs: 5000 });
    } catch {
      // Non-fatal; continue with launch attempt.
    }

    const activity = await this.resolveLaunchableActivity(sessionContext, appId);
    if (activity) {
      try {
        await this.execAdbForSession(
          sessionContext,
          [
            "shell",
            "am",
            "start",
            "-W",
            "-S",
            "-a",
            "android.intent.action.MAIN",
            "-c",
            "android.intent.category.LAUNCHER",
            "-n",
            activity
          ],
          { timeoutMs: 20000 }
        );
        return;
      } catch (amStartError) {
        try {
          await this.execAdbForSession(sessionContext, [
            "shell",
            "monkey",
            "-p",
            appId,
            "-c",
            "android.intent.category.LAUNCHER",
            "1"
          ]);
          return;
        } catch (monkeyError) {
          throw new Error(
            `launch failed para "${appId}" (${activity}). am start: ${shortAdbError(
              amStartError
            )}; monkey: ${shortAdbError(monkeyError)}`
          );
        }
      }
    }

    try {
      await this.execAdbForSession(sessionContext, [
        "shell",
        "monkey",
        "-p",
        appId,
        "-c",
        "android.intent.category.LAUNCHER",
        "1"
      ]);
      return;
    } catch (error) {
      const installed = await this.isPackageInstalled(sessionContext, appId);
      if (!installed) {
        throw new Error(
          `launch failed: package "${appId}" não está instalado no device. Use o package real do app (ex.: via "adb shell pm list packages").`
        );
      }

      if (!activity) {
        throw new Error(
          `launch failed: package "${appId}" está instalado, mas não encontrei activity launcher exportada.`
        );
      }

      throw new Error(`launch failed para "${appId}" (${activity}). monkey retornou erro: ${shortAdbError(error)}`);
    }
  }

  async isPackageInstalled(sessionContext, appId) {
    try {
      const out = await this.execAdbForSession(sessionContext, ["shell", "pm", "list", "packages", appId], {
        timeoutMs: 7000
      });
      return String(out)
        .split(/\r?\n/)
        .some((line) => line.trim() === `package:${appId}`);
    } catch {
      return false;
    }
  }

  async isAppProcessRunning(sessionContext, appId) {
    try {
      const out = await this.execAdbForSession(sessionContext, ["shell", "pidof", appId], {
        timeoutMs: 5000
      });
      const hasPid = String(out)
        .trim()
        .split(/\s+/)
        .some(Boolean);
      if (hasPid) return true;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!/exited with code 1/i.test(text)) {
        // pidof may be unavailable on some images; try ps fallback
      }
    }

    try {
      const psOut = await this.execAdbForSession(sessionContext, ["shell", "ps", "-A"], { timeoutMs: 7000 });
      return String(psOut)
        .split(/\r?\n/)
        .some((line) => line.trim().endsWith(` ${appId}`) || line.trim().endsWith(appId));
    } catch {
      return false;
    }
  }

  async resolveLaunchableActivity(sessionContext, appId) {
    try {
      const out = await this.execAdbForSession(
        sessionContext,
        ["shell", "cmd", "package", "resolve-activity", "--brief", appId],
        { timeoutMs: 7000 }
      );
      const lines = String(out)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const candidate = lines.find((line) => line.includes("/") && !line.startsWith("priority="));
      return candidate || null;
    } catch {
      return null;
    }
  }

  async findUiNodeBySelector(sessionContext, selector) {
    const xml = await this.getUiXml(sessionContext);
    const match = findUiNodeInXml(xml, selector);
    if (!match) {
      throw new Error(`selector not found in UI dump: ${selector}`);
    }
    return match;
  }

  async findUiNodeBySelectorCandidates(sessionContext, candidates) {
    const normalized = normalizeSelectorCandidates(candidates);
    if (!normalized.length) {
      throw new Error("selector candidates vazios");
    }
    const xml = await this.getUiXml(sessionContext);
    const resolution = findUiNodeBySelectorCandidatesInXml(xml, normalized);
    if (!resolution) {
      const selectors = normalized.map((c) => c.selector).join(" | ");
      throw new Error(`selector not found in UI dump: ${selectors}`);
    }
    return resolution;
  }

  async waitForUiSelector(sessionContext, selector, options = {}) {
    const resolution = await this.waitForUiSelectorCandidates(sessionContext, [selector], options);
    return resolution.node;
  }

  async waitForUiSelectorCandidates(sessionContext, candidates, options = {}) {
    const normalized = normalizeSelectorCandidates(candidates);
    if (!normalized.length) {
      throw new Error("waitFor requires selector candidates");
    }

    const timeoutMs = Number(options.timeoutMs ?? 5000);
    const pollMs = Number(options.pollMs ?? 400);
    const deadline = nowMs() + timeoutMs;
    let attempts = 0;
    let lastXml = "";
    let lastXmlHash = null;

    while (nowMs() <= deadline) {
      attempts += 1;
      const xml = await this.getUiXml(sessionContext, { attempts: 2, retryDelayMs: 120 });
      lastXml = xml;
      lastXmlHash = sha256Hex(xml);
      const resolution = findUiNodeBySelectorCandidatesInXml(xml, normalized);
      if (resolution) {
        return {
          ...resolution,
          attempts,
          matched_selector: resolution.selector
        };
      }
      await sleep(pollMs);
    }

    let debug = "";
    if (lastXml) {
      const selectorDebug =
        normalized.length === 1
          ? normalized[0].selector
          : `[${normalized.map((c) => c.selector).join(", ")}]`;
      const sample = summarizeUiSelectorProbe(lastXml, selectorDebug);
      debug = ` (attempts=${attempts}, last_ui_hash=${lastXmlHash || "n/a"}${sample ? `, probe=${sample}` : ""})`;
    }
    const first = normalized[0].selector;
    if (normalized.length === 1) {
      throw new Error(`waitFor timeout: ${first}${debug}`);
    }
    throw new Error(`waitFor timeout: candidates=${normalized.map((c) => c.selector).join(" | ")}${debug}`);
  }

  async scrollUntilUiSelectorCandidates(sessionContext, candidates, options = {}) {
    const normalized = normalizeSelectorCandidates(candidates);
    if (!normalized.length) {
      throw new Error("scrollUntil requires selector candidates");
    }

    const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 12000));
    const pollMs = Math.max(0, Number(options.pollMs ?? 300));
    const settleMs = Math.max(0, Number(options.settleMs ?? 350));
    const maxSwipes = Math.max(0, Number(options.maxSwipes ?? 6));
    const deadline = nowMs() + timeoutMs;

    let attempts = 0;
    let swipesPerformed = 0;
    let lastXml = "";
    let lastXmlHash = null;
    let lastSwipe = null;
    let repeatedUiHashCount = 0;
    let previousUiHash = null;

    while (nowMs() <= deadline) {
      attempts += 1;
      const xml = await this.getUiXml(sessionContext, { attempts: 2, retryDelayMs: 120 });
      lastXml = xml;
      const uiHash = sha256Hex(xml);
      lastXmlHash = uiHash;
      const resolution = findUiNodeBySelectorCandidatesInXml(xml, normalized);
      if (resolution) {
        return {
          ...resolution,
          attempts,
          matched_selector: resolution.selector,
          scroll: {
            swipesPerformed,
            direction: String(options?.swipeArgs?.direction || "down"),
            lastSwipe
          }
        };
      }

      if (swipesPerformed >= maxSwipes) break;

      if (uiHash && uiHash === previousUiHash) {
        repeatedUiHashCount += 1;
      } else {
        repeatedUiHashCount = 0;
      }
      previousUiHash = uiHash;
      // If the UI is not changing after repeated swipes, bail early.
      if (repeatedUiHashCount >= 2) {
        break;
      }

      lastSwipe = await this.performSwipeGesture(sessionContext, options.swipeArgs || {});
      swipesPerformed += 1;

      if (settleMs > 0) await sleep(settleMs);
      if (pollMs > 0) await sleep(pollMs);
    }

    let debug = "";
    if (lastXml) {
      const selectorDebug =
        normalized.length === 1
          ? normalized[0].selector
          : `[${normalized.map((c) => c.selector).join(", ")}]`;
      const sample = summarizeUiSelectorProbe(lastXml, selectorDebug);
      debug = ` (swipes=${swipesPerformed}/${maxSwipes}, attempts=${attempts}, last_ui_hash=${lastXmlHash || "n/a"}${
        sample ? `, probe=${sample}` : ""
      })`;
    }
    throw new Error(`scrollUntil timeout: candidates=${normalized.map((c) => c.selector).join(" | ")}${debug}`);
  }

  async performSwipeGesture(sessionContext, args = {}) {
    const coords = await this.resolveSwipeCoordinates(sessionContext, args);
    const durationMs = clampSwipeDurationMs(args.durationMs ?? args.duration_ms ?? 220);
    await this.execAdbForSession(sessionContext, [
      "shell",
      "input",
      "swipe",
      String(coords.x1),
      String(coords.y1),
      String(coords.x2),
      String(coords.y2),
      String(durationMs)
    ]);
    return {
      mode: coords.mode,
      direction: coords.direction || null,
      x1: coords.x1,
      y1: coords.y1,
      x2: coords.x2,
      y2: coords.y2,
      duration_ms: durationMs,
      screen: coords.screen || null
    };
  }

  async resolveSwipeCoordinates(sessionContext, args = {}) {
    const numeric = ["x1", "y1", "x2", "y2"];
    const hasNumericCoords = numeric.every((key) => Number.isFinite(Number(args[key])));
    if (hasNumericCoords) {
      return {
        mode: "absolute",
        x1: Math.round(Number(args.x1)),
        y1: Math.round(Number(args.y1)),
        x2: Math.round(Number(args.x2)),
        y2: Math.round(Number(args.y2)),
        direction: normalizeSwipeDirection(args.direction)
      };
    }

    const screen = await this.getDisplaySize(sessionContext);
    const direction = normalizeSwipeDirection(args.direction || "down");
    if (!direction) {
      throw new Error("swipe requires valid direction (up/down/left/right) or args.x1,y1,x2,y2");
    }

    const margin = clampRatio(args.marginRatio ?? args.margin_ratio ?? 0.18, 0.02, 0.48);
    const lane = clampRatio(args.laneRatio ?? args.lane_ratio ?? 0.5, 0.05, 0.95);

    const left = Math.round(screen.width * margin);
    const right = Math.round(screen.width * (1 - margin));
    const top = Math.round(screen.height * margin);
    const bottom = Math.round(screen.height * (1 - margin));
    const centerX = Math.round(screen.width * lane);
    const centerY = Math.round(screen.height * lane);

    let x1;
    let y1;
    let x2;
    let y2;
    switch (direction) {
      case "down":
        x1 = centerX;
        x2 = centerX;
        y1 = top;
        y2 = bottom;
        break;
      case "up":
        x1 = centerX;
        x2 = centerX;
        y1 = bottom;
        y2 = top;
        break;
      case "left":
        y1 = centerY;
        y2 = centerY;
        x1 = right;
        x2 = left;
        break;
      case "right":
        y1 = centerY;
        y2 = centerY;
        x1 = left;
        x2 = right;
        break;
      default:
        throw new Error(`direção de swipe inválida: ${String(direction)}`);
    }

    return {
      mode: "directional",
      direction,
      x1,
      y1,
      x2,
      y2,
      screen
    };
  }

  async getDisplaySize(sessionContext) {
    if (sessionContext.displaySize && Number.isFinite(sessionContext.displaySize.width) && Number.isFinite(sessionContext.displaySize.height)) {
      return sessionContext.displaySize;
    }

    const out = await this.execAdbForSession(sessionContext, ["shell", "wm", "size"], { timeoutMs: 7000 });
    const parsed = parseAdbDisplaySize(String(out || ""));
    if (!parsed) {
      throw new Error(`não consegui parsear tamanho da tela via 'wm size': ${shortText(String(out || ""), 120)}`);
    }
    sessionContext.displaySize = parsed;
    return parsed;
  }

  async getScreenshot(sessionContext) {
    const args = this.withDeviceArgs(sessionContext.deviceId, ["exec-out", "screencap", "-p"]);
    const stdout = await execBinary(this.adbPath, args, { timeoutMs: 15000 });
    return stdout;
  }

  async clearLogcat(sessionContext) {
    await this.execAdbForSession(sessionContext, ["logcat", "-c"], { timeoutMs: 5000 });
  }

  async setHttpProxy(sessionContext, proxy = {}) {
    const host = String(proxy.host || "").trim();
    const port = Number(proxy.port);
    if (!host || !Number.isFinite(port) || port <= 0) {
      throw new Error("proxy host/port inválidos para ADB executor");
    }

    const endpoint = `${host}:${Math.round(port)}`;
    await this.execAdbForSession(sessionContext, ["shell", "settings", "put", "global", "http_proxy", endpoint], {
      timeoutMs: 7000
    });
    await this.execAdbForSession(
      sessionContext,
      ["shell", "settings", "put", "global", "global_http_proxy_host", host],
      { timeoutMs: 7000 }
    );
    await this.execAdbForSession(
      sessionContext,
      ["shell", "settings", "put", "global", "global_http_proxy_port", String(Math.round(port))],
      { timeoutMs: 7000 }
    );
    const bypass = Array.isArray(proxy.bypass) ? proxy.bypass.filter(Boolean).join(",") : "";
    if (bypass) {
      await this.execAdbForSession(
        sessionContext,
        ["shell", "settings", "put", "global", "global_http_proxy_exclusion_list", bypass],
        { timeoutMs: 7000 }
      );
    }
  }

  async clearHttpProxy(sessionContext) {
    const commands = [
      ["shell", "settings", "put", "global", "http_proxy", ":0"],
      ["shell", "settings", "delete", "global", "global_http_proxy_host"],
      ["shell", "settings", "delete", "global", "global_http_proxy_port"],
      ["shell", "settings", "delete", "global", "global_http_proxy_exclusion_list"]
    ];
    for (const command of commands) {
      try {
        await this.execAdbForSession(sessionContext, command, { timeoutMs: 7000 });
      } catch {
        // best effort
      }
    }
  }

  async setDeviceConnectivity(sessionContext, mode) {
    if (mode === "offline") {
      await this.execAdbForSession(sessionContext, ["shell", "svc", "wifi", "disable"], { timeoutMs: 7000 }).catch(() => {});
      await this.execAdbForSession(sessionContext, ["shell", "svc", "data", "disable"], { timeoutMs: 7000 }).catch(() => {});
      return;
    }

    await this.execAdbForSession(sessionContext, ["shell", "svc", "wifi", "enable"], { timeoutMs: 7000 }).catch(() => {});
    await this.execAdbForSession(sessionContext, ["shell", "svc", "data", "enable"], { timeoutMs: 7000 }).catch(() => {});
  }

  withDeviceArgs(deviceId, args) {
    return deviceId ? ["-s", deviceId, ...args] : args;
  }

  async execAdbForSession(sessionContext, args, options = {}) {
    return this.execAdb(this.withDeviceArgs(sessionContext.deviceId, args), options);
  }

  async execAdb(args, options = {}) {
    const timeoutMs = options.timeoutMs || this.defaultTimeoutMs;
    const { stdout } = await execFileAsync(this.adbPath, args, {
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      encoding: "utf8"
    });
    return stdout;
  }

  spawnAdbForSession(sessionContext, args) {
    return this.spawnAdb(this.withDeviceArgs(sessionContext.deviceId, args));
  }

  spawnAdb(args) {
    const child = spawn(this.adbPath, args, {
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        stderr += Buffer.from(chunk).toString("utf8");
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
    }
    const exitPromise = new Promise((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("exit", (code, signal) => {
        resolveExit({ code, signal, stderr: stderr.trim() });
      });
    });
    return {
      child,
      exitPromise
    };
  }

  async ensureAdbAvailable() {
    await this.execAdb(["version"], { timeoutMs: 5000 });
  }

  bumpClock(state, startedWall) {
    const elapsed = Math.max(1, nowMs() - startedWall);
    state.clockMs += elapsed;
    state.lastActionAtWall = nowMs();
  }

  syncStateClockToWall(sessionContext) {
    const state = sessionContext?.state;
    const startedAtWallMs = Number(sessionContext?.startedAtWallMs);
    if (!state || !Number.isFinite(startedAtWallMs)) return;
    const wallElapsed = Math.max(0, nowMs() - startedAtWallMs);
    if (wallElapsed > state.clockMs) {
      state.clockMs = wallElapsed;
      state.lastActionAtWall = nowMs();
    }
  }

  async listDevices() {
    await this.ensureAdbAvailable();
    const out = await this.execAdb(["devices", "-l"], { timeoutMs: 5000 });
    const lines = String(out)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(1);

    return lines.map((line) => {
      const [serial, state, ...rest] = line.split(/\s+/);
      return {
        serial,
        state,
        raw: line,
        details: rest.join(" ")
      };
    });
  }

  async runCrashClipChunkLoop(sessionContext, capture) {
    const chunkSeconds = Math.max(2, Math.min(10, Number(capture?.config?.chunk_seconds || 4)));
    while (!capture.stopRequested) {
      capture.chunkSeq += 1;
      const seq = capture.chunkSeq;
      const remotePath = `/sdcard/entropy-poc-crash-chunk-${Date.now()}-${seq}.mp4`;
      const localAbsPath = resolve(sessionContext.runDir, "crash-buffer", `chunk-${String(seq).padStart(4, "0")}.mp4`);
      await mkdir(resolve(sessionContext.runDir, "crash-buffer"), { recursive: true });

      const startedAtWallMs = nowMs();
      try {
        try {
          await this.execAdbForSession(sessionContext, ["shell", "rm", "-f", remotePath], { timeoutMs: 5000 });
        } catch {
          // ignore
        }

        await this.execAdbForSession(
          sessionContext,
          ["shell", "screenrecord", "--time-limit", String(chunkSeconds), remotePath],
          { timeoutMs: chunkSeconds * 1000 + 15000 }
        );
        const endedAtWallMs = nowMs();
        await this.execAdbForSession(sessionContext, ["pull", remotePath, localAbsPath], { timeoutMs: 45000 });
        capture.chunks.push({
          seq,
          remotePath,
          localAbsPath,
          startedAtWallMs,
          endedAtWallMs,
          durationMs: Math.max(1, endedAtWallMs - startedAtWallMs)
        });
        await this.pruneCrashClipChunkBuffer(capture);
      } catch (error) {
        capture.chunkErrors.push({
          seq,
          at: new Date().toISOString(),
          error: error instanceof Error ? error.message : String(error)
        });
        if (capture.chunkErrors.length > 10) {
          capture.chunkErrors = capture.chunkErrors.slice(-10);
        }
        // Keep looping unless stop requested.
      } finally {
        try {
          await this.execAdbForSession(sessionContext, ["shell", "rm", "-f", remotePath], { timeoutMs: 5000 });
        } catch {
          // ignore
        }
      }
    }

    capture.active = false;
    capture.loopEndedAtWallMs = nowMs();
    return {
      ok: true,
      mode: "chunk_loop",
      chunks_retained: capture.chunks.length,
      chunks_pruned: capture.prunedChunkCount || 0,
      loop_error: capture.loopError || null
    };
  }

  async pruneCrashClipChunkBuffer(capture) {
    const chunks = Array.isArray(capture?.chunks) ? capture.chunks : [];
    if (!chunks.length) return;
    const bufferTargetMs = Math.max(8000, Number(capture.bufferTargetMs || 12000));

    let totalMs = chunks.reduce((sum, chunk) => sum + Math.max(1, Number(chunk.durationMs || 0)), 0);
    while (chunks.length > 1 && totalMs > bufferTargetMs) {
      const removed = chunks.shift();
      totalMs -= Math.max(1, Number(removed?.durationMs || 0));
      capture.prunedChunkCount = (capture.prunedChunkCount || 0) + 1;
      try {
        if (removed?.localAbsPath) {
          await unlink(removed.localAbsPath);
        }
      } catch {
        // ignore
      }
    }
  }

  async cleanupCrashClipChunkFiles(capture) {
    const chunks = Array.isArray(capture?.chunks) ? capture.chunks : [];
    let deleted = 0;
    for (const chunk of chunks) {
      try {
        if (chunk?.localAbsPath) {
          await unlink(chunk.localAbsPath);
          deleted += 1;
        }
      } catch {
        // ignore
      }
    }
    capture.chunks = [];
    return deleted;
  }
}

function escapeAdbText(text) {
  return String(text)
    .replace(/ /g, "%s")
    .replace(/"/g, '\\"')
    .replace(/[()<>|;&*~`$\\]/g, "");
}

function summarizeError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function clampAdbScreenrecordSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 10;
  return Math.max(1, Math.min(180, Math.round(n)));
}

function shortAdbError(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" | ");
}

function clampSwipeDurationMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 220;
  return Math.max(50, Math.min(5000, Math.round(n)));
}

function normalizeSwipeDirection(value) {
  const raw = String(value || "")
    .trim()
    .toLowerCase();
  if (!raw) return null;
  const aliases = {
    up: "up",
    cima: "up",
    down: "down",
    baixo: "down",
    left: "left",
    esquerda: "left",
    right: "right",
    direita: "right"
  };
  return aliases[raw] || null;
}

function clampRatio(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function parseAdbDisplaySize(text) {
  const input = String(text || "");
  let match = input.match(/Physical size:\s*(\d+)\s*x\s*(\d+)/i);
  if (!match) {
    match = input.match(/Override size:\s*(\d+)\s*x\s*(\d+)/i);
  }
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

function normalizeAdbKeyeventCode(value) {
  if (value == null) return null;
  if (Number.isFinite(Number(value))) return String(Math.round(Number(value)));
  let raw = String(value || "").trim();
  if (!raw) return null;
  raw = raw.replace(/^KEYCODE_/i, "");
  raw = raw.replace(/[\s-]+/g, "_").toUpperCase();
  const aliases = {
    RETURN: "ENTER",
    GO: "ENTER"
  };
  const normalized = aliases[raw] || raw;
  return `KEYCODE_${normalized}`;
}

function createAppProcessWatcher(options = {}) {
  return {
    lastPollWallMs: 0,
    lastSeenRunningAtWallMs: 0,
    consecutiveNotRunning: 0,
    crashReported: false,
    hasSeenRunning: false,
    awaitFirstSeen: Boolean(options.awaitFirstSeen),
    source: options.source ? String(options.source) : "unknown"
  };
}

async function stopSpawnedAdbScreenrecord(spawned, { graceMs = 5000 } = {}) {
  if (!spawned?.child) {
    return { ok: false, error: "spawned.child ausente" };
  }
  const child = spawned.child;

  if (child.exitCode != null) {
    const exited = await settleExitPromise(spawned.exitPromise);
    return { ok: true, already_exited: true, exit: exited };
  }

  try {
    child.kill("SIGINT");
  } catch {
    // ignore
  }

  const raced = await raceWithTimeout(spawned.exitPromise, graceMs);
  if (raced.timedOut) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    const raced2 = await raceWithTimeout(spawned.exitPromise, 3000);
    if (raced2.timedOut) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      const exit = await settleExitPromise(spawned.exitPromise);
      return { ok: true, forced: "SIGKILL", exit };
    }
    return { ok: true, forced: "SIGTERM", exit: raced2.value };
  }

  return { ok: true, forced: null, exit: raced.value };
}

async function settleExitPromise(promise) {
  try {
    return await promise;
  } catch (error) {
    return { code: null, signal: null, stderr: error instanceof Error ? error.message : String(error) };
  }
}

async function raceWithTimeout(promise, timeoutMs) {
  let timeoutId;
  try {
    const value = await Promise.race([
      promise.then((v) => ({ timedOut: false, value: v })),
      new Promise((resolveTimeout) => {
        timeoutId = setTimeout(() => resolveTimeout({ timedOut: true }), timeoutMs);
      })
    ]);
    return value;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function settleLoopPromise(promise) {
  if (!promise) return { ok: false, error: "loopPromise ausente" };
  try {
    return await promise;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function uiXmlHasSelector(xml, selector) {
  return Boolean(findUiNodeInXml(xml, selector));
}

export function findUiNodeInXml(xml, selector) {
  const nodes = parseUiAutomatorXmlNodes(xml);
  const scored = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const score = selectorMatchScore(node, selector);
    if (score >= 0) {
      scored.push({ node, score, idx: i });
    }
  }

  if (!scored.length) {
    return null;
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aClickable = isTruthyAttr(a.node.attrs.clickable) ? 1 : 0;
    const bClickable = isTruthyAttr(b.node.attrs.clickable) ? 1 : 0;
    if (bClickable !== aClickable) return bClickable - aClickable;
    const aArea = nodeArea(a.node);
    const bArea = nodeArea(b.node);
    if (aArea !== bArea) return aArea - bArea;
    return a.idx - b.idx;
  });

  return scored[0].node;
}

function findUiNodeBySelectorCandidatesInXml(xml, candidates) {
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const node = findUiNodeInXml(xml, candidate.selector);
    if (!node) continue;
    return {
      selector: candidate.selector,
      node,
      candidate_index: i,
      candidate: candidate.meta || null
    };
  }
  return null;
}

function normalizeSelectorCandidates(input) {
  const items = Array.isArray(input) ? input : [input];
  const out = [];
  const seen = new Set();

  for (const item of items) {
    if (typeof item === "string") {
      const selector = item.trim();
      if (!selector || seen.has(selector)) continue;
      seen.add(selector);
      out.push({
        selector,
        meta: { source: "string" }
      });
      continue;
    }

    if (!item || typeof item !== "object") continue;
    if (item.enabled === false) continue;
    const selectorRaw = item.selector ?? item.q ?? item.value ?? "";
    const selector = String(selectorRaw || "").trim();
    if (!selector || seen.has(selector)) continue;
    seen.add(selector);
    out.push({
      selector,
      meta: {
        source: "object",
        ...(item.label ? { label: String(item.label) } : {}),
        ...(item.locale ? { locale: String(item.locale) } : {}),
        ...(item.priority != null ? { priority: Number(item.priority) } : {})
      }
    });
  }

  return out;
}

function buildSelectorResolverFromMeta(meta) {
  const safeMeta = meta && typeof meta === "object" ? meta : {};
  const manifests = [];
  const pushManifest = (manifest, source) => {
    if (!manifest || typeof manifest !== "object") return;
    manifests.push({ source, manifest });
  };

  if (safeMeta.selector_manifest && typeof safeMeta.selector_manifest === "object") {
    pushManifest(safeMeta.selector_manifest, "session.meta.selector_manifest");
  }
  if (Array.isArray(safeMeta.selector_manifests)) {
    for (let i = 0; i < safeMeta.selector_manifests.length; i += 1) {
      pushManifest(safeMeta.selector_manifests[i], `session.meta.selector_manifests[${i}]`);
    }
  }

  const defaultLocale =
    normalizeLocaleTag(safeMeta.selector_locale) ||
    normalizeLocaleTag(safeMeta.app_locale) ||
    normalizeLocaleTag(safeMeta.device_locale) ||
    null;

  return {
    manifests,
    defaultLocale
  };
}

function normalizeSelectorIntent(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.startsWith("intent:")) return raw.slice(7).trim();
  return raw;
}

function normalizeLocaleTag(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return raw.replace(/_/g, "-");
}

function buildSelectorLocaleChain(requestedLocale, defaultLocale) {
  const chain = [];
  const seen = new Set();
  const push = (locale) => {
    const tag = normalizeLocaleTag(locale);
    if (!tag) return;
    const lower = tag.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    chain.push(tag);
    const language = tag.split("-")[0];
    if (language && language.toLowerCase() !== lower && !seen.has(language.toLowerCase())) {
      seen.add(language.toLowerCase());
      chain.push(language);
    }
  };
  push(requestedLocale);
  push(defaultLocale);
  push("default");
  return chain;
}

function lookupIntentSelectorDefinition(manifest, intent) {
  if (!manifest || typeof manifest !== "object") return null;
  const containers = [manifest.intents, manifest.selector_intents, manifest.selectors];
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    if (Object.prototype.hasOwnProperty.call(container, intent)) {
      return container[intent];
    }
  }
  return null;
}

function expandIntentSelectorDefinition(def, { localeChain = [], intent, source }) {
  const out = [];
  const addCandidates = (input, extraMeta = {}) => {
    for (const candidate of normalizeSelectorCandidates(input)) {
      out.push({
        ...candidate,
        source: "intent",
        meta: {
          ...(candidate.meta || {}),
          source: "intent",
          intent,
          manifest_source: source,
          ...extraMeta
        }
      });
    }
  };

  if (Array.isArray(def)) {
    addCandidates(def, { intent_scope: "direct_array" });
    return out;
  }
  if (!def || typeof def !== "object") {
    return out;
  }

  if (Array.isArray(def.selectors)) {
    addCandidates(def.selectors, { intent_scope: "selectors" });
  }
  if (Array.isArray(def.candidates)) {
    addCandidates(def.candidates, { intent_scope: "candidates" });
  }

  const localesObj = def.locales && typeof def.locales === "object" ? def.locales : null;
  if (localesObj) {
    for (const locale of localeChain) {
      if (!Object.prototype.hasOwnProperty.call(localesObj, locale)) continue;
      addCandidates(localesObj[locale], { locale, intent_scope: "locales" });
    }
  }

  return out;
}

function resolveActionSelectorCandidates(args, sessionContext = null) {
  const out = [];
  const seen = new Set();

  const intentCandidates = resolveIntentSelectorCandidates(args, sessionContext);
  for (const candidate of intentCandidates) {
    if (seen.has(candidate.selector)) continue;
    seen.add(candidate.selector);
    out.push(candidate);
  }

  if (Array.isArray(args?.selectors)) {
    for (const candidate of normalizeSelectorCandidates(args.selectors)) {
      if (seen.has(candidate.selector)) continue;
      seen.add(candidate.selector);
      out.push({
        ...candidate,
        source: "selectors[]"
      });
    }
  }

  if (typeof args?.selector === "string" && args.selector.trim()) {
    const selector = args.selector.trim();
    if (!seen.has(selector)) {
      seen.add(selector);
      out.push({
        selector,
        meta: { source: "selector" },
        source: "selector"
      });
    }
  }

  return out;
}

function resolveIntentSelectorCandidates(args, sessionContext = null) {
  const intentRaw = args?.selector_intent ?? args?.intent ?? "";
  const intent = normalizeSelectorIntent(intentRaw);
  if (!intent) return [];

  const resolver = sessionContext?.selectorResolver || null;
  const actionManifest = args?.selector_manifest && typeof args.selector_manifest === "object" ? args.selector_manifest : null;
  const manifests = [];
  if (actionManifest) manifests.push({ source: "action.selector_manifest", manifest: actionManifest });
  if (resolver?.manifests?.length) {
    for (const m of resolver.manifests) manifests.push({ source: m.source || "session.meta", manifest: m.manifest });
  }

  const localeChain = buildSelectorLocaleChain(
    args?.selector_locale || args?.locale || null,
    resolver?.defaultLocale || null
  );

  const out = [];
  const seen = new Set();
  for (const entry of manifests) {
    const raw = lookupIntentSelectorDefinition(entry.manifest, intent);
    if (!raw) continue;
    const candidates = expandIntentSelectorDefinition(raw, { localeChain, intent, source: entry.source });
    for (const candidate of candidates) {
      if (!candidate?.selector || seen.has(candidate.selector)) continue;
      seen.add(candidate.selector);
      out.push(candidate);
    }
  }

  return out;
}

function attachSelectorResolutionToActionArgs(args, resolution, extra = {}) {
  if (!args || typeof args !== "object" || !resolution) return;
  args._selector_resolution = {
    matched_selector: resolution.matched_selector || resolution.selector || null,
    candidate_index: Number.isInteger(resolution.candidate_index) ? resolution.candidate_index : null,
    strategy: "ordered_candidates_first_match",
    ...(resolution.attempts ? { attempts: resolution.attempts } : {}),
    ...(extra.operation ? { operation: extra.operation } : {}),
    ...(Number.isInteger(extra.candidate_count) ? { candidate_count: extra.candidate_count } : {}),
    ...(resolution.candidate?.locale ? { candidate_locale: resolution.candidate.locale } : {}),
    ...(resolution.candidate?.label ? { candidate_label: resolution.candidate.label } : {}),
    ...(resolution.candidate?.intent ? { selector_intent: resolution.candidate.intent } : {}),
    ...(resolution.candidate?.manifest_source ? { selector_manifest_source: resolution.candidate.manifest_source } : {}),
    node: summarizeSelectorMatchedNode(resolution.node)
  };
}

function attachGestureResolutionToActionArgs(args, gesture = {}) {
  if (!args || typeof args !== "object" || !gesture || typeof gesture !== "object") return;
  args._gesture_resolution = {
    ...(gesture.operation ? { operation: String(gesture.operation) } : {}),
    ...(gesture.mode ? { mode: String(gesture.mode) } : {}),
    ...(gesture.direction ? { direction: String(gesture.direction) } : {}),
    ...(Number.isFinite(Number(gesture.x1)) ? { x1: Math.round(Number(gesture.x1)) } : {}),
    ...(Number.isFinite(Number(gesture.y1)) ? { y1: Math.round(Number(gesture.y1)) } : {}),
    ...(Number.isFinite(Number(gesture.x2)) ? { x2: Math.round(Number(gesture.x2)) } : {}),
    ...(Number.isFinite(Number(gesture.y2)) ? { y2: Math.round(Number(gesture.y2)) } : {}),
    ...(Number.isFinite(Number(gesture.duration_ms)) ? { duration_ms: Math.round(Number(gesture.duration_ms)) } : {}),
    ...(Number.isFinite(Number(gesture.swipes_performed)) ? { swipes_performed: Math.round(Number(gesture.swipes_performed)) } : {}),
    ...(Number.isFinite(Number(gesture.max_swipes)) ? { max_swipes: Math.round(Number(gesture.max_swipes)) } : {}),
    ...(Number.isFinite(Number(gesture.settle_ms)) ? { settle_ms: Math.round(Number(gesture.settle_ms)) } : {}),
    ...(gesture.last_swipe && typeof gesture.last_swipe === "object" ? { last_swipe: summarizeGestureStep(gesture.last_swipe) } : {}),
    ...(gesture.screen && typeof gesture.screen === "object"
      ? {
          screen: {
            ...(Number.isFinite(Number(gesture.screen.width)) ? { width: Math.round(Number(gesture.screen.width)) } : {}),
            ...(Number.isFinite(Number(gesture.screen.height)) ? { height: Math.round(Number(gesture.screen.height)) } : {})
          }
        }
      : {})
  };
}

function summarizeGestureStep(step) {
  if (!step || typeof step !== "object") return null;
  return {
    ...(step.mode ? { mode: String(step.mode) } : {}),
    ...(step.direction ? { direction: String(step.direction) } : {}),
    ...(Number.isFinite(Number(step.x1)) ? { x1: Math.round(Number(step.x1)) } : {}),
    ...(Number.isFinite(Number(step.y1)) ? { y1: Math.round(Number(step.y1)) } : {}),
    ...(Number.isFinite(Number(step.x2)) ? { x2: Math.round(Number(step.x2)) } : {}),
    ...(Number.isFinite(Number(step.y2)) ? { y2: Math.round(Number(step.y2)) } : {}),
    ...(Number.isFinite(Number(step.duration_ms)) ? { duration_ms: Math.round(Number(step.duration_ms)) } : {})
  };
}

function summarizeSelectorMatchedNode(node) {
  const attrs = node?.attrs || {};
  const out = {
    class: attrs.class || "",
    resource_id: attrs["resource-id"] || "",
    text: shortText(attrs.text || "", 60),
    desc: shortText(attrs["content-desc"] || "", 60),
    hint: shortText(attrs.hint || "", 60),
    clickable: isTruthyAttr(attrs.clickable),
    enabled: isTruthyAttr(attrs.enabled)
  };
  if (node?.bounds) {
    out.bounds = {
      left: node.bounds.left,
      top: node.bounds.top,
      right: node.bounds.right,
      bottom: node.bounds.bottom
    };
  }
  return out;
}

export function parseUiAutomatorXmlNodes(xml) {
  const text = String(xml || "");
  const nodeRegex = /<node\b([^>]*?)\/?>/g;
  const attrRegex = /([A-Za-z0-9_:-]+)="([^"]*)"/g;
  const nodes = [];
  let match;

  while ((match = nodeRegex.exec(text)) !== null) {
    const attrsRaw = match[1];
    const attrs = {};
    let attrMatch;
    while ((attrMatch = attrRegex.exec(attrsRaw)) !== null) {
      attrs[attrMatch[1]] = xmlUnescape(attrMatch[2]);
    }
    nodes.push({
      attrs,
      bounds: parseBounds(attrs.bounds || ""),
      raw: match[0]
    });
  }

  return nodes;
}

function selectorMatchScore(node, selector) {
  const q = String(selector || "").trim();
  if (!q) return -1;

  const attrs = node.attrs || {};
  const resourceId = attrs["resource-id"] || "";
  const text = attrs.text || "";
  const desc = attrs["content-desc"] || "";
  const hint = attrs.hint || "";
  const klass = attrs.class || "";
  const packageName = attrs.package || "";
  const textNorm = normalizeUiText(text);
  const descNorm = normalizeUiText(desc);
  const hintNorm = normalizeUiText(hint);
  const textCompact = compactUiText(textNorm);
  const descCompact = compactUiText(descNorm);
  const hintCompact = compactUiText(hintNorm);
  const isEditText = klass.includes("EditText");

  if (q.startsWith("#")) {
    const id = q.slice(1);
    if (!id) return -1;
    if (resourceId === id) return 120;
    if (resourceId.endsWith(`/${id}`)) return 110;
    if (resourceId.endsWith(`:${id}`)) return 100;
    return -1;
  }

  if (q.startsWith("res:") || q.startsWith("resource-id:")) {
    const needle = q.includes(":") ? q.slice(q.indexOf(":") + 1) : "";
    if (!needle) return -1;
    if (resourceId === needle) return 130;
    if (resourceId.endsWith(`/${needle}`)) return 115;
    return -1;
  }

  if (q.startsWith("text:")) {
    const needle = q.slice(5);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (text === needle) return 125;
    if (needleCompact && textCompact === needleCompact) return 121;
    return -1;
  }

  if (q.startsWith("text~:")) {
    const needle = q.slice(6);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (text.includes(needle)) return 90;
    if (needleCompact && textCompact.includes(needleCompact)) return 88;
    return -1;
  }

  if (q.startsWith("desc:")) {
    const needle = q.slice(5);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (desc === needle) return 125;
    if (needleCompact && descCompact === needleCompact) return 121;
    return -1;
  }

  if (q.startsWith("desc~:")) {
    const needle = q.slice(6);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (desc.includes(needle)) return 90;
    if (needleCompact && descCompact.includes(needleCompact)) return 88;
    return -1;
  }

  if (q.startsWith("hint:")) {
    const needle = q.slice(5);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (hint === needle) return 124;
    if (needleCompact && hintCompact === needleCompact) return 120;
    return -1;
  }

  if (q.startsWith("hint~:")) {
    const needle = q.slice(6);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (hint.includes(needle)) return 89;
    if (needleCompact && hintCompact.includes(needleCompact)) return 87;
    return -1;
  }

  if (q.startsWith("field:")) {
    const needleNorm = normalizeUiText(q.slice(6));
    if (!needleNorm) return -1;
    let score = -1;
    if (hintNorm === needleNorm) score = Math.max(score, 124);
    if (textNorm === needleNorm) score = Math.max(score, 118);
    if (descNorm === needleNorm) score = Math.max(score, 112);
    if (score >= 0 && isEditText) score += 8;
    return score;
  }

  if (q.startsWith("field~:")) {
    const needleNorm = normalizeUiText(q.slice(7));
    if (!needleNorm) return -1;
    let score = -1;
    if (hintNorm.includes(needleNorm)) score = Math.max(score, 90);
    if (textNorm.includes(needleNorm)) score = Math.max(score, 84);
    if (descNorm.includes(needleNorm)) score = Math.max(score, 80);
    if (score >= 0 && isEditText) score += 8;
    return score;
  }

  if (q.startsWith("class:")) {
    const needle = q.slice(6);
    return needle && klass === needle ? 80 : -1;
  }

  if (q.startsWith("a11y:") || q.startsWith("semantics:")) {
    const needle = q.slice(q.indexOf(":") + 1);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (desc === needle) return 128;
    if (needleCompact && descCompact === needleCompact) return 124;
    if (text === needle) return 116;
    if (needleCompact && textCompact === needleCompact) return 112;
    return -1;
  }

  if (q.startsWith("a11y~:") || q.startsWith("semantics~:")) {
    const needle = q.slice(q.indexOf(":") + 1);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (desc.includes(needle)) return 96;
    if (needleCompact && descCompact.includes(needleCompact)) return 92;
    if (text.includes(needle)) return 88;
    if (needleCompact && textCompact.includes(needleCompact)) return 84;
    return -1;
  }

  if (q.startsWith("testid:")) {
    const needle = q.slice(7);
    if (!needle) return -1;
    if (resourceId === needle) return 128;
    if (resourceId.endsWith(`/${needle}`)) return 122;
    if (desc === needle) return 110;
    if (desc.includes(needle)) return 92;
    return -1;
  }

  if (q.startsWith("contains:")) {
    const needle = q.slice(9);
    const needleNorm = normalizeUiText(needle);
    const needleCompact = compactUiText(needleNorm);
    if (!needle) return -1;
    if (resourceId.includes(needle)) return 70;
    if (text.includes(needle)) return 70;
    if (desc.includes(needle)) return 70;
    if (hint.includes(needle)) return 70;
    if (needleCompact && compactUiText(normalizeUiText(resourceId)).includes(needleCompact)) return 68;
    if (needleCompact && textCompact.includes(needleCompact)) return 68;
    if (needleCompact && descCompact.includes(needleCompact)) return 68;
    if (needleCompact && hintCompact.includes(needleCompact)) return 68;
    if (klass.includes(needle)) return 50;
    if (packageName.includes(needle)) return 30;
    return -1;
  }

  // Fallback for POC: substring search across common attrs.
  if (resourceId.includes(q)) return 60;
  if (text.includes(q)) return 60;
  if (desc.includes(q)) return 60;
  if (hint.includes(q)) return 60;
  {
    const qCompact = compactUiText(normalizeUiText(q));
    if (qCompact) {
      if (compactUiText(normalizeUiText(resourceId)).includes(qCompact)) return 58;
      if (textCompact.includes(qCompact)) return 58;
      if (descCompact.includes(qCompact)) return 58;
      if (hintCompact.includes(qCompact)) return 58;
    }
  }
  if (klass.includes(q)) return 30;
  if (packageName.includes(q)) return 15;
  return -1;
}

function parseBounds(input) {
  const m = String(input).match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  return {
    left: Number(m[1]),
    top: Number(m[2]),
    right: Number(m[3]),
    bottom: Number(m[4])
  };
}

function nodeArea(node) {
  if (!node?.bounds) return Number.MAX_SAFE_INTEGER;
  const width = Math.max(0, node.bounds.right - node.bounds.left);
  const height = Math.max(0, node.bounds.bottom - node.bounds.top);
  return width * height;
}

function isTruthyAttr(value) {
  return String(value).toLowerCase() === "true";
}

function normalizeUiText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function compactUiText(value) {
  return normalizeUiText(value).replace(/[^a-z0-9]+/g, "");
}

function summarizeUiSelectorProbe(xml, selector) {
  const nodes = parseUiAutomatorXmlNodes(xml);
  const q = String(selector || "").trim();
  const preview = [];
  let hintCount = 0;
  let editTextCount = 0;

  for (const node of nodes) {
    const attrs = node.attrs || {};
    if ((attrs.class || "").includes("EditText")) editTextCount += 1;
    if (attrs.hint) hintCount += 1;
    if (preview.length >= 3) continue;
    if (!attrs.hint && !attrs.text && !attrs["content-desc"]) continue;
    preview.push(
      {
        class: attrs.class || "",
        text: shortText(attrs.text || "", 40),
        desc: shortText(attrs["content-desc"] || "", 40),
        hint: shortText(attrs.hint || "", 40)
      }
    );
  }

  return stableStringify({
    selector: q,
    node_count: nodes.length,
    edit_text_count: editTextCount,
    hint_count: hintCount,
    preview
  });
}

function xmlUnescape(value) {
  return String(value)
    .replaceAll("&quot;", "\"")
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

function shortText(value, max = 120) {
  const text = String(value || "");
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

async function execBinary(command, args, { timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const { spawn } = await import("node:child_process");
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal: controller.signal
    });

    const stdoutChunks = [];
    const stderrChunks = [];

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    const code = await new Promise((resolveCode, rejectCode) => {
      child.on("error", rejectCode);
      child.on("close", resolveCode);
    });

    if (code !== 0) {
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      throw new Error(`${command} ${args.join(" ")} exited with code ${code}: ${stderr}`.trim());
    }

    return Buffer.concat(stdoutChunks);
  } finally {
    clearTimeout(timeout);
  }
}
