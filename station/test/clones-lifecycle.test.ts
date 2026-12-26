// Lifecycle tests for preset repository clones (`src/sessions/clones.ts` and `src/sessions/hub.ts`):
// process-group termination of git and its child helpers, clean `Clones.close()` cancellation and temp cleanup,
// `start()`/`drop()`/`close()` races, and `Hub` teardown (`shutdown`, `handOver`, `abandonHandover`).
import assert from "node:assert/strict";
import { chmodSync, type Dirent, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { pidAlive } from "../src/ops/group.ts";
import { platform } from "../src/platform/index.ts";
import { Clones, type GitRun, runGit } from "../src/sessions/clones.ts";
import { RepoIndex } from "../src/sessions/presets.ts";
import { Rig, settle } from "./hub-fakes.ts";

type FakeRun = {
  args: string[];
  env: NodeJS.ProcessEnv;
  end: (ok: boolean, stderr?: string) => void;
  killed: boolean;
  killCalls: number;
};

function fakeGit(options: { endOnKill?: boolean } = {}) {
  const endOnKill = options.endOnKill ?? true;
  const runs: FakeRun[] = [];
  const run: GitRun = (args, env) => {
    let settled = false;
    let resolveDone!: (result: { ok: boolean; stderr: string }) => void;
    const done = new Promise<{ ok: boolean; stderr: string }>((resolve) => {
      resolveDone = resolve;
    });
    const end = (ok: boolean, stderr = "") => {
      if (settled) return;
      settled = true;
      const [url, to] = args.slice(-2) as [string, string];
      mkdirSync(join(to, ".git"), { recursive: true });
      if (ok) writeFileSync(join(to, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
      resolveDone({ ok, stderr });
    };
    const held: FakeRun = { args, env, end, killed: false, killCalls: 0 };
    runs.push(held);
    return {
      done,
      kill: () => {
        held.killed = true;
        held.killCalls++;
        if (endOnKill) end(false, "killed");
      },
    };
  };
  return { runs, run };
}

function makeReposDir() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clones-life-")));
  const repos = join(root, "repos");
  return { root, repos };
}

test("Clones.close() stops active clones, waits for temp cleanup, suppresses failure notifications, and rejects later starts", async (t) => {
  const { root, repos } = makeReposDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = fakeGit({ endOnKill: false });
  let told = 0;
  const clones = new Clones({ reposDir: () => repos, now: () => 1000, run: git.run });

  const started = await clones.start("ws", "acme/app", "a@x.com", () => void told++);
  assert.equal(started.state, "cloning");
  assert.equal(told, 1);
  await settle();
  assert.equal(git.runs.length, 1);
  assert.equal(clones.hasActive(), true);

  // Create the temp directory as git would while cloning.
  const temp = git.runs[0]!.args.at(-1)!;
  mkdirSync(join(temp, ".git"), { recursive: true });
  assert.equal(existsSync(temp), true);

  let closeResolved = false;
  const closing = clones.close().then(() => {
    closeResolved = true;
  });

  // Kill must be invoked immediately and active state cleared, while close() waits for the process + temp cleanup.
  assert.equal(git.runs[0]!.killed, true);
  assert.equal(clones.hasActive(), false);
  assert.deepEqual(clones.list("ws"), []);
  await settle();
  assert.equal(closeResolved, false, "close() must wait for killed git process and temp removal");

  git.runs[0]!.end(false, "killed");
  await closing;
  assert.equal(closeResolved, true);
  assert.deepEqual(readdirSync(repos), [], "temp directory removed before close() resolves");
  assert.equal(told, 1, "shutdown cancel must not emit failed/changed notifications");

  // Idempotent second close and refusal of subsequent start().
  await clones.close();
  await assert.rejects(() => clones.start("ws", "acme/other", "a@x.com", () => void told++), /station stopping/);
  assert.equal(git.runs.length, 1);
  assert.equal(told, 1);
});

test("Clones.close() while start() awaits repo lookup prevents spawning a post-close clone", async (t) => {
  const { root, repos } = makeReposDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = fakeGit();
  let releaseIndex!: (items: { repo: string; path: string }[]) => void;
  const indexReady = new Promise<{ repo: string; path: string }[]>((resolve) => {
    releaseIndex = resolve;
  });
  let told = 0;
  const clones = new Clones({
    reposDir: () => repos,
    now: () => 1000,
    index: { repos: () => indexReady } as never,
    run: git.run,
  });

  const starting = clones.start("ws", "acme/app", "a@x.com", () => void told++);
  await settle();
  await clones.close();
  releaseIndex([]);

  await assert.rejects(() => starting, /station stopping/);
  await settle();
  assert.equal(git.runs.length, 0);
  assert.equal(clones.hasActive(), false);
  assert.deepEqual(clones.list("ws"), []);
  assert.equal(told, 0);
});

test("Clones.close() and Clones.drop() during placement skip publishing into reposDir and suppress late notifications", async (t) => {
  for (const kind of ["close", "drop"] as const) {
    const { root, repos } = makeReposDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(repos, "app"), { recursive: true });
    const git = fakeGit();
    let told = 0;
    const clones = new Clones({ reposDir: () => repos, now: () => 1000, run: git.run });

    const started = await clones.start("ws", "acme/app", "a@x.com", () => void told++);
    assert.equal(started.state, "cloning");
    await settle();
    assert.equal(git.runs.length, 1);
    assert.equal(told, 1);

    // Resolve git successfully so #clone enters async #place() (`stat(app)`), then stop before rename completes.
    git.runs[0]!.end(true);
    await Promise.resolve();
    if (kind === "close") {
      await clones.close();
    } else {
      assert.equal(clones.drop("ws", started.id), true);
      await settle();
    }

    assert.deepEqual(clones.list("ws"), [], kind);
    assert.deepEqual(readdirSync(repos), ["app"], `${kind}: temp directory cleaned up and not published`);
    assert.equal(told, kind === "close" ? 1 : 2, `${kind}: no late completion notification`);
  }
});

test("Clones suppresses late RepoIndex walk callbacks after close() while keeping callbacks while open", async (t) => {
  // (a) Background RepoIndex walk resolves AFTER Clones.close(): must not fire changed().
  {
    const { root, repos } = makeReposDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const indexRoot = join(root, "index-root");
    mkdirSync(indexRoot, { recursive: true });

    let releaseWalk!: (entries: Dirent[]) => void;
    const walkGate = new Promise<Dirent[]>((resolve) => {
      releaseWalk = resolve;
    });
    const index = new RepoIndex({
      roots: () => [indexRoot],
      file: () => join(root, "repo-index.json"),
      now: () => 1000,
      list: () => walkGate,
    });
    const git = fakeGit();
    let told = 0;
    const clones = new Clones({ reposDir: () => repos, now: () => 1000, index, run: git.run });

    const started = await clones.start("ws", "acme/app", "a@x.com", () => void told++);
    assert.equal(started.state, "cloning");
    assert.equal(told, 1);
    await settle();

    await clones.close();
    assert.equal(told, 1);

    releaseWalk([]);
    await index.walk();
    await settle();
    assert.equal(told, 1, "late RepoIndex walk after close() must not invoke changed()");
  }

  // (b) Background RepoIndex walk resolves BEFORE Clones.close(): normal changed() callback must still fire.
  {
    const { root, repos } = makeReposDir();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const indexRoot = join(root, "index-root");
    mkdirSync(indexRoot, { recursive: true });

    let releaseWalk!: (entries: Dirent[]) => void;
    const walkGate = new Promise<Dirent[]>((resolve) => {
      releaseWalk = resolve;
    });
    const index = new RepoIndex({
      roots: () => [indexRoot],
      file: () => join(root, "repo-index.json"),
      now: () => 1000,
      list: () => walkGate,
    });
    const git = fakeGit();
    let told = 0;
    const clones = new Clones({ reposDir: () => repos, now: () => 1000, index, run: git.run });

    const started = await clones.start("ws", "acme/app", "a@x.com", () => void told++);
    assert.equal(started.state, "cloning");
    assert.equal(told, 1);
    await settle();

    releaseWalk([]);
    await index.walk();
    await settle();
    assert.equal(told, 2, "RepoIndex walk completing while Clones is open must still invoke changed()");

    await clones.close();
    assert.equal(told, 2);
  }
});

test("Hub.shutdown(), Hub.handOver(), and Hub.abandonHandover() stop active preset clones", async () => {
  for (const mode of ["shutdown", "handOver", "abandonHandover"] as const) {
    const rig = new Rig();
    try {
      const hub = rig.hub;
      const indexRoot = join(hub.config().dataDir, "index-root");
      mkdirSync(indexRoot, { recursive: true });
      const repoIndex = new RepoIndex({
        roots: () => [indexRoot],
        file: () => join(hub.config().dataDir, "repo-index.json"),
        now: () => hub.now(),
      });
      await repoIndex.walk();
      const git = fakeGit({ endOnKill: false });
      const clones = new Clones({ reposDir: () => hub.reposDir(), now: () => hub.now(), index: repoIndex, run: git.run });
      (hub as { clones: Clones }).clones = clones;

      let told = 0;
      const started = await hub.clones.start("ws", "acme/app", "a@x.com", () => void told++);
      assert.equal(started.state, "cloning", mode);
      await settle();
      assert.equal(git.runs.length, 1, mode);
      const temp = git.runs[0]!.args.at(-1)!;
      mkdirSync(join(temp, ".git"), { recursive: true });

      const tearingDown = mode === "shutdown"
        ? hub.shutdown()
        : mode === "handOver"
          ? hub.handOver()
          : hub.abandonHandover();

      // Wait a few ticks for teardown to reach clones.close(), then verify kill was requested before ending fake git.
      await settle();
      assert.equal(git.runs[0]!.killed, true, `${mode} must kill active preset clone`);
      git.runs[0]!.end(false, "killed");
      await tearingDown;

      assert.equal(hub.clones.hasActive(), false, mode);
      assert.deepEqual(hub.clones.list("ws"), [], mode);
      assert.equal(existsSync(temp), false, `${mode} must remove clone temp directory`);
      assert.equal(told, 1, `${mode} must not mark stopped clone failed`);
    } finally {
      await rig.close();
    }
  }
});

test(
  "runGit kills its entire process group including grandchildren holding stderr open",
  { skip: platform.os === "windows" && "POSIX process group kill" },
  async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "clones-pgid-")));
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });

    let grandchildPid: number | null = null;
    let grandchildSocket: Socket | null = null;
    let resolveReady!: (value: { pid: number; socket: Socket }) => void;
    const ready = new Promise<{ pid: number; socket: Socket }>((resolve) => {
      resolveReady = resolve;
    });

    const server = createServer((socket) => {
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl).trim();
        if (line.startsWith("READY ")) {
          const pid = Number(line.slice("READY ".length));
          grandchildPid = pid;
          grandchildSocket = socket;
          resolveReady({ pid, socket });
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");

    const grandchildScript = join(dir, "grandchild.mjs");
    writeFileSync(
      grandchildScript,
      [
        'import { createConnection } from "node:net";',
        `const s = createConnection(${address.port}, "127.0.0.1", () => s.write("READY " + process.pid + "\\n"));`,
        's.setEncoding("utf8");',
        'let buf = "";',
        's.on("data", (c) => {',
        '  buf += c;',
        '  if (buf.includes("PING\\n")) { buf = ""; s.write("PONG\\n"); }',
        '});',
      ].join("\n"),
    );

    const fakeGitScript = join(dir, "fake-git.mjs");
    writeFileSync(
      fakeGitScript,
      [
        'import { spawn } from "node:child_process";',
        `const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandchildScript)}], { stdio: ["ignore", "ignore", "inherit"] });`,
        'child.on("exit", () => process.exit(1));',
      ].join("\n"),
    );

    const gitBin = join(binDir, "git");
    writeFileSync(gitBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeGitScript)} "$@"\n`);
    chmodSync(gitBin, 0o755);

    t.after(() => {
      if (grandchildPid !== null) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {}
      }
      grandchildSocket?.destroy();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const run = runGit(["clone", "https://example.invalid/repo.git", join(dir, "out")], {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    });

    const { pid, socket } = await ready;
    assert.equal(pidAlive(pid), true);

    // Wait for either PONG (grandchild survived!) or socket close (grandchild killed by process-group SIGKILL).
    const probe = new Promise<"alive" | "dead">((resolve) => {
      let reply = "";
      socket.on("data", (chunk: string) => {
        reply += chunk;
        if (reply.includes("PONG\n")) resolve("alive");
      });
      socket.once("close", () => resolve("dead"));
      socket.once("error", () => resolve("dead"));
    });

    run.kill();
    socket.write("PING\n");

    const status = await probe;
    assert.equal(status, "dead", "run.kill() must kill grandchildren in the clone process group");

    const result = await run.done;
    assert.equal(result.ok, false);
    assert.equal(pidAlive(pid), false, "grandchild PID must not remain alive after run.kill()");
  },
);
