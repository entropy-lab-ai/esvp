# ESVP v1: Entropy Session Virtualization Protocol, transcript and seal

Status: draft for review, 2026-12-11. This is the single source of truth for ESVP v1 as
Kelvin writes it today: the Swift Node (`kelvin-node`, KelvinCore `EvidenceTranscript`,
KelvinContracts `ESVPTranscriptVerifier`), the Rust CLI (`kelvin`, kelvin-seal
`cli/src/run.rs`, `seal.rs`, `evidence.rs`) and the cloud contracts (kelvin-cloud
`packages/contracts/src/esvp.ts`). Where an implementation disagrees with this document,
section 10 says so.

The full name is **Entropy Session Virtualization Protocol**. Documents that say
"Session Verification Protocol" are wrong.

Files:

| File | What |
|---|---|
| `README.md` | this specification |
| [`canonical-json.md`](canonical-json.md) | the bytes `payloadHash` covers, both modes, and the byte-level divergences |
| [`schema.json`](schema.json) | JSON Schema 2020-12: transcript line, every known event type, cloud `ESVPEvent`, `capsule.json`, `capsule.sig`, kelvin-cli `report.json` |
| [`reference/esvp-v1.mjs`](reference/esvp-v1.mjs) | executable reference verifier (Node >= 20, no dependencies) |
| [`vectors/`](vectors/README.md) | cross-language test vectors, expected and observed results |

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are used as in RFC 2119.

## 1. Relation to v0

v0 ([`../v0/schema.json`](../v0/schema.json)) defines five event types with
`additionalProperties: false` and no hash chain. v1 keeps the v0 events and their meaning
and adds, on every line, the chain members of section 3 plus nine event types Kelvin
writes. A v0 transcript is not a v1 transcript: it has no chain (section 7.4 says how a
capsule may still carry one). A v0 validator refuses every v1 line because of the chain
members; tools that validate transcripts MUST use this schema for v1.

## 2. Transcript file

- `transcript.jsonl`: UTF-8 without BOM, one JSON object per line, lines separated by LF
  (0x0A). Every line ends with LF, including the last. Empty lines are not allowed
  (`empty_line`).
- Budgets: a verifier MUST accept transcripts up to 8 MiB and 10 000 lines and MAY refuse
  larger ones (`transcript_too_large`, `too_many_lines`). kelvin-node refuses above them;
  kelvin-cli does not, and records a `[compat]` warning in the seal when it exceeds them.
- Each line is a payload object plus chain members.

## 3. Event envelope (chain members)

| Member | Type | Rule |
|---|---|---|
| `schemaVersion` | integer | MUST be the JSON integer `1`. |
| `id` | string | Identity of the event. Both writers emit a lowercase hyphenated UUID v4. Legacy-mode verifiers require presence only; rfc8785-mode verifiers require the UUID form. |
| `sequence` | integer | MUST be an integer token (no fraction, no exponent) equal to the line's 0-based index. |
| `previousHash` | string | `0` × 64 (the genesis sentinel) on line 0; on line n > 0 the `payloadHash` of line n−1. |
| `payloadHash` | string | Lowercase hex SHA-256 of the payload bytes ([canonical-json.md](canonical-json.md)). |
| `canonicalization` | string | Absent: legacy mode. `"rfc8785"`: rfc8785 mode. Any other value is refused. All lines of a transcript have the same mode. |

The payload is the line without these members. Every payload has:

| Member | Type | Rule |
|---|---|---|
| `t` | integer >= 0 | Milliseconds since the session started. Non-decreasing (the Swift writer makes it strictly increasing). Not checked by any verifier. |
| `type` | string | Event type, section 6. Open vocabulary. |

The genesis sentinel is a value, not `null`, so a dropped `previousHash` fails as
`missing_chain_field` instead of passing as a first event.

## 4. Payload bytes

- Legacy mode: the line's own tokens with the five chain members removed and no
  whitespace (the lexical rule, canonical-json.md section 3). Verifiers MAY also accept the
  Foundation or serde_json re-serialization (canonical-json.md section 5), which is what
  kelvin-node and kelvin-cli check today.
- rfc8785 mode: RFC 8785 JCS of the payload, and the line MUST be its own JCS form
  (canonical-json.md section 4).

## 5. Verification

### 5.1 Integrity (the chain)

Given the exact transcript bytes, and optionally the anchors `expectedChainHead` and
`expectedEventCount` from a signed manifest:

