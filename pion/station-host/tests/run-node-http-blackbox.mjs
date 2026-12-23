#!/usr/bin/env node
// Deterministic black-box HTTP/member-door runner against a compiled `stillfail-station-pion` binary.
// Resolves STILLFAIL_MB_STATION_BIN, STILLFAIL_MESH_NATIVE and STILLFAIL_RUNNER, runs the black-box
// HTTP suites under `pion/station-host/tests/e2e/blackbox-http-*.test.ts` with optional sharding and
// bounded concurrency, and prints a PASS/FAIL summary. `--json` emits structured shard evidence:
// the tree (`git_sha`, `git_dirty`), the binary's and the manifest's SHA-256, and each
// passed case named with the Node test file (and cases) the manifest says it stands for.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const e2eDir = join(here, "e2e");
const defaultManifestPath = join(repoRoot, "pion/station-host/e2e/blackbox-suites.json");
const SUITE_TIMEOUT_MS = 90_000;
const FAILURE_TAP_MAX_LINES = 120;

// Elapsed ms medians across 6 Linux x64 merge_group runs (51217444396, 51217171178, 51211346763, 51211111646, 51209420882, 51209331269;
// eight workers per shard). For new suites, use the median of all 135 suite medians.
export const BLACKBOX_DEFAULT_WEIGHT_MS = 9162;
export const BLACKBOX_HEAVY_WEIGHTS_MS = Object.freeze({
  "blackbox-http-accounts-check.test.ts": 28514,
  "blackbox-http-accounts-config.test.ts": 7458,
  "blackbox-http-accounts-login.test.ts": 10501,
  "blackbox-http-accounts-quota.test.ts": 38546,
  "blackbox-http-accounts-routes.test.ts": 35093,
  "blackbox-http-adb.test.ts": 9412,
  "blackbox-http-agent-env.test.ts": 32417,
  "blackbox-http-agents-door.test.ts": 5570,
  "blackbox-http-android-screen.test.ts": 14064,
  "blackbox-http-android-tv.test.ts": 18006,
  "blackbox-http-browser.test.ts": 3696,
  "blackbox-http-card-outcomes-no-history.test.ts": 24962,
  "blackbox-http-cc.test.ts": 3816,
  "blackbox-http-changed.test.ts": 3975,
  "blackbox-http-chat-create-opener.test.ts": 31430,
  "blackbox-http-chat-history-pending-card.test.ts": 9684,
  "blackbox-http-chat-list-index.test.ts": 59827,
  "blackbox-http-claude-setup-token.test.ts": 4333,
  "blackbox-http-codex-renew.test.ts": 17918,
  "blackbox-http-cold-files.test.ts": 12304,
  "blackbox-http-comma.test.ts": 5602,
  "blackbox-http-compress.test.ts": 3678,
  "blackbox-http-connect-directory.test.ts": 9544,
  "blackbox-http-connects-slack.test.ts": 13734,
  "blackbox-http-control-plane.test.ts": 4024,
  "blackbox-http-conversation-archive.test.ts": 37854,
  "blackbox-http-copies-move-retire.test.ts": 9292,
  "blackbox-http-core.test.ts": 17934,
  "blackbox-http-default-visibility.test.ts": 7696,
  "blackbox-http-device-builds.test.ts": 8746,
  "blackbox-http-devices.test.ts": 18957,
  "blackbox-http-door.test.ts": 10036,
  "blackbox-http-drive-helper.test.ts": 3458,
  "blackbox-http-drive-transfers.test.ts": 5526,
  "blackbox-http-drive-vault.test.ts": 14824,
  "blackbox-http-drive-watch.test.ts": 4306,
  "blackbox-http-egress.test.ts": 14280,
  "blackbox-http-event-log.test.ts": 15070,
  "blackbox-http-events.test.ts": 35130,
  "blackbox-http-features.test.ts": 8790,
  "blackbox-http-feedback-notice.test.ts": 4880,
  "blackbox-http-git-identities.test.ts": 5757,
  "blackbox-http-group-connect.test.ts": 7231,
  "blackbox-http-handover-kept-sends.test.ts": 6778,
  "blackbox-http-host-info.test.ts": 19377,
  "blackbox-http-host-resources.test.ts": 7182,
  "blackbox-http-hub-routes.test.ts": 5892,
  "blackbox-http-hub.test.ts": 8868,
  "blackbox-http-infer-routes.test.ts": 4368,
  "blackbox-http-jobs-logs.test.ts": 14068,
  "blackbox-http-jobs.test.ts": 4556,
  "blackbox-http-link-preview.test.ts": 3661,
  "blackbox-http-load.test.ts": 50499,
  "blackbox-http-local-status.test.ts": 34874,
  "blackbox-http-lock-routes.test.ts": 16268,
  "blackbox-http-log-export.test.ts": 18144,
  "blackbox-http-logins.test.ts": 2972,
  "blackbox-http-machine-sessions.test.ts": 9456,
  "blackbox-http-managed-mcp.test.ts": 30178,
  "blackbox-http-marks-drafts.test.ts": 15668,
  "blackbox-http-mcp-servers.test.ts": 6208,
  "blackbox-http-memory-lock.test.ts": 10491,
  "blackbox-http-memory-report-ws.test.ts": 12478,
  "blackbox-http-mesh-lines.test.ts": 3123,
  "blackbox-http-model-catalog.test.ts": 12316,
  "blackbox-http-model-servers.test.ts": 3069,
  "blackbox-http-model-tiers.test.ts": 26504,
  "blackbox-http-move-reads-bounded.test.ts": 8716,
  "blackbox-http-multi-workspace.test.ts": 8130,
  "blackbox-http-notices-thread.test.ts": 17584,
  "blackbox-http-notify-code.test.ts": 4971,
  "blackbox-http-override-replace.test.ts": 9268,
  "blackbox-http-parts.test.ts": 6328,
  "blackbox-http-passwords.test.ts": 4483,
  "blackbox-http-peer-http.test.ts": 3830,
  "blackbox-http-permissions.test.ts": 4198,
  "blackbox-http-preset-projects.test.ts": 3654,
  "blackbox-http-presets-clones.test.ts": 9744,
  "blackbox-http-preview-ops.test.ts": 29302,
  "blackbox-http-preview-redirect.test.ts": 3620,
  "blackbox-http-profile-quota-hours.test.ts": 4510,
  "blackbox-http-profiles-service.test.ts": 4088,
  "blackbox-http-projects-classification.test.ts": 26317,
  "blackbox-http-projects-presets.test.ts": 4561,
  "blackbox-http-reader-cancel.test.ts": 7398,
  "blackbox-http-refusals.test.ts": 8398,
  "blackbox-http-regenerate-title.test.ts": 10633,
  "blackbox-http-relay.test.ts": 5384,
  "blackbox-http-remote-task-workspace.test.ts": 3824,
  "blackbox-http-renewal-role.test.ts": 6067,
  "blackbox-http-replica-retire.test.ts": 4010,
  "blackbox-http-resources-watch.test.ts": 11813,
  "blackbox-http-rig-requests.test.ts": 41686,
  "blackbox-http-runtime-compat.test.ts": 8285,
  "blackbox-http-runtime-uninstall.test.ts": 7216,
  "blackbox-http-screen-service.test.ts": 3716,
  "blackbox-http-screens.test.ts": 3513,
  "blackbox-http-search-bounded.test.ts": 7802,
  "blackbox-http-search-scope-lifecycle.test.ts": 44203,
  "blackbox-http-search.test.ts": 10532,
  "blackbox-http-selection-intent.test.ts": 43730,
  "blackbox-http-session-actions-extra.test.ts": 3788,
  "blackbox-http-session-counts.test.ts": 4618,
  "blackbox-http-session-details.test.ts": 4872,
  "blackbox-http-sessions-jobs.test.ts": 8446,
  "blackbox-http-settings.test.ts": 14180,
  "blackbox-http-signed.test.ts": 11574,
  "blackbox-http-skills-list.test.ts": 3385,
  "blackbox-http-slack-apps.test.ts": 12222,
  "blackbox-http-slack-routes.test.ts": 44987,
  "blackbox-http-station-bundle-builders.test.ts": 10520,
  "blackbox-http-telegram.test.ts": 10536,
  "blackbox-http-terminals.test.ts": 9420,
  "blackbox-http-updates-routes.test.ts": 27319,
  "blackbox-http-upload-waits.test.ts": 4614,
  "blackbox-http-usage-counter.test.ts": 3664,
  "blackbox-http-usage-retire.test.ts": 13271,
  "blackbox-http-usage-workload.test.ts": 3004,
  "blackbox-http-vault-asks-bounded.test.ts": 42540,
  "blackbox-http-vault-box-version-race.test.ts": 3447,
  "blackbox-http-vault-cross-workspace.test.ts": 40315,
  "blackbox-http-vault-elsewhere-back.test.ts": 28328,
  "blackbox-http-vault-elsewhere-isolation.test.ts": 14331,
  "blackbox-http-vault-elsewhere-peers.test.ts": 12620,
  "blackbox-http-vault-elsewhere.test.ts": 26240,
  "blackbox-http-vault-joins-bounded.test.ts": 19536,
  "blackbox-http-vault-personal-lock.test.ts": 8727,
  "blackbox-http-vault-save.test.ts": 40324,
  "blackbox-http-vault-uses-title-bounded.test.ts": 11257,
  "blackbox-http-vault.test.ts": 4264,
  "blackbox-http-ways.test.ts": 5642,
  "blackbox-http-weixin.test.ts": 6112,
  "blackbox-http-workspace-connects.test.ts": 9162,
  "blackbox-http-workspace-settings-tools.test.ts": 5872,
  "blackbox-http-xshare.test.ts": 6336,
});

