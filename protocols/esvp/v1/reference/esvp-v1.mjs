// Reference verifier for ESVP v1 (Entropy Session Virtualization Protocol).
//
// Zero dependencies, Node >= 20. This module is the executable form of
// protocols/esvp/v1/README.md and canonical-json.md; where the two disagree the
// documents win and this file is a bug.
//
// It implements:
//   - a strict RFC 8259 parser that keeps every token's raw text (needed by the
//     legacy "lexical strip" rule, see canonical-json.md section 3);
//   - RFC 8785 (JCS) canonicalization for canonicalization tag "rfc8785";
//   - transcript chain verification (both canonicalization modes) and the
//     semantic completeness check;
//   - capsule (capsule.json + capsule.sig) verification with Ed25519.
//
// CLI:
//   node esvp-v1.mjs verify-transcript <transcript.jsonl> [--session-id ID] [--status ok|failed]
//   node esvp-v1.mjs verify-package <dir> --trusted-key <file>
//   node esvp-v1.mjs canonicalize <file.json> [--legacy-strip]
//   node esvp-v1.mjs payload-hash <file.jsonl>     (one hash per line)

import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { readFileSync, lstatSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const GENESIS_HASH = "0".repeat(64);
/** Chain members every v1 line carries; stripped before hashing. */
export const CHAIN_FIELDS = ["schemaVersion", "id", "sequence", "previousHash", "payloadHash"];
/** Extra chain member of the rfc8785 mode; its absence means legacy mode. */
export const CANONICALIZATION_FIELD = "canonicalization";
export const CANONICALIZATION_JCS = "rfc8785";
export const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
export const MAX_LINES = 10_000;
export const MAX_DEPTH = 128;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 64 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class EsvpError extends Error {
  constructor(code, detail = {}) {
    super(`${code}${detail.line !== undefined ? ` at line ${detail.line}` : ""}${detail.message ? `: ${detail.message}` : ""}`);
    this.code = code;
    Object.assign(this, detail);
  }
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// ---------------------------------------------------------------------------
// Strict JSON parser keeping raw token text.
// Node kinds: object {members:[{key, keyRaw, value}]}, array {items}, string {value, raw},
// number {raw}, literal {raw}.

export function parseJson(text) {
  let i = 0;
  const ws = () => {
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const fail = (message) => {
    throw new EsvpError("malformed_json", { message: `${message} at offset ${i}` });
  };
  const parseString = () => {
    const start = i;
    i++; // opening quote
    let value = "";
    while (true) {
      if (i >= text.length) fail("unterminated string");
      const c = text.charCodeAt(i);
      if (c === 0x22) { i++; break; }
      if (c < 0x20) fail("unescaped control character in string");
      if (c === 0x5c) {
        const e = text[i + 1];
        const simple = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e in simple) { value += simple[e]; i += 2; continue; }
        if (e === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad \\u escape");
          value += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
        fail("bad escape");
      }
      value += text[i];
      i++;
    }
    if (!value.isWellFormed()) fail("lone surrogate in string");
    return { kind: "string", value, raw: text.slice(start, i) };
  };
  const parseNumber = () => {
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 4096));
    if (!m || m[0].length === 0) fail("bad number");
    i += m[0].length;
    // I-JSON: a number that is not a finite binary64 is refused in every mode.
    if (!Number.isFinite(Number(m[0]))) throw new EsvpError("non_finite_number", { message: m[0] });
    return { kind: "number", raw: m[0] };
  };
  const parseValue = (depth) => {
    if (depth > MAX_DEPTH) fail("nesting too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const members = [];
      const seen = new Set();
      ws();
      if (text[i] === "}") { i++; return { kind: "object", members }; }
      while (true) {
        ws();
        if (text[i] !== '"') fail("expected key");
        const k = parseString();
        if (seen.has(k.value)) throw new EsvpError("duplicate_key", { message: JSON.stringify(k.value) });
        seen.add(k.value);
        ws();
        if (text[i] !== ":") fail("expected ':'");
        i++;
        const value = parseValue(depth + 1);
        members.push({ key: k.value, keyRaw: k.raw, value });
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; break; }
        fail("expected ',' or '}'");
      }
      return { kind: "object", members };
    }
    if (c === "[") {
      i++;
      const items = [];
      ws();
      if (text[i] === "]") { i++; return { kind: "array", items }; }
      while (true) {
        items.push(parseValue(depth + 1));
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; break; }
        fail("expected ',' or ']'");
      }
      return { kind: "array", items };
    }
    if (c === '"') return parseString();
    if (c === "-" || (c >= "0" && c <= "9")) return parseNumber();
    for (const lit of ["true", "false", "null"]) {
      if (text.startsWith(lit, i)) { i += lit.length; return { kind: "literal", raw: lit }; }
    }
    fail("unexpected character");
  };
  const node = parseValue(0);
  ws();
  if (i !== text.length) fail("trailing characters");
  return node;
}

