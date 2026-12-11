import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

import { startServer, stopServer } from "../esvp-server-reference/server.js";
import * as v1 from "../runtime/reference/v1.js";

const vectors = resolve(import.meta.dirname, "../protocols/esvp/v1/vectors");
const TOKEN = "test-token";
let rootDir;
let srv;

async function api(method, path, body, headers = {}) {
  const init = { method, headers: { authorization: `Bearer ${TOKEN}`, ...headers } };
  if (body !== undefined) {
    if (Buffer.isBuffer(body) || typeof body === "string") {
      init.body = body;
      init.headers["content-type"] ??= "application/x-ndjson";
    } else {
      init.body = JSON.stringify(body);
      init.headers["content-type"] = "application/json";
    }
  }
  const res = await fetch(`${srv.url}${path}`, init);
  const type = res.headers.get("content-type") || "";
  const payload = type.includes("json") && !type.includes("ndjson") ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body: payload };
}

before(async () => {
  rootDir = mkdtempSync(join(tmpdir(), "esvp-server-"));
  srv = await startServer({ host: "127.0.0.1", port: 0, rootDir, apiToken: TOKEN });
});

after(async () => {
  await stopServer(srv.server, srv.manager);
  rmSync(rootDir, { recursive: true, force: true });
});

test("a session is written as an ESVP v1 rfc8785 transcript whose chain verifies", async () => {
  const created = await api("POST", "/sessions", { executor: "fake", sessionId: "sess-v1-a" });
  assert.equal(created.status, 201);
  assert.equal(created.body.session.transcript_version, "v1");
  const run = await api("POST", "/sessions/sess-v1-a/actions", {
    actions: [
      { name: "launch", args: { appId: "com.entropy.demo" } },
      { name: "tap", args: { selector: "#search_input" } },
      { name: "type", args: { text: "esvp" } },
      { name: "screenshot" },
    ],
    checkpointAfterEach: true,
    finish: true,
  });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  assert.equal(run.body.failed, false);

  const jsonl = await api("GET", "/sessions/sess-v1-a/transcript?format=jsonl");
  assert.equal(jsonl.status, 200);
  const r = v1.verifyTranscriptBytes(jsonl.body, { expecting: { sessionId: "sess-v1-a", status: "ok" } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.mode, "rfc8785");
  assert.equal(r.completeness.complete, true);
  // The served bytes are the stored bytes.
  assert.deepEqual(jsonl.body, readFileSync(join(rootDir, "runs/sess-v1-a/transcript.jsonl")));

  const json = await api("GET", "/sessions/sess-v1-a/transcript");
  assert.equal(json.body.transcript_version, "v1");
  assert.equal(json.body.events.length, r.events);
  assert.ok(json.body.events.every((e) => !("payloadHash" in e)), "the JSON view lists payloads");
  assert.equal(new Set(json.body.event_ids).size, r.events);

  const verification = await api("GET", "/sessions/sess-v1-a/verification");
  assert.equal(verification.status, 200);
  assert.equal(verification.body.ok, true, JSON.stringify(verification.body));
  assert.equal(verification.body.transcript.chainHead, r.chainHead);
  assert.ok(verification.body.artifacts.checked > 0);
  assert.equal(verification.body.artifacts.ok, true);
});

test("ids stay stable when the transcript is rewritten, and a restart restores and verifies it", async () => {
  await api("POST", "/sessions", { executor: "fake", sessionId: "sess-v1-b" });
  await api("POST", "/sessions/sess-v1-b/actions", { actions: [{ name: "launch", args: { appId: "com.entropy.demo" } }], finish: true });
  const before = (await api("GET", "/sessions/sess-v1-b/transcript")).body.event_ids;
  // Attaching a trace after the finish inserts an event before session_finished.
  const trace = await api("POST", "/sessions/sess-v1-b/network/trace", { trace_kind: "http_trace", payload: { ok: true } });
  assert.equal(trace.status, 201);
  const afterIds = (await api("GET", "/sessions/sess-v1-b/transcript")).body.event_ids;
  assert.deepEqual(afterIds.slice(0, before.length - 1), before.slice(0, -1));
  assert.equal(afterIds.at(-1), before.at(-1));
  const bytes = (await api("GET", "/sessions/sess-v1-b/transcript?format=jsonl")).body;
  assert.equal(v1.verifyTranscriptBytes(bytes).ok, true);

  const second = await startServer({ host: "127.0.0.1", port: 0, rootDir, apiToken: TOKEN });
  try {
    const restored = second.manager.getSession("sess-v1-b");
    assert.equal(restored.transcript_version, "v1");
    const check = await second.manager.verifySession("sess-v1-b");
    assert.equal(check.ok, true, JSON.stringify(check));
    // Re-encoding the restored session reproduces the stored bytes (same ids, same payloads).
    const session = second.manager.sessions.get("sess-v1-b");
    const again = v1.encodeTranscriptV1(session.transcript, (e) => session.eventIds.get(e));
    assert.equal(again.text, bytes.toString("utf8"));
  } finally {
    await stopServer(second.server, second.manager);
  }
});

test("transcript_version v0 keeps writing unchained v0 lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "esvp-server-v0-"));
  const v0 = await startServer({ host: "127.0.0.1", port: 0, rootDir: dir, transcriptVersion: "v0" });
  try {
    await v0.manager.createSession({ executor: "fake", sessionId: "legacy" });
    await v0.manager.runActions("legacy", [{ name: "launch", args: { appId: "com.entropy.demo" } }], { finish: true });
    const bytes = readFileSync(join(dir, "runs/legacy/transcript.jsonl"));
    const r = v1.verifyTranscriptBytes(bytes);
    assert.equal(r.version, "v0");
    assert.equal(r.ok, true);
  } finally {
    await stopServer(v0.server, v0.manager);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /transcripts stores a Kelvin v1 transcript byte for byte; POST /verify/transcript judges one", async () => {
  const bytes = readFileSync(join(vectors, "transcripts/valid-rust-serde/transcript.jsonl"));
  const imported = await api("POST", "/transcripts", bytes);
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.verification.mode, "legacy");
  const id = imported.body.session.id;
  assert.equal(imported.body.session.imported, true);
  assert.equal(imported.body.session.status, "finished");
  const served = await api("GET", `/sessions/${encodeURIComponent(id)}/transcript?format=jsonl`);
  assert.deepEqual(served.body, bytes);
  const verification = await api("GET", `/sessions/${encodeURIComponent(id)}/verification`);
  assert.equal(verification.body.transcript.ok, true);
  assert.equal(verification.body.transcript.chainHead, "0958c2b03108c9b4ce30e09bc85fbab8d385513bb366baa5649a8acbc7a77b40");
  // Imported transcripts are immutable.
  const trace = await api("POST", `/sessions/${encodeURIComponent(id)}/network/trace`, { payload: "x" });
  assert.equal(trace.status, 400);
  assert.deepEqual(readFileSync(join(rootDir, "runs", id, "transcript.jsonl")), bytes);
  // Same session id again is refused.
  const again = await api("POST", `/transcripts?session_id=${encodeURIComponent(id)}`, bytes);
  assert.equal(again.status, 400);

  const json = await api("POST", "/transcripts", { transcript: readFileSync(join(vectors, "transcripts/valid-rfc8785/transcript.jsonl"), "utf8"), session_id: "imported-jcs" });
  assert.equal(json.status, 201, JSON.stringify(json.body));
  assert.equal(json.body.session.id, "imported-jcs");

  const tampered = await api("POST", "/transcripts", readFileSync(join(vectors, "transcripts/invalid-payload-tampered/transcript.jsonl")));
  assert.equal(tampered.status, 422);
  assert.equal(tampered.body.verification.error.code, "payload_hash_mismatch");

  const ok = await api("POST", "/verify/transcript?session_id=kelvin-vector-swift-0001&status=ok", readFileSync(join(vectors, "transcripts/valid-swift-foundation/transcript.jsonl")));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.completeness.complete, true);
  const other = await api("POST", "/verify/transcript?session_id=someone-else&status=ok", readFileSync(join(vectors, "transcripts/valid-swift-foundation/transcript.jsonl")));
  assert.deepEqual(other.body.completeness.gaps.map((g) => g.gap), ["session_id_mismatch"]);
  const head = await api("POST", "/verify/transcript", readFileSync(join(vectors, "transcripts/invalid-duplicate-key-verdict/transcript.jsonl")));
  assert.equal(head.status, 422);
  assert.equal(head.body.error.code, "duplicate_key");
  const traversal = await api("POST", "/transcripts?session_id=..%2Fescape", bytes);
  assert.equal(traversal.status, 400);
});

