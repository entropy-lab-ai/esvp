import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { promisify } from "node:util";

import { describeExistingArtifactFile, writeArtifactContent } from "../workers/common/storage.js";

const execFileAsync = promisify(execFile);

export function normalizeCrashClipConfig(input, defaults = {}) {
  const raw = input && typeof input === "object" ? input : {};
  const enabled = raw.enabled === undefined ? Boolean(defaults.enabled) : Boolean(raw.enabled);
  const preSeconds = clampNumber(raw.pre_seconds ?? raw.preSeconds ?? defaults.pre_seconds ?? defaults.preSeconds ?? 8, 1, 30);
  const postSeconds = clampNumber(
    raw.post_seconds ?? raw.postSeconds ?? defaults.post_seconds ?? defaults.postSeconds ?? 3,
    1,
    15
  );
  const chunkSeconds = clampNumber(raw.chunk_seconds ?? raw.chunkSeconds ?? defaults.chunk_seconds ?? defaults.chunkSeconds ?? 4, 2, 10);
  const strategyRaw = String(raw.strategy ?? defaults.strategy ?? "chunk_loop").trim();
  const strategy = strategyRaw === "single" ? "single" : "chunk_loop";
  return {
    enabled,
    pre_seconds: preSeconds,
    post_seconds: postSeconds,
    chunk_seconds: chunkSeconds,
    strategy
  };
}

export function inferFailureTimeMsFromTranscript(transcript, fallback = null) {
  const finish = [...(Array.isArray(transcript) ? transcript : [])]
    .reverse()
    .find((e) => e?.type === "session_finished" && e.status === "failed");
  if (finish && Number.isInteger(finish.t)) return finish.t;

  const failureArtifact = [...(Array.isArray(transcript) ? transcript : [])]
    .reverse()
    .find((e) => e?.type === "artifact" && e?.meta?.failure === true && Number.isInteger(e.t));
  if (failureArtifact) return failureArtifact.t;

  if (Number.isInteger(fallback)) return fallback;
  return null;
}

export function selectCrashClipSourceVideoArtifact(artifacts, requestedPath = null) {
  const videos = (Array.isArray(artifacts) ? artifacts : []).filter((a) => a?.kind === "video");
  if (!videos.length) {
    throw new Error("nenhum artifact de vídeo encontrado na sessão");
  }

  if (requestedPath) {
    const hit = videos.find((a) => a.path === requestedPath);
    if (!hit) {
      throw new Error(`artifact de vídeo não encontrado: ${requestedPath}`);
    }
    return hit;
  }

  const preferred = [...videos].reverse().find((a) => a?.meta?.reason !== "crash_clip");
  return preferred || videos[videos.length - 1];
}

export function inferVideoTimingFromArtifactEvent(artifact, defaults = {}) {
  const endTMs = Number.isInteger(artifact?.t) ? artifact.t : toInt(defaults.end_t_ms, 0);
  const metaSeconds = Number(artifact?.meta?.seconds);
  const durationMs = Number.isFinite(metaSeconds) && metaSeconds > 0 ? Math.round(metaSeconds * 1000) : toInt(defaults.duration_ms, null);
  const startTMs = durationMs != null ? Math.max(0, endTMs - durationMs) : Math.max(0, toInt(defaults.start_t_ms, 0));
  return {
    source_start_t_ms: startTMs,
    source_end_t_ms: endTMs,
    source_duration_ms: durationMs
  };
}

