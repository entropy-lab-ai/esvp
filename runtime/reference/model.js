import { bytesLength, deepClone, pad, sha256Hex } from "./util.js";

const ACTION_COST_MS = {
  launch: 120,
  terminate: 80,
  openUrl: 90,
  tap: 80,
  type: 90,
  wait: 0,
  waitFor: 60,
  back: 70,
  home: 70,
  screenshot: 110,
  getUITree: 95,
  screenrecord: 0,
  "network.configure": 35,
  "network.clear": 25
};

export class ActionExecutionError extends Error {
  constructor(message, code = "ACTION_FAILED") {
    super(message);
    this.name = "ActionExecutionError";
    this.code = code;
  }
}

export function createRuntimeState({ sessionId, target }) {
  return {
    sessionId,
    target,
    clockMs: 0,
    appId: null,
    stepCounter: 0,
    artifactCounter: 0,
    pendingArtifacts: [],
    logs: [],
    focusedSelector: null,
    searchQuery: "",
    flags: {
      experimental: false
    },
    screenStack: ["device_home"],
    resultCount: 0,
    lastOpenedResult: null,
    transientToast: null
    ,
    networkProfile: null
  };
}

export function getCurrentScreen(state) {
  return state.screenStack[state.screenStack.length - 1];
}

export function appendLog(state, level, tag, msg) {
  state.logs.push({
    t: state.clockMs,
    level,
    tag,
    msg
  });
}

function currentSelectors(state) {
  const screen = getCurrentScreen(state);

  if (screen === "device_home") {
    return [
      { selector: "#app_icon_entropy", text: "Entropy Demo", role: "icon" },
      { selector: "#system_status", text: "12:34", role: "status" }
    ];
  }

  if (screen === "app_home") {
    return [
      { selector: "#search_input", text: state.searchQuery, role: "input", focused: state.focusedSelector === "#search_input" },
      { selector: "#search_button", text: "Search", role: "button" },
      { selector: "#settings_button", text: "Settings", role: "button" },
      { selector: "#recent_runs", text: "Recent Runs", role: "list" }
    ];
  }

  if (screen === "search_results") {
    const results = [];
    const count = Math.max(2, state.resultCount || 3);
    for (let i = 1; i <= count; i += 1) {
      results.push({
        selector: `#result_${i}`,
        text: `${state.searchQuery || "query"} result ${i}`,
        role: "listitem"
      });
    }
    return [
      { selector: "#results_title", text: `Results for "${state.searchQuery}"`, role: "header" },
      ...results,
      { selector: "#settings_button", text: "Settings", role: "button" },
      { selector: "#back_to_home", text: "Back", role: "button" }
    ];
  }

  if (screen === "settings") {
    return [
      { selector: "#toggle_experimental", text: state.flags.experimental ? "Experimental: ON" : "Experimental: OFF", role: "switch" },
      { selector: "#save_settings", text: "Save", role: "button" },
      { selector: "#back_to_home", text: "Back", role: "button" }
    ];
  }

  if (screen === "result_detail") {
    return [
      { selector: "#detail_title", text: state.lastOpenedResult || "Detail", role: "header" },
      { selector: "#detail_body", text: "Deterministic fake content", role: "text" },
      { selector: "#back_to_results", text: "Back", role: "button" }
    ];
  }

  return [];
}

export function getUiTreeSnapshot(state) {
  return {
    appId: state.appId,
    screen: getCurrentScreen(state),
    focusedSelector: state.focusedSelector,
    selectors: currentSelectors(state),
    flags: deepClone(state.flags),
    query: state.searchQuery,
    stepCounter: state.stepCounter
  };
}

export function buildUiXml(state) {
  const snapshot = getUiTreeSnapshot(state);
  const selectorNodes = snapshot.selectors
    .map((node, idx) => {
      const attrs = [
        `index="${idx}"`,
        `selector="${xmlEscape(node.selector)}"`,
        `role="${xmlEscape(node.role || "node")}"`,
        `text="${xmlEscape(node.text ?? "")}"`,
        `focused="${node.focused ? "true" : "false"}"`
      ].join(" ");
      return `    <node ${attrs} />`;
    })
    .join("\n");

  return [
    // Do not embed session-specific identifiers in structural UI XML; they break replay comparability.
    `<hierarchy app="${xmlEscape(state.appId || "")}" screen="${xmlEscape(snapshot.screen)}">`,
    `  <meta focused="${xmlEscape(snapshot.focusedSelector || "")}" experimental="${snapshot.flags.experimental ? "1" : "0"}" />`,
    selectorNodes || "    <node selector=\"#empty\" role=\"placeholder\" text=\"\" focused=\"false\" />",
    `</hierarchy>`
  ].join("\n");
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;");
}

