// The Colab sandboxes' pool (assets/agents/colab-sandbox.mjs): PlaintextKeyring sync from native Profiles
// (`homes/<id>/colab-auth.json`), which VM a task gets, which account starts a new one, waiting when none can,
// stopping idle ones, and the one ssh connection a task's ssh share (no `colab ssh --proxy-mode` each, which Colab
// refuses with 429 when asked a few times in seconds). Colab itself is a stand-in here (its CLI's answers: READY, 412 past 3 VMs/GPU, 503 when
// Google has none); the clock is the test's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
// @ts-expect-error: a plain .mjs of the station's assets
import { CLI, DRIVEMOUNT_PY, DRIVE_KEEP_WARM_MS, KEEP_WARM_MS, MOUNT_SPEC_KEEP_MS, MUX_PERSIST_S, MUX_RETRY_MS, PER_ACCOUNT, PYTHON_CANDIDATES, REFUSED_MS, acquire, activeLine, cliHomeOf, DRIVE_ACQUIRE_WAIT_MS, colabEnv, controlPathOf, driveMount, drivePathOf, ensureCli, ensureControlMaster, markDriveMounted, markNodeReady, reap, readMountSpec, release, resolveAccount, sshTo, syncKeyring } from "../assets/agents/colab-sandbox.mjs";

type Account = { id: string; authFile: string; name?: string; email?: string };
type Call = { account: string; vm: string | null; args: string[] };
type Run = { cmd: string; args: string[]; opts: { stdio?: unknown } };

/// A stand-in Colab: each account holds VMs up to its limit (`limits`, else PER_ACCOUNT); `unavailable`: Google has
/// none of a GPU free; `masters`: what each start of a master ssh connection gets ("ok", or what ssh's log then says).
/// The clock moves only as the pool sleeps (or the test says).
function fakeColab(o: { limits?: Record<string, number>; unavailable?: string[]; serverEndpoints?: Record<string, string[]>; masters?: string[] } = {}) {
  let clock = 1_000_000;
  const held = new Map<string, { account: string; gpu: string }>();
  const calls: Call[] = [];
  const runs: Run[] = [];
  const sleeps: number[] = [];
  const masters = [...(o.masters ?? [])];
  let masterAlive = false;
  const io = {
    now: () => clock,
    sleep: (ms: number) => { sleeps.push(ms); clock += ms; },
    // ssh: `-O check` / `-O exit` on the master's socket, `-M` starting one.
    run: (cmd: string, args: string[], opts: { stdio?: unknown }) => {
      runs.push({ cmd, args, opts });
      const sock = args[args.indexOf("-S") + 1] ?? "";
      if (args[0] === "-O" && args[1] === "check") return { status: masterAlive ? 0 : 255 };
      if (args[0] === "-O" && args[1] === "exit") { masterAlive = false; return { status: 0 }; }
      if (args[0] === "-M") {
        const outcome = masters.shift() ?? "ok";
        if (outcome === "ok") {
          masterAlive = true;
          writeFileSync(args.find((a) => a.startsWith("ControlPath="))!.slice("ControlPath=".length), "");
          return { status: 0 };
        }
        writeFileSync(args[args.indexOf("-E") + 1]!, outcome);
        return { status: 255 };
      }
      return { status: sock === "" ? 1 : 255 };
    },
    alive: (pid: number) => pid === process.pid,
    colab: (account: Account, vm: string | null, args: string[]) => {
      calls.push({ account: account.id, vm, args });
      if (args[0] === "new") {
        const gpu = args[args.indexOf("--gpu") + 1]!;
        if (o.unavailable?.includes(gpu)) return { code: 1, out: "503 Server Error: Service Unavailable" };
        const mine = [...held.values()].filter((h) => h.account === account.id && h.gpu === gpu).length;
        if (mine >= (o.limits?.[account.id] ?? PER_ACCOUNT)) return { code: 1, out: "[colab] Allocation refused (precondition failed)." };
        held.set(vm!, { account: account.id, gpu });
        return { code: 0, out: `[colab] Creating session '${vm}'...\n[colab] Session READY.\n` };
      }
      if (args[0] === "stop") {
        held.delete(vm!);
        return { code: 0, out: "[colab] Session terminated.\n" };
      }
      if (args[0] === "sessions") {
        const eps = o.serverEndpoints?.[account.id] ?? [];
        if (eps.length === 0) return { code: 0, out: "[colab] No active sessions found on server.\n" };
        return { code: 0, out: eps.map((ep, i) => `[${i}] ${ep} | READY`).join("\n") + "\n" };
      }
      return { code: 1, out: "unknown" };
    },
  };
  return { io, held, calls, runs, sleeps, setMasterAlive: (alive: boolean) => { masterAlive = alive; }, advance: (ms: number) => { clock += ms; } };
}

let pool = "";
let homesDir = "";

function makeAccounts(...ids: string[]): Account[] {
  return ids.map((id) => {
    const dir = join(homesDir, id);
    mkdirSync(dir, { recursive: true });
    const authFile = join(dir, "colab-auth.json");
    writeFileSync(authFile, JSON.stringify({ token: `tok-${id}`, refresh_token: `ref-${id}` }));
    return { id, authFile };
  });
}

const state = () => JSON.parse(readFileSync(join(pool, "state.json"), "utf8"));

/// `vm` gone from the pool's state, as reap leaves it once stopped.
function locked(vm: string) {
  const st = state();
  delete st.vms[vm];
  writeFileSync(join(pool, "state.json"), JSON.stringify(st));
}