export function computeCrashClipWindow({
  failure_t_ms,
  pre_seconds,
  post_seconds,
  source_start_t_ms = 0,
  source_duration_ms = null
}) {
  if (!Number.isInteger(failure_t_ms) || failure_t_ms < 0) {
    throw new Error("failure_t_ms inválido");
  }
  const preMs = clampNumber(pre_seconds, 1, 30) * 1000;
  const postMs = clampNumber(post_seconds, 1, 15) * 1000;

  const wantedStart = Math.max(0, failure_t_ms - preMs);
  const wantedEnd = Math.max(wantedStart + 100, failure_t_ms + postMs);

  const sourceStart = Math.max(0, toInt(source_start_t_ms, 0));
  const sourceEnd =
    source_duration_ms != null && Number.isFinite(source_duration_ms)
      ? Math.max(sourceStart, sourceStart + Math.max(0, Math.round(source_duration_ms)))
      : null;

  const clipStartT = Math.max(sourceStart, wantedStart);
  const clipEndT = sourceEnd == null ? wantedEnd : Math.max(clipStartT + 100, Math.min(sourceEnd, wantedEnd));

  const startOffsetMs = Math.max(0, clipStartT - sourceStart);
  const durationMs = Math.max(100, clipEndT - clipStartT);

  return {
    failure_t_ms,
    pre_seconds: preMs / 1000,
    post_seconds: postMs / 1000,
    source_start_t_ms: sourceStart,
    source_end_t_ms: sourceEnd,
    clip_start_t_ms: clipStartT,
    clip_end_t_ms: clipEndT,
    ffmpeg_start_seconds: round3(startOffsetMs / 1000),
    ffmpeg_duration_seconds: round3(durationMs / 1000)
  };
}

export async function buildCrashClipArtifactsFromLocalVideo({
  runDir,
  nextArtifactIndex,
  sourceAbsPath,
  sourceArtifactPath = null,
  sourceDurationMs = null,
  sourceStartTMs = 0,
  failureTMs,
  preSeconds = 8,
  postSeconds = 3,
  ffmpegPath = "ffmpeg",
  includeSourceArtifact = false,
  sourceArtifactMeta = {},
  copySourceIntoArtifactPath = false
}) {
  if (!runDir) throw new Error("runDir é obrigatório");
  if (!Number.isInteger(nextArtifactIndex) || nextArtifactIndex < 1) {
    throw new Error("nextArtifactIndex inválido");
  }
  if (!sourceAbsPath) throw new Error("sourceAbsPath é obrigatório");

  let seq = nextArtifactIndex;
  const created = [];

  let sourceArtifact = null;
  let sourcePath = sourceArtifactPath;
  if (includeSourceArtifact) {
    sourcePath = sourcePath || `artifacts/${String(seq).padStart(3, "0")}-crash-source.mp4`;
    let sourceDescribePath = sourceAbsPath;
    if (copySourceIntoArtifactPath) {
      const copied = await writeArtifactContent(runDir, sourcePath, await readFile(sourceAbsPath));
      sourceDescribePath = copied.absPath;
    }
    const described = await describeExistingArtifactFile(sourceDescribePath);
    sourceArtifact = {
      kind: "video",
      path: sourcePath,
      sha256: described.sha256,
      bytes: described.bytes,
      meta: {
        reason: "crash_clip_source",
        ...(sourceArtifactMeta || {})
      }
    };
    created.push(sourceArtifact);
    seq += 1;
  }

  const timing = computeCrashClipWindow({
    failure_t_ms: failureTMs,
    pre_seconds: preSeconds,
    post_seconds: postSeconds,
    source_start_t_ms: sourceStartTMs,
    source_duration_ms: sourceDurationMs
  });

  const clipPath = `artifacts/${String(seq).padStart(3, "0")}-crash-clip.mp4`;
  const clipAbsPath = resolve(runDir, clipPath);
  const trim = await tryTrimVideoWithFfmpeg({
    ffmpegPath,
    sourceAbsPath,
    outAbsPath: clipAbsPath,
    startSeconds: timing.ffmpeg_start_seconds,
    durationSeconds: timing.ffmpeg_duration_seconds
  });

  if (trim.ok) {
    const described = await describeExistingArtifactFile(clipAbsPath);
    created.push({
      kind: "video",
      path: clipPath,
      sha256: described.sha256,
      bytes: described.bytes,
      meta: {
        reason: "crash_clip",
        failure_t_ms: timing.failure_t_ms,
        pre_seconds: timing.pre_seconds,
        post_seconds: timing.post_seconds,
        source_video_path: sourcePath || null,
        source_start_t_ms: timing.source_start_t_ms,
        clip_start_t_ms: timing.clip_start_t_ms,
        clip_end_t_ms: timing.clip_end_t_ms,
        trimmed_with: "ffmpeg"
      }
    });
  } else {
    const manifestPath = `artifacts/${String(seq).padStart(3, "0")}-crash-clip-manifest.json`;
    const manifest = {
      type: "crash_clip_manifest",
      status: "manifest_only",
      source_video_path: sourcePath || null,
      source_abs_path: sourceAbsPath,
      failure_t_ms: timing.failure_t_ms,
      pre_seconds: timing.pre_seconds,
      post_seconds: timing.post_seconds,
      source_start_t_ms: timing.source_start_t_ms,
      source_end_t_ms: timing.source_end_t_ms,
      clip_start_t_ms: timing.clip_start_t_ms,
      clip_end_t_ms: timing.clip_end_t_ms,
      ffmpeg_start_seconds: timing.ffmpeg_start_seconds,
      ffmpeg_duration_seconds: timing.ffmpeg_duration_seconds,
      ffmpeg_error: trim.error || null
    };
    const written = await writeArtifactContent(runDir, manifestPath, JSON.stringify(manifest, null, 2));
    created.push({
      kind: "debug_asset",
      path: manifestPath,
      sha256: written.sha256,
      bytes: written.bytes,
      meta: {
        debug_asset_kind: "crash_clip_manifest",
        framework: "control-plane",
        label: "crash-clip",
        source_video_path: sourcePath || null
      }
    });
  }

  return {
    artifacts: created,
    source_artifact: sourceArtifact,
    clip_window: timing,
    ffmpeg: trim
  };
}

