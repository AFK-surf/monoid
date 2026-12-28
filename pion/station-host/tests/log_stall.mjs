// The log's file on a disk that does not answer: stderr is a pipe nobody reads, already full, so a write to it never
// comes back. The station goes on all the same: its heartbeats reach the launcher, its sessions actor answers, its watch
// ends a process whose actor stands still, and a stop is over in time. Linux only (`/proc/<pid>/task/<tid>/syscall`
// proves that a thread of the station stands in that write, so no case passes for want of a line to write).
// Usage: node pion/station-host/tests/log_stall.mjs <stillfail-station-pion> [case]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, openSync, readdirSync, readFileSync, readSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [binary, only] = process.argv.slice(2);
assert.ok(binary, "usage: log_stall.mjs <stillfail-station-pion> [case]");
if (process.platform !== "linux") { console.log("log_stall: skipped, Linux only"); process.exit(0); }

// `what` within `ms`, or an error naming it: a deadline for a station that hangs, never a wait in one that does not.
async function within(ms, what, promise) {
  const over = new AbortController();
  const late = delay(ms, undefined, { signal: over.signal }).then(() => { throw new Error(`${what}: not in ${ms / 1000} s`); });
  late.catch(() => {});
  try { return await Promise.race([promise, late]); } finally { over.abort(); }
}

const WRITE = process.arch === "arm64" ? "64" : "1";
/// The station's threads that stand in a write to its stderr.
function writers(pid) {
  const out = [];
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      const [nr, fd] = readFileSync(`/proc/${pid}/task/${tid}/syscall`, "utf8").split(" ");
      if (nr === WRITE && fd === "0x2") out.push({ main: tid === String(pid), comm: readFileSync(`/proc/${pid}/task/${tid}/comm`, "utf8").trim() });
    } catch {}
  }
  return out;
}

const profile = (id) => ({ id, name: id, runtime: "claude", home: `homes/${id}`, access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] });

async function station(envOf = () => ({})) {
  const data = await mkdtemp(join(tmpdir(), "host-log-stall-"));
  await writeFile(join(data, "BUILD"), "");
  // (in a workspace: a station in none keeps what is said to its chats and starts no turn)
  await mkdir(join(data, "mesh"));
  await writeFile(join(data, "mesh/cloud.json"), JSON.stringify({ workspace: "workspace", station: "station" }));
  await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", profiles: [profile("cc")] }));
  const fifo = join(data, "stderr");
  execFileSync("mkfifo", [fifo]);
  const held = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
  // (the station's own open of it, whose writes wait)
  const stderr = openSync(fifo, constants.O_WRONLY);
  const listeners = [];
  for (let i = 0; i < 2; i++) {
    const s = createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    listeners.push(s);
  }
  const port = listeners[0].address().port;
  const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
    stdio: ["ignore", "ignore", stderr, ...listeners.map((s) => s._handle.fd), "pipe"],
    env: { ...process.env, STILLFAIL_JOB_CGROUP: "0", STILLFAIL_LOCAL_ADMIN: "1", ...envOf(data) },
    detached: true,
  });
  const ended = once(child, "exit");
  closeSync(stderr);
  for (const s of listeners) s.close();
  const channel = child.stdio[5];
  channel.on("error", () => {});
  const waiting = new Set();
  const seen = [];
  createInterface({ input: channel }).on("line", (line) => {
    const message = JSON.parse(line);
    seen.push(message);
    for (const look of [...waiting]) look(message);
  });
  const buf = Buffer.alloc(65536);
  /// What the station wrote to its log, taken out of the pipe.
  const drain = () => {
    let text = "";
    for (;;) {
      try { text += buf.toString("latin1", 0, readSync(held, buf, 0, buf.length, null)); } catch (e) { if (e.code === "EAGAIN") return text; throw e; }
    }
  };
  return {
    child, ended, data, port, drain,
    send: (message) => channel.write(JSON.stringify(message) + "\n"),
    /// `n` messages with `key` from now on (`past`: those come already count).
    next: (key, { n = 1, past = false } = {}) => within(20000, `${n} × ${key} from the station`, new Promise((resolve) => {
      let left = n;
      const look = (m) => { if (Object.hasOwn(m, key) && --left === 0) { waiting.delete(look); resolve(m[key]); } };
      waiting.add(look);
      if (past) for (const m of seen) if (left > 0) look(m);
    })),
    fill() {
      for (const chunk of [Buffer.alloc(4096, "."), Buffer.from(".")]) {
        for (;;) { try { writeSync(held, chunk); } catch (e) { if (e.code === "EAGAIN") break; throw e; } }
      }
    },
    /// Until a thread of the station stands in the write.
    async stuck() {
      for (const until = performance.now() + 15000; performance.now() < until; await delay(10)) {
        const found = writers(child.pid);
        if (found.length > 0) return found;
      }
      throw new Error("no thread of the station stands in a write to stderr");
    },
    /// Until the log, read again, says `line`.
    async said(line) {
      let text = "";
      for (const until = performance.now() + 15000; performance.now() < until; await delay(10)) if (line.test(text += drain())) return;
      throw new Error(`${line} never said: ${text.slice(-1500)}`);
    },
    get: (path, options) => fetch(`http://127.0.0.1:${port}${path}`, { ...options, signal: AbortSignal.timeout(10000) }),
    async close() {
      if (child.pid > 1) try { process.kill(-child.pid, "SIGKILL"); } catch {}
      await ended;
      closeSync(held);
      await rm(data, { recursive: true, force: true });
    },
  };
}

