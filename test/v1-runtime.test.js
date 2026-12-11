import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { validateSchema } from "../runtime/reference/schema-lite.js";
import * as v1 from "../runtime/reference/v1.js";

const root = resolve(import.meta.dirname, "..");
const vectors = join(root, "protocols/esvp/v1/vectors");
const load = (p) => JSON.parse(readFileSync(join(vectors, p), "utf8"));
const testKeyPub = readFileSync(join(vectors, "keys/test-seal-key.pub"), "utf8").trim();
const otherKeyPub = readFileSync(join(vectors, "keys/other-test-seal-key.pub"), "utf8").trim();

test("every transcript vector: the runtime agrees with the normative expectation", () => {
  for (const c of load("transcripts/cases.json").cases) {
    const r = v1.verifyTranscriptBytes(readFileSync(join(vectors, c.path)), { expecting: { sessionId: c.expectedSessionId, status: "ok" } });
    if (c.name === "invalid-unchained-v0") {
      // No chain member anywhere: a v0 transcript. It is judged by the v0 rules and is never
      // reported as a verified chain.
      assert.equal(r.version, "v0", c.name);
      assert.equal(r.chain?.verified ?? false, false, c.name);
      continue;
    }
    assert.equal(r.version, "v1", c.name);
    if (c.expect.ok) {
      // expect.ok is chain integrity. With expectations stated, completeness is part of ok:
      // an intact but incomplete session (truncated tail) verifies its chain and still fails.
      assert.equal(r.chain.verified, true, `${c.name}: ${JSON.stringify(r.error ?? r.schemaErrors)}`);
      assert.equal(r.ok, c.expect.sessionComplete, `${c.name}: ${JSON.stringify(r.error ?? r.schemaErrors)}`);
      if (!c.expect.sessionComplete) assert.equal(r.error.code, "incomplete_session", c.name);
      assert.equal(r.mode, c.expect.mode, c.name);
      assert.equal(r.events, c.expect.events, c.name);
      assert.equal(r.chainHead, c.expect.chainHead, c.name);
      assert.equal(r.completeness.complete, c.expect.sessionComplete, c.name);
      assert.deepEqual(r.completeness.gaps.map((g) => g.gap), c.expect.gaps, c.name);
    } else {
      assert.equal(r.ok, false, c.name);
      assert.equal(r.error.code, c.expect.code, c.name);
      assert.equal(r.error.line, c.expect.line, c.name);
    }
  }
});

test("every package vector: seal, digests, chain and anchors", () => {
  for (const p of load("packages/cases.json").packages) {
    const r = v1.verifyCapsuleDir(join(vectors, p.path), { trustedKeys: [testKeyPub] });
    if (!p.expect.ok) {
      assert.equal(r.ok, false, p.name);
      assert.equal(r.error.code, p.expect.code, p.name);
      continue;
    }
    assert.equal(r.integrity, true, `${p.name}: ${JSON.stringify(r.error ?? r.schemaErrors)}`);
    assert.equal(r.seal.status, "trusted", p.name);
    assert.equal(r.chain.mode, p.expect.mode, p.name);
    assert.equal(r.chain.head, p.expect.chainHead, p.name);
    assert.equal(r.chain.eventCount, p.expect.events, p.name);
    assert.equal(r.completeness.complete, p.expect.sessionComplete, p.name);
    // The kelvin-cli profile (report.json) requires a complete session (README 7.3, D11).
    assert.equal(r.ok, p.expect.sessionComplete, p.name);
  }
});

test("trust never comes from the package", () => {
  const dir = join(vectors, "packages/untrusted-key");
  const refused = v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub] });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "untrusted_key");
  const own = v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub], allowUntrusted: true });
  assert.equal(own.ok, false, "a package checked against its own key is never ok");
  assert.equal(own.integrity, true);
  assert.equal(own.seal.status, "untrusted");
  assert.equal(own.seal.publicKey, otherKeyPub);
  const named = v1.verifyCapsuleDir(dir, { trustedKeys: [otherKeyPub] });
  assert.equal(named.ok, true);
});

