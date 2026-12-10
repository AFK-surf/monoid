import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { jobsOf, released } from "../scripts/ci-time.ts";

// pipeline-after.yml's release-prune runs as release-prune did inside the pipeline: once put or tui-put succeeded.
test("released: a succeeded put or tui-put, nothing else", () => {
  const job = (name: string, conclusion: string | null) => ({ name, conclusion });
  assert.equal(released([job("put", "success"), job("tui-put", "skipped")]), true);
  assert.equal(released([job("put", "skipped"), job("tui-put", "success")]), true);
  assert.equal(released([job("put", "failure"), job("tui-put", "skipped"), job("static", "success")]), false);
  assert.equal(released([job("put", "cancelled")]), false);
  assert.equal(released([job("output", "success"), job("puts", "success")]), false);
  assert.equal(released([]), false);
});

test("jobsOf: reads every page of an attempt's jobs, one call per 100", () => {
  const paths: string[] = [];
  const pages = [Array.from({ length: 100 }, (_, i) => ({ name: `j${i}`, conclusion: "success" })), [{ name: "put", conclusion: "success" }]];
  const get = <T,>(path: string) => {
    paths.push(path);
    return { jobs: pages[paths.length - 1] ?? [] } as T;
  };
  const jobs = jobsOf("123", 2, get);
  assert.equal(jobs.length, 101);
  assert.equal(released(jobs), true);
  assert.deepEqual(paths.map((p) => p.replace(/^repos\/[^/]+\/[^/]+\//, "")), [
    "actions/runs/123/attempts/2/jobs?per_page=100&page=1",
    "actions/runs/123/attempts/2/jobs?per_page=100&page=2",
  ]);
});

// done's last step (pipeline.yml): every part the plan said changed went out, or main's run fails there.
const planned = (...args: string[]) => {
  try {
    return { code: 0, out: execFileSync("sh", ["scripts/planned-out.sh", ...args], { encoding: "utf8" }) };
  } catch (err) {
    const e = err as { status: number; stdout: string };
    return { code: e.status, out: e.stdout };
  }
};

test("planned-out: a planned part skipped fails, naming each", () => {
  const r = planned("api", "true", "skipped", "static", "true", "success", "desktop", "true", "skipped", "android", "false", "skipped");
  assert.equal(r.code, 1);
  assert.match(r.out, /::error::changed, planned, and not released: api desktop$/m);
});

test("planned-out: parts left alone or out are fine; a failure is not this step's to say", () => {
  const r = planned("api", "false", "skipped", "static", "true", "success", "station", "true", "failure", "desktop-win", "", "skipped");
  assert.equal(r.code, 0);
  assert.match(r.out, /every planned part went out/);
});

test("planned-out: arguments not in threes are refused", () => {
  assert.equal(planned("api", "true").code, 2);
});
