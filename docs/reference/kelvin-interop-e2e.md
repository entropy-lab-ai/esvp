# ESVP v1 ↔ Kelvin interop, end to end (2026-12-11)

This records one end-to-end proof that the Entropy Session Virtualization Protocol (ESVP) v1
and Kelvin interoperate. A real Android run was sealed by the Rust Kelvin CLI, and the same
capsule was checked by all four independent verifiers. Then the same capsule was tampered
with in five ways, and every verifier refused every variant. Finally, an ESVP session was
driven through `esvp-server-reference` with the `kelvin` executor.

Spec: `protocols/esvp/v1/README.md`. No production key was used anywhere: every run used a
temporary `HOME` and `KELVIN_SEAL_DIR`, and every verification passed an explicit
`--trusted-key`.

## Builds under test

| component | source | binary |
|---|---|---|
| Rust CLI `kelvin` 0.2.0 (writer + `kelvin verify` + `kelvin esvp validate`) | kelvin-seal `esvp-interop-1211` @ `c0e4ee4`, `cli/` with no local changes | lab: `docker run --rm --cpus 6 rust:1 … cargo build --release -j 6 --locked`, sha256 `3449d523…eaa09`; Mac: `cargo build --release`, sha256 `151a72e7…581a5` |
| Swift verifier `kelvin-node verify-transcript` (`ESVPTranscriptVerifier`) | kelvin `esvp-interop-1211-swift` @ `bb853e7`, built from `git archive HEAD` (so no uncommitted working-tree change is included) | `swift build -c release --product kelvin-node`, sha256 `07125a25…dcbf4` |
| esvp validator `runtime/reference/validate-cli.js` (+ `esvp-server-reference`, `workers/kelvin`) | esvp `esvp-interop-1211` @ `e05ed60` | Node 26 on the Mac; Node 22.20.0 (official tarball, SHA-256 checked) on the lab PC |
| kelvin-cloud contracts verifier `packages/contracts/src/esvpVerify.ts` | kelvin-cloud `esvp-interop-1211` @ `51538a9` | Run from source with Node 26 type stripping, plus a 10-line resolve hook that maps `./x.js` to `./x.ts`. `verifyEsvpCapsule(files, [trustedKey], {requireEveryArtifact:true})`, or `verifyEsvpTranscript` for a bare transcript. |

Device: Android emulator `emulator-5554` (AVD AndroidWorldAvd, Pixel 6, API 33) on the lab PC.
App: `com.android.settings`. Kelvin's persistent observer was used, as the APK that was already
installed on the device (pulled with `adb pull`, so no reinstall changed its signer).

## 1. Sealed Android journey (no model)

The Rust scripted mode (`--scenario`) cannot tap the Settings rows, because it only targets
clickable nodes that carry their own label. In Settings the label sits on a child
`TextView`. So the journey ran as `--journey` with a deterministic `--policy` process. This
uses no model and no network. Kelvin offers each row as a `list_row` option
(`"Network & internet · Mobile, Wi‑Fi, hotspot"`), and the policy picks it by label.

`settings-journey.yaml`:

```yaml
tests:
  - id: esvp-e2e-settings
    displayName: Open Network & internet, then Internet
    steps:
      - goal: Open Network & internet
        finalScreenAssertion: The Network & internet page is shown with Airplane mode
      - goal: Open Internet
        finalScreenAssertion: The Internet page is shown with Network preferences
```

`settings-policy.py` (the JSONL protocol of `kelvin run --policy`):

```python
#!/usr/bin/env python3
import json, sys
PLAN = {"Open Network & internet": ("Network & internet", "Airplane mode"),
        "Open Internet": ("Internet", "Network preferences")}
for line in sys.stdin:
    req = json.loads(line)
    target, marker = PLAN[req["goal"]]
    labels = {f.get("label") for f in req.get("visible", [])}
    choice = "wait"
    if marker in labels:
        choice = "done"
    else:
        for o in req.get("options", []):
            lab = o.get("label") or o.get("tap") or ""
            if lab == target or lab.startswith(target + " · ") or lab.startswith(target + ","):
                choice = o["id"]; break
    print(json.dumps({"choice": choice, "usage": None}), flush=True)
```

Run (lab PC, `E=~/kelvin-prod-1209/esvp-e2e`):

