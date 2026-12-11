// ESVP v1 (Entropy Session Virtualization Protocol) for the reference runtime: writer,
// version detection, transcript and capsule verification.
//
// The chain, canonical JSON and seal rules live in protocols/esvp/v1/reference/esvp-v1.mjs,
// the executable form of protocols/esvp/v1/README.md. This module only builds on it:
//   - encodeTranscriptV1 writes rfc8785-mode lines (README section 9: writers emit it);
//   - verifyTranscriptBytes accepts v0 (no chain) and v1 (legacy or rfc8785 chain) and adds
//     the schema check of protocols/esvp/v1/schema.json;
//   - verifyCapsuleDir verifies a sealed package (capsule.json + capsule.sig), including
//     Kelvin packages and their kelvin-cli profile (README section 7.3).

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as esvp from "../../protocols/esvp/v1/reference/esvp-v1.mjs";
import { validateSchema } from "./schema-lite.js";
import { assertValidTranscript } from "./validator.js";

export { esvp };
export const {
  CANONICALIZATION_FIELD,
  CANONICALIZATION_JCS,
  CHAIN_FIELDS,
  EsvpError,
  GENESIS_HASH,
  sha256Hex,
} = esvp;

const here = dirname(fileURLToPath(import.meta.url));
export const V1_SCHEMA_PATH = resolve(here, "../../protocols/esvp/v1/schema.json");
let schemaCache = null;
export function loadV1Schema() {
  if (!schemaCache) schemaCache = JSON.parse(readFileSync(V1_SCHEMA_PATH, "utf8"));
  return schemaCache;
}

const RESERVED = new Set([...esvp.CHAIN_FIELDS, esvp.CANONICALIZATION_FIELD]);
const MAX_SCHEMA_ERRORS = 50;

export function newEventId() {
  return randomUUID().toLowerCase();
}

// ---------------------------------------------------------------------------
// Writer (rfc8785 mode).

/**
 * A copy of `value` that satisfies the rfc8785 writer constraints (canonical-json.md
 * section 4), with JSON.stringify semantics for everything JSON cannot hold:
 * undefined, functions and symbols are dropped from objects and become null in arrays,
 * non-finite numbers become null, toJSON is honoured. Integers beyond 2^53 - 1 become
 * strings, -0 becomes 0, strings and keys become well-formed Unicode and lose a leading
 * U+FEFF.
 */
export function jcsSafe(value) {
  const str = (s) => {
    const wellFormed = s.isWellFormed() ? s : s.toWellFormed();
    return wellFormed.startsWith("﻿") ? wellFormed.replace(/^﻿+/, "") : wellFormed;
  };
  const walk = (v, inArray) => {
    if (v && typeof v === "object" && typeof v.toJSON === "function") v = v.toJSON();
    if (v === undefined || typeof v === "function" || typeof v === "symbol") return inArray ? null : undefined;
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return null;
      if (Object.is(v, -0)) return 0;
      if (Number.isInteger(v) && !Number.isSafeInteger(v)) return BigInt(v).toString();
      return v;
    }
    if (typeof v === "string") return str(v);
    if (Array.isArray(v)) return v.map((item) => walk(item, true));
    const out = {};
    for (const [k, item] of Object.entries(v)) {
      const cleaned = walk(item, false);
      if (cleaned !== undefined) out[str(k)] = cleaned;
    }
    return out;
  };
  return walk(value, false);
}

/** RFC 8785 serialization of a JSON value, through the reference canonicalizer. */
export function canonicalize(value) {
  return esvp.jcs(esvp.parseJson(JSON.stringify(jcsSafe(value))));
}

/**
 * Encodes payload events as an rfc8785-mode ESVP v1 transcript.
 * @param {object[]} events payloads ({t, type, ...}); they must not carry chain members
 * @param {(event: object, index: number) => string} [idFor] stable id of an event
 *        (lowercase UUID); a fresh one is minted when omitted
 * @returns {{text: string, ids: string[], chainHead: string, eventCount: number}}
 */