test("the rfc8785 writer reproduces vectors/transcripts/valid-rfc8785 byte for byte", () => {
  const text = readFileSync(join(vectors, "transcripts/valid-rfc8785/transcript.jsonl"), "utf8");
  const { events, ids } = v1.decodeTranscript(text);
  const out = v1.encodeTranscriptV1(events, (_e, i) => ids[i]);
  assert.equal(out.text, text);
  assert.equal(out.chainHead, "0958c2b03108c9b4ce30e09bc85fbab8d385513bb366baa5649a8acbc7a77b40");
  // Same payloads as the legacy serde transcript: same chain head (README 9).
  const serde = v1.verifyTranscriptBytes(readFileSync(join(vectors, "transcripts/valid-rust-serde/transcript.jsonl")));
  assert.equal(serde.chainHead, out.chainHead);
});

test("rfc8785 canonicalization matches every canonical-json vector", () => {
  for (const c of load("canonical-json/cases.json").cases) {
    if (!c.rfc8785.ok) continue;
    assert.equal(v1.esvp.jcs(v1.esvp.parseJson(c.input)), c.rfc8785.output, c.id);
  }
});

test("the writer sanitizes what JCS cannot hold and the result verifies", () => {
  const events = [
    { t: 0, type: "session_started", session_id: "s-1", target: "android_fake", meta: { bom: "﻿text", nan: Number.NaN, big: 2 ** 60, negZero: -0, gone: undefined, list: [undefined, 1.5], lone: "a\uD800b" } },
    { t: 5, type: "session_finished", status: "ok" },
  ];
  const out = v1.encodeTranscriptV1(events);
  const r = v1.verifyTranscriptBytes(Buffer.from(out.text), { expecting: { sessionId: "s-1", status: "ok" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.mode, "rfc8785");
  assert.equal(r.completeness.complete, true);
  const meta = JSON.parse(out.text.split("\n")[0]).meta;
  assert.deepEqual(meta, { big: "1152921504606846976", bom: "text", list: [null, 1.5], lone: "a�b", nan: null, negZero: 0 });
  assert.throws(() => v1.encodeTranscriptV1([{ t: 0, type: "x", id: "clash" }]), /chain member/);
  assert.throws(() => v1.encodeTranscriptV1([{ t: -1, type: "x" }]), /integer t/);
});

test("tampering with a written transcript is detected", () => {
  const out = v1.encodeTranscriptV1([
    { t: 0, type: "session_started", session_id: "s-2", target: "android_fake" },
    { t: 1, type: "action", name: "tap", args: { x: 10, y: 20 } },
    { t: 2, type: "session_finished", status: "ok" },
  ]);
  const tampered = out.text.replace('"x":10', '"x":11');
  assert.equal(v1.verifyTranscriptBytes(Buffer.from(tampered)).error.code, "payload_hash_mismatch");
  assert.equal(v1.verifyTranscriptBytes(Buffer.from(out.text.replace("{\"args\"", "{ \"args\""))).error.code, "non_canonical_line");
  const lines = out.text.trimEnd().split("\n");
  const dropped = `${[lines[0], lines[2]].join("\n")}\n`;
  assert.equal(v1.verifyTranscriptBytes(Buffer.from(dropped)).error.code, "sequence_not_dense");
});

test("v0 transcripts still validate with the v0 rules", () => {
  const dir = join(root, "protocols/esvp/v0/examples");
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
    const r = v1.verifyTranscriptBytes(readFileSync(join(dir, name)));
    assert.equal(r.version, "v0", name);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r.error)}`);
  }
  assert.equal(v1.detectTranscriptVersion('{"t":0,"type":"session_started"}\n'), "v0");
  assert.equal(v1.detectTranscriptVersion(readFileSync(join(vectors, "transcripts/valid-swift-foundation/transcript.jsonl"))), "v1");
});

test("schema: every line of every valid vector satisfies protocols/esvp/v1/schema.json", () => {
  for (const c of load("transcripts/cases.json").cases.filter((c) => c.expect.ok)) {
    assert.deepEqual(v1.schemaErrorsV1(readFileSync(join(vectors, c.path))), [], c.name);
  }
  const schema = v1.loadV1Schema();
  for (const p of load("packages/cases.json").packages.filter((p) => p.expect.ok)) {
    const manifest = JSON.parse(readFileSync(join(vectors, p.path, "capsule.json"), "utf8"));
    assert.deepEqual(validateSchema({ $ref: "#/$defs/capsuleManifest" }, manifest, schema), [], p.name);
    const sig = JSON.parse(readFileSync(join(vectors, p.path, "capsule.sig"), "utf8"));
    assert.deepEqual(validateSchema({ $ref: "#/$defs/capsuleSignature" }, sig, schema), [], p.name);
  }
  // And it does reject: a known event without its required members.
  const bad = v1.encodeTranscriptV1([{ t: 0, type: "artifact", kind: "screenshot" }]).text;
  const errors = v1.schemaErrorsV1(Buffer.from(bad));
  assert.ok(errors.some((e) => /path/.test(e.message)), JSON.stringify(errors));
});

test("payload validation for writers: open vocabulary, closed structure", () => {
  v1.assertValidPayloadsV1([
    { t: 0, type: "session_started", session_id: "s", target: "android_device" },
    { t: 1, type: "action", name: "drag", args: { from: [1, 2], to: [3, 4] } },
    { t: 2, type: "artifact", kind: "kelvin_capsule", path: "kelvin/capsule.json", sha256: "a".repeat(64), bytes: 10 },
    { t: 3, type: "some_future_event", anything: true },
    { t: 4, type: "session_finished", status: "ok" },
  ]);
  assert.throws(() => v1.assertValidPayloadsV1([{ t: 0, type: "action", name: "tap", args: {} }]), /session_started/);
  assert.throws(
    () => v1.assertValidPayloadsV1([{ t: 0, type: "session_started", session_id: "s", target: "x" }, { t: 1, type: "session_finished", status: "ok" }, { t: 2, type: "action", name: "tap", args: {} }]),
    /último/
  );
  assert.throws(() => v1.assertValidPayloadsV1([{ t: 0, type: "session_started", session_id: "s", target: "x" }, { t: 1, type: "session_finished", status: "maybe" }]), /status/);
});

test("legacy-unchained capsules (README 7.4) verify on the manifest digest alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "esvp-legacy-"));
  try {
    const transcript = '{"t":0,"type":"session_started","session_id":"legacy-1","target":"ios_simulator"}\n{"t":1,"type":"checkpoint","label":"home"}\n{"t":2,"type":"session_finished","status":"ok"}\n';
    writeFileSync(join(dir, "transcript.jsonl"), transcript);
    const sha = (b) => v1.sha256Hex(Buffer.from(b));
    const manifest = Buffer.from(JSON.stringify({
      formatVersion: 1, sessionID: "legacy-1", goal: "g", agent: null, platform: "ios", capsuleID: "c", startedAt: "2026-12-11T00:00:00Z",
      completedAt: "2026-12-11T00:00:01Z", status: "ok", tukaCapabilityVersion: 0, tukaExitCode: 0, tukaFlags: [], sourceVideoSHA256: "",
      transcriptSHA256: sha(transcript), artifacts: [{ kind: "transcript", path: "transcript.jsonl", bytes: transcript.length, sha256: sha(transcript) }], warnings: [],
    }));
    const k = load("keys/test-seal-key.json");
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.seed_base64, "base64")]);
    writeFileSync(join(dir, "capsule.json"), manifest);
    writeFileSync(join(dir, "capsule.sig"), JSON.stringify({ algorithm: "Ed25519", manifest_sha256: sha(manifest), public_key_base64: k.public_key_base64, signature_base64: sign(null, manifest, createPrivateKey({ key: der, format: "der", type: "pkcs8" })).toString("base64"), signed_at: "2026-12-11T00:00:02Z" }));
    const r = v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.chain.mode, "legacy-unchained");
    assert.equal(r.chain.verified, false);
    assert.equal(r.completeness.complete, true);
    // A dropped line breaks the manifest digest.
    writeFileSync(join(dir, "transcript.jsonl"), transcript.split("\n").slice(0, 2).join("\n") + "\n");
    assert.equal(v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub] }).error.code, "artifact_mismatch");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unlisted files are warnings, refused on request", () => {
  const dir = mkdtempSync(join(tmpdir(), "esvp-unlisted-"));
  try {
    cpSync(join(vectors, "packages/sealed-swift-foundation"), dir, { recursive: true });
    writeFileSync(join(dir, "extra.txt"), "added after sealing");
    const r = v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub] });
    assert.equal(r.ok, true);
    assert.deepEqual(r.unlisted, ["extra.txt"]);
    assert.equal(r.warnings.length, 1);
    assert.equal(v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub], refuseUnlisted: true }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema-lite: the keywords the v1 schema uses", () => {
  const s = {
    $defs: { n: { type: "integer", minimum: 0 } },
    type: "object",
    required: ["a"],
    properties: { a: { $ref: "#/$defs/n" }, b: { enum: ["x", "y"] }, c: { type: ["string", "null"], pattern: "^z" }, d: { type: "array", prefixItems: [{ type: "number" }], minItems: 2, maxItems: 2 } },
    dependentRequired: { b: ["c"] },
    if: { properties: { a: { const: 7 } }, required: ["a"] },
    then: { required: ["d"] },
    not: { required: ["forbidden"] },
    additionalProperties: { type: "boolean" },
  };
  assert.deepEqual(validateSchema(s, { a: 1 }), []);
  assert.equal(validateSchema(s, { a: -1 }).length, 1);
  assert.equal(validateSchema(s, { a: 1.5 }).length, 1);
  assert.equal(validateSchema(s, { a: 1, b: "q" }).length, 2); // enum + dependentRequired
  assert.equal(validateSchema(s, { a: 7 }).length, 1); // if/then
  assert.equal(validateSchema(s, { a: 1, forbidden: true }).length, 1); // not
  assert.equal(validateSchema(s, { a: 1, extra: "no" }).length, 1); // additionalProperties
  assert.deepEqual(validateSchema(s, { a: 1, c: null, d: [1, "x"] }), []);
  assert.equal(validateSchema(s, { a: 1, c: "nope", d: ["x"] }).length, 3);
});

/**
 * Copies a sealed package vector, lets `edit(lines, report)` change its transcript lines
 * and report.json, recomputes the legacy payloadHash of the edited last line, the report
 * anchors and every digest, and re-seals with the TEST key: a package `kelvin verify` would
 * judge on its kelvin-cli profile alone.
 */
function resealed(vector, edit) {
  const dir = join(mkdtempSync(join(tmpdir(), "esvp-reseal-")), "pkg");
  cpSync(join(vectors, "packages", vector), dir, { recursive: true });
  const lines = readFileSync(join(dir, "transcript.jsonl"), "utf8").trimEnd().split("\n");
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  edit(lines, report);
  const head = v1.esvp.sha256Hex(v1.esvp.payloadBytes(lines.at(-1)).bytes);
  lines[lines.length - 1] = lines.at(-1).replace(/"payloadHash":"[0-9a-f]{64}"/, `"payloadHash":"${head}"`);
  const text = `${lines.join("\n")}\n`;
  writeFileSync(join(dir, "transcript.jsonl"), text);
  report.transcript_chain_head = head;
  writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2));
  const manifest = JSON.parse(readFileSync(join(dir, "capsule.json"), "utf8"));
  for (const a of manifest.artifacts) {
    const b = readFileSync(join(dir, a.path));
    a.sha256 = v1.sha256Hex(b);
    a.bytes = b.length;
  }
  manifest.transcriptSHA256 = v1.sha256Hex(Buffer.from(text));
  manifest.esvpChainHead = head;
  const mb = Buffer.from(JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, "capsule.json"), mb);
  const k = load("keys/test-seal-key.json");
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.seed_base64, "base64")]);
  writeFileSync(join(dir, "capsule.sig"), JSON.stringify({ algorithm: "Ed25519", manifest_sha256: v1.sha256Hex(mb), public_key_base64: k.public_key_base64, signature_base64: sign(null, mb, createPrivateKey({ key: der, format: "der", type: "pkcs8" })).toString("base64"), signed_at: "2026-12-11T00:00:00Z" }));
  return dir;
}

test("kelvin-cli profile: the terminal event's answer must equal the report's, as `kelvin verify` requires", () => {
  const original = v1.verifyCapsuleDir(join(vectors, "packages/sealed-rust-serde"), { trustedKeys: [testKeyPub] });
  assert.equal(original.ok, true);
  const cases = [
    // answer removed from the terminal event (agent_steps kept); the report still answers.
    ["answer dropped", (lines) => {
      lines[lines.length - 1] = lines.at(-1).replace(/"answer":"[^"]*",/, "");
    }, /answer differs/],
    // A different answer.
    ["answer changed", (lines) => {
      lines[lines.length - 1] = lines.at(-1).replace(/"answer":"[^"]*"/, '"answer":"forged"');
    }, /answer differs/],
    // Report verdict contradicting the terminal status.
    ["verdict", (_lines, report) => {
      report.passed = false;
    }, /passed/],
  ];
  for (const [name, edit, error] of cases) {
    const dir = resealed("sealed-rust-serde", edit);
    try {
      const r = v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub] });
      assert.equal(r.integrity, true, name);
      assert.equal(r.profile.ok, false, name);
      assert.ok(r.profile.errors.some((e) => error.test(e)), `${name}: ${JSON.stringify(r.profile.errors)}`);
      assert.equal(r.ok, false, name);
    } finally {
      rmSync(resolve(dir, ".."), { recursive: true, force: true });
    }
  }
  // Both sides without an answer (missing = null) still match.
  const dir = resealed("sealed-rust-serde", (lines, report) => {
    lines[lines.length - 1] = lines.at(-1).replace(/"answer":"[^"]*",/, "");
    delete report.answer;
  });
  try {
    const r = v1.verifyCapsuleDir(dir, { trustedKeys: [testKeyPub] });
    assert.equal(r.ok, true, JSON.stringify(r.profile));
  } finally {
    rmSync(resolve(dir, ".."), { recursive: true, force: true });
  }
});

test("verifyTranscriptBytes: stated expectations are part of ok, for v1 and v0", () => {
  const v1text = readFileSync(join(vectors, "transcripts/valid-rfc8785/transcript.jsonl"));
  const sid = v1.decodeTranscript(v1text.toString("utf8")).events[0].session_id;
  assert.equal(v1.verifyTranscriptBytes(v1text, { expecting: { sessionId: sid, status: "ok" } }).ok, true);
  const other = v1.verifyTranscriptBytes(v1text, { expecting: { sessionId: "someone-else", status: "failed" } });
  assert.equal(other.ok, false);
  assert.equal(other.error.code, "incomplete_session");
  assert.deepEqual(other.completeness.gaps.map((g) => g.gap), ["session_id_mismatch", "status_mismatch"]);
  // Without expectations only integrity is judged (unchanged).
  assert.equal(v1.verifyTranscriptBytes(v1text).ok, true);
  // allowUnterminated tolerates only not_terminated.
  const truncated = readFileSync(join(vectors, "transcripts/valid-truncated-incomplete/transcript.jsonl"));
  assert.equal(v1.verifyTranscriptBytes(truncated, { expecting: {} }).ok, false);
  assert.equal(v1.verifyTranscriptBytes(truncated, { expecting: {}, allowUnterminated: true }).ok, true);
  assert.equal(v1.verifyTranscriptBytes(truncated, { expecting: { sessionId: "x" }, allowUnterminated: true }).ok, false);
  // --require-complete without expectations no longer fails a complete session.
  assert.equal(v1.verifyTranscriptBytes(v1text, { requireComplete: true }).ok, true);
  const v0 = Buffer.from('{"t":0,"type":"session_started","session_id":"v0-a","target":"android"}\n{"t":1,"type":"session_finished","status":"ok"}\n');
  assert.equal(v1.verifyTranscriptBytes(v0, { expecting: { sessionId: "v0-a", status: "ok" } }).ok, true);
  assert.equal(v1.verifyTranscriptBytes(v0, { expecting: { sessionId: "v0-b" } }).ok, false);
});
