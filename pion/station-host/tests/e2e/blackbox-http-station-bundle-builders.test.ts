// Black-box parity tests for `station/test/station-bundle-builders.test.ts` against the real
// multi-call `stillfail-station-pion` binary (`STILLFAIL_MB_STATION_BIN`):
// 1. `status --data <dir>` starts cleanly and exits 0.
// 2. `--pion-reader --version` reports `modes:` and, on a release build, `target=<platform>-<arch>`.
// 3. `--pion-reader --builder live-locator` finds a Claude transcript.
// 4. All 26 `--pion-reader --builder <name>` modes process a batch to `done: true` and populate SQLite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { everyBuilder, session } from "../../../../station/test/support/read/every-builder.ts";
import { JsonLineProc } from "./builders-front-serve-helpers.ts";
import { emptyStore, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

const bin = process.env.STILLFAIL_MB_STATION_BIN;
/// What asks the program alone needs no launcher, runner or mesh, as a store made by a station does (`skip`).
const binSkip = !bin && "STILLFAIL_MB_STATION_BIN not set";

setupRetireHarness();

/// An empty station's store in `data`, open to write in.
async function openStore(data: string): Promise<DatabaseSync> {
  await emptyStore(data);
  return new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
}

test("blackbox HTTP: station-bundle-builders status command starts cleanly", { skip: binSkip, timeout: 30000 }, () => {
  const data = mkdtempSync(join(tmpdir(), "station-bundle-builders-status-"));
  try {
    const run = spawnSync(bin!, ["status", "--data", data], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("blackbox HTTP: station-bundle-builders --pion-reader --version reports modes", { skip: binSkip, timeout: 30000 }, () => {
  const run = spawnSync(bin!, ["--pion-reader", "--version"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /modes:/);
  const modes = /modes:(\S+)/.exec(run.stdout)![1]!.split(",");
  for (const mode of ["live-locator", "session-backfill", "session-counts", "post-blocks", "said", "turn-counts", "recent-chat", "search-scope", "session-list", "session-bindings", "session-up-jobs", "workspace-up-jobs", "widget-sources", "cc-index", "card-posts", "people-since", "archive-marks", "outflow-chats", "signin-save"]) {
    assert.ok(modes.includes(mode), `missing builder mode ${mode} in ${run.stdout}`);
  }
});

// The program says the target it was built for as pion/station-host/scripts/build.sh stamps it (STH_TARGET_NAME and
// STH_PION_SHA, always both): a release build names this platform and its Pion; a binary pionc built outside build.sh
// is stamped with neither, `unknown` for both, never a wrong target nor half a stamp.
test("blackbox HTTP: station-bundle-builders --pion-reader --version reports its target as built", { skip: binSkip, timeout: 30000 }, () => {
  const run = spawnSync(bin!, ["--pion-reader", "--version"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const m = /^stillfail-pion \S+ \(target=([^,\s]+), pion=([^)\s]+)\) modes:\S+$/m.exec(run.stdout);
  assert.ok(m, run.stdout);
  const [, target, pion] = m!;
  if (pion === "unknown") assert.equal(target, "unknown", "an unstamped build names no target");
  else {
    assert.equal(target, `${process.platform}-${process.arch}`);
    assert.match(pion!, /^[0-9a-f]{7,40}$/);
  }
});

test("blackbox HTTP: station-bundle-builders live-locator finds transcript", { skip, timeout: 30000 }, async () => {
  const data = mkdtempSync(join(tmpdir(), "station-bundle-builders-live-"));
  const db = await openStore(data);
  const locator = new JsonLineProc(bin!, ["--pion-reader", "--builder", "live-locator", "--db", join(data, "stillfail.db"), "--data", data, "--sep", sep]);
  try {
    session(db, "one", "current");
    const directory = join(data, "transcripts", "claude", "-w");
    const path = join(directory, "current.jsonl");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, "");
    // One lookup as the station asks it: for each batch of sources the hints it has (none), each batch of paths taken.
    locator.send({ type: "locate", id: 1, key: "one", profiles: [] });
    const paths: unknown[] = [];
    for (;;) {
      const message = await locator.next();
      assert.equal(message.id, 1, JSON.stringify(message));
      if (message.type === "hints") {
        locator.send({ type: "hints", id: 1, hints: { elsewhere: [], rollouts: [], said: [] } });
      } else if (message.type === "batch") {
        paths.push(...message.paths);
        locator.send({ type: "accepted", id: 1, accepted: true });
      } else {
        const { type, runtime, current, identity } = message;
        assert.deepEqual({ type, runtime, current, runtimeSessionId: identity?.runtimeSessionId }, { type: "done", runtime: "claude", current: true, runtimeSessionId: "current" });
        break;
      }
    }
    assert.deepEqual(paths, [{ path, runtime: "claude" }]);
  } finally {
    await locator.close();
    db.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("blackbox HTTP: station-bundle-builders all 26 --builder modes process batch and populate SQLite", { skip, timeout: 60000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "station-bundle-builders-all-"));
  const path = join(directory, "stillfail.db");
  const db = await openStore(directory);
  try {
    await everyBuilder(db, (builder) => new JsonLineProc(bin!, ["--pion-reader", "--builder", builder, "--db", path]));
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
