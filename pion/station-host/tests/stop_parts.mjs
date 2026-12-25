// A stop with a part that hangs (host_main loose.pion), in real processes: one the stop may leave (`loose`) costs a
// second and no more, one it must join (`owners`) is waited for, and with none nothing is waited for. `run/`'s lock is
// the process's until it is dead, so the next station, waiting beside it, never runs with it; what it was told is kept.
// Linux only (`/proc` says when a process is dead and which are its children).
// Usage: node pion/station-host/tests/stop_parts.mjs <stillfail-station-pion> [case]
//   STOP_PARTS_WATCHDOG=1: the case `owners` waits for the stop's own 22 s watch to end the process too.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const [binary, only] = process.argv.slice(2);
assert.ok(binary, "usage: stop_parts.mjs <stillfail-station-pion> [case]");
if (process.platform !== "linux") { console.log("stop_parts: skipped, Linux only"); process.exit(0); }

// `what` within `ms`, or an error naming it: a deadline for a station that hangs, never a wait in one that does not.
async function within(ms, what, promise) {
  const over = new AbortController();
  const late = delay(ms, undefined, { signal: over.signal }).then(() => { throw new Error(`${what}: not in ${ms / 1000} s`); });
  late.catch(() => {});
  try { return await Promise.race([promise, late]); } finally { over.abort(); }
}
/// Until `look` gives something, looked at each 5 ms.
async function seen(ms, what, look) {
  for (const end = performance.now() + ms; performance.now() < end; await delay(5)) {
    const got = look();
    if (got) return got;
  }
  throw new Error(`${what}: not in ${ms / 1000} s`);
}
/// Whether `pid` still runs (a zombie does not: its files are closed, its locks free).
function running(pid) {
  try { return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; }
}
/// The `sleep 600` a stuck part started: a child of `pid`.
function stuckChild(pid) {
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    let children = [];
    try { children = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").split(" ").filter(Boolean); } catch {}
    for (const child of children) try { if (readFileSync(`/proc/${child}/cmdline`, "utf8") === "sleep\x00600\x00") return Number(child); } catch {}
  }
  return 0;
}

const profile = (id) => ({ id, name: id, runtime: "claude", home: `homes/${id}`, access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] });
const json = { "content-type": "application/json" };

/// A data directory, its two listeners and the stations started on them, each as the launcher starts one.
async function place() {
  const data = await mkdtemp(join(tmpdir(), "host-stop-parts-"));
  await writeFile(join(data, "BUILD"), "");
  await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", profiles: [profile("cc")] }));
  const listeners = [];
  for (let i = 0; i < 2; i++) {
    const s = createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    listeners.push(s);
  }
  const port = listeners[0].address().port;
  const stations = [];
  return {
    data,
    start(stuck = "") {
      const log = join(data, `stderr-${stations.length}`);
      const stderr = openSync(log, "w");
      const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
        stdio: ["ignore", "ignore", stderr, ...listeners.map((s) => s._handle.fd), "pipe"],
        env: { ...process.env, STILLFAIL_JOB_CGROUP: "0", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_TEST_STUCK_PART: stuck },
        detached: true,
      });
      closeSync(stderr);
      const channel = child.stdio[5];
      channel.on("error", () => {});
      const waiting = new Set();
      const told = [];
      createInterface({ input: channel }).on("line", (line) => {
        const message = JSON.parse(line);
        told.push(message);
        for (const look of [...waiting]) look(message);
      });
      const s = {
        pid: child.pid,
        ended: once(child, "exit"),
        log: () => readFileSync(log, "utf8"),
        send: (message) => channel.write(JSON.stringify(message) + "\n"),
        /// The first message with `key`, one that came already too.
        next: (key) => within(20000, `${key} from the station`, new Promise((resolve) => {
          const look = (m) => { if (Object.hasOwn(m, key)) { waiting.delete(look); resolve(m[key]); } };
          waiting.add(look);
          for (const m of told) look(m);
        })),
      };
      stations.push(s);
      return s;
    },
    ask: (path, body) => fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? { signal: AbortSignal.timeout(10000) }
      : { method: "POST", headers: json, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) }),
    /// The listeners left to the stations alone, all of them started: held here too, a connection could be taken by this
    /// process, which answers none.
    leave() { for (const s of listeners.splice(0)) s.close(); },
    /// The end of each station's log, for a case that fails.
    logs: () => stations.map((s, i) => `-- station ${i}: ${s.log().slice(-1200)}`).join("\n"),
    /// Whether run/'s lock is free: it is a `flock` of the directory.
    lockFree: () => spawnSync("flock", ["-n", join(data, "run"), "true"]).status === 0,
    async close() {
      for (const s of stations) { if (s.pid > 1) try { process.kill(-s.pid, "SIGKILL"); } catch {} }
      for (const s of stations) await s.ended;
      this.leave();
      await rm(data, { recursive: true, force: true });
    },
  };
}

/// Told to hand over: how it ended, and how long that took.
async function stop(s, ms = 15000) {
  const at = performance.now();
  s.send({ op: "handover" });
  const end = await within(ms, "the station's end after a handover", s.ended);
  return { end, ms: Math.round(performance.now() - at) };
}
const LEFT = /parts a stop may leave still running/;

