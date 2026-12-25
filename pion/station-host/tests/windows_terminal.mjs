// A member's terminal on Windows, in real processes: the station, its runner and a shell on a ConPTY, reached as an app
// reaches them (over the mesh, at the station's member door). It opens, takes what is typed, shows what comes of it, goes
// on in the next station however its own ended, and leaves no process as it is ended, the station and its other terminals
// going on. All of it runs in a scheduled task, as the installer has the station: nobody can leave the job that is in.
// Usage: node pion/station-host/tests/windows_terminal.mjs <stillfail-station-pion.exe> <stillfail-runner.exe> <mesh.node>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadAddon } from "../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./e2e/member-door.ts";
import { inTask, launcher, processes, within } from "./windows_station.mjs";

const { args: [binary, given, native], passed } = await inTask();
assert.ok(binary && given && native, "usage: windows_terminal.mjs <stillfail-station-pion.exe> <stillfail-runner.exe> <mesh.node>");

const KIND = { screen: 1, out: 2, input: 16 };

const root = await mkdtemp(join(tmpdir(), "host-term-"));
// (under a name of this test's own, with the libraries it is beside: others run runners on this machine too)
const runner = join(root, `stillfail-runner-term-${process.pid}.exe`);
await copyFile(given, runner);
for (const dll of (await readdir(dirname(given))).filter((f) => f.endsWith(".dll"))) await copyFile(join(dirname(given), dll), join(root, dll));

const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
const mesh = loadAddon([native]);
const stations = launcher(binary);
let port = 47753;