function suiteWeightMs(suitePath, weights) {
  const name = basename(suitePath);
  const w = weights && Object.hasOwn(weights, name) ? weights[name] : BLACKBOX_DEFAULT_WEIGHT_MS;
  return Number.isFinite(w) && w > 0 ? w : BLACKBOX_DEFAULT_WEIGHT_MS;
}

export function selectBlackboxShard(allSuites, shard, weights = BLACKBOX_HEAVY_WEIGHTS_MS) {
  const ranked = [...allSuites].sort((a, b) => {
    const wa = suiteWeightMs(a, weights);
    const wb = suiteWeightMs(b, weights);
    if (wb !== wa) return wb - wa;
    const ba = basename(a);
    const bb = basename(b);
    if (ba !== bb) return ba < bb ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  if (!shard) return ranked;
  const binCount = Math.min(shard.total, ranked.length);
  if (shard.index >= binCount) return [];
  const loads = new Array(binCount).fill(0);
  const bins = Array.from({ length: binCount }, () => []);
  for (const suite of ranked) {
    let pick = 0;
    for (let i = 1; i < binCount; i++) {
      if (loads[i] < loads[pick]) pick = i;
    }
    bins[pick].push(suite);
    loads[pick] += suiteWeightMs(suite, weights);
  }
  return bins[shard.index] ?? [];
}

export function verifyBlackboxManifestResults(results, opts = {}) {
  const manifestPath = opts.manifestPath ?? defaultManifestPath;
  const checkAll = opts.checkAll === true;
  const discoveredSet = opts.discovered
    ? new Set(Array.from(opts.discovered, (p) => posix.normalize(String(p || "").replace(/\\/g, "/"))))
    : null;
  if (!existsSync(manifestPath)) {
    return { ok: true, checkedSuites: 0, checkedTests: 0, errors: [] };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      checkedSuites: 0,
      checkedTests: 0,
      errors: [`blackbox manifest ${manifestPath}: invalid JSON (${err.message})`],
    };
  }
  const rawEntries = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? (data.suites ?? data.entries)
      : null;
  if (!Array.isArray(rawEntries)) {
    return {
      ok: false,
      checkedSuites: 0,
      checkedTests: 0,
      errors: [`blackbox manifest ${manifestPath}: expected list or object with 'suites'/'entries' list`],
    };
  }

  const resultsBySuite = new Map();
  for (const r of results) {
    const key = posix.normalize(String(r.suite || "").replace(/\\/g, "/"));
    resultsBySuite.set(key, r);
  }

  const errors = [];
  const checkedSuiteSet = new Set();
  let checkedTests = 0;

  for (let i = 0; i < rawEntries.length; i++) {
    const e = rawEntries[i];
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      errors.push(`blackbox manifest[${i}]: expected object entry`);
      continue;
    }
    const tsFile = typeof e.ts_file === "string" && e.ts_file.trim() ? e.ts_file.trim() : `entry[${i}]`;
    const sfRaw = typeof e.suite_file === "string" ? e.suite_file.trim() : "";
    if (!sfRaw) {
      errors.push(`blackbox manifest (${tsFile}): missing suite_file`);
      continue;
    }
    const sf = posix.normalize(sfRaw.replace(/\\/g, "/"));
    const citedNames = [];
    if (typeof e.suite_name === "string" && e.suite_name.trim()) {
      citedNames.push(e.suite_name.trim());
    }
    if (Array.isArray(e.test_names)) {
      for (const n of e.test_names) {
        if (typeof n === "string" && n.trim() && !citedNames.includes(n.trim())) {
          citedNames.push(n.trim());
        }
      }
    }
    if (citedNames.length === 0) {
      errors.push(`blackbox manifest (${tsFile}): declares no suite_name/test_names for ${sf}`);
      continue;
    }

    const res = resultsBySuite.get(sf);
    if (!res) {
      if (discoveredSet && !discoveredSet.has(sf)) {
        errors.push(`blackbox manifest (${tsFile}): suite_file ${sf} does not exist among discovered blackbox suites`);
      } else if (checkAll) {
        errors.push(`blackbox manifest (${tsFile}): suite_file ${sf} was not executed in full blackbox run`);
      }
      continue;
    }
    checkedSuiteSet.add(sf);
    const passedSet = new Set((res.passed || []).map((s) => String(s).trim()));
    for (const tn of citedNames) {
      checkedTests++;
      if (!res.ok || !passedSet.has(tn)) {
        errors.push(
          `blackbox manifest (${tsFile}): cited test ${JSON.stringify(tn)} in ${sf} did not run and pass (passed=${passedSet.size})`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedSuites: checkedSuiteSet.size,
    checkedTests,
    errors,
  };
}

export const BLACKBOX_RESULTS_SCHEMA = "stillfail-blackbox-results/1";

function sha256File(path) {
  return new Promise((resolveHash, rejectHash) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => h.update(chunk))
      .on("error", rejectHash)
      .on("end", () => resolveHash(h.digest("hex")));
  });
}

function gitOf(args) {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function manifestEntriesOf(manifestPath) {
  try {
    const data = JSON.parse(readFileSync(manifestPath, "utf8"));
    const raw = Array.isArray(data) ? data : (data?.suites ?? data?.entries);
    return Array.isArray(raw) ? raw.filter((e) => e && typeof e === "object" && !Array.isArray(e)) : [];
  } catch {
    return [];
  }
}

// Each passed case of a suite, with the Node test files (and Node cases, where the manifest's `node_cases` names
// them) the manifest says it stands for: a case no entry cites stands for none.
export function casesOf(result, manifestEntries) {
  const suite = posix.normalize(String(result.suite || "").replace(/\\/g, "/"));
  return (result.passed || []).map((name) => {
    const nodeTests = [];
    for (const e of manifestEntries) {
      const sf = typeof e.suite_file === "string" ? posix.normalize(e.suite_file.trim().replace(/\\/g, "/")) : "";
      if (sf !== suite) continue;
      const cited = [];
      if (typeof e.suite_name === "string") cited.push(e.suite_name.trim());
      if (Array.isArray(e.test_names)) for (const n of e.test_names) if (typeof n === "string") cited.push(n.trim());
      if (!cited.includes(name)) continue;
      const nodeCases = e.node_cases && typeof e.node_cases === "object" && Array.isArray(e.node_cases[name]) ? e.node_cases[name] : [];
      nodeTests.push({ ts_file: String(e.ts_file || ""), status: String(e.status || ""), node_cases: nodeCases });
    }
    return { test: name, node_tests: nodeTests };
  });
}

export async function evidenceOf(stationBin, manifestPath) {
  const sha = gitOf(["rev-parse", "HEAD"]);
  const status = gitOf(["status", "--porcelain", "--untracked-files=normal"]);
  return {
    schema: BLACKBOX_RESULTS_SCHEMA,
    git_sha: sha ? sha.trim() : null,
    git_dirty: status === null ? null : status.trim() !== "",
    station_binary_sha256: await sha256File(stationBin),
    manifest_sha256: existsSync(manifestPath) ? await sha256File(manifestPath) : null,
  };
}

function usage() {
  return [
    "Usage: node pion/station-host/tests/run-node-http-blackbox.mjs [options]",
    "  --bin <path>          Path to stillfail-station-pion binary (or STILLFAIL_MB_STATION_BIN)",
    "  --filter <substr>     Only run suites whose filename contains <substr>",
    "  --shard <i>/<n>       Deterministic 0-indexed shard slice (0 <= i < n)",
    "  --concurrency <k>     Max suites to run concurrently (default: 4)",
    "  --json [<path>]       Emit the machine-readable JSON summary (to <path>, keeping the human summary, else to stdout)",
  ].join("\n");
}

function parseShard(raw) {
  const m = /^(\d+)\/(\d+)$/.exec(String(raw || "").trim());
  if (!m) {
    console.error(`Invalid --shard value "${raw}" (expected <i>/<n>, e.g. 0/2)`);
    process.exit(2);
  }
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 0 || index >= total) {
    console.error(`Invalid --shard bounds "${raw}" (require n >= 1 and 0 <= i < n)`);
    process.exit(2);
  }
  return { index, total };
}

function parseConcurrency(raw) {
  if (!/^\d+$/.test(String(raw || "").trim())) {
    console.error(`Invalid --concurrency value "${raw}" (expected positive integer)`);
    process.exit(2);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`Invalid --concurrency value "${raw}" (expected integer >= 1)`);
    process.exit(2);
  }
  return n;
}