describe("Colab sandboxes' pool", () => {
  beforeEach(() => {
    pool = mkdtempSync(join(tmpdir(), "colab-pool-"));
    homesDir = mkdtempSync(join(tmpdir(), "colab-homes-"));
  });
  afterEach(() => {
    // Master sockets live outside the pool (controlPathOf): those the tests made.
    let vms: string[] = [];
    try { vms = Object.keys(state().vms); } catch {}
    for (const vm of [...vms, "g4-11111111"]) rmSync(controlPathOf(pool, vm), { force: true });
    rmSync(pool, { recursive: true, force: true });
    rmSync(homesDir, { recursive: true, force: true });
  });

  test("syncKeyring seeds PlaintextKeyring from homes/<id>/colab-auth.json, skips when unchanged, and re-syncs on mtime or size change", () => {
    const [acct] = makeAccounts("p1");
    const runs: { cmd: string; args: string[]; home: string; backend: string }[] = [];
    const fakeRun = (cmd: string, args: string[], opts: { env: Record<string, string> }) => {
      runs.push({ cmd, args, home: opts.env.HOME ?? "", backend: opts.env.PYTHON_KEYRING_BACKEND ?? "" });
      return { status: 0, stdout: "", stderr: "" };
    };
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), true);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.cmd, "/fake/python");
    assert.equal(runs[0]!.args[2], acct.authFile);
    assert.equal(runs[0]!.home, cliHomeOf(pool, "p1"));
    assert.equal(runs[0]!.backend, "keyrings.alt.file.PlaintextKeyring");

    // Unchanged mtimeMs and size: no re-seed.
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), false);
    assert.equal(runs.length, 1);

    // Size changes: re-seeds.
    writeFileSync(acct.authFile, JSON.stringify({ token: "tok-p1-longer", refresh_token: "ref-p1" }));
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), true);
    assert.equal(runs.length, 2);

    // Same size, mtime changes: re-seeds.
    const future = new Date(Date.now() + 60_000);
    utimesSync(acct.authFile, future, future);
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), true);
    assert.equal(runs.length, 3);
  });

  test("syncKeyring reports spawn error when the venv interpreter cannot be launched (such as a dangling symlink)", () => {
    const [acct] = makeAccounts("p1");
    const enoent = Object.assign(new Error("spawnSync /fake/python ENOENT"), { code: "ENOENT" });
    const fakeRun = () => ({ status: null, stdout: null, stderr: null, error: enoent });
    assert.throws(
      () => syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }),
      /failed to sync Colab keyring for p1: spawnSync \/fake\/python ENOENT/,
    );
  });

  test("ensureCli pins google-colab-cli 0.8.1, probes python3.14, skips healthy venvs, and rebuilds dangling or outdated venvs", () => {
    assert.equal(CLI, "google-colab-cli==0.8.1");
    assert.equal(PYTHON_CANDIDATES[0], "python3.14");

    const { io } = fakeColab();
    const binDir = join(pool, "venv", "bin");
    const calls: { cmd: string; args: string[] }[] = [];
    let checkStatus = 0;

    const fakeRun = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === join(binDir, "python") && args[0] === "-c") return { status: checkStatus };
      if (cmd === "python3.14" && args[0] === "-c") return { status: 0 };
      if (cmd === "python3.14" && args[0] === "-m" && args[1] === "venv") {
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, "python"), "");
        return { status: 0 };
      }
      if (cmd === join(binDir, "pip") && args[0] === "install") {
        writeFileSync(join(binDir, "colab"), "");
        return { status: 0 };
      }
      return { status: 1 };
    };

    // Fresh pool: installs with python3.14 and CLI + keyrings.alt.
    assert.equal(ensureCli(pool, { io, run: fakeRun }), true);
    assert.ok(calls.some((c) => c.cmd === "python3.14" && c.args[1] === "venv"));
    assert.ok(calls.some((c) => c.cmd === join(binDir, "pip") && c.args.includes(CLI) && c.args.includes("keyrings.alt")));
    assert.equal(existsSync(join(pool, "venv.lock")), false);

    // Healthy venv on matching version: no rebuild.
    calls.length = 0;
    assert.equal(ensureCli(pool, { io, run: fakeRun }), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, join(binDir, "python"));

    // Outdated CLI version (e.g. 0.8.0): rebuilds to 0.8.1.
    calls.length = 0;
    checkStatus = 1;
    assert.equal(ensureCli(pool, { io, run: fakeRun }), true);
    assert.ok(calls.some((c) => c.cmd === join(binDir, "pip") && c.args.includes(CLI)));

    // Dangling python symlink while colab script still exists (after Homebrew prunes Python): rebuilds.
    calls.length = 0;
    checkStatus = 0;
    rmSync(join(binDir, "python"), { force: true });
    symlinkSync(join(pool, "missing-python"), join(binDir, "python"));
    assert.equal(ensureCli(pool, { io, run: fakeRun }), true);
    assert.ok(calls.some((c) => c.cmd === "python3.14" && c.args[1] === "venv"));
    assert.equal(existsSync(join(pool, "venv.lock")), false);

    // Missing Python >= 3.10 fails cleanly and releases lock.
    calls.length = 0;
    checkStatus = 1;
    assert.throws(
      () => ensureCli(pool, { io, pythons: ["python3.14"], run: () => ({ status: 1 }) }),
      /Python 3\.10 or newer/,
    );
    assert.equal(existsSync(join(pool, "venv.lock")), false);
  });

  test("no account available: the task fails telling the user to add one in Settings → Profiles → Google Colab", () => {
    const { io } = fakeColab();
    assert.throws(() => acquire(pool, "G4", "s1", [], io), /Settings → Profiles.*Google Colab/);
  });

  test("a chat's next task gets the VM its last one left; another chat's task gets a VM of its own while that one is held", () => {
    const accts = makeAccounts("a");
    const { io, calls } = fakeColab();
    const first = acquire(pool, "G4", "s1", accts, io);
    assert.equal(first.account, "a");
    release(pool, first.vm, io);
    const again = acquire(pool, "G4", "s1", accts, io);
    assert.equal(again.vm, first.vm);
    const other = acquire(pool, "G4", "s2", accts, io);
    assert.notEqual(other.vm, first.vm);
    assert.equal(calls.filter((c) => c.args[0] === "new").length, 2);
  });

  test("a new VM goes to the account holding fewest; one at its limit (412) is passed over for REFUSED_MS", () => {
    const accts = makeAccounts("b", "a"); // unsorted input is sorted by id
    const { io, held } = fakeColab({ limits: { a: 1 } });
    const vms = [
      acquire(pool, "G4", "s1", accts, io),
      acquire(pool, "G4", "s2", accts, io),
      acquire(pool, "G4", "s3", accts, io),
    ];
    // a, b, then a again (fewest held): refused there (412), so b.
    assert.deepEqual(vms.map((v) => v.account), ["a", "b", "b"]);
    assert.deepEqual([...held.values()].map((h) => h.account).sort(), ["a", "b", "b"]);
    assert.ok(state().refused["a:G4"] > 0);
  });

  test("per-account 3 VM/GPU cap: 4th concurrent task waits and fails after waitMs, releasing its queue slot", () => {
    const accts = makeAccounts("a");
    const { io } = fakeColab();
    for (let i = 0; i < PER_ACCOUNT; i++) acquire(pool, "G4", `s${i}`, accts, io);
    assert.throws(() => acquire(pool, "G4", "s-wait", accts, io, 10 * 60_000), /no G4 VM came free in 10 minutes/);
    assert.deepEqual(state().queue, []);
  });

  test("Google has none of a GPU (503): the account is tried again after REFUSED_MS, not at once", () => {
    const accts = makeAccounts("a");
    const { io, calls } = fakeColab({ unavailable: ["H100"] });
    assert.throws(() => acquire(pool, "H100", "s1", accts, io, REFUSED_MS * 3), /no H100 VM came free/);
    const tries = calls.filter((c) => c.args[0] === "new").length;
    assert.ok(tries >= 3 && tries <= 4, `tried ${tries} times`);
  });

  test("a VM no task holds is stopped KEEP_WARM_MS after its last task; one held is not; gone VMs are forgotten", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const held = acquire(pool, "G4", "s1", accts, fake.io);
    const free = acquire(pool, "G4", "s2", accts, fake.io);
    release(pool, free.vm, fake.io);
    // Write a vm record for another idle VM whose endpoint is gone from Colab server.
    const gone = acquire(pool, "L4", "s3", accts, fake.io);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(join(pool, "vms", `${gone.vm}.json`), JSON.stringify({ [gone.vm]: { endpoint: "m-gone" } }));
    release(pool, gone.vm, fake.io);

    fake.advance(KEEP_WARM_MS - 1);
    assert.deepEqual(reap(pool, accts, fake.io), []);
    // `gone` was not idle past KEEP_WARM_MS yet, but server `sessions` didn't list `m-gone`, so it was forgotten.
    assert.equal(state().vms[gone.vm], undefined);

    fake.advance(2);
    assert.deepEqual(reap(pool, accts, fake.io), [free.vm]);
    assert.deepEqual([...fake.held.keys()].sort(), [gone.vm, held.vm].sort());
    assert.deepEqual(Object.keys(state().vms), [held.vm]);
  });

  test("reap retains expired local VM state and file when credentials are temporarily missing, then stops and cleans up once credentials return", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const vm = acquire(pool, "G4", "s-missing-cred", accts, fake.io);
    const vmPath = join(pool, "vms", `${vm.vm}.json`);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(vmPath, JSON.stringify({ [vm.vm]: { endpoint: "m-1" } }));
    release(pool, vm.vm, fake.io);
    fake.advance(KEEP_WARM_MS + 10);

    // Round 1: credentials temporarily absent -> 0 stop calls, 0 false stopped, local VM file & state preserved.
    assert.deepEqual(reap(pool, [], fake.io), []);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop").length, 0);
    assert.equal(existsSync(vmPath), true, "VM record file must be preserved while credentials are missing");
    assert.equal(state().vms[vm.vm]?.state, "ready", "VM state must remain ready for next round retry");

    // Round 2: credentials restored -> real stop invoked and local VM file/state cleaned up.
    assert.deepEqual(reap(pool, accts, fake.io), [vm.vm]);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop" && c.args[2] === vm.vm).length, 1);
    assert.equal(existsSync(vmPath), false, "VM record file removed after confirmed stop");
    assert.equal(state().vms[vm.vm], undefined, "VM removed from state after confirmed stop");
  });

  test("reap restores retryable state when stop throws ENOENT or returns non-zero, then stops on the next round", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: ["m-retry"] } });
    const vm = acquire(pool, "G4", "s-stop-fail", accts, fake.io);
    const vmPath = join(pool, "vms", `${vm.vm}.json`);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(vmPath, JSON.stringify({ [vm.vm]: { endpoint: "m-retry" } }));
    release(pool, vm.vm, fake.io);
    fake.advance(KEEP_WARM_MS + 10);

    // Round 1a: stop throws ENOENT (credentials disappeared after enumeration) -> state restored to ready, VM retained.
    const origColab = fake.io.colab;
    let mode: "throw" | "fail" | "ok" = "throw";
    fake.io.colab = (account: Account, name: string | null, args: string[]) => {
      if (args[0] === "stop" && mode === "throw") {
        const err = Object.assign(new Error("ENOENT: colab-auth.json"), { code: "ENOENT" });
        throw err;
      }
      if (args[0] === "stop" && mode === "fail") {
        fake.calls.push({ account: account.id, vm: name, args });
        return { code: 1, out: "DNS lookup failed: host not found" };
      }
      return origColab(account, name, args);
    };
    assert.deepEqual(reap(pool, accts, fake.io), []);
    assert.equal(existsSync(vmPath), true, "VM record file preserved after ENOENT throw");
    assert.equal(state().vms[vm.vm]?.state, "ready", "VM state restored to ready after ENOENT throw");

    // Round 1b: stop returns non-zero transient error -> state restored to ready, VM retained.
    mode = "fail";
    assert.deepEqual(reap(pool, accts, fake.io), []);
    assert.equal(existsSync(vmPath), true, "VM record file preserved after non-zero stop");
    assert.equal(state().vms[vm.vm]?.state, "ready", "VM state restored to ready after non-zero stop");

    // Round 2: stop succeeds -> VM stopped and local state/file cleaned up.
    mode = "ok";
    assert.deepEqual(reap(pool, accts, fake.io), [vm.vm]);
    assert.equal(existsSync(vmPath), false, "VM record file removed after confirmed stop");
    assert.equal(state().vms[vm.vm], undefined, "VM removed from state after confirmed stop");
  });

  test("reap retains dead-starting VM with vm file when account credentials are missing, then stops once credentials return", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const vm = "g4-deadcred";
    const vmPath = join(pool, "vms", `${vm}.json`);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(vmPath, JSON.stringify({ [vm]: { endpoint: "m-dead" } }));
    writeFileSync(join(pool, "state.json"), JSON.stringify({
      vms: { [vm]: { account: "a", gpu: "G4", state: "starting", holder: 99999999, chat: "s-dead", used: 0 } },
      queue: [],
      refused: {},
    }));

    // Round 1: credentials missing -> dead-starting VM with vmFile is NOT stopped or deleted.
    assert.deepEqual(reap(pool, [], fake.io), []);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop").length, 0);
    assert.equal(existsSync(vmPath), true, "dead-starting VM file preserved while credentials are missing");
    assert.equal(state().vms[vm]?.state, "starting", "dead-starting VM state preserved for retry");

    // Round 2: credentials return -> dead-starting VM is stopped and cleaned up.
    assert.deepEqual(reap(pool, accts, fake.io), [vm]);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop" && c.args[2] === vm).length, 1);
    assert.equal(existsSync(vmPath), false, "dead-starting VM file removed after confirmed stop");
    assert.equal(state().vms[vm], undefined, "dead-starting VM removed from state after confirmed stop");
  });
  test("a master connection's socket path stays short however long the pool's path, and differs by pool", () => {
    const longPool = join(pool, "x".repeat(160));
    const sock = controlPathOf(longPool, "a100-12345678");
    assert.ok(Buffer.byteLength(sock) < 90, `${sock}: ${Buffer.byteLength(sock)} bytes`);
    assert.ok(sock.endsWith("-a100-12345678.sock"));
    assert.notEqual(controlPathOf(join(pool, "other"), "a100-12345678"), sock);
    assert.equal(dirname(controlPathOf(join(pool, "other"), "a100-12345678")), dirname(sock));
  });

  test("ssh goes through the master connection when there is one, else on its own through `colab ssh --proxy-mode`", () => {
    const sock = controlPathOf(pool, "g4-11111111");
    const shared = sshTo(pool, "g4-11111111", "a", sock);
    assert.ok(shared.includes("ControlMaster=no"));
    assert.ok(shared.includes(`ControlPath=${sock}`));
    // Should the master be gone, ssh connects by itself: the proxy stays.
    assert.ok(shared.some((a: string) => a.startsWith("ProxyCommand=") && a.includes("'--proxy-mode'")));
    const alone = sshTo(pool, "g4-11111111", "a");
    assert.ok(!alone.some((a: string) => a.startsWith("Control")));
    assert.ok(alone.some((a: string) => a.startsWith("ProxyCommand=")));
    assert.equal(alone.at(-1), "root@colab-runtime");

    // Windows: no master (its OpenSSH has none), nothing run.
    const fake = fakeColab();
    assert.equal(ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "win32" }), null);
    assert.deepEqual(fake.runs, []);
  });

  test("a task's master connection is started once with none of the job's pipes, and reused while alive", () => {
    const fake = fakeColab();
    const sock = ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "linux" });
    assert.equal(sock, controlPathOf(pool, "g4-11111111"));
    const starts = fake.runs.filter((r) => r.args[0] === "-M");
    assert.equal(starts.length, 1);
    const start = starts[0]!;
    // stdout and stderr here are the job's pipes: a master outliving the task must not hold them.
    assert.deepEqual(start.opts.stdio, ["ignore", "ignore", "ignore"]);
    const errFile = start.args[start.args.indexOf("-E") + 1]!;
    for (const o of ["ControlMaster=yes", `ControlPath=${sock}`, `ControlPersist=${MUX_PERSIST_S}`]) assert.ok(start.args.includes(o), o);
    assert.ok(start.args.includes("-N") && start.args.includes("-f"));
    // The proxy's own errors (Colab's 429) go to the same file, not to the job.
    const proxy = start.args.find((a) => a.startsWith("ProxyCommand="))!;
    assert.ok(proxy.endsWith(` 2>>'${errFile}'`), proxy);
    assert.ok(fake.runs.every((r) => JSON.stringify(r.opts.stdio) === JSON.stringify(["ignore", "ignore", "ignore"])));
    assert.equal(existsSync(errFile), false);

    // Alive: the next ssh (the results brought back, the chat's next task) start no other.
    fake.runs.length = 0;
    assert.equal(ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "linux" }), sock);
    assert.deepEqual(fake.runs.map((r) => r.args.slice(0, 2)), [["-O", "check"]]);

    // Gone (ControlPersist past, the VM's connection broken): started again, its stale socket removed first.
    fake.setMasterAlive(false);
    fake.runs.length = 0;
    assert.equal(ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "linux" }), sock);
    assert.equal(fake.runs.filter((r) => r.args[0] === "-M").length, 1);
  });

  test("Colab refusing the connection (429) is waited out MUX_RETRY_MS, then the task fails saying so; other errors fail at once", () => {
    const vm = "g4-11111111";
    const fine = fakeColab({ masters: ["[colab] 429 Too Many Requests", "kex_exchange_identification: Connection closed by remote host", "ok"] });
    assert.equal(ensureControlMaster(pool, vm, "a", fine.io, { platform: "linux" }), controlPathOf(pool, vm));
    assert.deepEqual(fine.sleeps, MUX_RETRY_MS);
    assert.equal(fine.runs.filter((r) => r.args[0] === "-M").length, 3);
    rmSync(controlPathOf(pool, vm), { force: true });

    const limited = fakeColab({ masters: ["429 Too Many Requests", "429 Too Many Requests", "429 Too Many Requests", "ok"] });
    assert.throws(() => ensureControlMaster(pool, vm, "a", limited.io, { platform: "linux" }), /Colab VM g4-11111111 \(tried 3 times\): 429 Too Many Requests; start the task again/);
    assert.deepEqual(limited.sleeps, MUX_RETRY_MS);
    assert.equal(existsSync(`${controlPathOf(pool, vm)}.err`), false);

    const tlsEof = fakeColab({
      masters: [
        "[colab] WebSocket connection failed: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol",
        "ok",
      ],
    });
    assert.equal(ensureControlMaster(pool, vm, "a", tlsEof.io, { platform: "linux" }), controlPathOf(pool, vm));
    assert.deepEqual(tlsEof.sleeps, [MUX_RETRY_MS[0]]);
    rmSync(controlPathOf(pool, vm), { force: true });

    const denied = fakeColab({ masters: ["root@colab-runtime: Permission denied (publickey)."] });
    assert.throws(() => ensureControlMaster(pool, vm, "a", denied.io, { platform: "linux" }), /tried 1 times\): root@colab-runtime: Permission denied/);
    assert.deepEqual(denied.sleeps, []);

    const forbidden = fakeColab({ masters: ["[colab] WebSocket connection failed: server rejected WebSocket connection: HTTP 403"] });
    assert.throws(() => ensureControlMaster(pool, vm, "a", forbidden.io, { platform: "linux" }), /tried 1 times\): .*HTTP 403/);
    assert.deepEqual(forbidden.sleeps, []);
  });

  test("a VM whose task died while starting it is stopped when Colab made it, forgotten when not", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const dead = 2 ** 30;
    mkdirSync(pool, { recursive: true });
    const starting = { account: "a", gpu: "G4", state: "starting", holder: dead, chat: "s1", used: 1, started: 1 };
    writeFileSync(join(pool, "state.json"), JSON.stringify({ vms: { "g4-dead0001": starting, "g4-dead0002": starting }, queue: [], refused: {} }));
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(join(pool, "vms", "g4-dead0001.json"), JSON.stringify({ "g4-dead0001": { endpoint: "m-1" } }));

    assert.deepEqual(reap(pool, accts, fake.io), ["g4-dead0001"]);
    assert.deepEqual(fake.calls.filter((c) => c.args[0] === "stop"), [{ account: "a", vm: "g4-dead0001", args: ["stop", "-s", "g4-dead0001"] }]);
    assert.equal(existsSync(join(pool, "vms", "g4-dead0001.json")), false);
    assert.deepEqual(state().vms, {});
  });

  test("stopping an idle VM closes its master connection", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const { vm } = acquire(pool, "G4", "s1", accts, fake.io);
    const sock = ensureControlMaster(pool, vm, "a", fake.io, { platform: "linux" });
    assert.ok(existsSync(sock));
    release(pool, vm, fake.io);
    fake.advance(KEEP_WARM_MS + 1);
    fake.runs.length = 0;
    assert.deepEqual(reap(pool, accts, fake.io), [vm]);
    assert.deepEqual(fake.runs.map((r) => r.args.slice(0, 3)), [["-O", "exit", "-S"]]);
    assert.equal(fake.runs[0]!.args[3], sock);
    assert.equal(existsSync(sock), false);
  });

  test("a warm VM that has Node is not asked again", () => {
    const accts = makeAccounts("a");
    const { io } = fakeColab();
    const first = acquire(pool, "G4", "s1", accts, io);
    assert.equal(first.nodeReady, undefined);
    markNodeReady(pool, first.vm, io);
    release(pool, first.vm, io);
    const again = acquire(pool, "G4", "s1", accts, io);
    assert.equal(again.vm, first.vm);
    assert.equal(again.nodeReady, true);
  });

  test("an account is named by its profile id, else its email, else its profile name (any case); none or several is refused naming the accounts", () => {
    const accts = [
      { id: "p1", authFile: "/x/1", name: "Render", email: "render@example.com" },
      { id: "p2", authFile: "/x/2", name: "Team", email: "lin@example.com" },
      { id: "p3", authFile: "/x/3", name: "team", email: "" },
    ];
    assert.equal(resolveAccount(accts, "p2").id, "p2");
    assert.equal(resolveAccount(accts, " LIN@example.com ").id, "p2");
    assert.equal(resolveAccount(accts, "render").id, "p1");
    // An id wins over a name that happens to be another's id.
    assert.equal(resolveAccount([...accts, { id: "x", authFile: "/x/4", name: "p1" }], "p1").id, "p1");
    assert.throws(() => resolveAccount(accts, "Team"), /2 Google Colab accounts are named Team: give one's profile id \(p2 \(lin@example\.com\), p3\)/);
    assert.throws(() => resolveAccount(accts, "nobody@example.com"), /no Google Colab account nobody@example\.com.*p1 \(render@example\.com\), p2 \(lin@example\.com\), p3/);
    assert.throws(() => resolveAccount(accts, ""), /profile id, email or name/);
    // What an error names is never a credential's path.
    assert.throws(() => resolveAccount(accts, "zzz"), (e: Error) => !e.message.includes("/x/"));
  });

  test("a task naming an account gets a VM of that account alone: its own, or a new one there even while another account's VM is free", () => {
    const accts = makeAccounts("a", "b");
    const { io, calls } = fakeColab();
    const onA = acquire(pool, "G4", "s1", accts, io);
    assert.equal(onA.account, "a");
    release(pool, onA.vm, io);
    const onB = acquire(pool, "G4", "s1", accts, io, 60_000, "b");
    assert.equal(onB.account, "b");
    assert.notEqual(onB.vm, onA.vm);
    assert.deepEqual(calls.filter((c) => c.args[0] === "new").map((c) => c.account), ["a", "b"]);
    release(pool, onB.vm, io);
    // Named again: its VM on b, not the chat's older one on a.
    assert.equal(acquire(pool, "G4", "s1", accts, io, 60_000, "b").vm, onB.vm);
    assert.throws(() => acquire(pool, "G4", "s1", accts, io, 60_000, "nobody"), /no Google Colab account nobody/);
  });

  test("a VM with Drive mounted is never given to another chat, and its own chat gets it first", () => {
    const accts = makeAccounts("a");
    const { io, calls } = fakeColab();
    const mounted = acquire(pool, "G4", "s1", accts, io);
    markDriveMounted(pool, mounted.vm, "/content/drive", io);
    release(pool, mounted.vm, io);
    // Another chat: a VM of its own, never the mounted one, though it is free.
    const other = acquire(pool, "G4", "s2", accts, io);
    assert.notEqual(other.vm, mounted.vm);
    assert.equal(other.driveMounted, false);
    release(pool, other.vm, io);
    // A third chat while both are free: the one without Drive.
    const third = acquire(pool, "G4", "s3", accts, io);
    assert.equal(third.vm, other.vm);
    release(pool, third.vm, io);
    // Its own chat gets the mounted one, told where Drive is.
    const own = acquire(pool, "G4", "s1", accts, io);
    assert.equal(own.vm, mounted.vm);
    assert.equal(own.driveMounted, true);
    assert.equal(own.drivePath, "/content/drive");
    assert.equal(calls.filter((c) => c.args[0] === "new").length, 2);
  });

  test("a chat's new VM goes to the account it used last while that one has room, else to the one holding fewest", () => {
    const accts = makeAccounts("a", "b");
    const { io } = fakeColab();
    const first = acquire(pool, "G4", "s1", accts, io, 60_000, "b");
    release(pool, first.vm, io);
    assert.equal(state().chatAccounts.s1, "b");
    // Its VM gone (stopped), its next task asks for no account: still b, though a holds none.
    locked(first.vm);
    const next = acquire(pool, "G4", "s1", accts, io);
    assert.equal(next.account, "b");
    // Another chat with no history: the account holding fewest (a).
    assert.equal(acquire(pool, "G4", "s2", accts, io).account, "a");
  });

  test("reap keeps a VM with Drive mounted DRIVE_KEEP_WARM_MS after its last use (whoever waits), others KEEP_WARM_MS, and removes old mount specs", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    fake.advance(2 * MOUNT_SPEC_KEEP_MS); // (a clock past an hour, for the specs' times)
    const plain = acquire(pool, "G4", "s1", accts, fake.io);
    const drive = acquire(pool, "G4", "s2", accts, fake.io);
    markDriveMounted(pool, drive.vm, "/content/drive", fake.io);
    release(pool, plain.vm, fake.io);
    release(pool, drive.vm, fake.io);
    const specs = join(pool, "mount-specs");
    mkdirSync(specs, { recursive: true });
    writeFileSync(join(specs, "old.json"), "{}");
    writeFileSync(join(specs, "new.json"), "{}");
    const t = fake.io.now();
    utimesSync(join(specs, "old.json"), (t - MOUNT_SPEC_KEEP_MS - 1000) / 1000, (t - MOUNT_SPEC_KEEP_MS - 1000) / 1000);
    utimesSync(join(specs, "new.json"), t / 1000, t / 1000);
    fake.advance(KEEP_WARM_MS + 1);
    assert.deepEqual(reap(pool, accts, fake.io), [plain.vm]);
    assert.deepEqual(readdirSync(specs), ["new.json"]);
    fake.advance(DRIVE_KEEP_WARM_MS - KEEP_WARM_MS - 2);
    assert.deepEqual(reap(pool, accts, fake.io), []);
    fake.advance(2);
    assert.deepEqual(reap(pool, accts, fake.io), [drive.vm]);
  });

  test("a task is told its account, profile, email, VM, GPU and Drive path in its environment and its log's first line", () => {
    const got = { vm: "g4-1", account: "p1", name: "Render", email: "render@example.com", driveMounted: true, drivePath: "/content/drive" };
    assert.deepEqual(colabEnv(got, "G4"), {
      STILLFAIL_COLAB_ACCOUNT: "p1", STILLFAIL_COLAB_EMAIL: "render@example.com", STILLFAIL_COLAB_PROFILE: "Render",
      STILLFAIL_COLAB_VM: "g4-1", STILLFAIL_COLAB_GPU: "G4", STILLFAIL_COLAB_DRIVE_MOUNT: "/content/drive",
    });
    assert.equal(activeLine(got, "G4"), "active vm=g4-1 gpu=G4 account=p1 email=render@example.com profile=Render drive=/content/drive");
    const bare = { vm: "t4-2", account: "p2", driveMounted: false, drivePath: null };
    assert.equal(colabEnv(bare, "T4").STILLFAIL_COLAB_DRIVE_MOUNT, "");
    assert.equal(colabEnv(bare, "T4").STILLFAIL_COLAB_EMAIL, "");
    assert.equal(activeLine(bare, "T4"), "active vm=t4-2 gpu=T4 account=p2 drive=unmounted");
  });

  test("drivemount's path is an absolute path of plain words; anything else is refused before a VM is taken", () => {
    assert.equal(drivePathOf(undefined), "/content/drive");
    assert.equal(drivePathOf(""), "/content/drive");
    assert.equal(drivePathOf("/content/gdrive/"), "/content/gdrive");
    for (const bad of ["content/drive", "/content/../etc", "/content/./x", "/content/drive;rm -rf /", "/a b", "/$(id)", "/"]) assert.throws(() => drivePathOf(bad), /not one Drive can be mounted at/, bad);
    const accts = makeAccounts("a");
    const { io, calls } = fakeColab();
    const deps = { prepare: () => {}, sync: () => {}, mounted: () => true, mount: () => 0 };
    assert.throws(() => driveMount({ pool, gpu: "G4", chat: "s1", accounts: accts, path: "/x/../y" }, io, deps), /not one Drive/);
    assert.equal(calls.length, 0);
  });

  test("drivemount: mounted (state noted, VM handed back warm), a mounted VM checked and taken as it is, a failed mount said with the account to consent as", () => {
    const accts = makeAccounts("a").map((a) => ({ ...a, email: "lin@example.com", name: "Lin" }));
    const { io } = fakeColab();
    const asked: string[] = [];
    let mountCode = 0;
    let stillMounted = true;
    const deps = {
      prepare: () => asked.push("prepare"),
      sync: (a: { id: string }) => asked.push(`sync ${a.id}`),
      mounted: (vm: string, account: string, path: string) => (asked.push(`mounted ${account} ${path}`), stillMounted),
      mount: (vm: string, got: { account: string; email?: string }, path: string) => (asked.push(`mount ${got.account} ${got.email} ${path}`), mountCode),
    };
    const out: string[] = [];
    const write = process.stdout.write;
    (process.stdout as any).write = (s: string) => (out.push(String(s)), true);
    try {
      assert.equal(driveMount({ pool, gpu: "G4", chat: "s1", accounts: accts }, io, deps), 0);
      const [vm] = Object.keys(state().vms);
      assert.equal(state().vms[vm!].driveMounted, true);
      assert.equal(state().vms[vm!].drivePath, "/content/drive");
      assert.equal(state().vms[vm!].holder, null, "handed back");
      assert.match(out.join(""), new RegExp(`Mounted Google Drive at /content/drive \\(vm=${vm}, account=a, email=lin@example.com\\)`));
      // Again: the mount is checked on the VM and taken as it is.
      asked.length = 0;
      assert.equal(driveMount({ pool, gpu: "G4", chat: "s1", accounts: accts }, io, deps), 0);
      assert.deepEqual(asked, ["prepare", "sync a", "mounted a /content/drive"]);
      // Gone from the VM (its kernel restarted): mounted again.
      stillMounted = false;
      asked.length = 0;
      assert.equal(driveMount({ pool, gpu: "G4", chat: "s1", accounts: accts }, io, deps), 0);
      assert.deepEqual(asked, ["prepare", "sync a", "mounted a /content/drive", "mount a lin@example.com /content/drive"]);
      // A mount that fails: exit 1, VM handed back, nothing noted for another path.
      mountCode = 1;
      assert.equal(driveMount({ pool, gpu: "G4", chat: "s1", accounts: accts, path: "/content/other" }, io, deps), 1);
      assert.equal(state().vms[vm!].drivePath, "/content/drive");
      assert.equal(state().vms[vm!].holder, null);
    } finally {
      (process.stdout as any).write = write;
    }
  });

  test("drivemount-file reads its spec from a file it leaves in place for its login to be started again", () => {
    const file = join(pool, "spec.json");
    writeFileSync(file, JSON.stringify({ pool, gpu: "G4", chat: "s1", accounts: [], path: "/content/drive" }), { mode: 0o600 });
    assert.equal(readMountSpec(file).chat, "s1");
    assert.equal(existsSync(file), true);
    writeFileSync(file, "{}");
    assert.throws(() => readMountSpec(file), /drivemount spec/);
  });

  // google-colab-cli 0.8.1's modules DRIVEMOUNT_PY uses, stood in: a kernel that asks for Drive's credentials once
  // (`dfs_ephemeral`), and Colab's credentials-propagation endpoint answering as each case says.
  const FAKE_CLI: Record<string, string> = {
    "colab_cli/__init__.py": "",
    "colab_cli/commands/__init__.py": "",
    "colab_cli/common.py": [
      "class _Client:\n    colab_domain = 'https://colab.example'",
      "class _Session:\n    url = 'https://vm'; token = 'vmtok'; endpoint = 'ep1'\n    def __init__(self, name): self.name = name",
      "class State:\n    def __init__(self):\n        self.config_path = None; self.client_oauth_config = 'cfg'; self.auth_provider = 'oauth'; self.history = None; self.client = _Client()\n    def get_session(self, name):\n        assert self.config_path, 'config set first'\n        return _Session(name)",
      "state = State()",
    ].join("\n"),
    "colab_cli/utils.py": "def get_status_code(resp):\n    return resp.status_code\n",
    "colab_cli/auth.py": [
      "import json, os",
      "class _Resp:\n    def __init__(self, status, body): self.status_code = status; self.text = json.dumps(body)",
      "posts = json.loads(os.environ['FAKE_POSTS'])",
      "n = {'get': 0}",
      "def log(x):\n    with open(os.environ['FAKE_LOG'], 'a') as f: f.write(json.dumps(x) + '\\n')",
      "class _Creds:\n    def request(self, method, url, params=None, headers=None, files=None):\n        log({'method': method, 'url': url, 'dryrun': (params or {}).get('dryrun'), 'token': (headers or {}).get('x-goog-colab-token')})\n        if method == 'GET':\n            n['get'] += 1\n            return _Resp(200, {'token': 'tok%d' % n['get']})\n        if params['dryrun'] == 'true':\n            return _Resp(200, posts.pop(0) if len(posts) > 1 else posts[0])\n        return _Resp(int(os.environ['FAKE_FINAL']), {})",
      "def get_credentials(config, provider=None):\n    return _Creds()",
    ].join("\n"),
    "colab_cli/runtime.py": [
      "import json, os",
      "from colab_cli.auth import log",
      "class ColabRuntime:\n    def __init__(self, url, token, session_name=None, history=None):\n        self.colab_request_hook = None\n    def execute_code(self, code, allow_stdin=False, stdin_hook=None, timeout=None):\n        log({'code': code, 'stdin': allow_stdin, 'timeout': timeout})\n        self.colab_request_hook({'content': {'request': {'authType': 'dfs_ephemeral'}}, 'metadata': {'colab_msg_id': 7}, 'header': {}}, 'ws')\n        return json.loads(os.environ['FAKE_OUTPUTS'])\n    def stop(self):\n        log({'stopped': True})",
    ].join("\n"),
    "colab_cli/commands/automation.py": [
      "import json",
      "from colab_cli.auth import log",
      "INTERACTIVE_AUTOMATION_TIMEOUT_SEC = 600",
      "def _parse_propagation_response(resp):\n    try:\n        return json.loads(resp.text)\n    except ValueError:\n        return {}",
      "def _send_colab_reply(ws, msg, msg_id):\n    log({'reply': msg_id})",
      "def drive_propagation_failure_message(status, data):\n    return '[colab] Drive credentials could not be propagated (HTTP %s).' % status",
    ].join("\n"),
  };
  const python = ["python3", "python"].find((p) => spawnSync(p, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status === 0);

  const mountPy = (posts: unknown[], final: number, outputs: unknown[]) => {
    const dir = mkdtempSync(join(tmpdir(), "colab-cli-"));
    for (const [file, text] of Object.entries(FAKE_CLI)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    const log = join(dir, "log.jsonl");
    const r = spawnSync(python!, ["-u", "-c", DRIVEMOUNT_PY, join(pool, "vms", "g4-1.json"), "g4-1", "/content/drive", "lin@example.com", "p1", "0.01"], {
      cwd: pool, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
      env: { PATH: process.env.PATH ?? "", PYTHONPATH: dir, FAKE_LOG: log, FAKE_POSTS: JSON.stringify(posts), FAKE_FINAL: String(final), FAKE_OUTPUTS: JSON.stringify(outputs) },
    });
    const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
    rmSync(dir, { recursive: true, force: true });
    return { code: r.status, out: r.stdout, err: r.stderr, lines };
  };

  test("the Drive mount's Python: consent Google already has goes straight on, propagated with its token", { skip: python === undefined ? "no Python 3 here" : false }, () => {
    const r = mountPy([{ success: true }], 200, [{ text: "Mounted at /content/drive\n" }]);
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out, /Please visit/);
    assert.match(r.out, /Credentials propagated[\s\S]*Mounted at \/content\/drive/);
    assert.deepEqual(r.lines[0], { code: "from google.colab import drive\ndrive.mount('/content/drive')", stdin: true, timeout: 660 });
    const asks = r.lines.filter((l) => l.method !== undefined).map((l) => `${l.method} ${l.dryrun} ${l.token}`);
    assert.deepEqual(asks, ["GET true null", "POST true tok1", "POST false tok1"]);
    assert.equal(r.lines.at(-1)!.stopped, true);
    assert.ok(r.lines.some((l) => l.reply === 7), "the kernel's request answered");
  });

  test("the Drive mount's Python: consent needed prints the page naming the account, looks again until Google has it, then propagates with the newest token", { skip: python === undefined ? "no Python 3 here" : false }, () => {
    const consent = { unauthorized_redirect_uri: "https://accounts.google.com/o/oauth2/consent?x=1" };
    const r = mountPy([consent, consent, { success: true }], 200, [{ text: "Mounted at /content/drive\n" }]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Google Drive authorization required for account lin@example\.com \(VM g4-1\)\. Select lin@example\.com in Google's account chooser\./);
    assert.match(r.out, /Please visit:\n\nhttps:\/\/accounts\.google\.com\/o\/oauth2\/consent\?x=1\n/);
    const asks = r.lines.filter((l) => l.method !== undefined).map((l) => `${l.method} ${l.dryrun} ${l.token}`);
    assert.deepEqual(asks, ["GET true null", "POST true tok1", "GET true null", "POST true tok2", "GET true null", "POST true tok3", "POST false tok3"]);
  });

  test("the Drive mount's Python: a refused propagation or a kernel error exits 1 saying so, with the account to consent as", { skip: python === undefined ? "no Python 3 here" : false }, () => {
    const consent = { unauthorized_redirect_uri: "https://accounts.google.com/o/oauth2/consent?x=1" };
    const denied = mountPy([consent, { success: true }], 403, [{ text: "Mounted at /content/drive\n" }]);
    assert.equal(denied.code, 1);
    assert.match(denied.err, /could not be propagated \(HTTP 403\)/);
    assert.match(denied.err, /consent must be given as lin@example\.com/);
    const broken = mountPy([{ success: true }], 200, [{ output_type: "error", ename: "ValueError", evalue: "mount failed" }]);
    assert.equal(broken.code, 1);
    assert.match(broken.err, /ValueError: mount failed/);
  });

  test("a task waiting for a busy account holds back only tasks for that account: another account's or any account's goes on at once, behind one taking any account it waits its turn", () => {
    const accts = makeAccounts("a", "b");
    const { io, sleeps } = fakeColab();
    for (let i = 0; i < PER_ACCOUNT; i++) acquire(pool, "G4", `held-${i}`, accts, io, 60_000, "a");
    // A task ahead in turn waiting for a (all 3 of it held).
    const ahead = (account: string | null) => {
      const st = state();
      st.queue = [{ ticket: "ahead", gpu: "G4", pid: process.pid, account }];
      writeFileSync(join(pool, "state.json"), JSON.stringify(st));
    };
    ahead("a");
    const onB = acquire(pool, "G4", "s-b", accts, io, 60_000, "b");
    assert.equal(onB.account, "b");
    const any = acquire(pool, "G4", "s-any", accts, io, 60_000);
    assert.equal(any.account, "b", "any account: b, never the a it waits for");
    assert.deepEqual(sleeps, [], "neither waited");
    // One for a too waits its turn behind it.
    assert.throws(() => acquire(pool, "G4", "s-a", accts, io, 10_000, "a"), /no G4 VM came free/);
    // Ahead taking any account: strictly first come, first served, b free or not.
    ahead(null);
    assert.throws(() => acquire(pool, "G4", "s-b2", accts, io, 10_000, "b"), /no G4 VM came free/);
    // A queue a station from before wrote (no account said) is read as any account.
    const st = state();
    st.queue = [{ ticket: "old", gpu: "G4", pid: process.pid }];
    writeFileSync(join(pool, "state.json"), JSON.stringify(st));
    assert.throws(() => acquire(pool, "G4", "s-b3", accts, io, 10_000, "b"), /no G4 VM came free/);
  });

  test("Drive is mounted only on a VM no other chat ever had: a free VM another chat used is passed over, and one it touched since is no longer the chat's own for Drive", () => {
    const accts = makeAccounts("a");
    const { io, calls } = fakeColab();
    const deps = { prepare: () => {}, sync: () => {}, mounted: () => true, mount: () => 0 };
    const quiet = process.stdout.write;
    (process.stdout as any).write = () => true;
    try {
      const b = acquire(pool, "G4", "chat-b", accts, io);
      release(pool, b.vm, io);
      assert.equal(driveMount({ pool, gpu: "G4", chat: "chat-a", accounts: accts }, io, deps), 0);
      const mounted = Object.entries(state().vms).find(([, v]: [string, any]) => v.driveMounted === true)!;
      assert.notEqual(mounted[0], b.vm, "a VM of its own, not chat-b's");
      assert.equal(calls.filter((c) => c.args[0] === "new").length, 2);
      // chat-a's own VM that chat-b then had (no Drive on it yet) is not one Drive goes on for chat-a.
      const own = acquire(pool, "G4", "chat-c", accts, io);
      release(pool, own.vm, io);
      const taken = acquire(pool, "G4", "chat-b", accts, io);
      assert.equal(taken.vm, own.vm);
      release(pool, taken.vm, io);
      assert.equal(state().vms[own.vm].exclusiveChat, null);
      assert.equal(driveMount({ pool, gpu: "G4", chat: "chat-c", accounts: accts, path: "/content/c" }, io, deps), 0);
      assert.notEqual(Object.entries(state().vms).find(([, v]: [string, any]) => v.chat === "chat-c" && v.driveMounted === true)![0], own.vm);
      assert.equal(DRIVE_ACQUIRE_WAIT_MS, 2 * 60_000);
    } finally {
      (process.stdout as any).write = quiet;
    }
  });

  test("a VM Drive was about to be mounted on stays its chat's whatever became of the mount, and is stopped KEEP_WARM_MS after, whoever waits", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const failing = { prepare: () => {}, sync: () => {}, mounted: () => false, mount: () => { throw new Error("killed"); } };
    assert.throws(() => driveMount({ pool, gpu: "G4", chat: "chat-a", accounts: accts }, fake.io, failing), /killed/);
    const [vm, v] = Object.entries(state().vms)[0] as [string, any];
    assert.equal(v.drivePinned, true);
    assert.equal(v.driveMounted, undefined);
    assert.equal(v.holder, null, "handed back");
    // Another chat: a VM of its own, never that one.
    const other = acquire(pool, "G4", "chat-b", accts, fake.io);
    assert.notEqual(other.vm, vm);
    // A task waiting for the GPU does not keep it; KEEP_WARM_MS after its last use it is stopped.
    const st = state();
    st.queue = [{ ticket: "waiting", gpu: "G4", pid: process.pid, account: null }];
    writeFileSync(join(pool, "state.json"), JSON.stringify(st));
    fake.advance(KEEP_WARM_MS + 1);
    assert.deepEqual(reap(pool, accts, fake.io), [vm]);
  });
});