/** Re-emits the raw tokens with insignificant whitespace removed. */
export function emitRaw(node) {
  switch (node.kind) {
    case "object":
      return "{" + node.members.map((m) => m.keyRaw + ":" + emitRaw(m.value)).join(",") + "}";
    case "array":
      return "[" + node.items.map(emitRaw).join(",") + "]";
    default:
      return node.raw;
  }
}

/** RFC 8785 JSON Canonicalization Scheme. Throws on non-finite numbers. */
export function jcs(node) {
  switch (node.kind) {
    case "object": {
      const sorted = [...node.members].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      return "{" + sorted.map((m) => JSON.stringify(m.key) + ":" + jcs(m.value)).join(",") + "}";
    }
    case "array":
      return "[" + node.items.map(jcs).join(",") + "]";
    case "string":
      return JSON.stringify(node.value);
    case "number": {
      const n = Number(node.raw);
      if (!Number.isFinite(n)) throw new EsvpError("non_finite_number", { message: node.raw });
      return JSON.stringify(n); // ECMAScript Number serialization == RFC 8785 section 3.2.2.3
    }
    default:
      return node.raw;
  }
}

/** Plain JS value of a node (numbers become Number). */
export function toValue(node) {
  switch (node.kind) {
    case "object":
      return Object.fromEntries(node.members.map((m) => [m.key, toValue(m.value)]));
    case "array":
      return node.items.map(toValue);
    case "string":
      return node.value;
    case "number":
      return Number(node.raw);
    default:
      return JSON.parse(node.raw);
  }
}

const member = (obj, key) => obj.members.find((m) => m.key === key);
const withoutMembers = (obj, keys) => ({ kind: "object", members: obj.members.filter((m) => !keys.includes(m.key)) });

/**
 * Canonical payload bytes of one transcript line (canonical-json.md):
 *  - legacy mode (no `canonicalization` member): the line's own tokens with the five chain
 *    members removed and whitespace dropped ("lexical strip");
 *  - rfc8785 mode: JCS of the line object without the six chain members.
 */
export function payloadBytes(lineText) {
  const node = parseJson(lineText);
  if (node.kind !== "object") throw new EsvpError("malformed_line", { message: "not a JSON object" });
  const canon = member(node, CANONICALIZATION_FIELD);
  if (!canon) return { mode: "legacy", node, bytes: Buffer.from(emitRaw(withoutMembers(node, CHAIN_FIELDS)), "utf8") };
  if (canon.value.kind !== "string" || canon.value.value !== CANONICALIZATION_JCS) {
    throw new EsvpError("unsupported_canonicalization", { message: emitRaw(canon.value) });
  }
  const payload = withoutMembers(node, [...CHAIN_FIELDS, CANONICALIZATION_FIELD]);
  return { mode: CANONICALIZATION_JCS, node, bytes: Buffer.from(jcs(payload), "utf8") };
}

// ---------------------------------------------------------------------------
// Transcript verification.

function splitLines(text) {
  // LF separated; one trailing LF is the normal terminator. Empty lines are refused.
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (body.length === 0) return [];
  return body.split("\n");
}

const isIntegerToken = (n, value) => n && n.kind === "number" && /^(0|[1-9][0-9]*)$/.test(n.raw) && Number(n.raw) === value;

/**
 * Verifies the chain carried by the exact transcript bytes.
 * @param {Uint8Array} bytes
 * @param {{expectedChainHead?: string, expectedEventCount?: number,
 *          expecting?: {sessionId?: string, status?: string}}} options
 * @returns {{mode, eventCount, chainHead, completeness: {checked, complete, gaps}}}
 * @throws {EsvpError}
 */