1. Refuse if larger than the budget, not valid UTF-8 (`not_utf8`), empty
   (`empty_transcript`) or with an empty line (`empty_line`).
2. `previous` := genesis sentinel. For each line at index i:
   1. Parse (canonical-json.md section 2): `malformed_line`, `duplicate_key`,
      `non_finite_number`.
   2. Determine the mode; refuse `unsupported_canonicalization` or
      `mixed_canonicalization`.
   3. All five chain members present (`missing_chain_field`); `schemaVersion` is the
      integer 1, `sequence` an integer token, `previousHash` a string, `payloadHash` 64
      lowercase hex (`invalid_chain_field`).
   4. `sequence` = i (`sequence_not_dense`).
   5. `previousHash` = `previous` (`broken_link`).
   6. rfc8785 mode: `id` is a lowercase UUID (`invalid_chain_field`) and the line equals
      its JCS form (`non_canonical_line`).
   7. SHA-256 of the payload bytes = `payloadHash` (`payload_hash_mismatch`).
   8. `previous` := `payloadHash`.
3. The chain head is `previous`; the event count is the number of lines. If anchors are
   given they MUST match (`chain_head_mismatch`, `event_count_mismatch`).

### 5.2 Completeness (the session)

Integrity says "these are the bytes that were sealed". It never says "this is the whole
session": a transcript truncated before sealing has a perfect chain. When the caller
supplies an expectation (session id and verdict from the signed manifest), the verifier
also reports these gaps; they do not change the integrity result:

| Gap | Condition |
|---|---|
| `not_started` | line 0 is not `session_started` |
| `started_more_than_once` | more than one `session_started` |
| `not_terminated` | the last line is not `session_finished` |
| `terminated_more_than_once` | more than one `session_finished` |
| `session_id_mismatch` | the first `session_started.session_id` differs from the manifest's `sessionID` (reported only when a `session_started` exists) |
| `status_mismatch` | the last `session_finished.status` differs from the manifest's `status` (reported only when one exists) |

A session is complete when the expectation was checked and no gap exists. A product
surface MUST NOT claim a complete verified session on integrity alone. A verifier MAY, as
policy, refuse incomplete sessions outright (kelvin-cli does, section 10 D11).

### 5.3 What the chain does and does not bind

`payloadHash` covers the payload only: not `previousHash`, `sequence` or `id`. The links
are declared values. Removing or reordering lines and rewriting their chain members yields
another valid chain. What binds the whole file is `transcriptSHA256` in the signed
manifest; the anchors `esvpChainHead` (last `payloadHash`) and `esvpEventCount` bind the
last payload and the length. A loose transcript without a seal proves only internal
consistency. (A chain that hashes the link itself is an open question for v2, section 12.)

## 6. Event types

Open vocabulary: readers MUST accept unknown types and unknown members and verify their
chain. Known members are typed in [`schema.json`](schema.json). Payloads evolve additively.

### 6.1 Session events (v0, kept)

| Type | Required | Notes |
|---|---|---|
| `session_started` | `session_id` (`^[A-Za-z0-9_-]{1,160}$`), `target` | `meta` object: Swift `goal`, `agent`, `screen{width,height}`, `build{...}`; Rust `goal`, `package`, `device`, `scenario_sha256`, `apk_sha256` (or null), collect runs add `pair`, `arm`, `rep`, `restore`, `plan_sha256`, `window_ms`. First line of a complete session. |
| `action` | `name`, `args` | Section 6.2. |
| `checkpoint` | none | `label`, `ui_hash`, `screen_hash`, `state_hash`, `by`. v0 required the three hashes; the Swift writer emits only `label`. |
| `artifact` | `kind`, `path`, `sha256`, `bytes` | Binds a package file by digest. Kinds seen: `screenshot`, `ui_tree`, `action_observation`, `decision_prompt`, `decision_frame`, `decision_request`, `effects`, `effects_comparable`, `checkpoint`, `policy`, `settle` (plus the v0 kinds). |
| `session_finished` | `status` (`ok` or `failed`) | `error`; agent runs add `answer` (string or null) and `agent_steps`. Last line of a complete session. |

### 6.2 Action names

The 17 v0 names (`tap`, `type`, `keyevent`, `wait`, `waitFor`, `swipe`, `scrollUntil`,
`launch`, `terminate`, `openUrl`, `back`, `home`, `screenshot`, `getUITree`,
`screenrecord`, `network.configure`, `network.clear`) plus what Kelvin writes:
`long_press`, `drag`, `menu`, `enter`, `text`, `fill`, `clear_state`, `relaunch`,
`restore`, `system_ui_wait`, `effects_start`, `no_touch`, and Swift app actions with
`args.bundle_id`. The name is an open string.

