// Advanced mesh settings, read when the station starts. An absent choice uses the default BBRv3 controller.
export type Congestion = "cubic" | "bbr";
export const BACKUP_KEEP_ALIVE_MS = 15000;
export const BACKUP_IDLE_MS = 45000;

export function congestionOf(raw: any): Congestion {
  return raw?.network?.congestion === "cubic" ? "cubic" : "bbr";
}
export function backupSlowTimingOf(raw: any, allow = true): boolean {
  return allow && raw?.network?.backupSlowTiming !== false;
}
export function backupTimingOf(raw: any, allow = true): { backupKeepAliveMs: number; backupIdleMs: number } | {} {
  return backupSlowTimingOf(raw, allow) ? { backupKeepAliveMs: BACKUP_KEEP_ALIVE_MS, backupIdleMs: BACKUP_IDLE_MS } : {};
}
/// Whether any connected workspace in `cloudState` lists at least one other station or rig besides this station.
/// When every connected workspace has only this single station, Mainline DHT defaults to off.
export function hasOtherStationInWorkspaces(cloudState: any): boolean {
  if (!cloudState || typeof cloudState !== "object") return false;
  const selfId = typeof cloudState.station === "string" ? cloudState.station : "";
  const listHasOther = (items: unknown): boolean => {
    if (!Array.isArray(items)) return false;
    for (const item of items) {
      const id = typeof (item as any)?.id === "string" ? (item as any).id : "";
      if (id !== "" && id !== selfId) return true;
    }
    return false;
  };
  if (listHasOther(cloudState.peers) || listHasOther(cloudState.rigs)) return true;
  if (Array.isArray(cloudState.joined)) {
    for (const j of cloudState.joined) {
      if (listHasOther(j?.peers) || listHasOther(j?.rigs)) return true;
    }
  }
  if (Array.isArray(cloudState.controlled_workspaces)) {
    for (const cw of cloudState.controlled_workspaces) {
      if (listHasOther(cw?.peers)) return true;
    }
  }
  if (listHasOther(cloudState.inbound_controllers)) return true;
  return false;
}
export function dhtDefaultOf(cloudState: any): boolean {
  return hasOtherStationInWorkspaces(cloudState);
}
export function dhtExplicitOf(raw: any): boolean | undefined {
  return typeof raw?.network?.dht === "boolean" ? raw.network.dht : undefined;
}
export function dhtOf(raw: any, cloudState?: any, envNoDht = false): boolean {
  if (envNoDht) return false;
  const explicit = dhtExplicitOf(raw);
  return explicit !== undefined ? explicit : dhtDefaultOf(cloudState);
}
export function checkNetwork(raw: any): void {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("network: expected an object");
  if (raw.congestion !== undefined && raw.congestion !== "cubic" && raw.congestion !== "bbr") throw new Error("network.congestion: expected cubic or bbr");
  if (raw.backupSlowTiming !== undefined && typeof raw.backupSlowTiming !== "boolean") throw new Error("network.backupSlowTiming: expected a boolean");
  if (raw.dht !== undefined && typeof raw.dht !== "boolean") throw new Error("network.dht: expected a boolean");
}
export const networkView = (raw: any, cloudState?: any, envNoDht = false) => ({
  congestion: congestionOf(raw),
  dht: dhtOf(raw, cloudState, envNoDht),
  dhtDefault: dhtDefaultOf(cloudState),
  dhtEnvOff: Boolean(envNoDht),
});
