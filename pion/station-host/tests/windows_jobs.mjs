// Real Windows blackbox verification for background jobs:
// 1. Native Windows child writing to a job log across in-place rotation produces ZERO NUL bytes
//    (verifies parent-opened pure FILE_APPEND_DATA handle without MSYS `exec >>`).
// 2. Detached grandchild processes spawned by a job are terminated by TerminateJobObject on both
//    `stop` and natural leader exit (`ProcExit`), and `stopped` does not settle before grandchild exit.
// 3. Station handover (`JobManager::detach_all_for_handover` / `Remoting::close`) does NOT kill a
//    running lasting job.
// Usage: node pion/station-host/tests/windows_jobs.mjs <stillfail-station-pion.exe> <stillfail-runner.exe>
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { again, end, gone, launcher, processes, within } from "./windows_station.mjs";

const [binary, runner] = process.argv.slice(2);
assert.ok(binary && runner, "usage: windows_jobs.mjs <stillfail-station-pion.exe> <stillfail-runner.exe>");
const step = (what) => console.log(`windows_jobs: ${what}`);

const JOB_LOG_CAP = 64 * 1024 * 1024;
const root = await mkdtemp(join(realpathSync.native(tmpdir()), "host-win-jobs-"));
const data = join(root, "station");
const scripts = join(root, "scripts");
await mkdir(join(data, "homes", "cc"), { recursive: true });
await mkdir(scripts, { recursive: true });
await writeFile(join(data, "BUILD"), "");
await writeFile(join(data, "config.json"), JSON.stringify({
  language: "en",
  profiles: [{
    id: "cc", name: "cc", runtime: "claude", home: "homes/cc",
    access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"],
  }],
}));

// Native Windows child for Case 1 (NUL-hole regression): writes line 1, waits on named pipe, writes line 2.
const writerScript = join(scripts, "writer.mjs");
await writeFile(writerScript, `
import { connect } from "node:net";
import { createInterface } from "node:readline";
const pipe = "\\\\\\\\.\\\\pipe\\\\" + process.argv[2];
process.stdout.write("before-truncate\\n");
const sock = connect(pipe, () => sock.write("ready " + process.pid + "\\n"));
const rl = createInterface({ input: sock });
rl.on("line", (line) => {
  if (line.trim() === "go") {
    process.stdout.write("after-truncate-line\\n");
    sock.end(() => process.exit(0));
  }
});
`);

// Native Windows grandchild for Case 2 & 3: connects to pipe, reports PID, stays alive until killed or told exit.
const grandchildScript = join(scripts, "grandchild.mjs");
await writeFile(grandchildScript, `
import { connect } from "node:net";
import { createInterface } from "node:readline";
const pipe = "\\\\\\\\.\\\\pipe\\\\" + process.argv[2];
const tag = process.argv[3] || "gc";
const sock = connect(pipe, () => {
  process.stdout.write(tag + "-started-" + process.pid + "\\n");
  sock.write(tag + " " + process.pid + "\\n");
});
const rl = createInterface({ input: sock });
rl.on("line", (line) => {
  if (line.trim() === "exit") {
    process.stdout.write(tag + "-exiting\\n");
    sock.end(() => process.exit(0));
  }
});
`);

// Parent launcher for Case 2: spawns detached native Windows grandchild (still inside station's Job Object
// without breakaway) and unrefs it so parent exit alone would NOT kill the grandchild.
const spawnGcScript = join(scripts, "spawn_gc.mjs");
await writeFile(spawnGcScript, `
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline";
const [pipeId, gcPath, tag] = process.argv.slice(2);
const pipe = "\\\\\\\\.\\\\pipe\\\\" + pipeId;
const child = spawn(process.execPath, [gcPath, pipeId, tag], { detached: true, stdio: "inherit" });
child.unref();
const sock = connect(pipe, () => sock.write("parent " + process.pid + "\\n"));
const rl = createInterface({ input: sock });
rl.on("line", (line) => {
  if (line.trim() === "leave") {
    sock.end(() => process.exit(0));
  }
});
`);

// Pass only the plain pipe ID through /bin/sh (no backslashes to get eaten by shell quoting).
const pipeId = `stillfail-win-jobs-${process.pid}`;
const pipeName = `\\\\.\\pipe\\${pipeId}`;
const clients = new Map();
const liveSockets = new Set();
const cleanupPids = new Set();
let waiters = [];
const notify = () => {
  waiters = waiters.filter((w) => {
    const v = w.check();
    if (v) { w.resolve(v); return false; }
    return true;
  });
};
const pipeServer = createServer((sock) => {
  liveSockets.add(sock);
  sock.on("error", () => {});
  sock.on("close", () => liveSockets.delete(sock));
  createInterface({ input: sock }).on("error", () => {}).on("line", (line) => {
    const [tag, pidStr] = line.trim().split(" ");
    const pid = Number(pidStr);
    if (pid > 0) cleanupPids.add(pid);
    clients.set(tag, { pid, sock, send: (s) => sock.write(s + "\n") });
    notify();
  });
});
pipeServer.listen(pipeName);
await once(pipeServer, "listening");
const waitClient = (tag, late) => new Promise((resolve, reject) => {
  const onAbort = () => reject(new Error(`timed out waiting for ${tag}`));
  late.addEventListener("abort", onAbort, { once: true });
  waiters.push({
    check: () => clients.get(tag),
    resolve: (v) => { late.removeEventListener("abort", onAbort); resolve(v); },
  });
  notify();
});

