import { checkpointEventFromState } from "./checkpoint.js";
import {
  ActionExecutionError,
  applyAction,
  buildFailureArtifacts,
  createRuntimeState
} from "./model.js";
import { assertValidTranscript } from "./validator.js";

function artifactEventFromRuntime(stateTime, artifact) {
  return {
    t: stateTime,
    type: "artifact",
    kind: artifact.kind,
    path: artifact.path,
    sha256: artifact.sha256,
    bytes: artifact.bytes,
    ...(artifact.meta && Object.keys(artifact.meta).length ? { meta: artifact.meta } : {})
  };
}

export function recordRecipe(recipe) {
  const events = [
    {
      t: 0,
      type: "session_started",
      session_id: recipe.sessionId,
      target: recipe.target,
      meta: {
        generated_by: "runtime/reference",
        recipe: recipe.name
      }
    }
  ];

  const state = createRuntimeState({ sessionId: recipe.sessionId, target: recipe.target });
  let failure = null;

  for (let i = 0; i < recipe.steps.length; i += 1) {
    const step = recipe.steps[i];
    const actionEvent = {
      t: state.clockMs,
      type: "action",
      name: step.name,
      args: step.args || {}
    };
    events.push(actionEvent);

    try {
      const result = applyAction(state, { name: step.name, args: step.args || {} });
      for (const artifact of result.artifacts) {
        events.push(artifactEventFromRuntime(state.clockMs, artifact));
      }
      if (step.checkpointAfter) {
        events.push(checkpointEventFromState(state, step.checkpointLabel || step.name));
      }
    } catch (error) {
      failure = error;
      const failureArtifacts = buildFailureArtifacts(state, error);
      for (const artifact of failureArtifacts) {
        events.push(artifactEventFromRuntime(state.clockMs, artifact));
      }
      break;
    }
  }

  events.push({
    t: state.clockMs,
    type: "session_finished",
    status: failure ? "failed" : "ok",
    ...(failure ? { error: errorSummary(failure) } : {})
  });

  return { events, status: failure ? "failed" : "ok" };
}

function errorSummary(error) {
  if (error instanceof ActionExecutionError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

function compareFields(expected, actual, label, fields) {
  for (const field of fields) {
    if (expected[field] !== actual[field]) {
      throw new Error(`${label} mismatch em ${field}: expected=${expected[field]} actual=${actual[field]}`);
    }
  }
}

export function replayTranscript(events) {
  assertValidTranscript(events);

  let state = null;
  let artifactQueue = [];
  let fatalError = null;
  let actionCount = 0;
  let checkpointCount = 0;
  let artifactCount = 0;
  let sessionId = null;
  let target = null;

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];

    switch (event.type) {
      case "session_started": {
        sessionId = event.session_id;
        target = event.target;
        state = createRuntimeState({ sessionId, target });
        break;
      }

      case "action": {
        if (fatalError) {
          throw new Error(`Ação após falha fatal na linha ${i + 1}`);
        }
        actionCount += 1;
        try {
          const result = applyAction(state, { name: event.name, args: event.args });
          artifactQueue.push(...result.artifacts.map((artifact) => artifactEventFromRuntime(state.clockMs, artifact)));
        } catch (error) {
          fatalError = error;
          const failureArtifacts = buildFailureArtifacts(state, error);
          artifactQueue.push(...failureArtifacts.map((artifact) => artifactEventFromRuntime(state.clockMs, artifact)));
        }
        break;
      }

      case "checkpoint": {
        if (fatalError) {
          throw new Error(`Checkpoint após falha fatal na linha ${i + 1}`);
        }
        checkpointCount += 1;
        const actual = checkpointEventFromState(state);
        compareFields(event, actual, `checkpoint linha ${i + 1}`, ["ui_hash", "screen_hash", "state_hash"]);
        break;
      }

      case "artifact": {
        artifactCount += 1;
        if (event.kind === "debug_asset") {
          // Session-level debug assets (mapping/sourcemap/symbols/selectors manifest) are out-of-band
          // for the reference runtime and do not participate in action replay matching.
          break;
        }
        const actual = artifactQueue.shift();
        if (!actual) {
          throw new Error(`Artifact inesperado na linha ${i + 1}: fila vazia`);
        }
        compareFields(event, actual, `artifact linha ${i + 1}`, ["kind", "path", "sha256", "bytes"]);
        break;
      }

      case "session_finished": {
        const actualStatus = fatalError ? "failed" : "ok";
        if (event.status !== actualStatus) {
          throw new Error(`session_finished.status mismatch: expected=${event.status} actual=${actualStatus}`);
        }
        if (artifactQueue.length > 0) {
          throw new Error(`Artifacts pendentes não consumidos: ${artifactQueue.length}`);
        }
        break;
      }

      default:
        throw new Error(`Tipo de evento não suportado: ${event.type}`);
    }
  }

  return {
    ok: true,
    sessionId,
    target,
    status: fatalError ? "failed" : "ok",
    actionCount,
    checkpointCount,
    artifactCount,
    finalTimeMs: state ? state.clockMs : 0,
    error: fatalError ? errorSummary(fatalError) : null
  };
}
