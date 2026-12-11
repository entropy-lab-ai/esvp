# ESVP v1: canonical JSON

This document defines which bytes an ESVP v1 `payloadHash` covers. It is part of the
ESVP v1 specification ([README.md](README.md)). The key words MUST, MUST NOT, SHOULD
and MAY are used as in RFC 2119.

Short version:

- Today two writers produce v1 transcripts, and they canonicalize differently. The
  Swift writer (kelvin-node, `EvidenceTranscript`) uses Foundation `JSONSerialization`.
  The Rust writer (kelvin-cli, `Record::event`) uses `serde_json`. Each one's verifier
  re-serializes with its own library, so each refuses some lines the other writes
  (section 6, D1 and D2).
- Both writers hash exactly the bytes they then write to the line, minus the chain
  members. So the legacy mode is verified **lexically**: remove the chain members from the
  line and hash what is left (section 3). This accepts every transcript either writer has
  produced (62 of 62 real chained transcripts, 48 of 48 Rust-sealed packages) without
  emulating either library.
- From now on, writers emit `"canonicalization":"rfc8785"` on every line. Payload bytes
  are then RFC 8785 (JCS), a definition any language can implement (section 4).

## 1. Terms

- **line**: one line of `transcript.jsonl` without its terminating LF. A JSON object.
- **chain members**: the top-level members `schemaVersion`, `id`, `sequence`,
  `previousHash`, `payloadHash`, and, in rfc8785 mode, `canonicalization`.
- **payload**: the line object without its chain members.
- **payload bytes**: the bytes whose SHA-256 is `payloadHash`.
- **mode**: `legacy` when the line has no `canonicalization` member, `rfc8785` when it
  has `"canonicalization":"rfc8785"`. Any other value is refused
  (`unsupported_canonicalization`). All lines of a transcript MUST have the same mode
  (`mixed_canonicalization`).

## 2. Parsing rules (both modes)

A verifier MUST parse each line as strict RFC 8259 JSON and MUST refuse the line when:

| Condition | Error code | Why |
|---|---|---|
| not a JSON object, trailing garbage, bad escape, unescaped control character | `malformed_line` | |
| a string or key containing a lone surrogate (escaped or not) | `malformed_line` | both shipped parsers refuse it |
| two members of one object with the same key (compared as code-point sequences) | `duplicate_key` | Foundation keeps the first, serde_json and `JSON.parse` keep the last: the same bytes mean two different events (D5) |
| a number whose IEEE 754 binary64 value is not finite (`1e400`, `-1e400`) | `non_finite_number` | serde_json refuses it; Foundation turns `-1e400` into -inf and its writer raises an Objective-C exception that aborts the process (D8) |

Nesting depth beyond 128 MAY be refused. Insignificant whitespace (space, tab, CR, LF
inside the line) is allowed by the parser; neither writer emits any.

## 3. Legacy mode: the lexical rule

**Normative.** In legacy mode the payload bytes are the line's own tokens with the five
chain members removed:

1. Parse the line (section 2) keeping, for every token, its exact source text: string
   tokens including their quotes and escapes as written, number tokens as written,
   `true`/`false`/`null`.
2. Remove the top-level members named `schemaVersion`, `id`, `sequence`, `previousHash`
   and `payloadHash` (all five MUST be present; `missing_chain_field` otherwise).
3. Emit the remaining value: objects as `{` + members joined by `,` + `}`, each member as
   the key's source text + `:` + the value; arrays as `[` + items joined by `,` + `]`;
   scalars as their source text. No whitespace anywhere. Member order is the order in the
   line.
4. The payload bytes are the UTF-8 encoding of the result.

`reference/esvp-v1.mjs` (`payloadBytes`, `emitRaw`) is the executable form.

**Why this is exact for both writers.** The Swift writer computes
`payload = JSONSerialization.data(object, [.sortedKeys, .withoutEscapingSlashes])` and
writes `line = JSONSerialization.data(object + chain members, same options)`. The Rust
writer computes `payload = serde_json::to_vec(e)` and writes
`line = (e + chain members).to_string()` with a `BTreeMap`-backed `Value`. In both, the
line is compact, the numbers and strings in the line are printed from the same in-memory
values as in the payload, and keys are sorted by a total order, so removing the chain
members from the line leaves exactly the payload bytes. Checked on every chained
transcript available on 2026-12-11: 48 Rust-sealed packages under
`kelvin-seal/benchmarks/` and 14 Swift transcripts (12 sealed) from a Kelvin Evidence
directory: 62 of 62 verify.

**Compatibility alternates.** A legacy-mode verifier MUST implement the lexical rule and
MAY additionally accept a line whose `payloadHash` equals the SHA-256 of its Foundation
re-serialization (section 5.1, what kelvin-node does today) or of its serde_json
re-serialization (section 5.2, what kelvin-cli does today). This keeps every transcript
that verifies today verifying after the change, including hand-made lines that only one of
the old paths accepts. The lexical rule alone already accepts every transcript the two
writers produced.

