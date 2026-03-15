import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";

import { replayTranscript } from "../runtime/reference/replay.js";
import { readTranscriptFile, writeTranscriptFile } from "../runtime/reference/transcript.js";
import { assertValidTranscript } from "../runtime/reference/validator.js";
import { writeArtifactContent } from "../workers/common/storage.js";
import { AdbExecutor } from "../workers/adb/executor.js";
import { FakeExecutor } from "../workers/fake/executor.js";
import { IosSimExecutor } from "../workers/ios-sim/executor.js";
import { ESVPManagedProxyManager } from "./network-proxy-manager.js";

function randomId(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function nowIso() {
  return new Date().toISOString();
}

export class ESVPReferenceSessionManager {
  constructor(options = {}) {
    this.rootDir = resolve(options.rootDir || process.cwd(), "runs");
    this.sessions = new Map();
    this.networkProxyManager =
      options.networkProxyManager ||
      new ESVPManagedProxyManager({
        bindHost: options.managedProxyBindHost,
        advertiseHost: options.managedProxyAdvertiseHost,
      });
    this.executors = {
      fake: options.fakeExecutor || new FakeExecutor(),
      adb: options.adbExecutor || new AdbExecutor(),
      "ios-sim": options.iosSimExecutor || new IosSimExecutor(),
    };
  }

  async init() {
    await mkdir(this.rootDir, { recursive: true });
    await this.loadPersistedSessions();
  }

  listSessions() {
    return [...this.sessions.values()]
      .map((session) => this.publicSession(session))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  getSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return this.publicSession(session);
  }

  async createSession(input = {}) {
    const executorName = String(input.executor || "fake");
    const executor = this.executors[executorName];
    if (!executor) {
      throw new Error(`executor desconhecido: ${executorName}`);
    }

    const sessionId = input.sessionId || randomId("sess");
    if (this.sessions.has(sessionId)) {
      throw new Error(`session_id já existe: ${sessionId}`);
    }

    const runDir = resolve(this.rootDir, sessionId);
    await mkdir(runDir, { recursive: true });

    const target = input.target || executor.target;
    const meta = sanitizeMeta(input.meta);
    const transcript = [
      {
        t: 0,
        type: "session_started",
        session_id: sessionId,
        target,
        meta: {
          executor: executorName,
          ...meta,
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        },
      },
    ];

    const context = await executor.startSession({
      sessionId,
      runDir,
      target,
      deviceId: input.deviceId || null,
      meta,
    });

    const session = {
      id: sessionId,
      executorName,
      executor,
      context,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      status: "running",
      error: null,
      recovered: false,
      meta,
      runDir,
      transcriptPath: resolve(runDir, "transcript.jsonl"),
      transcriptPathRelative: relativeRunsPath(this.rootDir, runDir, "transcript.jsonl"),
      manifestPath: resolve(runDir, "session.json"),
      manifestPathRelative: relativeRunsPath(this.rootDir, runDir, "session.json"),
      transcript,
      actionCount: 0,
      checkpointCount: 0,
      artifactCount: 0,
      network: createInitialNetworkState(executor),
    };

    this.sessions.set(sessionId, session);
    await this.persistSessionState(session);
    return this.publicSession(session);
  }

  async runActions(sessionId, actions, options = {}) {
    const session = this.requireMutableSession(sessionId);
    if (!Array.isArray(actions) || actions.length === 0) {
      throw new Error("actions deve ser um array não vazio");
    }

    const appended = [];
    for (const action of actions) {
      const normalized = normalizeAction(action, options);
      const result = await session.executor.executeAction(session.context, normalized);
      appendSessionEvents(session, result.events);
      appended.push(...result.events);

      if (result.status === "failed") {
        session.status = "failed";
        session.error = result.error || "action failed";
        if (!hasFinished(session.transcript)) {
          const finishEvent = {
            t: lastEventTime(session.transcript),
            type: "session_finished",
            status: "failed",
            error: session.error,
          };
          appendSessionEvents(session, [finishEvent]);
          appended.push(finishEvent);
        }
        await this.persistSessionState(session);
        return {
          session: this.publicSession(session),
          appended_events: appended,
          failed: true,
        };
      }
    }

    if (options.finish === true) {
      const finishResult = await this.finishSessionInternal(session, options);
      appended.push(...finishResult.events);
    } else {
      await this.persistSessionState(session);
    }

    return {
      session: this.publicSession(session),
      appended_events: appended,
      failed: false,
    };
  }

  async finishSession(sessionId, options = {}) {
    const session = this.requireSession(sessionId);
    if (session.status === "finished" || session.status === "failed" || session.status === "interrupted") {
      return this.publicSession(session);
    }
    this.assertSessionMutable(session);
    await this.finishSessionInternal(session, options);
    return this.publicSession(session);
  }

  async captureCheckpoint(sessionId, label) {
    const session = this.requireMutableSession(sessionId);
    const event = await session.executor.captureCheckpoint(session.context, label);
    appendSessionEvents(session, [event]);
    await this.persistSessionState(session);
    return event;
  }

  async listAdbDevices() {
    return this.executors.adb.listDevices();
  }

  async listIosSimDevices() {
    return this.executors["ios-sim"].listDevices();
  }

  getSessionTranscript(sessionId) {
    const session = this.requireSession(sessionId);
    return {
      session_id: session.id,
      status: session.status,
      transcript_path: session.transcriptPathRelative,
      events: session.transcript,
    };
  }

  listSessionArtifacts(sessionId) {
    const session = this.requireSession(sessionId);
    return session.transcript
      .filter((event) => event.type === "artifact")
      .map((event) => ({
        t: event.t,
        kind: event.kind,
        path: event.path,
        sha256: event.sha256,
        bytes: event.bytes,
        meta: event.meta || null,
        abs_path: resolve(session.runDir, event.path),
      }));
  }

  resolveSessionArtifactPath(sessionId, artifactPath) {
    const session = this.requireSession(sessionId);
    const normalized = normalizeArtifactRelativePath(artifactPath);
    const absPath = resolve(session.runDir, normalized);
    const root = session.runDir.endsWith(sep) ? session.runDir : `${session.runDir}${sep}`;
    if (!absPath.startsWith(root)) {
      throw new Error("artifact path fora do run_dir");
    }

    return {
      sessionId: session.id,
      runDir: session.runDir,
      path: normalized,
      absPath,
    };
  }

  getSessionNetwork(sessionId) {
    const session = this.requireSession(sessionId);
    return {
      session: this.publicSession(session),
      network: this.buildPublicNetwork(session),
    };
  }

  async configureSessionNetwork(sessionId, input = {}) {
    const session = this.requireMutableSession(sessionId);
    if (typeof session.executor.configureNetwork !== "function") {
      throw new Error(`executor ${session.executorName} não suporta configuração de rede`);
    }

    const profile = normalizeNetworkProfileInput(input);
    const previousProxyArtifacts = await this.releaseManagedProxyArtifacts(session, {
      reason: "reconfigure",
    });
    const managedProxyResult = await this.prepareManagedProxy(session, profile);
    const effectiveProfile = managedProxyResult?.effectiveProfile || profile;
    const result = await session.executor.configureNetwork(session.context, effectiveProfile);
    const actionEvent = {
      t: lastEventTime(session.transcript),
      type: "action",
      name: "network.configure",
      args: profile,
    };
    const artifactEvent = await persistSessionNetworkArtifact(session, "network_profile", {
      label: profile.label || "network-profile",
      payload: {
        profile,
        effective_profile: effectiveProfile,
        managed_proxy: managedProxyResult?.proxy || null,
        result,
      },
      artifactMeta: {
        profile_name: profile.profile || null,
      },
    });

    appendSessionEvents(session, [actionEvent, ...previousProxyArtifacts, artifactEvent]);
    session.network = {
      ...session.network,
      supported: true,
      capabilities: mergeNetworkCapabilities(result?.capabilities, managedProxyResult?.capabilities, session.network?.capabilities),
      active_profile: profile,
      effective_profile: effectiveProfile,
      managed_proxy: managedProxyResult?.proxy || null,
      configured_at: nowIso(),
      last_result: sanitizeNetworkResult({
        ...result,
        managed_proxy: managedProxyResult?.proxy || null,
      }),
      last_error: result?.error || null,
    };
    await this.persistSessionState(session);

    return {
      session: this.publicSession(session),
      network: this.buildPublicNetwork(session),
      applied: result,
      profile_artifact: summarizeArtifactEvent(artifactEvent),
    };
  }

  async clearSessionNetwork(sessionId, input = {}) {
    const session = this.requireMutableSession(sessionId);
    if (typeof session.executor.clearNetwork !== "function") {
      throw new Error(`executor ${session.executorName} não suporta limpeza de rede`);
    }

    const result = await session.executor.clearNetwork(session.context, input || {});
    const proxyArtifacts = await this.releaseManagedProxyArtifacts(session, {
      reason: "network-clear",
    });
    const actionEvent = {
      t: lastEventTime(session.transcript),
      type: "action",
      name: "network.clear",
      args: {},
    };
    const artifactEvent = await persistSessionNetworkArtifact(session, "network_profile", {
      label: "network-clear",
      payload: {
        cleared: true,
        result,
      },
      artifactMeta: {
        cleared: true,
      },
    });

    appendSessionEvents(session, [actionEvent, ...proxyArtifacts, artifactEvent]);
    session.network = {
      ...session.network,
      active_profile: null,
      effective_profile: null,
      managed_proxy: null,
      cleared_at: nowIso(),
      last_result: sanitizeNetworkResult(result),
      last_error: result?.error || null,
    };
    await this.persistSessionState(session);

    return {
      session: this.publicSession(session),
      network: this.buildPublicNetwork(session),
      cleared: result,
      profile_artifact: summarizeArtifactEvent(artifactEvent),
    };
  }

  async attachSessionNetworkTrace(sessionId, input = {}) {
    const session = this.requireSession(sessionId);
    const trace = normalizeNetworkTraceInput(input);
    const artifactEvent = await persistSessionNetworkArtifact(session, "network_trace", {
      label: trace.label || trace.trace_kind,
      payload: trace.payload,
      format: trace.format,
      traceKind: trace.trace_kind,
      artifactMeta: {
        trace_kind: trace.trace_kind,
        source: trace.source,
        request_id: trace.request_id,
        url: trace.url,
        method: trace.method,
        status_code: trace.status_code,
      },
    });

    if (hasFinished(session.transcript)) {
      insertEventsBeforeSessionFinished(session.transcript, [artifactEvent]);
      recountEvents(session, [artifactEvent]);
      session.updatedAt = nowIso();
    } else {
      appendSessionEvents(session, [artifactEvent]);
    }

    const traceKinds = new Set(session.network?.trace_kinds || []);
    traceKinds.add(trace.trace_kind);
    session.network = {
      ...session.network,
      trace_count: Number(session.network?.trace_count || 0) + 1,
      trace_kinds: [...traceKinds],
    };
    await this.persistSessionState(session);

    return {
      session: this.publicSession(session),
      network: this.buildPublicNetwork(session),
      attached_trace: summarizeArtifactEvent(artifactEvent),
    };
  }

  validateSessionReplay(sessionId) {
    const session = this.requireSession(sessionId);
    if (!hasFinished(session.transcript)) {
      throw new Error("sessão ainda não finalizada; finalize antes de validar replay");
    }

    if (session.executorName !== "fake") {
      return {
        ok: false,
        supported: false,
        reason: `replay determinístico disponível apenas para executor=fake (executor atual=${session.executorName})`,
        session: this.publicSession(session),
      };
    }

    try {
      const result = replayTranscript(session.transcript);
      return {
        ok: true,
        supported: true,
        result,
        session: this.publicSession(session),
      };
    } catch (error) {
      return {
        ok: false,
        supported: true,
        error: error instanceof Error ? error.message : String(error),
        session: this.publicSession(session),
      };
    }
  }

  analyzeReplayConsistency(sessionId) {
    const session = this.requireSession(sessionId);
    const transcript = session.transcript || [];
    const actions = transcript.filter((event) => event.type === "action");
    const checkpoints = transcript.filter((event) => event.type === "checkpoint");
    const artifacts = transcript.filter((event) => event.type === "artifact");
    const failure = transcript.find((event) => event.type === "session_finished" && event.status === "failed") || null;

    const tapActions = actions.filter((action) => action.name === "tap");
    const selectorTapCount = tapActions.filter((action) => action.args && typeof action.args.selector === "string").length;
    const coordinateTapCount = tapActions.filter(
      (action) => action.args && typeof action.args.x === "number" && typeof action.args.y === "number"
    ).length;
    const waitCount = actions.filter((action) => action.name === "wait").length;
    const waitForCount = actions.filter((action) => action.name === "waitFor").length;

    const artifactsByKind = artifacts.reduce((acc, event) => {
      acc[event.kind] = (acc[event.kind] || 0) + 1;
      return acc;
    }, {});

    const recommendations = [];
    let score = 100;

    if (actions.length === 0) {
      score -= 40;
      recommendations.push("registrar actions no transcript para fortalecer o replay");
    }
    if (checkpoints.length === 0) {
      score -= 25;
      recommendations.push("adicionar checkpoints regulares para comparação de replay");
    }
    if (coordinateTapCount > 0) {
      score -= Math.min(20, coordinateTapCount * 4);
      recommendations.push("preferir selectors em vez de coordenadas fixas");
    }
    if (waitCount > waitForCount && waitCount >= 2) {
      score -= Math.min(15, waitCount * 2);
      recommendations.push("trocar waits fixos por waitFor(selector)");
    }
    if (!artifactsByKind.screenshot) {
      score -= 10;
      recommendations.push("garantir screenshot em checkpoints e etapas críticas");
    }
    const uiTreeExpected = session.executorName === "adb";
    if (uiTreeExpected && !artifactsByKind.ui_tree) {
      score -= 10;
      recommendations.push("garantir ui_tree em checkpoints e etapas críticas");
    }
    const logcatExpected = session.executorName === "adb";
    if (failure && logcatExpected && !artifactsByKind.logcat) {
      score -= 15;
      recommendations.push("capturar logcat em falhas");
    }

    score = Math.max(0, Math.min(100, score));
    const verdict = score >= 85 ? "strong" : score >= 65 ? "moderate" : "weak";

    const deterministic =
      session.executorName === "fake" && hasFinished(transcript)
        ? this.validateSessionReplay(sessionId)
        : {
            ok: false,
            supported: false,
            reason:
              session.executorName === "fake"
                ? "sessão ainda não finalizada"
                : "validação determinística atual está disponível apenas para fake; adb/ios-sim usam score + checkpoints",
          };

    return {
      session: this.publicSession(session),
      replay_consistency: {
        version: 1,
        objective: "replay_consistency",
        score,
        verdict,
        deterministic_validation: deterministic,
        metrics: {
          action_count: actions.length,
          checkpoint_count: checkpoints.length,
          artifact_count: artifacts.length,
          tap_selector_count: selectorTapCount,
          tap_coordinate_count: coordinateTapCount,
          wait_count: waitCount,
          wait_for_count: waitForCount,
          artifacts_by_kind: artifactsByKind,
        },
        recommendations: [...new Set(recommendations)],
      },
    };
  }

  async replaySessionToNewSession(sessionId, options = {}) {
    const original = this.requireSession(sessionId);
    if (!hasFinished(original.transcript)) {
      throw new Error("finalize a sessão original antes de rodar replay");
    }

    const extracted = extractReplayActionsFromTranscript(original.transcript);
    if (!extracted.actions.length) {
      throw new Error("transcript não contém actions replayáveis");
    }

    const replayExecutor = String(options.executor || original.executorName || "fake");
    if (!this.executors[replayExecutor]) {
      throw new Error(`executor desconhecido para replay: ${replayExecutor}`);
    }

    const deviceId =
      options.deviceId !== undefined
        ? options.deviceId
        : executorRequiresDeviceId(replayExecutor)
          ? original.context?.deviceId || null
          : null;
    if (executorRequiresDeviceId(replayExecutor) && !deviceId) {
      throw new Error(`replay em ${replayExecutor} requer deviceId (ou sessão original com deviceId)`);
    }

    const replaySession = await this.createSession({
      executor: replayExecutor,
      deviceId,
      meta: {
        source: "replay-run",
        replay_of: original.id,
        ...(sanitizeMeta(options.meta)),
      },
    });

    const run = await this.runActions(replaySession.id, extracted.actions, {
      finish: true,
      captureLogcat: options.captureLogcat !== false,
    });

    const replayTranscriptPayload = this.getSessionTranscript(replaySession.id);
    const comparison = compareCheckpointSequences({
      expectedTranscript: original.transcript,
      actualTranscript: replayTranscriptPayload.events,
      strategy: comparisonStrategyForExecutors(original.executorName, replayExecutor),
    });

    return {
      original_session: this.publicSession(original),
      replay_session: this.getSession(replaySession.id),
      extraction: extracted,
      run_summary: {
        failed: run.failed,
        appended_events: run.appended_events.length,
        session: run.session,
      },
      checkpoint_comparison: comparison,
    };
  }

  publicSession(session) {
    const lastEvent = session.transcript[session.transcript.length - 1];
    return {
      id: session.id,
      executor: session.executorName,
      status: session.status,
      error: session.error,
      recovered: session.recovered === true,
      mutable: session.recovered !== true && session.status === "running",
      created_at: session.createdAt,
      updated_at: session.updatedAt,
      target: session.context?.target || null,
      device_id: session.context?.deviceId || null,
      meta: session.meta || {},
      run_dir: session.runDir,
      transcript_path: session.transcriptPath,
      transcript_path_relative: session.transcriptPathRelative,
      manifest_path: session.manifestPath,
      manifest_path_relative: session.manifestPathRelative,
      action_count: session.actionCount,
      checkpoint_count: session.checkpointCount,
      artifact_count: session.artifactCount,
      event_count: session.transcript.length,
      last_event_type: lastEvent?.type || null,
      last_event_t: lastEvent?.t ?? 0,
      network: this.buildPublicNetwork(session),
    };
  }

  requireSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`sessão não encontrada: ${sessionId}`);
    }
    return session;
  }

  requireMutableSession(sessionId) {
    const session = this.requireSession(sessionId);
    this.assertSessionMutable(session);
    return session;
  }

  assertSessionMutable(session) {
    if (session.recovered === true) {
      throw new Error(`sessão ${session.id} foi restaurada do disco e está em modo somente leitura`);
    }
    if (session.status !== "running") {
      throw new Error(`sessão ${session.id} não está running (status=${session.status})`);
    }
  }

  buildPublicNetwork(session) {
    return {
      ...(session.network || {}),
      capabilities: session.network?.capabilities || session.executor?.networkCapabilities || null,
    };
  }

  async finishSessionInternal(session, options = {}) {
    const finishResult = await session.executor.finishSession(session.context, {
      captureLogcat: options.captureLogcat,
    });
    const finishEvents = [];

    if (Array.isArray(finishResult.events) && finishResult.events.length) {
      appendSessionEvents(session, finishResult.events);
      finishEvents.push(...finishResult.events);
    }

    const proxyArtifacts = await this.releaseManagedProxyArtifacts(session, {
      reason: "session-finish",
    });
    if (proxyArtifacts.length) {
      appendSessionEvents(session, proxyArtifacts);
      finishEvents.push(...proxyArtifacts);
    }

    session.status = "finished";
    session.error = null;
    session.network = {
      ...session.network,
      managed_proxy: null,
    };
    const sessionFinishedEvent = {
      t: lastEventTime(session.transcript),
      type: "session_finished",
      status: "ok",
    };
    appendSessionEvents(session, [sessionFinishedEvent]);
    finishEvents.push(sessionFinishedEvent);
    await this.persistSessionState(session);

    return {
      session: this.publicSession(session),
      events: finishEvents,
    };
  }

  async persistSessionState(session) {
    if (hasFinished(session.transcript)) {
      assertValidTranscript(session.transcript);
    }
    await writeTranscriptFile(session.transcriptPath, session.transcript);
    const manifest = {
      session: this.publicSession(session),
      meta: session.meta || {},
      persisted_at: nowIso(),
    };
    await writeFile(session.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  async prepareManagedProxy(session, profile) {
    if (!this.networkProxyManager.shouldManageProfile(profile)) {
      return null;
    }
    return this.networkProxyManager.configureSessionProxy({
      sessionId: session.id,
      session,
      profile,
    });
  }

  async releaseManagedProxyArtifacts(session, options = {}) {
    const release = await this.networkProxyManager.releaseSessionProxy(session.id, options);
    if (!release.managed || !Array.isArray(release.traces) || release.traces.length === 0) {
      return [];
    }

    const events = [];
    for (const trace of release.traces) {
      const artifactEvent = await persistSessionNetworkArtifact(session, "network_trace", {
        label: trace.label || trace.trace_kind,
        payload: trace.payload,
        format: trace.format || "json",
        traceKind: trace.trace_kind || "http_trace",
        artifactMeta: {
          ...(trace.artifactMeta || {}),
          source: trace.source || "esvp-managed-proxy",
        },
      });
      events.push(artifactEvent);
    }

    if (events.length) {
      const traceKinds = new Set(session.network?.trace_kinds || []);
      for (const trace of release.traces) {
        if (trace.trace_kind) traceKinds.add(String(trace.trace_kind));
      }
      session.network = {
        ...session.network,
        trace_count: Number(session.network?.trace_count || 0) + events.length,
        trace_kinds: [...traceKinds],
        managed_proxy: null,
      };
    }

    return events;
  }

  async loadPersistedSessions() {
    const entries = await readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const runDir = resolve(this.rootDir, entry.name);
      const transcriptPath = resolve(runDir, "transcript.jsonl");
      const transcriptInfo = await stat(transcriptPath).catch(() => null);
      if (!transcriptInfo?.isFile()) continue;

      try {
        const transcript = await readTranscriptFile(transcriptPath);
        const manifest = await readJsonFile(resolve(runDir, "session.json"));
        const session = this.recoverSessionFromDisk({
          runDir,
          transcriptPath,
          transcript,
          manifest,
          transcriptInfo,
        });
        this.sessions.set(session.id, session);
      } catch {
        // Ignore corrupted sessions during bootstrap; they can be inspected manually from disk.
      }
    }
  }

  recoverSessionFromDisk({ runDir, transcriptPath, transcript, manifest, transcriptInfo }) {
    const firstEvent = transcript.find((event) => event.type === "session_started") || {};
    const finishEvent = [...transcript].reverse().find((event) => event.type === "session_finished") || null;
    const manifestSession = manifest?.session || {};
    const executorName = String(
      manifestSession.executor || firstEvent?.meta?.executor || firstEvent?.meta?.executor_name || "fake"
    );
    const executor = this.executors[executorName] || null;
    const id = String(manifestSession.id || firstEvent.session_id || basename(runDir));
    const target = manifestSession.target || firstEvent.target || executor?.target || null;
    const deviceId = manifestSession.device_id || firstEvent?.meta?.deviceId || firstEvent?.meta?.device_id || null;
    const meta = sanitizeMeta(manifestSession.meta || manifest?.meta || firstEvent?.meta || {});

    const status = finishEvent
      ? finishEvent.status === "failed"
        ? "failed"
        : "finished"
      : "interrupted";
    const error =
      status === "failed"
        ? finishEvent?.error || manifestSession.error || "session failed"
        : status === "interrupted"
          ? manifestSession.error || "sessão restaurada sem contexto de execução ativo"
          : null;

    return {
      id,
      executorName,
      executor,
      context: {
        target,
        deviceId,
      },
      createdAt:
        manifestSession.created_at ||
        transcriptInfo.birthtime?.toISOString?.() ||
        transcriptInfo.mtime?.toISOString?.() ||
        nowIso(),
      updatedAt:
        manifestSession.updated_at ||
        transcriptInfo.mtime?.toISOString?.() ||
        nowIso(),
      status,
      error,
      recovered: true,
      meta,
      runDir,
      transcriptPath,
      transcriptPathRelative: relativeRunsPath(this.rootDir, runDir, "transcript.jsonl"),
      manifestPath: resolve(runDir, "session.json"),
      manifestPathRelative: relativeRunsPath(this.rootDir, runDir, "session.json"),
      transcript,
      actionCount: transcript.filter((event) => event.type === "action").length,
      checkpointCount: transcript.filter((event) => event.type === "checkpoint").length,
      artifactCount: transcript.filter((event) => event.type === "artifact").length,
      network: recoverNetworkState({
        transcript,
        manifestNetwork: manifestSession.network,
        capabilities: executor?.networkCapabilities || null,
      }),
    };
  }
}

function sanitizeMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  return JSON.parse(JSON.stringify(meta));
}

async function readJsonFile(filePath) {
  const text = await readFile(filePath, "utf8").catch(() => null);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function createInitialNetworkState(executor) {
  return {
    supported:
      typeof executor.configureNetwork === "function" ||
      typeof executor.clearNetwork === "function" ||
      typeof executor.attachNetworkTrace === "function",
    capabilities: executor.networkCapabilities || null,
    active_profile: null,
    configured_at: null,
    cleared_at: null,
    last_result: null,
    last_error: null,
    trace_count: 0,
    trace_kinds: [],
  };
}

function recoverNetworkState({ transcript, manifestNetwork, capabilities }) {
  if (manifestNetwork && typeof manifestNetwork === "object") {
    return {
      ...manifestNetwork,
      capabilities: manifestNetwork.capabilities || capabilities || null,
    };
  }

  const networkArtifacts = (transcript || []).filter((event) => event.type === "artifact" && String(event.kind || "").startsWith("network_"));
  const traceKinds = new Set();
  for (const event of networkArtifacts) {
    if (event.kind === "network_trace" && event.meta?.trace_kind) {
      traceKinds.add(String(event.meta.trace_kind));
    }
  }
  return {
    supported: networkArtifacts.length > 0 || Boolean(capabilities),
    capabilities: capabilities || null,
    active_profile: null,
    configured_at: null,
    cleared_at: null,
    last_result: null,
    last_error: null,
    trace_count: networkArtifacts.filter((event) => event.kind === "network_trace").length,
    trace_kinds: [...traceKinds],
  };
}

function summarizeArtifactEvent(event) {
  return {
    kind: event.kind,
    path: event.path,
    meta: event.meta || null,
  };
}

function recountEvents(session, events) {
  for (const event of events) {
    if (event.type === "action") session.actionCount += 1;
    if (event.type === "checkpoint") session.checkpointCount += 1;
    if (event.type === "artifact") session.artifactCount += 1;
  }
}

function appendSessionEvents(session, events) {
  if (!Array.isArray(events) || events.length === 0) return;
  session.transcript.push(...events);
  recountEvents(session, events);
  session.updatedAt = nowIso();
}

function normalizeAction(action, options = {}) {
  if (!action || typeof action !== "object") {
    throw new Error("action inválida: deve ser objeto");
  }
  if (typeof action.name !== "string" || !action.name) {
    throw new Error("action.name é obrigatório");
  }
  return {
    name: action.name,
    args: action.args && typeof action.args === "object" ? action.args : {},
    checkpointAfter:
      typeof action.checkpointAfter === "boolean" ? action.checkpointAfter : Boolean(options.checkpointAfterEach),
    checkpointLabel: action.checkpointLabel,
  };
}

function extractReplayActionsFromTranscript(transcript) {
  const actions = [];
  const skipped_actions = [];
  let pendingReplayActionIndex = -1;

  for (const event of transcript || []) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "action") {
      const name = String(event.name || "");
      if (!isReplayableTranscriptAction(name)) {
        skipped_actions.push({
          name,
          reason: "non_replayable_action",
        });
        pendingReplayActionIndex = -1;
        continue;
      }
      actions.push({
        name,
        args: sanitizeReplayActionArgs(event.args),
        checkpointAfter: false,
      });
      pendingReplayActionIndex = actions.length - 1;
      continue;
    }

    if (event.type === "checkpoint" && pendingReplayActionIndex >= 0) {
      const action = actions[pendingReplayActionIndex];
      action.checkpointAfter = true;
      if (event.label) action.checkpointLabel = event.label;
      pendingReplayActionIndex = -1;
      continue;
    }

    if (event.type === "session_finished") {
      break;
    }
  }

  return {
    action_count: actions.length,
    skipped_action_count: skipped_actions.length,
    actions,
    skipped_actions,
  };
}

function sanitizeReplayActionArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (String(key).startsWith("_")) continue;
    out[key] = value;
  }
  return out;
}

function isReplayableTranscriptAction(name) {
  if (!name) return false;
  if (String(name).startsWith("monitor.")) return false;
  if (String(name).startsWith("network.")) return false;
  return true;
}

function executorRequiresDeviceId(executorName) {
  return executorName === "adb" || executorName === "ios-sim";
}

function comparisonStrategyForExecutors(originalExecutor, replayExecutor) {
  if (originalExecutor === "adb" || replayExecutor === "adb") {
    return "adb_ui_primary";
  }
  if (originalExecutor === "ios-sim" || replayExecutor === "ios-sim") {
    return "ios_step_parity";
  }
  return "strict_visual";
}

function compareCheckpointSequences({ expectedTranscript, actualTranscript, strategy = "strict_visual" }) {
  const expected = (expectedTranscript || []).filter((event) => event.type === "checkpoint");
  const actual = (actualTranscript || []).filter((event) => event.type === "checkpoint");
  const maxLen = Math.max(expected.length, actual.length);
  const comparisons = [];
  let matchedMain = 0;
  let matchedLabel = 0;
  let matchedUi = 0;
  let matchedScreen = 0;
  let matchedState = 0;

  for (let index = 0; index < maxLen; index += 1) {
    const exp = expected[index] || null;
    const act = actual[index] || null;
    const row = {
      index,
      expected: exp
        ? {
            t: exp.t ?? null,
            label: exp.label || null,
            ui_hash: exp.ui_hash,
            screen_hash: exp.screen_hash,
            state_hash: exp.state_hash || null,
          }
        : null,
      actual: act
        ? {
            t: act.t ?? null,
            label: act.label || null,
            ui_hash: act.ui_hash,
            screen_hash: act.screen_hash,
            state_hash: act.state_hash || null,
          }
        : null,
      ui_hash_match: Boolean(exp && act && exp.ui_hash === act.ui_hash),
      screen_hash_match: Boolean(exp && act && exp.screen_hash === act.screen_hash),
      state_hash_match: Boolean(exp && act && exp.state_hash && act.state_hash && exp.state_hash === act.state_hash),
      label_match: Boolean(exp && act && exp.label && act.label && normalizeCheckpointLabel(exp.label) === normalizeCheckpointLabel(act.label)),
    };
    row.strict_match = Boolean(row.ui_hash_match && row.screen_hash_match);
    row.main_match =
      strategy === "adb_ui_primary"
        ? Boolean(row.ui_hash_match)
        : strategy === "ios_step_parity"
          ? Boolean(row.label_match || row.strict_match)
          : Boolean(row.strict_match);
    if (row.label_match) matchedLabel += 1;
    if (row.ui_hash_match) matchedUi += 1;
    if (row.screen_hash_match) matchedScreen += 1;
    if (row.state_hash_match) matchedState += 1;
    if (row.main_match) matchedMain += 1;
    comparisons.push(row);
  }

  const expectedCount = expected.length;
  const mainRate = expectedCount > 0 ? matchedMain / expectedCount : 0;
  const verdict =
    expectedCount === 0 ? "no_checkpoints" : mainRate >= 0.8 ? "pass" : mainRate >= 0.5 ? "partial" : "fail";

  return {
    strategy,
    expected_checkpoint_count: expected.length,
    actual_checkpoint_count: actual.length,
    matched_main_count: matchedMain,
    matched_label_count: matchedLabel,
    matched_ui_count: matchedUi,
    matched_screen_count: matchedScreen,
    matched_state_count: matchedState,
    main_match_rate: Number(mainRate.toFixed(3)),
    label_match_rate: Number((expectedCount > 0 ? matchedLabel / expectedCount : 0).toFixed(3)),
    ui_match_rate: Number((expectedCount > 0 ? matchedUi / expectedCount : 0).toFixed(3)),
    screen_match_rate: Number((expectedCount > 0 ? matchedScreen / expectedCount : 0).toFixed(3)),
    state_match_rate: Number((expectedCount > 0 ? matchedState / expectedCount : 0).toFixed(3)),
    strict_match_rate: Number(
      (expectedCount > 0 ? comparisons.filter((row) => row.strict_match).length / expectedCount : 0).toFixed(3)
    ),
    verdict,
    divergences: comparisons.filter((row) => !row.main_match).slice(0, 20),
    comparisons: comparisons.slice(0, 50),
  };
}

