// scripts/gate-rerun-check.mjs on the attempts of runs as GitHub's API gives them, read from a directory of the test's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, INFRA_STEP, judge } from "./gate-rerun-check.mjs";

const T0 = Date.parse("2026-11-17T08:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
const step = (name, conclusion = "success") => ({ name, conclusion });
const setup = [step("Set up job"), step("Run actions/checkout@v5"), step("Run ./.github/actions/setup-linux")];
function job(id, name, { took = 90, conclusion = "failure", runner = "GitHub Actions 1", steps = [] } = {}) {
  return { id, name, conclusion, runner_name: runner, started_at: at(0), completed_at: at(took), steps };
}

/** Runs the check on attempts [{ run, jobs }, …], the last attempt being this one; logs by job id. */
async function run(attempts, logs = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gate-rerun-"));
  mkdirSync(join(dir, "logs"));
  attempts.forEach((a, i) => writeFileSync(join(dir, `attempt-${i + 1}.json`), JSON.stringify(a)));
  for (const [id, text] of Object.entries(logs)) writeFileSync(join(dir, "logs", `${id}.txt`), text);
  const said = [];
  const ok = await check({ GITHUB_RUN_ATTEMPT: String(attempts.length + 1), GATE_RERUN_FIXTURE_DIR: dir }, { log: (l) => said.push(l) });
  return { ok, said: said.join("\n") };
}
const passed = (name) => job(1, name, { conclusion: "success", steps: [...setup, step("Full check")] });
const gateFailed = job(99, "gate", { took: 5, steps: [step("Set up job"), step("Run echo", "failure")] });

test("the first attempt goes through, nothing read", async () => {
  assert.equal(await check({ GITHUB_RUN_ATTEMPT: "1", GATE_RERUN_FIXTURE_DIR: "/nonexistent" }, { log() {} }), true);
  assert.equal(await check({ GATE_RERUN_FIXTURE_DIR: "/nonexistent" }, { log() {} }), true);
});

test("after the checkout failed on github.com: let through; with nothing of GitHub's or the network's in its log: not", async () => {
  const checkoutFailed = (log) => run([{ run: { conclusion: "failure" }, jobs: [passed("check"), gateFailed, job(2, "check-linux", { took: 40, steps: [step("Set up job"), step("Run actions/checkout@v5", "failure"), step("Full check (ts)", "skipped")] })] }], log == null ? {} : { 2: log });
  const r = await checkoutFailed("fatal: unable to access 'https://github.com/AFK-surf/monoid/': Failed to connect to github.com port 443 after 135089 ms\n##[error]The process '/usr/bin/git' failed with exit code 128\n");
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /check-linux: let through: Run actions\/checkout@v5 failed for GitHub's or the network's sake/);
  // (a step that only sets a job up fails for the change too: its log must say GitHub's or the network's)
  assert.equal((await checkoutFailed(null)).ok, false);
  assert.equal((await checkoutFailed("fatal: reference is not a tree: 0123abc\n")).ok, false);
});

test("after a run cancelled whole, a job no runner took among it: let through", async () => {
  const r = await run([{
    run: { conclusion: "cancelled" },
    jobs: [
      job(2, "check-mac", { conclusion: "cancelled", runner: null, took: 0, steps: [] }),
      job(3, "check-station (0)", { conclusion: "cancelled", took: 130, steps: [...setup, step("Station tests", "cancelled")] }),
      gateFailed,
    ],
  }]);
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /check-mac: let through: no runner took it/);
  assert.match(r.said, /check-station \(0\): let through: cancelled with its run after 130 s/);
});

test("after Full check (ts) failed: not let through, the attempt, the job and the step said", async () => {
  const r = await run(
    [{ run: { conclusion: "failure" }, jobs: [passed("check"), job(4, "check-linux", { took: 150, steps: [...setup, step("Full check (ts)", "failure")] }), gateFailed] }],
    { 4: "2026-11-17T08:01:00.0000000Z · tests: web … FAILED (40 s)\n2026-11-17T08:01:00.0000000Z ✖ the chat list keeps its order\n##[error]Process completed with exit code 1.\n" },
  );
  assert.equal(r.ok, false);
  assert.match(r.said, /attempt 1: check-linux: Full check \(ts\) failed: · tests: web … FAILED/);
  assert.match(r.said, /never rerun green/);
});

