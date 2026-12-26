// A turn under way on Windows as its station goes and the next one comes, in real processes: handed over, stopped, killed,
// its runner killed, its runner's pid a service's since, and an agent that a release from before left with no runner. One agent runs at a time, throughout:
// each says as it starts whether another of its chat does (a mutex it holds for as long as it lives), so no moment is
// between two looks.
// Usage: node pion/station-host/tests/windows_turns.mjs <stillfail-station-pion.exe> <stillfail-runner.exe> [case]
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { end, launcher, program, within } from "./windows_station.mjs";

const [binary, runner, rounds] = process.argv.slice(2);
assert.ok(binary && runner, "usage: windows_turns.mjs <stillfail-station-pion.exe> <stillfail-runner.exe> [case]");

// Claude Code as the station talks to it. It tells this test over a pipe what it does, starts a child that lives until it
// is ended, and answers a prompt once it is told `go`.
const AGENT = String.raw`
using System; using System.Diagnostics; using System.IO; using System.IO.Pipes; using System.Text; using System.Threading; using System.Collections.Concurrent;
class Agent {
  static string marks(string l) {
    string o = ""; foreach (string m in new string[] { "first", "second", "last" }) for (int i = l.IndexOf("fixture-" + m); i >= 0; i = l.IndexOf("fixture-" + m, i + 1)) o += (o == "" ? "" : ",") + m;
    return o == "" ? "station" : o;
  }
  static int Main(string[] a) {
    if (Array.IndexOf(a, "--version") >= 0) { Console.WriteLine("2.1.0 (Claude Code)"); return 0; }
    // (asked about its sign-in and the like: no agent, and it knows of none)
    if (Array.IndexOf(a, "-p") < 0 && Array.IndexOf(a, "--child") < 0 && Array.IndexOf(a, "--left") < 0) return 0;
    string name = Environment.GetEnvironmentVariable("FIXTURE_PIPE"), pid = Process.GetCurrentProcess().Id.ToString();
    UTF8Encoding utf8 = new UTF8Encoding(false);
    NamedPipeClientStream pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
    pipe.Connect();
    StreamReader told = new StreamReader(pipe, utf8);
    Action<string> tell = delegate(string s) { byte[] b = utf8.GetBytes(s + "\n"); pipe.Write(b, 0, b.Length); pipe.Flush(); };
    if (Array.IndexOf(a, "--child") >= 0) { tell("child " + pid); told.ReadLine(); return 0; }
    Mutex mine = new Mutex(false, name); bool alone;
    try { alone = mine.WaitOne(0); } catch (AbandonedMutexException) { alone = true; }
    tell("agent " + pid + (alone ? " alone" : " second"));
    ProcessStartInfo child = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "--child");
    // (pipes of its own: one that shares its parent's stdin waits, as it starts, for the parent's read of it to end)
    child.UseShellExecute = false; child.RedirectStandardInput = child.RedirectStandardOutput = child.RedirectStandardError = true;
    Process started = Process.Start(child);
    if (Array.IndexOf(a, "--left") >= 0) { told.ReadLine(); return 0; }
    int i = Array.IndexOf(a, "--session-id"); if (i < 0) i = Array.IndexOf(a, "--resume");
    string sid = i >= 0 ? a[i + 1] : "none"; int n = 0; bool quiet = name.IndexOf("-again-") >= 0;
    Stream stdout = Console.OpenStandardOutput();
    Action<string> say = delegate(string s) { byte[] b = utf8.GetBytes(s + "\n"); stdout.Write(b, 0, b.Length); stdout.Flush(); };
    StreamReader stdin = new StreamReader(Console.OpenStandardInput(), utf8);
    BlockingCollection<string> lines = new BlockingCollection<string>(); object one = new object();
    // (what it was given is told as it comes, whatever it is at)
    Thread reads = new Thread(delegate() { string l; while ((l = stdin.ReadLine()) != null) { if (l.IndexOf("\"type\":\"user\"") < 0) continue; lock (one) tell("got " + pid + " " + marks(l)); lines.Add(l); } lines.CompleteAdding(); });
    reads.IsBackground = true; reads.Start();
    foreach (string line in lines.GetConsumingEnumerable()) {
      n++; bool still = quiet && n == 1;
      if (!still) {
      say("{\"type\":\"system\",\"subtype\":\"status\",\"status\":\"requesting\",\"session_id\":\"" + sid + "\"}");
      say("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"" + sid + "\",\"model\":\"default\",\"tools\":[],\"mcp_servers\":[]}");
      say("{\"type\":\"assistant\",\"message\":{\"id\":\"m" + pid + "-" + n + "\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"working\"}]},\"session_id\":\"" + sid + "\"}");
      }
      lock (one) tell("prompt " + pid + " " + marks(line));
      if (told.ReadLine() == null) return 1;
      if (still) {
      say("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"" + sid + "\",\"model\":\"default\",\"tools\":[],\"mcp_servers\":[]}");
      say("{\"type\":\"assistant\",\"message\":{\"id\":\"m" + pid + "-" + n + "\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"working\"}]},\"session_id\":\"" + sid + "\"}");
      }
      say("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"duration_ms\":1,\"num_turns\":1,\"session_id\":\"" + sid + "\",\"result\":\"done\"}");
    }
    GC.KeepAlive(mine); GC.KeepAlive(started);
    return 0;
  }
}`;

