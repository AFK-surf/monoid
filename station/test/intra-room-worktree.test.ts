// Offline tests for Node D8b minimal intra-room linked git worktree handling:
// planner exclusion (`worktreesIn`), `rebuildGits` with real git & 2-pass idempotency,
// fail-closed guards, and Handover `#dropFiles` pointer rollback without git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { worktreesIn } from "../src/move/repos.ts";
import { Handover } from "../src/replica/handover.ts";
import { rebuildGits, type MadeGit } from "../src/replica/retire.ts";
import { Store } from "../src/store/store.ts";

const gitEnv = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: "Lin",
  GIT_AUTHOR_EMAIL: "lin@example.com",
  GIT_COMMITTER_NAME: "Lin",
  GIT_COMMITTER_EMAIL: "lin@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
});
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnv() }).trim();
const gitAsync = async (dir: string, args: string[]) => git(dir, ...args);

function makeTmp(prefix: string): string {
  return mkdtempSync(join(process.env.STILLFAIL_TEST_TMP ?? tmpdir(), prefix));
}

function initRepo(dir: string, bareRemote: string | null, msg: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), `${msg}\n`);
  git(dir, "add", "a.txt");
  git(dir, "commit", "-q", "-m", msg);
  if (bareRemote !== null) {
    mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, "init", "-q", "--bare", "-b", "main");
    git(dir, "remote", "add", "origin", bareRemote);
    git(dir, "push", "-q", "origin", "main");
  }
}

