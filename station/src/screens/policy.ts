// Local desktopScreen policy from config.json: controls whether the station's physical desktop screen (`id: "desktop"`
// or `kind: "desktop"`) is visible and openable to viewers and agents. Missing/null/"all" allows every workspace;
// "home" allows only the station's home workspace; anything else ("off", false, unknown strings, typos) fails closed.
import { remoteWs } from "../store/rows.ts";

export type DesktopScreenPolicy = "all" | "home" | "off";

export function desktopScreenPolicy(raw: unknown): DesktopScreenPolicy {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "off";
  const v = (raw as Record<string, unknown>).desktopScreen;
  if (v === undefined || v === null || v === "all") return "all";
  if (v === "home") return "home";
  return "off";
}

/// Reads the effective `desktopScreen` policy from a `ConfigFile`, failing closed to `"off"` when the file is corrupt
/// or invalid on disk, and defaulting to `"all"` when no `ConfigFile` is provided (e.g. unit tests). Calls `raw()` first
/// so unwatched configs refresh after a disk repair.
export function desktopPolicyOfConfig(config: { isInvalid(): boolean; raw(): unknown } | undefined): DesktopScreenPolicy {
  if (config === undefined) return "all";
  const raw = config.raw();
  if (config.isInvalid()) return "off";
  return desktopScreenPolicy(raw);
}

export function desktopScreenAllowed(policy: DesktopScreenPolicy, isHome: boolean): boolean {
  if (policy === "all") return true;
  if (policy === "home") return isHome;
  return false;
}

export function isDesktopScreen(source: { id: string; kind?: string }): boolean {
  return source.kind === "desktop" || source.id === "desktop";
}

/// Whether agent session `key` belongs to the station's home workspace (fail-closed for empty or unknown remote ws).
export function sessionIsHome(
  store: { sessionWs(key: string): string | null | undefined },
  home: string | null,
  session: string,
): boolean {
  if (session === "") return false;
  const at = store.sessionWs(session);
  if (at === "") return false;
  if (at === null) return true;
  if (typeof at === "string") return home !== null && at === home;
  const rws = remoteWs(session);
  return home !== null && rws === home;
}

export function sessionDesktopAllowed(
  store: { sessionWs(key: string): string | null | undefined },
  home: string | null,
  session: string,
  policy: DesktopScreenPolicy,
): boolean {
  if (policy === "all") return true;
  if (policy === "off") return false;
  return sessionIsHome(store, home, session);
}