Arguments by writer:

- Swift: `tap {x, y, selector?}` (points as doubles), `swipe {_gesture_resolution {x1,
  y1, x2, y2, duration, screen}}`, `type {text: "•••", character_count, masked: true}`
  (typed text is never written), app actions `{bundle_id}`.
- Rust: `tap/long_press {x, y, label, target?, phase?, by?}` (integer pixels), `swipe
  {from: [x, y], to: [x, y], ms?, by?}` or `{x, from_y, to_y, label}`, `type {verified,
  chars, cleared?}`, `launch/clear_state/relaunch {appId}`, `wait {ms}`, `restore {method,
  ...}`.

### 6.3 Kelvin events (new in v1)

| Type | Required | Notes |
|---|---|---|
| `screen` | `when` (`before`/`after`), `observation_hash` | `sig`. |
| `action_selected` | `source_hash`, `decision` | `step`, `decision_hash`. `decision` is a string (`"back"`, `"fill"`) or an object (`{tap}`, `{gesture, x, y, label}`, `{system_button}`). |
| `action_observed` | `step`, `source_hash`, `observation_hash`, `cycle_us` | `basis` (`tree`/`frame`), `same_tree` (bool or null), `visible_change` (bool or null), `effective`. |
| `action_failed` | `step`, `name`, `error` | |
| `stale_discard` | `step`, `choice` | A choice made on a screen that changed before it ran; not executed. |
| `finish_refused` | `step`, `reason` | The chooser claimed success and Kelvin refused; `by: "answer"` when the claim was an answer. |
| `answer_proposed` | `step`, `text` | |
| `decision` | `step`, `chooser` | One chooser call: `model`, `model_requested`, `endpoint_host`, `prompt_sha256`, `prompt_artifact`, `request_sha256`, `decision_hash`, `frame_size`, `model_frame_size`, `http_status`, `reply` (may be truncated, `reply_truncated`), `reply_sha256`, `usage`, `latency_ms` (float, 0.1 ms), `scale_used`, `image_tokens_est`, `reply_source`, ... |
| `decision_config` | `chooser` | `endpoint_host`, `model_requested`, `max_tokens`, `thinking`, `history`, `settle_ms`, `scale` (float), `budget`, `system_prompt_sha256`, `coordinates`, `verification`, `answer_ends_task`, `selected_by`, `min_image_tokens`, ... |

kelvin-cli additionally binds hashes: in a package it verifies, every `source_hash`,
`decision_hash` and `observation_hash` MUST name the `sha256` of an `artifact` event
earlier in the transcript, every `artifact.path` MUST be a single path component whose
sealed digest equals `artifact.sha256`, and no event may follow `session_finished`. These
are package rules of the kelvin-cli profile (section 7.3), not chain rules.

### 6.4 Attempt events (cloud vocabulary)

`attempt_state_changed`, `step_started`, `step_finished`, `checkpoint_captured`,
`assertion_evaluated`, `evidence_sealed` (Swift `ESVPEventType.known`, kelvin-cloud
`ESVP_EVENT_TYPES`) describe an execution attempt in the Node spool and the cloud. They are
a different level from the session events above and use the cloud envelope of section 8.
Both vocabularies are open; the union is the set of known types.

## 7. Sealed package (capsule)

### 7.1 Layout

A package is a directory with `transcript.jsonl`, the files its events name, optional
`report.json` (kelvin-cli) or `session.json` (Swift), and the seal: `capsule.json` and
`capsule.sig`. Every file except the two seal files SHOULD be listed in the manifest;
unlisted files are not evidence (kelvin-cli refuses them unless `--allow-unlisted`,
kelvin-node reports them as warnings).

### 7.2 `capsule.json`

The signed manifest. Its bytes are signed as stored; field order and whitespace are
irrelevant and it is never re-serialized for verification (Rust writes it pretty-printed
with sorted keys, Swift with `JSONEncoder`). At most 1 MiB.