const cases = {
  // The launcher ends a station it hears nothing from for 90 s. The main thread sends its pings, and here has a line of
  // its own to say: an answer it cannot write.
  async heartbeats(s) {
    await mkdir(join(s.data, "run", "heap.answer", "kept"), { recursive: true });
    s.fill();
    await writeFile(join(s.data, "run", "heap.request"), "");
    s.send({ op: "hup" });
    console.log("  in the write:", JSON.stringify(await s.stuck()));
    await s.next("heartbeat", { n: 3 });
  },
  // The sessions actor says that no account is left for a chat, and answers the next request.
  async actor(s) {
    const json = { "content-type": "application/json" };
    const made = await s.get("/admin-api/sessions", { method: "POST", headers: json, body: JSON.stringify({ runtime: "claude", profile: "cc" }) });
    assert.equal(made.status, 200, await made.clone().text());
    const { thread } = await made.json();
    await writeFile(join(s.data, "config.json"), JSON.stringify({ language: "en", profiles: [] }));
    s.fill();
    const sent = await s.get(`/admin-api/threads/${thread.id}/messages`, { method: "POST", headers: json, body: JSON.stringify({ text: "a turn" }) });
    assert.equal(sent.status, 200, await sent.clone().text());
    console.log("  in the write:", JSON.stringify(await s.stuck()));
    for (let i = 0; i < 5; i++) assert.equal((await s.get("/admin-api/overview")).status, 200);
    // (it was the actor's to say: read now, the log goes on with it)
    await s.said(/failover: no account for session=|sessions: profile unavailable \(key=/);
  },
  // An actor that stands still past its limit: the watch says so, and ends the process on time all the same.
  async watch(s) {
    s.fill();
    await writeFile(join(s.data, "stall"), "");
    void s.get("/admin-api/overview").catch(() => {});
    const [code] = await within(15000, "the watch ending the process", s.ended);
    // (the code by which the launcher knows a stall: `STALL_EXIT`, actor_watch.pion)
    assert.equal(code, 75);
  },
  async stop(s) {
    s.fill();
    s.send({ op: "handover" });
    const at = performance.now();
    assert.deepEqual(await within(15000, "the station's end after a handover", s.ended), [0, null]);
    console.log(`  ended in ${Math.round(performance.now() - at)} ms`);
  },
};

let failed = 0;
await Promise.all(Object.entries(cases).filter(([name]) => !only || only === name).map(async ([name, run]) => {
  const s = await station((data) => name === "watch"
    ? { STILLFAIL_TEST_SESSIONS_STALL_ON: join(data, "stall"), STILLFAIL_TEST_SESSIONS_STALL_END_MS: "3000" } : {});
  try {
    await s.next("serving", { past: true });
    await run(s);
    console.log(`ok ${name}`);
  } catch (error) {
    failed++;
    let stood = [];
    try { stood = writers(s.child.pid); } catch {}
    console.log(`FAILED ${name}: ${error.message}; in the write: ${JSON.stringify(stood)}`);
    if (process.env.LOG_STALL_SAY) console.log(s.drain().slice(-1500));
  } finally {
    await s.close();
  }
}));
process.exit(failed === 0 ? 0 : 1);