function normalizeCheckpointLabel(label) {
  return String(label || "")
    .trim()
    .toLowerCase();
}

function hasFinished(transcript) {
  return transcript.some((event) => event.type === "session_finished");
}

function lastEventTime(transcript) {
  return transcript.length ? transcript[transcript.length - 1].t : 0;
}

function lastEventTimeBeforeFinish(transcript) {
  const finishIdx = transcript.findIndex((event) => event.type === "session_finished");
  if (finishIdx <= 0) return 0;
  return transcript[finishIdx - 1]?.t ?? 0;
}

function insertEventsBeforeSessionFinished(transcript, events) {
  if (!Array.isArray(events) || events.length === 0) return;
  const finishIdx = transcript.findIndex((event) => event.type === "session_finished");
  if (finishIdx < 0) {
    transcript.push(...events);
    return;
  }
  transcript.splice(finishIdx, 0, ...events);
}

function relativeRunsPath(rootDir, runDir, filename) {
  if (!runDir.startsWith(rootDir)) return resolve(runDir, filename);
  return `runs/${runDir.slice(rootDir.length + 1)}/${filename}`;
}

function normalizeArtifactRelativePath(input) {
  const raw = String(input || "").trim();
  if (!raw) {
    throw new Error("artifact path vazio");
  }

  const segments = raw
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean);
  const normalized = segments.join("/");
  if (!normalized) {
    throw new Error("artifact path inválido");
  }
  if (segments.some((segment) => segment === "..")) {
    throw new Error("artifact path inválido");
  }
  return normalized;
}

function normalizeNetworkProfileInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("network profile inválido: deve ser objeto");
  }

  const profile = input.profile ? String(input.profile) : null;
  const label = input.label ? String(input.label) : null;
  const proxyInput = input.proxy && typeof input.proxy === "object" ? input.proxy : null;
  const faultsInput = input.faults && typeof input.faults === "object" ? input.faults : null;
  const captureInput = input.capture && typeof input.capture === "object" ? input.capture : null;

  return {
    profile,
    label,
    connectivity: normalizeNetworkConnectivity(input.connectivity),
    proxy: proxyInput
      ? {
          host: proxyInput.host ? String(proxyInput.host) : null,
          port: proxyInput.port != null ? Number(proxyInput.port) : null,
          protocol: proxyInput.protocol ? String(proxyInput.protocol) : "http",
          bypass: Array.isArray(proxyInput.bypass) ? proxyInput.bypass.map((value) => String(value)) : [],
          bind_host: proxyInput.bind_host ? String(proxyInput.bind_host) : proxyInput.bindHost ? String(proxyInput.bindHost) : null,
          advertise_host: proxyInput.advertise_host
            ? String(proxyInput.advertise_host)
            : proxyInput.advertiseHost
              ? String(proxyInput.advertiseHost)
              : null,
        }
      : null,
    faults: faultsInput
      ? {
          delay_ms: numberOrNull(faultsInput.delay_ms ?? faultsInput.delayMs),
          timeout: faultsInput.timeout === true,
          offline_partial: faultsInput.offline_partial === true || faultsInput.offlinePartial === true,
          status_code: numberOrNull(faultsInput.status_code ?? faultsInput.statusCode),
          body_patch: faultsInput.body_patch ?? faultsInput.bodyPatch ?? null,
        }
      : null,
    capture: captureInput
      ? {
          enabled: captureInput.enabled !== false,
          mode: captureInput.mode ? String(captureInput.mode) : null,
        }
      : null,
  };
}

