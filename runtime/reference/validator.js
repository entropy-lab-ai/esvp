const ALLOWED_EVENT_TYPES = new Set([
  "session_started",
  "action",
  "checkpoint",
  "artifact",
  "session_finished"
]);

const ALLOWED_ACTIONS = new Set([
  "tap",
  "type",
  "keyevent",
  "wait",
  "waitFor",
  "swipe",
  "scrollUntil",
  "launch",
  "terminate",
  "openUrl",
  "back",
  "home",
  "screenshot",
  "getUITree",
  "screenrecord",
  "network.configure",
  "network.clear"
]);

const HASH_RE = /^[a-f0-9]{64}$/;

export function assertValidTranscript(events) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error("Transcript vazio");
  }

  let lastT = -1;
  let started = false;
  let finished = false;

  for (let i = 0; i < events.length; i += 1) {
    const e = events[i];
    if (!e || typeof e !== "object") {
      throw new Error(`Evento inválido na linha ${i + 1}: não é objeto`);
    }
    if (!ALLOWED_EVENT_TYPES.has(e.type)) {
      throw new Error(`Evento inválido na linha ${i + 1}: type=${String(e.type)}`);
    }
    if (!Number.isInteger(e.t) || e.t < 0) {
      throw new Error(`Evento inválido na linha ${i + 1}: t deve ser inteiro >= 0`);
    }
    if (e.t < lastT) {
      throw new Error(`Evento inválido na linha ${i + 1}: timestamps fora de ordem`);
    }
    lastT = e.t;

    if (i === 0 && e.type !== "session_started") {
      throw new Error("Primeiro evento deve ser session_started");
    }
    if (e.type === "session_started") {
      if (started) throw new Error("Transcript contém session_started duplicado");
      if (typeof e.session_id !== "string" || !e.session_id) throw new Error("session_started.session_id é obrigatório");
      if (typeof e.target !== "string" || !e.target) throw new Error("session_started.target é obrigatório");
      started = true;
    }

    if (e.type === "action") {
      if (!started || finished) throw new Error(`Ação fora da janela da sessão na linha ${i + 1}`);
      if (!ALLOWED_ACTIONS.has(e.name)) throw new Error(`Ação inválida na linha ${i + 1}: ${String(e.name)}`);
      if (!e.args || typeof e.args !== "object" || Array.isArray(e.args)) throw new Error(`action.args inválido na linha ${i + 1}`);
    }

    if (e.type === "checkpoint") {
      for (const key of ["ui_hash", "screen_hash", "state_hash"]) {
        if (typeof e[key] !== "string" || !HASH_RE.test(e[key])) {
          throw new Error(`checkpoint.${key} inválido na linha ${i + 1}`);
        }
      }
    }

    if (e.type === "artifact") {
      if (typeof e.kind !== "string" || !e.kind) throw new Error(`artifact.kind inválido na linha ${i + 1}`);
      if (!["screenshot", "ui_tree", "logcat", "video", "debug_asset", "network_profile", "network_trace"].includes(e.kind)) {
        throw new Error(`artifact.kind inválido na linha ${i + 1}`);
      }
      if (typeof e.path !== "string" || !e.path) throw new Error(`artifact.path inválido na linha ${i + 1}`);
      if (typeof e.sha256 !== "string" || !HASH_RE.test(e.sha256)) throw new Error(`artifact.sha256 inválido na linha ${i + 1}`);
      if (!Number.isInteger(e.bytes) || e.bytes < 0) throw new Error(`artifact.bytes inválido na linha ${i + 1}`);
    }

    if (e.type === "session_finished") {
      if (finished) throw new Error("session_finished duplicado");
      if (!["ok", "failed"].includes(e.status)) throw new Error(`session_finished.status inválido na linha ${i + 1}`);
      finished = true;
      if (i !== events.length - 1) throw new Error("session_finished deve ser o último evento");
    }
  }

  if (!started) throw new Error("Transcript sem session_started");
  if (!finished) throw new Error("Transcript sem session_finished");
}

export function getAllowedActions() {
  return [...ALLOWED_ACTIONS];
}
