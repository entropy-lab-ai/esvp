import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

import { startServer, stopServer } from "../esvp-server-reference/server.js";
import * as v1 from "../runtime/reference/v1.js";
import { DecisionBridge, frameFromRequest, pngSize } from "../workers/kelvin/decision-bridge.js";
import { toKelvinAction } from "../workers/kelvin/executor.js";

const root = resolve(import.meta.dirname, "..");
const keys = join(root, "protocols/esvp/v1/vectors/keys");
const FAKE = join(root, "test/fixtures/fake-kelvin.mjs");
const saved = {};
let rootDir;
let srv;

function setEnv(values) {
  for (const [k, v] of Object.entries(values)) {
    if (!(k in saved)) saved[k] = process.env[k];
    process.env[k] = v;
  }
}

before(async () => {
  rootDir = mkdtempSync(join(tmpdir(), "esvp-kelvin-"));
  // The fake binary seals with the published TEST key of the vectors; HOME and
  // KELVIN_SEAL_DIR point at an empty temporary directory so nothing touches a real key.
  setEnv({
    KELVIN_BIN: FAKE,
    FAKE_KELVIN_KEY: join(keys, "test-seal-key.json"),
    KELVIN_TRUSTED_KEYS: join(keys, "test-seal-key.pub"),
    KELVIN_SEAL_DIR: rootDir,
    FAKE_KELVIN_LOG: join(rootDir, "fake-actions.jsonl"),
    KELVIN_ACTION_TIMEOUT_MS: "20000",
  });
  srv = await startServer({ host: "127.0.0.1", port: 0, rootDir });
});

after(async () => {
  await stopServer(srv.server, srv.manager);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(rootDir, { recursive: true, force: true });
});

test("ESVP actions map to Kelvin's action space; pixels survive the 0-999 round trip", () => {
  const frame = { width: 1080, height: 2400 };
  const toPx = (v, size) => Math.min(size - 1, Math.max(0, Math.round((v / 999) * size))); // decision.rs to_pixels
  for (const [x, y] of [[0, 0], [1, 1], [540, 1200], [1079, 2399], [333, 777]]) {
    const a = toKelvinAction("tap", { x, y }, frame);
    assert.equal(a.action, "click");
    assert.deepEqual([toPx(a.coordinate[0], 1080), toPx(a.coordinate[1], 2400)], [x, y]);
  }
  assert.equal(toKelvinAction("long_press", { x: 1, y: 2 }, frame).action, "long_press");
  assert.deepEqual(toKelvinAction("type", { text: "olá" }, frame), { action: "type", text: "olá" });
  const drag = toKelvinAction("swipe", { x1: 540, y1: 2000, x2: 540, y2: 400 }, frame);
  assert.equal(drag.action, "drag");
  assert.deepEqual(drag.end_coordinate.map((v, i) => toPx(v, i ? 2400 : 1080)), [540, 400]);
  assert.equal(toKelvinAction("swipe", { from: [1, 2], to: [3, 4] }, frame).action, "drag");
  assert.deepEqual(toKelvinAction("swipe", { direction: "UP" }, frame), { action: "swipe", direction: "up" });
  assert.deepEqual(toKelvinAction("back", {}, frame), { action: "system_button", button: "back" });
  assert.deepEqual(toKelvinAction("keyevent", { key: "KEYCODE_ENTER" }, frame), { action: "system_button", button: "enter" });
  assert.deepEqual(toKelvinAction("keyevent", { keycode: 3 }, frame), { action: "system_button", button: "home" });
  assert.deepEqual(toKelvinAction("launch", { appId: "com.a.b" }, frame), { action: "open", text: "com.a.b" });
  assert.throws(() => toKelvinAction("tap", { selector: "#x" }, frame), /selectors are not supported/);
  assert.throws(() => toKelvinAction("keyevent", { key: "VOLUME_UP" }, frame), /not supported/);
  assert.throws(() => toKelvinAction("scrollUntil", {}, frame), /not supported/);
  assert.throws(() => toKelvinAction("tap", { x: 1, y: 1 }, null), /frame size/);
});

