// Canonical per-account Experimental switch helpers (Account DO only; no Directory columns or cron telemetry).
import type { ExperimentalPrefs } from "./types";

export const MAX_EXPERIMENTAL_KEYS = 64;
export const EXPERIMENTAL_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function isExperimentalKey(key: string): boolean {
  return EXPERIMENTAL_KEY_RE.test(key);
}

/** Normalizes arbitrary input to an ASCII-sorted map of valid boolean entries (keeping explicit `true` and `false`). */
export function normalizeExperimentalPrefs(raw: unknown): ExperimentalPrefs {
  const out: ExperimentalPrefs = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  const picked = new Map<string, boolean>();
  for (const key of Object.keys(obj)) {
    if (!isExperimentalKey(key)) continue;
    const value = obj[key];
    if (typeof value === "boolean") picked.set(key, value);
  }
  const keys = [...picked.keys()].sort();
  const limit = Math.min(keys.length, MAX_EXPERIMENTAL_KEYS);
  for (let i = 0; i < limit; i++) {
    const key = keys[i]!;
    out[key] = picked.get(key)!;
  }
  return out;
}
