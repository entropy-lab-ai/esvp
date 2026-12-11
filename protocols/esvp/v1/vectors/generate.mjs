// Generates the ESVP v1 cross-language test vectors.
//
//   ESVP_SWIFT_WRITER=<bin> ESVP_RUST_WRITER=<bin> node generate.mjs
//
// The two writer binaries are built by probes/run.sh from probes/swift/writer.swift and
// probes/rust/src/bin/writer.rs; they reproduce the Swift (Foundation) and Rust (serde_json)
// transcript writers of Kelvin byte for byte. The rfc8785 dialect is written here.
//
// Everything is deterministic: event ids derive from the case name, the test seal keys are
// generated once and then reused from keys/, Ed25519 signatures are deterministic and
// timestamps are fixed. Re-running produces identical files.
//
// Expected results are computed with ../reference/esvp-v1.mjs (normative). Observed
// results of the shipped verifiers are recorded separately by check.mjs --observe.

import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import * as esvp from "../reference/esvp-v1.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const sha = (b) => createHash("sha256").update(b).digest("hex");
const SWIFT_WRITER = process.env.ESVP_SWIFT_WRITER;
const RUST_WRITER = process.env.ESVP_RUST_WRITER;
if (!SWIFT_WRITER || !RUST_WRITER) {
  console.error("Set ESVP_SWIFT_WRITER and ESVP_RUST_WRITER (see probes/run.sh)");
  process.exit(2);
}

/** Deterministic lowercase UUIDv4-shaped id. */
function eventId(caseName, index) {
  const h = sha(`esvp-v1-vector:${caseName}:${index}`).slice(0, 32).split("");
  h[12] = "4";
  h[16] = "89ab"[parseInt(h[16], 16) & 3];
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

const scratch = join(tmpdir(), `esvp-v1-vectors-${process.pid}`);
mkdirSync(scratch, { recursive: true });

function runWriter(bin, caseName, payloads) {
  const file = join(scratch, `${caseName}.payloads.jsonl`);
  writeFileSync(file, payloads.map((p, i) => JSON.stringify({ ...p, _id: eventId(caseName, i) })).join("\n") + "\n");
  return execFileSync(bin, [file]).toString("utf8");
}

/** rfc8785 writer: line = JCS(payload + chain members + canonicalization). */
function writeJcs(caseName, payloads) {
  let previous = esvp.GENESIS_HASH;
  return payloads
    .map((p, i) => {
      const payload = esvp.jcs(esvp.parseJson(JSON.stringify(p)));
      const payloadHash = sha(Buffer.from(payload, "utf8"));
      const enriched = { ...p, canonicalization: "rfc8785", id: eventId(caseName, i), schemaVersion: 1, sequence: i, previousHash: previous, payloadHash };
      previous = payloadHash;
      return esvp.jcs(esvp.parseJson(JSON.stringify(enriched))) + "\n";
    })
    .join("");
}

// ---------------------------------------------------------------------------
// Payload scripts.

const files = {
  "observation-a.xml": '<hierarchy rotation="0"><node text="Notes" resource-id="list"/></hierarchy>\n',
  "frame-1.png": "PNG-PLACEHOLDER-frame-1\n",
  "observation-b.xml": '<hierarchy rotation="0"><node text="Saved" resource-id="toast"/></hierarchy>\n',
};
const fileHash = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(Buffer.from(v, "utf8"))]));
const H1 = fileHash["observation-a.xml"], H2 = fileHash["frame-1.png"], H3 = fileHash["observation-b.xml"];
const artifactEvent = (t, kind, path) => ({ t, type: "artifact", kind, path, bytes: Buffer.byteLength(files[path]), sha256: fileHash[path] });

