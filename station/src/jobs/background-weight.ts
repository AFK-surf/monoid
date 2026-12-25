// The CPU weights that let the station go first. They count only while the CPU is contended: with the station idle the
// rest takes the whole machine as before.
//
// Its own unit's: STATION_CPU_WEIGHT against the 100 of whatever else is in its app.slice (a browser, a build's container
// moves itself there, out of its job's scope). What still runs in the station's cgroup shares it: its agents too, told
// from it by nice alone, unless `agentCgroup` moves them out.
//
// That of everything the station runs in scopes of its own (its jobs' JOBS_SLICE, linux-cgroup.ts, and its agents'
// AGENTS_SLICE, agent-scope.ts) against app.slice. The kernel compares weights among one parent's children only: a weight
// on either slice would tell jobs from agents, never from the station. So it is set on BACKGROUND_SLICE, which systemd
// makes above both and beside the station's app.slice (100), once either slice's probe held.
//
// Both are runtime properties of the user manager, as the jobs' ceiling is (linux-cgroup.ts). They are best effort, never
// part of what the probes decide and never waited for by a start: where one cannot be set or does not read back, all runs
// as before, said why. `STILLFAIL_STATION_CPU_WEIGHT` and `STILLFAIL_BACKGROUND_CPU_WEIGHT` set them (100: as with none;
// 0: left as it is).
//
// The slice is one for the user manager, whichever station made it, and the unit is the installed station's, so only the
// station that manager's own unit runs sets either (`ownUnit`): one started by hand or by a test, on a machine with a
// station of its own, leaves them alone.

/// The slice above JOBS_SLICE and AGENTS_SLICE.
export const BACKGROUND_SLICE = "stillfail.slice";

/// Its weight against the station's 100: a sixth of a contended CPU.
export const BACKGROUND_CPU_WEIGHT = 20;

/// The station's unit's weight against the 100 of each other unit in its app.slice.
export const STATION_CPU_WEIGHT = 500;

/// What a scope in one of the slices is asked: the cpu.weight of the slice above its own.
export const BACKGROUND_WEIGHT_SCRIPT = `d="/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)"; d=\${d%/*}; cat "\${d%/*}/cpu.weight"`;

/// What a variable asked for, a whole number from 1 to 10000 (what the kernel takes) or 0 (none set), else `usual`.
export function cpuWeight(asked: string | undefined, usual: number): number {
  const said = asked?.trim() ?? "";
  return /^\d+$/.test(said) && Number(said) <= 10_000 ? Number(said) : usual;
}

export const weightArgs = (unit: string, weight: number): string[] => ["--user", "set-property", "--runtime", "--", unit, `CPUWeight=${weight}`];

export type WeightIo = {
  env: NodeJS.ProcessEnv;
  find: (name: string) => Promise<string | null>;
  run: (program: string, args: string[]) => Promise<string>;
  /// A file, its first line at least; null where it is not there.
  read: (path: string) => Promise<string | null>;
};

/// This process's cgroup and its unit, where this is what that unit runs: its main process, or started by it (the
/// launcher). A station started any other way shares at most the unit's cgroup (an agent's shell in it), or is in a job's
/// scope, a login's session, no unit of this manager: none has it for a main process.
async function ownUnit(io: WeightIo, systemctl: string): Promise<{ path: string; unit: string } | null> {
  const [, path, unit] = /^0::(\/(?:.*\/)?([^/\s]+))\/*\s*$/m.exec((await io.read("/proc/self/cgroup").catch(() => null)) ?? "") ?? [];
  // (`pid (comm) state ppid …`: a comm may hold spaces and brackets)
  const own = /^(\d+) \(.*\) \S+ (\d+) /.exec((await io.read("/proc/self/stat").catch(() => null)) ?? "");
  if (path === undefined || unit === undefined || own === null) return null;
  const main = (await io.run(systemctl, ["--user", "show", "-p", "MainPID", "--value", "--", unit]).catch(() => "")).trim();
  return Number(main) > 0 && (main === own[1] || main === own[2]) ? { path, unit } : null;
}

const NOT_ITS_UNIT = "not the station this user manager runs";

function inEffect(said: string, weight: number): number | string {
  const got = said.trim();
  return got === String(weight) ? weight : `cpu.weight reads ${got.split("\n")[0]!.slice(0, 40) || "nothing"}, not ${weight}`;
}

const whyOf = (error: unknown): string => ((error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "").slice(0, 200);

/// Sets the station's own unit's weight and reads it back from its cgroup. The weight in effect, or a string: why not.
export async function setStationWeight(io: WeightIo): Promise<number | string> {
  const weight = cpuWeight(io.env.STILLFAIL_STATION_CPU_WEIGHT, STATION_CPU_WEIGHT);
  if (weight === 0) return "STILLFAIL_STATION_CPU_WEIGHT=0";
  try {
    const systemctl = await io.find("systemctl");
    if (systemctl === null) return "no systemctl";
    const own = await ownUnit(io, systemctl);
    if (own === null) return NOT_ITS_UNIT;
    await io.run(systemctl, weightArgs(own.unit, weight));
    // (the manager answers before it writes the cgroup: it has by its next answer)
    const group = (await io.run(systemctl, ["--user", "show", "-p", "ControlGroup", "--value", "--", own.unit])).trim();
    if (group !== own.path) return `${own.unit}'s cgroup is not the station's`;
    return inEffect((await io.read(`/sys/fs/cgroup${own.path}/cpu.weight`)) ?? "", weight);
  } catch (error) {
    return whyOf(error);
  }
}

/// Sets the weight and reads it back from a scope started with `within` (systemd-run and its words up to and including
/// `--`, as the slice's own probe found them to work). The weight in effect, or a string: why not.
export async function setBackgroundWeight(io: WeightIo, within: string[]): Promise<number | string> {
  const weight = cpuWeight(io.env.STILLFAIL_BACKGROUND_CPU_WEIGHT, BACKGROUND_CPU_WEIGHT);
  if (weight === 0) return "STILLFAIL_BACKGROUND_CPU_WEIGHT=0";
  try {
    const systemctl = await io.find("systemctl");
    if (systemctl === null) return "no systemctl";
    if ((await ownUnit(io, systemctl)) === null) return NOT_ITS_UNIT;
    await io.run(systemctl, weightArgs(BACKGROUND_SLICE, weight));
    return inEffect(await io.run(within[0]!, [...within.slice(1), "/bin/sh", "-c", BACKGROUND_WEIGHT_SCRIPT]), weight);
  } catch (error) {
    return whyOf(error);
  }
}