```bash
. ~/kelvin-prod-1209/env.sh
adb -s emulator-5554 shell am force-stop com.android.settings
adb -s emulator-5554 shell input keyevent KEYCODE_HOME
HOME=$E/home KELVIN_SEAL_DIR=$E/sealdir $E/bin/kelvin run \
  --journey $E/settings-journey.yaml --package com.android.settings \
  --policy $E/settings-policy.py --agent-budget 12 \
  --observer-apk $E/observer-installed.apk --device emulator-5554 --output $E/run2
HOME=$E/home KELVIN_SEAL_DIR=$E/sealdir $E/bin/kelvin key > $E/e2e-seal-key.json   # public key only
```

Result: `passed:true`, 2/2 steps, 2 taps, 7 policy calls, 4.3 s. The package was sealed
with 10 files. The transcript has 17 events in legacy mode (no `canonicalization` member,
which is the writer default), with chain head `ac03d42b…dc6fecc5`. `capsule.json` has
sha256 `d78785e7…a7d1fb`. The capsule was copied to the Mac with `rsync`.

A second run of the same journey with `KELVIN_ESVP_CANONICALIZATION=rfc8785` also passed:
17 events, every line `"canonicalization":"rfc8785"`, chain head `cb170fe8…ad4f3dd8`.

## 2. One capsule, four verifiers

```bash
K=e2e-seal-key.json; P=e2e-seal-key.pub   # P = public_key_base64 of K, one line
kelvin verify capsule --trusted-key $K
kelvin esvp validate capsule --trusted-key $K
kelvin-node verify-transcript capsule --trusted-key $P
node esvp/runtime/reference/validate-cli.js capsule --trusted-key $K
node --import ./ts-hook.mjs cloud-verify.mjs capsule --trusted-key $K   # kelvin-cloud esvpVerify.ts
```

| capsule | Rust `kelvin verify` | Rust `esvp validate` | Swift `verify-transcript` | esvp `validate-cli` | cloud `esvpVerify.ts` |
|---|---|---|---|---|---|
| Rust writer, legacy mode (Android run above) | PASS (`profile:kelvin-cli`, 17 events) | PASS (complete, anchored) | PASS (`verificationStatus:verified`, `sessionComplete:true`) | PASS (`seal:trusted`, `profile kelvin-cli ok`) | PASS (`anchored`, `mode:legacy`, complete) |
| Rust writer, `rfc8785` mode (second run) | PASS | PASS (`mode:rfc8785`) | PASS | PASS | PASS |
| Kelvin capsule returned by the ESVP server (§4) | PASS | PASS | PASS | PASS | PASS |

Other directions:

| capsule | verifier | result |
|---|---|---|
| Real Swift iOS capsule from `kelvin-node` (Kelvin Evidence Fixture app, 2026-09-23, 15 sealed files, 3 events, status `failed`, legacy chain with anchors) | Rust `kelvin verify` | PASS (`profile:esvp`, `chained:true`, `anchored:true`, `session_complete:true`) |
| same | Rust `kelvin esvp validate` | PASS |
| Vector `vectors/packages/sealed-swift-foundation` (test key) | Rust `kelvin verify` and `kelvin esvp validate` | PASS (8 events, ios) |
| Rust benchmark package `kelvin-seal/benchmarks/mai-ui-1209-v2/evidence/00-ExpenseDeleteSingle/kelvin` (47 events, `decision.latency_ms` floats such as 881.2), bench key `bench-seal-public-key.txt` | esvp `validate-cli` | PASS (`seal:trusted`, `profile kelvin-cli ok`) |
| The 3 mai-ui-1209-v2 packages that the old `kelvin-node` refused (D1) | Swift `verify-transcript` @ `bb853e7`, and cloud | PASS on all 3 (47/76/21 events): D1 is closed by the legacy lexical-strip rule |

Caveat for the real Swift capsule: its trusted key is the `public_key_base64` from its own
`capsule.sig`, written to a file. That proves the seal, the files and the chain. It does not
prove who sealed the capsule, because the installation pin was deliberately not read.

## 3. Tamper tests

The variants were built from the sealed legacy capsule of §1, with every other file left
unchanged:

| variant | edit |
|---|---|
| T1 flip | one byte in the payload of line 1 (`"name":"launch"` → `"launck"`); chain members untouched |
| T2 drop last | the terminal `session_finished` line removed |
| T3 reorder | lines 1 and 2 swapped |
| F1 forged, old signature | T1, then the whole chain recomputed (`sequence`, `previousHash`, `payloadHash`), and `capsule.json` updated (`transcriptSHA256`, artifact sha256/bytes, `esvpChainHead`, `esvpEventCount`). `capsule.sig` kept. |
| F2 forged, re-signed | F1, then `capsule.sig` re-signed with the published TEST ONLY `vectors/keys/other-test-seal-key` |