const SWIFT_SESSION = "kelvin-vector-swift-0001";
const swiftPayloads = [
  { t: 0, type: "session_started", session_id: SWIFT_SESSION, target: "ios_simulator", meta: { goal: "Abrir configurações / salvar nota", agent: "vector", screen: { width: 402, height: 874 }, build: { bundleID: "com.example.notes", shortVersion: "1.0", buildID: "42" } } },
  { t: 1, type: "checkpoint", label: "Abrir configurações / salvar nota" },
  { t: 120, type: "action", name: "launch", args: { bundle_id: "com.example.notes" } },
  { t: 450, type: "action", name: "tap", args: { x: 216.66666666666666, y: 601.6666666666666, selector: "label:Salvar" } },
  { t: 900, type: "action", name: "swipe", args: { _gesture_resolution: { x1: 201, y1: 700.5, x2: 201, y2: 200.25, duration: 0.3, screen: { width: 402, height: 874 } } } },
  { t: 1200, type: "action", name: "type", args: { text: "•••", character_count: 5, masked: true } },
  { t: 1500, type: "checkpoint", label: "Nota salva" },
  { t: 1800, type: "session_finished", status: "ok" },
];

const RUST_SESSION = "kelvin-android-vector-0001";
const ANSWER = "Nota salva ✓ / ok";
const rustPayloads = [
  { t: 0, type: "session_started", session_id: RUST_SESSION, target: "android_device", meta: { goal: "Save a note", package: "com.example.notes", device: "emulator-5554", scenario_sha256: sha("scenario"), apk_sha256: null } },
  { t: 3, type: "action", name: "launch", args: { appId: "com.example.notes" } },
  artifactEvent(10, "ui_tree", "observation-a.xml"),
  { t: 11, type: "screen", when: "before", sig: "list", observation_hash: H1 },
  { t: 12, type: "decision_config", chooser: "vector", endpoint_host: "127.0.0.1", model_requested: null, max_tokens: 256, thinking: false, history: 2, settle_ms: 400, scale: 0.5, budget: 8, system_prompt_sha256: sha("system"), coordinates: "0-999 per axis of the frame the model sees; device pixel = value / 999 * device frame size", verification: "tree", answer_ends_task: false, selected_by: "--decision" },
  artifactEvent(20, "screenshot", "frame-1.png"),
  { t: 900, type: "decision", step: 1, decision: 1, chooser: "vector", model: "vector-model", model_requested: null, endpoint_host: "127.0.0.1", prompt_sha256: sha("prompt"), prompt_artifact: "decision-prompt-1.txt", request_sha256: sha("request"), decision_hash: H2, frame_size: [1080, 2400], model_frame_size: [540, 1200], http_status: 200, reply: "Action: click(500, 812)\nThought: the Save button", reply_sha256: sha("reply"), usage: { input_tokens: 640, output_tokens: 20 }, latency_ms: 881.2, scale_used: 0.688 },
  { t: 901, type: "action_selected", step: 1, source_hash: H1, decision_hash: H2, decision: { gesture: "tap", x: 540, y: 1949, label: "Save" } },
  { t: 902, type: "action", name: "tap", args: { x: 540, y: 1949, label: "Save", by: "decision" } },
  artifactEvent(1400, "action_observation", "observation-b.xml"),
  { t: 1401, type: "action_observed", step: 1, source_hash: H1, observation_hash: H3, basis: "tree", same_tree: false, visible_change: null, effective: true, cycle_us: 498123 },
  { t: 1402, type: "stale_discard", step: 2, choice: "Cancel" },
  { t: 1500, type: "finish_refused", step: 2, reason: "no effective action confirms the goal yet" },
  { t: 1600, type: "action_failed", step: 2, name: "type", error: "focused field rejected input" },
  { t: 1700, type: "answer_proposed", step: 3, text: ANSWER },
  { t: 1800, type: "checkpoint", label: "Save a note", ui_hash: H3, screen_hash: H2, state_hash: H3, by: "decision" },
  { t: 1900, type: "session_finished", status: "ok", agent_steps: 3, answer: ANSWER },
];

// ---------------------------------------------------------------------------
// Transcript cases.

const out = (...p) => join(here, ...p);
rmSync(out("transcripts"), { recursive: true, force: true });
rmSync(out("packages"), { recursive: true, force: true });

