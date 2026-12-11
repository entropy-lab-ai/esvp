#!/usr/bin/env node
// A stand-in for the Kelvin CLI (kelvin-seal/cli) used by the kelvin executor tests. It
// speaks the same protocol as the subcommands the executor calls:
//
//   run --journey <file> --package <p> --output <dir> --decision openai
//       --decision-endpoint <url> ...   asks <url>/chat/completions for each action with a
//                                       PNG frame, "executes" it, writes a legacy-mode v1
//                                       transcript and seals the package like `kelvin run`
//   inspect [--device D]                prints a window XML
//   key                                 prints the public key
//   verify <dir> [--trusted-key f]...   checks the seal with the ESVP v1 reference verifier
//
// It seals with the TEST ONLY key of protocols/esvp/v1/vectors/keys (FAKE_KELVIN_KEY), never
// with a real installation key. FAKE_KELVIN_LOG, when set, receives every action it got.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const sortKeys = (x) => (Array.isArray(x) ? x.map(sortKeys) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys(x[k])])) : x);
const keyFile = process.env.FAKE_KELVIN_KEY;
const key = keyFile ? JSON.parse(readFileSync(keyFile, "utf8")) : null;
const [cmd, ...argv] = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const WIDTH = 1080;
const HEIGHT = 2400;

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function png(width, height, shade) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const row = Buffer.alloc(width + 1, shade);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const XML = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0"><node package="${flag("--package") || "com.example.app"}" class="android.widget.Button" text="Save" clickable="true" enabled="true" visible-to-user="true" bounds="[100,100][300,200]"/></hierarchy>\n`;