export function verifyTranscript(bytes, options = {}) {
  if (bytes.length > MAX_TRANSCRIPT_BYTES) throw new EsvpError("transcript_too_large");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EsvpError("not_utf8");
  }
  const lines = splitLines(text);
  if (lines.length === 0) throw new EsvpError("empty_transcript");
  if (lines.length > MAX_LINES) throw new EsvpError("too_many_lines");

  let previous = GENESIS_HASH;
  let mode;
  const facts = { first: undefined, last: undefined, sessionId: undefined, started: 0, finished: 0, status: undefined };
  lines.forEach((line, index) => {
    if (line.length === 0) throw new EsvpError("empty_line", { line: index });
    let parsed;
    try {
      parsed = payloadBytes(line);
    } catch (e) {
      if (e.code === "malformed_json") throw new EsvpError("malformed_line", { line: index, message: e.message });
      throw Object.assign(e, { line: index });
    }
    const { node, bytes: payload } = parsed;
    if (mode === undefined) mode = parsed.mode;
    else if (mode !== parsed.mode) throw new EsvpError("mixed_canonicalization", { line: index });
    for (const field of CHAIN_FIELDS) {
      if (!member(node, field)) throw new EsvpError("missing_chain_field", { line: index, message: field });
    }
    const schemaVersion = member(node, "schemaVersion").value;
    if (!isIntegerToken(schemaVersion, 1)) throw new EsvpError("invalid_chain_field", { line: index, message: "schemaVersion" });
    const sequence = member(node, "sequence").value;
    if (!(sequence.kind === "number" && /^(0|[1-9][0-9]*)$/.test(sequence.raw))) {
      throw new EsvpError("invalid_chain_field", { line: index, message: "sequence" });
    }
    if (Number(sequence.raw) !== index) throw new EsvpError("sequence_not_dense", { line: index, expected: index, found: Number(sequence.raw) });
    const prev = member(node, "previousHash").value;
    const declared = member(node, "payloadHash").value;
    if (prev.kind !== "string") throw new EsvpError("invalid_chain_field", { line: index, message: "previousHash" });
    if (declared.kind !== "string" || !HEX64.test(declared.value)) throw new EsvpError("invalid_chain_field", { line: index, message: "payloadHash" });
    if (prev.value !== previous) throw new EsvpError("broken_link", { line: index, expected: previous, found: prev.value });
    if (mode === CANONICALIZATION_JCS) {
      const id = member(node, "id").value;
      if (id.kind !== "string" || !UUID_LOWER.test(id.value)) throw new EsvpError("invalid_chain_field", { line: index, message: "id" });
      if (jcs(node) !== line) throw new EsvpError("non_canonical_line", { line: index });
    }
    const recomputed = sha256Hex(payload);
    if (recomputed !== declared.value) {
      throw new EsvpError("payload_hash_mismatch", { line: index, declared: declared.value, recomputed });
    }
    previous = recomputed;

    const type = member(node, "type")?.value;
    const typeName = type && type.kind === "string" ? type.value : undefined;
    if (index === 0) facts.first = typeName;
    facts.last = typeName;
    if (typeName === "session_started") {
      facts.started++;
      const sid = member(node, "session_id")?.value;
      if (facts.sessionId === undefined && sid && sid.kind === "string") facts.sessionId = sid.value;
    }
    if (typeName === "session_finished") {
      facts.finished++;
      const st = member(node, "status")?.value;
      facts.status = st && st.kind === "string" ? st.value : undefined;
    }
  });

  if (options.expectedChainHead !== undefined && options.expectedChainHead !== previous) {
    throw new EsvpError("chain_head_mismatch", { expected: options.expectedChainHead, found: previous });
  }
  if (options.expectedEventCount !== undefined && options.expectedEventCount !== lines.length) {
    throw new EsvpError("event_count_mismatch", { expected: options.expectedEventCount, found: lines.length });
  }
  return { mode, eventCount: lines.length, chainHead: previous, completeness: completeness(options.expecting, facts) };
}

export function completeness(expecting, facts) {
  if (!expecting) return { checked: false, complete: false, gaps: [] };
  const gaps = [];
  if (facts.first !== "session_started") gaps.push({ gap: "not_started", firstEventType: facts.first ?? null });
  if (facts.started > 1) gaps.push({ gap: "started_more_than_once", count: facts.started });
  if (facts.last !== "session_finished") gaps.push({ gap: "not_terminated", lastEventType: facts.last ?? null });
  if (facts.finished > 1) gaps.push({ gap: "terminated_more_than_once", count: facts.finished });
  if (expecting.sessionId !== undefined && facts.sessionId !== expecting.sessionId && facts.started > 0) {
    gaps.push({ gap: "session_id_mismatch", expected: expecting.sessionId, found: facts.sessionId ?? null });
  }
  if (expecting.status !== undefined && facts.status !== expecting.status && (facts.finished > 0 || facts.last === "session_finished")) {
    gaps.push({ gap: "status_mismatch", expected: expecting.status, found: facts.status ?? null });
  }
  return { checked: true, complete: gaps.length === 0, gaps };
}

