#!/usr/bin/env node
// esvp-validate: validates an ESVP transcript (v0 or v1) or a sealed capsule folder
// (capsule.json + capsule.sig, as Kelvin writes it).
//
//   node runtime/reference/validate-cli.js <transcript.jsonl | capsule-dir> [options]
//
// Options:
//   --trusted-key <file>   file with a base64 Ed25519 public key whose seal you accept
//                          (`kelvin key` prints it); repeat for several
//   --allow-untrusted      check a capsule against its own key when no trusted key matches;
//                          the result says trusted:false and proves nothing about who wrote it
//   --refuse-unlisted      refuse capsules holding files the manifest does not list
//   --session-id <id>      transcripts: expected session_started.session_id; with it (or
//                          --status) completeness is enforced: a transcript of another
//                          session, with another verdict, or not started or terminated fails
//   --status ok|failed     transcripts: expected session_finished.status (same rule)
//   --require-v1           refuse transcripts without a v1 hash chain
//   --require-complete     refuse transcripts whose session is not complete (started and
//                          terminated) even without --session-id/--status
//   --pretty               indent the JSON output
//
// Prints one JSON object. Exit 0 when the input is valid, 1 when it is not, 2 on usage errors.

import { pathToFileURL } from "node:url";

import { readTrustedKeyFiles, verifyPath } from "./v1.js";

const USAGE = "usage: esvp-validate <transcript.jsonl | capsule-dir> [--trusted-key <file>]... [--allow-untrusted] [--refuse-unlisted] [--session-id <id>] [--status ok|failed] [--require-v1] [--require-complete] [--pretty]";

export function parseArgs(argv) {
  const out = { target: null, trustedKeyFiles: [], allowUntrusted: false, refuseUnlisted: false, requireV1: false, requireComplete: false, pretty: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${arg} needs a value`);
      i += 1;
      return v;
    };
    if (arg === "--trusted-key") out.trustedKeyFiles.push(value());
    else if (arg === "--allow-untrusted") out.allowUntrusted = true;
    else if (arg === "--refuse-unlisted") out.refuseUnlisted = true;
    else if (arg === "--session-id") out.sessionId = value();
    else if (arg === "--status") out.status = value();
    else if (arg === "--require-v1") out.requireV1 = true;
    else if (arg === "--require-complete") out.requireComplete = true;
    else if (arg === "--pretty") out.pretty = true;
    else if (arg === "-h" || arg === "--help") out.help = true;
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else if (out.target === null) out.target = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  return out;
}

export function run(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    return { exit: 2, output: { ok: false, error: { code: "usage", message: error.message } }, usage: USAGE };
  }
  if (opts.help || !opts.target) return { exit: opts.help ? 0 : 2, output: null, usage: USAGE };
  let trustedKeys;
  try {
    trustedKeys = readTrustedKeyFiles(opts.trustedKeyFiles);
  } catch (error) {
    return { exit: 2, output: { ok: false, error: { code: "trusted_key_unreadable", message: error.message } } };
  }
  const expecting = opts.sessionId !== undefined || opts.status !== undefined ? { sessionId: opts.sessionId, status: opts.status } : undefined;
  const result = verifyPath(opts.target, {
    trustedKeys,
    allowUntrusted: opts.allowUntrusted,
    refuseUnlisted: opts.refuseUnlisted,
    expecting,
    requireComplete: opts.requireComplete,
  });
  if (opts.requireV1 && result.kind === "transcript" && result.ok && result.version !== "v1") {
    result.ok = false;
    result.error = { code: "not_v1", line: null, message: "the transcript carries no ESVP v1 hash chain" };
  }
  // With --allow-untrusted a capsule whose integrity holds passes, flagged trusted:false.
  const ok = result.ok || (opts.allowUntrusted && result.kind === "capsule" && result.seal?.status === "untrusted" && result.integrity === true && (result.profile ? result.profile.ok : true) && !(opts.refuseUnlisted && result.unlisted?.length));
  return { exit: ok ? 0 : 1, output: { ...result, ok }, pretty: opts.pretty };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { exit, output, usage, pretty } = run(process.argv.slice(2));
  if (usage && (!output || exit !== 0)) console.error(usage);
  if (output) console.log(JSON.stringify(output, null, pretty ? 2 : 0));
  process.exit(exit);
}
