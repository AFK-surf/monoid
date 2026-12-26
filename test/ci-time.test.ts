import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { jobsOf } from "../scripts/ci-time.ts";

const script = fileURLToPath(new URL("../scripts/ci-time.ts", import.meta.url));

function runCli(args: string[], routes: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "ci-time-test-"));
  const routesFile = join(dir, "routes.json");
  const callsFile = join(dir, "calls.json");
  writeFileSync(routesFile, JSON.stringify(routes));
  writeFileSync(callsFile, "[]");

  const ghScript = join(dir, "gh.mjs");
  writeFileSync(
    ghScript,
    `import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[3];
const calls = JSON.parse(readFileSync(${JSON.stringify(callsFile)}, "utf8"));
calls.push(path);
writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));
const routes = JSON.parse(readFileSync(${JSON.stringify(routesFile)}, "utf8"));
if (!Object.hasOwn(routes, path)) {
  console.error("HTTP 404 unexpected path: " + path);
  process.exit(1);
}
process.stdout.write(JSON.stringify(routes[path]));
`,
  );

  const ghBin = join(dir, process.platform === "win32" ? "gh.cmd" : "gh");
  if (process.platform === "win32") {
    writeFileSync(ghBin, `@echo off\r\n"${process.execPath}" "${ghScript}" %*\r\n`);
  } else {
    writeFileSync(ghBin, `#!/bin/sh\nexec "${process.execPath}" "${ghScript}" "$@"\n`);
    chmodSync(ghBin, 0o755);
  }

  try {
    const res = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_REPOSITORY: "AFK-surf/monoid",
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
      },
      timeout: 10_000,
    });
    const calls = JSON.parse(readFileSync(callsFile, "utf8")) as string[];
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("timing paginates past 100 jobs so release jobs and slowest steps on page 2 are counted", () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    name: `shard-${i}`,
    conclusion: "success",
    started_at: "2026-12-25T10:00:00Z",
    completed_at: "2026-12-25T10:01:00Z",
    steps: [{ name: "run", started_at: "2026-12-25T10:00:00Z", completed_at: "2026-12-25T10:00:30Z" }],
  }));
  const page2 = [
    {
      name: "static",
      conclusion: "success",
      started_at: "2026-12-25T10:01:00Z",
      completed_at: "2026-12-25T10:04:10Z",
      steps: [{ name: "deploy static", started_at: "2026-12-25T10:01:00Z", completed_at: "2026-12-25T10:04:05Z" }],
    },
  ];
  const run = {
    head_branch: "main",
    head_sha: "abcdef1234567890",
    run_attempt: 1,
    html_url: "https://github.com/AFK-surf/monoid/actions/runs/500",
    run_started_at: "2026-12-25T10:00:00Z",
  };
  const routes = {
    "repos/AFK-surf/monoid/actions/runs/500": run,
    "repos/AFK-surf/monoid/actions/runs/500/attempts/1": run,
    "repos/AFK-surf/monoid/actions/runs/500/attempts/1/jobs?per_page=100&page=1": { total_count: 101, jobs: page1 },
    "repos/AFK-surf/monoid/actions/runs/500/attempts/1/jobs?per_page=100&page=2": { total_count: 101, jobs: page2 },
    // Keep legacy unpaginated path present so pre-fix code fails on assertions rather than 404.
    "repos/AFK-surf/monoid/actions/runs/500/attempts/1/jobs?per_page=100": { total_count: 101, jobs: page1 },
  };

  const res = runCli(["500", "--json"], routes);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.kind, "release");
  assert.equal(parsed.budget, 480);
  assert.equal(parsed.seconds, 250);
  assert.equal(parsed.jobs.length, 101);
  assert.equal(parsed.steps[0].job, "static");
  assert.equal(parsed.steps[0].seconds, 185);

  // Verify `<run id> <attempt> --released` paginates and exits 0.
  const relRoutes = {
    ...routes,
    "repos/AFK-surf/monoid/actions/runs/500/attempts/1/jobs?per_page=100&page=2": {
      total_count: 101,
      jobs: [{ ...page2[0], name: "put-static" }],
    },
  };
  const rel = runCli(["500", "1", "--released"], relRoutes);
  assert.equal(rel.status, 0, rel.stderr || rel.stdout);
  assert.equal(rel.stdout.trim(), "true");
});