const lines = (t) => t.slice(0, -1).split("\n");
const join_ = (ls) => ls.join("\n") + "\n";
const replaceIn = (text, index, from, to) => {
  const ls = lines(text);
  if (!ls[index].includes(from)) throw new Error(`mutation anchor not found: ${from}`);
  ls[index] = ls[index].replace(from, to);
  return join_(ls);
};
const headOf = (text) => esvp.verifyTranscript(Buffer.from(text, "utf8"));

/** Last-wins re-serialization with bytewise-sorted keys, as serde_json does (no floats). */
function serdeLastWins(line) {
  const v = JSON.parse(line);
  for (const f of esvp.CHAIN_FIELDS) delete v[f];
  const emit = (x) => (x && typeof x === "object" && !Array.isArray(x)
    ? "{" + Object.keys(x).sort().map((k) => JSON.stringify(k) + ":" + emit(x[k])).join(",") + "}"
    : Array.isArray(x) ? "[" + x.map(emit).join(",") + "]" : JSON.stringify(x));
  return emit(v);
}

const swiftText = runWriter(SWIFT_WRITER, "swift-session", swiftPayloads);
const rustText = runWriter(RUST_WRITER, "rust-session", rustPayloads);
const jcsText = writeJcs("jcs-session", rustPayloads);
// Same events with integer/dyadic numbers only: Foundation, serde_json and RFC 8785 agree on
// every payload byte, so the single-defect cases below isolate their defect in every verifier.
const portablePayloads = rustPayloads.map((p) => (p.type === "decision" ? { ...p, latency_ms: 881, scale_used: 0.5 } : p));
const baseText = runWriter(RUST_WRITER, "rust-portable-session", portablePayloads);

const cases = [];
function addCase(name, { text, dialect, session, report, files: withFiles = true, note, writtenBy }) {
  const dir = out("transcripts", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "transcript.jsonl"), text);
  if (withFiles && dialect !== "foundation") for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v);
  if (report) writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  let expected;
  try {
    const r = esvp.verifyTranscript(readFileSync(join(dir, "transcript.jsonl")), { expecting: { sessionId: session, status: "ok" } });
    expected = { ok: true, mode: r.mode, events: r.eventCount, chainHead: r.chainHead, sessionComplete: r.completeness.complete, gaps: r.completeness.gaps.map((g) => g.gap) };
  } catch (e) {
    expected = { ok: false, code: e.code, line: e.line ?? null };
  }
  cases.push({ name, path: `transcripts/${name}/transcript.jsonl`, dialect, writtenBy, expectedSessionId: session, expect: expected, note });
}
const reportFor = (session, head, count, extra = {}) => ({ session_id: session, passed: true, transcript_chain_head: head, transcript_event_count: count, ...extra });
const rustReport = (text, extra) => { const h = headOf(text); return reportFor(RUST_SESSION, h.chainHead, h.eventCount, { agent_steps: 3, answer: ANSWER, ...extra }); };
const rustReportFixed = rustReport(rustText);

addCase("valid-swift-foundation", { text: swiftText, dialect: "foundation", session: SWIFT_SESSION, writtenBy: "probes/swift/writer.swift (EvidenceTranscript)",
  report: reportFor(SWIFT_SESSION, headOf(swiftText).chainHead, headOf(swiftText).eventCount),
  note: "Swift dialect. Floats are %.17g (216.66666666666666 -> 216.66666666666666, 601.6666666666666 -> 601.66666666666663, 0.3 -> 0.29999999999999999); a serde_json re-serialization does not reproduce these payload hashes." });
addCase("valid-rust-serde", { text: rustText, dialect: "serde", session: RUST_SESSION, writtenBy: "probes/rust/src/bin/writer.rs (Record::event)", report: rustReportFixed,
  note: "Rust dialect with every Kelvin event type. latency_ms 881.2 / scale_used 0.688 / scale 0.5 are shortest-form; Foundation re-serializes 881.2 as 881.20000000000005, so kelvin-node's verifier refuses this transcript (divergence D1)." });
addCase("valid-rfc8785", { text: jcsText, dialect: "rfc8785", session: RUST_SESSION, writtenBy: "generate.mjs writeJcs", report: rustReport(jcsText),
  note: "Same events as valid-rust-serde written in the new rfc8785 mode. Every line is its own JCS form. Verifiers that predate the mode refuse it (fail closed)." });

