// scripts/git-history.sh against a stand-in git that fails or hangs as stalled libcurl/TLS fetches do:
// what it passes to git, how it bounds each attempt with with-timeout.sh, how it handles --tags and PLAN_RANGE,
// how often it retries, and the exit status it returns. No network, no long waits (retry delays of 0 s).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("three failed attempts return the last real exit status", (t) => {
  const f = setupFakeGit(t, `if [ "$n" -eq 1 ]; then exit 128; fi
if [ "$n" -eq 2 ]; then exit 124; fi
exit 42`, { shallow: false });
  const r = run(f.git, ["main"]);
  assert.equal(r.status, 42);
  assert.equal(readLines(f.log).length, 3);
  assert.match(r.stderr, /git-history\.sh: git fetch failed \(exit 42\) after 3 attempts/);
});

// A real shallow clone: the server must know the checked-out commit even when main does not.
function history(t) {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "origin");
  const cwd = join(dir, "checkout");
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file", GIT_HISTORY_RETRY_DELAYS: "0 0" };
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
  const root = commit();
  let main = root;
  for (let i = 0; i < 66; i++) main = commit(main);
  git(repo, "update-ref", "refs/heads/main", main);
  const clone = (head, shallow = true) => {
    git(repo, "update-ref", "refs/heads/topic", head);
    git(dir, "clone", "-q", "--no-tags", ...(shallow ? ["--depth=1"] : []), "-b", "topic", pathToFileURL(repo).href, cwd);
  };
  const local = (...args) => git(cwd, ...args);
  const fetch = (extra = {}) => spawnSync("bash", [script, "--bounded", "main"],
    { cwd, encoding: "utf8", env: { ...env, ...extra } });
  return { clone, commit, local, fetch, root, main, repo, git };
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
  let side = h.main;
  for (let i = 0; i < 66; i++) side = h.commit(side);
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
