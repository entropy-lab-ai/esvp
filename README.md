# ESVP

Open source home for the `ESVP` protocol, the reference runtime, and the public reference server maintained by Entropy Lab.

This repository is the public layer:

- transcript schema and protocol examples
- reference runtime and replay helpers
- public workers and device backends
- `esvp-server-reference`, the HTTP server for the public contract
- docs app for protocol and integration documentation

This repository is not the private Entropy Lab product. Product-only control-plane logic, internal heuristics, and workspace code stay outside of this repo.

## Repository layout

- `protocols/`: ESVP schemas and examples
- `runtime/`: reference replay/runtime helpers
- `workers/`: public executors and shared storage helpers
- `esvp-server-reference/`: public HTTP server implementation
- `docs/reference/`: markdown reference material
- `apps/docs/`: documentation website

## Quick start

Requirements:

- Node.js `>=20`
- `adb` for Android device discovery
- `xcrun` for `ios-sim`

Run the reference server:

```bash
npm run server:reference
```

Run the docs locally:

```bash
npm install
npm run docs:dev
```

## Publish boundary

Public here:

- protocol schema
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
