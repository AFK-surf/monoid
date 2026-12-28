// A machine with no Node: the real launcher and the real station, installed as a release is but with no `station/main.js`
// and no `node/`, and a PATH that holds nothing. The release's Pion station fails, the one before it serves; both fail,
// the launcher waits and the station serves again by itself, whatever a record an older launcher wrote names.
// (pion/launcher/tests has the same roads with stand-ins for the station; here it is the program people run. It stands
// alone, the launcher and the station all it needs, so it runs on any disposable Linux machine too.)
//   STILLFAIL_LAUNCHER=<stillfail-station> STILLFAIL_MB_STATION_BIN=<stillfail-station-pion> node --test <this file>
// A crash is a SIGKILL to the station's process, once /proc says it is this launcher's child.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { type FSWatcher, appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, truncateSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const launcher = process.env.STILLFAIL_LAUNCHER ?? "";
const program = process.env.STILLFAIL_MB_STATION_BIN ?? "";
const skip = process.platform !== "linux" ? "reads Linux's /proc before it signals a process"
  : !existsSync(launcher) ? "no launcher given (STILLFAIL_LAUNCHER)"
  : !existsSync(program) ? "no Pion station given (STILLFAIL_MB_STATION_BIN)"
  : false;

const baseTimes = "backoff=10,backoff_max=20,stable=1500,heal_backoff=200,heal_backoff_max=400,heal_retry=1000,heal_retry_max=4000,stall_retry=1000";
// Production defaults `stable` to 60000L (pion/launcher/launcher/src/times.pion:60);
// under 16-suite CPU contention, 1500 ms can mark a station stable before SIGKILL arrives.
const crashTryTimes = baseTimes.replace("stable=1500", "stable=15000");

const read = (path: string) => {
  try { return readFileSync(path, "utf8").trim(); } catch { return ""; }
};
const json = (path: string): any => {
  try { return JSON.parse(read(path) || "{}"); } catch { return {}; }
};

class Machine {
  readonly root = mkdtempSync(join(tmpdir(), "no-node-"));
  readonly app = join(this.root, "app");
  readonly data = join(this.root, "data");
  readonly run = join(this.data, "run");
  readonly latch = join(this.run, "engine-circuit-breaker.json");
  said = "";
  readonly notes: string[] = [];
  child: ChildProcess | undefined;
  private ended: Promise<number | null> = Promise.resolve(null);
  private checks = new Set<() => void>();

  constructor() {
    mkdirSync(join(this.root, "bin"), { recursive: true });
    mkdirSync(this.run, { recursive: true });
    writeFileSync(join(this.data, "config.json"), "{}");
  }

  /// The release `build` put in place as an update puts one: its program its own file (a byte more than another's).
  install(build: number, o: { broken?: boolean } = {}) {
    mkdirSync(join(this.app, "station"), { recursive: true });
    const at = join(this.app, "station", "stillfail-station-pion");
    copyFileSync(program, `${at}.next`);
    chmodSync(`${at}.next`, 0o755);
    if (o.broken) truncateSync(`${at}.next`, statSync(program).size >> 1);
    else appendFileSync(`${at}.next`, `\n${build}`);
    writeFileSync(join(this.app, "BUILD"), `${build}\n`);
    renameSync(`${at}.next`, at);
    assert.ok(!existsSync(join(this.app, "station", "main.js")) && !existsSync(join(this.app, "node")), "no Node in the release");
  }

  env(more: Record<string, string> = {}) {
    // (nothing of this shell's: no Node on PATH, none named)
    return {
      HOME: this.data, TMPDIR: this.root, PATH: join(this.root, "bin"), STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_RESCUE: "1",
      STILLFAIL_LAUNCHER_TIMES: baseTimes,
      ...more,
    };
  }