| Member | Rule |
|---|---|
| `formatVersion` | 1 or 2 (2 adds the optional `replayApp`). |
| `sessionID` | `^[A-Za-z0-9_-]{1,160}$`; equals `session_started.session_id`. |
| `goal`, `agent`, `platform`, `capsuleID` | strings (`agent` may be null; kelvin-cli writes `kelvin-cli/<version>`). |
| `startedAt`, `completedAt` | UTC ISO 8601 with whole seconds and `Z` (the Swift decoder accepts only that). |
| `status` | `ok` or `failed`; equals `session_finished.status`. |
| `tukaCapabilityVersion`, `tukaExitCode`, `tukaFlags`, `sourceVideoSHA256` | required by the Swift decoder; kelvin-cli writes `0`, `0`, `[]`, `""`. |
| `build`, `replayApp` | optional objects. |
| `transcriptSHA256` | SHA-256 of the transcript file bytes. |
| `esvpChainHead`, `esvpEventCount` | the chain anchors (section 5.1 step 3). Both or neither. kelvin-cli requires them. |
| `artifacts` | at most 256 entries `{kind, path, bytes, sha256}`; `path` relative, `/`-separated, no empty, `.` or `..` component, no NUL or backslash, unique; exactly one entry of kind `transcript` whose digest equals `transcriptSHA256`. Directories on the path MUST NOT be symlinks. |
| `warnings` | array of strings. |

### 7.3 `capsule.sig` and verification

```json
{
  "algorithm": "Ed25519",
  "manifest_sha256": "<hex SHA-256 of the capsule.json bytes>",
  "public_key_base64": "<raw 32-byte public key>",
  "signature_base64": "<raw 64-byte Ed25519 signature over the capsule.json bytes>",
  "signed_at": "2026-12-11T00:00:03Z"
}
```

At most 64 KiB. The signature is over the manifest bytes themselves, not over their hash.
Verification, in order:

1. `algorithm` is `Ed25519`.
2. **Trust never comes from the package.** `public_key_base64` MUST equal one of the
   verifier's trusted keys, obtained outside the package (`untrusted_key`). A package that
   signs itself with a fresh key, and a package whose seal was removed, are refused.
3. `manifest_sha256` equals the digest of the manifest bytes
   (`manifest_digest_mismatch`), and the Ed25519 signature verifies (`bad_signature`).
4. Only then parse the manifest and check its contract (`manifest_contract`).
5. Every artifact exists as a regular file with the declared size and digest
   (`artifact_undelivered`, `artifact_mismatch`).
6. Verify the transcript chain (section 5.1) with the anchors, and its completeness
   (section 5.2) with `sessionID` and `status`.

kelvin-cli profile (packages written by `kelvin run`, which carry `report.json`):
additionally `report.session_id` = `sessionID`, `report.passed` = (`status` = `ok`),
`report.transcript_chain_head` and `report.transcript_event_count` equal the chain, the
terminal event's verdict equals `report.passed`, and when the terminal event carries
`agent_steps` both its `agent_steps` and its `answer` equal the report's (a missing member
counts as `null` on either side, so a terminal event without `answer` matches only a
report whose `answer` is `null` or absent), the hash bindings of section 6.3 hold, and the
session is complete.

Signing keys are per installation (`proof-signing-key`, 32-byte seed; the public pin in
`proof-signing-public-key`). Vectors use a key generated for them
(`vectors/keys/test-seal-key.json`), never an installation key.

### 7.4 Legacy unchained capsules

A capsule whose manifest has no anchors and whose transcript has no chain member on any
line is a legacy-unchained package: integrity comes from `transcriptSHA256` only, every
line must still be a JSON object, and no chain claim is made. A transcript with chain
members on some lines and not others is broken, never legacy.

## 8. Cloud mapping: local `id` and cloud `eventId`

The cloud keeps events as hashes and stores payloads as content-addressed segments
(`esvp.ts`). Cloud envelope (`$defs/cloudEsvpEvent` in the schema):

```json
{"schemaVersion":1,"eventId":"evt_…","executionAttemptId":"att_…","sequence":0,
 "previousHash":"000…0","type":"…","payloadHash":"…","occurredAt":"2026-12-11T00:00:00.003Z"}
```