test("after a job ran its time out, cut or cancelled at 295 s: not let through", async () => {
  for (const [name, conclusion] of [["app build", "cancelled"], ["check-station (2)", "failure"], ["check", "timed_out"]]) {
    const r = await run([{ run: { conclusion: conclusion === "cancelled" ? "cancelled" : "failure" }, jobs: [job(5, name, { took: 295, conclusion, steps: [...setup, step("Build", "cancelled")] }), gateFailed] }]);
    assert.equal(r.ok, false, name);
    assert.match(r.said, new RegExp(`${name.replace(/[()]/g, "\\$&")}: NOT let through: ran its time out \\(295 s\\)`));
  }
});

test("after a step failed on github.com's 504: let through; with a limit reached or a test failed in its log beside it: not", async () => {
  const jobs = [job(6, "check-core (1)", { took: 70, steps: [...setup, step("Core tests", "failure")] }), gateFailed];
  const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 6: "fetching https://github.com/AFK-surf/monoid/releases/download/native-artifacts/x.zst\ncurl: (22) The requested URL returned error: 504 Gateway Time-out\n##[error]Process completed with exit code 22.\n" });
  assert.equal(ok.ok, true, ok.said);
  assert.match(ok.said, /check-core \(1\): let through: Core tests failed for GitHub's or the network's sake: .*504 Gateway Time-out/);
  const reset = await run([{ run: { conclusion: "failure" }, jobs }], { 6: "Error: connect ETIMEDOUT 140.82.112.4:443 (github.com)\n" });
  assert.equal(reset.ok, true, reset.said);
  const node = await run([{ run: { conclusion: "failure" }, jobs }], { 6: "read ECONNRESET from nodejs.org\n" });
  assert.equal(node.ok, true, node.said);
  for (const also of ["scripts/with-timeout.sh: not done after 245 s\n", "exit code 124\n", "[stillfail] test foo failed\n", "AssertionError [ERR_ASSERTION]: 1 !== 2\n", "test/x.test.ts: left running after its tests (ended now):\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 6: `504 Gateway Time-out\n${also}` });
    assert.equal(r.ok, false, also);
  }
});

test("after a step failed and its log says nothing of GitHub's, or is gone: not let through", async () => {
  const jobs = [job(7, "bundle", { took: 60, steps: [...setup, step("Bundle", "failure")] }), gateFailed];
  assert.equal((await run([{ run: { conclusion: "failure" }, jobs }], { 7: "something else went wrong\n" })).ok, false);
  const gone = await run([{ run: { conclusion: "failure" }, jobs }]);
  assert.equal(gone.ok, false);
  assert.match(gone.said, /its log cannot be read/);
});

test("the runner shut down under a job before its time: let through; every attempt before is judged", async () => {
  const shut = { run: { conclusion: "failure" }, jobs: [job(8, "natives", { took: 100, steps: [...setup, step("Get or build the native parts", "failure")] })] };
  const logs = { 8: "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped.\n", 9: "· tests: station 2/6 … FAILED (12 s)\n" };
  assert.equal((await run([shut], logs)).ok, true);
  const second = { run: { conclusion: "failure" }, jobs: [job(9, "check-station (2)", { took: 100, steps: [...setup, step("Station tests", "failure")] })] };
  const r = await run([shut, second], logs);
  assert.equal(r.ok, false);
  assert.match(r.said, /attempt 2: check-station \(2\): NOT let through/);
});

test("a 504 under scripts/check.sh's own FAILED line: let through; beside what is the change's for certain: not", async () => {
  const jobs = [job(10, "check-linux", { took: 80, steps: [...setup, step("Full check (ts)", "failure")] }), gateFailed];
  const curl = "curl: (22) The requested URL returned error: 504 Gateway Time-out\n";
  const summary = "· Full check … FAILED (12 s)\n";
  const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 10: curl + summary });
  assert.equal(ok.ok, true, ok.said);
  assert.match(ok.said, /check-linux: let through: .*504 Gateway Time-out/);
  for (const also of ["AssertionError: expected 1\n", "##[error]Process completed with exit code 124.\n", "[stillfail] test foo failed\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 10: curl + also + summary });
    assert.equal(r.ok, false, also);
    assert.match(r.said, /check-linux: NOT let through/);
  }
  // (a check's FAILED with nothing of GitHub's beside it stays the change's)
  assert.equal((await run([{ run: { conclusion: "failure" }, jobs }], { 10: summary })).ok, false);
});

