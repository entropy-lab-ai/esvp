# ESVP: Entropy Session Virtualization Protocol

Open source home for ESVP, the **Entropy Session Virtualization Protocol**: the transcript
protocol, the reference runtime and the public reference server maintained by Entropy Lab.

An ESVP session is a JSONL transcript of what happened on a device (session start, actions,
checkpoints, artifacts, session end). Two versions exist:

- **v1** (current, [`protocols/esvp/v1/README.md`](protocols/esvp/v1/README.md)): every line
  carries a SHA-256 hash chain (`schemaVersion`, `id`, `sequence`, `previousHash`,
  `payloadHash`, and `canonicalization: "rfc8785"` for lines written from now on), the event
  vocabulary is open (Kelvin's `screen`, `action_selected`, `action_observed`,
  `action_failed`, `stale_discard`, `finish_refused`, `answer_proposed`, `decision`,
  `decision_config` among others), and a session can be sealed in a capsule
  (`capsule.json` + Ed25519 `capsule.sig`). Kelvin writes v1.
- **v0** ([`protocols/esvp/v0/schema.json`](protocols/esvp/v0/schema.json)): five event types,
  no chain. Still read and validated; the reference server can still write it on request.

This repository is the public layer:

- protocol specification, schemas, reference verifier and cross-language test vectors
- reference runtime (replay, validation, the v1 writer and verifier)
- public workers and device backends, including the `kelvin` executor
- `esvp-server-reference`, the HTTP server for the public contract
- docs app for protocol and integration documentation

This repository is not the private Entropy Lab product. Product-only control-plane logic,
internal heuristics, and workspace code stay outside of this repo.

## Repository layout

- `protocols/esvp/v1/`: v1 specification, canonical JSON rules, JSON Schema, reference
  verifier (`reference/esvp-v1.mjs`) and test vectors (`vectors/`)
- `protocols/esvp/v0/`: v0 schema and examples
- `runtime/reference/`: replay, v0 validator, v1 writer and verifier (`v1.js`), the
  `esvp-validate` CLI (`validate-cli.js`)
- `workers/`: executors (`adb`, `ios-sim`, `fake`, `kelvin`) and shared storage helpers
- `esvp-server-reference/`: public HTTP server implementation
- `docs/reference/`: markdown reference material
- `apps/docs/`: documentation website
- `test/`: `node --test` suites

## Quick start

Requirements:

- Node.js `>=20`
- `adb` for Android device discovery
- `xcrun` for `ios-sim`
- the Kelvin CLI (`kelvin`, built from kelvin-seal/cli) for the `kelvin` executor

Run the reference server (writes v1 transcripts):

```bash
npm run server:reference
```

Validate a transcript (v0 or v1) or a sealed Kelvin capsule folder:

```bash
npm run validate -- runs/<session>/transcript.jsonl --session-id <session> --status ok
npm run validate -- path/to/kelvin-package --trusted-key key.pub   # key.pub: output of `kelvin key`
```

Exit code 0 means valid, 1 invalid, 2 usage error; the result is one JSON object. Trust in a
capsule never comes from the capsule itself: pass the public keys you accept.
`--allow-untrusted` checks a capsule against its own key and says `trusted: false`.

Run the tests and the protocol vectors:

```bash
npm test
npm run protocol:check
```

Run the docs locally:

```bash
npm install
npm run docs:dev
```

## Running sessions through Kelvin

The `kelvin` executor runs an ESVP session's Android actions through the Kelvin CLI and
returns Kelvin's sealed capsule as ESVP artifacts:

```bash
export KELVIN_BIN=/path/to/kelvin
npm run server:reference
curl -X POST localhost:8787/sessions -H 'content-type: application/json' \
  -d '{"executor":"kelvin","deviceId":"emulator-5554","meta":{"appId":"com.example.app"}}'
```

See [`esvp-server-reference/README.md`](esvp-server-reference/README.md#executor-kelvin) for
the supported actions and settings.

## Publish boundary

Public here:

- protocol schema and specification
- session, replay, artifacts, network contract
- reference server and public workers
- docs and integration examples

Private elsewhere:

- Entropy Lab workspace and portal
- product-specific scheduling or operating heuristics
- enterprise auth and operations
- private debugging or classification logic

## Current package direction

- docs app: `apps/docs`
- reference server package: `@entropylab/esvp-local`

If you want to publish under another npm scope later, update the package metadata after the scope exists.
