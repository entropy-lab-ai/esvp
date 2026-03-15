import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { sha256Hex } from "../../runtime/reference/util.js";

export async function writeArtifactContent(runDir, relativePath, content) {
  const outPath = resolve(runDir, relativePath);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, content);
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
  return {
    absPath: outPath,
    sha256: sha256Hex(buffer),
    bytes: buffer.byteLength
  };
}

export async function describeExistingArtifactFile(absPath) {
  const buffer = await readFile(absPath);
  return {
    absPath,
    sha256: sha256Hex(buffer),
    bytes: buffer.byteLength
  };
}

export function toArtifactEvent(t, artifact) {
  return {
    t,
    type: "artifact",
    kind: artifact.kind,
    path: artifact.path,
    sha256: artifact.sha256,
    bytes: artifact.bytes,
    ...(artifact.meta && Object.keys(artifact.meta).length ? { meta: artifact.meta } : {})
  };
}