test("the index advertises the protocol and the new endpoints", async () => {
  const res = await fetch(`${srv.url}/`);
  const body = await res.json();
  assert.equal(body.protocol.name, "Entropy Session Virtualization Protocol");
  assert.deepEqual(body.protocol.transcript_versions, ["v0", "v1"]);
  for (const e of ["GET /sessions/:id/verification", "POST /transcripts", "POST /verify/transcript"]) assert.ok(body.endpoints.includes(e), e);
});

test("POST /verify/capsule verifies an uploaded Kelvin package without storing it", async () => {
  const { readdirSync } = await import("node:fs");
  const dir = join(vectors, "packages/sealed-rust-serde");
  const files = Object.fromEntries(readdirSync(dir).map((n) => [n, readFileSync(join(dir, n)).toString("base64")]));
  const pub = readFileSync(join(vectors, "keys/test-seal-key.pub"), "utf8").trim();
  const ok = await api("POST", "/verify/capsule", { files, trusted_keys: [pub] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.seal.status, "trusted");
  assert.equal(ok.body.chain.head, "0958c2b03108c9b4ce30e09bc85fbab8d385513bb366baa5649a8acbc7a77b40");
  const untrusted = await api("POST", "/verify/capsule", { files });
  assert.equal(untrusted.status, 422);
  assert.equal(untrusted.body.error.code, "untrusted_key");
  const own = await api("POST", "/verify/capsule", { files, allow_untrusted: true });
  assert.equal(own.status, 200);
  assert.equal(own.body.seal.trusted, false);
  const tampered = { ...files, "transcript.jsonl": Buffer.from(readFileSync(join(dir, "transcript.jsonl"), "utf8").replace('"label":"Save"', '"label":"Sava"')).toString("base64") };
  const bad = await api("POST", "/verify/capsule", { files: tampered, trusted_keys: [pub] });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, "artifact_mismatch");
  const escape = await api("POST", "/verify/capsule", { files: { "../x": "AA==" } });
  assert.equal(escape.status, 400);
});