if (cmd === "inspect") {
  process.stdout.write(XML);
  process.exit(0);
}
if (cmd === "key") {
  // Same shape as the real `kelvin key`.
  console.log(JSON.stringify({ fingerprint_sha256: sha(Buffer.from(key.public_key_base64, "base64")), pin_file: "/tmp/fake/proof-signing-public-key", public_key_base64: key.public_key_base64 }));
  process.exit(0);
}
if (cmd === "verify") {
  const { verifyCapsuleDir, readTrustedKeyFiles } = await import("../../runtime/reference/v1.js");
  const files = argv.flatMap((a, i) => (argv[i - 1] === "--trusted-key" ? [a] : []));
  const trusted = files.length ? readTrustedKeyFiles(files) : [key.public_key_base64];
  const r = verifyCapsuleDir(argv[0], { trustedKeys: trusted });
  if (!r.integrity || r.seal?.status !== "trusted") {
    console.error(`Verification failed: ${r.error?.code || "untrusted"}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ verified: true, chain_head: r.chain.head, events: r.chain.eventCount }));
  process.exit(0);
}
if (cmd !== "run") {
  console.error(`fake kelvin: unsupported command ${cmd}`);
  process.exit(2);
}

const out = flag("--output");
const pkg = flag("--package");
const endpoint = flag("--decision-endpoint");
const journey = JSON.parse(readFileSync(flag("--journey"), "utf8"));
mkdirSync(out); // like kelvin: a new directory, never overwritten
const start = Date.now();
const session = `kelvin-android-${process.pid}-${start}`;
let previous = "0".repeat(64);
let sequence = 0;
let frameNo = 0;
let shade = 40;
const lines = [];
const artifacts = new Map();
function event(payload) {
  const p = sortKeys({ t: Date.now() - start, ...payload });
  const payloadHash = sha(JSON.stringify(p));
  const id = crypto.randomUUID();
  lines.push(JSON.stringify(sortKeys({ ...p, id, schemaVersion: 1, sequence, previousHash: previous, payloadHash })));
  previous = payloadHash;
  sequence += 1;
  writeFileSync(join(out, "transcript.jsonl"), lines.join("\n") + "\n");
}
function artifact(name, bytes, kind) {
  writeFileSync(join(out, name), bytes);
  const digest = sha(bytes);
  artifacts.set(name, digest);
  event({ type: "artifact", kind, path: name, sha256: digest, bytes: bytes.length });
  return digest;
}

event({ type: "session_started", session_id: session, target: "android_device", meta: { goal: journey.tests[0].displayName, package: pkg, device: flag("--device") || "fake-device", scenario_sha256: sha(readFileSync(flag("--journey"))), apk_sha256: null } });
event({ type: "action", name: "launch", args: { appId: pkg } });
event({ type: "decision_config", chooser: "openai", endpoint_host: new URL(endpoint).host, budget: Number(flag("--agent-budget")) });

const toPx = (v, size) => Math.min(size - 1, Math.max(0, Math.round((v / 999) * size)));
let passed = false;
let error = null;
let agentSteps = 1;
for (let step = 0; step < 300; step++) {
  frameNo += 1;
  const frame = png(WIDTH, HEIGHT, shade);
  const frameHash = artifact(`decision-frame-${String(frameNo).padStart(4, "0")}.png`, frame, "decision_frame");
  const body = {
    messages: [
      { role: "system", content: [{ type: "text", text: "You operate an Android phone." }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${frame.toString("base64")}` } }, { type: "text", text: journey.tests[0].steps[0].goal }] },
    ],
  };
  let reply;
  try {
    // Like kelvin: the bearer key comes from the variable --decision-key-env names.
    const keyEnv = flag("--decision-key-env");
    const bearer = keyEnv ? process.env[keyEnv] : undefined;
    if (keyEnv && !bearer) throw new Error(`--decision-key-env ${keyEnv}: the variable is empty or unset`);
    const headers = { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
    const res = await fetch(`${endpoint}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(Number(flag("--decision-timeout") || 60) * 1000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    reply = await res.json();
  } catch (e) {
    error = `Decision endpoint failed: ${e.message}`;
    break;
  }
  agentSteps += 1;
  const act = JSON.parse(reply.choices[0].message.content);
  event({ type: "decision", step: 1, decision: frameNo, chooser: "openai", decision_hash: frameHash, http_status: 200, reply: JSON.stringify(act), latency_ms: 0.5 });
  if (process.env.FAKE_KELVIN_LOG) appendFileSync(process.env.FAKE_KELVIN_LOG, JSON.stringify(act) + "\n");
  if (act.action === "terminate") {
    if (act.status === "success") {
      const shot = artifact("step-1.png", png(WIDTH, HEIGHT, shade), "screenshot");
      const ui = artifact("step-1.xml", Buffer.from(XML), "ui_tree");
      event({ type: "checkpoint", label: journey.tests[0].steps[0].goal, ui_hash: ui, screen_hash: shot, state_hash: sha(ui + shot), by: "decision" });
      passed = true;
    } else {
      error = "The chooser gave up on step 1 (terminate: fail)";
    }
    break;
  }
  const selected = (decision) => event({ type: "action_selected", step: 1, source_hash: frameHash, decision_hash: frameHash, decision });
  if (act.action === "click" || act.action === "long_press") {
    const [x, y] = [toPx(act.coordinate[0], WIDTH), toPx(act.coordinate[1], HEIGHT)];
    selected({ gesture: act.action === "click" ? "tap" : "long_press", x, y, label: null });
    event({ type: "action", name: act.action === "click" ? "tap" : "long_press", args: { x, y, label: null, by: "decision" } });
  } else if (act.action === "type") {
    selected("type");
    if (act.text === "__fail__") {
      event({ type: "action_failed", step: 1, name: "type", error: "no focused field" });
    } else {
      event({ type: "action", name: "type", args: { verified: false, chars: [...act.text].length } });
    }
  } else if (act.action === "drag") {
    const from = [toPx(act.start_coordinate[0], WIDTH), toPx(act.start_coordinate[1], HEIGHT)];
    const to = [toPx(act.end_coordinate[0], WIDTH), toPx(act.end_coordinate[1], HEIGHT)];
    selected({ drag: { from, to } });
    event({ type: "action", name: "drag", args: { from, to, by: "decision" } });
  } else if (act.action === "swipe") {
    selected({ swipe: { direction: act.direction } });
    event({ type: "action", name: "swipe", args: { from: [540, 1200], to: [540, 240], by: "decision" } });
  } else if (act.action === "system_button") {
    selected({ system_button: act.button });
    event({ type: "action", name: act.button, args: { by: "decision" } });
  } else if (act.action === "open") {
    selected({ open: act.text });
    event({ type: "action", name: "launch", args: { appId: act.text, requested: act.text, by: "decision" } });
  } else {
    error = `unsupported action ${act.action}`;
    break;
  }
  shade = (shade + 30) % 250;
  event({ type: "action_observed", step: 1, source_hash: frameHash, observation_hash: frameHash, basis: "frame", same_tree: null, visible_change: true, effective: true, cycle_us: 1000 });
}
event({ type: "session_finished", status: passed ? "ok" : "failed", ...(error ? { error } : {}), answer: null, agent_steps: agentSteps });

const report = sortKeys({ session_id: session, scenario: journey.tests[0].id, passed, error, agent_steps: agentSteps, answer: null, transcript_chain_head: previous, transcript_event_count: sequence });
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
let sealed = false;
if (key) {
  const names = readdirSync(out).filter((n) => !n.startsWith("capsule.")).sort();
  const kindOf = (n) => (n === "transcript.jsonl" ? "transcript" : n === "report.json" ? "report" : n.endsWith(".xml") ? "ui_tree" : "screenshot");
  const entries = names.map((n) => {
    const b = readFileSync(join(out, n));
    return { kind: kindOf(n), path: n, bytes: b.length, sha256: sha(b) };
  });
  const transcript = readFileSync(join(out, "transcript.jsonl"));
  const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const manifest = sortKeys({
    formatVersion: 2, sessionID: session, goal: journey.tests[0].displayName, agent: "kelvin-cli/0.2.0-fake", platform: "android",
    capsuleID: crypto.randomUUID().toUpperCase(), startedAt: iso(start), completedAt: iso(Date.now()), status: passed ? "ok" : "failed",
    tukaCapabilityVersion: 0, tukaExitCode: 0, tukaFlags: [], sourceVideoSHA256: "", transcriptSHA256: sha(transcript),
    esvpChainHead: previous, esvpEventCount: sequence, artifacts: entries, warnings: [],
  });
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(key.seed_base64, "base64")]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  writeFileSync(join(out, "capsule.json"), manifestBytes);
  writeFileSync(join(out, "capsule.sig"), JSON.stringify({ algorithm: "Ed25519", manifest_sha256: sha(manifestBytes), public_key_base64: key.public_key_base64, signature_base64: sign(null, manifestBytes, privateKey).toString("base64"), signed_at: iso(Date.now()) }, null, 2));
  sealed = true;
}
console.log(JSON.stringify({ ...report, sealed, ...(sealed ? {} : { seal_error: "no key" }) }));
process.exit(passed ? 0 : 1);