export function encodeTranscriptV1(events, idFor = () => newEventId()) {
  let previous = esvp.GENESIS_HASH;
  const ids = [];
  const lines = events.map((event, index) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new Error(`ESVP v1 writer: event ${index} is not an object`);
    }
    const payload = jcsSafe(event);
    for (const key of Object.keys(payload)) {
      if (RESERVED.has(key)) throw new Error(`ESVP v1 writer: event ${index} carries the chain member "${key}" in its payload`);
    }
    if (!Number.isInteger(payload.t) || payload.t < 0) throw new Error(`ESVP v1 writer: event ${index} needs an integer t >= 0`);
    if (typeof payload.type !== "string" || !payload.type) throw new Error(`ESVP v1 writer: event ${index} needs a type`);
    const id = idFor(event, index);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
      throw new Error(`ESVP v1 writer: event ${index} id is not a lowercase UUID`);
    }
    ids.push(id);
    const payloadHash = esvp.sha256Hex(Buffer.from(canonicalize(payload), "utf8"));
    const line = canonicalize({
      ...payload,
      schemaVersion: 1,
      id,
      sequence: index,
      previousHash: previous,
      payloadHash,
      canonicalization: esvp.CANONICALIZATION_JCS,
    });
    previous = payloadHash;
    return line;
  });
  return { text: lines.length ? `${lines.join("\n")}\n` : "", ids, chainHead: previous, eventCount: lines.length };
}

/**
 * Splits a transcript into payload events and their ids. Lenient (JSON.parse); use
 * verifyTranscriptBytes to judge the bytes.
 */
export function decodeTranscript(text) {
  const events = [];
  const ids = [];
  const lines = String(text).split("\n");
  lines.forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) return;
    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new Error(`JSON inválido na linha ${index + 1}: ${error.message}`);
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      ids.push(typeof value.id === "string" && Object.hasOwn(value, "payloadHash") ? value.id : null);
      for (const key of RESERVED) delete value[key];
    } else {
      ids.push(null);
    }
    events.push(value);
  });
  return { events, ids };
}

/** "v1" when any line carries a chain member, otherwise "v0". */
export function detectTranscriptVersion(input) {
  const text = Buffer.isBuffer(input) || input instanceof Uint8Array ? Buffer.from(input).toString("utf8") : String(input);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value) && [...RESERVED].some((k) => Object.hasOwn(value, k))) return "v1";
    } catch {
      // A malformed line is judged by the verifier.
    }
  }
  return "v0";
}

// ---------------------------------------------------------------------------
// Verification.

function errorReport(e) {
  return {
    code: e?.code ?? "error",
    line: e?.line ?? null,
    message: e instanceof Error ? e.message : String(e),
  };
}

/** Schema errors of every line (protocols/esvp/v1/schema.json $defs/transcriptLine). */
export function schemaErrorsV1(bytes, { unchained = false } = {}) {
  const schema = loadV1Schema();
  const lineSchema = unchained
    ? { allOf: [{ $ref: "#/$defs/payloadCommon" }, { $ref: "#/$defs/knownEventPayload" }] }
    : { $ref: "#/$defs/transcriptLine" };
  const out = [];
  const text = Buffer.from(bytes).toString("utf8");
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    let value;
    try {
      value = esvp.toValue(esvp.parseJson(line));
    } catch {
      continue; // the chain verifier reports malformed lines
    }
    for (const err of validateSchema(lineSchema, value, schema)) {
      out.push({ line: index, path: err.path, message: err.message });
      if (out.length >= MAX_SCHEMA_ERRORS) return out;
    }
  }
  return out;
}

/** Session facts of payload events, in the shape esvp.completeness expects. */
function sessionFacts(events) {
  const facts = { first: undefined, last: undefined, sessionId: undefined, started: 0, finished: 0, status: undefined };
  events.forEach((e, index) => {
    const type = e && typeof e === "object" && typeof e.type === "string" ? e.type : undefined;
    if (index === 0) facts.first = type;
    facts.last = type;
    if (type === "session_started") {
      facts.started += 1;
      if (facts.sessionId === undefined && typeof e.session_id === "string") facts.sessionId = e.session_id;
    }
    if (type === "session_finished") {
      facts.finished += 1;
      facts.status = typeof e.status === "string" ? e.status : undefined;
    }
  });
  return facts;
}

/**
 * The gaps that make a verification fail. Completeness is enforced whenever it was checked
 * (the caller passed `expecting` or `requireComplete`); `allowUnterminated` tolerates only
 * the not_terminated gap (a session still running).
 */
function blockingGaps(completeness, options) {
  if (!completeness?.checked) return [];
  return completeness.gaps.filter((g) => !(options.allowUnterminated === true && g.gap === "not_terminated"));
}

function incompleteError(gaps) {
  return { code: "incomplete_session", line: null, message: `session is not complete: ${gaps.map((g) => g.gap).join(", ")}` };
}