/** A station of a workspace, and a member's connection to it. */
async function place(name, env, late) {
  const data = join(root, name);
  await mkdir(join(data, "mesh"), { recursive: true });
  await writeFile(join(data, "BUILD"), "");
  await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", profiles: [] }));
  const id = execFileSync(binary, ["id", "--data", data], { encoding: "utf8" }).trim();
  await writeFile(join(data, "mesh", "cloud.json"), JSON.stringify({
    origin: "http://127.0.0.1:1", station: id, workspace: "w1", workspace_name: "Home", name, relay_url: "", relay_urls: [], grant_keys: grantKeys, peers: [{ id, name, ips: [] }], revocations: [],
  }));
  const at = `127.0.0.1:${port++}`;
  const ports = [port++, port++];
  const start = () => stations.start(data, ports, { STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1", STILLFAIL_MESH_BIND_ADDR: at, ...env });
  const device = await mesh.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  let door;
  const here = {
    station: null,
    start,
    /** Members reach `station` from now on, which has said `word`. */
    async serve(station, word = "ready") {
      here.station = station;
      await station.next(word);
      door = await openAdminConn(device, id, at, signMemberJwt("w1", device.id(), "owner"));
      assert.ok(door.helloReply.ok, JSON.stringify(door.helloReply));
    },
    async ask(method, path, body) {
      const bytes = body && Buffer.from(JSON.stringify(body));
      const answer = await adminRaw(door.conn, method, path, bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {}, bytes);
      return { status: answer.status, text: answer.body.toString("utf8") };
    },
    /** A view of terminal `term`. */
    async open(term = "new") {
      const stream = await door.conn.openBi();
      await writeLine(stream, { method: "POST", path: `/admin/api/terminals/${term}/view`, headers: {}, terminal: { cols: 120, rows: 30 } });
      const reader = new LineReader(stream);
      const head = await reader.line();
      assert.equal(head.status, 200, head.status === 200 ? "" : (await reader.rest()).toString("utf8"));
      return { stream, reader };
    },
    /** Ends terminal `id`, which `view` shows: back once its processes, `pids`, are over and it is listed no more. */
    async end({ id, view, pids }) {
      const ended = await here.ask("POST", `/terminals/${id}/end`, {});
      assert.equal(ended.status, 200, ended.text);
      await gone(pids, late);
      // (one that ended is listed for as long as somebody views it)
      await view.stream.finish();
      while (await view.reader.chunk());
      while ((await here.terminals()).some((t) => t.id === id));
    },
    async terminals() { return JSON.parse((await here.ask("GET", "/terminals")).text).terminals; },
    /** The files of its runners. */
    async files() { return (await Promise.all(["runners", "terminals"].map((d) => readdir(join(data, "run", d)).catch(() => [])))).flat(); },
  };
  await here.serve(await start());
  return here;
}

/** Types `command` in a view, and gives what `result` finds in what it shows then. */
async function typed({ stream, reader }, command, result) {
  const line = Buffer.from(command + "\r");
  const frame = Buffer.alloc(5);
  frame[0] = KIND.input;
  frame.writeUInt32BE(line.length, 1);
  await stream.write(Buffer.concat([frame, line]));
  let [held, seen, found] = [Buffer.alloc(0), "", null];
  while (!found) {
    const chunk = await reader.chunk();
    assert.ok(chunk, `the terminal ended: ${JSON.stringify(seen)}`);
    held = Buffer.concat([held, chunk]);
    for (let size; held.length >= 5 && held.length >= (size = 5 + held.readUInt32BE(1)); held = held.subarray(size))
      if (held[0] === KIND.screen || held[0] === KIND.out) seen += held.toString("utf8", 5, size);
    found = seen.match(result);
  }
  return found.slice(1).map(Number);
}
// (what was typed is echoed: only what the shell made of it has the pids. No cmdlet: the first loads its module, slow on ARM64)
const START = `$i = [Diagnostics.ProcessStartInfo]::new('waitfor.exe', "/t 600 nobody$PID"); $i.UseShellExecute = $false; $c = [Diagnostics.Process]::Start($i); 'fix' + "ture-$PID-$($c.Id)-" + 'end'`;
const AGAIN = `'fix' + "ture-$PID-" + 'again'`;

/** Opens two terminals, whose shells start a program each, has `leave` bring the station to its next, if any, and ends them. */
async function lived(late, name, leave) {
  const at = await place(name, { STILLFAIL_RUNNER: runner }, late);
  const open = [];
  for (const _ of [1, 2]) {
    const known = open.map((t) => t.id);
    const view = await at.open();
    open.push({ view, id: (await at.terminals()).find((t) => !known.includes(t.id)).id });
  }
  await Promise.all(open.map(async (t) => {
    const [shell, program] = await typed(t.view, START, /fixture-(\d+)-(\d+)-end/);
    const runs = processes(given).get(shell).ppid;
    assert.ok(ours().some((p) => p.pid === runs), "started by its runner");
    Object.assign(t, { shell, pids: [runs, shell, program] });
  }));
  const goesOn = async (t) => {
    assert.deepEqual(await typed(t.view, AGAIN, /fixture-(\d+)-again/), [t.shell], "in the shell it had");
    const all = processes(given);
    assert.deepEqual(t.pids.filter((pid) => !all.has(pid)), [], "all of it runs");
  };
  if (leave) {
    await leave(at);
    assert.deepEqual((await at.terminals()).map((t) => t.id).sort(), open.map((t) => t.id).sort(), "the next station has them");
    for (const t of open) {
      t.view = await at.open(t.id);
      await goesOn(t);
    }
  }
  const [first, second] = open;
  await at.end(first);
  await goesOn(second);
  await at.end(second);
  assert.deepEqual(await at.terminals(), []);
  assert.deepEqual(await at.files(), []);
  // (the station runs its runner for lists of processes too)
  while (ours().length) await again(late);
}

/** Back once no process of `pids` is there (each look starts a process of its own). */
async function gone(pids, late) {
  while (pids.some((pid) => processes(given).has(pid))) await again(late);
}
/** Lets the rest go on before another look, unless its case is over. */
async function again(late) {
  await new Promise((go) => setImmediate(go));
  late.throwIfAborted();
}
const ours = () => [...processes(given).values()].filter((p) => p.command.toLowerCase().endsWith(`-term-${process.pid}.exe`));

const cases = {
  "opened, typed in, ended": (late) => lived(late, "works"),
  "handed over": (late) => lived(late, "handed", async (at) => {
    const [before, next] = [at.station, await at.start()];
    await next.next("taking");
    before.send({ op: "handover" });
    next.send({ op: "carried", carried: (await before.next("carry")).carry });
    assert.deepEqual(await before.ended, [0, null]);
    // (its ready is said before it takes over)
    await at.serve(next, "serving");
  }),
  "its station killed": (late) => lived(late, "killed", async (at) => {
    at.station.child.kill("SIGKILL");
    await at.station.ended;
    await at.serve(await at.start());
  }),
  "its station stopped": (late) => lived(late, "stopped", async (at) => {
    at.station.send({ op: "stop" });
    assert.deepEqual(await at.station.ended, [0, null]);
    await at.serve(await at.start());
  }),
};

const failed = [];
for (const [name, run] of Object.entries(cases)) {
  const from = performance.now();
  try {
    await within(run);
    console.log(`windows_terminal: ok ${name} (${Math.round(performance.now() - from)} ms)`);
  } catch (e) {
    failed.push(name);
    console.log(`windows_terminal: FAILED ${name}: ${e.stack}\n  processes ${JSON.stringify([...processes(given).values()].filter((p) => /stillfail|waitfor|powershell|conhost/i.test(p.command)))}`);
    for (const { pid } of ours()) try { process.kill(pid); } catch {}
  }
}
await stations.close();
await rm(root, { recursive: true, force: true }).catch((e) => console.log(`left ${root}: ${e.message}`));
assert.deepEqual(failed, []);
await passed();
// (the addon's endpoints keep the process)
process.exit(0);
