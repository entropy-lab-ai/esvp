#!/bin/sh
# Rebuilds the cross-language probes and the writer emulators, re-records the canonical-JSON
# results, regenerates every vector and checks them.
#
#   sh probes/run.sh                 (from protocols/esvp/v1/vectors)
#
# Needs: macOS with Swift (Foundation's JSONSerialization is the system one), cargo with
# network or a warm registry, Node >= 20. Optional: KELVIN_NODE / KELVIN_CLI to record
# observed.json (see check.mjs).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
build=${ESVP_PROBE_BUILD:-$(mktemp -d)}
mkdir -p "$build"
swiftc -O "$here/probes/swift/canonical-probe.swift" -o "$build/canonical-probe"
swiftc -O "$here/probes/swift/writer.swift" -o "$build/swift-writer"
(cd "$here/probes/rust" && CARGO_TARGET_DIR="$build/rust" cargo build --release --locked -q)
"$build/canonical-probe" "$here/probes/results/canonical-inputs.jsonl" > "$here/probes/results/canonical-swift.jsonl"
"$build/rust/release/esvp-v1-rust-probe" "$here/probes/results/canonical-inputs.jsonl" > "$here/probes/results/canonical-rust.jsonl"
cd "$here"
node generate-canonical.mjs
ESVP_SWIFT_WRITER="$build/swift-writer" ESVP_RUST_WRITER="$build/rust/release/writer" node generate.mjs
if [ -n "${KELVIN_NODE:-}${KELVIN_CLI:-}" ]; then node check.mjs --observe; else node check.mjs; fi
