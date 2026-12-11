#!/usr/bin/env node

import { startServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

function parseFlags(args) {
  const flags = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = args[index + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
      continue;
    }
    flags[key] = next;
    index += 1;
  }
  return flags;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const host = typeof flags.host === "string" ? flags.host : process.env.ESVP_SERVER_HOST || "127.0.0.1";
  const port = flags.port ? Number(flags.port) : process.env.ESVP_SERVER_PORT ? Number(process.env.ESVP_SERVER_PORT) : 8787;
  const rootDir = typeof flags.rootDir === "string" ? flags.rootDir : process.env.ESVP_SERVER_ROOT_DIR;
  const apiToken = typeof flags.apiToken === "string" ? flags.apiToken : process.env.ESVP_SERVER_API_TOKEN;
  const corsOrigins = typeof flags.corsOrigins === "string" ? flags.corsOrigins : process.env.ESVP_SERVER_CORS_ORIGINS;
  const managedProxyBindHost =
    typeof flags.managedProxyBindHost === "string"
      ? flags.managedProxyBindHost
      : process.env.ESVP_MANAGED_PROXY_BIND_HOST;
  const managedProxyAdvertiseHost =
    typeof flags.managedProxyAdvertiseHost === "string"
      ? flags.managedProxyAdvertiseHost
      : process.env.ESVP_MANAGED_PROXY_ADVERTISE_HOST;
  const transcriptVersion =
    typeof flags.transcriptVersion === "string" ? flags.transcriptVersion : process.env.ESVP_TRANSCRIPT_VERSION;
  const trustedKeyFiles =
    typeof flags.trustedKeys === "string" ? flags.trustedKeys : process.env.ESVP_TRUSTED_KEYS;
  const maxBodyBytes = flags.maxBodyBytes
    ? Number(flags.maxBodyBytes)
    : process.env.ESVP_SERVER_MAX_BODY_BYTES
      ? Number(process.env.ESVP_SERVER_MAX_BODY_BYTES)
      : undefined;

  const { url, config } = await startServer({
    host,
    port,
    rootDir,
    apiToken,
    corsOrigins,
    maxBodyBytes,
    managedProxyBindHost,
    managedProxyAdvertiseHost,
    transcriptVersion,
    trustedKeyFiles,
  });

  console.log(`${SERVER_NAME}@${SERVER_VERSION} listening on ${url}`);
  console.log(`rootDir=${config.rootDir || "runs"} auth=${config.apiToken ? "enabled" : "disabled"} transcript=${config.transcriptVersion}`);
  console.log(
    `managedProxy.bind=${config.managedProxyBindHost} advertise=${config.managedProxyAdvertiseHost || "(auto)"}`
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