/**
 * Verifies transcript bytes of either version.
 *  - v1: chain integrity (README section 5.1) with the optional anchors
 *    `expectedChainHead`/`expectedEventCount`, and the v1 schema;
 *  - v0: the v0 validator (no chain exists to verify).
 * Completeness (README section 5.2) is checked when the caller states expectations
 * (`expecting: {sessionId?, status?}`, possibly empty) or `requireComplete`, and then it is
 * part of `ok`: a transcript of another session, with another verdict, not started or not
 * terminated is not valid for that caller. `allowUnterminated` accepts a session that has
 * not finished yet (every other gap still fails).
 * Never throws; `ok` says whether the transcript is acceptable.
 */
export function verifyTranscriptBytes(bytes, options = {}) {
  const buffer = Buffer.from(bytes);
  const version = detectTranscriptVersion(buffer);
  const expecting = options.expecting ?? (options.requireComplete === true ? {} : undefined);
  if (version === "v0") {
    let events;
    try {
      ({ events } = decodeTranscript(buffer.toString("utf8")));
      assertValidTranscript(events);
    } catch (e) {
      return { ok: false, version, mode: "none", error: errorReport(e), schemaErrors: [] };
    }
    const completeness = esvp.completeness(expecting, sessionFacts(events));
    const gaps = blockingGaps(completeness, options);
    return {
      ok: gaps.length === 0,
      version,
      mode: "none",
      events: events.length,
      chainHead: null,
      chain: { verified: false, reason: "v0 transcripts carry no chain" },
      completeness,
      schemaErrors: [],
      ...(gaps.length ? { error: incompleteError(gaps) } : {}),
    };
  }
  let result;
  try {
    result = esvp.verifyTranscript(buffer, {
      expectedChainHead: options.expectedChainHead,
      expectedEventCount: options.expectedEventCount,
      expecting,
    });
  } catch (e) {
    return { ok: false, version, error: errorReport(e), chain: { verified: false }, schemaErrors: [] };
  }
  const schemaErrors = options.schema === false ? [] : schemaErrorsV1(buffer);
  const gaps = blockingGaps(result.completeness, options);
  return {
    ok: schemaErrors.length === 0 && gaps.length === 0,
    version,
    mode: result.mode,
    events: result.eventCount,
    chainHead: result.chainHead,
    chain: { verified: true, head: result.chainHead, eventCount: result.eventCount },
    completeness: result.completeness,
    schemaErrors,
    ...(gaps.length ? { error: incompleteError(gaps) } : {}),
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * A trusted public key from a key file's text: the bare base64 key (vectors/keys/*.pub,
 * proof-signing-public-key) or the JSON `kelvin key` prints ({"public_key_base64": ...}).
 */
export function parseTrustedKey(text) {
  const trimmed = String(text).trim();
  if (trimmed.startsWith("{")) {
    try {
      const value = JSON.parse(trimmed);
      if (typeof value?.public_key_base64 === "string") return value.public_key_base64;
    } catch {
      // Not JSON: fall through to the bare form.
    }
  }
  return trimmed;
}

/** The trusted keys of `files` (see parseTrustedKey for the accepted forms). */
export function readTrustedKeyFiles(files = []) {
  return files.map((f) => parseTrustedKey(readFileSync(f, "utf8"))).filter(Boolean);
}

/** Structural equality of two JSON values; undefined (a missing member) equals null. */
function jsonEqual(a, b) {
  const x = a === undefined ? null : a;
  const y = b === undefined ? null : b;
  if (x === null || y === null || typeof x !== "object" || typeof y !== "object") return Object.is(x, y) || (x === 0 && y === 0);
  if (Array.isArray(x) !== Array.isArray(y)) return false;
  if (Array.isArray(x)) return x.length === y.length && x.every((v, i) => jsonEqual(v, y[i]));
  const kx = Object.keys(x).filter((k) => x[k] !== undefined);
  const ky = Object.keys(y).filter((k) => y[k] !== undefined);
  return kx.length === ky.length && kx.every((k) => Object.hasOwn(y, k) && jsonEqual(x[k], y[k]));
}

/**
 * kelvin-cli profile (README section 7.3) of a package that carries report.json.
 * @returns {{name: string, ok: boolean, errors: string[]}}
 */
export function kelvinCliProfile(dir, manifest, chain) {
  const errors = [];
  let report;
  try {
    report = readJson(join(dir, "report.json"));
  } catch {
    return { name: "kelvin-cli", ok: false, errors: ["report.json is not readable JSON"] };
  }
  if (report.session_id !== manifest.sessionID) errors.push("report.session_id differs from the manifest sessionID");
  if (report.passed !== (manifest.status === "ok")) errors.push("report.passed disagrees with the manifest status");
  if (chain.chainHead !== null) {
    if (report.transcript_chain_head !== chain.chainHead) errors.push("report.transcript_chain_head differs from the chain head");
    if (report.transcript_event_count !== chain.eventCount) errors.push("report.transcript_event_count differs from the event count");
  }
  if (!chain.completeness?.complete) errors.push("the session is not complete");
  const sealed = new Map((manifest.artifacts || []).map((a) => [a.path, a.sha256]));
  const transcriptEntry = (manifest.artifacts || []).find((a) => a.kind === "transcript");
  const { events } = decodeTranscript(readFileSync(join(dir, transcriptEntry.path), "utf8"));
  const bound = new Set();
  let finishedAt = -1;
  events.forEach((e, i) => {
    if (finishedAt >= 0) {
      errors.push(`event ${i} follows session_finished`);
      return;
    }
    for (const key of ["source_hash", "decision_hash", "observation_hash"]) {
      if (e[key] !== undefined && !bound.has(e[key])) errors.push(`event ${i}: ${key} names no earlier artifact`);
    }
    if (e.type === "artifact") {
      if (typeof e.path !== "string" || e.path.includes("/") || e.path.includes("\\") || e.path === "." || e.path === "..") {
        errors.push(`event ${i}: artifact path is not a single path component`);
      } else if (sealed.get(e.path) !== e.sha256) {
        errors.push(`event ${i}: artifact ${e.path} is not sealed with that digest`);
      }
      bound.add(e.sha256);
    }
    if (e.type === "session_finished") {
      finishedAt = i;
      // As `kelvin verify` (evidence.rs verify_chain_bytes): when the terminal event carries
      // agent_steps, both agent_steps and answer must equal the report's, a missing member
      // counting as null on either side; and report.passed must be the terminal verdict.
      if (Object.hasOwn(e, "agent_steps")) {
        if (!jsonEqual(e.agent_steps, report.agent_steps)) errors.push("session_finished.agent_steps differs from the report");
        if (!jsonEqual(e.answer, report.answer)) errors.push("session_finished.answer differs from the report");
      }
      if (report.passed !== (e.status === "ok")) errors.push("report.passed disagrees with the session_finished status");
    }
  });
  return { name: "kelvin-cli", ok: errors.length === 0, errors: errors.slice(0, MAX_SCHEMA_ERRORS) };
}

/**
 * Verifies a capsule folder: a package sealed with capsule.json and capsule.sig (README
 * section 7), as Kelvin (`kelvin run`, the Swift Node) writes it. Never throws.
 *
 * Trust never comes from the package: pass the public keys you accept in `trustedKeys`
 * (base64). With `allowUntrusted`, a package signed by a key you did not name is checked
 * against its own key, every other rule applies, and the result says `trusted: false`.
 * A folder without capsule.sig is reported as unsigned; only its transcript is checked.
 * Files present but not listed in the manifest are not evidence: they are reported as
 * warnings (kelvin-node's behaviour), or refused with `refuseUnlisted` (kelvin-cli's).
 */
export function verifyCapsuleDir(dir, { trustedKeys = [], allowUntrusted = false, refuseUnlisted = false } = {}) {
  const base = { kind: "capsule", path: dir };
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) {
    return { ...base, ok: false, error: { code: "not_a_directory", line: null, message: dir } };
  }
  const sigPath = join(dir, "capsule.sig");
  if (!existsSync(sigPath)) {
    const transcriptPath = join(dir, "transcript.jsonl");
    if (!existsSync(transcriptPath)) return { ...base, ok: false, seal: { status: "unsigned" }, error: { code: "no_transcript", line: null, message: "no capsule.sig and no transcript.jsonl" } };
    const transcript = verifyTranscriptBytes(readFileSync(transcriptPath), { expecting: {} });
    return {
      ...base,
      ok: false,
      seal: { status: "unsigned", trusted: false, reason: "no capsule.sig: only internal consistency was checked, which proves nothing about who wrote the package" },
      transcript,
      ...(transcript.ok ? {} : { error: transcript.error }),
    };
  }
  let sig;
  try {
    sig = readJson(sigPath);
  } catch {
    return { ...base, ok: false, seal: { status: "invalid" }, error: { code: "signature_malformed", line: null, message: "capsule.sig is not JSON" } };
  }
  const packageKey = typeof sig.public_key_base64 === "string" ? sig.public_key_base64 : null;
  const trusted = packageKey !== null && trustedKeys.includes(packageKey);
  const keys = trusted ? trustedKeys : allowUntrusted && packageKey ? [packageKey] : trustedKeys;
  let verified;
  try {
    verified = esvp.verifyPackage(dir, keys);
  } catch (e) {
    const status = e.code === "untrusted_key" ? "untrusted" : ["bad_signature", "manifest_digest_mismatch", "signature_algorithm_unsupported", "signature_malformed", "invalid_public_key"].includes(e.code) ? "invalid" : trusted ? "trusted" : "untrusted";
    return { ...base, ok: false, seal: { status, trusted, publicKey: packageKey }, error: errorReport(e) };
  }
  const { manifest, chain, unlisted, anchored } = verified;
  const schema = loadV1Schema();
  const manifestErrors = validateSchema({ $ref: "#/$defs/capsuleManifest" }, manifest, schema).map((e) => ({ file: "capsule.json", ...e }));
  const transcriptEntry = manifest.artifacts.find((a) => a.kind === "transcript");
  const transcriptBytes = readFileSync(join(dir, transcriptEntry.path));
  const lineErrors = schemaErrorsV1(transcriptBytes, { unchained: chain.mode === "legacy-unchained" }).map((e) => ({ file: transcriptEntry.path, ...e }));
  const listedReport = manifest.artifacts.some((a) => a.path === "report.json");
  const profile = listedReport ? kelvinCliProfile(dir, manifest, chain) : null;
  const schemaErrors = [...manifestErrors, ...lineErrors].slice(0, MAX_SCHEMA_ERRORS);
  // Integrity: the seal verifies (for a trusted key, or the package's own key when
  // allowUntrusted), every sealed file matches and the chain verifies with its anchors.
  // `ok` additionally needs a trusted key, a schema-valid package and, for kelvin-cli
  // packages, the profile (which includes a complete session).
  const integrity = schemaErrors.length === 0;
  const ok = trusted && integrity && (profile ? profile.ok : true) && !(refuseUnlisted && unlisted.length > 0);
  const warnings = unlisted.map((p) => `unlisted file (not evidence): ${p}`);
  return {
    ...base,
    ok,
    integrity,
    warnings,
    seal: {
      status: trusted ? "trusted" : "untrusted",
      trusted,
      publicKey: packageKey,
      signedAt: sig.signed_at ?? null,
      ...(trusted ? {} : { reason: "signature valid for the package's own key, which is not among the trusted keys; it proves nothing about who wrote the package" }),
    },
    manifest: {
      formatVersion: manifest.formatVersion,
      sessionID: manifest.sessionID,
      capsuleID: manifest.capsuleID ?? null,
      goal: manifest.goal ?? null,
      agent: manifest.agent ?? null,
      platform: manifest.platform ?? null,
      status: manifest.status,
      startedAt: manifest.startedAt ?? null,
      completedAt: manifest.completedAt ?? null,
      transcriptSHA256: manifest.transcriptSHA256,
      anchored,
      artifactCount: manifest.artifacts.length,
      warnings: manifest.warnings,
    },
    chain: {
      mode: chain.mode,
      verified: chain.mode !== "legacy-unchained",
      head: chain.chainHead,
      eventCount: chain.eventCount,
    },
    completeness: chain.completeness,
    profile,
    unlisted,
    schemaErrors,
  };
}