test("a self-hosted Mac's disk too full: stopped in setup-mac, let through; out of space in its own build: not", async () => {
  const mac = [step("Set up job"), step("Run actions/checkout@v5")];
  const floor = await run(
    [{ run: { conclusion: "failure" }, jobs: [job(12, "station-host-macos-build", { took: 25, runner: "mini1", steps: [...mac, step("Run ./.github/actions/setup-mac", "failure"), step("Build", "skipped")] }), gateFailed] }],
    { 12: "##[error]runner disk low on mini1: 2.0 GiB free < 10 GiB after upkeep. The job stops before it builds\n" },
  );
  assert.equal(floor.ok, true, floor.said);
  assert.match(floor.said, /station-host-macos-build: let through: Run \.\/\.github\/actions\/setup-mac failed for .*runner disk low on mini1/);
  const late = await run(
    [{ run: { conclusion: "failure" }, jobs: [job(13, "station-host-macos-build", { took: 120, runner: "mini1", steps: [...mac, step("Run ./.github/actions/setup-mac"), step("Build", "failure")] }), gateFailed] }],
    { 13: "ld: write() failed, errno=28\nar: libhost.a: No space left on device\n##[error]Process completed with exit code 1.\n" },
  );
  assert.equal(late.ok, false, late.said);
});

test("the natives action failing on GitHub's 503s (feat/serverless-stations' check-mac, 2026-12-10): let through; with no log: not", async () => {
  const natives = (logs) => run([{ run: { conclusion: "failure" }, jobs: [job(11, "check-mac", { took: 56, steps: [...setup, step("Run ./.github/actions/natives", "failure"), step("Core tests", "skipped")] }), gateFailed] }], logs);
  const r = await natives({ 11:
    "2026-12-10T15:49:04.6995060Z curl: (56) The requested URL returned error: 503\n" +
    "2026-12-10T15:49:04.7020470Z download-artifact.sh: natives-mac-reader-82d5e12b58e5bfebb2750fc5c3ff5ab03f61b8dd (run 48582921186): listing the run's artifacts (page 1), try 1 of 3, failed\n" +
    "2026-12-10T15:49:25.2231250Z curl: (56) The requested URL returned error: 504\n" +
    "2026-12-10T15:49:25.2637920Z ##[error]Process completed with exit code 1.\n" });
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /check-mac: let through: Run \.\/\.github\/actions\/natives failed for GitHub's or the network's sake: curl: \(56\) The requested URL returned error: 503/);
  assert.equal((await natives({})).ok, false);
});

test("cut at 5 minutes after its checkout's SYN to github.com was lost: let through; with the change's own failure or no network's in its log: not", async () => {
  const steps = [
    { name: "Set up job", conclusion: "success", started_at: at(0), completed_at: at(2) },
    { name: "Run actions/checkout@v5", conclusion: "success", started_at: at(2), completed_at: at(231) },
    { name: "Station tests", conclusion: "cancelled", started_at: at(245), completed_at: at(306) },
  ];
  const jobs = [job(12, "check-station (1)", { took: 309, conclusion: "cancelled", steps }), gateFailed];
  const syn = "fatal: unable to access 'https://github.com/AFK-surf/monoid/': Failed to connect to github.com port 443 after 135088 ms: Couldn't connect to server\n";
  const cut = "##[error]The job has exceeded the maximum execution time of 5m0s\n";
  const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 12: syn + cut });
  assert.equal(ok.ok, true, ok.said);
  assert.match(ok.said, /check-station \(1\): let through: setting up took 231 s \(.*Failed to connect to github\.com port 443.*\), leaving 61 s/);
  for (const also of ["AssertionError: expected 1\n", "exit code 124\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 12: syn + also + cut });
    assert.equal(r.ok, false, also);
    assert.match(r.said, /check-station \(1\): NOT let through: ran its time out \(309 s\)/);
  }
  assert.equal((await run([{ run: { conclusion: "failure" }, jobs }], { 12: cut })).ok, false);
});