const root = await mkdtemp(join(tmpdir(), "host-turns-"));
const bin = join(root, "bin");
await mkdir(bin);
program(bin, "claude", AGENT);

/** The agents' end of their pipe: who runs, what each was asked, and whether two ever did at once. */
async function agents(name) {
  const running = new Map();
  const prompts = [];
  const second = [];
  const got = [];
  const at = {};
  let go = false;
  let waiting = [];
  const told = () => { waiting = waiting.filter((w) => { const got = w.look(); if (got) w.found(got); return !got; }); };
  const server = createServer((socket) => {
    let mine;
    socket.on("error", () => {});
    socket.on("close", () => { if (mine) { running.delete(mine.pid); mine.over(); told(); } });
    createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
      const [kind, pid, what] = line.split(" ");
      if (kind === "prompt") {
        prompts.push({ pid: Number(pid), what });
        if (go) socket.write("go\n");
        told();
        return;
      }
      if (kind === "got") { got.push(what); if (at.onGot) at.onGot(what); return; }
      let over;
      const ended = new Promise((resolve) => { over = resolve; });
      mine = { kind, pid: Number(pid), ended, over, go: () => socket.write("go\n") };
      running.set(mine.pid, mine);
      if (kind === "agent" && what !== "alone") second.push(mine.pid);
      told();
    });
  });
  server.listen(`\\\\.\\pipe\\${name}`);
  await once(server, "listening");
  const of = (kind) => [...running.values()].filter((p) => p.kind === kind);
  return {
    prompts, second, got, at,
    agents: () => of("agent"),
    all: () => [...running.values()],
    /** What `look` gives, once an agent has said or ended what makes it give something. */
    when: (look) => new Promise((found) => { waiting.push({ look, found }); told(); }),
    /** Lets the turn under way end, and every one after it. */
    go() { go = true; for (const p of of("agent")) p.go(); },
    async close() {
      for (const p of running.values()) spawnSync("taskkill", ["/PID", String(p.pid), "/F"]);
      server.close();
    },
  };
}

