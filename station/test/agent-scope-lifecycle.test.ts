import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AgentScopes,
  PROBE_AGAIN_MS,
  agentScopeArgv,
  probeScope,
  type ScopeProbeIo,
} from "../src/jobs/agent-scope.ts";

const UM = "/user.slice/user-1000.slice/user@1000.service";
const STATION = `${UM}/app.slice/stillfail-station.service`;
const SCOPE = `${UM}/stillfail.slice/stillfail-agents.slice/run-p9-i10.scope`;

function flushTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeGoodIo(opts: {
  systemdRun?: string;
  onProbeRun?: () => Promise<void>;
  onWeightRun?: () => void;
  defaultTasks?: string;
  stationPids?: string;
  throwOnWeightEnv?: boolean;
} = {}): ScopeProbeIo {
  const systemdRun = opts.systemdRun ?? "/usr/bin/systemd-run";
  const stationPids = opts.stationPids ?? "34767";
  const defaultTasks = opts.defaultTasks ?? stationPids;
  const files = new Map<string, string>([
    [`/sys/fs/cgroup${UM}/cgroup.subtree_control`, "cpu memory pids"],
    [`/sys/fs/cgroup${UM}/app.slice/memory.max`, "max"],
    [`/sys/fs/cgroup${UM}/app.slice/memory.high`, "max"],
    [`/sys/fs/cgroup${UM}/app.slice/pids.max`, "max"],
    [`/sys/fs/cgroup${UM}/app.slice/cpu.max`, "max 100000"],
    [`/sys/fs/cgroup${STATION}/memory.max`, "max"],
    [`/sys/fs/cgroup${STATION}/memory.high`, "max"],
    [`/sys/fs/cgroup${STATION}/cpu.max`, "max 100000"],
    [`/sys/fs/cgroup${STATION}/pids.max`, stationPids],
  ]);
  const probeLines = [
    `at\t${SCOPE}`,
    `at\t${UM}/stillfail.slice/stillfail-agents.slice`,
    `at\t${UM}/stillfail.slice`,
    `at\t${UM}`,
    `at\t/user.slice/user-1000.slice`,
    `at\t/user.slice`,
    `at\t`,
    `${UM}/stillfail.slice\tmemory.max\tmax`,
    `${UM}/stillfail.slice\tmemory.high\tmax`,
    `${UM}/stillfail.slice\tpids.max\tmax`,
    `${UM}/stillfail.slice/stillfail-agents.slice\tmemory.max\tmax`,
    `${UM}/stillfail.slice/stillfail-agents.slice\tmemory.high\tmax`,
    `${UM}/stillfail.slice/stillfail-agents.slice\tpids.max\tmax`,
    `${SCOPE}\tmemory.max\tmax`,
    `${SCOPE}\tmemory.high\tmax`,
    `${SCOPE}\tpids.max\t${stationPids}`,
  ];
  const env: NodeJS.ProcessEnv = opts.throwOnWeightEnv
    ? new Proxy({} as NodeJS.ProcessEnv, {
        get(_target, prop) {
          if (prop === "STILLFAIL_BACKGROUND_CPU_WEIGHT") throw new Error("env getter exploded");
          return undefined;
        },
      })
    : {};
  return {
    os: "linux",
    env,
    find: async (name) => (name === "systemd-run" ? systemdRun : `/usr/bin/${name}`),
    run: async (program, args) => {
      if (args.includes("set-property")) {
        opts.onWeightRun?.();
        return "";
      }
      if (program === systemdRun) {
        if (args.some((a) => a.includes("cpu.weight"))) {
          opts.onWeightRun?.();
          return "20\n";
        }
        await opts.onProbeRun?.();
        const word = args.at(-1)!;
        return `word\t${word}\npath\t${SCOPE}\n${probeLines.join("\n")}\n`;
      }
      if (args.includes("MainPID")) return "100\n";
      if (args.includes("DefaultTasksMax")) return `${defaultTasks}\n`;
      if (args.includes("KillMode")) return `KillMode=process\nControlGroup=${STATION}\n`;
      if (args.includes("cat")) return "[Service]\nExecStart=/x start\n";
      throw new Error(`unexpected ${program} ${args.join(" ")}`);
    },
    read: async (path) => {
      if (path === "/proc/self/cgroup") return `0::${STATION}`;
      if (path === "/proc/self/stat") return "100 (node) S 1 100 100 0 -1\n";
      return files.get(path) ?? null;
    },
  };
}