test("cut at 5 minutes after git fetch RPC failed (HTTP 408 / curl 16 / curl 56): let through; non-transport HTTP or hard failure: not", async () => {
  // Mirrors #8731 natives-mac-reader job 139410496631 (run 45671346689): checkout failed after 181 s on git RPC 408/curl 56,
  // zero own steps ran, and GitHub recorded completed_at 329 s after started_at (cancelled).
  const steps = [
    { name: "Set up job", conclusion: "success", started_at: at(15), completed_at: at(28) },
    { name: "Run echo \"JOB_END=...\" >> \"$GITHUB_ENV\"", conclusion: "success", started_at: at(28), completed_at: at(28) },
    { name: "Run actions/checkout@v5", conclusion: "failure", started_at: at(28), completed_at: at(209) },
    { name: "Post Run actions/checkout@v5", conclusion: "success", started_at: at(209), completed_at: at(209) },
    { name: "Complete job", conclusion: "success", started_at: at(209), completed_at: at(209) },
  ];
  const jobs = [job(13, "natives-mac-reader", { took: 329, conclusion: "cancelled", steps }), gateFailed];
  const cut = "##[error]The job has exceeded the maximum execution time of 5m0s\n";
  for (const rpc of [
    "##[error]error: RPC failed; HTTP 408 curl 22 The requested URL returned error: 408\n",
    "##[error]error: RPC failed; curl 56 Connection died, tried 5 times before giving up\n",
    "##[error]error: RPC failed; curl 16 Error in the HTTP2 framing layer\n",
    "##[error]error: RPC failed; curl 92 HTTP/2 stream 1 was not closed cleanly\n",
  ]) {
    const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 13: rpc + cut });
    assert.equal(ok.ok, true, rpc + "\n" + ok.said);
    assert.match(ok.said, /natives-mac-reader: let through: setting up took 194 s \(.*RPC failed; .*\), leaving 0 s/);
    const withHard = await run([{ run: { conclusion: "failure" }, jobs }], { 13: rpc + "AssertionError: expected 1\n" + cut });
    assert.equal(withHard.ok, false, rpc);
  }
  for (const nonTransport of [
    "##[error]error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\n",
    "##[error]error: RPC failed; HTTP 404 curl 22 The requested URL returned error: 404\n",
    "##[error]error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 500\n",
  ]) {
    const denied = await run([{ run: { conclusion: "failure" }, jobs }], { 13: nonTransport + cut });
    assert.equal(denied.ok, false, nonTransport + "\n" + denied.said);
  }
});

test("retried-and-succeeded checkout RPC line does not excuse a later own-step test failure", async () => {
  const jobs = [job(14, "check-station (2)", { took: 110, steps: [...setup, step("Station tests", "failure")] }), gateFailed];
  const rpc = "##[error]error: RPC failed; curl 56 Connection died, tried 5 times before giving up\n";
  for (const soft of ["not ok 3 - some test\n", "✖ some test\n", "· tests: station 2/6 … FAILED (12 s)\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 14: rpc + soft });
    assert.equal(r.ok, false, soft + "\n" + r.said);
    assert.match(r.said, /check-station \(2\): NOT let through/);
  }
});

// Trimmed from #7864, windows-natives job 136520782682:
// https://github.com/AFK-surf/monoid/actions/runs/44803265194/job/136520782682
const missingPrebuild = String.raw`2026-11-20T19:34:41.3524146Z native: engine win32-x64 8a82aa4af46cae64467ef117: downloaded (2.6 MB, 0.5 s)
2026-11-20T19:34:41.3578846Z C:\Users\runneradmin\AppData\Local\stillfail-native\engine\win32-x64-8a82aa4af46cae64467ef117
2026-11-20T19:34:42.3166623Z native: shell win32-x64 bea4624b4d0bc846edb816bc is not prebuilt: run the prebuild workflow on the branch, gh workflow run prebuild.yml -R AFK-surf/monoid --ref fix/mesh-prefer-direct (or on a Mac, node scripts/native.ts prebuild shell:win32-x64)
2026-11-20T19:34:42.3754834Z ##[error]Process completed with exit code 1.
`;
const missingJobs = [job(136520782682, "windows-natives", { took: 22, steps: [...setup, step("Fetch Windows natives", "failure")] }), gateFailed];
const missingAttempt = { run: { conclusion: "failure" }, jobs: missingJobs };

test("a missing native artifact stopped the job before its work: let through", async () => {
  const r = await run([missingAttempt], { 136520782682: missingPrebuild });
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /stopped before its work: native: shell win32-x64/);
});

