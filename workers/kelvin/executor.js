// ESVP executor backed by the Kelvin CLI (`kelvin`, kelvin-seal/cli).
//
// One ESVP session is one sealed Kelvin run on an Android device:
//
//   startSession   writes a one-step journey and starts
//                    kelvin run --journey <file> --package <appId> --output <runDir>/kelvin
//                      --decision openai --decision-endpoint <bridge> --decision-scale 1 ...
//                  Kelvin launches the app and asks the decision bridge (decision-bridge.js)
//                  for its first action.
//   executeAction  answers Kelvin with the ESVP action (tap, long_press, type, swipe, drag,
//                  back, home, menu, enter, keyevent, launch). Kelvin executes it, observes the
//                  effect, records it in its own hash-chained transcript and asks again, which
//                  ends the ESVP action. screenshot returns the frame Kelvin captured,
//                  getUITree reads the window with `kelvin inspect`, wait sleeps locally.
//   finishSession  answers "terminate: success": Kelvin judges the finish, seals the package
//                  (capsule.json + capsule.sig, Ed25519 with this installation's key) and exits.
//                  The session ends "ok" only when the run passed, was sealed and the capsule
//                  verifies (reference verifier with a trusted key and `kelvin verify`).
//   failSession    answers "terminate: fail": Kelvin ends the run as failed, still sealed.
//
// The sealed package is returned as ESVP artifacts (kind `kelvin_capsule` for capsule.json,
// `kelvin_capsule_signature` for capsule.sig), with the verification result in their meta.
//
// Environment: KELVIN_BIN (path of the kelvin binary, required), KELVIN_TRUSTED_KEYS (comma
// separated files with base64 public keys to trust; default: the key `kelvin key` prints,
// the installation that sealed the run), KELVIN_DECISION_TIMEOUT_S (default 600),
// KELVIN_AGENT_BUDGET (2-256, default 256: Kelvin decisions per session, one per device
// action plus the finish), KELVIN_START_TIMEOUT_MS (default 180000), KELVIN_ACTION_TIMEOUT_MS
// (default 60000). Kelvin itself reads KELVIN_SEAL_DIR for its sealing key; this executor
// never reads or writes that key.

import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { sha256Hex } from "../../runtime/reference/util.js";
import { parseTrustedKey, readTrustedKeyFiles, verifyCapsuleDir } from "../../runtime/reference/v1.js";
import { writeArtifactContent } from "../common/storage.js";
import { BRIDGE_KEY_ENV, DecisionBridge } from "./decision-bridge.js";

const execFileAsync = promisify(execFile);

/** Coordinates in Kelvin's action space run from 0 to 999 on each axis of the frame. */
const MODEL_SCALE = 999;
/** The finish goal Kelvin judges. Kelvin refuses "done" when a goal asks for literal text or
 * a change (finish.rs); this one asks for neither, so the ESVP client decides the end. */
const STEP_GOAL = "Follow the ESVP client";
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const OUTPUT_DIR = "kelvin";
const MAX_LOG_BYTES = 64 * 1024;

const KEYCODES = { 3: "home", 4: "back", 66: "enter", 82: "menu", HOME: "home", BACK: "back", ENTER: "enter", MENU: "menu" };

export class KelvinActionError extends Error {
  constructor(message, code = "KELVIN_ACTION_FAILED") {
    super(message);
    this.name = "KelvinActionError";
    this.code = code;
  }
}

function envInt(name, fallback, min, max) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Resolves with null after ms without keeping the process alive (for races). */
function deadline(ms) {
  return new Promise((r) => setTimeout(() => r(null), ms).unref());
}