const cases = {
  // None hangs: nothing waited for, nothing said to be left, and run/'s lock is let go as before.
  async none(p) {
    const s = p.start();
    await s.next("serving");
    const { end, ms } = await stop(s);
    console.log(`  none: ended in ${ms} ms`);
    assert.deepEqual(end, [0, null]);
    assert.doesNotMatch(s.log(), LEFT);
    // (the stop as the station itself counts it: none of the second a part that hangs would have had)
    assert.doesNotMatch(s.log(), /step="?loose:/);
  },
  // One the stop may leave: ended all the same, its child with it, messages sent as it stopped kept once, and the
  // station waiting beside it runs only once it is dead.
  async loose(p) {
    const s = p.start("loose");
    await s.next("serving");
    const child = await seen(10000, "the stuck part's child", () => stuckChild(s.pid));
    // (as a launcher starts it: beside this one, waiting for run/'s lock)
    const next = p.start();
    p.leave();
    const made = await p.ask("/admin-api/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(made.status, 200, await made.clone().text());
    const { thread } = await made.json();
    // (no account to run a turn on: what is told is the store's alone, no agent's)
    await writeFile(join(p.data, "config.json"), JSON.stringify({ language: "en", profiles: [] }));
    const taken = [];
    const send = async (text) => {
      try { const got = await p.ask(`/admin-api/threads/${thread.id}/messages`, { text }); await got.text(); if (got.status === 200) taken.push(text); } catch {}
    };
    await send("before the stop");
    assert.equal(taken.length, 1);
    let overlapped = false;
    let looks = 0;
    const over = new AbortController();
    const watched = (async () => {
      while (!over.signal.aborted) {
        // (looked at after the lock: free, or the next station's, while this one runs is what must never be)
        const free = p.lockFree();
        let owner = 0;
        try { owner = JSON.parse(readFileSync(join(p.data, "run", "health.json"), "utf8")).pid; } catch {}
        if (!running(s.pid)) return;
        looks++;
        if (free || owner === next.pid) overlapped = true;
        await delay(5);
      }
    })();
    const sent = Array.from({ length: 20 }, (_, i) => send(`as it stops ${i}`));
    const { end, ms } = await stop(s);
    over.abort();
    await watched;
    console.log(`  loose: ended in ${ms} ms, run/'s lock looked at ${looks} times`);
    assert.deepEqual(end, [0, null], s.log().slice(-1500));
    const left = s.log().split("\n").find((line) => LEFT.test(line));
    assert.ok(left, "the part left is said: " + s.log().slice(-1500));
    const said = /stillRunning=(\[[^\]]*\])/.exec(left);
    assert.deepEqual(JSON.parse(said?.[1] ?? "null"), ["test_stuck_loose"], left);
    const elapsed = Number(/elapsedMs=(\d+)/.exec(left)?.[1]);
    assert.ok(elapsed >= 1000 && elapsed < 2500, `a second, and no more: ${left}`);
    assert.ok(looks > 10 && !overlapped, `the lock was this process's until it was dead (${looks} looks)`);
    await seen(3000, "the stuck part's child ended with the station", () => !running(child));
    // The next one takes the station over, whole.
    next.send({ op: "carried", carried: await s.next("carry") });
    await next.next("serving");
    await Promise.all(sent);
    assert.equal((await p.ask("/admin-api/overview")).status, 200);
    JSON.parse(readFileSync(join(p.data, "config.json"), "utf8"));
    const db = new DatabaseSync(join(p.data, "stillfail.db"), { readOnly: true });
    try {
      assert.equal(Object.values(db.prepare("PRAGMA integrity_check").get())[0], "ok");
      const kept = new Map();
      for (const { text } of db.prepare("SELECT text FROM entries WHERE thread=? AND author_kind='person'").all(thread.id)) kept.set(text, (kept.get(text) ?? 0) + 1);
      for (const text of taken) assert.equal(kept.get(text), 1, `"${text}", answered, is kept once`);
      for (const [text, n] of kept) assert.equal(n, 1, `"${text}" kept ${n} times`);
      console.log(`  loose: ${taken.length} messages answered, ${kept.size} kept`);
    } finally { db.close(); }
    const after = await stop(next);
    assert.deepEqual(after.end, [0, null]);
  },
  // One the stop must join: not left at the second the others get, and its watch still ends a stop that never comes.
  async owners(p) {
    const s = p.start("owners");
    await s.next("serving");
    await seen(10000, "the stuck part's child", () => stuckChild(s.pid));
    s.send({ op: "handover" });
    await seen(15000, "the sessions actor's end", () => /step="?owner:sessions\b/.test(s.log()));
    const ended = await Promise.race([s.ended, delay(3000, "waits", { ref: false })]);
    assert.equal(ended, "waits", "a part that must be joined is waited for");
    assert.ok(!p.lockFree(), "and run/'s lock is still its");
    assert.doesNotMatch(s.log(), LEFT);
    if (process.env.STOP_PARTS_WATCHDOG !== "1") return;
    const [code] = await within(25000, "the watch ending the process", s.ended);
    assert.equal(code, 1);
    assert.match(s.log(), /parts not stopped in time.*test_stuck_owner/);
  },
};

let failed = 0;
execFileSync("flock", ["--version"], { stdio: "ignore" });
await Promise.all(Object.entries(cases).filter(([name]) => !only || only === name).map(async ([name, run]) => {
  const p = await place();
  try {
    await run(p);
    console.log(`ok ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAILED ${name}: ${error.stack}\n${p.logs()}`);
  } finally {
    await p.close();
  }
}));
process.exit(failed === 0 ? 0 : 1);