test("a missing prebuild does not excuse another failure, even beside a network error", async () => {
  for (const failure of ["AssertionError: expected a reply", "error[E0308]: mismatched types", "test/a.test.ts: left running after its tests", "exit code 124", "The job has exceeded the maximum execution time", "not ok 1 - a test", "✖ a test", "tests FAILED", "test foo failed", "##[error]another step failed", "Error: cannot open input"]) {
    const r = await run([missingAttempt], { 136520782682: missingPrebuild + failure + "\n504 Gateway Time-out\n" });
    assert.equal(r.ok, false, failure + "\n" + r.said);
  }
});

test("prebuilt words, partial diagnostics and inconsistent targets do not excuse failure", async () => {
  for (const log of ["prebuilt artifact was downloaded", "native: shell win32-x64 key is not prebuilt", missingPrebuild.replace("run the prebuild workflow", "check the prebuilt files"), missingPrebuild.replace("prebuild shell:win32-x64", "prebuild shell:linux-x64"), missingPrebuild.replace("native: shell", "echo native: shell")]) {
    assert.equal((await run([missingAttempt], { 136520782682: log })).ok, false, log);
  }
});

test("a missing prebuild does not excuse a second failed step or an exhausted time limit", async () => {
  for (const options of [
    { steps: [...setup, step("Fetch natives", "failure"), step("Another step", "failure")] },
    { took: 295, steps: [...setup, step("Fetch natives", "failure")] },
  ]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs: [job(136520782682, "windows-natives", options)] }], { 136520782682: missingPrebuild });
    assert.equal(r.ok, false, r.said);
  }
});

// Three jobs GitHub left open after their last step and then recorded cancelled (2026-12-10), as its API gave them:
// a hosted Mac's (cut at 301 s), a hosted Linux runner's and, in AFK-surf/Cue, a Windows one's.
const HUNG = JSON.parse(readFileSync(new URL("./gate-rerun-check.hung.json", import.meta.url), "utf8"));

test("a job GitHub recorded cancelled after every step passed and Complete job ended: let through, no log read", async () => {
  for (const hung of HUNG) {
    const r = await run([{ run: { conclusion: "failure" }, jobs: [hung, gateFailed] }]);
    assert.equal(r.ok, true, `${hung.name}: ${r.said}`);
    assert.match(r.said, new RegExp(`${hung.name}: let through: every step passed and Complete job ended \\d+ s in; GitHub recorded it cancelled \\d+ s later`));
    const v = await judge(hung, { conclusion: "failure" }, () => { throw new Error("no log is read"); });
    assert.equal(v.ok, true, hung.name);
  }
  // (the Mac's ran past the 285 s a job that ran out is known by: its steps had ended at 228 s)
  assert.match((await run([{ run: { conclusion: "failure" }, jobs: [HUNG[0], gateFailed] }])).said, /ended 228 s in; GitHub recorded it cancelled 73 s later/);
});