| Cloud member | Transcript line | Rule |
|---|---|---|
| `schemaVersion` | `schemaVersion` | same value (1) |
| `eventId` | `id` | `eventId = "evt_" + id without hyphens` (32 lowercase hex, inside the cloud id body `^[0-9a-z]{8,64}$`). Reverse: `id = 8-4-4-4-12 hyphenation` of the 32 hex digits. Only ids of that shape map back; cloud-minted ids (e.g. `evt_06rs9t1v3w5x7y9z1a3b5c7d9e`) have no local form. |
| `executionAttemptId` | none | from the attempt that ran the session (work order); a local session has none |
| `sequence`, `previousHash`, `payloadHash` | same members | same values |
| `type` | payload `type` | same value |
| `occurredAt` | payload `t` | `capsule.startedAt + t` milliseconds, RFC 3339 with milliseconds. Informational: not hashed. |
| segment bytes | payload bytes | the R2 segment stores the payload bytes of section 4, so SHA-256(segment) = `payloadHash` and the cloud can recompute the chain. |

Examples in `vectors/mapping/cases.json`. Known gaps (section 10): the Node spool's default
`eventId` (`evt_<seq>_<UUID>`) does not satisfy the cloud id rule; the `attempt.event`
wire message carries no `eventId` and no `previousHash`, and the cloud ingest writes its
own `previousHash` from its database; the cloud does not recompute or check the chain
(`verifyEsvpChainShape` is only used in tests).

## 9. Versioning

**Decision.** `schemaVersion` stays 1. The canonical form is versioned per line by the
`canonicalization` member:

- **absent = legacy (`esvp-v1` as written until today).** Its meaning is frozen: the
  payload bytes are the lexical strip of the line. Verifiers MUST implement it and MAY keep
  their current Foundation or serde_json re-serialization as an alternate. Effect on
  existing evidence: every package that verifies today still verifies with the verifier
  that verifies it today, and additionally verifies with the other one. Measured on
  2026-12-11: 48/48 Rust-sealed packages and 14/14 Swift chained transcripts (12 sealed)
  verify under the lexical rule; with today's verifiers, kelvin-node refuses 3 of the 48
  Rust packages (D1).
- **`"rfc8785"` (new).** Writers emit it from now on: Swift `EvidenceTranscript`, Rust
  `Record::event`, and the Node spool payloads. Verifiers accept both modes. A transcript
  has one mode.

**Why a per-line tag and not `schemaVersion: 2`.** `schemaVersion` is the contracts
version shared with the cloud envelope (zod `literal(1)`) and other v1 contracts; and
kelvin-node does not check its value, so a bumped version would be silently re-hashed
with Foundation rather than refused. An extra chain member is stripped only by verifiers
that know it, so every verifier shipped before this spec refuses rfc8785 lines (observed:
`valid-rfc8785`, `sealed-rfc8785`): old software fails closed, never accepts by accident.

**Why the legacy rule is lexical.** Re-creating Foundation's bytes needs its root-locale
collation, `%.17g` and its NSDecimalNumber heuristic; re-creating serde_json's needs its
non-correctly-rounded parser. Neither is portable. Both writers hashed exactly what they
wrote, so the line itself is the canonical form of its payload.

**Why RFC 8785.** A published, language-neutral definition with existing
implementations; in JavaScript it is `JSON.stringify` plus a key sort, which the cloud
needs anyway.

**Strictness applies to both modes** (sections 2, 5.1): integer `schemaVersion` 1,
integer-token `sequence`, no empty lines, no duplicate keys, finite numbers. kelvin-node
accepts some of these today (D6, D7); no real transcript has any of them, so tightening
changes no existing verification.

**Rollout order.** 1) Verifiers: Swift `ESVPTranscriptVerifier`, Rust
`evidence::verify_chain_bytes`, cloud contracts, the public validator in this repository,
all accepting both modes and the lexical rule, checked against `vectors/`. 2) Writers
switch to rfc8785. 3) A future version MAY retire legacy writing; legacy verification
stays forever, because sealed evidence does not expire.

## 10. Divergences found