const kill = (pid, late) => end(runner, [pid], late);
let port = Number(process.env.PORT0);
/** A station's directory, and what works on it. */
async function place(name) {
  const data = join(root, name);
  await mkdir(join(data, "homes", "cc"), { recursive: true });
  await writeFile(join(data, "BUILD"), "");
  await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", profiles: [{
    id: "cc", name: "cc", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"],
  }] }));
  const pipe = `stillfail-turns-${process.pid}-${name}`;
  const fixture = await agents(pipe);
  const stations = launcher(binary);
  const ports = [port++, port++];
  // (under the name it has: given two that differ in case, Node keeps one)
  const path = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
  const env = { [path]: `${bin};${process.env.PATH}`, FIXTURE_PIPE: pipe, STILLFAIL_RUNNER: runner, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1" };
  const rows = (sql, ...args) => { const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 }); try { return db.prepare(sql).all(...args); } finally { db.close(); } };
  let thread;
  const at = {
    name, data, fixture,
    /** Another station, up to its channel. */
    start: async () => at.up = await stations.start(data, ports, env),
    /** The last one stopped, once what it was starting is up and in its file, or over: killed, it may leave that half made. */
    async stop() {
      at.up.send({ op: "stop" });
      assert.deepEqual(await at.up.ended, [0, null]);
    },
    /** Its agents' door, once it serves. */
    async door(station) {
      for (;;) { const said = await station.next("serving"); if (said.serving === "mcp") return `http://127.0.0.1:${said.port}/admin-api`; }
    },
    async ask(door, path, body) {
      const answer = await fetch(door + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      const text = await answer.text();
      assert.ok(answer.ok, `POST ${path}: ${answer.status} ${text}`);
      return text ? JSON.parse(text) : null;
    },
    /** What `look` gives, once the station says something that makes it give something. */
    async told(door, look) {
      const stream = await fetch(`${door}/events`);
      assert.ok(stream.ok, `GET /events: ${stream.status}`);
      return async () => {
        let got = look();
        const said = stream.body[Symbol.asyncIterator]();
        while (!got && !(await said.next()).done) got = look();
        await said.return();
        return got;
      };
    },
    say: (door, text) => at.ask(door, `/threads/${thread}/messages`, { text }),
    turns: () => existsSync(join(data, "stillfail.db")) ? rows("SELECT id, kind, started_at, ended_at, outcome, detail FROM turns ORDER BY started_at") : [],
    async runner() {
      const dir = join(data, "run", "runners");
      const file = (await readdir(dir)).find((f) => f.startsWith("claude-") && f.endsWith(".json"));
      return { file: join(dir, file), ...JSON.parse(await readFile(join(dir, file), "utf8")) };
    },
    /** Up to its first turn under way. */
    async open(text) {
      const door = at.doorNow = await at.door(at.first);
      const made = await at.ask(door, "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5" });
      thread = made.thread.thread?.id ?? made.thread.id;
      // (a chat of this machine's own person: the station is in no workspace, whose chats it would not run)
      rows("UPDATE sessions SET ws = ?", "0".repeat(26));
      await at.say(door, text);
    },
    async begin() {
      at.first = await at.start();
      await at.open("fixture-first");
      await fixture.when(() => fixture.prompts.length > 0 && fixture.all().length === 2);
      at.agent = fixture.agents()[0].pid;
    },
    /** Ends what is left: the station, then its runner, which waits for the next one and works in the directory. */
    async close() {
      await stations.close();
      const left = await at.runner().catch(() => null);
      if (left) await within((late) => kill(left.runner, late));
      await fixture.close();
    },
  };
  return at;
}