**What the lexical rule does not do.** It does not check that the line is in a canonical
form: a writer that emitted keys out of order or `1.00` instead of `1` would still verify,
as long as its hash covers what it wrote. This is not a weakening: the line bytes are bound
by `transcriptSHA256` in the signed manifest, and an unsigned transcript proves nothing
about its author either way. Writers MUST NOT rely on it; new writers use rfc8785 mode.

## 4. rfc8785 mode

**Normative.** In rfc8785 mode:

1. The payload bytes are the RFC 8785 (JSON Canonicalization Scheme) serialization of the
   payload (the line object without the six chain members), UTF-8 encoded.
2. The line itself MUST be byte-identical to the RFC 8785 serialization of the whole line
   object, chain members included (`non_canonical_line` otherwise). One event content
   therefore has exactly one line, whichever writer produced it.
3. `id` MUST be a lowercase hyphenated UUID string.

RFC 8785 in one paragraph: no whitespace; object members sorted by their keys compared as
sequences of UTF-16 code units; strings escaped only for `"`, `\` and U+0000 to U+001F
(`\b \f \n \r \t` short forms, others `\u00xx` in lowercase hex), everything else
(including `/`, U+007F, U+2028, U+2029 and all non-ASCII) as raw UTF-8; numbers as
ECMAScript `Number.prototype.toString` prints the binary64 value (shortest round-trip
digits; plain notation for 1e-7 <= |x| < 1e21, otherwise `de±x`; `-0` prints `0`;
integral values have no `.0`); `true`, `false`, `null` literally.

Writer constraints (rfc8785 mode):

- Integers MUST be within ±(2^53 − 1); larger values are written as strings. (JCS would
  print 9007199254740993 as 9007199254740992; the line could not be canonical.)
- Numbers MUST be finite. `-0` SHOULD NOT be written (it canonicalizes to `0`).
- No string and no key may start with U+FEFF; writers strip it (the Rust writer already
  does for values). Foundation drops it while parsing, so a Swift verifier would otherwise
  see different bytes; with rule 2 such a line is refused as non-canonical anyway.
- Keys MUST be unique and valid Unicode; ASCII keys are RECOMMENDED.

Implementer notes:

- TypeScript/JavaScript: `JSON.stringify` on strings and numbers already produces the
  RFC 8785 forms; sort keys with the default string comparison (UTF-16 code units).
- Rust: parse with `serde_json` feature `float_roundtrip` (the default parser is not
  correctly rounded, see D4), print floats in ECMAScript form, or use an RFC 8785 crate.
- Swift: `JSONSerialization` parses `0.0000012345678901234567` (18+ mantissa digits) as
  `NSDecimalNumber`; convert to `Double` before printing. Print `Double` with its
  shortest digits (`description`) and rewrite the exponent form to ECMAScript's. Do not
  use `.sortedKeys` (section 5.1 shows it is a collation, not a code-unit order).

## 5. The two legacy dialects, exactly

These sections describe what each library does, so that a verifier MAY implement the
compatibility alternates of section 3 and so that the divergences are on record. All
claims are backed by `vectors/canonical-json/cases.json` (99 inputs, outputs recorded from
the real libraries by `vectors/probes/`).

### 5.1 Foundation (Swift `JSONSerialization`, macOS 27.3, Swift 6.4.2)

Writer and verifier: `JSONSerialization.jsonObject(with:)`, then
`JSONSerialization.data(withJSONObject:options: [.sortedKeys, .withoutEscapingSlashes])`.

Parsing:

- Integer tokens (no `.`, no exponent) that fit in Int64, or in UInt64 when non-negative,
  become exact integers. `-0` becomes the integer 0.
- Other number tokens: let D be the number of digits in the mantissa after dropping the
  leading zeros of the integer part (so `0.0027` counts `0027`). If D >= 18 the value
  becomes an `NSDecimalNumber` (exact decimal, at most 38 significant digits), otherwise a
  binary64 `Double` (correctly rounded). Examples: `0.12345678901234567` (D=17) is a
  Double, `0.123456789012345678` (D=18) and `0.002730784828776734` (D=18) are decimals,
  `1.00000000000000000` (D=18) is a decimal, `1.0000000000000000` (D=17) a Double.
- A leading U+FEFF is removed from every string and every key.
- Duplicate keys: the first value is kept.
- Bridging to Swift `[String: Any]` merges keys that are canonically equivalent in
  Unicode (`"é"` U+00E9 and `"é"`), keeping one of the two values (case c074).
- `1e400` is a parse error; `-1e400` parses to -infinity and the writer then raises an
  uncatchable Objective-C exception (process abort).

Serialization:

- Keys sorted with `NSString.compare(_:options:[.numeric, .caseInsensitive,
  .widthInsensitive, .forcedOrdering], range:, locale: NSLocale.system)`: the root-locale
  collation, independent of the user's locale (checked with en_US, pt_BR, tr_TR, sv_SE,
  cs_CZ, ja_JP). Consequences: `a` < `A` < `b` < `B`; `x2` < `x10`; `" "` < `_` < `-` <
  `.` < digits < letters; `ä` sorts next to `a`; `session_id` < `sessionid` < `sessionID`;
  `a_` < `a0` (byte order says the opposite).
- Strings: `"` and `\` escaped; U+0000 to U+001F as `\b \f \n \r \t` or `\u00xx`
  (lowercase); `/` not escaped (because of `.withoutEscapingSlashes`); everything else raw
  UTF-8, including U+007F and U+2028/U+2029.
