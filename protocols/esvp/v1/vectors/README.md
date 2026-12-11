# ESVP v1 test vectors

Cross-language vectors for [the ESVP v1 specification](../README.md). Everything here is
generated; edit the generators, not the outputs.

| Path | Content |
|---|---|
| `transcripts/cases.json` | 21 transcript cases: name, path, dialect, expected result (reference verifier) |
| `transcripts/<case>/` | `transcript.jsonl`, the artifact files its events bind, and a `report.json` so kelvin-cli can run on it with `--allow-unsigned` |
| `packages/cases.json` | 9 sealed packages and their expected results against `keys/test-seal-key.pub` |
| `packages/<case>/` | `capsule.json`, `capsule.sig` and the package files |
| `canonical-json/cases.json` | 99 inputs with the exact bytes and SHA-256 of their Foundation, serde_json and RFC 8785 forms |
| `mapping/cases.json` | transcript line to cloud `ESVPEvent`, and `id` to `eventId` cases |
| `contracts-fixtures-v1/` | copy of kelvin `contracts/fixtures/v1` (identical in kelvin-cloud), with its `MANIFEST.sha256` |
| `keys/` | Ed25519 key pairs generated for these vectors only (see below) |
| `observed.json` | what the shipped verifiers do with every case (kelvin-node and kelvin CLI) |
| `probes/` | the Swift and Rust programs that recorded library behaviour and emulate both writers |
| `generate.mjs`, `generate-canonical.mjs`, `check.mjs` | generators and checker |

## Dialects

- `foundation`: written byte for byte like the Swift writer (`probes/swift/writer.swift`
  mirrors `EvidenceTranscript.chainSealedLine`).
- `serde`: written byte for byte like the Rust writer (`probes/rust/src/bin/writer.rs`
  mirrors `Record::event`; serde_json 1.0.154 pinned by `Cargo.lock`).
- `rfc8785`: the new mode, written by `generate.mjs`.

## Expected results

`expect` in each `cases.json` is the normative result: either
`{ok: true, mode, events, chainHead, sessionComplete, gaps}` or
`{ok: false, code, line}`. Transcript cases are checked with the expectation
`{sessionId: expectedSessionId, status: "ok"}`; package cases take the expectation from
their manifest. Error code names follow the specification; a conforming verifier must
agree on accept/refuse, chain head, event count and gaps, and should agree on the code.

Valid cases worth knowing:

- `valid-rust-serde` contains every Kelvin event type and the float `latency_ms: 881.2`.
  Reference and kelvin-cli accept it; kelvin-node refuses it (divergence D1).
- `valid-swift-foundation` has Foundation floats (`601.66666666666663`,
  `0.29999999999999999`). Reference and kelvin-node accept it; a serde_json verifier
  refuses it (D2).
- `valid-rust-serde-portable` is the same session with portable numbers; every verifier
  accepts it. The single-defect `invalid-*` cases are derived from it, so each one isolates
  its defect in every verifier.
- `valid-rfc8785` is the new mode. Same payload bytes, hence the same chain head, as
  `valid-rust-serde`. Every verifier released before this specification refuses it.
- `valid-truncated-incomplete`, `valid-head-cut-incomplete`: intact chains of incomplete
  sessions (gaps `not_terminated`, `not_started`).

## Keys

`keys/test-seal-key.json` and `keys/other-test-seal-key.json` hold an Ed25519 seed and
public key **generated for these vectors and published on purpose**. They sign nothing but
`packages/`. Never trust them for real evidence. `*.pub` holds the base64 public key in the
format both `kelvin verify --trusted-key` and `kelvin-node verify-transcript
--trusted-key` read.

## Running

```sh
node check.mjs                    # every vector against ../reference/esvp-v1.mjs
sh probes/run.sh                  # rebuild probes, re-record library outputs, regenerate, check
KELVIN_NODE=/path/kelvin-node KELVIN_CLI=/path/kelvin node check.mjs --observe
                                  # re-record observed.json (temporary HOME and KELVIN_SEAL_DIR)
```

`probes/run.sh` needs macOS with Swift (the Foundation results are those of the system
`JSONSerialization`; recorded on macOS 27.3 with Swift 6.4.2), cargo and Node >= 20.
Generation is deterministic: ids derive from the case name, keys are reused from `keys/`,
Ed25519 signatures are deterministic and timestamps are fixed.