const stations = launcher(binary);
const ports = [47813, 47814];
const env = {
  STILLFAIL_RUNNER: runner,
  STILLFAIL_PARTS_DOOR: "1",
  STILLFAIL_NO_DISCOVERY: "1",
  STILLFAIL_NO_DHT: "1",
};
const row = (sql, ...args) => {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
  try { return db.prepare(sql).get(...args); } finally { db.close(); }
};
const waitUntil = async (what, check, late) => {
  for (;;) {
    const v = check();
    if (v) return v;
    try {
      await again(late);
    } catch {
      throw new Error(`timed out waiting for ${what}`);
    }
  }
};
const toShPath = (p) => p.replace(/\\/g, "/");
const nodeExe = toShPath(process.execPath);

try {
  await within(async (late) => {
    const a = await stations.start(data, ports, env);
    assert.equal((await a.next("ready")).ready, true);
    let mcpPort = 0;
    for (let i = 0; i < 2; i++) {
      const s = await a.next("serving");
      if (s.serving === "mcp") mcpPort = s.port;
    }
    assert.ok(mcpPort > 0, "mcp port serving");
    const admin = `http://127.0.0.1:${mcpPort}/admin-api`;

    const created = await fetch(admin + "/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "win-jobs" }),
      signal: late,
    });
    const createdText = await created.text();
    assert.equal(created.status, 200, createdText);
    const { key: skey } = JSON.parse(createdText);

    const startJob = async (name, command) => {
      const r = await fetch(`http://127.0.0.1:${mcpPort}/parts/ask/jobs.start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([skey, name, command, data]),
        signal: late,
      });
      const rText = await r.text();
      assert.equal(r.status, 200, rText);
      const started = JSON.parse(rText);
      const id = started.id;
      assert.ok(typeof id === "string" && id.length > 0, `expected job id in ${rText}`);
      const job = await waitUntil(`${name} started`, () => {
        const x = row("SELECT log, pgid, state FROM jobs WHERE id = ?", id);
        return x && (x.pgid || x.state !== "running") ? x : null;
      }, late);
      return { id, log: job.log, pgid: job.pgid };
    };

    // 1. NUL-hole regression: native Windows node.exe writes across in-place 64 MiB rotation.
    const j1 = await startJob("nul-check", `"${nodeExe}" "${toShPath(writerScript)}" "${pipeId}"`);
    const w1 = await waitClient("ready", late);
    await waitUntil("before-truncate logged", () => existsSync(j1.log) && readFileSync(j1.log, "utf8").includes("before-truncate"), late);
    appendFileSync(j1.log, "pad\n".repeat(JOB_LOG_CAP / 4 + 16));
    const upkeepRes = await fetch(`http://127.0.0.1:${mcpPort}/parts/ask/upkeep`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([Date.now()]),
      signal: late,
    });
    const upkeepText = await upkeepRes.text();
    assert.equal(upkeepRes.status, 200, upkeepText);
    await waitUntil("log rotated in place", () => statSync(j1.log).size === 0 && existsSync(`${j1.log}.1`), late);
    w1.send("go");
    await waitUntil("j1 exited", () => row("SELECT state FROM jobs WHERE id = ?", j1.id)?.state === "exited", late);
    await gone(runner, [w1.pid], late);
    cleanupPids.delete(w1.pid);
    const afterBuf = readFileSync(j1.log);
    assert.ok(afterBuf.length < 4096, `expected small post-truncate log, got ${afterBuf.length} bytes`);
    assert.equal(afterBuf.indexOf(0), -1, "post-truncate log must contain zero NUL bytes");
    assert.ok(afterBuf.toString("utf8").includes("after-truncate-line"), "post-truncate line must be present");
    step("1. NUL-hole regression passed (zero NUL bytes after in-place 64 MiB rotation)");

    // 1b. MSYS2/Git Bash stdout, stderr, and uname work through --job-log relay with zero NUL bytes
    //     even across in-place 64 MiB rotation.
    clients.delete("ready");
    const j1b = await startJob(
      "msys-nul-check",
      `echo msys-stdout-ok; echo msys-stderr-ok >&2; uname -s; "${nodeExe}" "${toShPath(writerScript)}" "${pipeId}"`,
    );
    const w1b = await waitClient("ready", late);
    await waitUntil("msys lines logged", () => {
      if (!existsSync(j1b.log)) return false;
      const t = readFileSync(j1b.log, "utf8");
      return t.includes("msys-stdout-ok") && t.includes("msys-stderr-ok") && /MINGW|MSYS|CYGWIN/.test(t) && t.includes("before-truncate");
    }, late);
    appendFileSync(j1b.log, "pad\n".repeat(JOB_LOG_CAP / 4 + 16));
    const upkeepRes1b = await fetch(`http://127.0.0.1:${mcpPort}/parts/ask/upkeep`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([Date.now()]),
      signal: late,
    });
    assert.equal(upkeepRes1b.status, 200, await upkeepRes1b.text());
    await waitUntil("j1b log rotated in place", () => statSync(j1b.log).size === 0 && existsSync(`${j1b.log}.1`), late);
    w1b.send("go");
    await waitUntil("j1b exited", () => row("SELECT state, exit_code FROM jobs WHERE id = ?", j1b.id)?.state === "exited", late);
    assert.equal(row("SELECT exit_code FROM jobs WHERE id = ?", j1b.id)?.exit_code, 0, "MSYS2 job must exit 0");
    await gone(runner, [w1b.pid], late);
    cleanupPids.delete(w1b.pid);
    const afterBuf1b = readFileSync(j1b.log);
    assert.ok(afterBuf1b.length < 4096, `expected small post-truncate j1b log, got ${afterBuf1b.length} bytes`);
    assert.equal(afterBuf1b.indexOf(0), -1, "post-truncate j1b log must contain zero NUL bytes");
    assert.ok(afterBuf1b.toString("utf8").includes("after-truncate-line"), "j1b post-truncate line must be present");
    step("1b. MSYS2/Git Bash stdout/stderr/uname and zero-NUL rotation passed");

    // 2a. Detached grandchild terminated on natural leader exit (ProcExit -> TerminateJobObject).
    const j2a = await startJob("gc-exit", `"${nodeExe}" "${toShPath(spawnGcScript)}" "${pipeId}" "${toShPath(grandchildScript)}" "gc_exit"`);
    const p2a = await waitClient("parent", late);
    const gc2a = await waitClient("gc_exit", late);
    assert.ok(processes(runner).has(gc2a.pid), "grandchild must be alive before leader exits");
    p2a.send("leave");
    await waitUntil("j2a exited", () => row("SELECT state FROM jobs WHERE id = ?", j2a.id)?.state === "exited", late);
    assert.ok(!processes(runner).has(gc2a.pid), "grandchild must already be dead when job transitions to exited");
    await gone(runner, [p2a.pid, gc2a.pid], late);
    cleanupPids.delete(p2a.pid);
    cleanupPids.delete(gc2a.pid);
    step("2a. Detached grandchild terminated on leader ProcExit");

    // 2b. Detached grandchild terminated on POST /admin-api/jobs/:id/stop BEFORE HTTP 200 & `stopped`.
    clients.delete("parent");
    const j2b = await startJob("gc-stop", `"${nodeExe}" "${toShPath(spawnGcScript)}" "${pipeId}" "${toShPath(grandchildScript)}" "gc_stop"`);
    const p2b = await waitClient("parent", late);
    const gc2b = await waitClient("gc_stop", late);
    assert.ok(processes(runner).has(gc2b.pid), "grandchild must be alive before stop");
    const stopRes = await fetch(admin + `/jobs/${j2b.id}/stop`, { method: "POST", body: "{}", headers: { "content-type": "application/json" }, signal: late });
    const stopText = await stopRes.text();
    assert.equal(stopRes.status, 200, stopText);
    assert.equal(row("SELECT state FROM jobs WHERE id = ?", j2b.id)?.state, "stopped", "DB state must be stopped when stop returns 200");
    assert.ok(!processes(runner).has(gc2b.pid), "grandchild must already be dead when stop returns 200 / stopped");
    await gone(runner, [p2b.pid, gc2b.pid], late);
    cleanupPids.delete(p2b.pid);
    cleanupPids.delete(gc2b.pid);
    step("2b. Detached grandchild terminated before stop returned 200 / settled stopped");

    // 3. Handover must NOT kill a running lasting job.
    const j3 = await startJob("lasting-ho", `"${nodeExe}" "${toShPath(grandchildScript)}" "${pipeId}" "lasting"`);
    const c3 = await waitClient("lasting", late);
    assert.ok(processes(runner).has(c3.pid), "lasting job alive before handover");
    const b = await stations.start(data, ports, env);
    assert.equal((await b.next("taking")).taking, true);
    a.send({ op: "handover" });
    const carried = (await a.next("carry")).carry;
    assert.deepEqual(await a.ended, [0, null]);
    b.send({ op: "carried", carried });
    await b.next("serving");
    assert.ok(processes(runner).has(c3.pid), "lasting job must survive station handover");
    c3.send("exit");
    await gone(runner, [c3.pid], late);
    cleanupPids.delete(c3.pid);
    b.send({ op: "stop" });
    assert.deepEqual(await b.ended, [0, null]);
    step("3. Lasting job survived station handover");
  }, 150000);
} finally {
  for (const sock of liveSockets) sock.destroy();
  pipeServer.close();
  await stations.close();
  await end(runner, [...cleanupPids], AbortSignal.timeout(10000)).catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
