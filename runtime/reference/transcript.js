import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { decodeTranscript, encodeTranscriptV1 } from "./v1.js";

export function parseJsonl(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return lines.map((line, idx) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(`JSON inválido na linha ${idx + 1}: ${error.message}`);
    }
  });
}

/** v0 JSONL: one JSON.stringify per event, no chain. */
export function stringifyJsonl(events) {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

/**
 * Reads a transcript. With `{ payloads: true }` the ESVP v1 chain members are removed and
 * returned apart: `{ events, ids }`. Without it, the raw line objects (v0 behaviour).
 */
export async function readTranscriptFile(filePath, options = {}) {
  const text = await readFile(filePath, "utf8");
  if (options.payloads) return decodeTranscript(text);
  return parseJsonl(text);
}

/**
 * Writes a transcript. `version: "v1"` writes ESVP v1 rfc8785-mode lines (hash chain);
 * `idFor(event, index)` must return the event's stable id. The default stays v0.
 * The file is replaced atomically (temp file + rename).
 */
export async function writeTranscriptFile(filePath, events, options = {}) {
  await mkdir(dirname(filePath), { recursive: true });
  const text = options.version === "v1" ? encodeTranscriptV1(events, options.idFor).text : stringifyJsonl(events);
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, filePath);
  return text;
}