### Capsule level: every verifier refuses every variant

| variant | Rust `kelvin verify` | Rust `esvp validate` | Swift `verify-transcript` | esvp `validate-cli` | cloud `esvpVerify.ts` |
|---|---|---|---|---|---|
| T1 flip | FAIL, exit 2, `Artifact mismatch: transcript.jsonl` | FAIL `artifact_mismatch` | FAIL `artifact failed integrity verification: transcript.jsonl` | FAIL `artifact_mismatch` | FAIL `artifact_mismatch` |
| T2 drop last | FAIL, exit 2, `Artifact mismatch` | FAIL `artifact_mismatch` | FAIL (integrity) | FAIL `artifact_mismatch` | FAIL `artifact_mismatch` |
| T3 reorder | FAIL, exit 2, `Artifact mismatch` | FAIL `artifact_mismatch` | FAIL (integrity) | FAIL `artifact_mismatch` | FAIL `artifact_mismatch` |
| F1 forged, old signature | FAIL, exit 2, `manifest was changed after sealing` | FAIL `bad_signature` | FAIL `signature does not match the trusted Kelvin identity` | FAIL `bad_signature` | FAIL `bad_signature` |
| F2 forged, re-signed | FAIL, exit 2, `sealed by key ca57d4b5…, which is not a trusted key` | FAIL `untrusted_key` | FAIL (signature vs trusted identity) | FAIL `untrusted_key` | FAIL `untrusted_key` |

### Bare transcript (no capsule): what the chain alone proves

`kelvin verify` needs a package, so it has no column here.

| variant | Rust `esvp validate` | Swift `verify-transcript` | esvp `validate-cli --require-complete` | cloud `verifyEsvpTranscript` |
|---|---|---|---|---|
| baseline | PASS | PASS (`loose-chain-only`) | PASS | PASS |
| T1 flip | FAIL `payload_hash_mismatch` line 1 | FAIL `line 1 declares payloadHash … but the payload hashes to …` | FAIL `payload_hash_mismatch` line 1 | FAIL `payload_hash_mismatch` line 1 |
| T3 reorder | FAIL `sequence_not_dense` line 1 (expected 1, found 2) | FAIL `line 1 has sequence 2, expected 1` | FAIL `sequence_not_dense` line 1 | FAIL `sequence_not_dense` line 1 |
| T2 drop last | exit 0, gap `not_terminated` (also with `--session-id`/`--status ok`) | exit 0, `sessionComplete:false`, gap named | **FAIL** `incomplete_session: not_terminated` | ok, gap `not_terminated` |
| F1/F2 re-chained | PASS | PASS | PASS | PASS |

This is the behaviour the spec describes (§5), not a defect. A truncated transcript still
has a valid chain, and so does one whose chain was recomputed, because `payloadHash` does not
cover the link. All four verifiers report the gap, but only `validate-cli` turns it into a
non-zero exit. What binds the transcript is the signed manifest (`transcriptSHA256` and the
`esvpChainHead`/`esvpEventCount` anchors) under a trusted key, which is why every capsule-level
row above fails. A bare transcript is never evidence on its own.

## 4. ESVP server path with the `kelvin` executor

The server ran on the lab PC, bound to loopback only, on port 8787, with a random 32-byte
token kept in a mode-600 file. The token was never printed.

```bash
export HOME=$E/home KELVIN_SEAL_DIR=$E/sealdir
export KELVIN_BIN=$E/bin/kelvin KELVIN_TRUSTED_KEYS=$E/e2e-seal-key.json ESVP_TRUSTED_KEYS=$E/e2e-seal-key.json
export KELVIN_AGENT_BUDGET=16 ESVP_SERVER_ROOT_DIR=$E/server-runs ESVP_SERVER_API_TOKEN=$(cat $E/server-token)
node esvp-server-reference/cli.js --host 127.0.0.1 --port 8787
```

Client sequence, with every request carrying `Authorization: Bearer <token>`:

1. `GET /sessions` without a token returned **401**.
2. `POST /sessions` `{"executor":"kelvin","deviceId":"emulator-5554","meta":{"appId":"com.android.settings","goal":"…"}}` returned **201** `sess-anrg0siz`.
3. `POST /sessions/:id/actions`:
   - `tap {x:540,y:885}` (Network & internet)
   - `getUITree` (through `kelvin inspect`), parsed to find the Internet row at y=676
   - `tap {x:540,y:676}`
   - `back`
   - `screenshot`

   Each returned 200.
