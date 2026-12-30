// The tasks two stations give each other (station_task, station_file) end to end against the local still.fail
// (scripts/e2e-local.sh run, after up; scripts/side.sh tasks). alice's device A is still.fail's Pion core (e2e/device.ts).
// The two stations are real, each under its launcher: `den`, the test station, and `box`, enrolled beside it. Who asks is
// a chat on each, whose agent calls the station's own tools (e2e/fake/claude.mjs `calls:`):
//   1 a directory and a file taken to box and worked on there: what was made comes back, and the chat is told; again, on
//     the mirror kept there, which is listed and cleaned;
//   2 a task that fails: its code and its log's end;
//   3 one stopped by its agent, one by alice in the app: what they ran has ended, and her app, open all along, shows them
//     come and go;
//   4 small tasks one at a time, the one that waits told so, an ordinary one beside them;
//   5 the screen one task's at a time, held by a whole task or by one command of it (`stillfail-job screen`);
//   6 a task's own words (`stillfail-job notify`) told while it runs;
//   7 box handed over to its next process, as an update does, with one task running and one waiting: the one goes on,
//     then the other starts;
//   8 box losing power with one running and one waiting: the one is told lost, the other runs once box is back;
//   9 den losing power while its task runs at box, and ends: told once den is back;
//  10 each giving the other tasks at once;
//  11 the chat archived: what it runs at box ends, its directory there goes.
// Every end is told once. Each check says PASS or FAIL; it stops at the first that failed (each needs the one before).
// E2E_SF_SRC, E2E_ORIGIN, E2E_PEER_DATA, E2E_WORK, E2E_STATION as rigs.ts; E2E_TASKS_SAY=1 says every answer.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Device, dir, fail, failures, type J, log, must, stationDo, whenChanged, within } from "./device.ts";

const a = new Device("A", "alice");
/// A station of the run: as scripts/e2e-local.sh names it, its directory, its id and address, and its chat (its session
/// as the station has it, and where its agent runs).
type Side = { name: string; shell: string; at: string; id: string; station: string; session: string; cwd: string };
const side = (name: string, shell: string, at: string): Side => ({ name, shell, at, id: "", station: "", session: "", cwd: "" });
const den = side("den", "station", process.env.E2E_STATION!);
const box = side("box", "second", `${process.env.E2E_STATION}-b`);
const run = `${process.env.E2E_WORK}/run`;
// What the tasks write, outside both stations' directories.
const out = `${dir}/tasks`;
const file = (name: string) => join(out, name);
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const brief = (v: unknown) => JSON.stringify(v)?.slice(0, 900);
const assert = (ok: unknown, what: () => string) => {
  if (!ok) throw new Error(what());
};
/// File `name` of `out` once `ok` holds of it.
const wrote = (name: string, ok: (text: string) => unknown = (t) => t !== "", ms = 60_000) =>
  whenChanged([out], () => ok(read(file(name))) && [read(file(name))], ms, () => `${name} is ${brief(read(file(name)))}`, 500).then(([t]) => t!);

/// A task's command waits here until `letGo`: the reading end of a pipe of that name.
const hold = (name: string) => {
  spawnSync("mkfifo", [file(name)]);
  return `read _ < ${file(name)}`;
};
const letGo = (name: string) => {
  const said = spawnSync("sh", ["-c", 'echo go > "$1"', "sh", file(name)], { timeout: 20_000 });
  assert(said.status === 0, () => `nothing waits at ${name}`);
};

let asked = 0;
/// Chat `by`'s agent calls these tools, one after another: what each answered, read as JSON where it is.
async function calls(by: Side, ...list: [tool: string, args: J][]): Promise<J[]> {
  const n = ++asked;
  await a.call("chat.send", { station: by.station, session: by.session, text: `calls:${n}|${JSON.stringify(list)}` });
  const said = await a.until({ topic: "chat", station: by.station, session: by.session }, (v) => (v?.messages ?? []).map((m: J) => String(m.text ?? "")).find((t: string) => t.startsWith(`calls ${n}: `)), 120_000);
  const answers = JSON.parse(said.slice(`calls ${n}: `.length)) as string[];
  if (process.env.E2E_TASKS_SAY) answers.forEach((t, i) => log(`  ${by.name}: ${list[i]![0]} ${list[i]![1].action ?? list[i]![1].direction} ${list[i]![1].key ?? ""} -> ${t.slice(0, 2000)}`));
  return answers.map((t) => {
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  });
}
const task = (at: Side, action: string, key: string, more: J = {}): [string, J] => ["station_task", { station: at.id, action, key, ...more }];
const start = (at: Side, key: string, command: string, more: J = {}) => task(at, "run", key, { name: key, command, ...more });