test("a job cut in a step, or whose steps did not all end, is no platform's hang: not let through", async () => {
  const mac = HUNG[0];
  const withStep = (i, change) => ({ ...mac, steps: mac.steps.map((s, k) => (k === i ? { ...s, ...change } : s)) });
  const build = mac.steps.findIndex((s) => s.name === "Build and run macOS host contracts/integration");
  const complete = mac.steps.findIndex((s) => s.name === "Complete job");
  for (const [why, job] of [
    ["its build cancelled where the time ran out", withStep(build, { conclusion: "cancelled" })],
    ["a step with no end", withStep(build, { completed_at: null })],
    ["Complete job failed", withStep(complete, { conclusion: "failure" })],
    ["no Complete job", { ...mac, steps: mac.steps.filter((s) => s.name !== "Complete job") }],
    ["a step failed, the job failed", { ...withStep(build, { conclusion: "failure" }), conclusion: "failure" }],
  ]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs: [job, gateFailed] }], { [mac.id]: "##[error]The job has exceeded the maximum execution time of 5m0s\n" });
    assert.equal(r.ok, false, `${why}: ${r.said}`);
    assert.doesNotMatch(r.said, /every step passed/, why);
  }
  // A job whose steps all passed but that GitHub says failed is not this either: only cancelled or timed out.
  const failedWhole = await run([{ run: { conclusion: "failure" }, jobs: [{ ...mac, conclusion: "failure" }, gateFailed] }]);
  assert.equal(failedWhole.ok, false, failedWhole.said);
  assert.doesNotMatch(failedWhole.said, /every step passed/);
});

test("a job whose steps ended at or past a job's time, or out of order, is no platform's hang", async () => {
  const mac = HUNG[0];
  const t0 = Date.parse(mac.started_at);
  // Every step moved so the last ends `end` s in, the job recorded ended `recorded` s in.
  const shifted = (end, recorded) => {
    const last = Date.parse(mac.steps.at(-1).completed_at) - t0;
    const k = (end * 1000) / last;
    const at = (iso) => new Date(t0 + Math.round((Date.parse(iso) - t0) * k)).toISOString();
    return { ...mac, completed_at: new Date(t0 + recorded * 1000).toISOString(), steps: mac.steps.map((s) => ({ ...s, started_at: at(s.started_at), completed_at: at(s.completed_at) })) };
  };
  for (const [why, job] of [
    ["its work ended at a job's time, 285 s", shifted(285, 301)],
    ["its work and the record both at 300 s", shifted(300, 300)],
    ["a step said to end before it began", { ...mac, steps: mac.steps.map((s, k) => (k === 3 ? { ...s, completed_at: mac.started_at } : s)) }],
    ["a step said to begin before the one before it ended", { ...mac, steps: mac.steps.map((s, k) => (k === 10 ? { ...s, started_at: mac.steps[2].started_at } : s)) }],
  ]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs: [job, gateFailed] }]);
    assert.equal(r.ok, false, `${why}: ${r.said}`);
  }
  // (recorded as its last step ended, within a job's time and nothing failed: no hang, the rule before for such a job)
  assert.match((await run([{ run: { conclusion: "failure" }, jobs: [shifted(228, 228), gateFailed] }])).said, /let through: none of its steps failed/);
  // (the fixture itself, moved to end at 284 s and recorded at 301: let through)
  assert.equal((await run([{ run: { conclusion: "failure" }, jobs: [shifted(284, 301), gateFailed] }])).ok, true);
});

// #11527's station-host-macos-sessions (job 149419587852, a hosted Mac), as GitHub's API gave it: its tests passed,
// then the pion-cas save timed out at its minute while the runner was still getting the action's download.
const PION_CAS = JSON.parse(readFileSync(new URL("./gate-rerun-check.pion-cas.json", import.meta.url), "utf8"));
const DOWNLOAD_TIMED_OUT = (step) =>
  `2026-12-10T19:06:28.9183860Z {"ok":true,"total":2183,"passed":2183,"failed":0}\n` +
  "2026-12-10T19:06:29.0394780Z Prepare all required actions\n" +
  "2026-12-10T19:06:29.0395990Z Getting action download info\n" +
  `2026-12-10T19:07:29.0964380Z ##[error]The action '${step}' has timed out after 1 minutes.\n` +
  "2026-12-10T19:07:29.1110190Z Post job cleanup.\n";

