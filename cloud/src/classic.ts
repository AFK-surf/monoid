// Canonical Classic mode preference helpers shared across Account DO, Directory DO, and adoption telemetry.
import { CLASSIC_SWITCH_IDS, type ClassicPrefs, type ClassicSwitchId } from "./types";

/** Aggregate non-PII Classic mode adoption counts reported to Cloud telemetry. */
export interface ClassicAdoptionStats {
  users_total: number;
  users_enabled: number;
  users_active_7d: number;
  users_enabled_active_7d: number;
  switches: Record<ClassicSwitchId, number>;
}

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