export async function buildCrashClipArtifactsFromVideoChunks({
  runDir,
  nextArtifactIndex,
  chunks,
  captureStartedAtWallMs,
  captureStartedAtClockMs = 0,
  failureTMs,
  preSeconds = 8,
  postSeconds = 3,
  ffmpegPath = "ffmpeg",
  includeConcatSourceArtifact = true
}) {
  if (!runDir) throw new Error("runDir é obrigatório");
  if (!Number.isInteger(nextArtifactIndex) || nextArtifactIndex < 1) {
    throw new Error("nextArtifactIndex inválido");
  }

  const normalizedChunks = normalizeChunks(chunks);
  if (!normalizedChunks.length) {
    throw new Error("nenhum chunk disponível para gerar crash clip");
  }

  const firstChunk = normalizedChunks[0];
  const lastChunk = normalizedChunks[normalizedChunks.length - 1];
  const sourceStartTMs = Math.max(
    0,
    Math.round(captureStartedAtClockMs + (firstChunk.started_at_wall_ms - captureStartedAtWallMs))
  );
  const sourceDurationMs = Math.max(100, lastChunk.ended_at_wall_ms - firstChunk.started_at_wall_ms);

  const timing = computeCrashClipWindow({
    failure_t_ms: failureTMs,
    pre_seconds: preSeconds,
    post_seconds: postSeconds,
    source_start_t_ms: sourceStartTMs,
    source_duration_ms: sourceDurationMs
  });

  const selected = selectChunksForWindow({
    chunks: normalizedChunks,
    captureStartedAtWallMs,
    captureStartedAtClockMs,
    clipStartTMs: timing.clip_start_t_ms,
    clipEndTMs: timing.clip_end_t_ms
  });

  let seq = nextArtifactIndex;
  const created = [];

  const concatManifestPath = `artifacts/${String(seq).padStart(3, "0")}-crash-chunks-manifest.json`;
  const concatManifest = {
    type: "crash_clip_chunks_manifest",
    status: "chunk_buffer",
    capture_started_at_wall_ms: captureStartedAtWallMs,
    capture_started_at_clock_ms: captureStartedAtClockMs,
    timing,
    chunks: normalizedChunks.map(stripChunkForManifest),
    selected_chunks: selected.map(stripChunkForManifest)
  };
  const writtenManifest = await writeArtifactContent(runDir, concatManifestPath, JSON.stringify(concatManifest, null, 2));
  created.push({
    kind: "debug_asset",
    path: concatManifestPath,
    sha256: writtenManifest.sha256,
    bytes: writtenManifest.bytes,
    meta: {
      debug_asset_kind: "crash_clip_chunks_manifest",
      framework: "control-plane",
      label: "crash-clip-chunks"
    }
  });
  seq += 1;

  if (!selected.length) {
    return {
      artifacts: created,
      clip_window: timing,
      concat: { ok: false, tool: "ffmpeg", error: "nenhum chunk selecionado para a janela" },
      ffmpeg: { ok: false, tool: "ffmpeg", error: "nenhum chunk selecionado para a janela" }
    };
  }

  if (selected.length === 1) {
    const only = selected[0];
    const builtSingle = await buildCrashClipArtifactsFromLocalVideo({
      runDir,
      nextArtifactIndex: seq,
      sourceAbsPath: only.abs_path,
      sourceArtifactPath: `artifacts/${String(seq).padStart(3, "0")}-crash-source-single.mp4`,
      sourceDurationMs: Math.max(1, only.duration_ms),
      sourceStartTMs: Math.max(
        0,
        Math.round(captureStartedAtClockMs + (only.started_at_wall_ms - captureStartedAtWallMs))
      ),
      failureTMs,
      preSeconds,
      postSeconds,
      ffmpegPath,
      includeSourceArtifact: true,
      sourceArtifactMeta: {
        reason: "crash_clip_source_single_chunk",
        source_chunk_count: 1,
        chunk_strategy: "chunk_loop"
      },
      copySourceIntoArtifactPath: true
    });

    return {
      artifacts: [...created, ...builtSingle.artifacts],
      clip_window: builtSingle.clip_window,
      concat: { ok: true, skipped: true, reason: "single_chunk" },
      ffmpeg: builtSingle.ffmpeg,
      selected_chunks: selected.map(stripChunkForManifest)
    };
  }

  const concatSourcePath = `artifacts/${String(seq).padStart(3, "0")}-crash-source-concat.mp4`;
  const concatSourceAbsPath = resolve(runDir, concatSourcePath);
  const concatResult = await tryConcatVideosWithFfmpeg({
    ffmpegPath,
    runDir,
    chunks: selected,
    outAbsPath: concatSourceAbsPath
  });

  if (!concatResult.ok) {
    return {
      artifacts: created,
      clip_window: timing,
      concat: concatResult,
      ffmpeg: concatResult
    };
  }

  const concatSourceStartTMs = Math.max(
    0,
    Math.round(captureStartedAtClockMs + (selected[0].started_at_wall_ms - captureStartedAtWallMs))
  );
  const concatSourceDurationMs = selected.reduce((sum, chunk) => sum + Math.max(1, chunk.duration_ms), 0);

  const built = await buildCrashClipArtifactsFromLocalVideo({
    runDir,
    nextArtifactIndex: seq,
    sourceAbsPath: concatSourceAbsPath,
    sourceArtifactPath: concatSourcePath,
    sourceDurationMs: concatSourceDurationMs,
    sourceStartTMs: concatSourceStartTMs,
    failureTMs,
    preSeconds,
    postSeconds,
    ffmpegPath,
    includeSourceArtifact: includeConcatSourceArtifact,
    sourceArtifactMeta: {
      reason: "crash_clip_source_concat",
      source_chunk_count: selected.length,
      chunk_strategy: "chunk_loop"
    }
  });

  return {
    artifacts: [...created, ...built.artifacts],
    clip_window: built.clip_window,
    concat: concatResult,
    ffmpeg: built.ffmpeg,
    selected_chunks: selected.map(stripChunkForManifest)
  };
}