- Integers: plain decimal. Decimals: exact decimal digits, never an exponent
  (`100000000000000000000e-2` prints `1000000000000000000`).
- Doubles: C `printf("%.17g")`. `0.1` prints `0.10000000000000001`, `881.2` prints
  `881.20000000000005`, `1.0` prints `1`, `-0.0` prints `-0`, `1e21` prints `1e+21`,
  `2.5e-5` prints `2.5000000000000001e-05`.

### 5.2 serde_json 1.0.154 (default features, number formatting by zmij 1.0.23)

Verifier: `serde_json::from_str::<Value>` then `serde_json::to_vec`. The writer hashes
`to_vec` of its in-memory `Value` without parsing.

Parsing:

- Integer tokens that fit in i64 (negative) or u64 stay exact integers; larger ones become
  f64. `-0` becomes the float -0.0.
- Other numbers become f64 through serde_json's default parser, which is **not correctly
  rounded** without the `float_roundtrip` feature: it is exact for mantissas of at most 15
  significant digits with a decimal exponent within ±22, and can be off by one unit in the
  last place otherwise (`3842.9893842989004` parses to a neighbour and prints
  `3842.989384298901`).
- Strings are kept as written (no BOM removal). The Rust writer itself removes a leading
  U+FEFF from string values (not from keys) before hashing.
- Duplicate keys: the last value is kept.
- Non-finite numbers are refused ("number out of range").

Serialization:

- Keys sorted by their UTF-8 bytes (equal to code-point order).
- Strings: same escaping as 5.1.
- Integers: plain decimal. Floats: shortest round-trip digits; plain notation when the
  decimal exponent E of the first digit satisfies -5 <= E <= 15, with `.0` appended to
  integral values (`1.0`, `100.0`, `-0.0`); otherwise `d[.ddd]e±x` with no exponent
  padding (`1e-6`, `1e+20`, `1.2345678901234567e+20`).

Consequence of the lossy parser: the Rust writer and the Rust verifier disagree on about
12% of arbitrary f64 values (24 877 of 200 000 in `probes/rust/src/bin/selfcheck.rs`):
the writer prints the true shortest form, the verifier re-parses it to a neighbouring
double and prints that. Kelvin's writers only emit floats rounded to 0.1 or 0.001 today,
so no real package is affected.

### 5.3 Where the three forms meet

For a payload whose keys are ASCII lowercase letters and `_` only, with no two keys where
one is a digit-extended form of another, and whose numbers are integers within ±2^53 or
binary fractions with few digits (`0.5`, `0.25`, `700.5`), the Foundation, serde_json and
RFC 8785 bytes are identical. That is why `valid-rust-serde-portable` verifies everywhere
and why `valid-rfc8785` has the same chain head as `valid-rust-serde`.

## 6. Divergences

Probe evidence: `vectors/canonical-json/cases.json` (byte outputs) and
`vectors/observed.json` (what kelvin-node and kelvin-cli do with every vector).

| # | Divergence | Effect today | Vector |
|---|---|---|---|
| D1 | Floats written by Rust in shortest form; Foundation re-prints `%.17g` | kelvin-node refuses 3 of 48 real Rust-sealed packages (`mai-ui-1209-v2`, `decision.latency_ms` such as 881.2, 19 events) | `valid-rust-serde`, `sealed-rust-serde`, c089 |
| D2 | Floats written by Swift in `%.17g`; serde_json re-prints shortest | 2 of 12 real Swift capsules (3 events, tap `x`/`y` such as 601.66666666666674) fail any serde/JCS re-serialization; kelvin-cli does not verify Swift packages so it is invisible today | `valid-swift-foundation`, c090, c091 |
| D3 | Key order: root collation (Foundation) vs UTF-8 bytes (serde) vs UTF-16 units (JCS) | none in real data; any key pair with case, digits, punctuation or non-ASCII differences diverges | c059 to c064, c075 to c080 |
| D4 | Numbers: `1.0`/`1`, `-0`, ints above u64, 18+ digit decimals, serde lossy parse | Rust verifier can refuse its own writer's floats | c003 to c035, c081 to c098 |
| D5 | Duplicate keys: first wins vs last wins | kelvin-cli accepts a transcript whose terminal event has `status` "failed" then "ok" | `invalid-duplicate-key-verdict`, c065 |
| D8 | Non-finite numbers | kelvin-node aborts (SIGABRT) on `-1e400` | `invalid-number-overflow`, c093 |
| D9 | Leading U+FEFF stripped by Foundation only | kelvin-node refuses, kelvin-cli accepts | `divergent-legacy-bom-kept`, c051 to c054 |
| D10 | Canonically equivalent keys merged by Swift dictionaries | data loss in kelvin-node's view of the payload | c074 |

D6, D7 and D11 to D17 are about chain and package rules, not bytes; see README.md
section 10.