// ---------------------------------------------------------------------------
// GET /sessions/:id/verification checks the transcript against the anchor the server kept.

async function finishedFakeSession(id) {
  await api("POST", "/sessions", { executor: "fake", sessionId: id });
  const run = await api("POST", `/sessions/${id}/actions`, {
    actions: [
      { name: "launch", args: { appId: "com.entropy.demo" } },
      { name: "tap", args: { selector: "#search_input" } },
      { name: "type", args: { text: "real" } },
      { name: "screenshot" },
    ],
    finish: true,
  });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const path = join(rootDir, "runs", id, "transcript.jsonl");
  const ok = await api("GET", `/sessions/${id}/verification`);
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body));
  assert.equal(ok.body.anchor.ok, true);
  return path;
}

const relink = (lines) => {
  let previous = v1.GENESIS_HASH;
  lines.forEach((line, i) => {
    line.sequence = i;
    line.previousHash = previous;
    previous = line.payloadHash;
  });
  return `${lines.map((l) => v1.canonicalize(l)).join("\n")}\n`;
};

test("verification: a payload rewritten and re-hashed with the same ids is caught by the anchor", async () => {
  const path = await finishedFakeSession("anchor-rewrite");
  const { events, ids } = v1.decodeTranscript(readFileSync(path, "utf8"));
  events.find((e) => e.type === "action" && e.name === "type").args.text = "FORGED";
  writeFileSync(path, v1.encodeTranscriptV1(events, (_e, i) => ids[i]).text);
  const v = await api("GET", "/sessions/anchor-rewrite/verification");
  assert.equal(v.status, 200);
  assert.equal(v.body.ok, false);
  // The re-hashed chain is internally valid and its head (the last payloadHash) unchanged:
  // only the digest the server kept of the bytes it wrote tells the forgery apart.
  assert.equal(v.body.transcript.chain.verified, true);
  assert.deepEqual(v.body.anchor.errors.map((e) => e.code), ["transcript_digest_mismatch"]);
});