/** Verifies a path: a capsule folder or a transcript file. Never throws. */
export function verifyPath(path, options = {}) {
  if (existsSync(path) && lstatSync(path).isDirectory()) return verifyCapsuleDir(path, options);
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    return { kind: "transcript", path, ok: false, error: errorReport(e) };
  }
  return { kind: "transcript", path, ...verifyTranscriptBytes(bytes, options) };
}

/**
 * Validates payload events (no chain members) against the v1 schema and the session
 * structure of README section 5.2: session_started first and once, at most one
 * session_finished and nothing after it. Unknown event types and members pass (open
 * vocabulary). Throws an Error naming the first problem.
 */
export function assertValidPayloadsV1(events) {
  if (!Array.isArray(events) || events.length === 0) throw new Error("Transcript vazio");
  const schema = loadV1Schema();
  const payloadSchema = { $ref: "#/$defs/transcriptPayload" };
  let finished = -1;
  events.forEach((event, index) => {
    const errors = validateSchema(payloadSchema, jcsSafe(event), schema);
    if (errors.length) throw new Error(`Evento inválido na linha ${index + 1}: ${errors[0].path} ${errors[0].message}`);
    if (index === 0 && event.type !== "session_started") throw new Error("Primeiro evento deve ser session_started");
    if (index > 0 && event.type === "session_started") throw new Error("Transcript contém session_started duplicado");
    if (finished >= 0) throw new Error("session_finished deve ser o último evento");
    if (event.type === "session_finished") finished = index;
  });
}
