# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

ESVP (Entropy Session Virtualization Protocol) is the open-source protocol, reference runtime, and public HTTP server maintained by Entropy Lab. It handles mobile device test execution (Android via ADB or the Kelvin CLI, iOS via Simulator) with JSONL-based transcript recording. Transcripts are ESVP v1 (SHA-256 hash chain per line, `canonicalization: "rfc8785"`); v0 (no chain) is still read and validated. This repo is the **public layer only** — product-specific logic stays in a separate private repo.

## Commands

```bash
# Install dependencies
npm install

# Docs app (Next.js)
npm run docs:dev       # Dev server
npm run docs:build     # Production build
npm run docs:start     # Start production
npm run docs:lint      # ESLint

# Reference server
npm run server:reference

# Tests (node --test, zero deps) and the protocol vectors
npm test
npm run protocol:check

# Validate a transcript (v0/v1) or a sealed Kelvin capsule folder
npm run validate -- <transcript.jsonl | capsule-dir> [--trusted-key key.pub]
```

## Architecture

**Monorepo** using npm workspaces. Two main entry points:

1. **`apps/docs/`** — Next.js 16 documentation site (TypeScript, TailwindCSS 4, React 19). Path alias: `@/*` → `./src/*`.

2. **`esvp-server-reference/`** — Pure Node.js HTTP server (ESM, zero external deps).
   - `cli.js` → CLI entry, parses flags/env
   - `server.js` → HTTP routing, config building (~1100 lines)
   - `session-manager.js` → Session lifecycle, executor coordination (~1300 lines)
   - `network-proxy-manager.js` → HTTP proxy for network fault injection

3. **`workers/`** — Device executors (tap, type, screenshot, crash extraction):
   - `adb/` — Android via ADB
   - `ios-sim/` — iOS Simulator via xcrun
   - `fake/` — Mock executor for testing
   - `kelvin/` — Android through the Kelvin CLI (`KELVIN_BIN`): acts as Kelvin's decision endpoint, returns the sealed capsule as artifacts
   - `common/storage.js` — Shared artifact writing, SHA256 hashing

4. **`runtime/reference/`** — Replay, validation, transcript (JSONL) handling, checkpoint logic. `v1.js` is the v1 writer/verifier (transcripts and capsules), `schema-lite.js` a zero-dep JSON Schema subset, `validate-cli.js` the `esvp-validate` CLI.

5. **`protocols/esvp/v1/`** — The v1 spec (`README.md`), canonical JSON rules, JSON Schema, reference verifier (`reference/esvp-v1.mjs`, normative) and test vectors (`vectors/`, checked by `npm run protocol:check`). Never change how existing sealed packages verify; canonical-form changes must be versioned.

6. **`protocols/esvp/v0/`** — JSON Schema (`schema.json`) defining transcript events: `session_started`, `action`, `checkpoint`, `artifact`, `session_finished`. Example JSONL files in `examples/`.

## Key Design Decisions

- Server and workers are **plain JavaScript ESM** (no TypeScript, no bundler). Docs app uses TypeScript.
- Tests use the built-in `node --test` (no framework dependency) in `test/`; the protocol vectors are the cross-language validation references.
- ESLint 9 flat config with `core-web-vitals` for docs only.
- Server config via env vars: `ESVP_SERVER_HOST`, `ESVP_SERVER_PORT` (default 8787), `ESVP_SERVER_ROOT_DIR` (default `runs/`), `ESVP_SERVER_API_TOKEN`, `ESVP_SERVER_CORS_ORIGINS`, `ESVP_TRANSCRIPT_VERSION` (v1 default, or v0), `ESVP_TRUSTED_KEYS`.
- Node.js >= 20 required.