export function parseArgs(argv) {
  let bin = process.env.STILLFAIL_MB_STATION_BIN || "";
  let filter = "";
  let shard = null;
  let concurrency = 4;
  let jsonOut = false;
  let jsonPath = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--bin" && i + 1 < argv.length) bin = argv[++i];
    else if (a.startsWith("--bin=")) bin = a.slice("--bin=".length);
    else if (a === "--filter" && i + 1 < argv.length) filter = argv[++i];
    else if (a.startsWith("--filter=")) filter = a.slice("--filter=".length);
    else if (a === "--shard" && i + 1 < argv.length) shard = parseShard(argv[++i]);
    else if (a.startsWith("--shard=")) shard = parseShard(a.slice("--shard=".length));
    else if (a === "--concurrency" && i + 1 < argv.length) concurrency = parseConcurrency(argv[++i]);
    else if (a.startsWith("--concurrency=")) concurrency = parseConcurrency(a.slice("--concurrency=".length));
    else if (a === "--json" && i + 1 < argv.length && !argv[i + 1].startsWith("-")) jsonPath = argv[++i];
    else if (a.startsWith("--json=") && a.length > "--json=".length) jsonPath = a.slice("--json=".length);
    else if (a === "--json") jsonOut = true;
    else if (a === "-h" || a === "--help") {
      console.log(usage());
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${a}\n${usage()}`);
      process.exit(2);
    }
  }
  return { bin, filter, shard, concurrency, jsonOut, jsonPath };
}

function resolveNativePath(part, file) {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const out = execFileSync(process.execPath, [join(repoRoot, "scripts/native.ts"), "path", part, `${platform}-${arch}`], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  return join(out, file);
}

function killProcessTree(child, signal) {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  try {
    child.kill(signal);
  } catch {}
}

function printSuiteResult(r) {
  const tag = r.timedOut ? "TIMEOUT" : r.ok ? "PASS" : "FAIL";
  console.log(`${tag} ${r.suite} (${r.passed.length} pass, ${r.failed.length} fail, ${r.skipped} skip, ${r.elapsedMs}ms)`);
  for (const f of r.failed) console.log(`  FAIL: ${f}`);
  if (!r.ok && r.output) {
    const lines = r.output.trimEnd().split("\n");
    const shown = lines.length > FAILURE_TAP_MAX_LINES ? lines.slice(-FAILURE_TAP_MAX_LINES) : lines;
    if (lines.length > FAILURE_TAP_MAX_LINES) {
      console.log(`    ... (${lines.length - FAILURE_TAP_MAX_LINES} earlier TAP lines omitted) ...`);
    }
    for (const line of shown) {
      console.log(`    ${line}`);
    }
  }
}

function runSuite(suite, childEnv, activeChildren) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    let timedOut = false;
    let killTimer = null;
    const chunks = [];

    const child = spawn(
      process.execPath,
      ["--import", join(repoRoot, "station/test/setup-env.mjs"), "--test", "--test-isolation=none", "--test-reporter=tap", suite],
      {
        cwd: repoRoot,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    activeChildren.add(child);

    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, "SIGTERM");
      killTimer = setTimeout(() => {
        killProcessTree(child, "SIGKILL");
      }, 5_000);
      killTimer.unref();
    }, SUITE_TIMEOUT_MS);
    timer.unref();

    const finish = (exitCode, signal, spawnErr) => {
      activeChildren.delete(child);
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const elapsedMs = Date.now() - started;
      const tap = Buffer.concat(chunks).toString("utf8") + (spawnErr ? `\nspawn error: ${spawnErr.message}\n` : "");
      const passed = [];
      const failed = [];
      const skippedNames = [];
      let reportedSkipped = 0;
      let reportedCancelled = 0;
      for (const line of tap.split("\n")) {
        const okM = /^ok \d+ - (.+)$/.exec(line);
        if (okM) {
          if (/# SKIP\b/.test(line)) skippedNames.push(okM[1]);
          else passed.push(okM[1]);
        }
        const notOkM = /^not ok \d+ - (.+)$/.exec(line);
        if (notOkM) failed.push(notOkM[1]);
        const skipSumM = /^# skipped (\d+)\s*$/.exec(line);
        if (skipSumM) reportedSkipped = Math.max(reportedSkipped, Number(skipSumM[1]));
        const cancelSumM = /^# cancelled (\d+)\s*$/.exec(line);
        if (cancelSumM) reportedCancelled = Math.max(reportedCancelled, Number(cancelSumM[1]));
      }
      const skipped = Math.max(skippedNames.length, reportedSkipped);
      const ok =
        !spawnErr &&
        !timedOut &&
        exitCode === 0 &&
        signal === null &&
        failed.length === 0 &&
        skipped === 0 &&
        reportedCancelled === 0 &&
        passed.length >= 1;

      resolveRun({
        suite: suite.slice(repoRoot.length + 1),
        ok,
        exitCode: exitCode ?? (timedOut ? 124 : 1),
        signal,
        timedOut,
        elapsedMs,
        passed,
        failed,
        skipped,
        skippedNames,
        cancelled: reportedCancelled,
        output: ok ? "" : tap,
      });
    };

    let settled = false;
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      finish(1, null, err);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      finish(code, signal, null);
    });
  });
}

export function buildBlackboxChildEnv(baseEnv, { stationBin, meshNative, runnerBin }) {
  // Production bundles ship `stillfail-station-pion` as a multi-call binary (scripts/station-bundle.sh symlinks
  // `stillfail-pion -> stillfail-station-pion` on Unix and mb-reader.ts resolves `stillfail-station-pion.exe` on
  // Windows). Defaulting STILLFAIL_PION_READER to `stationBin` matches production (`commands.pion` runs embedded
  // `reader_cli` when realpath(STILLFAIL_PION_READER) == realpath(argv[0]), while Node-side test helpers such as
  // `blackbox-http-cold-files.test.ts` invoke `stationBin --builder packed`) and eliminates the 24-47 s serial
  // `native.ts path pion-reader` fallback build on the CI critical path whenever reader sources change.
  const pionReaderBin = baseEnv.STILLFAIL_PION_READER?.trim() || stationBin;
  // Each suite has its own Node test runner. Let setup-env create and remove a separate directory under TMPDIR.
  const env = { ...baseEnv };
  delete env.STILLFAIL_TEST_TMP;
  return {
    ...env,
    STILLFAIL_TEST_BATCH: "1",
    STILLFAIL_MB_STATION_BIN: stationBin,
    STILLFAIL_MESH_NATIVE: meshNative,
    STILLFAIL_RUNNER: runnerBin,
    STILLFAIL_PION_READER: pionReaderBin,
  };
}

async function main() {
  const { bin, filter, shard, concurrency, jsonOut, jsonPath } = parseArgs(process.argv.slice(2));
  const stationBin = resolve(bin || join(repoRoot, "../stillfail-station-pion"));
  if (!existsSync(stationBin)) {
    console.error(`stillfail-station-pion binary not found at ${stationBin} (pass --bin <path> or set STILLFAIL_MB_STATION_BIN)`);
    process.exit(2);
  }

  const meshNative = process.env.STILLFAIL_MESH_NATIVE || resolveNativePath("mesh", "mesh.node");
  const runnerBin = process.env.STILLFAIL_RUNNER || resolveNativePath("runner", "stillfail-runner");

  const allDiskSuites = readdirSync(e2eDir)
    .filter((f) => f.startsWith("blackbox-http-") && f.endsWith(".test.ts"))
    .sort()
    .map((f) => join(e2eDir, f));
  const allSuites = filter ? allDiskSuites.filter((f) => basename(f).includes(filter)) : allDiskSuites;

  const suites = selectBlackboxShard(allSuites, shard);

  if (suites.length === 0) {
    console.error(
      shard
        ? `No blackbox-http-*.test.ts suites matched shard ${shard.index}/${shard.total} (total discovered: ${allSuites.length}).`
        : "No blackbox-http-*.test.ts suites matched.",
    );
    process.exit(2);
  }

  const childEnv = buildBlackboxChildEnv(process.env, { stationBin, meshNative, runnerBin });

  const wallStart = Date.now();
  const results = new Array(suites.length);
  const activeChildren = new Set();
  let shuttingDown = false;
  const onSignal = (sig, code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of activeChildren) {
      killProcessTree(child, "SIGKILL");
    }
    activeChildren.clear();
    if (!jsonOut) console.error(`Received ${sig}, terminated running blackbox suites.`);
    process.exit(code);
  };
  process.once("SIGINT", () => onSignal("SIGINT", 130));
  process.once("SIGTERM", () => onSignal("SIGTERM", 143));

  const workerCount = Math.min(concurrency, suites.length);
  let nextIdx = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!shuttingDown && nextIdx < suites.length) {
        const idx = nextIdx++;
        const res = await runSuite(suites[idx], childEnv, activeChildren);
        results[idx] = res;
        if (!jsonOut && !shuttingDown) {
          printSuiteResult(res);
        }
      }
    }),
  );

  const wallMs = Date.now() - wallStart;
  let totalPass = 0;
  let totalFail = 0;
  let totalSkip = 0;
  let anyFail = false;
  for (const r of results) {
    totalPass += r.passed.length;
    // A suite cut at its deadline, ended by a signal or exiting non-zero with no `not ok` line failed whole: the
    // summary counts it, never "0 failed" beside a suite that did not pass.
    totalFail += r.failed.length || (!r.ok && (r.timedOut || r.signal || r.exitCode !== 0) ? 1 : 0);
    totalSkip += r.skipped;
    if (!r.ok) anyFail = true;
  }

  const discoveredOnDisk = allDiskSuites.map((f) => posix.normalize(f.slice(repoRoot.length + 1).replace(/\\/g, "/")));
  const manifestCheck = verifyBlackboxManifestResults(results, {
    checkAll: !shard && !filter,
    discovered: discoveredOnDisk,
  });
  const ok =
    !anyFail &&
    results.length > 0 &&
    totalFail === 0 &&
    totalSkip === 0 &&
    totalPass >= results.length &&
    manifestCheck.ok;
  const shardLabel = shard ? `shard ${shard.index}/${shard.total} of ${allSuites.length}` : `all ${allSuites.length}`;

  if (jsonOut || jsonPath) {
    const entries = manifestEntriesOf(defaultManifestPath);
    for (const r of results) r.cases = casesOf(r, entries);
    const evidence = await evidenceOf(stationBin, defaultManifestPath);
    const text = JSON.stringify(
      {
        ...evidence,
        binary: stationBin,
        shard: shard ? `${shard.index}/${shard.total}` : null,
        filter: filter || null,
        concurrency,
        totalDiscovered: allSuites.length,
        // Every suite the shards split among them.
        discovered: allSuites.map((f) => f.slice(repoRoot.length + 1)),
        suites: results.length,
        passed: totalPass,
        failed: totalFail,
        skipped: totalSkip,
        elapsedMs: wallMs,
        manifestCheck,
        ok,
        results,
      },
      null,
      2,
    );
    if (jsonPath) {
      writeFileSync(`${jsonPath}.part`, `${text}\n`);
      renameSync(`${jsonPath}.part`, jsonPath);
    } else {
      console.log(text);
    }
  }
  if (!jsonOut) {
    for (const err of manifestCheck.errors) {
      console.error(`MANIFEST FAIL: ${err}`);
    }
    console.log(
      `\nSummary: ${totalPass} passed, ${totalFail} failed, ${totalSkip} skipped across ${results.length} suite(s) (${shardLabel}, concurrency=${concurrency}, ${wallMs}ms).`,
    );
  }

  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