test("worktreesIn excludes intra-room repos (normal, bare, symlink dataDir) and keeps external & escaped symlink repos", async () => {
  const base = makeTmp("iw-node-plan-");
  try {
    const realSrc = join(base, "real-src");
    const aliasSrc = join(base, "alias-src");
    mkdirSync(realSrc, { recursive: true });
    symlinkSync(realSrc, aliasSrc);
    const realWs = join(realSrc, "sessions", "chat", "k1", "workspace");
    const aliasWs = join(aliasSrc, "sessions", "chat", "k1", "workspace");

    const remNormal = join(base, "rem-normal.git");
    const remBare = join(base, "rem-bare.git");
    const remExt = join(base, "rem-ext.git");
    const remEsc = join(base, "rem-esc.git");

    const normalRepo = join(realWs, "repo");
    initRepo(normalRepo, remNormal, "normal");
    git(normalRepo, "worktree", "add", "-q", "-b", "f1", join(realWs, "wt-normal"));

    const bareSeed = join(base, "seed-bare");
    initRepo(bareSeed, remBare, "bare");
    const bareRepo = join(realWs, "a_bare.git");
    git(base, "clone", "-q", "--bare", remBare, bareRepo);
    git(bareRepo, "worktree", "add", "-q", "-b", "f2", join(realWs, "b_wt"), "main");

    const extRepo = join(realSrc, "repos", "ext");
    initRepo(extRepo, remExt, "ext");
    git(extRepo, "worktree", "add", "-q", "-b", "f3", join(realWs, "wt-ext"));

    const outsideRepo = join(base, "outside");
    initRepo(outsideRepo, remEsc, "esc");
    const escWt = join(realWs, "wt-esc");
    git(outsideRepo, "worktree", "add", "-q", "-b", "f4", escWt);
    const escLink = join(realWs, "esc-admin");
    symlinkSync(join(outsideRepo, ".git", "worktrees", "wt-esc"), escLink);
    writeFileSync(join(escWt, ".git"), `gitdir: ${escLink}\n`);

    const found = (await worktreesIn(aliasWs)).map((x) => x.url).sort();
    assert.deepEqual(found, [remEsc, remExt].sort());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("rebuildGits reconstructs intra-room pointers, stays idempotent, fails closed, and rolls back without git", async () => {
  const base = makeTmp("iw-node-rb-");
  try {
    const data = join(base, "data");
    const room = join(data, "sessions", "chat", "k1");
    const otherRoom = join(data, "sessions", "chat", "k2");
    const ws = join(room, "workspace");
    const otherWs = join(otherRoom, "workspace");

    // 1. Real git repos: normal (relative commondir) + abs commondir.
    const repo = join(ws, "repo");
    const wt = join(ws, "wt");
    initRepo(repo, null, "local");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    const admin = join(repo, ".git", "worktrees", "wt");
    rmSync(join(wt, ".git"));
    rmSync(join(admin, "gitdir"));

    const absRepo = join(ws, "abs-repo");
    const absWt = join(ws, "abs-wt");
    initRepo(absRepo, null, "abs");
    git(absRepo, "worktree", "add", "-q", "-b", "feat-a", absWt);
    const absAdmin = join(absRepo, ".git", "worktrees", "abs-wt");
    const absCommon = join(absRepo, ".git");
    rmSync(join(absWt, ".git"));
    rmSync(join(absAdmin, "gitdir"));
    rmSync(join(absAdmin, "commondir"));

    const recorded: MadeGit[] = [];
    const entries = [
      { dir: wt, remote: "", branch: null, head: "", bundle: null, localAdmin: admin },
      { dir: absWt, remote: "", branch: null, head: "", bundle: null, localAdmin: absAdmin, localCommon: absCommon },
    ];
    const r1 = await rebuildGits(data, join(data, "repos"), { dataDir: data, gits: entries }, base, async () => {
      throw new Error("git must not be called");
    }, { allowedRooms: [room], made: async (m) => { recorded.push(m); } });
    assert.deepEqual(r1, { made: 2, failed: 0 });
    assert.equal(recorded.length, 2);

    assert.equal(git(wt, "status", "--short"), "");
    assert.equal(git(absWt, "status", "--short"), "");
    assert.ok(git(wt, "rev-parse", "--git-common-dir").startsWith(ws));
    assert.ok(git(absWt, "rev-parse", "--git-common-dir").startsWith(ws));
    assert.ok(git(repo, "worktree", "list").includes("wt"));
    assert.ok(git(absRepo, "worktree", "list").includes("abs-wt"));

    // Pass 2 idempotency: no new rollback record, made == 2.
    const r2 = await rebuildGits(data, join(data, "repos"), { dataDir: data, gits: entries }, base, async () => {
      throw new Error("git must not be called");
    }, { allowedRooms: [room], made: async () => { throw new Error("must not record on idempotent pass"); } });
    assert.deepEqual(r2, { made: 2, failed: 0 });

    // Fail-closed guards.
    const badWt = join(ws, "bad-wt");
    const badAdmin = join(ws, "bad-repo", ".git", "worktrees", "bad-wt");
    const otherAdmin = join(otherWs, "o-repo", ".git", "worktrees", "o-wt");
    const noHeadAdmin = join(ws, "nh-repo", ".git", "worktrees", "nh-wt");
    mkdirSync(badWt, { recursive: true });
    mkdirSync(badAdmin, { recursive: true });
    mkdirSync(otherAdmin, { recursive: true });
    mkdirSync(noHeadAdmin, { recursive: true });
    writeFileSync(join(badAdmin, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(otherAdmin, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(badWt, ".git"), "gitdir: /conflict\n");
    symlinkSync(join(base, "outside"), join(badAdmin, "gitdir"));

    const rf = await rebuildGits(data, join(data, "repos"), {
      dataDir: data,
      gits: [
        { dir: badWt, remote: "", branch: null, head: "", bundle: null, localAdmin: badAdmin },
        { dir: badWt, remote: "", branch: null, head: "", bundle: null, localAdmin: otherAdmin },
        { dir: badWt, remote: "", branch: null, head: "", bundle: null, localAdmin: noHeadAdmin },
        { dir: badWt, remote: "https://example.com/r.git", branch: null, head: "a".repeat(40), bundle: null, localAdmin: badAdmin },
      ],
    }, base, gitAsync, { allowedRooms: [room] });
    assert.deepEqual(rf, { made: 0, failed: 4 });

    // Handover #dropFiles rollback WITHOUT git deletes ONLY pointer files and preserves admin dir.
    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    try {
      const ho = new Handover({
        data, store, home: () => "wshome", here: () => "b".repeat(64),
        ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
        roster: () => [], peers: () => [], changed: () => {},
        git: undefined,
        told: { settle: async () => {} },
        fibers: { now: () => 1_700_000_000_000, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      } as any);
      const answer = ho.answers(() => true);
      const id = "ho-iw-rb";
      await answer("a".repeat(64), {
        method: "handover.begin", workspace: "wshome", origin: "a".repeat(64), id, keys: ["chat:k1"], ws: "wshome", dataDir: "/old/data",
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, "wshome");
      const hoDir = join(data, "replica", "handover", "in", id);
      mkdirSync(hoDir, { recursive: true });
      writeFileSync(join(hoDir, "gits.jsonl"), recorded.map((m) => `${JSON.stringify(m)}\n`).join(""));
      await answer("a".repeat(64), { method: "handover.drop", workspace: "wshome", origin: "a".repeat(64), id }, "wshome");
      await ho.settle();
      assert.equal(existsSync(join(wt, ".git")), false);
      assert.equal(existsSync(join(admin, "gitdir")), false);
      assert.equal(existsSync(join(admin, "HEAD")), true);
      assert.equal(existsSync(join(absWt, ".git")), false);
      assert.equal(existsSync(join(absAdmin, "gitdir")), false);
      assert.equal(existsSync(join(absAdmin, "commondir")), false);
      assert.equal(existsSync(join(absAdmin, "HEAD")), true);
      assert.equal(existsSync(join(hoDir, "gits.jsonl")), false);
      assert.equal(readdirSync(absAdmin).includes("HEAD"), true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