/**
 * Section 7.4: when no line carries any chain member, the transcript is legacy-unchained.
 * Returns its summary (integrity then rests on the manifest's transcriptSHA256 alone), or
 * null when some line has a chain member (it must then verify as a chain). Every line must
 * still be a JSON object; a transcript with chain members on some lines only is broken,
 * never legacy, and is left to verifyTranscript to refuse.
 */
export function legacyUnchained(bytes, expecting) {
  if (bytes.length > MAX_TRANSCRIPT_BYTES) throw new EsvpError("transcript_too_large");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EsvpError("not_utf8");
  }
  const lines = splitLines(text);
  if (lines.length === 0) throw new EsvpError("empty_transcript");
  if (lines.length > MAX_LINES) throw new EsvpError("too_many_lines");
  const facts = { first: undefined, last: undefined, sessionId: undefined, started: 0, finished: 0, status: undefined };
  for (const [index, line] of lines.entries()) {
    if (line.length === 0) throw new EsvpError("empty_line", { line: index });
    let node;
    try {
      node = parseJson(line);
    } catch (e) {
      if (e.code === "malformed_json") throw new EsvpError("malformed_line", { line: index, message: e.message });
      throw Object.assign(e, { line: index });
    }
    if (node.kind !== "object") throw new EsvpError("malformed_line", { line: index, message: "not a JSON object" });
    if ([...CHAIN_FIELDS, CANONICALIZATION_FIELD].some((f) => member(node, f))) return null;
    const type = member(node, "type")?.value;
    const typeName = type && type.kind === "string" ? type.value : undefined;
    if (index === 0) facts.first = typeName;
    facts.last = typeName;
    if (typeName === "session_started") {
      facts.started++;
      const sid = member(node, "session_id")?.value;
      if (facts.sessionId === undefined && sid && sid.kind === "string") facts.sessionId = sid.value;
    }
    if (typeName === "session_finished") {
      facts.finished++;
      const st = member(node, "status")?.value;
      facts.status = st && st.kind === "string" ? st.value : undefined;
    }
  }
  return { mode: "legacy-unchained", eventCount: lines.length, chainHead: null, completeness: completeness(expecting, facts) };
}

// ---------------------------------------------------------------------------
// Capsule (capsule.json + capsule.sig) verification.

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function ed25519PublicKey(raw32) {
  if (raw32.length !== 32) throw new EsvpError("invalid_public_key");
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw32]), format: "der", type: "spki" });
}

function readRegular(path, limit, code) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new EsvpError(code, { message: "missing" });
  }
  if (!st.isFile()) throw new EsvpError(code, { message: "not a regular file" });
  if (limit !== undefined && st.size > limit) throw new EsvpError(code, { message: "too large" });
  return readFileSync(path);
}

/** Every regular file below dir as a '/'-separated relative path. */
function packageFiles(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...packageFiles(dir, rel));
    else out.push(rel);
  }
  return out;
}

/**
 * Verifies a sealed package directory against trusted Ed25519 public keys (base64 strings).
 * Returns the manifest, the transcript verification and the files present but not sealed.
 */