addCase("valid-rust-serde-portable", { text: baseText, dialect: "serde", session: RUST_SESSION, writtenBy: "probes/rust/src/bin/writer.rs (Record::event)", report: rustReport(baseText),
  note: "valid-rust-serde with latency_ms 881 and scale_used 0.5: no number whose Foundation form differs, so kelvin-node and kelvin-cli both accept it. Base of the single-defect cases." });
const baseReport = rustReport(baseText);
const truncated = join_(lines(baseText).slice(0, -1));
addCase("valid-truncated-incomplete", { text: truncated, dialect: "serde", session: RUST_SESSION, report: rustReport(truncated),
  note: "Intact chain, no terminal event: integrity holds, completeness reports not_terminated. kelvin-cli treats this as an integrity failure." });
const headCut = runWriter(RUST_WRITER, "head-cut", portablePayloads.slice(2));
addCase("valid-head-cut-incomplete", { text: headCut, dialect: "serde", session: RUST_SESSION, report: rustReport(headCut),
  note: "First two events removed and the chain rebuilt from genesis: integrity holds, completeness reports not_started." });
{
  // A line whose string starts with U+FEFF and whose hash covers it (a writer that did not strip).
  const ls = lines(baseText);
  const last = JSON.parse(ls.at(-1));
  const payload = { ...last };
  for (const f of esvp.CHAIN_FIELDS) delete payload[f];
  payload.note = "﻿hello";
  const emitSorted = (o) => "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + JSON.stringify(o[k])).join(",") + "}";
  const ph = sha(Buffer.from(emitSorted(payload), "utf8"));
  const line = emitSorted({ ...payload, id: last.id, schemaVersion: 1, sequence: last.sequence, previousHash: last.previousHash, payloadHash: ph });
  const text = join_([...ls.slice(0, -1), line]);
  addCase("divergent-legacy-bom-kept", { text, dialect: "serde", session: RUST_SESSION, report: rustReport(text),
    note: "Payload string starts with U+FEFF and the hash covers it. Valid under the lexical rule and serde_json; Foundation strips the BOM while parsing, so kelvin-node refuses it. Writers MUST strip leading U+FEFF (both modes)." });
}