test("the decision bridge holds Kelvin's request until an action answers it", async () => {
  const bridge = new DecisionBridge();
  await bridge.start();
  try {
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.write("IHDR", 12, "latin1");
    png.writeUInt32BE(720, 16);
    png.writeUInt32BE(1600, 20);
    assert.deepEqual(pngSize(png), { width: 720, height: 1600 });
    const body = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }] }] };
    assert.deepEqual(frameFromRequest(body).size, { width: 720, height: 1600 });
    const reply = fetch(`${bridge.endpoint}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    const pending = await bridge.waitForRequest(5000);
    assert.deepEqual(pending.frame.size, { width: 720, height: 1600 });
    bridge.answer({ action: "system_button", button: "back" });
    const answered = await reply;
    assert.deepEqual(JSON.parse(answered.choices[0].message.content), { action: "system_button", button: "back" });
    assert.throws(() => bridge.answer({ action: "wait" }), /not waiting/);
    await assert.rejects(bridge.waitForRequest(50), /no decision/);
  } finally {
    await bridge.close();
  }
});

test("a kelvin session runs every action through Kelvin and returns its sealed capsule", async () => {
  const manager = srv.manager;
  const session = await manager.createSession({ executor: "kelvin", sessionId: "kelvin-ok", deviceId: "emulator-5554", meta: { appId: "com.example.app", goal: "ESVP demo" } });
  assert.equal(session.executor, "kelvin");
  const run = await manager.runActions("kelvin-ok", [
    { name: "tap", args: { x: 200, y: 150 } },
    { name: "type", args: { text: "hello" } },
    { name: "swipe", args: { x1: 540, y1: 2000, x2: 540, y2: 400 } },
    { name: "back" },
    { name: "screenshot" },
    { name: "getUITree" },
    { name: "wait", args: { ms: 10 } },
  ], { checkpointAfterEach: false });
  assert.equal(run.failed, false, JSON.stringify(run.appended_events));
  const shot = run.appended_events.find((e) => e.type === "artifact" && e.kind === "screenshot");
  assert.equal(shot.meta.width, 1080);
  assert.ok(run.appended_events.some((e) => e.type === "artifact" && e.kind === "ui_tree"));
  const checkpoint = await manager.captureCheckpoint("kelvin-ok", "after-back");
  assert.match(checkpoint.screen_hash, /^[0-9a-f]{64}$/);

  const finished = await manager.finishSession("kelvin-ok");
  assert.equal(finished.status, "finished", finished.error);

  // What Kelvin was asked to do, in order.
  const asked = readFileSync(process.env.FAKE_KELVIN_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(asked.map((a) => a.action), ["click", "type", "drag", "system_button", "terminate"]);

  const transcript = manager.getSessionTranscript("kelvin-ok").events;
  const capsule = transcript.find((e) => e.type === "artifact" && e.kind === "kelvin_capsule");
  assert.ok(capsule, "capsule artifact");
  assert.equal(capsule.path, "kelvin/capsule.json");
  assert.equal(capsule.meta.passed, true);
  assert.equal(capsule.meta.sealed, true);
  assert.equal(capsule.meta.verification.reference.ok, true, JSON.stringify(capsule.meta.verification));
  assert.equal(capsule.meta.verification.reference.seal, "trusted");
  assert.equal(capsule.meta.verification.kelvin_verify.ok, true);
  assert.equal(capsule.meta.verification.trust_source, "KELVIN_TRUSTED_KEYS");
  assert.ok(transcript.some((e) => e.type === "artifact" && e.kind === "kelvin_capsule_signature"));
  assert.equal(transcript.at(-1).type, "session_finished");
  assert.equal(transcript.at(-1).status, "ok");

  // The ESVP transcript is v1 and binds the capsule; the capsule verifies on its own.
  const verification = await manager.verifySession("kelvin-ok");
  assert.equal(verification.ok, true, JSON.stringify(verification, null, 1));
  assert.equal(verification.transcript.mode, "rfc8785");
  assert.equal(verification.capsules.length, 1);
  assert.equal(verification.capsules[0].integrity, true);
  assert.equal(verification.capsules[0].chain.head, capsule.meta.transcript_chain_head);
  assert.equal(verification.capsules[0].profile.ok, true);

  // The served capsule files are the sealed ones.
  const res = await fetch(`${srv.url}/sessions/kelvin-ok/artifacts/kelvin/capsule.json`);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(v1.sha256Hex(bytes), capsule.sha256);
});

test("a failing action ends the Kelvin run as failed and still returns the sealed capsule", async () => {
  const manager = srv.manager;
  await manager.createSession({ executor: "kelvin", sessionId: "kelvin-fail", meta: { appId: "com.example.app" } });
  const run = await manager.runActions("kelvin-fail", [
    { name: "tap", args: { x: 10, y: 10 } },
    { name: "type", args: { text: "__fail__" } },
    { name: "back" },
  ]);
  assert.equal(run.failed, true);
  assert.match(run.session.error, /no focused field/);
  const transcript = manager.getSessionTranscript("kelvin-fail").events;
  const capsule = transcript.find((e) => e.kind === "kelvin_capsule");
  assert.equal(capsule.meta.passed, false);
  assert.equal(capsule.meta.sealed, true);
  assert.equal(transcript.at(-1).status, "failed");
  assert.ok(!transcript.some((e) => e.type === "action" && e.name === "back"), "nothing runs after the failure");
  const verification = await manager.verifySession("kelvin-fail");
  assert.equal(verification.transcript.ok, true);
  assert.equal(verification.capsules[0].integrity, true);
  assert.equal(verification.capsules[0].manifest.status, "failed");
});

test("unsupported actions fail without reaching Kelvin, and bad sessions are refused", async () => {
  const manager = srv.manager;
  await manager.createSession({ executor: "kelvin", sessionId: "kelvin-unsupported", meta: { appId: "com.example.app" } });
  const run = await manager.runActions("kelvin-unsupported", [{ name: "waitFor", args: { selector: "#x" } }]);
  assert.equal(run.failed, true);
  assert.match(run.session.error, /UNSUPPORTED_ACTION/);
  await assert.rejects(manager.createSession({ executor: "kelvin", sessionId: "kelvin-nopkg", meta: {} }), /appId/);
  const bin = process.env.KELVIN_BIN;
  delete process.env.KELVIN_BIN;
  try {
    await assert.rejects(manager.createSession({ executor: "kelvin", sessionId: "kelvin-nobin", meta: { appId: "com.example.app" } }), /KELVIN_BIN/);
  } finally {
    process.env.KELVIN_BIN = bin;
  }
});

test("without KELVIN_TRUSTED_KEYS the capsule is trusted through the key `kelvin key` prints", async () => {
  const manager = srv.manager;
  const trusted = process.env.KELVIN_TRUSTED_KEYS;
  delete process.env.KELVIN_TRUSTED_KEYS;
  try {
    await manager.createSession({ executor: "kelvin", sessionId: "kelvin-keycmd", meta: { appId: "com.example.app" } });
    await manager.runActions("kelvin-keycmd", [{ name: "home" }], { finish: true });
    const capsule = manager.getSessionTranscript("kelvin-keycmd").events.find((e) => e.kind === "kelvin_capsule");
    assert.equal(capsule.meta.verification.trust_source, "kelvin key");
    assert.equal(capsule.meta.verification.reference.seal, "trusted");
    assert.equal(capsule.meta.verification.reference.ok, true);
  } finally {
    process.env.KELVIN_TRUSTED_KEYS = trusted;
  }
});

test("trusted key files: bare base64 or the JSON `kelvin key` prints", () => {
  const pub = readFileSync(join(keys, "test-seal-key.pub"), "utf8").trim();
  assert.equal(v1.parseTrustedKey(`${pub}\n`), pub);
  assert.equal(v1.parseTrustedKey(JSON.stringify({ fingerprint_sha256: "x", pin_file: "/p", public_key_base64: pub })), pub);
});
