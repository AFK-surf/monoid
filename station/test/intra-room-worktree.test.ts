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
import { pathKey, rebuildGits, type MadeGit } from "../src/replica/retire.ts";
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
    assert.deepEqual(r1, { made: 2, failed: 0, localFailed: 0 });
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
    assert.deepEqual(r2, { made: 2, failed: 0, localFailed: 0 });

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
    assert.deepEqual(rf, { made: 0, failed: 4, localFailed: 4 });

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

test("D8b R2: handover localGits capability, fail-closed place, localPtrs preservation, empty worktree, and separate-git-dir", async () => {
  const base = makeTmp("iw-node-r2-");
  try {
    const data = join(base, "data");
    const room = join(data, "sessions", "chat", "k1");
    const ws = join(room, "workspace");
    mkdirSync(ws, { recursive: true });

    // 1. `--separate-git-dir` ignored by `worktreesIn`.
    const sepCo = join(ws, "sep-co");
    const sepGit = join(ws, "meta", "repo.git");
    mkdirSync(join(ws, "meta"), { recursive: true });
    mkdirSync(sepCo, { recursive: true });
    git(sepCo, "init", "-q", `--separate-git-dir=${sepGit}`, "-b", "main");
    const sepRem = join(base, "sep-rem.git");
    mkdirSync(sepRem, { recursive: true });
    git(sepRem, "init", "-q", "--bare", "-b", "main");
    git(sepCo, "remote", "add", "origin", sepRem);
    assert.deepEqual(await worktreesIn(ws), []);

    // 2. Empty `--no-checkout` worktree rebuild, idempotency, rollback, and symlink ancestor refusal.
    const repo = join(ws, "rev-repo");
    const emptyWt = join(ws, "review");
    initRepo(repo, null, "rev");
    git(repo, "worktree", "add", "-q", "--no-checkout", "-b", "review", emptyWt, "HEAD");
    const revAdmin = join(repo, ".git", "worktrees", "review");
    rmSync(emptyWt, { recursive: true, force: true });
    rmSync(join(revAdmin, "gitdir"));

    const emptyRec: MadeGit[] = [];
    const emptyEntries = [{ dir: emptyWt, remote: "", branch: null, head: "", bundle: null, localAdmin: revAdmin }];
    const er1 = await rebuildGits(data, join(data, "repos"), { dataDir: data, gits: emptyEntries }, base, async () => {
      throw new Error("no git");
    }, { allowedRooms: [room], made: async (m) => { emptyRec.push(m); } });
    assert.deepEqual(er1, { made: 1, failed: 0, localFailed: 0 });
    assert.equal(git(emptyWt, "status", "--short"), "D  a.txt");
    const er2 = await rebuildGits(data, join(data, "repos"), { dataDir: data, gits: emptyEntries }, base, async () => {
      throw new Error("no git");
    }, { allowedRooms: [room], made: async () => { throw new Error("must be idempotent"); } });
    assert.deepEqual(er2, { made: 1, failed: 0, localFailed: 0 });

    const symParent = join(ws, "sym-parent");
    symlinkSync(base, symParent);
    const badSym = await rebuildGits(data, join(data, "repos"), {
      dataDir: data,
      gits: [{ dir: join(symParent, "missing-wt"), remote: "", branch: null, head: "", bundle: null, localAdmin: revAdmin }],
    }, base, async () => { throw new Error("no git"); }, { allowedRooms: [room] });
    assert.deepEqual(badSym, { made: 0, failed: 1, localFailed: 1 });

    // 3. `localPtrs` partial creation preserves pre-existing valid `wt/.git`.
    const pRepo = join(ws, "p-repo");
    const pWt = join(ws, "p-wt");
    initRepo(pRepo, null, "partial");
    git(pRepo, "worktree", "add", "-q", "-b", "p", pWt);
    const pAdmin = join(pRepo, ".git", "worktrees", "p-wt");
    rmSync(join(pAdmin, "gitdir"));
    const pRec: MadeGit[] = [];
    const pr = await rebuildGits(data, join(data, "repos"), {
      dataDir: data,
      gits: [{ dir: pWt, remote: "", branch: null, head: "", bundle: null, localAdmin: pAdmin }],
    }, base, async () => { throw new Error("no git"); }, { allowedRooms: [room], made: async (m) => { pRec.push(m); } });
    assert.deepEqual(pr, { made: 1, failed: 0, localFailed: 0 });
    assert.deepEqual(pRec[0]?.localPtrs, [join(pAdmin, "gitdir")]);

    // 4. `Handover`: `begin` advertises `localGits: true`, `place` fails closed with & without `git`,
    //    `drop` preserves pre-existing `p-wt/.git` and preserves external entries when `git` is undefined.
    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    try {
      store.insertSession({ key: "chat:k1", connect: "ember", runtime: "claude", profile: "cc", workspace: ws, token: "tok-1", createdAt: 1, lastActiveAt: 1, ws: "wshome" });
      for (const withGit of [false, true]) {
        const ho = new Handover({
          data, store, home: () => "wshome", here: () => "b".repeat(64),
          ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
          roster: () => [], peers: () => [], changed: () => {},
          git: withGit ? gitAsync : undefined,
          work: {
            gather: async () => ({ index: "", files: 0, bytes: 0, gits: 0, skipped: 0 }),
            place: async () => ({ placed: 0, missing: 0, kept: 0 }),
            drop: async () => {},
            settle: async () => {},
          },
          told: { settle: async () => {} },
          fibers: { now: () => 1_700_000_000_000, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
        } as any);
        const answer = ho.answers(() => true);
        const id = withGit ? "ho-r2-wg" : "ho-r2-ng";
        const begun = await answer("a".repeat(64), {
          method: "handover.begin", workspace: "wshome", origin: "a".repeat(64), id, keys: ["chat:recv"], ws: "wshome", dataDir: data,
          accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
        }, "wshome");
        assert.equal(begun.localGits, true);

        const rRoom = join(data, "sessions", "chat", "recv");
        const rWs = join(rRoom, "workspace");
        const cWt = join(rWs, "c-wt");
        const cAdmin = join(rWs, "c-repo", ".git", "worktrees", "c-wt");
        mkdirSync(cWt, { recursive: true });
        mkdirSync(cAdmin, { recursive: true });
        writeFileSync(join(cAdmin, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(cWt, ".git"), "gitdir: /conflict\n");
        const idxJson = JSON.stringify({
          v: 2, dataDir: data, sessions: [], skipped: [], jobs: [], bundles: {}, files: 0, bytes: 0, agent: null,
          gits: [{ dir: cWt, remote: "", branch: null, head: "", bundle: null, localAdmin: cAdmin }],
        });
        const idxHash = (await import("node:crypto")).createHash("sha256").update(idxJson).digest("hex");
        const inDir = join(data, "replica", "handover", "in", id);
        mkdirSync(join(inDir, "files"), { recursive: true });
        writeFileSync(join(inDir, "files", idxHash), idxJson);
        await assert.rejects(
          () => answer("a".repeat(64), { method: "handover.place", workspace: "wshome", origin: "a".repeat(64), id, carry: idxHash }, "wshome"),
          /没能带上它的文件|git worktree rebuild failed/,
        );

        if (!withGit) {
          // Union-merge `localPtrs` + preserve external entry when `git` is undefined.
          const extRec: MadeGit = { dir: join(ws, "ext-wt"), repo: join(data, "repos", "r"), branch: null, ref: null, beside: null };
          const bogusPtr = join(base, "keep-outside.txt");
          writeFileSync(bogusPtr, "KEEP");
          writeFileSync(
            join(inDir, "gits.jsonl"),
            [emptyRec[0], pRec[0], { ...pRec[0], localPtrs: [join(pAdmin, "gitdir"), bogusPtr] }, extRec].map((m) => `${JSON.stringify(m)}\n`).join(""),
          );
          await answer("a".repeat(64), { method: "handover.drop", workspace: "wshome", origin: "a".repeat(64), id }, "wshome");
          await ho.settle();
          assert.equal(existsSync(emptyWt), false, "empty review dir reclaimed");
          assert.equal(existsSync(join(pWt, ".git")), true, "pre-existing valid p-wt/.git preserved");
          assert.equal(existsSync(join(pAdmin, "gitdir")), false, "created pAdmin/gitdir removed");
          assert.equal(existsSync(bogusPtr), true, "outside path preserved");
          const left = readFileSync(join(inDir, "gits.jsonl"), "utf8");
          assert.ok(left.includes("ext-wt") && !left.includes("p-wt") && !left.includes("review"));
        }
      }

      // Sender rejects old peer lacking `localGits: true`.
      const idxPath = join(base, "sender-idx.json");
      writeFileSync(idxPath, JSON.stringify({
        v: 2, dataDir: data, sessions: [], skipped: [], jobs: [], bundles: {}, files: 0, bytes: 0, agent: null,
        gits: [{ dir: pWt, remote: "", branch: null, head: "", bundle: null, localAdmin: pAdmin }],
      }));
      const sender = new Handover({
        data, store, home: () => "wshome", here: () => "c".repeat(64),
        ask: async (_to: string, req: any) => req.method === "handover.begin" ? { ok: true, free: 10e9, total: 20e9, git: true } : { ok: true },
        carry: {} as any, configs: {} as any,
        hub: {
          wsOf: () => "wshome",
          busy: () => false,
          holdChat: async () => () => {},
          wakeChat: () => {},
        },
        accounts: { of: () => ({ id: "cc", kind: "api", owned: true, label: "cc" }), lendable: () => true },
        roster: () => [{ id: "d".repeat(64), name: "old-peer", online: true }],
        peers: () => [],
        changed: () => {},
        work: {
          gather: async () => ({ index: idxPath, files: 0, bytes: 0, gits: 1, skipped: 0 }),
          place: async () => ({ placed: 0, missing: 0, kept: 0 }),
          drop: async () => {},
          settle: async () => {},
        },
        told: { settle: async () => {} },
        fibers: { now: () => 1_700_000_000_000, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      } as any);
      await assert.rejects(
        () => sender.handOver("chat:k1", "d".repeat(64)),
        /Update old-peer.*intra-room linked git worktree/,
      );
      await sender.settle();
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("D8b R3: full Handover (git: undefined) two-pass begin -> place -> rows -> prune keeps local pointers", async () => {
  const base = makeTmp("iw-node-r3-ng-");
  try {
    const data = join(base, "data");
    const room = join(data, "sessions", "chat", "k1");
    const ws = join(room, "workspace");
    const repo = join(ws, "repo");
    const wt = join(ws, "wt");
    initRepo(repo, null, "r3node");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    const admin = join(repo, ".git", "worktrees", "wt");
    const common = join(repo, ".git");
    writeFileSync(join(admin, "commondir"), `${common}\n`);
    writeFileSync(join(ws, "old.txt"), "OLD\n");
    const wtGit = join(wt, ".git");
    const adminGitdir = join(admin, "gitdir");
    const adminCommon = join(admin, "commondir");

    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    try {
      const { createHash } = await import("node:crypto");
      const sha = (s: string) => createHash("sha256").update(s).digest("hex");
      const id = "ho-r3-ng";
      const inFilesDir = join(data, "replica", "handover", "in", id, "files");
      mkdirSync(inFilesDir, { recursive: true });
      const list1 = `${JSON.stringify({ path: join(ws, "a.txt") })}\n`;
      const list1Hash = sha(list1);
      writeFileSync(join(inFilesDir, list1Hash), list1);
      const idx1Json = JSON.stringify({
        v: 2, dataDir: data, sessions: [{ key: "chat:k1", workspace: ws, room, list: list1Hash, files: 1, bytes: 0, at: "" }],
        skipped: [], jobs: [], bundles: {}, files: 1, bytes: 0, agent: null,
        gits: [{ dir: wt, remote: "", branch: null, head: "", bundle: null, localAdmin: admin, localCommon: common }],
      });
      const idx1Hash = sha(idx1Json);
      writeFileSync(join(inFilesDir, idx1Hash), idx1Json);

      let gatherCall = 0;
      const ho = new Handover({
        data, store, home: () => "wshome", here: () => "b".repeat(64),
        ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
        roster: () => [], peers: () => [], changed: () => {},
        git: undefined,
        work: {
          gather: async (_d: string, _db: string, _ws: string, _h: boolean, scratch: string) => {
            gatherCall++;
            const at = join(scratch, "mine.jsonl");
            writeFileSync(at, [wtGit, adminGitdir, adminCommon, join(ws, "old.txt")].map((p) => `${JSON.stringify({ path: p })}\n`).join(""));
            const mi = join(scratch, "index.json");
            writeFileSync(mi, JSON.stringify({ sessions: [{ key: "chat:k1", room, at }] }));
            return { index: mi, files: 4, bytes: 0, gits: 0, skipped: 0 };
          },
          place: async () => ({ placed: 0, missing: 0, kept: 0 }),
          drop: async () => {},
          settle: async () => {},
        },
        told: { settle: async () => {} },
        fibers: { now: () => 1_700_000_000_000, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      } as any);
      const answer = ho.answers(() => true);
      const begun = await answer("a".repeat(64), {
        method: "handover.begin", workspace: "wshome", origin: "a".repeat(64), id, keys: ["chat:k1"], ws: "wshome", dataDir: data,
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, "wshome");
      assert.equal(begun.localGits, true);
      await answer("a".repeat(64), { method: "handover.place", workspace: "wshome", origin: "a".repeat(64), id, carry: idx1Hash }, "wshome");
      await answer("a".repeat(64), { method: "handover.rows", workspace: "wshome", origin: "a".repeat(64), id, table: "sessions", rows: [], page: "p1" }, "wshome");
      // Pass 2: place again (idempotent) then prune.
      await answer("a".repeat(64), { method: "handover.place", workspace: "wshome", origin: "a".repeat(64), id, carry: idx1Hash }, "wshome");
      const pruned = await answer("a".repeat(64), { method: "handover.prune", workspace: "wshome", origin: "a".repeat(64), id }, "wshome");
      assert.equal(gatherCall, 1);
      assert.equal(pruned.removed, 1);
      assert.equal(existsSync(wtGit), true);
      assert.equal(existsSync(adminGitdir), true);
      assert.equal(existsSync(adminCommon), true);
      assert.equal(existsSync(join(ws, "old.txt")), false);
      const asideList = readFileSync(join(data, "replica", "handover", "in", id, "aside", "list.txt"), "utf8");
      assert.ok(asideList.includes("old.txt") && !asideList.includes("gitdir") && !asideList.includes("commondir"));
      await ho.settle();
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("D8b R3: pack-refs --all recreates empty refs dir and #dropFiles removes empty dir safely", async () => {
  const base = makeTmp("iw-node-r3-pack-");
  try {
    const data = join(base, "data");
    const room = join(data, "sessions", "chat", "k1");
    const ws = join(room, "workspace");
    const repo = join(ws, "repo");
    const wt = join(ws, "wt");
    initRepo(repo, null, "packrefs");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    git(repo, "pack-refs", "--all");
    rmSync(join(repo, ".git", "refs"), { recursive: true, force: true });
    const admin = join(repo, ".git", "worktrees", "wt");
    rmSync(join(wt, ".git"));
    rmSync(join(admin, "gitdir"));

    const recorded: MadeGit[] = [];
    const r = await rebuildGits(data, join(data, "repos"), {
      dataDir: data,
      gits: [{ dir: wt, remote: "", branch: null, head: "", bundle: null, localAdmin: admin }],
    }, base, async () => { throw new Error("no git"); }, { allowedRooms: [room], made: async (m) => { recorded.push(m); } });
    assert.deepEqual(r, { made: 1, failed: 0, localFailed: 0 });
    assert.equal(existsSync(join(repo, ".git", "refs")), true);
    assert.ok(recorded[0]?.localDirs?.includes(join(repo, ".git", "refs")));
    assert.equal(git(wt, "status", "--short"), "");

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
      const id = "ho-r3-pack";
      await answer("a".repeat(64), {
        method: "handover.begin", workspace: "wshome", origin: "a".repeat(64), id, keys: ["chat:k1"], ws: "wshome", dataDir: data,
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, "wshome");
      const inDir = join(data, "replica", "handover", "in", id);
      mkdirSync(inDir, { recursive: true });
      writeFileSync(join(inDir, "gits.jsonl"), `${JSON.stringify(recorded[0])}\n`);
      await answer("a".repeat(64), { method: "handover.drop", workspace: "wshome", origin: "a".repeat(64), id }, "wshome");
      await ho.settle();
      assert.equal(existsSync(join(repo, ".git", "refs")), false);
      assert.equal(existsSync(join(repo, ".git", "HEAD")), true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("D8b R3: worktree deleted between passes unlinks stale pass-1 pointers directly in #prune", async () => {
  const base = makeTmp("iw-node-r3-del-");
  try {
    const data = join(base, "data");
    const room = join(data, "sessions", "chat", "k1");
    const ws = join(room, "workspace");
    const repo = join(ws, "repo");
    const wt1 = join(ws, "wt1");
    const wt2 = join(ws, "wt2");
    initRepo(repo, null, "del");
    git(repo, "worktree", "add", "-q", "-b", "f1", wt1);
    git(repo, "worktree", "add", "-q", "-b", "f2", wt2);
    const admin1 = join(repo, ".git", "worktrees", "wt1");
    const admin2 = join(repo, ".git", "worktrees", "wt2");
    rmSync(join(wt1, ".git"));
    rmSync(join(admin1, "gitdir"));
    rmSync(join(wt2, ".git"));
    rmSync(join(admin2, "gitdir"));

    const rec: MadeGit[] = [];
    await rebuildGits(data, join(data, "repos"), {
      dataDir: data,
      gits: [
        { dir: wt1, remote: "", branch: null, head: "", bundle: null, localAdmin: admin1 },
        { dir: wt2, remote: "", branch: null, head: "", bundle: null, localAdmin: admin2 },
      ],
    }, base, async () => { throw new Error("no git"); }, { allowedRooms: [room], made: async (m) => { rec.push(m); } });

    const { createHash } = await import("node:crypto");
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const id = "ho-r3-del";
    const inDir = join(data, "replica", "handover", "in", id);
    mkdirSync(join(inDir, "files"), { recursive: true });
    // Add a legacy record omitting `localPtrs` — must remain untouched.
    const legacyWt = join(ws, "legacy-wt");
    mkdirSync(legacyWt, { recursive: true });
    const legacyDotgit = join(legacyWt, ".git");
    writeFileSync(legacyDotgit, `gitdir: ${join(repo, ".git", "worktrees", "legacy-wt")}\n`);
    const legacyRec: MadeGit = { dir: legacyWt, repo: "", branch: null, ref: null, beside: null, localAdmin: join(repo, ".git", "worktrees", "legacy-wt") };
    writeFileSync(join(inDir, "gits.jsonl"), [...rec, legacyRec].map((m) => `${JSON.stringify(m)}\n`).join(""));

    // Pass 2 index only contains `wt2` (`wt1` was deleted on sender) + `plain.txt`.
    const plain = join(ws, "plain.txt");
    writeFileSync(plain, "PLAIN\n");
    const list2 = `${JSON.stringify({ path: plain })}\n`;
    const list2Hash = sha(list2);
    writeFileSync(join(inDir, "files", list2Hash), list2);
    const idx2Json = JSON.stringify({
      v: 2, dataDir: data, sessions: [{ key: "chat:k1", workspace: ws, room, list: list2Hash, files: 1, bytes: 0, at: "" }],
      skipped: [], jobs: [], bundles: {}, files: 1, bytes: 0, agent: null,
      gits: [{ dir: wt2, remote: "", branch: null, head: "", bundle: null, localAdmin: admin2 }],
    });
    const idx2Hash = sha(idx2Json);
    writeFileSync(join(inDir, "files", idx2Hash), idx2Json);

    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    try {
      const ho = new Handover({
        data, store, home: () => "wshome", here: () => "b".repeat(64),
        ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
        roster: () => [], peers: () => [], changed: () => {},
        git: undefined,
        work: {
          gather: async (_d: string, _db: string, _ws: string, _h: boolean, scratch: string) => {
            const at = join(scratch, "mine.jsonl");
            writeFileSync(at, [join(wt2, ".git"), join(admin2, "gitdir"), plain].map((p) => `${JSON.stringify({ path: p })}\n`).join(""));
            const mi = join(scratch, "index.json");
            writeFileSync(mi, JSON.stringify({ sessions: [{ key: "chat:k1", room, at }] }));
            return { index: mi, files: 3, bytes: 0, gits: 0, skipped: 0 };
          },
          place: async () => ({ placed: 0, missing: 0, kept: 0 }),
          drop: async () => {},
          settle: async () => {},
        },
        told: { settle: async () => {} },
        fibers: { now: () => 1_700_000_000_000, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      } as any);
      const answer = ho.answers(() => true);
      await answer("a".repeat(64), {
        method: "handover.begin", workspace: "wshome", origin: "a".repeat(64), id, keys: ["chat:k1"], ws: "wshome", dataDir: data,
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, "wshome");
      await answer("a".repeat(64), { method: "handover.place", workspace: "wshome", origin: "a".repeat(64), id, carry: idx2Hash }, "wshome");
      const pruned = await answer("a".repeat(64), { method: "handover.prune", workspace: "wshome", origin: "a".repeat(64), id }, "wshome");
      assert.equal(pruned.removed, 2);
      assert.equal(existsSync(join(wt1, ".git")), false);
      assert.equal(existsSync(join(admin1, "gitdir")), false);
      assert.equal(existsSync(join(wt2, ".git")), true);
      assert.equal(existsSync(join(admin2, "gitdir")), true);
      assert.equal(existsSync(plain), true);
      assert.equal(existsSync(legacyDotgit), true);
      assert.equal(existsSync(join(inDir, "aside", "list.txt")), false);
      await ho.settle();
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("D8b R4: external worktree with allowedRooms + bundle and Windows mixed-case pathKey", async () => {
  assert.equal(
    pathKey("C:\\Data\\Sessions\\Chat\\K1", true),
    pathKey("c:/data/sessions/chat/k1/", true),
  );
  assert.notEqual(
    pathKey("C:\\Data\\Sessions\\Chat\\K12", true),
    pathKey("C:\\Data\\Sessions\\Chat\\K1", true),
  );

  const base = makeTmp("iw-node-r4-ext-");
  try {
    const data = join(base, "data");
    const room = join(data, "sessions", "chat", "k1");
    const ws = join(room, "workspace");
    const remote = join(base, "remote.git");
    const seed = join(base, "seed");
    const reposDir = join(data, "repos");
    const repoCache = join(reposDir, "demo");
    const fromDir = join(base, "from");
    mkdirSync(reposDir, { recursive: true });
    mkdirSync(fromDir, { recursive: true });
    initRepo(seed, remote, "base");
    git(reposDir, "clone", "-q", remote, repoCache);

    // Add an unpushed commit and export it as a carried bundle.
    writeFileSync(join(seed, "unpushed.txt"), "BUNDLE-OK\n");
    git(seed, "add", "unpushed.txt");
    git(seed, "commit", "-q", "-m", "unpushed");
    const unpushedSha = git(seed, "rev-parse", "HEAD");
    const bundleTmp = join(base, "tmp.bundle");
    git(seed, "bundle", "create", bundleTmp, "HEAD");
    const { createHash } = await import("node:crypto");
    const bundleBytes = readFileSync(bundleTmp);
    const bundleHash = createHash("sha256").update(bundleBytes).digest("hex");
    writeFileSync(join(fromDir, bundleHash), bundleBytes);

    const wt = join(ws, "ext-wt");
    mkdirSync(wt, { recursive: true });
    const r = await rebuildGits(
      data,
      reposDir,
      {
        dataDir: data,
        gits: [{ dir: wt, remote, branch: null, head: unpushedSha, bundle: bundleHash }],
      },
      fromDir,
      gitAsync,
      { allowedRooms: [room], clone: false },
    );
    assert.deepEqual(r, { made: 1, failed: 0, localFailed: 0 });
    assert.equal(git(wt, "rev-parse", "HEAD"), unpushedSha);
    assert.equal(git(wt, "show", "HEAD:unpushed.txt"), "BUNDLE-OK");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("D8b R4: local to external worktree switch fails closed with and without git", async () => {
  const base = makeTmp("iw-node-r4-l2e-");
  try {
    const data = join(base, "data");
    const room = join(data, "sessions", "chat", "k1");
    const ws = join(room, "workspace");
    const repo = join(ws, "repo");
    const wt = join(ws, "wt");
    initRepo(repo, null, "l2e");
    git(repo, "worktree", "add", "-q", "-b", "feat", wt);
    const headSha = git(wt, "rev-parse", "HEAD");
    const admin = join(repo, ".git", "worktrees", "wt");

    // Direct `rebuildGits` guard.
    const direct = await rebuildGits(
      data,
      join(data, "repos"),
      {
        dataDir: data,
        gits: [{ dir: wt, remote: "https://example.com/repo.git", branch: null, head: headSha, bundle: null }],
      },
      base,
      gitAsync,
      { allowedRooms: [room], priorLocalDirs: new Set([pathKey(wt)]) },
    );
    assert.deepEqual(direct, { made: 0, failed: 1, localFailed: 1 });

    // `Handover.place` with and without `git`.
    const { createHash } = await import("node:crypto");
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    try {
      for (const withGit of [false, true]) {
        const id = withGit ? "ho-r4-l2e-wg" : "ho-r4-l2e-ng";
        const inDir = join(data, "replica", "handover", "in", id);
        mkdirSync(join(inDir, "files"), { recursive: true });
        writeFileSync(
          join(inDir, "gits.jsonl"),
          `${JSON.stringify({ dir: wt, repo: "", branch: null, ref: null, beside: null, localAdmin: admin, localPtrs: [join(wt, ".git")] })}\n`,
        );
        const idxJson = JSON.stringify({
          v: 2, dataDir: data, sessions: [], skipped: [], jobs: [], bundles: {}, files: 0, bytes: 0, agent: null,
          gits: [{ dir: wt, remote: "https://example.com/repo.git", branch: null, head: headSha, bundle: null }],
        });
        const idxHash = sha(idxJson);
        writeFileSync(join(inDir, "files", idxHash), idxJson);

        const ho = new Handover({
          data, store, home: () => "wshome", here: () => "b".repeat(64),
          ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
          roster: () => [], peers: () => [], changed: () => {},
          git: withGit ? gitAsync : undefined,
          work: {
            gather: async () => ({ index: "", files: 0, bytes: 0, gits: 0, skipped: 0 }),
            place: async () => ({ placed: 0, missing: 0, kept: 0 }),
            drop: async () => {},
            settle: async () => {},
          },
          told: { settle: async () => {} },
          fibers: { now: () => 1_700_000_000_000, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
        } as any);
        const answer = ho.answers(() => true);
        await answer("a".repeat(64), {
          method: "handover.begin", workspace: "wshome", origin: "a".repeat(64), id, keys: ["chat:k1"], ws: "wshome", dataDir: data,
          accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
        }, "wshome");
        await assert.rejects(
          () => answer("a".repeat(64), { method: "handover.place", workspace: "wshome", origin: "a".repeat(64), id, carry: idxHash }, "wshome"),
          /没能带上它的文件|git worktree rebuild failed/,
        );
        await ho.settle();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("D8b R4: #prune keeps named immutable so empty refs dir is removed when HEAD is pruned and kept when HEAD is named", async () => {
  const base = makeTmp("iw-node-r4-refs-");
  try {
    const { createHash } = await import("node:crypto");
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const store = Store.open(join(base, "stillfail.db"), join(base, "archive"));
    try {
      for (const keepHeadNamed of [false, true]) {
        const data = join(base, keepHeadNamed ? "data-keep" : "data-drop");
        const room = join(data, "sessions", "chat", "k1");
        const ws = join(room, "workspace");
        const repo = join(ws, "repo");
        const wt = join(ws, "wt");
        initRepo(repo, null, "r4refs");
        git(repo, "worktree", "add", "-q", "-b", "feat", wt);
        git(repo, "pack-refs", "--all");
        rmSync(join(repo, ".git", "refs"), { recursive: true, force: true });
        const admin = join(repo, ".git", "worktrees", "wt");
        rmSync(join(wt, ".git"));
        rmSync(join(admin, "gitdir"));

        const rec: MadeGit[] = [];
        await rebuildGits(data, join(data, "repos"), {
          dataDir: data,
          gits: [{ dir: wt, remote: "", branch: null, head: "", bundle: null, localAdmin: admin }],
        }, base, async () => { throw new Error("no git"); }, { allowedRooms: [room], made: async (m) => { rec.push(m); } });
        const refsDir = join(repo, ".git", "refs");
        const repoHead = join(repo, ".git", "HEAD");
        assert.equal(existsSync(refsDir), true);

        const id = keepHeadNamed ? "ho-r4-keep" : "ho-r4-drop";
        const inDir = join(data, "replica", "handover", "in", id);
        mkdirSync(join(inDir, "files"), { recursive: true });
        writeFileSync(join(inDir, "gits.jsonl"), `${JSON.stringify(rec[0])}\n`);
        const namedEntries = keepHeadNamed ? [{ path: repoHead }] : [];
        const listText = namedEntries.map((x) => `${JSON.stringify(x)}\n`).join("");
        const listHash = sha(listText);
        writeFileSync(join(inDir, "files", listHash), listText);
        const idxJson = JSON.stringify({
          v: 2, dataDir: data, sessions: [{ key: "chat:k1", workspace: ws, room, list: listHash, files: namedEntries.length, bytes: 0, at: "" }],
          skipped: [], jobs: [], bundles: {}, files: namedEntries.length, bytes: 0, agent: null, gits: [],
        });
        const idxHash = sha(idxJson);
        writeFileSync(join(inDir, "files", idxHash), idxJson);

        const ho = new Handover({
          data, store, home: () => "wshome", here: () => "b".repeat(64),
          ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
          roster: () => [], peers: () => [], changed: () => {},
          git: undefined,
          work: {
            gather: async (_d: string, _db: string, _ws: string, _h: boolean, scratch: string) => {
              const at = join(scratch, "mine.jsonl");
              writeFileSync(at, `${JSON.stringify({ path: repoHead })}\n`);
              const mi = join(scratch, "index.json");
              writeFileSync(mi, JSON.stringify({ sessions: [{ key: "chat:k1", room, at }] }));
              return { index: mi, files: 1, bytes: 0, gits: 0, skipped: 0 };
            },
            place: async () => ({ placed: 0, missing: 0, kept: 0 }),
            drop: async () => {},
            settle: async () => {},
          },
          told: { settle: async () => {} },
          fibers: { now: () => 1_700_000_000_000, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
        } as any);
        const answer = ho.answers(() => true);
        await answer("a".repeat(64), {
          method: "handover.begin", workspace: "wshome", origin: "a".repeat(64), id, keys: ["chat:k1"], ws: "wshome", dataDir: data,
          accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
        }, "wshome");
        await answer("a".repeat(64), { method: "handover.place", workspace: "wshome", origin: "a".repeat(64), id, carry: idxHash }, "wshome");
        await answer("a".repeat(64), { method: "handover.prune", workspace: "wshome", origin: "a".repeat(64), id }, "wshome");
        if (keepHeadNamed) {
          assert.equal(existsSync(repoHead), true);
          assert.equal(existsSync(refsDir), true);
        } else {
          assert.equal(existsSync(repoHead), false);
          assert.equal(existsSync(refsDir), false);
        }
        await ho.settle();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