function normalizeNetworkConnectivity(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return null;
  if (raw === "offline" || raw === "online" || raw === "reset") return raw;
  throw new Error(`network connectivity inválida: ${value}`);
}

function normalizeNetworkTraceInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("network trace inválido: deve ser objeto");
  }

  const traceKind = String(input.trace_kind || input.kind || "http_trace").trim();
  if (!traceKind) throw new Error("network trace.trace_kind é obrigatório");

  const payload = input.payload ?? input.trace ?? input.content;
  if (payload == null) {
    throw new Error("network trace.payload é obrigatório");
  }

  return {
    trace_kind: traceKind,
    label: input.label ? String(input.label) : null,
    format: inferNetworkTraceFormat(input.format, payload, traceKind),
    payload,
    source: input.source ? String(input.source) : null,
    request_id: input.request_id ? String(input.request_id) : null,
    url: input.url ? String(input.url) : null,
    method: input.method ? String(input.method) : null,
    status_code: input.status_code != null ? Number(input.status_code) : null,
  };
}

function inferNetworkTraceFormat(explicitFormat, payload, traceKind) {
  if (explicitFormat) return String(explicitFormat);
  if (traceKind === "har") return "har";
  if (typeof payload === "string") return "text";
  return "json";
}

async function persistSessionNetworkArtifact(session, kind, options = {}) {
  const relativePath = buildNetworkArtifactPath(session, kind, options);
  const content = serializeNetworkArtifactPayload(options.payload, options.format);
  const written = await writeArtifactContent(session.runDir, relativePath, content);
  const eventT = hasFinished(session.transcript) ? lastEventTimeBeforeFinish(session.transcript) : lastEventTime(session.transcript);
  return {
    t: eventT,
    type: "artifact",
    kind,
    path: relativePath,
    sha256: written.sha256,
    bytes: written.bytes,
    meta: {
      ...(options.label ? { label: options.label } : {}),
      ...(options.traceKind ? { trace_kind: options.traceKind } : {}),
      ...(options.artifactMeta && typeof options.artifactMeta === "object" ? options.artifactMeta : {}),
    },
  };
}

