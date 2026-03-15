import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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

export function stringifyJsonl(events) {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

export async function readTranscriptFile(filePath) {
  const text = await readFile(filePath, "utf8");
  return parseJsonl(text);
}

export async function writeTranscriptFile(filePath, events) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, stringifyJsonl(events), "utf8");
}