// Single-defect invalid cases (derived from valid-rust-serde unless named otherwise).
const inv = (name, text, note, report = baseReport) => addCase(name, { text, dialect: "serde", session: RUST_SESSION, report, note });
inv("invalid-payload-tampered", replaceIn(baseText, 8, '"label":"Save"', '"label":"Delete"'), "Payload edited after sealing; payloadHash left as written.");
inv("invalid-sequence-gap", join_(lines(baseText).filter((_, i) => i !== 5)), "Line 5 removed: sequence jumps from 4 to 6.");
inv("invalid-broken-link", replaceIn(baseText, 3, /"previousHash":"[0-9a-f]{64}"/.exec(lines(baseText)[3])[0], `"previousHash":"${"ab".repeat(32)}"`), "previousHash of line 3 does not point at line 2.");
inv("invalid-missing-id", replaceIn(baseText, 2, /"id":"[0-9a-f-]{36}",/.exec(lines(baseText)[2])[0], ""), "Line 2 has no id member.");
inv("invalid-schema-version-2", replaceIn(baseText, 0, '"schemaVersion":1', '"schemaVersion":2'), "schemaVersion must be the integer 1. kelvin-node does not check the value (divergence D6).");
inv("invalid-sequence-float", replaceIn(baseText, 0, '"sequence":0', '"sequence":0.0'), "sequence must be an integer token. kelvin-node reads NSNumber.intValue and accepts 0.0 (divergence D6).");
inv("invalid-empty-line", (() => { const ls = lines(baseText); ls.splice(4, 0, ""); return join_(ls); })(), "An empty line between events. kelvin-node skips it, kelvin-cli refuses (divergence D7).");
inv("invalid-mixed-canonicalization", join_([lines(writeJcs("jcs-portable", portablePayloads))[0], ...lines(baseText).slice(1)]), "Line 0 is rfc8785, line 1 on is legacy. The payload of line 0 hashes identically in both modes, so only the mode mix is wrong.");
inv("invalid-number-overflow", (() => {
  const ls = lines(baseText);
  const last = ls.at(-1).replace('"agent_steps":3', '"agent_steps":3,"cost":-1e400');
  return join_([...ls.slice(0, -1), last]);
})(), "A number that is not a finite binary64. kelvin-cli refuses (serde: number out of range); kelvin-node's Foundation writer raises an Objective-C exception on -inf and the process aborts (divergence D8).");
{
  const ls = lines(baseText);
  const last = JSON.parse(ls.at(-1));
  // Two "status" members: first-wins (Foundation) sees "failed", last-wins (serde_json, JSON.parse) sees "ok".
  const body = serdeLastWins(ls.at(-1)).replace('{"agent_steps"', '{"status":"failed","agent_steps"');
  const hash = sha(Buffer.from(serdeLastWins(body), "utf8"));
  const line = body.slice(0, -1) + `,"id":"${last.id}","payloadHash":"${hash}","previousHash":"${last.previousHash}","schemaVersion":1,"sequence":${last.sequence}}`;
  const text = join_([...ls.slice(0, -1), line]);
  inv("invalid-duplicate-key-verdict", text,
    "session_finished carries status twice (\"failed\" then \"ok\"), hashed last-wins. kelvin-cli accepts it as ok; Foundation keeps the first value and kelvin-node refuses on the hash. Duplicate keys MUST be refused (divergence D5).",
    reportFor(RUST_SESSION, hash, ls.length, { agent_steps: 3, answer: ANSWER }));
}
addCase("invalid-rfc8785-non-canonical-line", { dialect: "rfc8785", session: RUST_SESSION, report: rustReport(jcsText), text: (() => {
  const ls = lines(jcsText);
  const v = JSON.parse(ls[2]);
  ls[2] = JSON.stringify({ type: v.type, ...v }); // insertion order, not JCS order
  return join_(ls);
})(), note: "Correct payloadHash, but the line is not its own JCS form (member order)." });
addCase("invalid-rfc8785-unsupported-tag", { dialect: "rfc8785", session: RUST_SESSION, report: rustReport(jcsText), text: replaceIn(jcsText, 0, '"canonicalization":"rfc8785"', '"canonicalization":"rfc8785-v2"'), note: "Unknown canonicalization tag." });
addCase("invalid-rfc8785-unsafe-integer", { dialect: "rfc8785", session: RUST_SESSION, report: rustReport(jcsText), text: replaceIn(jcsText, 10, '"cycle_us":498123', '"cycle_us":9007199254740993'), note: "Integer beyond 2^53: JCS would print 9007199254740992, so the line cannot be canonical." });
addCase("invalid-unchained-v0", { dialect: "v0", session: "s-happy-001", files: false, report: reportFor("s-happy-001", "0".repeat(64), 0), text: readFileSync(join(here, "..", "..", "v0", "examples", "happy-path.jsonl"), "utf8"), note: "An ESVP v0 transcript has no chain; v1 chain verification refuses it (it is the explicit legacy-unchained state of a capsule, see README section 7.4)." });

writeFileSync(out("transcripts", "cases.json"), JSON.stringify({ generatedBy: "generate.mjs", cases }, null, 2) + "\n");

// ---------------------------------------------------------------------------
// Keys (test only) and sealed packages.

mkdirSync(out("keys"), { recursive: true });
function testKey(name) {
  const file = out("keys", `${name}.json`);
  if (!existsSync(file)) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
    const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    writeFileSync(file, JSON.stringify({
      WARNING: "TEST VECTOR KEY. Generated for protocols/esvp/v1/vectors only. Published on purpose. Never trust it for real evidence.",
      algorithm: "Ed25519", seed_base64: seed.toString("base64"), public_key_base64: pub.toString("base64"),
    }, null, 2) + "\n");
    writeFileSync(out("keys", `${name}.pub`), pub.toString("base64") + "\n");
  }
  const k = JSON.parse(readFileSync(file, "utf8"));
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.seed_base64, "base64")]);
  return { privateKey: createPrivateKey({ key: der, format: "der", type: "pkcs8" }), pub: k.public_key_base64 };
}
const mainKey = testKey("test-seal-key");
const otherKey = testKey("other-test-seal-key");

