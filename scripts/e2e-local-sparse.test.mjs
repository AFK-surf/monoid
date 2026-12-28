import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const script = readFileSync(new URL("./e2e-local.sh", import.meta.url), "utf8");
const checkout = script.match(/^checkout_source\(\) \{[^]*?^\}/m)[0];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const full = join(dir, "full"), origin = join(dir, "origin");
  const dest = join(dir, "dest"), ready = join(dir, "stillfail.ready");
  // Git hooks export the caller's repository and index. Keep all writes inside the fixture.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const commit = (cwd, value) => {
    writeFileSync(join(cwd, "keep/file"), value);
    git(cwd, "add", "keep/file");
    git(cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", value);
  };
  git(dir, "init", "-q", full);
  mkdirSync(join(full, "keep"));
  mkdirSync(join(full, "omit"));
  writeFileSync(join(full, "omit/file"), "unavailable");
  git(full, "add", "omit/file");
  commit(full, "one");
  function sync(src, sparse) {
    const want = git(src, "rev-parse", "HEAD");
    const worktrees = git(src, "worktree", "list", "--porcelain");
    const mtime = () => statSync(join(src, ".git"), { bigint: true }).mtimeNs;
    const before = mtime();
    const run = spawnSync("bash", ["-ec", 'die() { echo "e2e: $*" >&2; exit 1; }\n' + checkout + '\ncheckout_source "$1"', "test", want], {
      cwd: dir, encoding: "utf8",
      env: { ...env, SF_SRC: src, E: dest, WORK: dir, GIT_ALLOW_PROTOCOL: sparse ? "" : "file" },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
    assert.equal(mtime(), before);
    assert.equal(git(src, "worktree", "list", "--porcelain"), worktrees);
    assert.equal(git(src, "status", "--porcelain"), "");
    assert.equal(git(dest, "rev-parse", "HEAD"), want);
    assert.equal(git(dest, "ls-files", "-m"), "");
    assert.equal(git(dest, "ls-files", "-s"), git(src, "ls-files", "-s"));
  }
  return { dir, full, origin, dest, ready, env, git, commit, sync };
}

for (const sparse of [true, false]) {
  test(`E2E checks out and updates a read-only ${sparse ? "sparse" : "full"} source`, (t) => {
    const { dir, full, origin, dest, ready, env, git, commit, sync } = fixture(t);
    const src = sparse ? join(dir, "sparse") : full;
    if (sparse) {
      git(dir, "clone", "-q", "--bare", full, origin);
      git(origin, "config", "uploadpack.allowFilter", "true");
      git(dir, "clone", "-q", "--filter=blob:none", "--no-checkout", pathToFileURL(origin).href, src);
      git(src, "sparse-checkout", "set", "--cone", "keep");
      git(src, "checkout", "-q", "HEAD");
      rmSync(origin, { recursive: true });
      const old = spawnSync("git", ["clone", "-q", "--depth", "1", pathToFileURL(src).href, "old"], { cwd: dir, env, encoding: "utf8" });
      assert.notEqual(old.status, 0);
      assert.match(old.stderr, /promisor remote|missing blob|unable to read/i);
    }
    for (const value of ["one", "two"]) {
      if (value === "two") {
        commit(src, value);
        writeFileSync(ready, "one");
      }
      sync(src, sparse);
      assert.equal(readFileSync(join(dest, "keep/file"), "utf8"), value);
      assert.equal(existsSync(join(dest, "omit/file")), !sparse);
      assert.equal(existsSync(ready), false);
    }
  });
}

test("switching back to a full source at the same commit drops sparse state and the install marker", (t) => {
  const { dir, full, dest, ready, git, sync } = fixture(t);
  const src = join(dir, "sparse");
  git(dir, "clone", "-q", full, src);
  git(src, "sparse-checkout", "set", "--cone", "keep");
  sync(src, true);
  assert.ok(!existsSync(join(dest, "omit/file")));
  writeFileSync(ready, git(src, "rev-parse", "HEAD"));
  sync(full, false);
  assert.equal(readFileSync(join(dest, "omit/file"), "utf8"), "unavailable");
  assert.ok(!existsSync(join(dest, ".git/objects/info/alternates")));
  assert.doesNotMatch(git(dest, "config", "--local", "--list"), /^core\.sparsecheckout=true$/im);
  assert.ok(!existsSync(ready));
});

test("a new sparse selection at the same commit updates the working tree", (t) => {
  const { full, dest, git, sync } = fixture(t);
  git(full, "sparse-checkout", "set", "--cone", "keep");
  sync(full, true);
  assert.ok(existsSync(join(dest, "keep/file")));
  assert.ok(!existsSync(join(dest, "omit/file")));
  git(full, "sparse-checkout", "set", "--cone", "omit");
  sync(full, true);
  assert.ok(!existsSync(join(dest, "keep/file")));
  assert.ok(existsSync(join(dest, "omit/file")));
});

test("a linked source uses its own sparse rules and the common object store", (t) => {
  const { dir, full, dest, git, sync } = fixture(t);
  const linked = join(dir, "linked");
  git(full, "worktree", "add", "-q", "--detach", linked, "HEAD");
  git(linked, "sparse-checkout", "set", "--cone", "keep");
  sync(linked, true);
  assert.equal(readFileSync(join(dest, "keep/file"), "utf8"), "one");
  assert.ok(!existsSync(join(dest, "omit/file")));
  assert.ok(existsSync(join(full, "omit/file")));
});
