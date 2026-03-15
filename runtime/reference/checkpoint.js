import { buildUiXml, getUiTreeSnapshot, renderScreenFrame } from "./model.js";
import { sha256Hex, stableStringify } from "./util.js";

export function captureCheckpoint(state) {
  const uiXml = buildUiXml(state);
  const screenFrame = renderScreenFrame(state);
  const snapshot = {
    ui: getUiTreeSnapshot(state),
    appId: state.appId,
    screenStack: [...state.screenStack],
    searchQuery: state.searchQuery,
    flags: { ...state.flags },
    clockMs: state.clockMs,
    stepCounter: state.stepCounter
  };

  return {
    ui_hash: sha256Hex(uiXml),
    screen_hash: sha256Hex(screenFrame),
    state_hash: sha256Hex(stableStringify(snapshot)),
    uiXml,
    screenFrame,
    snapshot
  };
}

export function checkpointEventFromState(state, label) {
  const cp = captureCheckpoint(state);
  return {
    t: state.clockMs,
    type: "checkpoint",
    ...(label ? { label } : {}),
    ui_hash: cp.ui_hash,
    screen_hash: cp.screen_hash,
    state_hash: cp.state_hash
  };
}