4. `POST /sessions/:id/finish` returned 200, status `finished`.
5. `GET /sessions/:id/verification` returned `ok:true`, `problems:[]`:
   - session transcript: v1, `mode:rfc8785`, 11 events, complete, `anchor.ok`;
   - 4/4 artifacts matched;
   - capsule `kelvin/capsule.json`: `seal:trusted`, legacy chain of 29 events, complete, `profile kelvin-cli ok`.
6. `GET /sessions/:id/transcript?format=jsonl` returned the exact bytes. `GET /sessions/:id/artifacts` and `…/artifacts/kelvin/<file>` returned all 13 sealed files.

The Kelvin transcript records the three device actions with pixel-exact coordinates:
`tap {x:540,y:885}`, `tap {x:540,y:676}` and `back`. Each one is followed by
`action_observed`, and the run ends with `checkpoint` and `session_finished ok`. Once fetched
to the Mac, the Kelvin capsule passed all five verifier commands (table in §2). The ESVP
session transcript, written by the Node server in RFC 8785 form, passed the four
bare-transcript verifiers: Rust, Swift, esvp and cloud.

## Findings

1. **Executor clock (`workers/kelvin/executor.js`, `nextT`).** This bug predates the run.
   `t` is `max(lastT, Date.now() - startedAtMs)`. During the session the lab PC's wall clock
   jumped ahead by about 46 minutes and came back; WSL logged 1572 "Time jumped backwards"
   events. From `back` onwards, every ESVP event got `t = 2785754` in a session of about
   9 s. The chain is still valid, but the timeline is false. The Kelvin transcript, which uses
   Rust `Instant`, was not affected. Fix: take `t` from a monotonic clock
   (`performance.now()` or `process.hrtime.bigint()`).
2. **Exit codes for an unterminated bare transcript differ.** Only `validate-cli` exits
   non-zero. `kelvin esvp validate`, `kelvin-node verify-transcript` and
   `verifyEsvpTranscript` report the gap and succeed, and Rust does so even with
   `--status ok`. This is spec-conformant (completeness is a separate level), but a CI that
   only reads exit codes would pass a truncated loose transcript. Consider a
   `--require-complete` flag in Rust and Swift.
3. **The Rust scripted mode cannot tap a list row** whose label is on a child node. This
   affects every Settings row. The `--journey` + `--policy` path, which offers `list_row`
   options, works.
4. **Observer APK.** A build that differs from the one installed fails with
   `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, and `--reuse-installed-apk` needs `--apk`. The
   workaround here was to pull the installed APK and pass it back.
5. **The kelvin-cloud verifier has no CLI.** It was run from TypeScript source through a
   resolve hook (Appendix). This is enough for a proof, but not a tool for operators.

## Kelvin dogfood scorecard

- Direction: 100% Kelvin. Every tap, back, observation, checkpoint and seal went through
  `kelvin run`, either the policy path or the ESVP executor through `--decision openai`.
- Fallbacks:
  - `adb shell am force-stop` + `input keyevent HOME`, ×3, before each run → there is no
    "force-stop without clearing data" in `kelvin run`;
  - `adb pull` of the observer APK, ×1 → finding 4.
- Tokens: 0 model calls. The policy is deterministic, and the ESVP client played the chooser.
- ESVP: every capsule sealed and signed (Ed25519, test key), with the chain verified by 4
  independent implementations.
- Hardware: not sampled in this run.

## Appendix: harness pieces

`ts-hook.mjs`, which loads kelvin-cloud TypeScript under Node 26:

```js
import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && spec.endsWith(".js") && ctx.parentURL?.startsWith("file:")) {
    const ts = new URL(spec.slice(0, -3) + ".ts", ctx.parentURL);
    if (!existsSync(fileURLToPath(new URL(spec, ctx.parentURL))) && existsSync(fileURLToPath(ts))) return next(ts.href, ctx);
  }
  return next(spec, ctx);
}`));
```

`cloud-verify.mjs` reads every file of the capsule into a `Map<path, Uint8Array>` and calls
`verifyEsvpCapsule(files, [public_key_base64], {requireEveryArtifact: true})`. For a file
it calls `verifyEsvpTranscript(bytes, {expecting: {}})` instead. It prints the result, and
exits 1 unless `ok`.

The tamper generator uses `payloadBytes` and `GENESIS_HASH` from
`protocols/esvp/v1/reference/esvp-v1.mjs` to recompute the chain for F1/F2. It re-signs F2
with Node's `crypto.sign(null, manifestBytes, ed25519Key)`, using the published test seed.
