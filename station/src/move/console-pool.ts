// Shared console_only account-pool matching helpers for chat migration (1:1 with Pion host_upkeep/src/accounts_of.pion).
import { createHash } from "node:crypto";
import { profileRuntimes } from "../agents/profiles.ts";
import { runtimeKind, runtimeLabel } from "../agents/runtime.ts";
import type { AccountOf } from "../replica/handover.ts";

type Json = any;

/// What a profile of config.json is known by across the workspace (handover.ts `AccountOf`): the share it is or is a
/// copy of; the key it runs with; one moved here keeps its id (`own`); this machine's login: none.
export function accountOf(p: Json, station: string): AccountOf | null {
  if (p === undefined || p === null || p.machine === true) return null;
  const name = typeof p.name === "string" && p.name !== "" ? p.name : String(p.id);
  if (p.share !== null && typeof p.share === "object" && typeof p.share.id === "string") return { share: p.share.id, name };
  if (p.access?.kind !== "subscription" && p.env !== null && typeof p.env === "object" && Object.keys(p.env).length > 0) {
    const env = Object.fromEntries(Object.entries(p.env).sort(([a], [b]) => a.localeCompare(b)));
    return { key: createHash("sha256").update(JSON.stringify([p.runtime ?? "", env])).digest("hex").slice(0, 32), name };
  }
  return { own: `${p.id}@${station}`, name };
}

export function isPoolBorrowedProfile(p: Json): boolean {
  return p !== null && typeof p === "object" && p.share?.borrowed === true && p.share?.origin === "pool";
}

export function poolProfileServesWs(p: Json, ws: string, home: string): boolean {
  if (p === null || typeof p !== "object") return false;
  if (p.disabled === true || p.enabled === false) return false;
  const wss = p.share?.workspaces;
  if (Array.isArray(wss)) {
    const eff = ws !== "" ? ws : home;
    if (eff === "") return false;
    return wss.some((x: unknown) => x === eff);
  }
  return true;
}

export function profileRuntimesOf(p: Json): string[] {
  if (p === null || typeof p !== "object") return [];
  const out: string[] = [];
  if (Array.isArray(p.runtimes)) {
    for (const item of p.runtimes) {
      if (typeof item === "string" && item !== "" && !out.includes(item)) out.push(item);
    }
    if (out.length > 0) return out;
  }
  if (typeof p.runtime === "string" && p.runtime !== "") return [p.runtime];
  return [];
}

/// Runtimes a Console pool profile can serve for migrated chats: derived via canonical `profileRuntimes(p)`
/// (handling `codex -> mar`, `anthropic-api -> claude/dsh/pi/mar`, `opencode-go`, `api-provider`, etc.),
/// rejecting `runtime === "mar"` and `access.kind === "service"`, excluding `"acp"`, and merging any non-`"acp"`/`"mar"`
/// entries from `p.runtimes`.
export function poolProfileRuntimes(p: Json): string[] {
  if (p === null || typeof p !== "object") return [];
  if (p.runtime === "mar" || p.access?.kind === "service") return [];
  const out: string[] = [];
  for (const rt of profileRuntimes(p)) {
    if (rt !== "acp" && !out.includes(rt)) out.push(rt);
  }
  if (Array.isArray(p.runtimes)) {
    for (const item of p.runtimes) {
      if (typeof item === "string" && item !== "" && item !== "acp" && item !== "mar" && !out.includes(item)) {
        out.push(item);
      }
    }
  }
  return out;
}

export function consolePoolProfiles(profiles: readonly Json[], ws: string, home: string): Json[] {
  return profiles.filter((p) => isPoolBorrowedProfile(p) && poolProfileServesWs(p, ws, home));
}

export function consolePoolRuntimes(profiles: readonly Json[], ws: string, home: string): string[] {
  const out: string[] = [];
  for (const p of profiles) {
    if (typeof p?.id !== "string" || p.id === "") continue;
    if (!isPoolBorrowedProfile(p) || !poolProfileServesWs(p, ws, home)) continue;
    for (const rt of poolProfileRuntimes(p)) {
      if (!out.includes(rt)) out.push(rt);
    }
  }
  return out;
}