test("timing compares timestamps chronologically across fractional seconds and timezone offsets", () => {
  const run = {
    head_branch: "feat/demo",
    head_sha: "1234567890abcdef",
    run_attempt: 2,
    html_url: "https://github.com/AFK-surf/monoid/actions/runs/600",
    run_started_at: "2026-12-25T10:00:00Z",
  };
  const jobs = [
    // Prior attempt job before run_started_at: must be excluded on attempt 2.
    {
      name: "old-attempt-job",
      conclusion: "success",
      started_at: "2026-12-25T09:50:00Z",
      completed_at: "2026-12-25T09:52:00Z",
      steps: [],
    },
    // Started 0.5 s AFTER run_started_at ("10:00:00.500Z" < "10:00:00Z" in ASCII, but chronologically later!).
    {
      name: "fractional-start",
      conclusion: "success",
      started_at: "2026-12-25T10:00:00.500Z",
      completed_at: "2026-12-25T10:01:00.900Z",
      steps: [],
    },
    // Started right at 10:00:00Z, ended at 10:01:00Z (earlier than 10:01:00.900Z!).
    {
      name: "whole-second",
      conclusion: "success",
      started_at: "2026-12-25T10:00:00+00:00",
      completed_at: "2026-12-25T10:01:00Z",
      steps: [],
    },
  ];
  const routes = {
    "repos/AFK-surf/monoid/actions/runs/600": run,
    "repos/AFK-surf/monoid/actions/runs/600/attempts/2": run,
    "repos/AFK-surf/monoid/actions/runs/600/attempts/2/jobs?per_page=100&page=1": { total_count: 3, jobs },
    "repos/AFK-surf/monoid/actions/runs/600/attempts/2/jobs?per_page=100": { total_count: 3, jobs },
  };

  const res = runCli(["600", "--json"], routes);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(
    parsed.jobs.map((j: { name: string }) => j.name),
    ["whole-second", "fractional-start"],
  );
  assert.equal(parsed.jobs[0].from, 0);
  assert.equal(parsed.jobs[1].from, 1);
  assert.equal(parsed.seconds, 61);
  assert.equal(parsed.queued, 0);

  // Also verify `<run id> <attempt> --json` emits JSON for an explicit attempt.
  const explicit = runCli(["600", "2", "--json"], routes);
  assert.equal(explicit.status, 0, explicit.stderr || explicit.stdout);
  assert.equal(JSON.parse(explicit.stdout).attempt, 2);
});

test("jobsOf stops at total_count on an exact 100-job boundary without fetching an empty page 2", () => {
  const paths: string[] = [];
  const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `j${i}`, conclusion: "success" }));
  const get = <T,>(path: string): T => {
    paths.push(path);
    if (paths.length === 1) return { total_count: 100, jobs: page1 } as T;
    throw new Error(`unexpected extra page fetch: ${path}`);
  };
  const jobs = jobsOf("700", 1, get);
  assert.equal(jobs.length, 100);
  assert.equal(paths.length, 1);
});

test("CLI rejects invalid attempt numbers and unexpected arguments without invoking gh", () => {
  for (const bad of [["123", "bad", "--released"], ["123", "0"], ["123", "--released"], ["not-a-run"]]) {
    const res = runCli(bad, {});
    assert.equal(res.status, 2, `expected exit 2 for args ${JSON.stringify(bad)}, got ${res.status}`);
    assert.deepEqual(res.calls, [], `expected no gh calls for args ${JSON.stringify(bad)}`);
  }
});
