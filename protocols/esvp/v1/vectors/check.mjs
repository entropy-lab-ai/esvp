// Checks every vector against the reference verifier, and optionally records what the
// shipped verifiers do with them.
//
//   node check.mjs                       reference only; exit 1 on any mismatch
//   KELVIN_NODE=<kelvin-node> KELVIN_CLI=<kelvin> node check.mjs --observe
//                                        also runs `kelvin-node verify-transcript` (Swift)
//                                        and `kelvin verify` (Rust) and writes observed.json
//
// --observe never touches a real installation: both tools run with HOME and
// KELVIN_SEAL_DIR pointed at an empty temporary directory, and trust is always given
// explicitly with --trusted-key keys/test-seal-key.pub.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esvp from "../reference/esvp-v1.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const load = (p) => JSON.parse(readFileSync(join(here, p), "utf8"));
const transcripts = load("transcripts/cases.json").cases;
const packages = load("packages/cases.json").packages;
const trusted = readFileSync(join(here, "keys", "test-seal-key.pub"), "utf8").trim();
let failures = 0;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
for (const c of transcripts) {
  let got;
  try {
    const r = esvp.verifyTranscript(readFileSync(join(here, c.path)), { expecting: { sessionId: c.expectedSessionId, status: "ok" } });
    got = { ok: true, mode: r.mode, events: r.eventCount, chainHead: r.chainHead, sessionComplete: r.completeness.complete, gaps: r.completeness.gaps.map((g) => g.gap) };
  } catch (e) {
    got = { ok: false, code: e.code, line: e.line ?? null };
  }
  if (!same(got, c.expect)) { failures++; console.log(`FAIL transcript ${c.name}: expected ${JSON.stringify(c.expect)} got ${JSON.stringify(got)}`); }
}
for (const p of packages) {
  let got;
  try {
    const r = esvp.verifyPackage(join(here, p.path), [trusted]);
    got = { ok: true, mode: r.chain.mode, events: r.chain.eventCount, chainHead: r.chain.chainHead, sessionComplete: r.chain.completeness.complete, gaps: r.chain.completeness.gaps.map((g) => g.gap), unlisted: r.unlisted };
  } catch (e) {
    got = { ok: false, code: e.code, line: e.line ?? null };
  }
  if (!same(got, p.expect)) { failures++; console.log(`FAIL package ${p.name}: expected ${JSON.stringify(p.expect)} got ${JSON.stringify(got)}`); }
}
const canonical = load("canonical-json/cases.json").cases;
for (const c of canonical) {
  let out;
  try { out = esvp.jcs(esvp.parseJson(c.input)); } catch (e) { out = { error: e.code }; }
  const expected = c.rfc8785.ok ? c.rfc8785.output : { error: c.rfc8785.error };
  if (!same(out, expected)) { failures++; console.log(`FAIL canonical ${c.id}`); }
}
console.log(`reference: ${transcripts.length} transcripts, ${packages.length} packages, ${canonical.length} canonical cases, ${failures} failures`);

if (process.argv.includes("--observe")) {
  const home = mkdtempSync(join(tmpdir(), "esvp-observe-"));
  chmodSync(home, 0o700);
  const env = { ...process.env, HOME: home, KELVIN_SEAL_DIR: home };
  const run = (bin, args) => {
    try {
      const stdout = execFileSync(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
      return { exit: 0, stdout };
    } catch (e) {
      return { exit: e.status ?? null, signal: e.signal ?? null, stderr: (e.stderr?.toString() ?? "").trim().slice(0, 600) };
    }
  };
  const keyFile = join(here, "keys", "test-seal-key.pub");
  const swiftSummary = (r) => {
    if (r.exit !== 0) return { accepted: false, exit: r.exit, signal: r.signal, reason: r.stderr.split("\n").find((l) => l.trim()) ?? "" };
    const v = JSON.parse(r.stdout);
    return { accepted: true, chainVerified: v.chainVerified, sessionComplete: v.sessionComplete, gaps: v.completenessGaps ?? "", status: v.verificationStatus };
  };
  const rustSummary = (r) => (r.exit === 0 ? { accepted: true, result: JSON.parse(r.stdout) } : { accepted: false, exit: r.exit, signal: r.signal, reason: r.stderr.split("\n").find((l) => l.trim()) ?? "" });
  const observed = { kelvinNode: process.env.KELVIN_NODE_LABEL ?? (process.env.KELVIN_NODE ? "kelvin-node" : null), kelvinCli: process.env.KELVIN_CLI_LABEL ?? (process.env.KELVIN_CLI ? "kelvin" : null), transcripts: {}, packages: {} };
  for (const c of transcripts) {
    const o = { reference: c.expect.ok ? "accept" : `refuse:${c.expect.code}` };
    if (process.env.KELVIN_NODE) o.kelvinNode = swiftSummary(run(process.env.KELVIN_NODE, ["verify-transcript", join(here, c.path)]));
    if (process.env.KELVIN_CLI) o.kelvinCli = rustSummary(run(process.env.KELVIN_CLI, ["verify", join(here, dirname(c.path)), "--allow-unsigned"]));
    observed.transcripts[c.name] = o;
  }
  for (const p of packages) {
    const o = { reference: p.expect.ok ? "accept" : `refuse:${p.expect.code}` };
    if (process.env.KELVIN_NODE) o.kelvinNode = swiftSummary(run(process.env.KELVIN_NODE, ["verify-transcript", join(here, p.path), "--trusted-key", keyFile]));
    if (process.env.KELVIN_CLI) o.kelvinCli = rustSummary(run(process.env.KELVIN_CLI, ["verify", join(here, p.path), "--trusted-key", keyFile]));
    observed.packages[p.name] = o;
  }
  const scrub = (s) => s.split(here).join("<vectors>").split(home).join("<tmp>").split(JSON.stringify(here).slice(1, -1)).join("<vectors>").split(here.replaceAll("/", "\\\\/")).join("<vectors>");
  writeFileSync(join(here, "observed.json"), scrub(JSON.stringify(observed, null, 2)) + "\n");
  rmSync(home, { recursive: true, force: true });
  console.log("wrote observed.json");
}
process.exit(failures ? 1 : 0);
