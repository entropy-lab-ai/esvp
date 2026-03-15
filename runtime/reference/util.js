import { createHash } from "node:crypto";

export function sha256Hex(input) {
  const data = typeof input === "string" ? input : Buffer.from(input);
  return createHash("sha256").update(data).digest("hex");
}

export function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}

export function sortValue(value) {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }

  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortValue(value[key]);
    }
    return out;
  }

  return value;
}

export function pad(num, size = 3) {
  return String(num).padStart(size, "0");
}

export function bytesLength(input) {
  return Buffer.byteLength(typeof input === "string" ? input : Buffer.from(input));
}

export function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