/// What the chats' agents were told of task `key`, each time the task as it stood (the stand-in agent notes every message
/// it is handed, both stations' in one file).
const turns = join(den.at, "fake-claude.jsonl.turns");
const told = (key: string): J[] =>
  read(turns).split("\n").filter((l) => l.includes(`Remote task ${key} on `)).flatMap((l) => [...String(JSON.parse(l).text).matchAll(/^Remote task (\S+) on \S+: (\{.*\})$/gm)])
    .filter(([, k]) => k === key).map(([, , said]) => JSON.parse(said!));
const over = (t: J) => t.job?.state !== undefined && t.job.state !== "running";
/// Task `key` as its chat was told it ended.
const ended = (key: string, ms = 90_000): Promise<J> => whenChanged([den.at], () => told(key).find(over), ms, () => `the end of ${key} was not told: ${brief(told(key))}`, 500);
const endedWith = async (key: string, state: string, code: number | null, ms?: number): Promise<J> => {
  const t = await ended(key, ms);
  assert(t.job.state === state && t.job.exitCode === code, () => `${key} ended ${t.job.state} ${t.job.exitCode}, not ${state} ${code}: ${brief(t)}`);
  return t;
};
/// The code of a task told to stop: SIGTERM's.
const TERMED = 128 + 15;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = (pid: number, what: string) => whenChanged([out], () => !alive(pid), 30_000, () => `${what} (${pid}) still runs`, 100);

/// Station `s` handed to its next process, as an update does: SIGUSR2 to its launcher (by its own arguments: the harness's
/// waitfor carries them too, after its own), until its log says who has taken over.
async function handOver(s: Side): Promise<void> {
  const said = join(run, `${s.shell}.log`);
  const from = statSync(said).size;
  const ps = spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim());
  const launcher = ps.find((l) => /^\d+ \S+\/stillfail-station run /.test(l) && l.includes(` --app ${s.at}/app `));
  assert(launcher, () => `${s.name}'s launcher is not among ${ps.filter((l) => l.includes(s.at)).join(" | ")}`);
  process.kill(Number(launcher!.split(" ")[0]), "SIGUSR2");
  const since = () => readFileSync(said).subarray(from).toString("utf8");
  await whenChanged([run], () => /(?:Node|Pion) [0-9]+ has taken over/.test(since()), 90_000, () => `${s.name} was not handed over: ${since().slice(-600)}`, 200);
}
const online = (s: Side) => a.until({ topic: "stations", scope: s.station.split("/")[0] }, (v) => (v ?? []).find((x: J) => x.id === s.id && x.online), 120_000);

