// A station's repository, settings and a chat's job moved to another and back over real iroh, both under the real
// launcher (cross-engine-harness.ts; station/test/chat-handover-moves.test.ts "a linked worktree with commits no remote
// has…" and "settings and secrets each moved, then back…"): what the other is asked of them (`move.repo.have`,
// `.make`, `.made`, `.bundle`, `.drop`; `move.setting.values`, `.put`, `.back`; `move.job.start`, `.stop`) answered, the clone
// made there with the commits no remote has, the setting there taking only what it lacked, and back as they were.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Station, Twins, addon, closers, controlPlane, fresh, mcp, script, skip, turn, until } from "./cross-engine-harness.ts";

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] }).trim();

const configOf = (s: Station) => JSON.parse(readFileSync(join(s.data, "config.json"), "utf8"));
const setConfig = (s: Station, more: Record<string, unknown>) => writeFileSync(join(s.data, "config.json"), JSON.stringify({ ...configOf(s), ...more }));

const state = (p: any, module: string, id: string) => p?.modules?.find((m: any) => m.id === module)?.items?.find((x: any) => x.id === id)?.state;

async function startItems(twins: Twins) {
  twins.plane = await controlPlane();
  twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  closers.push(() => void twins.client.close().catch(() => undefined));
  twins.scripts = fresh("scripts-items");
  writeFileSync(join(twins.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Items chat", kind: "all_done", done: "named the chat" })]]));
  twins.stations = [await twins.station("pion", { name: "one", peer: true, later: true }), await twins.station("pion", { name: "two", peer: true, later: true })];
  const [one, two] = twins.stations as [Station, Station];
  setConfig(one, { agentEnv: { FOO: "from one", BAR: "only one has it" } });
  setConfig(two, { agentEnv: { FOO: "two's" } });
  // (each station's git, as a station's machine has it: its stations run on the fake's bin alone)
  const gitAt = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"].find((g) => existsSync(g))!;
  for (const s of twins.stations) if (!existsSync(join(s.bin, "git"))) symlinkSync(gitAt, join(s.bin, "git"));
  for (const s of twins.stations) await twins.launch(s);
  await twins.wirePeers(twins.stations);
  const page = async () => (await one.ask("GET", `/move?to=${two.id}`)).json;
  const settledPage = (label: string, ready: (p: any) => boolean) => {
    let last: any = null;
    return until(label, async () => {
      last = await page();
      return last?.moving === null && ready(last) ? last : null;
    }, () => `${JSON.stringify({ moving: last?.moving, last: last?.last })}\n${(one.said + "\n--- two ---\n" + two.said).split("\n").filter((l) => !l.includes("chats are live") && /move|repo|clone|git/i.test(l)).slice(-40).join("\n")}`, 60_000);
  };
  return { one, two, page, settledPage };
}

test("a station's repository, setting and a chat's job moved to another and back: the clone made there with what no remote has, the setting there taking only what it lacked, the job started in its chat's directory there and stopped by name, both as they were after", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  try {
    const { one, two, settledPage } = await startItems(twins);
    const settled = (module: string, id: string, want: string) =>
      settledPage(`${module} ${id} ${want}`, (p) => state(p, module, id) === want);

    // ── a setting: what two lacked of it taken, its own kept; back, two as it was ──
    await settled("settings", "setting:agentEnv", "here");
    const put = await one.ask("POST", "/move", { to: two.id, module: "settings", item: "setting:agentEnv" });
    assert.equal(put.status, 202, put.text);
    await settled("settings", "setting:agentEnv", "there");
    assert.deepEqual(configOf(two).agentEnv, { FOO: "two's", BAR: "only one has it" }, "what two lacked taken, its own kept");
    const putBack = await one.ask("POST", "/move/back", { from: two.id, module: "settings", item: "setting:agentEnv" });
    assert.equal(putBack.status, 202, putBack.text);
    await settled("settings", "setting:agentEnv", "here");
    assert.deepEqual(configOf(two).agentEnv, { FOO: "two's" }, "back: two as it was");

    // ── a repository a chat's worktree hangs on, with commits no remote has ──
    const said = await one.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(said.status, 200, said.text);
    const db = one.db();
    const ws = (db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(said.json.key) as { workspace: string }).workspace;
    db.close();
    const bare = join(fresh("remote"), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    mkdirSync(join(one.data, "repos"), { recursive: true });
    const clone = join(one.data, "repos", "proj");
    execFileSync("git", ["clone", "-q", bare, clone], { stdio: "ignore" });
    writeFileSync(join(clone, "a.txt"), "pushed\n");
    git(clone, "add", "-A");
    git(clone, "commit", "-q", "-m", "pushed");
    git(clone, "push", "-q", "origin", "HEAD:main");
    mkdirSync(ws, { recursive: true });
    git(clone, "worktree", "add", "-q", "-b", "feature", join(ws, "proj"));
    writeFileSync(join(ws, "proj", "a.txt"), "pushed\nnot pushed\n");
    git(join(ws, "proj"), "commit", "-q", "-am", "not pushed anywhere");
    const head = git(join(ws, "proj"), "rev-parse", "HEAD");
    const repo = `repo:${bare}`;
    await settled("repos", repo, "here");
    const moved = await one.ask("POST", "/move", { to: two.id, module: "repos", item: repo });
    assert.equal(moved.status, 202, moved.text);
    await settled("repos", repo, "there");
    const made = readdirSync(join(two.data, "repos")).filter((n) => !n.startsWith("."));
    assert.equal(made.length, 1, made.join(", "));
    const there = join(two.data, "repos", made[0]!);
    assert.equal(git(there, "rev-parse", "refs/heads/feature"), head, "the commit no remote had is there");
    for (const [k, v] of [["gc.auto", "0"], ["gc.autodetach", "false"], ["maintenance.auto", "false"], ["repack.writebitmaps", "false"]]) assert.equal(git(there, "config", "--local", "--get", k!), v);
    const back = await one.ask("POST", "/move/back", { from: two.id, module: "repos", item: repo });
    assert.equal(back.status, 202, back.text);
    await settled("repos", repo, "here");
    assert.deepEqual(readdirSync(join(two.data, "repos")).filter((n) => !n.startsWith(".")), [], "the clone made by the move removed");
    assert.ok(existsSync(join(ws, "proj", ".git")), "the worktree here as it was");

    // ── station_retire on one asking of the other (retire.ask, retire.room back): what it would move, where it
    // stands, retiring switched off ──
    const chat = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    const only = { scripts: twins.scripts, stations: [one] } as unknown as Twins;
    const [asked] = await turn(only, [chat], "retire-ask", [
      ["preview", mcp(1, "station_retire", { action: "preview", station: "two", to: "one" })],
      ["status", mcp(2, "station_retire", { action: "status", station: "two" })],
      ["start", mcp(3, "station_retire", { action: "start", station: "two", to: "one" })],
      ["post", mcp(4, "chat_post", { to: "$TO", text: "asked of its retirement", kind: "all_done", done: "asked station_retire for the other station's preview, status and start; the test reads each answer" })],
    ]);
    const textOf = (a: any) => JSON.stringify(a);
    assert.match(textOf(asked!.preview), /would move 0 chats/, textOf(asked!.preview));
    assert.doesNotMatch(textOf(asked!.preview), /isError\":true|no such retire request/, textOf(asked!.preview));
    assert.doesNotMatch(textOf(asked!.status), /isError\":true/, textOf(asked!.status));
    assert.match(textOf(asked!.start), /retiring a station is switched off for now/, textOf(asked!.start));

    // ── a job a chat had running (move/jobs.ts; station.ts `move.job.start`, `.stop`): moved after its chat, started
    // there in its chat's directory as it is there; back, stopped there by its name alone; one of that name and command
    // up there already left as it is ──
    const jc = await one.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(jc.status, 200, jc.text);
    const jm = { key: jc.json.key, thread: jc.json.thread?.id ?? jc.json.thread?.thread?.id };
    const roomOf = (s: Station) => {
      const d = s.db();
      try {
        return (d.prepare("SELECT workspace FROM sessions WHERE key = ?").get(jm.key) as { workspace: string } | undefined)?.workspace;
      } finally {
        d.close();
      }
    };
    const jobsOf = (s: Station, name?: string) => {
      const d = s.db();
      try {
        return d.prepare("SELECT id, name, command, cwd, state FROM jobs WHERE session_key = ? AND state = 'running' ORDER BY started_at").all(jm.key).filter((j: any) => name === undefined || j.name === name) as { id: string; name: string; command: string; cwd: string }[];
      } finally {
        d.close();
      }
    };
    // (a folder of its room with a file in it: a hand-over carries files, an empty folder none)
    mkdirSync(join(roomOf(one)!, "sub"), { recursive: true });
    writeFileSync(join(roomOf(one)!, "sub", "serve.txt"), "served\n");
    const svc = "sleep 117";
    await turn({ scripts: twins.scripts, stations: [one] } as unknown as Twins, [jm], "job-one", [["start", mcp(1, "job_start", { name: "svc", command: svc, cwd: "sub" })], ["post", mcp(2, "chat_post", { to: "$TO", text: "started", kind: "all_done", done: "started the svc job in sub; the test moves it" })]]);
    await until("one: the job up", () => jobsOf(one, "svc").length === 1, one.tail);
    await settled("chats", jm.key, "here");
    assert.equal((await one.ask("POST", "/move", { to: two.id, module: "chats", item: jm.key, withNeeds: true })).status, 202);
    await settled("chats", jm.key, "there");
    // (its jobs right after it: stopped here, started there)
    const job = `${jm.key}#svc`;
    await settled("jobs", job, "there");
    assert.equal(jobsOf(one, "svc").length, 0, "stopped here as its chat went");
    const roomThere = roomOf(two)!;
    assert.ok(roomThere.startsWith(two.data), roomThere);
    const up = await until("two: the job up there", () => (jobsOf(two, "svc").length === 1 ? jobsOf(two, "svc") : null), two.tail);
    assert.equal(up[0]!.command, svc);
    assert.equal(up[0]!.cwd, join(roomThere, "sub"), "in its chat's directory as it is there");
    // (back: every job of that name stopped there, another of the chat's left running)
    const onTwo = { scripts: twins.scripts, stations: [two] } as unknown as Twins;
    const threadThere = (() => {
      const d = two.db();
      try {
        return (d.prepare("SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1").get(jm.key) as { thread: number }).thread;
      } finally {
        d.close();
      }
    })();
    await turn(onTwo, [{ key: jm.key, thread: threadThere }], "job-two-other", [["start", mcp(1, "job_start", { name: "other", command: "sleep 118" })], ["post", mcp(2, "chat_post", { to: "$TO", text: "another", kind: "all_done", done: "started another job beside svc; the test checks it stays" })]]);
    await until("two: the other job up", () => jobsOf(two, "other").length === 1, two.tail);
    assert.equal((await one.ask("POST", "/move/back", { from: two.id, module: "jobs", item: job })).status, 202);
    // (kept here stopped: its chat is still there, and a job never runs here before its chat's room is here)
    await settled("jobs", job, "stopped");
    assert.equal(jobsOf(two, "svc").length, 0, "stopped there by its name");
    assert.equal(jobsOf(two, "other").length, 1, "another of its chat's jobs left running");
    assert.equal(jobsOf(one, "svc").length, 0, "not run here before its chat");
    // (one of that name and command up there already: moved again, it is left as it is, not started twice)
    await turn(onTwo, [{ key: jm.key, thread: threadThere }], "job-two-same", [["start", mcp(1, "job_start", { name: "svc", command: svc })], ["post", mcp(2, "chat_post", { to: "$TO", text: "same", kind: "all_done", done: "started svc there by hand; the test moves the same job onto it" })]]);
    const mine = await until("two: svc up by hand", () => (jobsOf(two, "svc").length === 1 ? jobsOf(two, "svc")[0] : null), two.tail);
    assert.equal((await one.ask("POST", "/move", { to: two.id, module: "jobs", item: job })).status, 202);
    await settled("jobs", job, "there");
    assert.deepEqual(jobsOf(two, "svc").map((j) => j.id), [mine.id], "the one up there left as it is, none started beside it");
    assert.equal(jobsOf(one, "svc").length, 0, "a job runs on one station at a time");
  } finally {
    await twins.stop();
  }
});

test("bring back a module, then the whole station: keep the other station's work and release the clean clone", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  try {
    const { one, two, page, settledPage } = await startItems(twins);
    const run = async (how: "move" | "back", pick: Record<string, unknown>) => {
      const after = (await page()).last?.at ?? 0;
      const reply = how === "back"
        ? await one.ask("POST", "/move/back", { from: two.id, ...pick })
        : await one.ask("POST", "/move", { to: two.id, ...pick });
      assert.equal(reply.status, 202, reply.text);
      const p = await settledPage(`${how} ${JSON.stringify(pick)}`, (v) => v.last?.how === how && v.last.at > after);
      assert.equal(p.last.failed, null, JSON.stringify(p.last));
      assert.deepEqual(p.last.refused ?? [], [], JSON.stringify(p.last));
      return p;
    };
    const chat = async (station: Station) => {
      const r = await station.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(r.status, 200, r.text);
      const db = station.db();
      try {
        const { workspace } = db.prepare("SELECT workspace FROM sessions WHERE key=?").get(r.json.key) as { workspace: string };
        mkdirSync(workspace, { recursive: true });
        return { key: r.json.key as string, workspace };
      } finally {
        db.close();
      }
    };

    // The module picks all its chats and leaves the setting alone. The two stations each
    // had their own login before this move. The one on two must never be taken from it.
    for (const invalid of [{}, { item: "missing" }, { all: true, skipModules: [] }]) {
      assert.equal((await one.ask("POST", "/move/back", { from: two.id, ...invalid })).status, 400);
    }
    await run("move", { module: "settings", item: "setting:agentEnv" });
    const chats = [await chat(one), await chat(one)];
    for (const c of chats) await run("move", { module: "chats", item: c.key, withNeeds: true });
    const part = await run("back", { module: "chats" });
    for (const c of chats) assert.equal(state(part, "chats", c.key), "here", JSON.stringify(part.last));
    assert.equal(state(part, "settings", "setting:agentEnv"), "there");
    assert.equal(configOf(two).agentEnv.BAR, "only one has it");

    // Five independent clones, made only for this move. Make a new chat on two
    // with a linked worktree and give three more clones local work of their own.
    const room = (await chat(one)).workspace;
    const peer = (await chat(two)).workspace;
    const scenarios = ["clean", "linked", "local", "stash", "dirty"] as const;
    const repos = new Map<string, { url: string; dir: string }>();
    for (const name of scenarios) {
      const url = join(fresh("upstream"), name + ".git");
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", url]);
      const src = join(one.data, "repos", name);
      execFileSync("git", ["clone", "-q", url, src], { stdio: "ignore" });
      git(src, "commit", "-q", "--allow-empty", "-m", "base");
      git(src, "push", "-q", "origin", "HEAD:main");
      git(src, "worktree", "add", "-q", "--detach", join(room, name));
      const there = await run("move", { module: "repos", item: "repo:" + url });
      assert.equal(state(there, "repos", "repo:" + url), "there", JSON.stringify(there.last));
      const dir = JSON.parse(readFileSync(join(two.data, "move", "repos.json"), "utf8"))[url].dir;
      repos.set(name, { url, dir });
      if (name === "linked") git(dir, "worktree", "add", "-q", "--detach", join(peer, "proj"));
      if (name === "local") git(dir, "commit", "-q", "--allow-empty", "-m", "only on two");
      if (name === "stash" || name === "dirty") writeFileSync(join(dir, "mine.txt"), name);
      if (name === "stash") git(dir, "stash", "push", "-u");
    }
    const whole = await run("back", { all: true });
    assert.equal(state(whole, "settings", "setting:agentEnv"), "here");
    assert.deepEqual(configOf(two).agentEnv, { FOO: "two's" });
    assert.ok(configOf(two).profiles.some((p: any) => p.id === "cc"));
    const records = JSON.parse(readFileSync(join(two.data, "move", "repos.json"), "utf8"));
    for (const [name, { url, dir }] of repos) {
      assert.equal(state(whole, "repos", "repo:" + url), "here", JSON.stringify(whole.last));
      assert.equal(records[url], undefined, "two released " + name);
      assert.equal(existsSync(dir), name !== "clean", name);
    }
    assert.equal(git(join(peer, "proj"), "log", "-1", "--format=%s"), "base");
    assert.equal(git(repos.get("local")!.dir, "log", "-1", "--format=%s"), "only on two");
    assert.match(git(repos.get("stash")!.dir, "stash", "list"), /stash@/);
    assert.equal(readFileSync(join(repos.get("dirty")!.dir, "mine.txt"), "utf8"), "dirty");
  } finally {
    await twins.stop();
  }
});