function serializeNetworkArtifactPayload(payload, format) {
  if (Buffer.isBuffer(payload)) return payload;
  if (format === "json" || format === "har") {
    return Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
  return Buffer.from(String(payload), "utf8");
}

function buildNetworkArtifactPath(session, kind, options = {}) {
  const existingCount = (session.transcript || []).filter(
    (event) => event.type === "artifact" && String(event.kind || "").startsWith("network_")
  ).length;
  const seq = String(existingCount + 1).padStart(3, "0");
  const safeBase = slugify(options.label || options.traceKind || kind);
  const ext = networkArtifactExt(kind, options.format, options.traceKind);
  return `network/${seq}-${kind}-${safeBase}${ext}`;
}

function networkArtifactExt(kind, format, traceKind) {
  if (kind === "network_trace" && traceKind === "har") return ".har.json";
  if (format === "json" || format === "har") return ".json";
  if (format === "txt" || format === "text") return ".txt";
  return ".json";
}

function sanitizeNetworkResult(result) {
  if (!result || typeof result !== "object") return result ?? null;
  return JSON.parse(JSON.stringify(result));
}

function numberOrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "artifact";
}

function mergeNetworkCapabilities(...caps) {
  const normalized = caps.filter((value) => value && typeof value === "object");
  if (!normalized.length) return null;
  return Object.assign({}, ...normalized);
}
