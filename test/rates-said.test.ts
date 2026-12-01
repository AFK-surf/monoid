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
