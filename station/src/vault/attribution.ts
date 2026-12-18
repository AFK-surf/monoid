import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { platform } from "../platform/index.ts";
import type { Grant, Timeout } from "./crypto.ts";

export type StartupCause = "handover" | "host_reboot" | "process_cold" | "station_cold";
export type Startup = { cause: StartupCause; at: number; boot: string };

export function hostBootId(now: number): string {
  try {
    if (platform.os === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); // sync: one procfs marker at startup
    return "uptime:" + Math.floor(now - uptime());
  } catch { return ""; }
}

export function startup(db: DatabaseSync, at: number, carried: boolean, boot = hostBootId(at)): Startup {
  const row = db.prepare("SELECT v FROM vault_meta WHERE k='last_boot'").get();
  let old = String(row?.v ?? "");
  if (old.startsWith("{")) {
    try { old = JSON.parse(old).boot; } catch { old = ""; }
    if (typeof old !== "string") old = "";
  }
  const same = old === boot || (old.startsWith("uptime:") && boot.startsWith("uptime:") &&
    Math.abs(Number(old.slice(7)) - Number(boot.slice(7))) <= 120);
  const cause = carried ? "handover" : !boot || !old ? "station_cold" : same ? "process_cold" : "host_reboot";
  const start = { boot, at, cause } satisfies Startup;
  // Anchor clock drift to the first observation of this boot.
  if (boot && !same) db.prepare("INSERT OR REPLACE INTO vault_meta(k,v) VALUES ('last_boot',?)").run(boot);
  if ((cause === "process_cold" || cause === "host_reboot") && db.prepare("SELECT 1 FROM vaults LIMIT 1").get()) {
    db.prepare("INSERT INTO vault_audit(ws,at,request,vault,item,session,kind,detail) SELECT ws,?,'','','','','cold_start',? FROM (SELECT DISTINCT ws FROM vaults LIMIT 64)").run(at, cause);
  }
  return start;
}

export function requestLoss(start: Startup, at: number, what: "box" | "secret" | "save"): string {
  return lost(at > 0 && at < start.at ? start.cause : "station_cold", what);
}

export function lost(cause: StartupCause, what: "box" | "secret" | "save"): string {
  if (cause === "host_reboot") {
    if (what === "box") return "this station no longer holds the request's box (the host machine rebooted): ask again";
    if (what === "secret") return "the secret is gone (the host machine rebooted): the agent asks again";
    return "What it asked to keep was lost when the host machine rebooted; ask again only if it is still needed.";
  }
  if (cause === "process_cold") {
    if (what === "box") return "this station no longer holds the request's box (the station process restarted cold): ask again";
    if (what === "secret") return "the secret is gone (the station process restarted cold): the agent asks again";
    return "What it asked to keep was lost when the station process restarted cold without handover; ask again only if it is still needed.";
  }
  if (what === "box") return "this station no longer holds the request's box (it restarted): ask again";
  if (what === "secret") return "the secret is gone (the station restarted): the agent asks again";
  return "What it asked to keep was lost as the station restarted; ask again only if it is still needed.";
}

export const unknown = "no such grant here: secret_list shows the grants you hold; ask again";
export const revoked = "this grant was revoked: ask again";
export const spent = "this grant was for one use and is used: ask again";
export const archived = "this grant ended with its chat (archived): ask again";
export const another = "this grant is another session's";

export function expired(timeout?: Timeout): string {
  const n = timeout?.seconds ?? 0;
  const duration = n % 86400 === 0 ? n / 86400 + "d" : n % 3600 === 0 ? n / 3600 + "h" : n % 60 === 0 ? n / 60 + "m" : n + "s";
  return "this grant ran out" + (timeout && n > 0 ? " (" + timeout.kind + " " + duration + ")" : "") + ": ask again";
}

// Keep only the public timing fields, even if a signed timeout carries extra properties.
export function timing({ at, scope, exp, timeout }: Pick<Grant, "at" | "scope" | "exp" | "timeout">) {
  return { grantedAt: at, grantedScope: scope, grantedExp: exp,
    grantedTimeout: timeout && { kind: timeout.kind, seconds: timeout.seconds } };
}

type Metadata = { grantedAt?: number; grantedScope?: string; grantedExp?: number; grantedTimeout?: Timeout };
export function missing(r: Metadata, start: Startup, now: number): string {
  const { grantedAt: at = 0, grantedScope: scope, grantedExp: exp = 0, grantedTimeout: timeout } = r;
  if (exp > 0 && now >= exp && timeout?.kind !== "idle") {
    return expired(timeout ?? (scope === "fixed" ? { kind: "fixed", seconds: exp - at } : undefined));
  }
  if (scope === "once") return "this grant was for one use or cleared before use: ask again";
  if (at > 0 && at < start.at) {
    switch (start.cause) {
      case "host_reboot": return "this grant was cleared when the host machine rebooted (encrypted grants are kept in memory only; normal station updates preserve them): ask again";
      case "process_cold": return "this grant was cleared when the station process restarted cold without handover (crash or handover timeout; encrypted grants are kept in memory only): ask again";
      case "station_cold": return "this grant was cleared when the station restarted cold (encrypted grants are kept in memory only): ask again";
    }
  }
  return "this grant ran out or ended (secret_list shows active grants): ask again";
}