export function consolePoolProfileForRuntime(profiles: readonly Json[], ws: string, home: string, runtime: string): string | null {
  if (runtime === "" || runtime === "acp") return null;
  for (const p of profiles) {
    if (typeof p?.id !== "string" || p.id === "") continue;
    if (!isPoolBorrowedProfile(p) || !poolProfileServesWs(p, ws, home)) continue;
    if (poolProfileRuntimes(p).includes(runtime)) return p.id;
  }
  return null;
}

/// Exact match against `effProfiles` under `console_only`:
/// - rejects `"acp"` unconditionally;
/// - when `rts` is non-empty, requires the matched pool profile to support every requested runtime;
/// - matches `a.own` ONLY when `here !== ""` and `a.own === `${p.id}@${here}`` (preventing cross-station ID collisions).
export function consolePoolExactMatch(
  effProfiles: readonly Json[],
  here: string,
  a: { share?: string; key?: string; own?: string; name?: string },
  rts: readonly string[],
): string | null {
  if (rts.includes("acp")) return null;
  for (const p of effProfiles) {
    if (typeof p?.id !== "string" || p.id === "" || p.machine === true) continue;
    if (rts.length > 0) {
      const supported = poolProfileRuntimes(p);
      if (!rts.every((rt) => supported.includes(rt))) continue;
    }
    const it = accountOf(p, here);
    if (it === null) continue;
    if (a.share !== undefined && a.share !== "" && (it.share === a.share || p.id === a.share)) return p.id;
    if (a.key !== undefined && a.key !== "" && it.key === a.key) return p.id;
    if (a.own !== undefined && a.own !== "" && here !== "" && a.own === `${p.id}@${here}`) return p.id;
  }
  return null;
}

export function parseRuntimesJson(v: unknown): string[] {
  if (typeof v === "string") return v !== "" ? [v] : [];
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (const item of v) {
      if (typeof item === "string" && item !== "" && !out.includes(item)) out.push(item);
    }
    return out;
  }
  return [];
}

export function formatRuntimeLabel(runtime: string): string {
  const kind = runtimeKind(runtime);
  const label = kind !== undefined ? runtimeLabel(kind) : "";
  return label !== "" ? label : runtime;
}

export function formatRuntimesList(runtimes: readonly string[]): string {
  const labels: string[] = [];
  for (const r of runtimes) {
    if (r === "") continue;
    const label = formatRuntimeLabel(r);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.join(", ");
}

/// Single source of truth for all account bindings carried by a connect entry (1:1 with Pion `connects_move.pion`):
/// `bind.profile`, `bind.profiles`, `bind.auto.tiers.*.profile`, `bind.auto.tiers.*.profiles`,
/// `workerBind.profile`, and `workerBind.profiles`.
export function connectBoundProfiles(entry: unknown): string[] {
  if (entry === null || typeof entry !== "object") return [];
  const e = entry as Record<string, any>;
  const out: string[] = [];
  const pushStr = (v: unknown) => {
    if (typeof v === "string" && v !== "" && !out.includes(v)) out.push(v);
  };
  const pushArr = (v: unknown) => {
    if (Array.isArray(v)) for (const x of v) pushStr(x);
  };
  const bind = e.bind;
  if (bind !== null && typeof bind === "object") {
    pushStr(bind.profile);
    pushArr(bind.profiles);
    const tiers = bind.auto?.tiers;
    if (tiers !== null && typeof tiers === "object" && !Array.isArray(tiers)) {
      for (const tier of Object.values(tiers)) {
        if (tier !== null && typeof tier === "object") {
          pushStr((tier as Record<string, unknown>).profile);
          pushArr((tier as Record<string, unknown>).profiles);
        }
      }
    }
  }
  const wb = e.workerBind;
  if (wb !== null && typeof wb === "object") {
    pushStr(wb.profile);
    pushArr(wb.profiles);
  }
  return out;
}

export function hasConnectBinding(entry: unknown): boolean {
  return connectBoundProfiles(entry).length > 0;
}