try {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  await must("0 box is enrolled beside den, with a login of its own; a chat on each", async () => {
    const { workspace, station } = await a.signIn();
    den.station = station;
    den.id = station.split("/")[1]!;
    await a.stationState(workspace, (s) => s.state === "online", 120_000);
    const made = await a.call("workspace.enroll", { account: a.sub, workspace, name: "box" });
    const enroll = join(dir, "enroll.log");
    writeFileSync(enroll, `ANSWER workspace.enroll ok ${JSON.stringify(made)}\n`);
    stationDo("second-station", enroll);
    box.id = (await a.until({ topic: "workspace", workspace }, (v) => (v?.stations ?? []).find((s: J) => s.id !== den.id), 60_000)).id;
    box.station = `${workspace}/${box.id}`;
    // (its login, as `up` gives den's: written while it is stopped)
    stationDo("second-stop");
    const config = join(box.at, "data/config.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), profiles: [{ id: "cc-box", runtime: "claude", home: "homes/cc-box", models: ["claude-sonnet-5-5"] }] }));
    mkdirSync(join(box.at, "data/homes/cc-box"), { recursive: true });
    writeFileSync(join(box.at, "data/homes/cc-box/.credentials.json"), "{}");
    stationDo("second-again");
    for (const s of [den, box]) {
      await online(s);
      const { key: made } = await a.call("chat.create", { station: s.station, runtime: "claude" });
      await a.call("chat.send", { station: s.station, session: made, text: "drill-note:1" });
      const chat = await a.until({ topic: "chat", station: s.station, session: made }, (v) => {
        const said = (v?.messages ?? []).map((m: J) => String(m.text ?? "")).find((t: string) => t.startsWith("drill-noted 1 cwd="));
        return said && typeof v.key === "string" && v.key !== made && { key: v.key, said };
      }, 120_000);
      s.session = chat.key;
      s.cwd = chat.said.slice("drill-noted 1 cwd=".length);
      log(`  ${s.name} ${s.id.slice(0, 12)}: its chat's agent runs in ${s.cwd}`);
    }
  });

  let room = "";
  await must("1 a directory and a file taken to box and worked on: what was made comes back; again on the mirror kept, which is cleaned", async () => {
    const dir = join(den.cwd, "work");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.txt"), "alpha\n");
    writeFileSync(join(dir, "b.txt"), "bravo\n");
    writeFileSync(join(den.cwd, "in.txt"), "uploaded\n");
    const command = 'mkdir -p made && cat src/a.txt b.txt "$(find .. ../.. -maxdepth 1 -name in.txt | head -n 1)" > made/out.txt && echo bravo-there > b.txt && echo built';
    const [prepared, uploaded, started] = await calls(den,
      task(box, "prepare", "build", { name: "build", command, dir, back: ["made/out.txt"] }),
      ["station_file", { station: box.id, key: "build", direction: "upload", path: "in.txt", local: join(den.cwd, "in.txt") }],
      task(box, "start", "build"));
    assert(prepared.prepared === true && started.key === "build", () => `prepared ${brief(prepared)}, uploaded ${brief(uploaded)}, started ${brief(started)}`);
    const first = await endedWith("build", "exited", 0);
    const back = join(den.cwd, "station-back/build");
    assert(read(join(back, "made/out.txt")) === "alpha\nbravo\nuploaded\n", () => `came back: ${brief(read(join(back, "made/out.txt")))} of ${brief(first)}`);
    assert(read(join(back, "changes.patch")).includes("+bravo-there"), () => `the changed file's patch: ${brief(read(join(back, "changes.patch")))} of ${brief(first)}`);
    writeFileSync(join(dir, "src/a.txt"), "alpha-2\n");
    writeFileSync(join(dir, "b.txt"), "bravo-there\n");
    await calls(den, start(box, "build-2", command, { dir, back: ["made/out.txt"] }));
    await endedWith("build-2", "exited", 0);
    const again = read(join(den.cwd, "station-back/build-2/made/out.txt"));
    assert(again === "alpha-2\nbravo-there\nuploaded\n", () => `came back the second time: ${brief(again)}`);
    const [got, logged, listed, mirrors] = await calls(den, task(box, "get", "build-2"), task(box, "log", "build-2", { lines: 5 }), task(box, "list", ""), task(box, "mirrors", ""));
    assert(got.job.state === "exited" && got.log.includes("built") && logged.log.includes("built"), () => `get ${brief(got)}, log ${brief(logged)}`);
    for (const key of ["build", "build-2"]) assert(JSON.stringify(listed).includes(`"${key}"`), () => `listed: ${brief(listed)}`);
    assert(mirrors.mirrors?.length === 1, () => `mirrors: ${brief(mirrors)}`);
    room = dirname(first.job.cwd);
    const mirror = mirrors.mirrors[0].name;
    for (let pending = true, n = 0; pending; n++) {
      assert(n < 50, () => `the mirror was not let go in ${n} asks`);
      [{ pending }] = await calls(den, task(box, "clean", "", { mirror }));
    }
    const [left] = await calls(den, task(box, "mirrors", ""));
    assert(left.mirrors?.length === 0, () => `left: ${brief(left)}`);
  });

  await must("2 a task that fails: its code and its log's end", async () => {
    await calls(den, start(box, "fails", "echo about to fail; exit 7"));
    const t = await endedWith("fails", "exited", 7);
    assert(t.log.includes("about to fail"), () => `its log: ${brief(t)}`);
  });

  await must("3 one stopped by its agent, one by alice in the app, which shows them come and go: what they ran has ended", async () => {
    // (asked for before what they wait for: what her app shows later comes of what box tells it, not of a new look)
    const shows = (topic: J, ok: (v: J) => boolean) => {
      const shown = a.until(topic, (v) => ok(v) && [v], 60_000);
      shown.catch(() => {});
      return shown;
    };
    const chat = { topic: "chatJobs", station: den.station, session: den.session };
    const atBox = (v: J) => (v?.jobs ?? []).filter((j: J) => j.station === box.station && j.state === "running").map((j: J) => j.name).sort().join();
    const come = shows(chat, (v) => atBox(v) === "by-alice,stopped");
    await calls(den, start(box, "stopped", `sh -c 'echo $$ > ${file("stopped.pid")}; exec sleep 600'`), start(box, "by-alice", `sh -c 'echo $$ > ${file("by-alice.pid")}; exec sleep 600'`));
    const pids = [Number(await wrote("stopped.pid")), Number(await wrote("by-alice.pid"))];
    await come;
    const ids = (await calls(den, task(box, "get", "stopped"), task(box, "get", "by-alice"))).map((t) => t.job.id as string);
    await Promise.all(ids.map((id) => shows({ topic: "job", station: box.station, id }, (v) => v?.state === "running")));
    const ends = [...ids.map((id) => shows({ topic: "job", station: box.station, id }, (v) => v?.state === "stopped")), shows(chat, (v) => atBox(v) === "")];
    await calls(den, task(box, "stop", "stopped"));
    await gone(pids[0]!, "the stopped task");
    await endedWith("stopped", "stopped", TERMED);
    assert(alive(pids[1]!), () => "the other task ended with it");
    await a.call("job.stop", { station: box.station, id: ids[1] });
    await gone(pids[1]!, "the task alice stopped");
    await endedWith("by-alice", "stopped", TERMED);
    await Promise.all(ends);
  });

  await must("4 small tasks one at a time, the one that waits told so, an ordinary one beside them", async () => {
    const [, second, ordinary] = await calls(den,
      start(box, "small-1", `echo on > ${file("small-1")}; ${hold("small-1.gate")}`, { small: true }),
      start(box, "small-2", `echo on > ${file("small-2")}`, { small: true }),
      start(box, "beside", `echo on > ${file("beside")}`));
    assert(second.job.queued === true && second.queue.why === "small" && second.queue.place === 1, () => `the second: ${brief(second)}`);
    assert(!ordinary.job.queued, () => `the ordinary one: ${brief(ordinary)}`);
    await endedWith("beside", "exited", 0);
    await wrote("small-1");
    assert(!existsSync(file("small-2")), () => "the second small task ran beside the first");
    letGo("small-1.gate");
    await endedWith("small-1", "exited", 0);
    await endedWith("small-2", "exited", 0);
  });

  await must("5 the screen one task's at a time, a whole task's or one command's, and who waits told who has it", async () => {
    const has = (who: string, more = "") => `echo ${who} has it >> ${file("screen")}; ${more}echo ${who} gives it >> ${file("screen")}`;
    const [, second, third] = await calls(den,
      start(box, "screen-1", has("one", `${hold("screen.gate")}; `), { screen: true }),
      start(box, "screen-2", has("two"), { screen: true }),
      start(box, "screen-3", `echo before; stillfail-job screen sh -c '${has("three")}'; echo after`));
    assert(second.job.queued === true && second.queue.why === "screen" && String(second.queue.holder).startsWith("screen-1 ("), () => `the second: ${brief(second)}`);
    await wrote("screen", (t) => t === "one has it\n");
    // (a task holds no screen while a command of it waits for one: it says who has it)
    const says = join(box.at, `data/jobs/logs/${third.job.id}.log`);
    const waits = await whenChanged([dirname(says)], () => read(says).includes("screen-1") && read(says), 30_000, () => `the third says ${brief(read(says))}`, 500);
    assert(waits.startsWith("before\n") && !waits.includes("after"), () => `the third says ${brief(waits)}`);
    letGo("screen.gate");
    for (const key of ["screen-1", "screen-2", "screen-3"]) await endedWith(key, "exited", 0);
    const order = read(file("screen")).trim().split("\n");
    assert(order.length === 6 && order.every((l, i) => (i % 2 === 0 ? l.endsWith("has it") : l === order[i - 1]!.replace("has", "gives"))), () => `the screen: ${order.join(", ")}`);
    log(`  ${order.join(", ")}`);
  });

  await must("6 a task's own words told while it runs", async () => {
    await calls(den, start(box, "speaks", `stillfail-job notify half of it is done; ${hold("speaks.gate")}`));
    const t = await whenChanged([den.at], () => told("speaks")[0], 60_000, () => "its words were not told", 500);
    assert(t.job.state === "running" && t.notices?.length === 1 && t.notices[0].text === "half of it is done", () => `told: ${brief(t)}`);
    letGo("speaks.gate");
    await endedWith("speaks", "exited", 0);
  });

  await must("7 box handed over to its next process: the task that runs goes on, the one that waits starts after it", async () => {
    await calls(den,
      start(box, "goes-on", `echo $$ > ${file("goes-on.pid")}; ${hold("goes-on.gate")}; echo went on`, { screen: true }),
      start(box, "starts-after", `echo on > ${file("starts-after")}`, { screen: true }));
    const pid = Number(await wrote("goes-on.pid"));
    await handOver(box);
    const [one, two] = await calls(den, task(box, "get", "goes-on"), task(box, "get", "starts-after"));
    assert(alive(pid) && one.job.state === "running" && !one.job.queued, () => `the one that ran: ${brief(one)}`);
    assert(two.job.queued === true && two.queue.why === "screen", () => `the one that waited: ${brief(two)}`);
    letGo("goes-on.gate");
    assert((await endedWith("goes-on", "exited", 0)).log.includes("went on"), () => "its log ends before the handover");
    await endedWith("starts-after", "exited", 0);
  });

  await must("8 box losing power: the task that ran is told lost, the one that waited runs once box is back", async () => {
    await calls(den,
      start(box, "lost", `echo $$ > ${file("lost.pid")}; ${hold("lost.gate")}`, { screen: true }),
      start(box, "waited", `echo on > ${file("waited")}`, { screen: true }));
    await wrote("lost.pid");
    stationDo("crash", "second");
    stationDo("again", "second");
    await endedWith("lost", "failed", null, 120_000);
    await endedWith("waited", "exited", 0, 120_000);
  });

  await must("9 den losing power while its task runs at box, and ends: told once den is back", async () => {
    await calls(den, start(box, "outlives", `echo on > ${file("outlives")}; ${hold("outlives.gate")}; echo over > ${file("outlives")}`));
    await wrote("outlives");
    stationDo("crash", "station");
    letGo("outlives.gate");
    await wrote("outlives", (t) => t === "over\n");
    assert(told("outlives").length === 0, () => "told while den was down");
    stationDo("again", "station");
    await endedWith("outlives", "exited", 0, 120_000);
    await online(den);
  });

  await must("10 each gives the other tasks at once", async () => {
    const six = [1, 2, 3, 4, 5, 6];
    const some = (at: Side, by: string) => six.map((i) => start(at, `${by}-${i}`, `sleep 0.${i}; echo ${by}-${i} >> ${file("both")}; exit ${i % 3}`));
    await Promise.all([calls(den, ...some(box, "to-box")), calls(box, ...some(den, "to-den"))]);
    for (const by of ["to-box", "to-den"]) for (const i of six) await endedWith(`${by}-${i}`, "exited", i % 3);
    assert(read(file("both")).trim().split("\n").length === 12, () => `ran: ${read(file("both"))}`);
  });

  await must("11 the chat archived: what it runs at box ends, its directory there goes", async () => {
    await calls(den, start(box, "left", `sh -c 'echo $$ > ${file("left.pid")}; exec sleep 600'`));
    const pid = Number(await wrote("left.pid"));
    assert(existsSync(room), () => `no ${room}`);
    const thread = await a.until({ topic: "chat", station: den.station, session: den.session }, (v) => typeof v?.thread?.id === "number" && (v.thread.id as number));
    await a.call("chat.archive", { station: den.station, session: den.session, thread, archived: true });
    await gone(pid, "the archived chat's task");
    await whenChanged([dirname(room)], () => !existsSync(room), 60_000, () => `${room} is still there`, 500);
  });

  await must("every end was told once", async () => {
    const keys = new Set([...read(turns).matchAll(/Remote task (\S+) on /g)].map(([, k]) => k!));
    const twice = [...keys].map((k) => [k, told(k).filter(over).length] as const).filter(([, n]) => n !== 1);
    assert(keys.size >= 27 && twice.length === 0, () => `of ${keys.size} tasks: ${twice.map(([k, n]) => `${k} ${n} times`).join(", ")}`);
    log(`  ${keys.size} tasks`);
  });
} catch (e) {
  fail("the run", e);
}
try {
  stationDo("second-down");
} catch (e) {
  log(`  box's end: ${String(e).slice(0, 200)}`);
}
log(failures() === 0 ? "ALL PASSED" : `${failures()} FAILED`);
await within(a.close(), 5000);
process.exit(failures() === 0 ? 0 : 1);
