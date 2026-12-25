// What a station tells the others of its machine and how busy it is, for agents choosing
// where a station_task runs: `describe` answers it as `load`, station_list says it. Measured where the station's own
// pages measure it (api/host.ts: GET /host and the events' host samples, the ten-second cache shared), plus what only
// this needs: the CPUs over about a minute (Host.recentBusy), the GPUs (gpu.ts), what runs here and the relay.
// How a load is said is test/support/jobs/load.ts's, given on here.
import type { Gpu } from "./gpu.ts";
import { num } from "../../test/support/jobs/load.ts";

export { OLDER, detailed, summary } from "../../test/support/jobs/load.ts";

export type Load = {
  os: string;
  arch: string;
  cpus: number | null;
  cpuModel: string;
  /// How busy the CPUs have been (0–1) over `seconds` (about a minute; null: since the moment before).
  cpuBusy: { share: number; seconds: number | null } | null;
  /// The run queue over 1, 5 and 15 minutes; null where the machine has none (Windows).
  loadAvg: number[] | null;
  memory: { totalBytes: number | null; availableBytes: number | null };
  /// The file system holding the station's data, where remote tasks run (remote/sessions).
  disk: { path: string; totalBytes: number | null; freeBytes: number | null };
  gpus: Gpu[] | null;
  running: { remoteTasks: number; jobs: number; services: number; turns: number };
  /// Its home relay, and how long a ping to one of still.fail's relays took (mesh/relays.ts); null off the mesh.
  relay: { home: string | null; ping: { relay: string; ms: number } | null } | null;
  checkedAt: number | null;
};

export type LoadParts = {
  /// (its sample says the GPUs too, as far as they answered within a moment: api/host.ts `sample`)
  host: { sample(): Promise<any>; recentBusy(): Promise<{ busy: number; seconds: number } | null> | { busy: number; seconds: number } | null };
  gpus: { read(): Promise<Gpu[] | null> };
  running(): Load["running"];
  relay(): Load["relay"];
};

/// The station's load now: the host's sample, its GPUs too (`gpus` read only where it says none at all). Read beside
/// it again, the GPUs were asked twice, and a GPU command slower than LOAD_WAIT_MS (jobs/remote.ts) lost the whole
/// measure, CPU, memory and disk too (2026-11-15: station_list said `not measured within 1 s` of a busy Mac).
export async function measure(parts: LoadParts): Promise<Load> {
  const info = await parts.host.sample();
  const gpus: Gpu[] | null = info?.gpus !== undefined ? info.gpus : await parts.gpus.read().catch(() => null);
  const recent = await parts.host.recentBusy();
  const cpus = num(info?.cpus);
  const total = num(info?.memory?.totalBytes);
  const used = num(info?.memory?.usedBytes);
  const memTotal = total !== null && total > 0 ? total : null;
  const available = info?.memory?.known !== false && memTotal !== null && used !== null && used >= 0 && used <= memTotal ? memTotal - used : null;
  const size = num(info?.disk?.totalBytes);
  const diskTotal = size !== null && size > 0 ? size : null;
  const free = num(info?.disk?.freeBytes);
  return {
    os: String(info?.os ?? ""),
    arch: String(info?.arch ?? ""),
    cpus: cpus !== null && cpus > 0 ? cpus : null,
    cpuModel: String(info?.cpuModel ?? ""),
    cpuBusy: recent !== null ? { share: recent.busy, seconds: recent.seconds } : typeof info?.cpuBusy === "number" ? { share: info.cpuBusy, seconds: null } : null,
    loadAvg: Array.isArray(info?.loadAvg) ? info.loadAvg : null,
    memory: { totalBytes: memTotal, availableBytes: available },
    disk: { path: String(info?.disk?.path ?? ""), totalBytes: diskTotal, freeBytes: diskTotal !== null && free !== null && free >= 0 && free <= diskTotal ? free : null },
    gpus,
    running: parts.running(),
    relay: parts.relay(),
    checkedAt: num(info?.checkedAt),
  };
}

/// The station's relay as its mesh last saw it: where iroh homes, and the last ping (mesh/relays.ts notes it).
export class Net {
  home: () => string | null = () => null;
  private ping: { relay: string; ms: number } | null = null;
  /// Off the mesh again: nothing known.
  private on = false;

  attach(home: () => string | null): () => void {
    this.home = home;
    this.on = true;
    return () => {
      this.home = () => null;
      this.ping = null;
      this.on = false;
    };
  }

  pinged(relay: string, ms: number): void {
    this.ping = { relay, ms: Math.round(ms) };
  }

  seen(): Load["relay"] {
    return this.on ? { home: this.home(), ping: this.ping } : null;
  }
}
