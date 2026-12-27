// kill.mjs LABEL APP(the release laid out) HOLD.exe : the release's station ended by force and started again.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, existsSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launcher } from "../pion/station-host/tests/windows_station.mjs";
const [label, app, hold] = process.argv.slice(2);
const exe = join(app, "station", "stillfail-station-pion.exe");
const mesh = join(app, "mesh", "target", "release", "stillfail-station.exe");
const say = (s) => console.log(`RESULT ${label}: ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
say(execFileSync(exe, ["--version"], { encoding: "utf8" }).trim().split(/\s+/).slice(0, 2).join(" "));
const holding = async (file) => {
  const p = spawn(hold, [file], { stdio: ["pipe", "pipe", "inherit"] });
  const [out] = await once(p.stdout, "data");
  if (!String(out).startsWith("held")) throw new Error(String(out));
  return async () => { p.stdin.end(); if (p.exitCode === null) await once(p, "exit"); };
};
const timeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error("late: " + what); })]);
// 1. Ended by force, the next started at once (no launcher's second between). held: the old one's memory still mapped.
async function direct(held, times) {
  const data = mkdtempSync(join(tmpdir(), "kill-"));
  const st = launcher(exe);
  let ok = 0, bad = 0; const why = new Map(), took = [];
  try {
    let a = await st.start(data, [47811, 47812]);
    await timeout(a.next("serving"), 60000, "first");
    for (let i = 0; i < times; i++) {
      const free = held ? await holding(join(data, "stillfail.db-shm")) : async () => {};
      a.child.kill("SIGKILL"); await a.ended;
      const t = performance.now();
      try {
        a = await st.start(data, [47811, 47812]);
        const r = await timeout(Promise.race([a.next("serving").then(() => "serving"), a.ended.then(([c]) => `exit ${c}`)]), 60000, "next").catch((e) => e.message);
        if (r === "serving") { ok++; took.push(performance.now() - t); }
        else { const [c] = await timeout(a.ended, 60000, "end"); bad++; why.set(`exit ${c}`, (why.get(`exit ${c}`) ?? 0) + 1); }
      } catch (e) { bad++; why.set(e.message, (why.get(e.message) ?? 0) + 1); }
      await free();
      if (a.child.exitCode !== null || a.child.signalCode !== null) { a = await st.start(data, [47811, 47812]); await timeout(a.next("serving"), 60000, "again"); }
    }
  } finally { await st.close(); }
  took.sort((x, y) => x - y);
  say(`direct ${held ? "memory still mapped" : "nothing held"}: ${times} ended by force, opened ${ok}, failed ${bad} ${JSON.stringify([...why])} serving after median ${Math.round(took[took.length >> 1] ?? -1)} ms, most ${Math.round(took.at(-1) ?? -1)} ms`);
}
// 2. Under the release's own launcher: from the station's end to its door answering again. The memory is let go after `ms`.
async function launched(ms, port) {
  const data = mkdtempSync(join(tmpdir(), "run-")), log = join(data, "..", `${port}.log`);
  const fd = openSync(log, "w");
  const p = spawn(mesh, ["run", "--app", app, "--data", data, "--port", String(port)], { stdio: ["ignore", fd, fd] });
  const up = async (limit) => {
    const t = performance.now();
    while (performance.now() - t < limit) {
      if (p.exitCode !== null) return -2;
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) })).status === 200) return performance.now(); } catch {}
      await sleep(50);
    }
    return -1;
  };
  try {
    if (await up(90000) < 0) throw new Error("never up:\n" + readFileSync(log, "utf8").slice(-3000));
    const pid = Number([...readFileSync(log, "utf8").matchAll(/started \(pid (\d+)\)/g)].at(-1)[1]);
    const free = ms ? await holding(join(data, "stillfail.db-shm")) : async () => {};
    const t = performance.now();
    process.kill(pid, "SIGKILL");
    while (true) { try { process.kill(pid, 0); await sleep(5); } catch { break; } }
    const letgo = sleep(ms).then(free);
    const back = await up(180000); await letgo;
    const said = readFileSync(log, "utf8");
    const starts = (said.match(/started \(pid/g) ?? []).length - 1, io = (said.match(/disk I\/O error/g) ?? []).length;
    say(`launcher, memory held ${ms} ms: ${back === -2 ? `the launcher ended (${p.exitCode})` : back < 0 ? "not up in 180 s" : `up after ${Math.round(back - t)} ms`}, starts ${starts}, "disk I/O error" lines ${io}`);
    if (false) console.log(said.split("\n").slice(-25).join("\n"));
  } finally {
    if (p.exitCode === null) { try { execFileSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" }); } catch {} }
  }
}
await direct(false, 40);
await direct(true, Number(process.env.HELD ?? 40));
for (const [i, ms] of [0, 500, 3000, 10000, 40000].entries()) await launched(ms, 47820 + i).catch((e) => say(`launcher ${ms}: ${e.message}`));
process.exit(0);