test("AgentScopes.configure({ io }) invalidates an in-flight probe and rejects stale state from the old io", async () => {
  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  let oldWeightCalls = 0;
  let newWeightCalls = 0;
  let newProbeCalls = 0;

  const oldIo = makeGoodIo({
    systemdRun: "/old/systemd-run",
    onProbeRun: () => oldGate,
    onWeightRun: () => {
      oldWeightCalls += 1;
    },
  });
  const newIo = makeGoodIo({
    systemdRun: "/new/systemd-run",
    onProbeRun: async () => {
      newProbeCalls += 1;
    },
    onWeightRun: () => {
      newWeightCalls += 1;
    },
  });

  let clock = 10_000;
  const scopes = new AgentScopes(() => oldIo, () => clock);
  scopes.configure({ enabled: () => true });

  const oldPromise = scopes.probe();
  // Reconfigure to a new io while oldIo's probe is still in flight.
  scopes.configure({ enabled: () => true, io: () => newIo });

  const newScope = await scopes.probe();
  assert.equal(newProbeCalls, 1);
  assert.deepEqual(newScope?.argv, agentScopeArgv("/new/systemd-run", true));

  // Now let the stale oldIo probe complete: it must NOT overwrite the new scope or run oldIo's background weight.
  releaseOld();
  await oldPromise;
  await flushTurn();

  assert.deepEqual(scopes.now()?.argv, agentScopeArgv("/new/systemd-run", true));
  assert.equal(oldWeightCalls, 0);
  assert.ok(newWeightCalls > 0);
});

test("AgentScopes.fellBack() invalidates an in-flight probe so a stale result cannot restore #scope", async () => {
  let releaseProbe!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let weightCalls = 0;

  const io = makeGoodIo({
    systemdRun: "/usr/bin/systemd-run",
    onProbeRun: () => gate,
    onWeightRun: () => {
      weightCalls += 1;
    },
  });

  const scopes = new AgentScopes(() => io, () => 10_000);
  scopes.configure({ enabled: () => true });

  const inFlight = scopes.probe();
  scopes.fellBack("runner", "scope shell did not run");

  releaseProbe();
  await inFlight;
  await flushTurn();

  assert.equal(scopes.now(), null);
  assert.equal(weightCalls, 0);
});

test("AgentScopes recovers from a backward wall-clock step instead of freezing re-probes", async () => {
  let probes = 0;
  let clock = 1_000_000;
  const scopes = new AgentScopes(
    () =>
      makeGoodIo({
        onProbeRun: async () => {
          probes += 1;
        },
      }),
    () => clock,
  );
  scopes.configure({ enabled: () => true });

  assert.notEqual(await scopes.probe(), null);
  assert.equal(probes, 1);

  scopes.fellBack("runner", "transient failure");
  assert.equal(scopes.now(), null);

  // Within PROBE_AGAIN_MS moving forward, do not re-probe yet.
  clock += PROBE_AGAIN_MS - 1;
  assert.equal(scopes.now(), null);
  await flushTurn();
  assert.equal(probes, 1);

  // Wall clock steps backward by 1 hour (NTP / VM resume): must re-probe instead of freezing for > 1h.
  clock = 1_000_000 - 3_600_000;
  const recovered = await scopes.probe();
  assert.notEqual(recovered, null);
  assert.equal(probes, 2);
});

test("AgentScopes.probe() handles synchronous io() throws without crashing now() or poisoning #probedAt, and catches weight rejections", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  // Subcase A: synchronous io() throw on first call does not throw out of now() or block retry on next call.
  {
    let calls = 0;
    const scopes = new AgentScopes(
      () => {
        calls += 1;
        if (calls === 1) throw new Error("io factory failed");
        return makeGoodIo();
      },
      () => 50_000,
    );
    scopes.configure({ enabled: () => true });

    assert.equal(scopes.now(), null);
    assert.equal(calls, 1);

    // Must not have stamped #probedAt on the failed factory call; immediate retry succeeds.
    const next = await scopes.probe();
    assert.notEqual(next, null);
    assert.equal(calls, 2);
  }

  // Subcase B: setBackgroundWeight throwing outside its internal try/catch produces zero unhandled rejections.
  {
    const scopes = new AgentScopes(() => makeGoodIo({ throwOnWeightEnv: true }), () => 50_000);
    scopes.configure({ enabled: () => true });

    const scope = await scopes.probe();
    assert.notEqual(scope, null);
    await flushTurn();
    assert.deepEqual(unhandled, []);
  }
});

test("probeScope() rejects empty DefaultTasksMax when station pids.max is 0 and handles non-Error rejections", async () => {
  // Subcase A: empty DefaultTasksMax must not coerce via Number("") === 0 to match stationPids === 0.
  {
    const io = makeGoodIo({ stationPids: "0", defaultTasks: "" });
    const res = await probeScope(io);
    assert.equal(res.scope, null);
    assert.match(res.why, /DefaultTasksMax/);
  }

  // Subcase B: non-Error rejection from io.run (systemd-run failure) returns clean why without throwing TypeError.
  {
    const base = makeGoodIo();
    const io: ScopeProbeIo = {
      ...base,
      run: async () => {
        throw "raw string rejection";
      },
    };
    const res = await probeScope(io);
    assert.equal(res.scope, null);
    assert.match(res.why, /raw string rejection/);
  }

  // Subcase C: non-Error rejection from io.read (cgroup read failure) returns clean why without throwing TypeError.
  {
    const base = makeGoodIo();
    const io: ScopeProbeIo = {
      ...base,
      read: async (path) => {
        if (path === "/proc/self/cgroup") return `0::${STATION}`;
        throw { code: "EIO" };
      },
    };
    const res = await probeScope(io);
    assert.equal(res.scope, null);
    assert.match(res.why, /the cgroups do not read/);
  }
});