test("an action that only restores or saves caches, installs tools or fetches builds is setting up, and is let through only for GitHub's sake", async () => {
  const r = await run([{ run: { conclusion: "failure" }, jobs: [PION_CAS, gateFailed] }], { [PION_CAS.id]: DOWNLOAD_TIMED_OUT("Run ./.github/actions/pion-cas") });
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /station-host-macos-sessions: let through: Run \.\/\.github\/actions\/pion-cas timed out while the runner got its action's download/);
  const steps = (action) => [...setup, step(`Run ./.github/actions/${action}`, "failure"), step("Build", "skipped")];
  for (const action of ["setup", "setup-mac", "setup-native-linux", "apt", "ensure-sqlite-dev", "disk-mark", "msvc", "moonbit", "natives", "node", "pion-cas"]) {
    assert.match(`Run ./.github/actions/${action}`, INFRA_STEP, action);
    const gh = await judge(job(7, "j", { steps: steps(action) }), { conclusion: "failure" }, () => "curl: (56) The requested URL returned error: 503\n");
    assert.equal(gh.ok, true, `${action}: ${gh.why}`);
    // Its own code broken (pion-cas' keys, a script of the action's): the change's, however short the job.
    const own = await judge(job(7, "j", { took: 20, steps: steps(action) }), { conclusion: "failure" }, () => "line 92: HOST_GIT_LOCKS: unbound variable\n##[error]Process completed with exit code 1.\n");
    assert.equal(own.ok, false, `${action}: ${own.why}`);
    assert.equal((await judge(job(7, "j", { steps: steps(action) }), { conclusion: "failure" }, () => null)).ok, false, action);
  }
  // Not those that build what a change may break (apptools' chk, pion-ui's pinned pionc), nor a name only like one.
  for (const action of ["apptools", "pion-ui", "setup-everything"]) {
    assert.doesNotMatch(`Run ./.github/actions/${action}`, INFRA_STEP, action);
    const v = await judge(job(7, "j", { steps: [...setup, step(`Run ./.github/actions/${action}`, "failure")] }), { conclusion: "failure" }, () => "##[error]Process completed with exit code 1.\n");
    assert.equal(v.ok, false, `${action}: ${v.why}`);
  }
});

test("a step timed out while the runner got its action's download, nothing of it run: let through; one that ran first: not", async () => {
  const ui = (log) => run([{ run: { conclusion: "failure" }, jobs: [job(8, "desktop-build", { took: 200, steps: [...setup, step("Build the app"), step("Run ./.github/actions/pion-ui", "failure")] }), gateFailed] }], { 8: log });
  const r = await ui(DOWNLOAD_TIMED_OUT("Run ./.github/actions/pion-ui"));
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /desktop-build: let through: Run \.\/\.github\/actions\/pion-ui timed out while the runner got its action's download/);
  // Its own steps had begun (a Run line before the time ran out), or the step timed out on its own: the change's.
  const ran = DOWNLOAD_TIMED_OUT("Run ./.github/actions/pion-ui").replace("Getting action download info\n", "Getting action download info\n2026-12-10T19:06:30.0000000Z ##[group]Run pionc cache prune\n");
  assert.equal((await ui(ran)).ok, false);
  assert.equal((await ui("2026-12-10T19:06:30.0000000Z ##[error]The action 'Run ./.github/actions/pion-ui' has timed out after 1 minutes.\n")).ok, false);
});

test("a step timed out getting its action explains that step alone: a test failed beside it, or another step named, is not let through", async () => {
  const twoFailed = job(9, "check-station (1)", { took: 150, steps: [...setup, step("Station tests", "failure"), step("Run ./.github/actions/pion-cas", "failure")] });
  const r = await run([{ run: { conclusion: "failure" }, jobs: [twoFailed, gateFailed] }], { 9:
    "2026-12-10T19:05:00.0000000Z not ok 3 - the chat list keeps its order\n" + DOWNLOAD_TIMED_OUT("Run ./.github/actions/pion-cas") });
  assert.equal(r.ok, false, r.said);
  assert.match(r.said, /check-station \(1\): NOT let through: Station tests, Run \.\/\.github\/actions\/pion-cas failed: not ok 3/);
  // The diagnostic names a step other than the one that failed.
  const other = await run([{ run: { conclusion: "failure" }, jobs: [job(10, "j", { steps: [...setup, step("Run ./.github/actions/pion-cas", "failure")] }), gateFailed] }], { 10: DOWNLOAD_TIMED_OUT("Run ./.github/actions/node") });
  assert.equal(other.ok, false, other.said);
});