export function renderScreenFrame(state) {
  const screen = getCurrentScreen(state);
  const header = `screen=${screen} app=${state.appId || "none"} step=${state.stepCounter} t=${state.clockMs}`;
  const selectors = currentSelectors(state)
    .map((s) => `${s.selector}:${s.text}${s.focused ? ":focused" : ""}`)
    .join(" | ");
  const toast = state.transientToast ? ` toast=${state.transientToast}` : "";
  return `${header}\n${selectors}${toast}\n`;
}

function emitArtifact(state, kind, content, meta = {}) {
  state.artifactCounter += 1;
  const ext =
    kind === "screenshot"
      ? "png.fake"
      : kind === "ui_tree"
        ? "xml"
        : kind === "video"
          ? "mp4.fake"
          : "txt";
  const path = `artifacts/${pad(state.artifactCounter)}-${kind}.${ext}`;
  const sha256 = sha256Hex(content);
  const bytes = bytesLength(content);
  const artifact = {
    kind,
    path,
    sha256,
    bytes,
    meta,
    content
  };
  state.pendingArtifacts.push(artifact);
  return artifact;
}

function flushArtifacts(state) {
  const out = state.pendingArtifacts.map((artifact) => ({ ...artifact }));
  state.pendingArtifacts.length = 0;
  return out;
}

function ensureSelectorExists(state, selector) {
  const match = currentSelectors(state).find((node) => node.selector === selector);
  if (!match) {
    throw new ActionExecutionError(`Selector not found: ${selector}`, "SELECTOR_NOT_FOUND");
  }
  return match;
}

function mapTapCoordinatesToSelector(state, x, y) {
  const screen = getCurrentScreen(state);

  if (screen === "device_home") {
    if (y >= 300 && y <= 900) return "#app_icon_entropy";
    return "#system_status";
  }

  if (screen === "app_home") {
    if (y <= 540 && x < 860) return "#search_input";
    if (y <= 540 && x >= 860) return "#search_button";
    if (y > 540 && y <= 900) return "#settings_button";
    return "#recent_runs";
  }

  if (screen === "search_results") {
    if (y <= 300) return "#results_title";
    if (y > 300 && y <= 520) return "#result_1";
    if (y > 520 && y <= 760) return "#result_2";
    if (y > 760 && y <= 980) return "#result_3";
    if (x > 860) return "#settings_button";
    return "#back_to_home";
  }

  if (screen === "settings") {
    if (y <= 560) return "#toggle_experimental";
    if (y > 560 && y <= 880) return "#save_settings";
    return "#back_to_home";
  }

  if (screen === "result_detail") {
    return "#back_to_results";
  }

  return "#unknown";
}

function transitionOnTap(state, selector) {
  const screen = getCurrentScreen(state);

  if (selector === "#app_icon_entropy") {
    state.appId = "com.entropy.demo";
    state.screenStack = ["app_home"];
    state.focusedSelector = null;
    appendLog(state, "I", "APP", "launch via app icon");
    return;
  }

  if (screen === "app_home") {
    if (selector === "#search_input") {
      state.focusedSelector = "#search_input";
      appendLog(state, "I", "UI", "focus search input");
      return;
    }
    if (selector === "#search_button") {
      state.resultCount = Math.max(2, (state.searchQuery.length % 3) + 2);
      state.screenStack = ["app_home", "search_results"];
      state.focusedSelector = null;
      state.transientToast = state.searchQuery ? null : "Search query empty";
      appendLog(state, "I", "SEARCH", `query="${state.searchQuery}" results=${state.resultCount}`);
      return;
    }
    if (selector === "#settings_button") {
      state.screenStack = ["app_home", "settings"];
      state.focusedSelector = null;
      appendLog(state, "I", "UI", "open settings");
      return;
    }
  }

  if (screen === "search_results") {
    if (selector === "#settings_button") {
      if (!state.screenStack.includes("settings")) {
        state.screenStack.push("settings");
      } else {
        state.screenStack[state.screenStack.length - 1] = "settings";
      }
      appendLog(state, "I", "UI", "open settings from results");
      return;
    }
    if (selector === "#back_to_home") {
      state.screenStack = ["app_home"];
      appendLog(state, "I", "UI", "back to home from results");
      return;
    }
    if (selector.startsWith("#result_")) {
      const item = ensureSelectorExists(state, selector);
      state.lastOpenedResult = item.text;
      state.screenStack.push("result_detail");
      appendLog(state, "I", "UI", `open result detail ${selector}`);
      return;
    }
  }

  if (screen === "settings") {
    if (selector === "#toggle_experimental") {
      state.flags.experimental = !state.flags.experimental;
      appendLog(state, "I", "SETTINGS", `experimental=${state.flags.experimental ? "on" : "off"}`);
      return;
    }
    if (selector === "#save_settings") {
      state.transientToast = "Settings saved";
      state.screenStack = state.screenStack.filter((s, idx) => idx === 0 || s !== "settings");
      if (!state.screenStack.length) state.screenStack = ["app_home"];
      appendLog(state, "I", "SETTINGS", "saved");
      return;
    }
    if (selector === "#back_to_home") {
      state.screenStack = ["app_home"];
      appendLog(state, "I", "UI", "back to home from settings");
      return;
    }
  }

  if (screen === "result_detail" && selector === "#back_to_results") {
    state.screenStack.pop();
    appendLog(state, "I", "UI", "back to results from detail");
    return;
  }

  appendLog(state, "W", "UI", `tap had no effect selector=${selector}`);
}

