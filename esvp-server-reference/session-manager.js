import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";

import { replayTranscript } from "../runtime/reference/replay.js";
import { writeTranscriptFile } from "../runtime/reference/transcript.js";
import { assertValidTranscript } from "../runtime/reference/validator.js";
import {
  assertValidPayloadsV1,
  decodeTranscript,
  detectTranscriptVersion,
  newEventId,
  readTrustedKeyFiles,
  sha256Hex,
  verifyCapsuleDir,
  verifyTranscriptBytes,
} from "../runtime/reference/v1.js";
import { writeArtifactContent } from "../workers/common/storage.js";
import { AdbExecutor } from "../workers/adb/executor.js";
import { FakeExecutor } from "../workers/fake/executor.js";
import { IosSimExecutor } from "../workers/ios-sim/executor.js";
import { KelvinExecutor } from "../workers/kelvin/executor.js";
import { ESVPManagedProxyManager } from "./network-proxy-manager.js";

function randomId(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function nowIso() {
  return new Date().toISOString();
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,160}$/;
/** Artifact kinds that point at a sealed capsule folder (capsule.json inside it). */
const CAPSULE_ARTIFACT_KINDS = new Set(["kelvin_capsule"]);

/**
 * What the server knows about a transcript it wrote or imported: the SHA-256 of the exact
 * bytes, the version, the event count, the session id and, for v1, the chain head.
 */
function transcriptAnchor(bytes, version, events, chainHead) {
  let head = chainHead ?? null;
  if (version === "v1" && head === null) {
    const text = bytes.toString("utf8").trimEnd();
    const last = text.slice(text.lastIndexOf("\n") + 1);
    try {
      head = last ? JSON.parse(last).payloadHash ?? null : null;
    } catch {
      head = null;
    }
  }
  const started = events.find((event) => event?.type === "session_started");
  return {
    transcript_version: version,
    transcript_sha256: sha256Hex(bytes),
    event_count: events.length,
    chain_head: version === "v1" ? head : null,
    session_id: typeof started?.session_id === "string" ? started.session_id : null,
  };
}

function validAnchor(anchor) {
  if (!anchor || typeof anchor !== "object") return null;
  if (!["v0", "v1"].includes(anchor.transcript_version)) return null;
  if (typeof anchor.transcript_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(anchor.transcript_sha256)) return null;
  if (!Number.isInteger(anchor.event_count) || anchor.event_count < 0) return null;
  return {
    transcript_version: anchor.transcript_version,
    transcript_sha256: anchor.transcript_sha256,
    event_count: anchor.event_count,
    chain_head: typeof anchor.chain_head === "string" ? anchor.chain_head : null,
    session_id: typeof anchor.session_id === "string" ? anchor.session_id : null,
  };
}

/** Compares transcript bytes (and their verification) with the session's anchor. */
function checkTranscriptAnchor(anchor, sessionVersion, bytes, transcript) {
  if (!anchor) {
    return {
      checked: false,
      ok: false,
      errors: [{ code: "anchor_missing", message: "the server holds no anchor for this transcript (written before anchors existed, or session.json lost it); its content cannot be tied to what the server wrote" }],
    };
  }
  const errors = [];
  const digest = sha256Hex(bytes);
  if (transcript.version !== anchor.transcript_version || sessionVersion !== anchor.transcript_version) {
    errors.push({ code: "version_mismatch", expected: anchor.transcript_version, found: transcript.version });
  }
  if (digest !== anchor.transcript_sha256) {
    errors.push({ code: "transcript_digest_mismatch", expected: anchor.transcript_sha256, found: digest });
  }
  if (typeof transcript.events === "number" && transcript.events !== anchor.event_count) {
    errors.push({ code: "event_count_mismatch", expected: anchor.event_count, found: transcript.events });
  }
  return { checked: true, ok: errors.length === 0, ...anchor, errors };
}

function capsuleProblem(c) {
  if (c.error?.code) return c.error.code;
  if (c.seal && c.seal.trusted !== true) return "sealed by a key that is not trusted (ESVP_TRUSTED_KEYS)";
  if (c.integrity !== true) return "integrity or schema";
  if (c.profile && !c.profile.ok) return `kelvin-cli profile: ${c.profile.errors.join("; ")}`;
  return "not verified";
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
      kelvin: options.kelvinExecutor || new KelvinExecutor(),
    };
    // ESVP v1 (hash chain, rfc8785 mode) is the default; "v0" keeps the old unchained lines.
    this.transcriptVersion = options.transcriptVersion === "v0" ? "v0" : "v1";
    // Public keys (base64) trusted when verifying capsules attached to sessions.
    this.trustedKeys = [
      ...(Array.isArray(options.trustedKeys) ? options.trustedKeys : []),
      ...readTrustedKeyFiles(Array.isArray(options.trustedKeyFiles) ? options.trustedKeyFiles : []),
    ];
  }

  /** Stops every executor process still running (Kelvin runs). */
  async close() {
    for (const session of this.sessions.values()) {
      if (session.status === "running" && typeof session.executor?.abortSession === "function") {
        await session.executor.abortSession(session.context).catch(() => {});
      }
    }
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
      transcriptVersion: this.transcriptVersion,
      eventIds: new WeakMap(),
      imported: false,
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
        if (typeof session.executor.failSession === "function") {
          // Executors that own a run (kelvin) close and seal it as failed.
          const failed = await session.executor.failSession(session.context, { error: session.error }).catch((error) => ({
            events: [],
            error: error instanceof Error ? error.message : String(error),
          }));
          if (Array.isArray(failed?.events) && failed.events.length) {
            appendSessionEvents(session, failed.events);
            appended.push(...failed.events);
          }
        }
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
      transcript_version: session.transcriptVersion,
      transcript_path: session.transcriptPathRelative,
      transcript_file: session.transcriptPath,
      events: session.transcript,
      ...(session.transcriptVersion === "v1" ? { event_ids: session.transcript.map((event) => session.eventIds.get(event) ?? null) } : {}),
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

  /**
   * Verifies a session from disk against what the server knows it wrote:
   *  - the transcript bytes: ESVP v1 chain (or the v0 validator), its completeness for this
   *    session (session id, the verdict the server recorded, terminated unless the session is
   *    still running), and the anchor kept when the server last wrote or imported it (digest
   *    of the exact bytes, version, chain head and event count). The chain alone cannot catch
   *    a deleted, reordered or re-hashed line, nor a v1 file rewritten as v0 (README section
   *    5.1: payloadHash does not cover the link); the anchor does;
   *  - the digest of every artifact the transcript binds;
   *  - every sealed capsule attached to it (kind kelvin_capsule), which must verify in full:
   *    sealed by a key of ESVP_TRUSTED_KEYS, integrity, schema and the kelvin-cli profile.
   * `ok` is true only when all of these hold.
   */
  async verifySession(sessionId) {
    const session = this.requireSession(sessionId);
    const bytes = await readFile(session.transcriptPath);
    const finish = [...session.transcript].reverse().find((event) => event?.type === "session_finished");
    const anchor = session.anchor || null;
    const started = session.transcript.find((event) => event?.type === "session_started");
    const transcript = verifyTranscriptBytes(bytes, {
      expecting: {
        sessionId: anchor?.session_id ?? (typeof started?.session_id === "string" ? started.session_id : session.id),
        ...(finish && typeof finish.status === "string" ? { status: finish.status } : {}),
      },
      allowUnterminated: session.status === "running",
      ...(anchor?.transcript_version === "v1" && typeof anchor.chain_head === "string" && Number.isInteger(anchor.event_count)
        ? { expectedChainHead: anchor.chain_head, expectedEventCount: anchor.event_count }
        : {}),
    });
    const anchorCheck = checkTranscriptAnchor(anchor, session.transcriptVersion, bytes, transcript);
    const root = session.runDir.endsWith(sep) ? session.runDir : `${session.runDir}${sep}`;
    const artifacts = { checked: 0, missing: [], mismatched: [] };
    const capsules = [];
    for (const event of session.transcript) {
      if (event?.type !== "artifact" || typeof event.path !== "string") continue;
      const absPath = resolve(session.runDir, event.path);
      if (!absPath.startsWith(root)) {
        artifacts.mismatched.push({ path: event.path, reason: "outside the run directory" });
        continue;
      }
      artifacts.checked += 1;
      const data = await readFile(absPath).catch(() => null);
      if (!data) artifacts.missing.push(event.path);
      else if (sha256Hex(data) !== event.sha256 || data.length !== event.bytes) artifacts.mismatched.push({ path: event.path, reason: "digest or size differs" });
      if (CAPSULE_ARTIFACT_KINDS.has(event.kind)) {
        // allowUntrusted only to report what a foreign seal says; `ok` still needs trust.
        capsules.push({
          artifact_path: event.path,
          ...verifyCapsuleDir(dirname(absPath), { trustedKeys: this.trustedKeys, allowUntrusted: true }),
        });
      }
    }
    const artifactsOk = artifacts.missing.length === 0 && artifacts.mismatched.length === 0;
    const capsulesOk = capsules.every((c) => c.ok === true);
    const problems = [
      ...(transcript.ok ? [] : [`transcript: ${transcript.error?.code || "schema"}`]),
      ...anchorCheck.errors.map((e) => `anchor: ${e.code}`),
      ...(artifactsOk ? [] : ["artifacts: missing or mismatched"]),
      ...capsules.filter((c) => c.ok !== true).map((c) => `capsule ${c.artifact_path}: ${capsuleProblem(c)}`),
    ];
    return {
      session_id: session.id,
      status: session.status,
      ok: transcript.ok && anchorCheck.ok && artifactsOk && capsulesOk,
      problems,
      transcript,
      anchor: anchorCheck,
      artifacts: { ...artifacts, ok: artifactsOk },
      capsules,
      trusted_keys: this.trustedKeys.length,
    };
  }

  /**
   * Verifies a capsule sent by a client as {files: {"<relative path>": "<base64>"}} without
   * storing it: the files are written to a private temporary folder, verified with the
   * server's trusted keys plus `trustedKeys` (base64 public keys the caller accepts), and
   * removed.
   */
  async verifyCapsuleUpload(input = {}) {
    const files = input.files;
    if (!files || typeof files !== "object" || Array.isArray(files) || Object.keys(files).length === 0) {
      throw new Error("files é obrigatório: {\"capsule.json\": \"<base64>\", ...}");
    }
    if (Object.keys(files).length > 512) throw new Error("files: no máximo 512 arquivos");
    const dir = await mkdtemp(join(tmpdir(), "esvp-capsule-"));
    try {
      for (const [path, content] of Object.entries(files)) {
        const parts = path.split("/");
        if (!path || path.includes("\\") || path.includes("\0") || path.startsWith("/") || parts.some((p) => p === "" || p === "." || p === "..")) {
          throw new Error(`files: caminho inválido: ${path}`);
        }
        if (typeof content !== "string") throw new Error(`files: ${path} precisa ser base64`);
        const target = resolve(dir, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(content, "base64"));
      }
      const keys = [...this.trustedKeys, ...(Array.isArray(input.trustedKeys) ? input.trustedKeys.filter((k) => typeof k === "string") : [])];
      const result = verifyCapsuleDir(dir, { trustedKeys: keys, allowUntrusted: input.allowUntrusted === true });
      return { ...result, path: null };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Verifies transcript bytes sent by a client without storing them. */
  verifyTranscriptUpload(bytes, options = {}) {
    return verifyTranscriptBytes(bytes, options);
  }

  /**
   * Stores a transcript sent by a client (an ESVP v1 transcript from Kelvin or another
   * writer, or a v0 one) byte for byte as a read-only session, after verifying it. Rejects
   * transcripts that do not verify.
   */
  async importTranscript(bytes, input = {}) {
    const buffer = Buffer.from(bytes);
    const verification = verifyTranscriptBytes(buffer);
    if (!verification.ok) {
      const error = new Error(`transcript recusado: ${verification.error?.code || "schema"}${verification.error?.message ? ` (${verification.error.message})` : ""}`);
      error.verification = verification;
      throw error;
    }
    const { events, ids } = decodeTranscript(buffer.toString("utf8"));
    const started = events.find((event) => event?.type === "session_started");
    const candidates = [input.sessionId, started?.session_id].filter((v) => typeof v === "string" && SESSION_ID_RE.test(v));
    let sessionId = candidates.find((v) => !this.sessions.has(v) && !existsSync(resolve(this.rootDir, v)));
    if (input.sessionId && sessionId !== input.sessionId) {
      throw new Error(`session_id inválido ou já existente: ${input.sessionId}`);
    }
    if (!sessionId) sessionId = randomId("import");
    const runDir = resolve(this.rootDir, sessionId);
    await mkdir(runDir, { recursive: true });
    const transcriptPath = resolve(runDir, "transcript.jsonl");
    await writeFile(transcriptPath, buffer);
    const transcriptInfo = await stat(transcriptPath);
    const session = this.recoverSessionFromDisk({
      runDir,
      transcriptPath,
      transcript: events,
      manifest: { session: { id: sessionId, executor: "import", meta: { source: "import", ...(input.meta && typeof input.meta === "object" ? sanitizeMeta(input.meta) : {}) } } },
      transcriptInfo,
    });
    session.transcriptVersion = verification.version;
    session.anchor = transcriptAnchor(buffer, verification.version, events, verification.chainHead);
    session.imported = true;
    session.createdAt = nowIso();
    session.updatedAt = session.createdAt;
    events.forEach((event, index) => {
      if (ids[index] && event && typeof event === "object") session.eventIds.set(event, ids[index]);
    });
    this.sessions.set(sessionId, session);
    const manifest = { session: this.publicSession(session), meta: session.meta, anchor: session.anchor, imported_at: nowIso(), verification };
    await writeFile(session.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return { session: this.publicSession(session), verification };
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
      transcript_version: session.transcriptVersion,
      imported: session.imported === true,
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

    // An executor may report that its run did not succeed (kelvin: refused finish, unsealed).
    const failed = finishResult?.status === "failed";
    session.status = failed ? "failed" : "finished";
    session.error = failed ? finishResult.error || "executor reported failure" : null;
    session.network = {
      ...session.network,
      managed_proxy: null,
    };
    const sessionFinishedEvent = {
      t: lastEventTime(session.transcript),
      type: "session_finished",
      status: failed ? "failed" : "ok",
      ...(failed ? { error: session.error } : {}),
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
    if (session.imported) {
      throw new Error(`sessão ${session.id} foi importada; o transcript é imutável`);
    }
    if (session.transcriptVersion === "v1") {
      assertValidPayloadsV1(session.transcript);
    } else if (hasFinished(session.transcript)) {
      assertValidTranscript(session.transcript);
    }
    const text = await writeTranscriptFile(session.transcriptPath, session.transcript, {
      version: session.transcriptVersion,
      idFor: (event) => eventIdFor(session, event),
    });
    session.anchor = transcriptAnchor(Buffer.from(text, "utf8"), session.transcriptVersion, session.transcript);
    const manifest = {
      session: this.publicSession(session),
      meta: session.meta || {},
      anchor: session.anchor,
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
        const text = await readFile(transcriptPath, "utf8");
        const { events: transcript, ids } = decodeTranscript(text);
        const manifest = await readJsonFile(resolve(runDir, "session.json"));
        const session = this.recoverSessionFromDisk({
          runDir,
          transcriptPath,
          transcript,
          manifest,
          transcriptInfo,
        });
        // The version the server wrote wins over what the file now looks like, so a v1
        // session rewritten as v0 is caught by verifySession instead of being relabelled.
        const anchor = validAnchor(manifest?.anchor);
        session.anchor = anchor;
        session.transcriptVersion =
          anchor?.transcript_version ??
          (["v0", "v1"].includes(manifest?.session?.transcript_version) ? manifest.session.transcript_version : detectTranscriptVersion(text));
        session.imported = manifest?.session?.imported === true;
        transcript.forEach((event, index) => {
          if (ids[index] && event && typeof event === "object") session.eventIds.set(event, ids[index]);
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
      transcriptVersion: "v0",
      eventIds: new WeakMap(),
      imported: false,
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

function eventIdFor(session, event) {
  let id = session.eventIds.get(event);
  if (!id) {
    id = newEventId();
    session.eventIds.set(event, id);
  }
  return id;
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