const kindOf = (name) => name === "transcript.jsonl" ? "transcript" : name === "report.json" ? "report" : name.endsWith(".xml") ? "ui_tree" : name.endsWith(".png") ? "screenshot" : "file";
const sortKeys = (x) => Array.isArray(x) ? x.map(sortKeys) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys(x[k])])) : x;

function seal(dir, { session, goal, agent, platform, status = "ok", key = mainKey, anchors, extra = {} }) {
  const names = readdirSync(dir).filter((n) => !n.startsWith("capsule.")).sort();
  const artifacts = names.map((n) => { const b = readFileSync(join(dir, n)); return { kind: kindOf(n), path: n, bytes: b.length, sha256: sha(b) }; });
  const transcript = readFileSync(join(dir, "transcript.jsonl"));
  const chain = anchors ?? (() => { const r = esvp.verifyTranscript(transcript); return { head: r.chainHead, count: r.eventCount }; })();
  const manifest = sortKeys({
    formatVersion: 2, sessionID: session, goal, agent, platform, capsuleID: "00000000-0000-4000-8000-" + sha(session).slice(0, 12).toUpperCase(),
    startedAt: "2026-12-11T00:00:00Z", completedAt: "2026-12-11T00:00:02Z", status,
    tukaCapabilityVersion: 0, tukaExitCode: 0, tukaFlags: [], sourceVideoSHA256: "",
    transcriptSHA256: sha(transcript), esvpChainHead: chain.head, esvpEventCount: chain.count, artifacts, warnings: [], ...extra,
  });
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  writeFileSync(join(dir, "capsule.json"), manifestBytes);
  const signature = { algorithm: "Ed25519", manifest_sha256: sha(manifestBytes), public_key_base64: key.pub,
    signature_base64: sign(null, manifestBytes, key.privateKey).toString("base64"), signed_at: "2026-12-11T00:00:03Z" };
  writeFileSync(join(dir, "capsule.sig"), JSON.stringify(signature, null, 2));
}

const packages = [];
function addPackage(name, fromCase, sealOptions, mutate, note) {
  const dir = out("packages", name);
  mkdirSync(dir, { recursive: true });
  const src = out("transcripts", fromCase);
  for (const n of readdirSync(src)) if (!(sealOptions.withoutReport && n === "report.json")) cpSync(join(src, n), join(dir, n));
  seal(dir, sealOptions);
  if (mutate) mutate(dir);
  let expected;
  try {
    const r = esvp.verifyPackage(dir, [mainKey.pub]);
    expected = { ok: true, mode: r.chain.mode, events: r.chain.eventCount, chainHead: r.chain.chainHead, sessionComplete: r.chain.completeness.complete, gaps: r.chain.completeness.gaps.map((g) => g.gap), unlisted: r.unlisted };
  } catch (e) {
    expected = { ok: false, code: e.code, line: e.line ?? null };
  }
  packages.push({ name, path: `packages/${name}`, fromCase, trustedKey: "keys/test-seal-key.pub", expect: expected, note });
}
const rustSeal = { session: RUST_SESSION, goal: "Save a note", agent: "kelvin-cli/0.2.0", platform: "android" };
const swiftSeal = { session: SWIFT_SESSION, goal: "Abrir configurações / salvar nota", agent: "kelvin-vector", platform: "ios", withoutReport: true };
addPackage("sealed-rust-serde", "valid-rust-serde", rustSeal, null, "Sealed like `kelvin run` (report.json, Rust manifest). kelvin-node refuses it today (D1, latency_ms 881.2).");
addPackage("sealed-swift-foundation", "valid-swift-foundation", swiftSeal, null, "Sealed like the Swift Node (no report.json). kelvin-cli hands it to kelvin-node by design.");
addPackage("sealed-rfc8785", "valid-rfc8785", rustSeal, null, "rfc8785 mode. Valid for this spec; every verifier shipped before it refuses (fail closed).");
addPackage("sealed-rust-serde-portable", "valid-rust-serde-portable", rustSeal, null, "Portable numbers: every shipped verifier accepts it.");
addPackage("sealed-truncated-resealed", "valid-truncated-incomplete", rustSeal, null, "Transcript truncated before sealing, anchors consistent: integrity holds, sessionComplete false.");
addPackage("tampered-transcript-after-seal", "valid-rust-serde", rustSeal, (d) => {
  const p = join(d, "transcript.jsonl");
  writeFileSync(p, readFileSync(p, "utf8").replace('"label":"Save"', '"label":"Sava"'));
}, "One transcript byte changed after sealing (same length).");
addPackage("tampered-manifest-after-seal", "valid-rust-serde", rustSeal, (d) => {
  const p = join(d, "capsule.json");
  writeFileSync(p, readFileSync(p, "utf8").replace('"goal": "Save a note"', '"goal": "Save a nota"'));
}, "capsule.json edited after signing.");
addPackage("untrusted-key", "valid-rust-serde", { ...rustSeal, key: otherKey }, null, "Validly signed by other-test-seal-key, which the verifier does not trust.");
addPackage("anchor-mismatch", "valid-rust-serde", { ...rustSeal, anchors: { head: "cd".repeat(32), count: 17 } }, null, "Signed manifest anchors a different chain head.");