export function applyAction(state, action) {
  const args = action.args || {};
  const name = action.name;

  if (!ACTION_COST_MS.hasOwnProperty(name)) {
    throw new ActionExecutionError(`Unsupported action: ${name}`, "UNSUPPORTED_ACTION");
  }

  state.stepCounter += 1;
  const screenBefore = getCurrentScreen(state);
  let durationMs = ACTION_COST_MS[name];

  switch (name) {
    case "launch": {
      if (!args.appId) throw new ActionExecutionError("launch requires args.appId", "INVALID_ARGS");
      state.appId = String(args.appId);
      state.screenStack = ["app_home"];
      state.focusedSelector = null;
      state.transientToast = null;
      appendLog(state, "I", "APP", `launch ${state.appId}`);
      break;
    }

    case "terminate": {
      const appId = String(args.appId || state.appId || "");
      if (!appId) throw new ActionExecutionError("terminate requires args.appId", "INVALID_ARGS");
      state.appId = null;
      state.screenStack = ["device_home"];
      state.focusedSelector = null;
      state.transientToast = null;
      appendLog(state, "I", "APP", `terminate ${appId}`);
      break;
    }

    case "openUrl": {
      const url = String(args.url || args.value || "").trim();
      if (!url) throw new ActionExecutionError("openUrl requires args.url", "INVALID_ARGS");
      state.transientToast = `openUrl:${url}`;
      appendLog(state, "I", "DEEPLINK", `open ${url}`);
      break;
    }

    case "tap": {
      const selector = args.selector ? String(args.selector) : mapTapCoordinatesToSelector(state, Number(args.x || 0), Number(args.y || 0));
      if (selector === "#unknown") {
        throw new ActionExecutionError(`Tap coordinates unmapped (${args.x},${args.y})`, "UNMAPPED_TAP");
      }
      ensureSelectorExists(state, selector);
      transitionOnTap(state, selector);
      break;
    }

    case "type": {
      const text = String(args.text ?? "");
      if (getCurrentScreen(state) === "device_home") {
        throw new ActionExecutionError("Cannot type on device home", "INVALID_CONTEXT");
      }
      const targetSelector = state.focusedSelector || "#search_input";
      if (targetSelector !== "#search_input") {
        throw new ActionExecutionError(`Typing into unsupported selector ${targetSelector}`, "INVALID_CONTEXT");
      }
      if (screenBefore !== "app_home") {
        throw new ActionExecutionError("Type is only supported on app_home in fake runtime", "INVALID_CONTEXT");
      }
      state.searchQuery = normalizeInputText(text);
      appendLog(state, "I", "INPUT", `type "${state.searchQuery}"`);
      durationMs = Math.max(durationMs, 45 + state.searchQuery.length * 8);
      break;
    }

    case "wait": {
      const ms = Number(args.ms ?? 0);
      if (!Number.isFinite(ms) || ms < 0) throw new ActionExecutionError("wait requires non-negative ms", "INVALID_ARGS");
      durationMs = ms;
      appendLog(state, "I", "WAIT", `wait ${ms}ms`);
      break;
    }

    case "waitFor": {
      const selector = String(args.selector || "");
      const timeoutMs = Number(args.timeoutMs ?? 1000);
      if (!selector) throw new ActionExecutionError("waitFor requires selector", "INVALID_ARGS");
      if (currentSelectors(state).some((node) => node.selector === selector)) {
        appendLog(state, "I", "WAIT", `waitFor ${selector} hit`);
        durationMs = Math.min(120, timeoutMs);
      } else {
        durationMs = timeoutMs;
        state.clockMs += durationMs;
        appendLog(state, "E", "WAIT", `waitFor ${selector} timeout (${timeoutMs}ms)`);
        throw new ActionExecutionError(`waitFor timeout: ${selector}`, "WAIT_TIMEOUT");
      }
      break;
    }

    case "back": {
      if (state.screenStack.length > 1) {
        state.screenStack.pop();
      } else {
        state.screenStack = ["device_home"];
        state.appId = null;
      }
      state.focusedSelector = null;
      appendLog(state, "I", "NAV", "back");
      break;
    }

    case "home": {
      state.screenStack = ["device_home"];
      state.appId = null;
      state.focusedSelector = null;
      appendLog(state, "I", "NAV", "home");
      break;
    }

    case "screenshot": {
      const content = renderScreenFrame(state);
      emitArtifact(state, "screenshot", content, { screen: getCurrentScreen(state) });
      appendLog(state, "I", "ARTIFACT", "screenshot captured");
      break;
    }

    case "getUITree": {
      const content = buildUiXml(state);
      emitArtifact(state, "ui_tree", content, { screen: getCurrentScreen(state) });
      appendLog(state, "I", "ARTIFACT", "ui tree captured");
      break;
    }

    case "screenrecord": {
      const seconds = clampRecordingSeconds(args.seconds ?? args.durationSec ?? args.timeLimitSec ?? 5);
      const content = `fake screenrecord\nscreen=${getCurrentScreen(state)}\nseconds=${seconds}\nstep=${state.stepCounter}\n`;
      emitArtifact(state, "video", content, { screen: getCurrentScreen(state), seconds, fake: true });
      appendLog(state, "I", "ARTIFACT", `screenrecord captured ${seconds}s (fake)`);
      durationMs = seconds * 1000;
      break;
    }

    case "network.configure": {
      state.networkProfile = {
        profile: args.profile ?? null,
        label: args.label ?? null,
        connectivity: args.connectivity ?? null,
        proxy: args.proxy ?? null,
        faults: args.faults ?? null,
        capture: args.capture ?? null
      };
      appendLog(state, "I", "NETWORK", `configure ${JSON.stringify(state.networkProfile)}`);
      break;
    }

    case "network.clear": {
      state.networkProfile = null;
      appendLog(state, "I", "NETWORK", "clear");
      break;
    }

    default:
      throw new ActionExecutionError(`Unsupported action: ${name}`, "UNSUPPORTED_ACTION");
  }

  if (name !== "waitFor" || currentSelectors(state).some((node) => node.selector === String(args.selector || ""))) {
    state.clockMs += durationMs;
  }

  if (state.transientToast && name !== "screenshot") {
    // Keep toast only for one interaction after creation in fake runtime.
    if (name === "wait" || name === "tap" || name === "back" || name === "home") {
      state.transientToast = null;
    }
  }

  return {
    durationMs,
    artifacts: flushArtifacts(state)
  };
}

