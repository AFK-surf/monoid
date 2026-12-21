// Canonical Classic mode preference helpers shared across Account DO, Directory DO, and admin views.
import { CLASSIC_SWITCH_IDS, type ClassicPrefs, type ClassicSwitchId } from "./types";

/** Normalizes arbitrary input to a canonical ClassicPrefs object containing only `true` entries for known switch IDs. */
export function normalizeClassicPrefs(raw: unknown): ClassicPrefs {
  const out: ClassicPrefs = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const key of CLASSIC_SWITCH_IDS) {
    if (obj[key] === true) out[key] = true;
  }
  return out;
}

/** Returns enabled Classic mode switch IDs in canonical sorted order. */
export function classicSwitchList(prefs: ClassicPrefs): ClassicSwitchId[] {
  return CLASSIC_SWITCH_IDS.filter((key) => prefs[key] === true);
}

/** Serializes ClassicPrefs to canonical JSON text, or `null` when no switches are enabled. */
export function serializeClassicPrefs(prefs: ClassicPrefs): string | null {
  const normalized = normalizeClassicPrefs(prefs);
  return classicSwitchList(normalized).length === 0 ? null : JSON.stringify(normalized);
}

/** Parses the `users.classic` SQLite column into sorted enabled switch IDs (empty array on null/invalid JSON). */
export function parseClassicColumn(raw: unknown): ClassicSwitchId[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    return classicSwitchList(normalizeClassicPrefs(JSON.parse(raw)));
  } catch {
    return [];
  }
}