async function tryTrimVideoWithFfmpeg({ ffmpegPath, sourceAbsPath, outAbsPath, startSeconds, durationSeconds }) {
  const copyArgs = [
    "-y",
    "-ss",
    String(startSeconds),
    "-i",
    sourceAbsPath,
    "-t",
    String(durationSeconds),
    "-c",
    "copy",
    outAbsPath
  ];
  const copyRun = await runFfmpeg(ffmpegPath, copyArgs, { timeoutMs: 120000, maxBuffer: 8 * 1024 * 1024 });
  const copyValid = await validateVideoOutput(outAbsPath);
  if (copyRun.ok && copyValid.ok) {
    return { ok: true, tool: "ffmpeg", mode: "copy", stderr_preview: copyRun.stderr_preview };
  }

  const reencodeArgs = [
    "-y",
    "-ss",
    String(startSeconds),
    "-i",
    sourceAbsPath,
    "-t",
    String(durationSeconds),
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-movflags",
    "+faststart",
    outAbsPath
  ];
  const reencodeRun = await runFfmpeg(ffmpegPath, reencodeArgs, { timeoutMs: 180000, maxBuffer: 12 * 1024 * 1024 });
  const reencodeValid = await validateVideoOutput(outAbsPath);
  if (reencodeRun.ok && reencodeValid.ok) {
    return {
      ok: true,
      tool: "ffmpeg",
      mode: "reencode",
      fallback_from: {
        copy_ok: copyRun.ok,
        copy_output_ok: copyValid.ok
      },
      stderr_preview: reencodeRun.stderr_preview
    };
  }

  return {
    ok: false,
    tool: "ffmpeg",
    error: [
      copyRun.ok ? null : `copy:${copyRun.error}`,
      copyValid.ok ? null : `copy_output:${copyValid.error}`,
      reencodeRun.ok ? null : `reencode:${reencodeRun.error}`,
      reencodeValid.ok ? null : `reencode_output:${reencodeValid.error}`
    ]
      .filter(Boolean)
      .join(" | ")
      .slice(0, 2000)
  };
}