const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (list, m) => list.flatMap((x) => (x.what ?? x).split(",")).filter((x) => x === m).length;
/** The next station up and serving; one that ends as it opens is started again, as the launcher does. */
async function next(at, notes) {
  for (let k = 0; ; k++) try { const s = await at.start(); const serving = at.door(s).catch(() => null); const door = await Promise.race([serving, s.ended.then(() => null)]); if (door) return door; throw new Error("ended before it served"); }
  catch (e) { notes.push(e.message); if (k === 3) throw e; }
}
async function settled(at, late, want) {
  for (;;) { late.throwIfAborted(); const t = at.turns(); if (t.length && t.every((x) => x.ended_at) && want()) return; await pause(60); }
}
const cases = {
  // killed as the message that begins the turn has just come to the agent
  async opening(at) {
    at.first = await at.start();
    const dead = new Promise((r) => { at.fixture.at.onGot = (w) => { if (w.includes("first")) { at.first.child.kill("SIGKILL"); at.fixture.at.onGot = null; r(); } }; });
    await at.open("fixture-first").catch(() => {});
    await dead; await at.first.ended;
  },
  // the same, and the station that takes over is updated at once: its agent says nothing till the third station has it
  async again(at, notes) {
    await cases.opening(at);
    await next(at, notes);
    const second = at.up, third = await at.start();
    await third.next("taking");
    second.send({ op: "handover" });
    third.send({ op: "carried", carried: (await second.next("carry")).carry });
    await second.ended;
    return at.door(third);
  },
  // killed as a message sent while the turn is under way has just come to it
  async during(at) {
    await at.begin();
    await pause(700);
    const dead = new Promise((r) => { at.fixture.at.onGot = (w) => { if (w.includes("second")) { at.first.child.kill("SIGKILL"); at.fixture.at.onGot = null; r(); } }; });
    await at.say(at.doorNow, "fixture-second").catch(() => {});
    await dead; await at.first.ended;
  },
};
let n = 0;
for (let k = 1; k <= Number(rounds); k++) for (const [name, run] of Object.entries(cases).filter(([k]) => k !== "again")) {
  port = Number(process.env.PORT0);
  const at = await place(`${name}-${k}`); const notes = []; let how = "", took = -1;
  const from = performance.now();
  try {
    await within(async (late) => {
      const door = await run(at, notes) ?? await next(at, notes);
      at.fixture.go();
      const went = performance.now();
      await settled(at, late, () => true);
      took = performance.now() - went;
      await at.say(door, "fixture-last");
      await settled(at, late, () => count(at.fixture.prompts, "last") > 0);
      await pause(400);
      await settled(at, late, () => true);
    }, 90000);
    const of = name === "during" ? "second" : "first"; const others = name === "during" ? ["first"] : [];
    const c = count(at.fixture.got, of);
    how = c === 1 ? "once" : c > 1 ? "TWICE" : "LOST";
    for (const o of others) if (count(at.fixture.got, o) !== 1) how += ` ${o}:${count(at.fixture.got, o)}`;
    if (count(at.fixture.got, "last") !== 1) how += ` last:${count(at.fixture.got, "last")}`;
    if (at.fixture.second.length) how += " two-agents";
    if (took > 10000) how += " STALL";
    if (how !== "once") try { const db = new DatabaseSync(join(at.data, "stillfail.db")); for (const q of ["SELECT thread,n,at,delivered_at FROM deliveries", "SELECT * FROM written_steers"]) try { console.log("ZZDB " + JSON.stringify(db.prepare(q).all())); } catch (e) { console.log("ZZDB " + e.message); } db.close(); } catch {}
    if (at.turns().some((t) => t.outcome !== "completed")) how += " cut";
  } catch (e) { how = `BROKEN ${e.message.split("\n")[0].slice(0, 160)}`; }
  console.log(`zzround ${name} ${how}`); console.log(`zztook ${name} ${Math.round(took)}`);
  if (how !== "once" || notes.length) console.log(`  round ${k} ${Math.round(performance.now() - from)} ms got ${JSON.stringify(at.fixture.got)} prompts ${JSON.stringify(at.fixture.prompts)} notes ${JSON.stringify(notes)} turns ${JSON.stringify(at.turns())}`);
  await at.close().catch((e) => console.log(`  close: ${e.message}`));
  await rm(at.data, { recursive: true, force: true }).catch(() => {});
}
await rm(root, { recursive: true, force: true }).catch(() => {});
process.exit(0);
