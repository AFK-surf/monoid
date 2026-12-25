// The CPU weight of everything the station runs in scopes of its own (its jobs' JOBS_SLICE, linux-cgroup.ts, and its
// agents' AGENTS_SLICE, agent-scope.ts) against the station itself. The kernel compares weights among one parent's
// children only: a weight on either slice would tell jobs from agents, never from the station. So it is set on
// BACKGROUND_SLICE, which systemd makes above both and beside the station's app.slice (100). It counts only while the CPU
// is contended: with the station idle they take the whole machine as before.
//
// A runtime property of the user manager, as the jobs' ceiling is (linux-cgroup.ts), set after either slice's probe held.
// It is best effort and never part of what the probes decide: where it cannot be set or does not read back, jobs and
// agents run as before, said why. `STILLFAIL_BACKGROUND_CPU_WEIGHT` sets it (100: as with none; 0: left as it is).
//
// The slice is one for the user manager, whichever station made it, so only the station that manager's own unit runs sets
// it (`runsAsUnit`): one started by hand or by a test, on a machine with a station of its own, leaves it alone.

/// The slice above JOBS_SLICE and AGENTS_SLICE.
export const BACKGROUND_SLICE = "stillfail.slice";

/// Its weight against the station's 100: a sixth of a contended CPU.
export const BACKGROUND_CPU_WEIGHT = 20;

/// What a scope in one of the slices is asked: the cpu.weight of the slice above its own.
export const BACKGROUND_WEIGHT_SCRIPT = `d="/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)"; d=\${d%/*}; cat "\${d%/*}/cpu.weight"`;

/// STILLFAIL_BACKGROUND_CPU_WEIGHT, a whole number from 1 to 10000 (what the kernel takes) or 0 (none set), else
/// BACKGROUND_CPU_WEIGHT.
export function backgroundWeight(env: NodeJS.ProcessEnv): number {
  const asked = env.STILLFAIL_BACKGROUND_CPU_WEIGHT?.trim() ?? "";
  return /^\d+$/.test(asked) && Number(asked) <= 10_000 ? Number(asked) : BACKGROUND_CPU_WEIGHT;
}

export const backgroundWeightArgs = (weight: number): string[] => ["--user", "set-property", "--runtime", BACKGROUND_SLICE, `CPUWeight=${weight}`];

export type WeightIo = {
  env: NodeJS.ProcessEnv;
  find: (name: string) => Promise<string | null>;
  run: (program: string, args: string[]) => Promise<string>;
  /// A file, its first line at least; null where it is not there.
  read: (path: string) => Promise<string | null>;
};

/// Whether this process is what its own cgroup's unit runs: the unit's main process, or started by it (the launcher). A
/// station started any other way shares at most the unit's cgroup (an agent's shell in it), or is in a job's scope, a
/// login's session, no unit of this manager: none has it for a main process.
async function runsAsUnit(io: WeightIo, systemctl: string): Promise<boolean> {
  const unit = /^0::.*\/([^/\n]+)$/m.exec((await io.read("/proc/self/cgroup")) ?? "")?.[1];
  // (`pid (comm) state ppid …`: a comm may hold spaces and brackets)
  const own = /^(\d+) \(.*\) \S+ (\d+) /.exec((await io.read("/proc/self/stat")) ?? "");
  if (unit === undefined || own === null) return false;
  const main = (await io.run(systemctl, ["--user", "show", "-p", "MainPID", "--value", unit])).trim();
  return Number(main) > 0 && (main === own[1] || main === own[2]);
}

/// Sets the weight and reads it back from a scope started with `within` (systemd-run and its words up to and including
/// `--`, as the slice's own probe found them to work). The weight in effect, or a string: why not.
export async function setBackgroundWeight(io: WeightIo, within: string[]): Promise<number | string> {
  const weight = backgroundWeight(io.env);
  if (weight === 0) return "STILLFAIL_BACKGROUND_CPU_WEIGHT=0";
  try {
    const systemctl = await io.find("systemctl");
    if (systemctl === null) return "no systemctl";
    if (!(await runsAsUnit(io, systemctl))) return "not the station this user manager runs";
    await io.run(systemctl, backgroundWeightArgs(weight));
    const got = (await io.run(within[0]!, [...within.slice(1), "/bin/sh", "-c", BACKGROUND_WEIGHT_SCRIPT])).trim();
    return got === String(weight) ? weight : `cpu.weight reads ${got.split("\n")[0]!.slice(0, 40) || "nothing"}, not ${weight}`;
  } catch (error) {
    return ((error as Error).message.split("\n")[0] ?? "").slice(0, 200);
  }
}