Byte-level D1 to D5, D8 to D10 are in [canonical-json.md section 6](canonical-json.md#6-divergences).
Observed per vector in `vectors/observed.json` (kelvin-node release build of kelvin
`d3e8e66`, kelvin CLI 0.2.0 of kelvin-seal `6c90831`).

| # | Divergence | Who | Effect | Vector |
|---|---|---|---|---|
| D1 | Rust floats re-printed `%.17g` by Foundation | kelvin-node | refuses 3 of 48 real Rust packages | `valid-rust-serde`, `sealed-rust-serde` |
| D2 | Swift floats re-printed shortest by serde_json | any non-Foundation verifier | would refuse 2 of 12 real Swift capsules | `valid-swift-foundation` |
| D3 | Key order: collation vs bytes vs UTF-16 | all | none in real data yet | canonical c059 to c080 |
| D4 | Number model (1.0 vs 1, -0, big ints, NSDecimalNumber, lossy serde parse) | all | kelvin-cli can refuse its own floats (12% of arbitrary f64) | canonical c003 to c098 |
| D5 | Duplicate keys first-wins vs last-wins | kelvin-cli accepts | a terminal event can say both "failed" and "ok" | `invalid-duplicate-key-verdict` |
| D6 | `schemaVersion` value not checked; `sequence` read with `NSNumber.intValue` (accepts `0.0`, and `0.9` reads as 0) | kelvin-node accepts | | `invalid-schema-version-2`, `invalid-sequence-float` |
| D7 | Empty lines skipped | kelvin-node accepts, kelvin-cli refuses | | `invalid-empty-line` |
| D8 | `-1e400` | kelvin-node aborts (SIGABRT, uncaught Objective-C exception) | denial of service of the verifier | `invalid-number-overflow` |
| D9 | Leading U+FEFF stripped by Foundation | kelvin-node refuses, kelvin-cli accepts | | `divergent-legacy-bom-kept` |
| D10 | Canonically equivalent keys merged in Swift dictionaries | kelvin-node | | canonical c074 |
| D11 | Completeness is an integrity failure in kelvin-cli; truncated or head-cut sessions refused, and `session_started` required at line 0 | kelvin-cli refuses, kelvin-node accepts and reports | policy difference, allowed by 5.2 | `valid-truncated-incomplete`, `valid-head-cut-incomplete`, `sealed-truncated-resealed` |
| D12 | Cross-writer packages: kelvin-cli refuses every package without `report.json` (sends it to kelvin-node); kelvin-node refuses Rust packages hit by D1 | both | no single verifier accepts all of today's evidence | `sealed-swift-foundation`, `sealed-rust-serde` |
| D13 | Public v0 validator: `additionalProperties:false`, five types, 17 actions, checkpoint hashes required | esvp `runtime/reference/validator.js`, `v0/schema.json` | refuses every Kelvin transcript | fixed in this repository: `runtime/reference/v1.js` and `validate-cli.js` verify v1 (both modes) and keep the v0 rules for v0 |
| D14 | Two vocabularies and two id shapes: transcript `id` (UUID) vs cloud `eventId` (`evt_…`); session events vs attempt events | Swift spool, cloud | spool `evt_<seq>_<UUID>` fails the cloud id rule | `vectors/mapping/cases.json` |
| D15 | Cloud never recomputes payload hashes; ingest writes `previousHash` from its own DB instead of checking the Node's | kelvin-cloud | cloud evidence stays `unverified` | section 8 |
| D16 | Manifest anchors optional in Swift, required in Rust | | Swift accepts anchorless chained manifests if the chain verifies | |
| D17 | Payload `t`: strictly increasing (Swift) vs non-decreasing (Rust); unchecked | | | |

Spec docs that disagree with this one: the old landing/spec text saying the protocol has
no chain, "Session Verification Protocol", and comments that call the Live binary
transport WebRTC (it is the `KLVF` frame envelope over WebSocket). The documents of this
repository were corrected; the others live in their own repositories.

Section 7.4 (legacy-unchained capsules) is implemented by the reference verifier
(`legacyUnchained`, used by `verifyPackage` when the manifest has no anchors).

## 11. Conformance

A verifier conforms when, for every case in `vectors/transcripts/cases.json` and
`vectors/packages/cases.json`, it returns the expected result (accept with the same chain
head, event count and completeness gaps, or refuse; error code names are RECOMMENDED but
not required), and when its rfc8785 canonicalization reproduces every
`vectors/canonical-json/cases.json` `rfc8785` output. `node vectors/check.mjs` runs the
reference against all of them.

A writer conforms in rfc8785 mode when `vectors/transcripts/valid-rfc8785` is what it
writes for the payloads in `vectors/generate.mjs` (given the same ids), and every line
satisfies section 4.

## 12. Open questions

- v2 chain: hash the link (`H(previousHash || payloadBytes)`) so that the chain binds
  order without the manifest.
- Ed25519 strictness: kelvin-cli uses `verify_strict`, kelvin-node CryptoKit, the
  reference Node/OpenSSL. Small-order keys and non-canonical signatures were not probed.
- Whether the cloud should store segments for legacy lines as the lexical payload bytes or
  only accept rfc8785 uploads.
- The 8 MiB / 10 000-line budget for kelvin-cli packages.
