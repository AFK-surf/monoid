import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));

test("rates-said.sh inspects commit history locally via git without /compare or /commits REST calls", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rates-said-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoDir = join(dir, "repo"), binDir = join(dir, "bin");
  const summary = join(dir, "summary.md"), ghLog = join(dir, "gh-calls.log");
  mkdirSync(repoDir); mkdirSync(binDir);

  const g = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(join(repoDir, rel)), { recursive: true });
    writeFileSync(join(repoDir, rel), text);
  };
  g("init", "-q");
  g("config", "user.email", "lin@example.com");
  g("config", "user.name", "Lin");
  g("config", "commit.gpgsign", "false");
  put("apps/mbui/src/sfapp/switches_still_wbtest.mbt", "v0\n");
  put("apps/mbui/src/sfapp/other.mbt", "v0\n");
  put("docs/note.md", "v0\n");
  g("add", "-A"); g("commit", "-qm", "base green");
  const baseSha = g("rev-parse", "HEAD");

  put("docs/note.md", "v1\n");
  g("add", "-A"); g("commit", "-qm", "docs: unrelated");
  const docsSha = g("rev-parse", "HEAD");

  put("apps/mbui/src/sfapp/other.mbt", "v1\n");
  g("add", "-A"); g("commit", "-qm", "fix(sfapp): touch dir");
  const dirSha = g("rev-parse", "HEAD");

  put("apps/mbui/src/sfapp/switches_still_wbtest.mbt", "v1\n");
  g("add", "-A"); g("commit", "-qm", "fix(sfapp): touch failing test");
  const fileSha = g("rev-parse", "HEAD");

  writeFileSync(join(binDir, "gh"), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> ${JSON.stringify(ghLog)}
if [ "$1" = "api" ]; then
  shift
  endpoint=""
  for a in "$@"; do
    case "$a" in
      repos/*) endpoint="$a"; break ;;
    esac
  done
  case "$endpoint" in
    repos/org/repo/actions/runs/999)
      echo "2026-12-01T04:00:00Z" ;;
    repos/org/repo/actions/runs/999/jobs*)
      printf '101\\tnative (app switches part 1/4)\\n' ;;
    repos/org/repo/actions/jobs/101/logs)
      echo "2026-12-01T04:00:05Z [stillfail/sfapp] test switches_still_wbtest.mbt:0 (screen 1) failed: boom" ;;
    repos/org/repo/compare/*|repos/org/repo/commits/*)
      echo "forbidden REST call: $endpoint" >&2
      exit 99 ;;
    *)
      echo "unexpected gh api: $endpoint" >&2
      exit 98 ;;
  esac
elif [ "$1" = "run" ] && [ "$2" = "list" ]; then
  echo ${JSON.stringify(baseSha)}
else
  echo "unexpected gh: $*" >&2
  exit 97
fi
`);
  chmodSync(join(binDir, "gh"), 0o755);

  const run = spawnSync("bash", [join(root, "scripts/rates-said.sh"), "mbui-check"], {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "org/repo",
      GITHUB_RUN_ID: "999",
      GITHUB_SHA: fileSha,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const md = readFileSync(summary, "utf8");
  const fileLine = `- ${fileSha.slice(0, 9)} fix(sfapp): touch failing test (likeliest: touched switches_still_wbtest.mbt)`;
  const dirLine = `- ${dirSha.slice(0, 9)} fix(sfapp): touch dir (likeliest: changed apps/mbui/src/sfapp)`;
  const docsLine = `- ${docsSha.slice(0, 9)} docs: unrelated`;
  assert.ok(md.includes(fileLine), md);
  assert.ok(md.includes(dirLine), md);
  assert.ok(md.includes(docsLine), md);
  assert.ok(md.indexOf(fileLine) < md.indexOf(docsLine), "likeliest commits must precede unrelated commits");
  assert.ok(md.indexOf(dirLine) < md.indexOf(docsLine), "dir-matched commits must precede unrelated commits");
  const calls = readFileSync(ghLog, "utf8");
  assert.doesNotMatch(calls, /\/compare\/|\/commits\/|run view/);
});

test("rates-said.sh deepens a shallow clone via blobless fetch without lazy rename blob fetches", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rates-said-shallow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const originDir = join(dir, "origin.git"), seedDir = join(dir, "seed"), cloneDir = join(dir, "clone"), binDir = join(dir, "bin");
  const summary = join(dir, "summary.md"), trace = join(dir, "git-trace2.log");
  mkdirSync(originDir); mkdirSync(seedDir); mkdirSync(binDir);

  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const put = (cwd: string, rel: string, text: string) => {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  };
  g(originDir, "init", "--bare", "-q", "--initial-branch=main");
  g(originDir, "config", "uploadpack.allowFilter", "true");
  g(originDir, "config", "uploadpack.allowAnySHA1InWant", "true");

  g(seedDir, "init", "-q");
  g(seedDir, "config", "user.email", "lin@example.com");
  g(seedDir, "config", "user.name", "Lin");
  g(seedDir, "config", "commit.gpgsign", "false");
  put(seedDir, "apps/mbui/src/sfapp/switches_still_wbtest.mbt", "line1\nline2\nline3\nline4\nline5\n");
  g(seedDir, "add", "-A"); g(seedDir, "commit", "-qm", "base");
  const baseSha = g(seedDir, "rev-parse", "HEAD");

  // Rename + modify in one commit to exercise rename detection on a blobless promisor clone.
  rmSync(join(seedDir, "apps/mbui/src/sfapp/switches_still_wbtest.mbt"));
  put(seedDir, "apps/mbui/src/sfapp/renamed_wbtest.mbt", "line1\nline2\nline3\nline4\nline5-edited\n");
  g(seedDir, "add", "-A"); g(seedDir, "commit", "-qm", "refactor(sfapp): rename test");
  const renameSha = g(seedDir, "rev-parse", "HEAD");

  put(seedDir, "docs/later.md", "tail\n");
  g(seedDir, "add", "-A"); g(seedDir, "commit", "-qm", "docs: tail");
  const headSha = g(seedDir, "rev-parse", "HEAD");
  g(seedDir, "push", "-q", originDir, "HEAD:refs/heads/main");

  // Depth-1 clone mimicking actions/checkout@v5.
  execFileSync("git", ["clone", "-q", "--depth=1", `file://${originDir}`, cloneDir], { encoding: "utf8" });

  writeFileSync(join(binDir, "gh"), `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "api" ]; then
  shift
  endpoint=""
  for a in "$@"; do
    case "$a" in repos/*) endpoint="$a"; break ;; esac
  done
  case "$endpoint" in
    repos/org/repo/actions/runs/999) echo "2026-12-01T04:00:00Z" ;;
    repos/org/repo/actions/runs/999/jobs*) printf '101\\tnative (app switches part 1/4)\\n' ;;
    repos/org/repo/actions/jobs/101/logs)
      echo "2026-12-01T04:00:05Z [stillfail/sfapp] test switches_still_wbtest.mbt:0 (screen 1) failed: boom" ;;
    *) exit 98 ;;
  esac
elif [ "$1" = "run" ] && [ "$2" = "list" ]; then
  echo ${JSON.stringify(baseSha)}
else
  exit 97
fi
`);
  chmodSync(join(binDir, "gh"), 0o755);

  const run = spawnSync("bash", [join(root, "scripts/rates-said.sh"), "mbui-check"], {
    cwd: cloneDir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GIT_TRACE2_EVENT: trace,
      GITHUB_REPOSITORY: "org/repo",
      GITHUB_RUN_ID: "999",
      GITHUB_SHA: headSha,
      GITHUB_STEP_SUMMARY: summary,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const md = readFileSync(summary, "utf8");
  assert.ok(md.includes(`- ${renameSha.slice(0, 9)} refactor(sfapp): rename test (likeliest: touched switches_still_wbtest.mbt)`), md);
  assert.ok(md.includes(`- ${headSha.slice(0, 9)} docs: tail`), md);
  // Only the single upfront deepen fetch is allowed; --no-renames must prevent lazy promisor fetches during git log.
  const events = readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event?: string; name?: string; argv?: string[] });
  const fetches = events.filter((e) => e.event === "cmd_name" && e.name === "fetch");
  assert.equal(fetches.length, 1, JSON.stringify(fetches));
});