export function verifyPackage(dir, trustedKeysBase64) {
  const manifestBytes = readRegular(join(dir, "capsule.json"), MAX_MANIFEST_BYTES, "manifest_unreadable");
  const signatureBytes = readRegular(join(dir, "capsule.sig"), MAX_SIGNATURE_BYTES, "signature_missing");
  let sig;
  try {
    sig = JSON.parse(signatureBytes.toString("utf8"));
  } catch {
    throw new EsvpError("signature_malformed");
  }
  if (sig.algorithm !== "Ed25519") throw new EsvpError("signature_algorithm_unsupported");
  if (typeof sig.public_key_base64 !== "string" || typeof sig.signature_base64 !== "string") throw new EsvpError("signature_malformed");
  if (!trustedKeysBase64.includes(sig.public_key_base64)) throw new EsvpError("untrusted_key");
  if (sig.manifest_sha256 !== sha256Hex(manifestBytes)) throw new EsvpError("manifest_digest_mismatch");
  const publicKey = ed25519PublicKey(Buffer.from(sig.public_key_base64, "base64"));
  const signature = Buffer.from(sig.signature_base64, "base64");
  if (signature.length !== 64 || !edVerify(null, manifestBytes, publicKey, signature)) throw new EsvpError("bad_signature");

  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new EsvpError("manifest_malformed");
  }
  const anchored = manifest.esvpChainHead !== undefined || manifest.esvpEventCount !== undefined;
  if (
    ![1, 2].includes(manifest.formatVersion) ||
    typeof manifest.sessionID !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(manifest.sessionID) ||
    !["ok", "failed"].includes(manifest.status) ||
    typeof manifest.transcriptSHA256 !== "string" || !HEX64.test(manifest.transcriptSHA256) ||
    !Array.isArray(manifest.artifacts) || !Array.isArray(manifest.warnings) ||
    (anchored && (typeof manifest.esvpChainHead !== "string" || !HEX64.test(manifest.esvpChainHead) ||
      !Number.isInteger(manifest.esvpEventCount) || manifest.esvpEventCount < 1))
  ) {
    throw new EsvpError("manifest_contract");
  }
  const listed = new Set(["capsule.json", "capsule.sig"]);
  let transcript;
  for (const a of manifest.artifacts) {
    const path = a?.path;
    if (
      typeof path !== "string" || path.length === 0 || path.includes("\0") || path.includes("\\") ||
      path.split("/").some((p) => p === "" || p === "." || p === "..") ||
      typeof a.sha256 !== "string" || !HEX64.test(a.sha256) || !Number.isInteger(a.bytes) || a.bytes < 0 ||
      listed.has(path)
    ) {
      throw new EsvpError("artifact_entry_invalid", { message: String(path) });
    }
    listed.add(path);
    let at = dir;
    for (const part of path.split("/")) {
      at = join(at, part);
      let st;
      try {
        st = lstatSync(at);
      } catch {
        throw new EsvpError("artifact_undelivered", { message: path });
      }
      if (st.isSymbolicLink()) throw new EsvpError("artifact_undelivered", { message: path });
    }
    const data = readRegular(at, undefined, "artifact_undelivered");
    if (data.length !== a.bytes || sha256Hex(data) !== a.sha256) throw new EsvpError("artifact_mismatch", { message: path });
    if (a.kind === "transcript") {
      if (transcript) throw new EsvpError("manifest_contract", { message: "more than one transcript" });
      if (a.sha256 !== manifest.transcriptSHA256) throw new EsvpError("artifact_mismatch", { message: path });
      transcript = data;
    }
  }
  if (!transcript) throw new EsvpError("manifest_contract", { message: "no transcript artifact" });
  const unlisted = packageFiles(dir).map((p) => p.split(sep).join("/")).filter((p) => !listed.has(p)).sort();
  if (!anchored) {
    // Section 7.4: no anchors and no chain member on any line is a legacy-unchained package.
    const legacy = legacyUnchained(transcript, { sessionId: manifest.sessionID, status: manifest.status });
    if (legacy) return { manifest, chain: legacy, unlisted, anchored };
  }
  const chain = verifyTranscript(transcript, {
    expectedChainHead: manifest.esvpChainHead,
    expectedEventCount: manifest.esvpEventCount,
    expecting: { sessionId: manifest.sessionID, status: manifest.status },
  });
  return { manifest, chain, unlisted, anchored };
}

// ---------------------------------------------------------------------------
// CLI

function cli(argv) {
  const [command, target, ...rest] = argv;
  const flag = (name) => {
    const at = rest.indexOf(name);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  try {
    if (command === "verify-transcript") {
      const expecting = rest.length ? { sessionId: flag("--session-id"), status: flag("--status") } : {};
      const r = verifyTranscript(readFileSync(target), { expecting });
      console.log(JSON.stringify({ ok: true, ...r }));
    } else if (command === "verify-package") {
      const keyFile = flag("--trusted-key");
      if (!keyFile) throw new EsvpError("usage", { message: "--trusted-key <file> is required" });
      const key = readFileSync(keyFile, "utf8").trim();
      const r = verifyPackage(target, [key]);
      console.log(JSON.stringify({ ok: true, mode: r.chain.mode, events: r.chain.eventCount, chainHead: r.chain.chainHead, completeness: r.chain.completeness, unlisted: r.unlisted }));
    } else if (command === "canonicalize") {
      const node = parseJson(readFileSync(target, "utf8"));
      process.stdout.write(rest.includes("--legacy-strip") ? emitRaw(withoutMembers(node, CHAIN_FIELDS)) : jcs(node));
    } else if (command === "payload-hash") {
      for (const line of splitLines(readFileSync(target, "utf8"))) console.log(sha256Hex(payloadBytes(line).bytes));
    } else {
      console.error("usage: esvp-v1.mjs verify-transcript|verify-package|canonicalize|payload-hash <target> [options]");
      process.exit(2);
    }
  } catch (e) {
    console.log(JSON.stringify({ ok: false, code: e.code ?? "error", line: e.line, message: e.message }));
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) cli(process.argv.slice(2));