test("verification: a deleted or reordered line is caught although no payloadHash changed", async () => {
  const path = await finishedFakeSession("anchor-delete");
  const lines = readFileSync(path, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  lines.splice(lines.findIndex((l) => l.type === "action" && l.name === "tap"), 1);
  writeFileSync(path, relink(lines));
  const deleted = await api("GET", "/sessions/anchor-delete/verification");
  assert.equal(deleted.body.ok, false);
  assert.equal(deleted.body.transcript.error.code, "event_count_mismatch");
  assert.ok(deleted.body.anchor.errors.some((e) => e.code === "transcript_digest_mismatch"));

  const path2 = await finishedFakeSession("anchor-reorder");
  const lines2 = readFileSync(path2, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  const tap = lines2.findIndex((l) => l.type === "action" && l.name === "tap");
  const type = lines2.findIndex((l) => l.type === "action" && l.name === "type");
  [lines2[tap], lines2[type]] = [lines2[type], lines2[tap]];
  writeFileSync(path2, relink(lines2));
  const reordered = await api("GET", "/sessions/anchor-reorder/verification");
  assert.equal(reordered.body.transcript.chain.verified, true, "the chain alone cannot see a reorder (README 5.1)");
  assert.equal(reordered.body.ok, false);
  assert.deepEqual(reordered.body.anchor.errors.map((e) => e.code), ["transcript_digest_mismatch"]);
});

test("verification: a v1 session rewritten as v0 is a downgrade, also after a restart", async () => {
  const path = await finishedFakeSession("anchor-downgrade");
  const { events } = v1.decodeTranscript(readFileSync(path, "utf8"));
  events.find((e) => e.type === "action" && e.name === "type").args.text = "FORGED";
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const v = await api("GET", "/sessions/anchor-downgrade/verification");
  assert.equal(v.body.transcript.version, "v0");
  assert.equal(v.body.ok, false);
  assert.ok(v.body.anchor.errors.some((e) => e.code === "version_mismatch"));

  const second = await startServer({ host: "127.0.0.1", port: 0, rootDir, apiToken: TOKEN });
  try {
    assert.equal(second.manager.getSession("anchor-downgrade").transcript_version, "v1", "the version the server wrote, not the file's");
    const after = await second.manager.verifySession("anchor-downgrade");
    assert.equal(after.ok, false);
    assert.ok(after.anchor.errors.some((e) => e.code === "version_mismatch"));
  } finally {
    await stopServer(second.server, second.manager);
  }
});

test("verification: a truncated tail fails (anchor and completeness); a session without anchor is not ok", async () => {
  const path = await finishedFakeSession("anchor-truncated");
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  writeFileSync(path, `${lines.slice(0, -1).join("\n")}\n`);
  const v = await api("GET", "/sessions/anchor-truncated/verification");
  assert.equal(v.body.ok, false);
  assert.equal(v.body.anchor.ok, false);

  // A run written before anchors existed (session.json without "anchor"): reported, not ok.
  await finishedFakeSession("anchor-missing");
  const manifestPath = join(rootDir, "runs/anchor-missing/session.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  delete manifest.anchor;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const second = await startServer({ host: "127.0.0.1", port: 0, rootDir, apiToken: TOKEN });
  try {
    const r = await second.manager.verifySession("anchor-missing");
    assert.equal(r.transcript.ok, true);
    assert.equal(r.anchor.checked, false);
    assert.equal(r.ok, false);
    assert.deepEqual(r.anchor.errors.map((e) => e.code), ["anchor_missing"]);
    // An intact session restored with its anchor verifies.
    assert.equal((await second.manager.verifySession("anchor-reorder")).ok, false);
    assert.equal((await second.manager.verifySession("sess-v1-a")).ok, true);
  } finally {
    await stopServer(second.server, second.manager);
  }
});

test("verification: a running session verifies while unterminated; a finished one must be terminated", async () => {
  await api("POST", "/sessions", { executor: "fake", sessionId: "anchor-running" });
  await api("POST", "/sessions/anchor-running/actions", { actions: [{ name: "launch", args: { appId: "com.entropy.demo" } }] });
  const running = await api("GET", "/sessions/anchor-running/verification");
  assert.equal(running.body.status, "running");
  assert.equal(running.body.ok, true, JSON.stringify(running.body));
  assert.deepEqual(running.body.transcript.completeness.gaps.map((g) => g.gap), ["not_terminated"]);
});

test("POST /verify/transcript: another session, another verdict or an unterminated session is refused", async () => {
  const sid = "mine";
  const t = (finish) => v1.encodeTranscriptV1([
    { t: 0, type: "session_started", session_id: "other-session", target: "android" },
    { t: 1, type: "action", name: "tap", args: { x: 1, y: 2 } },
    ...(finish ? [{ t: 2, type: "session_finished", status: "failed" }] : []),
  ]).text;
  const other = await api("POST", `/verify/transcript?session_id=${sid}&status=ok`, t(true));
  assert.equal(other.status, 422);
  assert.equal(other.body.ok, false);
  assert.deepEqual(other.body.completeness.gaps.map((g) => g.gap), ["session_id_mismatch", "status_mismatch"]);
  assert.equal(other.body.error.code, "incomplete_session");
  const json = await api("POST", "/verify/transcript", { transcript: t(true), session_id: sid, status: "ok" });
  assert.equal(json.status, 422);
  const open = await api("POST", "/verify/transcript?status=ok", t(false));
  assert.equal(open.status, 422);
  assert.deepEqual(open.body.completeness.gaps.map((g) => g.gap), ["not_terminated"]);
  const bare = await api("POST", "/verify/transcript", t(false));
  assert.equal(bare.status, 422, "without expectations the session must still be complete");
  const matching = await api("POST", "/verify/transcript?session_id=other-session&status=failed", t(true));
  assert.equal(matching.status, 200, JSON.stringify(matching.body));
  // v0 transcripts obey the same expectations.
  const v0 = `${[
    { t: 0, type: "session_started", session_id: "v0-session", target: "android" },
    { t: 1, type: "session_finished", status: "ok" },
  ].map((e) => JSON.stringify(e)).join("\n")}\n`;
  assert.equal((await api("POST", "/verify/transcript?session_id=v0-session&status=ok", v0)).status, 200);
  const v0other = await api("POST", "/verify/transcript?session_id=mine&status=failed", v0);
  assert.equal(v0other.status, 422);
  assert.deepEqual(v0other.body.completeness.gaps.map((g) => g.gap), ["session_id_mismatch", "status_mismatch"]);
});

test("verification: an attached capsule must be trusted and pass its profile, not just be intact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "esvp-server-capsule-"));
  const trusted = await startServer({ host: "127.0.0.1", port: 0, rootDir: dir, trustedKeyFiles: [join(vectors, "keys/test-seal-key.pub")] });
  try {
    const attach = async (name, vector) => {
      const capsule = readFileSync(join(vectors, "packages", vector, "capsule.json"));
      const text = v1.encodeTranscriptV1([
        { t: 0, type: "session_started", session_id: name, target: "android" },
        { t: 1, type: "artifact", kind: "kelvin_capsule", path: "pkg/capsule.json", sha256: v1.sha256Hex(capsule), bytes: capsule.length },
        { t: 2, type: "session_finished", status: "ok" },
      ]).text;
      await trusted.manager.importTranscript(Buffer.from(text));
      cpSync(join(vectors, "packages", vector), join(dir, "runs", name, "pkg"), { recursive: true });
      return trusted.manager.verifySession(name);
    };
    const good = await attach("cap-good", "sealed-rust-serde");
    assert.equal(good.ok, true, JSON.stringify(good.problems));
    assert.equal(good.capsules[0].seal.trusted, true);

    const foreign = await attach("cap-untrusted", "untrusted-key");
    assert.equal(foreign.capsules[0].integrity, true);
    assert.equal(foreign.capsules[0].seal.trusted, false);
    assert.equal(foreign.ok, false);
    assert.ok(foreign.problems.some((p) => /not trusted/.test(p)), JSON.stringify(foreign.problems));

    const truncated = await attach("cap-truncated", "sealed-truncated-resealed");
    assert.equal(truncated.capsules[0].integrity, true);
    assert.equal(truncated.capsules[0].profile.ok, false);
    assert.equal(truncated.ok, false);
    assert.ok(truncated.problems.some((p) => /profile/.test(p)), JSON.stringify(truncated.problems));
  } finally {
    await stopServer(trusted.server, trusted.manager);
    rmSync(dir, { recursive: true, force: true });
  }
});