writeFileSync(out("packages", "cases.json"), JSON.stringify({ generatedBy: "generate.mjs", trustedKey: "keys/test-seal-key.pub", packages }, null, 2) + "\n");
// ---------------------------------------------------------------------------
// Local transcript line <-> cloud ESVPEvent (README section 8).

const ATTEMPT = "att_07tv0w2x4y6z8a0b2c4d6e8f0g"; // contracts-fixtures-v1/esvp-event.json
const STARTED_AT = "2026-12-11T00:00:00Z";
export function localIdToEventId(id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return null;
  return "evt_" + id.replaceAll("-", "");
}
export function eventIdToLocalId(eventId) {
  const m = /^evt_([0-9a-f]{32})$/.exec(eventId);
  if (!m) return null;
  const h = m[1];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const occurredAt = (t) => new Date(Date.parse(STARTED_AT) + t).toISOString();
const mapping = lines(baseText).slice(0, 4).map((line) => {
  const v = JSON.parse(line);
  return {
    local: line,
    context: { executionAttemptId: ATTEMPT, sessionStartedAt: STARTED_AT },
    cloud: { schemaVersion: 1, eventId: localIdToEventId(v.id), executionAttemptId: ATTEMPT, sequence: v.sequence,
      previousHash: v.previousHash, type: v.type, payloadHash: v.payloadHash, occurredAt: occurredAt(v.t) },
    segmentPayloadSha256: v.payloadHash,
  };
});
const idCases = [
  { local: eventId("mapping", 0), eventId: localIdToEventId(eventId("mapping", 0)), roundTrips: true },
  { local: null, eventId: "evt_06rs9t1v3w5x7y9z1a3b5c7d9e", roundTrips: false, note: "cloud-minted id (contracts-fixtures-v1/esvp-event.json): no local form" },
  { local: null, eventId: "evt_0_3F2504E0-4F89-41D3-9A0C-0305E82C3301", roundTrips: false, valid: false, note: "EvidenceSpool default makeEventId (\"evt_<seq>_<UUID>\"): uppercase and '-' fail the cloud id body ^[0-9a-z]{8,64}$" },
];
mkdirSync(out("mapping"), { recursive: true });
writeFileSync(out("mapping", "cases.json"), JSON.stringify({ rule: "README.md section 8", events: mapping, ids: idCases }, null, 2) + "\n");

rmSync(scratch, { recursive: true, force: true });
console.log(`transcripts: ${cases.length}, packages: ${packages.length}`);