function normalizeInputText(text) {
  return text.replaceAll("%s", " ").trim();
}

export function buildFailureArtifacts(state, error) {
  const message = error instanceof Error ? error.message : String(error);
  emitArtifact(state, "screenshot", renderScreenFrame(state), { failure: true });
  emitArtifact(state, "ui_tree", buildUiXml(state), { failure: true });
  const logcatLines = state.logs
    .concat([{ t: state.clockMs, level: "E", tag: "RUNTIME", msg: message }])
    .map((row) => `${String(row.t).padStart(6, " ")} ${row.level}/${row.tag}: ${row.msg}`)
    .join("\n");
  emitArtifact(state, "logcat", `${logcatLines}\n`, { failure: true });
  appendLog(state, "E", "ARTIFACT", "failure bundle captured");
  return flushArtifacts(state);
}

export function getActionApiContract() {
  return [
    "tap(x,y)",
    "tap(selector)",
    "type(text)",
    "wait(ms)",
    "waitFor(selector)",
    "launch(appId)",
    "terminate(appId)",
    "openUrl(url)",
    "back()",
    "home()",
    "screenshot()",
    "getUITree()",
    "screenrecord(seconds)",
    "network.configure(profile)",
    "network.clear()"
  ];
}

function clampRecordingSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 5;
  return Math.max(1, Math.min(180, Math.round(n)));
}
