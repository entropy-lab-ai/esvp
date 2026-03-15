import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { captureCheckpoint } from "../../runtime/reference/checkpoint.js";
import {
  ActionExecutionError,
  applyAction,
  buildFailureArtifacts,
  createRuntimeState
} from "../../runtime/reference/model.js";
import { writeArtifactContent } from "../common/storage.js";

function toCheckpointEvent(state, checkpoint, label) {
  return {
    t: state.clockMs,
    type: "checkpoint",
    ...(label ? { label } : {}),
    ui_hash: checkpoint.ui_hash,
    screen_hash: checkpoint.screen_hash,
    state_hash: checkpoint.state_hash
  };
}

async function persistArtifacts(runDir, t, artifacts) {
  const events = [];
  for (const artifact of artifacts) {
    if (artifact.content != null) {
      await writeArtifactContent(runDir, artifact.path, artifact.content);
    }
    events.push({
      t,
      type: "artifact",
      kind: artifact.kind,
      path: artifact.path,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      ...(artifact.meta && Object.keys(artifact.meta).length ? { meta: artifact.meta } : {})
    });
  }
  return events;
}

export class FakeExecutor {
  constructor() {
    this.kind = "fake";
    this.target = "android_fake";
    this.networkCapabilities = {
      proxy: true,
      connectivity: true,
      delay: true,
      loss: false,
      trace_attach: true,
    };
  }

  async startSession({ sessionId, runDir, target = this.target, meta = {} }) {
    await mkdir(resolve(runDir, "artifacts"), { recursive: true });
    const state = createRuntimeState({ sessionId, target });
    return {
      kind: this.kind,
      target,
      runDir,
      state,
      meta,
      startedAtMs: Date.now()
    };
  }

  async executeAction(sessionContext, action) {
    const state = sessionContext.state;
    const events = [
      {
        t: state.clockMs,
        type: "action",
        name: action.name,
        args: action.args || {}
      }
    ];

    try {
      const result = applyAction(state, { name: action.name, args: action.args || {} });
      events.push(...(await persistArtifacts(sessionContext.runDir, state.clockMs, result.artifacts)));

      if (action.checkpointAfter) {
        const checkpoint = captureCheckpoint(state);
        events.push(toCheckpointEvent(state, checkpoint, action.checkpointLabel || action.name));
      }

      return {
        events,
        status: "ok"
      };
    } catch (error) {
      const failureArtifacts = buildFailureArtifacts(state, error);
      events.push(...(await persistArtifacts(sessionContext.runDir, state.clockMs, failureArtifacts)));
      return {
        events,
        status: "failed",
        error: summarizeError(error)
      };
    }
  }

  async captureCheckpoint(sessionContext, label) {
    const checkpoint = captureCheckpoint(sessionContext.state);
    return toCheckpointEvent(sessionContext.state, checkpoint, label);
  }

  async finishSession() {
    return { status: "ok" };
  }

  async configureNetwork(sessionContext, profile = {}) {
    sessionContext.state.networkProfile = JSON.parse(JSON.stringify(profile));
    return {
      supported: true,
      applied: true,
      applied_features: [
        profile.connectivity ? "connectivity" : null,
        profile.proxy ? "proxy" : null,
        profile.faults ? "faults" : null,
        profile.capture?.enabled ? "capture" : null,
      ].filter(Boolean),
      warnings: [],
      capabilities: this.networkCapabilities,
      profile,
    };
  }

  async clearNetwork(sessionContext) {
    sessionContext.state.networkProfile = null;
    return {
      supported: true,
      cleared: true,
      warnings: [],
      capabilities: this.networkCapabilities,
    };
  }
}

function summarizeError(error) {
  if (error instanceof ActionExecutionError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}
