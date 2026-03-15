# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

ESVP is the open-source protocol, reference runtime, and public HTTP server maintained by Entropy Lab. It handles mobile device test execution (Android via ADB, iOS via Simulator) with JSONL-based transcript recording. This repo is the **public layer only** — product-specific logic stays in a separate private repo.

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
   - `common/storage.js` — Shared artifact writing, SHA256 hashing

4. **`runtime/reference/`** — Replay, validation, transcript (JSONL) handling, checkpoint logic.

5. **`protocols/esvp/v0/`** — JSON Schema (`schema.json`) defining transcript events: `session_started`, `action`, `checkpoint`, `artifact`, `session_finished`. Example JSONL files in `examples/`.

## Key Design Decisions

- Server and workers are **plain JavaScript ESM** (no TypeScript, no bundler). Docs app uses TypeScript.
- No test framework is configured. Protocol examples (JSONL files) serve as validation references.
- ESLint 9 flat config with `core-web-vitals` for docs only.
- Server config via env vars: `ESVP_SERVER_HOST`, `ESVP_SERVER_PORT` (default 8787), `ESVP_SERVER_ROOT_DIR` (default `runs/`), `ESVP_SERVER_API_TOKEN`, `ESVP_SERVER_CORS_ORIGINS`.
- Node.js >= 20 required.
