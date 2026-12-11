import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "runtime/reference/validate-cli.js");
const vectors = join(root, "protocols/esvp/v1/vectors");
const key = join(vectors, "keys/test-seal-key.pub");

function run(...args) {
  try {
    return { exit: 0, out: JSON.parse(execFileSync(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString()) };
  } catch (e) {
    const text = e.stdout?.toString().trim();
    return { exit: e.status, out: text ? JSON.parse(text) : null };
  }
}

test("validates v1 transcripts", () => {
  const ok = run(join(vectors, "transcripts/valid-rust-serde/transcript.jsonl"), "--session-id", "kelvin-android-vector-0001", "--status", "ok");
  assert.equal(ok.out.completeness.complete, true);
  assert.equal(ok.exit, 0);
  assert.equal(ok.out.version, "v1");
  assert.equal(ok.out.chainHead, "0958c2b03108c9b4ce30e09bc85fbab8d385513bb366baa5649a8acbc7a77b40");
  const bad = run(join(vectors, "transcripts/invalid-broken-link/transcript.jsonl"));
  assert.equal(bad.exit, 1);
  assert.equal(bad.out.error.code, "broken_link");
  const truncated = run(join(vectors, "transcripts/valid-truncated-incomplete/transcript.jsonl"), "--require-complete", "--status", "ok");
  assert.equal(truncated.exit, 1);
  assert.equal(truncated.out.error.code, "incomplete_session");
});

test("validates v0 transcripts, and --require-v1 refuses them", () => {
  const v0 = join(root, "protocols/esvp/v0/examples/happy-path.jsonl");
  assert.equal(run(v0).exit, 0);
  const strict = run(v0, "--require-v1");
  assert.equal(strict.exit, 1);
  assert.equal(strict.out.error.code, "not_v1");
});

test("validates Kelvin capsule folders against a trusted key", () => {
  const ok = run(join(vectors, "packages/sealed-rust-serde"), "--trusted-key", key);
  assert.equal(ok.exit, 0, JSON.stringify(ok.out));
  assert.equal(ok.out.kind, "capsule");
  assert.equal(ok.out.seal.status, "trusted");
  assert.equal(ok.out.profile.name, "kelvin-cli");
  const noKey = run(join(vectors, "packages/sealed-rust-serde"));
  assert.equal(noKey.exit, 1);
  assert.equal(noKey.out.error.code, "untrusted_key");
  const own = run(join(vectors, "packages/sealed-rust-serde"), "--allow-untrusted");
  assert.equal(own.exit, 0);
  assert.equal(own.out.seal.trusted, false);
  assert.equal(run(join(vectors, "packages/tampered-transcript-after-seal"), "--trusted-key", key).out.error.code, "artifact_mismatch");
  assert.equal(run(join(vectors, "packages/tampered-transcript-after-seal"), "--allow-untrusted").exit, 1);
  // A folder without a seal is never valid evidence.
  const unsigned = run(join(vectors, "transcripts/valid-rust-serde"));
  assert.equal(unsigned.exit, 1);
  assert.equal(unsigned.out.seal.status, "unsigned");
  assert.equal(unsigned.out.transcript.ok, true);
});

test("usage errors exit 2", () => {
  assert.equal(run().exit, 2);
  assert.equal(run("x", "--bogus").exit, 2);
});

test("--session-id and --status are enforced: another session or verdict exits 1", () => {
  const t = join(vectors, "transcripts/valid-rfc8785/transcript.jsonl");
  const wrong = run(t, "--session-id", "someone-else", "--status", "failed");
  assert.equal(wrong.exit, 1);
  assert.equal(wrong.out.ok, false);
  assert.equal(wrong.out.error.code, "incomplete_session");
  assert.deepEqual(wrong.out.completeness.gaps.map((g) => g.gap), ["session_id_mismatch", "status_mismatch"]);
  const truncated = run(join(vectors, "transcripts/valid-truncated-incomplete/transcript.jsonl"), "--status", "ok");
  assert.equal(truncated.exit, 1);
  assert.deepEqual(truncated.out.completeness.gaps.map((g) => g.gap), ["not_terminated"]);
  assert.equal(run(join(vectors, "transcripts/valid-rust-serde/transcript.jsonl"), "--require-complete").exit, 0);
});