function point(args, xKey = "x", yKey = "y") {
  const x = Number(args?.[xKey]);
  const y = Number(args?.[yKey]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function pair(value) {
  return Array.isArray(value) && value.length === 2 && value.every((v) => Number.isFinite(Number(v)))
    ? { x: Number(value[0]), y: Number(value[1]) }
    : null;
}

/**
 * Kelvin's JSON action for an ESVP action. Pixel coordinates are converted to the 0-999
 * model units Kelvin maps back with value / 999 * frame size (decision.rs to_pixels), so an
 * integer pixel lands on itself.
 */
export function toKelvinAction(name, args = {}, frameSize = null) {
  const units = (p) => {
    if (!frameSize?.width || !frameSize?.height) throw new KelvinActionError("frame size unknown: Kelvin sent no frame yet", "NO_FRAME");
    const clamp = (v, size) => Math.min(MODEL_SCALE, Math.max(0, (v * MODEL_SCALE) / size));
    return [clamp(p.x, frameSize.width), clamp(p.y, frameSize.height)];
  };
  switch (name) {
    case "tap":
    case "long_press": {
      const p = point(args);
      if (!p) throw new KelvinActionError(`${name} needs numeric args.x and args.y (the kelvin executor taps pixels; selectors are not supported)`, "INVALID_ARGS");
      return { action: name === "tap" ? "click" : "long_press", coordinate: units(p) };
    }
    case "type": {
      const text = String(args.text ?? "");
      if (!text) throw new KelvinActionError("type needs a non-empty args.text", "INVALID_ARGS");
      return { action: "type", text };
    }
    case "swipe":
    case "drag": {
      const from = point(args, "x1", "y1") || pair(args.from);
      const to = point(args, "x2", "y2") || pair(args.to);
      if (from && to) return { action: "drag", start_coordinate: units(from), end_coordinate: units(to) };
      const direction = String(args.direction || "").toLowerCase();
      if (name === "swipe" && ["up", "down", "left", "right"].includes(direction)) {
        const start = point(args);
        return { action: "swipe", direction, ...(start ? { coordinate: units(start) } : {}) };
      }
      throw new KelvinActionError(`${name} needs args.x1,y1,x2,y2 (or from/to) or a direction`, "INVALID_ARGS");
    }
    case "back":
    case "home":
    case "menu":
    case "enter":
      return { action: "system_button", button: name };
    case "keyevent": {
      const raw = args.key ?? args.keycode ?? args.code;
      const key = Number.isFinite(Number(raw)) ? Number(raw) : String(raw ?? "").toUpperCase().replace(/^KEYCODE_/, "");
      const button = KEYCODES[key];
      if (!button) throw new KelvinActionError(`keyevent ${String(raw)} is not supported by Kelvin (back, home, menu, enter)`, "UNSUPPORTED_ACTION");
      return { action: "system_button", button };
    }
    case "launch": {
      if (!args.appId) throw new KelvinActionError("launch requires args.appId", "INVALID_ARGS");
      return { action: "open", text: String(args.appId) };
    }
    default:
      throw new KelvinActionError(`action ${name} is not supported by the kelvin executor`, "UNSUPPORTED_ACTION");
  }
}

function tail(text, max = 600) {
  const t = String(text || "").trim();
  return t.length > max ? t.slice(-max) : t;
}

export class KelvinExecutor {
  constructor(options = {}) {
    this.kind = "kelvin";
    this.target = "android_device";
    this.options = options;
    this.networkCapabilities = null;
  }

  kelvinBin() {
    const bin = this.options.kelvinBin || process.env.KELVIN_BIN;
    if (!bin) throw new Error("executor kelvin: defina KELVIN_BIN com o caminho do binário kelvin");
    return bin;
  }

  async startSession({ sessionId, runDir, target = this.target, deviceId = null, meta = {} }) {
    const bin = this.kelvinBin();
    const appId = String(meta.appId || meta.package || meta.app_id || "");
    if (!PACKAGE_RE.test(appId)) {
      throw new Error("executor kelvin: meta.appId (pacote Android, ex.: com.example.app) é obrigatório");
    }
    const kelvinMeta = meta.kelvin && typeof meta.kelvin === "object" ? meta.kelvin : {};
    await mkdir(resolve(runDir, "artifacts"), { recursive: true });
    const output = resolve(runDir, OUTPUT_DIR);
    if (existsSync(output)) throw new Error(`executor kelvin: ${output} já existe`);

    // Firebase-format journey; JSON is valid YAML. displayName becomes the capsule goal.
    const journeyPath = resolve(runDir, "kelvin-journey.yaml");
    const journey = {
      tests: [
        {
          id: sessionId,
          displayName: String(meta.goal || `ESVP session ${sessionId}`).slice(0, 500),
          steps: [{ goal: STEP_GOAL, finalScreenAssertion: "The ESVP client finished the session" }],
        },
      ],
    };
    await writeFile(journeyPath, `${JSON.stringify(journey, null, 2)}\n`, "utf8");

    const bridge = new DecisionBridge();
    await bridge.start();
    const args = [
      "run",
      "--journey", journeyPath,
      "--package", appId,
      "--output", output,
      "--decision", "openai",
      "--decision-endpoint", bridge.endpoint,
      // The bridge token travels in the environment; Kelvin sends it as a bearer key.
      "--decision-key-env", BRIDGE_KEY_ENV,
      "--decision-scale", "1",
      "--decision-timeout", String(envInt("KELVIN_DECISION_TIMEOUT_S", 600, 5, 86_400)),
      "--decision-settle-ms", String(Number.isInteger(kelvinMeta.settle_ms) ? kelvinMeta.settle_ms : 300),
      "--agent-budget", String(envInt("KELVIN_AGENT_BUDGET", 256, 2, 256)),
    ];
    if (deviceId) args.push("--device", String(deviceId));
    if (kelvinMeta.clear_state === true) args.push("--clear-state");
    if (["session", "step"].includes(kelvinMeta.effects)) args.push("--effects", kelvinMeta.effects);

    const context = {
      kind: this.kind,
      target,
      runDir,
      deviceId,
      meta,
      appId,
      bin,
      output,
      bridge,
      startedAtMs: Date.now(),
      lastT: 0,
      artifactCounter: 0,
      transcriptOffset: 0,
      stdout: "",
      stderr: "",
      exit: null,
      finished: false,
    };
    const child = spawn(bin, args, { cwd: runDir, env: { ...process.env, [BRIDGE_KEY_ENV]: bridge.token }, stdio: ["ignore", "pipe", "pipe"] });
    context.child = child;
    child.stdout.on("data", (d) => {
      context.stdout = (context.stdout + d.toString("utf8")).slice(-MAX_LOG_BYTES);
    });
    child.stderr.on("data", (d) => {
      context.stderr = (context.stderr + d.toString("utf8")).slice(-MAX_LOG_BYTES);
    });
    context.exited = new Promise((resolveExit) => {
      const done = (code, signal, error) => {
        if (context.exit) return;
        context.exit = { code, signal, error: error ? error.message : null };
        bridge.fail(new KelvinActionError(`kelvin terminou (exit=${code ?? "null"}${signal ? ` signal=${signal}` : ""}): ${tail(context.stderr) || error?.message || "sem saída"}`, "KELVIN_EXITED"));
        resolveExit(context.exit);
      };
      child.once("error", (error) => done(null, null, error));
      child.once("exit", (code, signal) => done(code, signal, null));
    });

    try {
      await bridge.waitForRequest(envInt("KELVIN_START_TIMEOUT_MS", 180_000, 1000, 3_600_000));
    } catch (error) {
      await this.abortSession(context);
      const result = parseRunResult(context.stdout);
      throw new Error(`executor kelvin: o run não começou: ${result?.error || error.message}`);
    }
    return context;
  }

  nextT(context) {
    context.lastT = Math.max(context.lastT, Date.now() - context.startedAtMs);
    return context.lastT;
  }

  /** Kelvin transcript events written since the last call. */
  readNewKelvinEvents(context) {
    const path = resolve(context.output, "transcript.jsonl");
    if (!existsSync(path)) return [];
    const bytes = readFileSync(path);
    const end = bytes.lastIndexOf(0x0a) + 1;
    if (end <= context.transcriptOffset) return [];
    const chunk = bytes.subarray(context.transcriptOffset, end).toString("utf8");
    context.transcriptOffset = end;
    return chunk
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  async currentFrame(context) {
    const pending = await context.bridge.waitForRequest(envInt("KELVIN_ACTION_TIMEOUT_MS", 60_000, 1000, 3_600_000));
    const frame = pending.frame || context.bridge.lastFrame;
    if (!frame?.bytes?.length) throw new KelvinActionError("Kelvin sent no frame", "NO_FRAME");
    return frame;
  }

  async readTree(context) {
    const args = ["inspect", ...(context.deviceId ? ["--device", String(context.deviceId)] : [])];
    const { stdout } = await execFileAsync(context.bin, args, { env: process.env, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  }

  async writeArtifact(context, kind, ext, content, meta = {}) {
    context.artifactCounter += 1;
    const path = `artifacts/${String(context.artifactCounter).padStart(3, "0")}-${kind}.${ext}`;
    const written = await writeArtifactContent(context.runDir, path, content);
    return {
      t: this.nextT(context),
      type: "artifact",
      kind,
      path,
      sha256: written.sha256,
      bytes: written.bytes,
      ...(Object.keys(meta).length ? { meta } : {}),
    };
  }

  /** Answers Kelvin with one action and waits until Kelvin asks again (action done). */
  async dispatch(context, kelvinAction) {
    this.readNewKelvinEvents(context);
    const index = context.bridge.answer(kelvinAction);
    await context.bridge.waitForRequest(envInt("KELVIN_ACTION_TIMEOUT_MS", 60_000, 1000, 3_600_000), { after: index });
    const kelvinEvents = this.readNewKelvinEvents(context);
    const failed = kelvinEvents.find((e) => e.type === "action_failed");
    if (failed) throw new KelvinActionError(`Kelvin: ${failed.name}: ${failed.error}`, "KELVIN_ACTION_FAILED");
    const observed = kelvinEvents.filter((e) => e.type === "action_observed").at(-1) || null;
    return {
      kelvin_events: kelvinEvents.length,
      effective: observed ? observed.effective ?? null : null,
      observation_hash: observed?.observation_hash ?? null,
    };
  }

  async executeAction(context, action) {
    const name = action.name;
    const args = action.args || {};
    const events = [{ t: this.nextT(context), type: "action", name, args }];
    try {
      if (name === "screenshot") {
        const frame = await this.currentFrame(context);
        events.push(await this.writeArtifact(context, "screenshot", "png", frame.bytes, { source: "kelvin_decision_frame", ...(frame.size || {}) }));
      } else if (name === "getUITree") {
        events.push(await this.writeArtifact(context, "ui_tree", "xml", await this.readTree(context), { source: "kelvin inspect" }));
      } else if (name === "wait") {
        const ms = Number(args.ms ?? 0);
        if (!Number.isFinite(ms) || ms < 0) throw new KelvinActionError("wait requires non-negative ms", "INVALID_ARGS");
        await sleep(ms);
      } else {
        const frame = await this.currentFrame(context);
        const kelvinAction = toKelvinAction(name, args, frame.size);
        const result = await this.dispatch(context, kelvinAction);
        events[0].args = { ...args, _kelvin: { action: kelvinAction.action, effective: result.effective } };
      }
      if (action.checkpointAfter) events.push(...(await this.checkpointEvents(context, action.checkpointLabel || name)));
      return { events, status: "ok" };
    } catch (error) {
      try {
        const frame = context.bridge.lastFrame;
        if (frame?.bytes?.length) events.push(await this.writeArtifact(context, "screenshot", "png", frame.bytes, { failure: true }));
      } catch {
        // The failure itself is what matters.
      }
      return { events, status: "failed", error: summarizeError(error) };
    }
  }

  async checkpointEvents(context, label) {
    const frame = await this.currentFrame(context);
    const events = [await this.writeArtifact(context, "screenshot", "png", frame.bytes, { checkpoint: label })];
    let uiHash = sha256Hex("");
    try {
      const xml = await this.readTree(context);
      uiHash = sha256Hex(xml);
      events.push(await this.writeArtifact(context, "ui_tree", "xml", xml, { checkpoint: label }));
    } catch {
      // Without a tree the checkpoint still binds the frame.
    }
    const screenHash = sha256Hex(frame.bytes);
    events.push({
      t: this.nextT(context),
      type: "checkpoint",
      label,
      ui_hash: uiHash,
      screen_hash: screenHash,
      state_hash: sha256Hex(`${uiHash}${screenHash}`),
      by: "kelvin",
    });
    return events;
  }

  async captureCheckpoint(context, label) {
    const events = await this.checkpointEvents(context, label);
    return events.at(-1);
  }

  async finishSession(context) {
    return this.endRun(context, true);
  }

  async failSession(context, { error } = {}) {
    return this.endRun(context, false, error);
  }

  /** Ends the Kelvin run, waits for the seal and returns the capsule as ESVP artifacts. */
  async endRun(context, success, reason = null) {
    if (context.finished) return { status: "failed", error: "sessão kelvin já encerrada", events: [] };
    context.finished = true;
    const refusals = [];
    // Kelvin judges a success claim; a refused one is asked again (at most 3 refusals per
    // step in Kelvin). A failed claim ends the run at once.
    for (let attempt = 0; attempt < 5 && !context.exit; attempt += 1) {
      let pending;
      try {
        pending = await context.bridge.waitForRequest(60_000);
      } catch {
        break;
      }
      this.readNewKelvinEvents(context);
      context.bridge.answer({ action: "terminate", status: success ? "success" : "fail" });
      const next = await Promise.race([
        context.exited.then(() => null),
        context.bridge.waitForRequest(600_000, { after: pending.index }).catch(() => null),
      ]);
      refusals.push(...this.readNewKelvinEvents(context).filter((e) => e.type === "finish_refused").map((e) => e.reason));
      if (!next) break;
    }
    const exit = await Promise.race([context.exited, deadline(600_000)]);
    if (!exit) await this.abortSession(context);
    await context.bridge.close();

    const result = parseRunResult(context.stdout);
    const { events, verification } = await this.capsuleEvents(context, result);
    const passed = result?.passed === true;
    const sealed = result?.sealed === true;
    // The session succeeds only when the capsule it returns verifies: both independent
    // checks (reference verifier with a trusted key, and `kelvin verify`) must accept it.
    const verified = verification !== null && verification.reference.ok === true && verification.kelvin_verify.ok === true;
    const ok = success && passed && sealed && verified;
    const error = ok
      ? null
      : reason ||
        (refusals.length ? `Kelvin recusou o fim: ${refusals.at(-1)}` : null) ||
        result?.error ||
        (sealed ? null : `pacote não selado: ${result?.seal_error || tail(context.stderr) || "motivo desconhecido"}`) ||
        (sealed && !verified ? `cápsula selada não verificou: ${verificationProblem(verification)}` : null) ||
        `kelvin run falhou (exit=${context.exit?.code ?? "null"})`;
    return { status: ok ? "ok" : "failed", error, events };
  }

  async capsuleEvents(context, result) {
    const capsulePath = resolve(context.output, "capsule.json");
    const sigPath = resolve(context.output, "capsule.sig");
    const base = {
      package_dir: OUTPUT_DIR,
      passed: result?.passed ?? null,
      sealed: result?.sealed ?? null,
      kelvin_exit_code: context.exit?.code ?? null,
      transcript_chain_head: result?.transcript_chain_head ?? null,
      transcript_event_count: result?.transcript_event_count ?? null,
    };
    const events = [];
    let verification = null;
    if (existsSync(capsulePath) && existsSync(sigPath)) {
      verification = await this.verifyCapsule(context);
      const capsule = readFileSync(capsulePath);
      const sig = readFileSync(sigPath);
      events.push({
        t: this.nextT(context),
        type: "artifact",
        kind: "kelvin_capsule",
        path: `${OUTPUT_DIR}/capsule.json`,
        sha256: sha256Hex(capsule),
        bytes: capsule.length,
        meta: { ...base, signature_path: `${OUTPUT_DIR}/capsule.sig`, signature_sha256: sha256Hex(sig), verification },
      });
      events.push({
        t: this.nextT(context),
        type: "artifact",
        kind: "kelvin_capsule_signature",
        path: `${OUTPUT_DIR}/capsule.sig`,
        sha256: sha256Hex(sig),
        bytes: sig.length,
        meta: { package_dir: OUTPUT_DIR },
      });
    } else {
      const transcriptPath = resolve(context.output, "transcript.jsonl");
      if (existsSync(transcriptPath)) {
        const bytes = readFileSync(transcriptPath);
        events.push({
          t: this.nextT(context),
          type: "artifact",
          kind: "kelvin_transcript",
          path: `${OUTPUT_DIR}/transcript.jsonl`,
          sha256: sha256Hex(bytes),
          bytes: bytes.length,
          meta: { ...base, sealed: false, seal_error: result?.seal_error ?? null },
        });
      }
    }
    return { events, verification };
  }

  /** Trusted keys: KELVIN_TRUSTED_KEYS files, else the public key `kelvin key` prints. */
  async trustedKeys(context) {
    const files = String(process.env.KELVIN_TRUSTED_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (files.length) return { keys: readTrustedKeyFiles(files), source: "KELVIN_TRUSTED_KEYS", files };
    try {
      const { stdout } = await execFileAsync(context.bin, ["key"], { env: process.env, timeout: 30_000 });
      // `kelvin key` prints {"fingerprint_sha256", "pin_file", "public_key_base64"}.
      const key = parseTrustedKey(stdout);
      return { keys: key ? [key] : [], source: "kelvin key", files: [] };
    } catch {
      return { keys: [], source: "none", files: [] };
    }
  }

  /** Two independent checks: the ESVP v1 reference verifier and `kelvin verify`. */
  async verifyCapsule(context) {
    const trust = await this.trustedKeys(context);
    const reference = verifyCapsuleDir(context.output, { trustedKeys: trust.keys, allowUntrusted: true });
    const kelvinArgs = ["verify", context.output, ...trust.files.flatMap((f) => ["--trusted-key", f])];
    let kelvin;
    try {
      const { stdout } = await execFileAsync(context.bin, kelvinArgs, { env: process.env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = null;
      }
      kelvin = { ok: true, result: parsed };
    } catch (error) {
      kelvin = { ok: false, error: tail(error.stderr || error.message, 400) };
    }
    return {
      trust_source: trust.source,
      reference: {
        ok: reference.ok,
        integrity: reference.integrity ?? false,
        seal: reference.seal?.status ?? null,
        mode: reference.chain?.mode ?? null,
        chain_head: reference.chain?.head ?? null,
        event_count: reference.chain?.eventCount ?? null,
        complete: reference.completeness?.complete ?? null,
        error: reference.error ?? null,
        profile_errors: reference.profile?.errors ?? [],
        schema_errors: (reference.schemaErrors || []).length,
      },
      kelvin_verify: kelvin,
    };
  }

  async abortSession(context) {
    context.finished = true;
    if (context.child && !context.exit) {
      context.child.kill("SIGTERM");
      const exited = await Promise.race([context.exited, deadline(5000)]);
      if (!exited) context.child.kill("SIGKILL");
    }
    await context.bridge.close();
  }
}

function parseRunResult(stdout) {
  const lines = String(stdout || "").trim().split("\n").reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object") return value;
    } catch {
      // Not the result line.
    }
  }
  // `kelvin run` prints one JSON value, possibly over several lines.
  try {
    return JSON.parse(String(stdout || "").trim());
  } catch {
    return null;
  }
}

function verificationProblem(verification) {
  if (!verification) return "sem capsule.json/capsule.sig";
  const parts = [];
  const ref = verification.reference;
  if (!ref.ok) {
    const detail = ref.error?.code || (ref.seal !== "trusted" ? `selo ${ref.seal ?? "desconhecido"} (chave fora de KELVIN_TRUSTED_KEYS)` : null) || ref.profile_errors[0] || (ref.schema_errors ? "schema" : "integridade");
    parts.push(`verificador de referência: ${detail}`);
  }
  if (!verification.kelvin_verify.ok) parts.push(`kelvin verify: ${verification.kelvin_verify.error || "recusou"}`);
  return parts.join("; ") || "motivo desconhecido";
}

function summarizeError(error) {
  if (error && error.code && error instanceof Error) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
