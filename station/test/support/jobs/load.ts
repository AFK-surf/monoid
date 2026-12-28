// A station's load (station/src/jobs/load.ts `measure`) as station_list says it, in a line.

type Json = any;

export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/// What an older station's `describe` (no `load`) is said as.
export const OLDER = "unknown (older station)";

const GIB = 1024 ** 3;
function gib(bytes: number): string {
  const g = bytes / GIB;
  return `${g >= 100 ? Math.round(g) : Math.round(g * 10) / 10} GiB`;
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/// A GPU in a few words: Apple's chip and its cores (just the cores when the CPU's name already says the chip),
/// NVIDIA's memory and how busy.
function gpuText(gpu: Json, cpuModel: string): string {
  const cores = num(gpu?.cores);
  const name = typeof gpu?.name === "string" ? gpu.name : "GPU";
  const parts: string[] = [];
  if (cores !== null) parts.push(`${cores} cores`);
  const total = num(gpu?.memoryTotalBytes);
  const used = num(gpu?.memoryUsedBytes);
  if (total !== null) parts.push(used !== null ? `${gib(total - used)} of ${gib(total)} free` : gib(total));
  const busy = num(gpu?.busy);
  if (busy !== null) parts.push(`${Math.round(busy * 100)}% busy`);
  if (name === cpuModel && parts.length > 0) return `GPU ${parts.join(", ")}`;
  return parts.length > 0 ? `GPU ${name} (${parts.join(", ")})` : `GPU ${name}`;
}

/// One line saying a station's load (what `describe` answered as `load`), for station_list. Whatever a station leaves
/// out (or a newer one says otherwise) is left out of the line.
export function summary(load: Json): string {
  if (load === null || typeof load !== "object") return OLDER;
  if (typeof load.unavailable === "string") return `unknown (${load.unavailable})`;
  const cpuModel = typeof load.cpuModel === "string" ? load.cpuModel : "";
  const machine: string[] = [];
  const what = [load.arch, load.os].filter((s) => typeof s === "string" && s !== "").join(" ");
  if (what !== "") machine.push(what);
  const cpus = num(load.cpus);
  if (cpus !== null) machine.push(`${cpus} cores${cpuModel !== "" ? ` (${cpuModel})` : ""}`);
  if (Array.isArray(load.gpus)) for (const gpu of load.gpus) machine.push(gpuText(gpu, cpuModel));
  const busy: string[] = [];
  const share = num(load.cpuBusy?.share);
  if (share !== null) {
    const seconds = num(load.cpuBusy?.seconds);
    busy.push(`CPU ${Math.round(share * 100)}% busy ${seconds !== null ? `over the last ${seconds} s` : "just now"}`);
  }
  if (Array.isArray(load.loadAvg) && load.loadAvg.length === 3) busy.push(`load ${load.loadAvg.join(" / ")} (1 / 5 / 15 min)`);
  const room: string[] = [];
  const memTotal = num(load.memory?.totalBytes);
  const memFree = num(load.memory?.availableBytes);
  if (memTotal !== null && memFree !== null && memTotal > 0) room.push(`memory ${gib(memFree)} of ${gib(memTotal)} free`);
  const diskTotal = num(load.disk?.totalBytes);
  const diskFree = num(load.disk?.freeBytes);
  if (diskTotal !== null && diskFree !== null && diskTotal > 0) room.push(`disk ${gib(diskFree)} of ${gib(diskTotal)} free`);
  const r = load.running;
  const running =
    r && typeof r === "object"
      ? `running ${[plural(num(r.remoteTasks) ?? 0, "remote task"), plural(num(r.jobs) ?? 0, "job"), plural(num(r.services) ?? 0, "service"), plural(num(r.turns) ?? 0, "agent turn")].join(", ")}`
      : null;
  const ping = num(load.relay?.ping?.ms);
  const relay = ping !== null ? `relay ping ${ping} ms` : null;
  return [machine.join(", "), busy.join(", "), room.join(", "), running, relay].filter((s) => s !== null && s !== "").join("; ");
}

/// `describe`'s answer for station_list {station}: as it came, its load said in a line too (`summary`), or that an
/// older station says none. A sandbox has no load to say (its machine is made for a task): as the whole list says it.
export function detailed(described: Json): Json {
  if (described === null || typeof described !== "object" || described.kind === "sandbox") return described;
  if (!("load" in described)) return { ...described, load: OLDER };
  return { ...described, summary: summary(described.load) };
}