async function tryConcatVideosWithFfmpeg({ ffmpegPath, runDir, chunks, outAbsPath }) {
  if (!Array.isArray(chunks) || !chunks.length) {
    return { ok: false, tool: "ffmpeg", error: "chunks vazio" };
  }

  const tmpDir = resolve(runDir, ".tmp");
  await mkdir(tmpDir, { recursive: true });
  const listPath = resolve(tmpDir, `crash-clip-concat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  const listText = chunks
    .map((chunk) => `file '${escapeFfmpegConcatPath(chunk.abs_path)}'`)
    .join("\n");
  await writeFile(listPath, `${listText}\n`, "utf8");

  const copyArgs = ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", outAbsPath];
  const copyRun = await runFfmpeg(ffmpegPath, copyArgs, { timeoutMs: 180000, maxBuffer: 12 * 1024 * 1024 });
  const copyValid = await validateVideoOutput(outAbsPath);
  if (copyRun.ok && copyValid.ok) {
    return {
      ok: true,
      tool: "ffmpeg",
      mode: "copy",
      list_path: listPath,
      stderr_preview: copyRun.stderr_preview
    };
  }

  const reencodeArgs = [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listPath,
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-movflags",
    "+faststart",
    outAbsPath
  ];
  const reencodeRun = await runFfmpeg(ffmpegPath, reencodeArgs, {
    timeoutMs: 240000,
    maxBuffer: 16 * 1024 * 1024
  });
  const reencodeValid = await validateVideoOutput(outAbsPath);
  if (reencodeRun.ok && reencodeValid.ok) {
    return {
      ok: true,
      tool: "ffmpeg",
      mode: "reencode",
      list_path: listPath,
      fallback_from: {
        copy_ok: copyRun.ok,
        copy_output_ok: copyValid.ok
      },
      stderr_preview: reencodeRun.stderr_preview
    };
  }

  return {
    ok: false,
    tool: "ffmpeg",
    list_path: listPath,
    error: [
      copyRun.ok ? null : `copy:${copyRun.error}`,
      copyValid.ok ? null : `copy_output:${copyValid.error}`,
      reencodeRun.ok ? null : `reencode:${reencodeRun.error}`,
      reencodeValid.ok ? null : `reencode_output:${reencodeValid.error}`
    ]
      .filter(Boolean)
      .join(" | ")
      .slice(0, 2500)
  };
}

async function runFfmpeg(ffmpegPath, args, { timeoutMs, maxBuffer }) {
  try {
    const { stderr = "" } = await execFileAsync(ffmpegPath, args, {
      timeout: timeoutMs,
      maxBuffer,
      encoding: "utf8"
    });
    return { ok: true, stderr_preview: String(stderr).slice(0, 800) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message.slice(0, 2500) };
  }
}

async function validateVideoOutput(absPath) {
  try {
    const file = await describeExistingArtifactFile(absPath);
    if (!file.bytes || file.bytes <= 1024) {
      return { ok: false, error: `arquivo de vídeo vazio/pequeno (${file.bytes} bytes)` };
    }
    return { ok: true, bytes: file.bytes };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function normalizeChunks(chunks) {
  return (Array.isArray(chunks) ? chunks : [])
    .map((chunk) => ({
      abs_path: String(chunk?.abs_path || ""),
      seq: Number.isFinite(Number(chunk?.seq)) ? Math.round(Number(chunk.seq)) : null,
      started_at_wall_ms: toInt(chunk?.started_at_wall_ms, null),
      ended_at_wall_ms: toInt(chunk?.ended_at_wall_ms, null),
      duration_ms: Math.max(1, toInt(chunk?.duration_ms, 1)),
      source: chunk?.source ? String(chunk.source) : "adb_chunk"
    }))
    .filter(
      (chunk) =>
        chunk.abs_path &&
        Number.isInteger(chunk.started_at_wall_ms) &&
        Number.isInteger(chunk.ended_at_wall_ms) &&
        chunk.ended_at_wall_ms >= chunk.started_at_wall_ms
    )
    .sort((a, b) => a.started_at_wall_ms - b.started_at_wall_ms);
}

function selectChunksForWindow({
  chunks,
  captureStartedAtWallMs,
  captureStartedAtClockMs,
  clipStartTMs,
  clipEndTMs
}) {
  return chunks.filter((chunk) => {
    const startT = Math.max(0, Math.round(captureStartedAtClockMs + (chunk.started_at_wall_ms - captureStartedAtWallMs)));
    const endT = Math.max(startT + 1, Math.round(captureStartedAtClockMs + (chunk.ended_at_wall_ms - captureStartedAtWallMs)));
    return endT >= clipStartTMs && startT <= clipEndTMs;
  });
}

function stripChunkForManifest(chunk) {
  return {
    seq: chunk.seq,
    abs_path: chunk.abs_path,
    started_at_wall_ms: chunk.started_at_wall_ms,
    ended_at_wall_ms: chunk.ended_at_wall_ms,
    duration_ms: chunk.duration_ms,
    source: chunk.source
  };
}

function escapeFfmpegConcatPath(path) {
  return String(path).replaceAll("\\", "\\\\").replaceAll("'", "'\\''");
}

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function round3(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

function toInt(value, fallback) {
  return Number.isFinite(Number(value)) ? Math.round(Number(value)) : fallback;
}

export function videoFileLooksTrimmable(filePath) {
  const ext = extname(String(filePath || "")).toLowerCase();
  return ext === ".mp4" || ext === ".mov" || ext === ".m4v" || ext === ".webm";
}