  start(more: Record<string, string> = {}) {
    const child = spawn(launcher, ["run", "--app", this.app, "--data", this.data, "--port", "0"], { env: this.env(more), stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    for (const out of [child.stdout, child.stderr]) out!.on("data", (d) => { this.said += d; this.look(); });
    this.ended = new Promise((resolve) => child.on("exit", (code) => { resolve(code); this.look(); }));
  }

  private look() { for (const check of [...this.checks]) check(); }

  /// `f`'s answer once it has one, looked at again as the launcher says something or a file of its run directory changes.
  async when<T>(what: string, f: () => T | false | null | undefined | "" | 0): Promise<T> {
    const seen = new Map<string, FSWatcher>();
    // (a directory made meanwhile is watched before it is read, so nothing put in it is missed)
    const follow = () => {
      for (const dir of [this.run, join(this.run, "pion-last-good")]) if (!seen.has(dir) && existsSync(dir)) seen.set(dir, watch(dir, () => this.look()));
    };
    try {
      return await new Promise<T>((resolve, reject) => {
        const give = (error: Error | null, value?: T) => {
          this.checks.delete(check);
          timeout.onabort = null;
          if (error) reject(error); else resolve(value!);
        };
        const check = () => {
          follow();
          const value = f();
          if (value) give(null, value);
          else if (this.child?.exitCode !== null) give(new Error(`the launcher ended before: ${what}\n${this.tail()}`));
        };
        const timeout = AbortSignal.timeout(60_000);
        timeout.onabort = () => give(new Error(`never came: ${what}\n${this.tail()}`));
        this.checks.add(check);
        check();
      });
    } finally {
      for (const w of seen.values()) w.close();
    }
  }

  tail = () => `${this.said.slice(-5000)}\nevents: ${read(join(this.run, "launcher-events.jsonl")).slice(-3000)}\nbreaker: ${read(this.latch)}`;
  events = (kind: string) => read(join(this.run, "launcher-events.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
  pids = () => [...this.said.matchAll(/Pion (\d+) has taken over/g)].map((m) => Number(m[1]));

  /// The station after `before` others took over, answering over HTTP as `version`.
  async serving(before: number, version: string): Promise<number> {
    const pid = await this.when(`a station serving as ${version}, the ${before + 1}th`, () => this.pids()[before]);
    await this.when(`station.json says ${version}`, () => json(join(this.run, "station.json")).version === version);
    const { admin } = json(join(this.run, "ports.json"));
    const answer = await fetch(`http://127.0.0.1:${admin}/healthz`, { signal: AbortSignal.timeout(20_000) });
    assert.equal(answer.status, 200, this.tail());
    const exe = read(`/proc/${pid}/cmdline`).split("\0")[0]!;
    assert.ok(exe.endsWith("/station/stillfail-station-pion"), `the station's own program serves: ${exe}`);
    return pid;
  }

  crash(pid: number) {
    assert.ok(Number.isInteger(pid) && pid > 1);
    assert.equal(Number(read(`/proc/${pid}/stat`).replace(/^.*\) \S+ /, "").split(" ")[0]), this.child!.pid, "a child of this launcher");
    process.kill(pid, "SIGKILL");
  }

  /// The next `n` stations to take over, each ended as it did.
  async crashes(n: number) {
    for (let i = 0, from = this.pids().length; i < n; i++) this.crash(await this.when(`the station to crash (${i + 1} of ${n})`, () => this.pids()[from + i]));
  }

  async stop() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGTERM");
    return await this.ended;
  }

  /// Release 9700 run until the launcher keeps it as the last good one, then stopped, and 9701 put in its place.
  async updated() {
    this.install(9700);
    this.start();
    await this.serving(0, "0.1.9700");
    await this.when("9700 kept as the last good one", () => json(join(this.run, "pion-last-good/meta.json")).version === "0.1.9700");
    assert.equal(await this.stop(), 0, this.tail());
  }

  async end(t: { diagnostic: (s: string) => void }) {
    const code = await this.stop();
    const events = read(join(this.run, "launcher-events.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l).kind);
    for (const note of this.notes) t.diagnostic(note);
    t.diagnostic(`took over: ${this.pids().length}; events: ${events.join(" → ")}`);
    assert.equal(code, 0, this.tail());
    assert.doesNotMatch(this.said, /\bNode\b/, "Node is never named, nor looked for");
    rmSync(this.root, { recursive: true, force: true });
  }
}

const machine = (name: string, body: (m: Machine) => Promise<void>) => test(name, { skip, timeout: 180_000 }, async (t) => {
  const m = new Machine();
  try {
    await body(m);
    await m.end(t);
  } finally {
    await m.stop();
  }
});

machine("no Node: the release's Pion crashes three times, the one before it serves", async (m) => {
  await m.updated();
  m.install(9701);
  const before = m.pids().length;
  m.start({ STILLFAIL_LAUNCHER_TIMES: crashTryTimes });
  await m.crashes(3);
  await m.serving(before + 3, "0.1.9700");
  assert.equal(json(m.latch).fallbackEngine, "pion-prev", m.tail());
});

machine("no Node: the release's Pion does not run at all, the one before it serves", async (m) => {
  await m.updated();
  m.install(9701, { broken: true });
  const before = m.pids().length;
  m.start();
  await m.serving(before, "0.1.9700");
});

machine("no Node: both Pions crash, the launcher waits, tries again and the station serves", async (m) => {
  await m.updated();
  m.install(9701);
  const before = m.pids().length;
  m.start({ STILLFAIL_LAUNCHER_TIMES: crashTryTimes });
  await m.crashes(6);
  await m.when("waiting to heal", () => m.events("engine_self_heal_waiting").length > 0);
  assert.equal(json(m.latch).fallbackEngine, "none", m.tail());
  // the first try crashes too: tried again later, never given up
  await m.crashes(1);
  await m.when("the failed try said", () => m.events("engine_self_heal_retry_failed").length > 0);
  await m.serving(before + 7, "0.1.9701");
  await m.when("healed", () => m.events("engine_self_heal_recovered").length > 0);
  assert.ok(!existsSync(m.latch), "nothing held any more");
});

machine("no Node: a new installation, no release before it, serves again by itself after its first starts fail", async (m) => {
  m.install(9700);
  m.start({ STILLFAIL_LAUNCHER_TIMES: crashTryTimes });
  await m.crashes(3);
  // (read as it is written: a station that starts takes the events with it)
  const down = await m.when("waiting to heal", () => m.events("engine_self_heal_waiting")[0]?.at);
  assert.equal(json(m.latch).fallbackEngine, "none", m.tail());
  assert.ok(!existsSync(join(m.run, "pion-last-good")), "nothing to fall back to");
  const tries = () => m.said.split("with the circuit breaker open").length - 1;
  const first = await m.when("tried again", () => tries() > 0 && Date.now()) - down;
  m.crash(await m.when("the first try to crash", () => m.pids()[3]));
  const second = await m.when("tried once more", () => tries() > 1 && Date.now()) - down;
  await m.serving(4, "0.1.9700");
  m.notes.push(`from no service: tried again after ${first} ms and ${second} ms, serving after ${Date.now() - down} ms`);
  await m.when("healed", () => m.events("engine_self_heal_recovered").length > 0);
  assert.equal(tries(), 2, m.tail());
  assert.ok(!existsSync(m.latch), "nothing held any more");
});

machine("no Node: an update put in place while the launcher waits is started at once", async (m) => {
  m.install(9700, { broken: true });
  // (each wait of its own longer than this test may last)
  m.start({ STILLFAIL_LAUNCHER_TIMES: "stable=1500,heal_backoff=3600000,heal_backoff_max=3600000,heal_retry=3600000" });
  await m.when("waiting to heal", () => m.events("engine_self_heal_waiting").length > 0);
  m.install(9701);
  const at = Date.now();
  // as the installer says it, once the app is in place
  m.child!.kill("SIGUSR2");
  await m.serving(0, "0.1.9701");
  m.notes.push(`serving ${Date.now() - at} ms after the update`);
});

machine("no Node: neither Pion runs, a repaired release is started as it is put in place", async (m) => {
  m.install(9700, { broken: true });
  m.start();
  await m.when("waiting to heal", () => m.events("engine_self_heal_waiting").length > 0);
  assert.equal(m.pids().length, 0);
  m.install(9701);
  await m.serving(0, "0.1.9701");
});

for (const engine of ["", "node"]) {
  machine(`no Node: a record an older launcher left at Node${engine ? ", Node named in config.json too" : ""}, heals to the release's Pion`, async (m) => {
    m.install(9700);
    if (engine) writeFileSync(join(m.data, "config.json"), JSON.stringify({ engine }));
    writeFileSync(m.latch, JSON.stringify({ trippedAtMs: 1, reason: "three crashes within 900 seconds", pionVersion: "0.1.9700", pionStamp: "", crashes: [], fallbackEngine: "node" }));
    m.start();
    await m.when("waiting to heal", () => m.events("engine_self_heal_waiting").length > 0);
    const why = spawnSync(launcher, ["engine", "--data", m.data], { env: m.env(), encoding: "utf8" });
    assert.equal(why.status, 0, why.stderr);
    assert.doesNotMatch(why.stdout, /Node engine/, "it does not say Node runs");
    await m.serving(0, "0.1.9700");
    await m.when("healed", () => m.events("engine_self_heal_recovered").length > 0);
    assert.ok(!existsSync(m.latch), "nothing held any more");
  });
}
