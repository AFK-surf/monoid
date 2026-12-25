// scripts/git-history.sh against a stand-in git that fails or hangs as stalled libcurl/TLS fetches do:
// what it passes to git, how it bounds each attempt with with-timeout.sh, how it handles --tags and PLAN_RANGE,
// how often it retries, and the exit status it returns. No network, no long waits (retry delays of 0 s).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("./git-history.sh", import.meta.url));

function setupFakeGit(t, fetchBody, { shallow = true, hasPlanBase = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "git-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gitDir = join(dir, ".git");
  mkdirSync(gitDir);
  if (shallow) writeFileSync(join(gitDir, "shallow"), "0000000000000000000000000000000000000000\n");
  const log = join(dir, "calls");
  const count = join(dir, "count");
  const git = join(dir, "git");
  writeFileSync(count, "0");
  writeFileSync(git, `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--git-dir" ]; then
  printf '%s\\n' "${gitDir}"
  exit 0
fi
if [ "$1" = "rev-parse" ] && [ "$2" = "--git-path" ]; then
  printf '%s/%s\\n' "${gitDir}" "$3"
  exit 0
fi
if [ "$1" = "cat-file" ] && [ "$2" = "-e" ]; then
  exit ${hasPlanBase ? 0 : 1}
fi
n=$(($(cat "${count}") + 1)); echo "$n" > "${count}"
printf '%s\\n' "$*" >> "${log}"
${fetchBody}
`);
  chmodSync(git, 0o755);
  return { dir, gitDir, git, log };
}

function readLines(path) {
  try { return readFileSync(path, "utf8").trim().split("\n").filter(Boolean); } catch { return []; }
}

function run(git, args = [], envExtra = {}) {
  const env = { ...process.env, GIT_BIN: git, GIT_HISTORY_RETRY_DELAYS: "0 0", ...envExtra };
  delete env.PLAN_RANGE;
  if ("PLAN_RANGE" in envExtra) env.PLAN_RANGE = envExtra.PLAN_RANGE;
  return spawnSync("bash", [script, ...args], { encoding: "utf8", env });
}

test("clean first try deepens shallow checkout once with low-speed bounds and no noise", (t) => {
  const f = setupFakeGit(t, `:`);
  const r = run(f.git, ["main"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
  assert.deepEqual(readLines(f.log), [
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --unshallow --filter=blob:none --no-tags origin HEAD +refs/heads/main:refs/remotes/origin/main",
  ]);
});

test("first-try hang is killed by timeout (exit 124) and succeeds on retry", (t) => {
  const f = setupFakeGit(t, `if [ "$n" -le 1 ]; then
  sleep 10
fi`);
  const r = run(f.git, ["main"], { GIT_HISTORY_TIMEOUT_SEC: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(readLines(f.log).length, 2);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 124\), attempt 1; retrying in 0s/);
});

test("--tags and missing PLAN_RANGE base run both bounded fetches and retry if PLAN_RANGE fetch hangs", (t) => {
  const f = setupFakeGit(t, `if [ "$n" -eq 2 ]; then
  sleep 10
fi`, { shallow: false, hasPlanBase: false });
  const r = run(f.git, ["--tags", "main"], {
    GIT_HISTORY_TIMEOUT_SEC: "1",
    PLAN_RANGE: "deadbeef1234..HEAD",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(readLines(f.log), [
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --filter=blob:none --tags origin HEAD +refs/heads/main:refs/remotes/origin/main",
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --no-tags --depth=1 origin deadbeef1234",
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --filter=blob:none --tags origin HEAD +refs/heads/main:refs/remotes/origin/main",
    "-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --no-tags --depth=1 origin deadbeef1234",
  ]);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 124\), attempt 1; retrying in 0s/);
});

test("a fetch stopped at its limit (exit 124) leaves no stale shallow.lock for the retry", (t) => {
  const f = setupFakeGit(t, `lock="${"$"}(dirname "$0")/.git/shallow.lock"
if [ -e "$lock" ]; then
  echo "fatal: Unable to create '$lock': File exists." >&2
  exit 128
fi
if [ "$n" -le 1 ]; then : > "$lock"; exit 124; fi`);
  const r = run(f.git, ["main"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readLines(f.log).length, 2);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 124\), attempt 1; retrying in 0s/);
  assert.equal(existsSync(join(f.gitDir, "shallow.lock")), false);
});

test("a fetch failing otherwise (exit 128) leaves another git's shallow.lock alone", (t) => {
  const f = setupFakeGit(t, `exit 128`);
  writeFileSync(join(f.gitDir, "shallow.lock"), "");
  const r = run(f.git, ["main"]);
  assert.equal(r.status, 128);
  assert.equal(readLines(f.log).length, 3);
  assert.equal(existsSync(join(f.gitDir, "shallow.lock")), true);
});

test("three failed attempts return the last real exit status", (t) => {
  const f = setupFakeGit(t, `if [ "$n" -eq 1 ]; then exit 128; fi
if [ "$n" -eq 2 ]; then exit 124; fi
exit 42`, { shallow: false });
  const r = run(f.git, ["main"]);
  assert.equal(r.status, 42);
  assert.equal(readLines(f.log).length, 3);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 42\) after 3 attempts/);
});

const hookFreeEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

// A real shallow clone: the server must know the checked-out commit even when main does not.
function history(t) {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "origin");
  const cwd = join(dir, "checkout");
  const env = { ...hookFreeEnv(), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file", GIT_HISTORY_RETRY_DELAYS: "0 0" };
  delete env.PLAN_RANGE;
  const git = (where, ...args) => {
    const r = spawnSync("git", ["-c", "user.name=Lin", "-c", "user.email=lin@example.com", ...args],
      { cwd: where, env, encoding: "utf8", input: "" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "config", "uploadpack.allowFilter", "true");
  const tree = git(repo, "mktree");
  let n = 0;
  const commit = (...parents) => git(repo, "commit-tree", tree, "-m", String(++n), ...parents.flatMap(p => ["-p", p]));
  const commitChain = (from, count) => {
    const tmpRef = "refs/tmp/chain";
    const lines = [];
    for (let i = 0; i < count; i++) {
      const msg = String(++n);
      lines.push(`commit ${tmpRef}`);
      lines.push(`mark :${i + 1}`);
      lines.push(`author Lin <lin@example.com> 1700000000 +0000`);
      lines.push(`committer Lin <lin@example.com> 1700000000 +0000`);
      lines.push(`data ${Buffer.byteLength(msg)}\n${msg}`);
      if (i === 0) {
        if (from) lines.push(`from ${from}`);
      } else {
        lines.push(`from :${i}`);
      }
      lines.push("");
    }
    const r = spawnSync("git", ["fast-import", "--quiet"], { cwd: repo, env, input: lines.join("\n"), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const tip = git(repo, "rev-parse", tmpRef);
    git(repo, "update-ref", "-d", tmpRef);
    return tip;
  };
  const root = commit();
  const main = commitChain(root, 66);
  git(repo, "update-ref", "refs/heads/main", main);
  const clone = (head, shallow = true) => {
    git(repo, "update-ref", "refs/heads/topic", head);
    git(dir, "clone", "-q", "--no-tags", ...(shallow ? ["--depth=1"] : []), "-b", "topic", pathToFileURL(repo).href, cwd);
  };
  const local = (...args) => git(cwd, ...args);
  const fetch = (extra = {}) => spawnSync("bash", [script, "--bounded", "main"],
    { cwd, encoding: "utf8", env: { ...env, ...extra } });
  const fetchUndone = (extra = {}) => spawnSync("bash", [script, "--undone", "main"],
    { cwd, encoding: "utf8", env: { ...env, ...extra } });
  return { clone, commit, commitChain, local, fetch, fetchUndone, root, main, repo, git };
}

test("a recent branch fetches the checked-out SHA and main, and keeps the shallow boundary", t => {
  const h = history(t);
  h.clone(h.commit(h.main));
  const r = h.fetch({ PLAN_RANGE: "HEAD^1..HEAD" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /depth 64/);
  assert.equal(h.local("rev-parse", "--is-shallow-repository"), "true");
  assert.equal(h.local("rev-list", "--count", "origin/main"), "64");
  assert.equal(h.local("rev-list", "--count", "HEAD"), "65");
  assert.equal(h.local("merge-base", "HEAD", "origin/main"), h.main);
});

test("a branch older than the window needs full history", t => {
  const h = history(t);
  h.clone(h.commit(h.root));
  const r = h.fetch();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(h.local("rev-parse", "--is-shallow-repository"), "false");
  assert.equal(h.local("merge-base", "HEAD", "origin/main"), h.root);
});

test("a visible common ancestor cannot hide a better one behind a shallow second parent", t => {
  const h = history(t);
  const side = h.commitChain(h.main, 66);
  const visible = h.git(h.repo, "rev-parse", "main^");
  const head = h.commit(visible, side);
  h.clone(head);
  h.local("fetch", "-q", "--depth=64", "--filter=blob:none", "--no-tags", "origin", head, "+refs/heads/main:refs/remotes/origin/main");
  assert.equal(h.local("merge-base", "HEAD", "origin/main"), visible);
  const r = h.fetch();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /fetching full history/);
  assert.equal(h.local("merge-base", "HEAD", "origin/main"), h.main);
});

test("fetch the exact queue base outside main and reject an unavailable base", t => {
  const h = history(t);
  const base = h.commit(h.root);
  h.git(h.repo, "update-ref", "refs/heads/queue", base);
  h.clone(h.commit(h.main));
  const r = h.fetch({ PLAN_RANGE: base + "..HEAD" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(h.local("rev-parse", "--verify", base + "^{tree}"), h.local("rev-parse", "HEAD^{tree}"));
  assert.notEqual(h.fetch({ PLAN_RANGE: "a".repeat(40) + "..HEAD" }).status, 0);
});

test("a complete checkout stays complete and a network failure exhausts retries", t => {
  const h = history(t);
  h.clone(h.commit(h.main), false);
  const r = h.fetch();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(h.local("rev-parse", "--is-shallow-repository"), "false");
  h.local("remote", "set-url", "origin", join(h.repo, "missing"));
  const failed = h.fetch();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /after 3 attempts/);
});

test("a visible range base outside HEAD's ancestry requires the full graph for word checks", t => {
  const h = history(t);
  const parent = h.git(h.repo, "rev-parse", "main^");
  h.clone(h.commit(parent));
  const r = h.fetch({ PLAN_RANGE: h.main + "..HEAD", GIT_HISTORY_REQUIRE_ANCESTOR: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /fetching full history/);
  assert.equal(h.local("rev-parse", "--is-shallow-repository"), "false");
  assert.equal(h.local("merge-base", h.main, "HEAD"), parent);
});

function datedHistory(t) {
  const dir = mkdtempSync(join(tmpdir(), "history-undone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "origin");
  const cwd = join(dir, "checkout");
  const env = {
    ...hookFreeEnv(),
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_HISTORY_RETRY_DELAYS: "0 0",
  };
  delete env.PLAN_RANGE;
  delete env.GITHUB_REF;
  const git = (where, extraEnv, ...args) => {
    const r = spawnSync("git", ["-c", "user.name=Lin", "-c", "user.email=lin@example.com", ...args],
      { cwd: where, env: { ...env, ...extraEnv }, encoding: "utf8", input: "" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(dir, {}, "init", "-q", "-b", "main", repo);
  git(repo, {}, "config", "uploadpack.allowFilter", "true");
  const now = Math.floor(Date.now() / 1000);
  const commitFile = (rel, body, ts, parents) => {
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, env, input: body, encoding: "utf8" });
    assert.equal(blob.status, 0, blob.stderr);
    const parentTree = parents.length ? [parents[0]] : [];
    let entries = [];
    if (parentTree.length) {
      entries = git(repo, {}, "ls-tree", "-r", parentTree[0]).split("\n").filter(Boolean);
    }
    const others = entries.filter((e) => !e.endsWith("\t" + rel));
    const idx = join(dir, "tmp-idx");
    if (existsSync(idx)) rmSync(idx);
    const rIdx = spawnSync("git", ["update-index", "--index-info"], {
      cwd: repo,
      env: { ...env, GIT_INDEX_FILE: idx },
      input: [...others, `100644 blob ${blob.stdout.trim()}\t${rel}`].join("\n") + "\n",
      encoding: "utf8",
    });
    assert.equal(rIdx.status, 0, rIdx.stderr);
    const tree = git(repo, { GIT_INDEX_FILE: idx }, "write-tree");
    const stamp = `${ts} +0000`;
    return git(repo, { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp }, "commit-tree", tree, "-m", rel, ...parents.flatMap((p) => ["-p", p]));
  };
  const c0 = commitFile("a.txt", "0\n", now - 6 * 86400, []);
  const c1 = commitFile("a.txt", "1\n", now - 4 * 86400, [c0]);
  const c2 = commitFile("a.txt", "2\n", now - 3 * 86400, [c1]);
  const c3 = commitFile("a.txt", "3\n", now - 3600, [c2]);
  git(repo, {}, "update-ref", "refs/heads/main", c3);
  const clone = (head) => {
    git(repo, {}, "update-ref", "refs/heads/topic", head);
    git(dir, {}, "clone", "-q", "--no-tags", "--depth=1", "-b", "topic", pathToFileURL(repo).href, cwd);
  };
  const local = (...args) => git(cwd, {}, ...args);
  const fetchUndone = (extra = {}) => spawnSync("bash", [script, "--undone", "main"],
    { cwd, encoding: "utf8", env: { ...env, ...extra } });
  return { dir, repo, cwd, now, c0, c1, c2, c3, commitFile, clone, local, fetchUndone, git };
}

test("--undone keeps shallow history when reachable boundaries are strictly older than base_ct - 2d", (t) => {
  const h = datedHistory(t);
  const head = h.commitFile("b.txt", "ok\n", h.now - 1800, [h.c3]);
  h.clone(head);
  const r = h.fetchUndone({
    PLAN_RANGE: `${h.c3}..${head}`,
    GIT_HISTORY_UNDONE_SINCE: `@${h.now - 3 * 86400}`,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /verified undone window/);
  assert.equal(h.local("rev-parse", "--is-shallow-repository"), "true");
  assert.equal(h.local("merge-base", "HEAD", "origin/main"), h.c3);
  const boundaryCt = Number(h.local("log", "-1", "--format=%ct", h.local("rev-list", "--max-parents=0", "origin/main")));
  const baseCt = Number(h.local("log", "-1", "--format=%ct", h.c3));
  assert.ok(boundaryCt < baseCt - 2 * 86400, `expected ${boundaryCt} < ${baseCt - 2 * 86400}`);
});

test("--undone fails open to full history when a reachable boundary equals or exceeds base_ct - 2d", (t) => {
  for (const offset of [0, 60]) {
    const h = datedHistory(t);
    const baseCt = h.now - 3600;
    const eqTip = h.commitFile("eq.txt", "eq\n", baseCt - 2 * 86400 + offset, [h.c0]);
    const main = h.commitFile("main.txt", "main\n", baseCt, [eqTip]);
    h.git(h.repo, {}, "update-ref", "refs/heads/main", main);
    const head = h.commitFile("topic.txt", "t\n", h.now - 1800, [main]);
    h.clone(head);
    const r = h.fetchUndone({
      PLAN_RANGE: `${main}..${head}`,
      GIT_HISTORY_UNDONE_SINCE: `@${baseCt - 2 * 86400}`,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /fetching full history/);
    assert.equal(h.local("rev-parse", "--is-shallow-repository"), "false");
    assert.equal(h.local("merge-base", "HEAD", "origin/main"), main);
  }
});

test("--undone fails open for changelog inputs, PLAN_RANGE=all, and refs/heads/main", (t) => {
  for (const [label, extra, file] of [
    ["docs/releases", {}, "docs/releases/0.1.9.md"],
    ["scripts/changelog.ts", {}, "scripts/changelog.ts"],
    ["PLAN_RANGE=all", { PLAN_RANGE: "all" }, "b.txt"],
    ["main ref", { GITHUB_REF: "refs/heads/main" }, "b.txt"],
  ]) {
    const h = datedHistory(t);
    const head = h.commitFile(file, "x\n", h.now - 1800, [h.c3]);
    h.clone(head);
    const r = h.fetchUndone({
      GIT_HISTORY_UNDONE_SINCE: `@${h.now - 3 * 86400}`,
      ...extra,
    });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.equal(h.local("rev-parse", "--is-shallow-repository"), "false", label);
  }
});
