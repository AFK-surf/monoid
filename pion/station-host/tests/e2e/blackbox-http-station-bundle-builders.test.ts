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
import { keyPart, sandboxName } from "../../../../station/test/support/agents/sandbox-name.ts";
import { installLegacyAgent } from "../../../../station/test/support/store/legacy-agent-build.ts";
import { installLegacySaid } from "../../../../station/test/support/store/legacy-said-build.ts";
import { SESSION_COUNTS } from "../../../../station/test/support/store/session-counts.ts";
import { SESSION_UP_JOBS } from "../../../../station/test/support/store/session-up-jobs.ts";
import { installWorkspaceUpJobs } from "../../../../station/test/support/store/workspace-up-jobs.ts";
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

const session = (db: DatabaseSync, key: string, runtimeSession: string | null = null) =>
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, runtime_session_id, token, created_at, last_active_at, ws)
    VALUES (?1, 'chat', 'thread', 'claude', 'cc', '/w', ?2, ?1, 1, 1, 'mine')`).run(key, runtimeSession);

const openThread = (db: DatabaseSync, ts: string): number =>
  Number(db.prepare("INSERT INTO threads (surface, channel, thread_ts, created_at) VALUES ('chat', 'CHAT', ?, 1)").run(ts).lastInsertRowid);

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
  const rows = (sql: string, ...given: (string | number)[]) => db.prepare(sql).all(...given).map((row) => ({ ...row }));
  try {
    const thread = openThread(db, "old");
    db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, 'old-cc', 'chat', 1)").run(thread);
    db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,ts,at) VALUES (?,1,'message','agent','s','post',1)").run(thread);
    const saidThread = openThread(db, "old-said");
    const put = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,ts,at) VALUES (?,?,'message',?,?,?,?)");
    put.run(saidThread, 1, "agent", "s", "first", 1);
    for (let n = 2; n <= 70; n++) put.run(saidThread, n, "person", "p", `m${n}`, n);
    db.prepare("UPDATE thread_state SET said_other_known=0 WHERE thread=?").run(saidThread);
    const turn = db.prepare("INSERT INTO turns(id,session_key,kind,started_at) VALUES (?,'old-turn','input',?)");
    for (let n = 0; n < 70; n++) turn.run(`old-${n}`, n);
    db.prepare("DELETE FROM session_turns WHERE session='old-turn'").run();
    db.exec("UPDATE post_blocks_meta SET fresh = 0; DELETE FROM post_blocks");
    session(db, "old-count");
    db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared) VALUES ('old-wait','old-count','user',0,1,'completed','waiting')").run();
    db.exec("DELETE FROM session_recover_waits; UPDATE session_recover_wait_meta SET cursor=NULL,complete=0 WHERE id=1");
    db.exec("DELETE FROM session_count_seen; UPDATE session_count_meta SET last_rowid=NULL, end_rowid=(SELECT max(rowid) FROM sessions), complete=0");
    db.exec("DELETE FROM session_list_rows; UPDATE session_list_meta SET last_rowid=NULL, end_rowid=(SELECT max(rowid) FROM sessions), complete=0");
    db.exec("INSERT INTO bindings(connect,session_key) VALUES('old-binding','old-count'); DELETE FROM session_binding_rows; UPDATE session_binding_meta SET last_rowid=NULL, end_rowid=(SELECT max(rowid) FROM bindings), complete=0");
    db.exec("INSERT INTO pins(viewer,session,at) VALUES('old-viewer','old-count',1); DELETE FROM archive_pin_rows; UPDATE archive_mark_meta SET last_rowid=NULL, end_rowid=(SELECT max(rowid) FROM pins), complete=0 WHERE kind='pins'");
    db.exec(`INSERT INTO jobs (id, session_key, name, command, cwd, token, state, pgid, started_at, log, ran_at)
      VALUES ('old-job', 'old-count', 'old-job', 'true', '/', 'old-job', 'running', 12345, 1, '/dev/null', 1)`);
    db.exec("DELETE FROM session_up_job_rows; UPDATE session_up_job_meta SET fresh=0");
    // What copies the old jobs is put in as it was: finishing it once took its triggers out.
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'workspace_up_*'").all()) db.exec(`DROP TRIGGER ${name}`);
    db.exec("DROP TABLE workspace_up_meta; DROP TABLE workspace_up_sessions; DROP TABLE workspace_up_session_replaced");
    installWorkspaceUpJobs(db);
    db.prepare("INSERT INTO chat_shares(session,shared,write,by,at) VALUES (?,?,0,'a',1)")
      .run("old-share", JSON.stringify([{ workspace: "other", name: "Other", used: 1 }]));
    db.prepare("UPDATE entries SET attachments=? WHERE thread=? AND n=1")
      .run(JSON.stringify([{ path: "/w/bundle.html", name: "bundle.html" }]), thread);
    db.prepare("UPDATE entries SET card=? WHERE thread=? AND n=1").run('{"type":"text"}', thread);
    db.prepare("DELETE FROM widget_source_rows WHERE thread=?").run(thread);
    db.prepare("DELETE FROM widget_source_scopes WHERE thread=?").run(thread);
    db.prepare("DELETE FROM card_posts WHERE thread=?").run(thread);
    db.prepare("DELETE FROM card_post_scopes WHERE thread=?").run(thread);
    installLegacySaid(db);
    installLegacyAgent(db);
    for (const [builder, message] of [
      ["session-backfill", {}],
      ["session-backfill", { kind: "recovery" }],
      ["session-backfill", { kind: "sandbox" }],
      ["session-backfill", { kind: "directory" }],
      ["session-backfill", { kind: "chat-share" }],
      ["session-backfill", { kind: "process-jobs" }],
      ["session-backfill", { kind: "legacy-said" }],
      ["session-backfill", { kind: "legacy-agent" }],
      ["session-counts", {}],
      ["post-blocks", { thread, after: 0 }],
      ["said", { thread: saidThread }],
      ["turn-counts", { session: "old-turn" }],
      ["recent-chat", { scope: JSON.stringify([null, null]) }],
      ["search-scope", { scope: "all" }],
      ["session-list", { scope: "all" }],
      ["session-bindings", { scope: "all" }],
      ["session-up-jobs", { session: "old-count" }],
      ["session-up-jobs", { session: "old-count", first: thread }],
      ["workspace-up-jobs", { scope: "all" }],
      ["widget-sources", { thread }],
      ["cc-index", { session: "old-cc" }],
      ["card-posts", { thread }],
      ["people-since", { thread: saidThread, people: true }],
      ["archive-marks", { scope: "all" }],
      ["outflow-chats", { scope: "H" }],
      ["signin-save", "s"],
    ] as const) {
      const builderProcess = new JsonLineProc(bin!, ["--pion-reader", "--builder", builder, "--db", path]);
      try {
        let done = false;
        for (let batch = 0; batch < 10 && !done; batch++) {
          builderProcess.send(message);
          let answer = await builderProcess.next();
          for (; answer.take === true || answer.give === true; answer = await builderProcess.next()) {
            if (answer.take === true) builderProcess.send({ permit: true });
          }
          assert.equal(answer.error, undefined, builder);
          done = answer.done;
        }
        assert.equal(done, true, builder);
      } finally {
        await builderProcess.close();
      }
    }
    assert.equal(db.prepare("SELECT complete FROM post_blocks_coverage WHERE thread=?").get(thread)?.complete, 1);
    assert.deepEqual(rows("SELECT bucket FROM post_blocks WHERE thread=? AND author='s'", thread), [{ bucket: 0 }]);
    assert.equal(db.prepare("SELECT said_other_n FROM thread_state WHERE thread=?").get(saidThread)?.said_other_n, 1);
    assert.equal(db.prepare("SELECT n FROM session_turns WHERE session='old-turn'").get()?.n, 70);
    assert.equal(db.prepare("SELECT complete FROM session_recover_wait_meta WHERE id=1").get()?.complete, 1);
    assert.deepEqual(rows("SELECT session FROM session_recover_waits"), [{ session: "old-count" }]);
    assert.equal(db.prepare("SELECT name FROM sandbox_name_rows WHERE session=?").get("old-count")?.name, sandboxName(keyPart("old-count")));
    assert.equal(db.prepare("SELECT root FROM session_dir_rows WHERE session=?").get("old-count")?.root, "/w");
    assert.equal(db.prepare("SELECT workspace FROM chat_share_targets WHERE session=?").get("old-share")?.workspace, "other");
    assert.equal(db.prepare("SELECT job FROM process_job_rows WHERE job=?").get("old-job")?.job, "old-job");
    assert.equal(db.prepare("SELECT scanned FROM legacy_said_meta WHERE id=1").get()?.scanned, 1);
    assert.equal(db.prepare("SELECT scanned FROM legacy_agent_meta WHERE id=1").get()?.scanned, 1);
    assert.equal(db.prepare("SELECT complete FROM session_count_meta").get()?.complete, 1);
    assert.deepEqual(rows(SESSION_COUNTS), [{ connect: "chat", ws: "mine", n: 1 }]);
    assert.equal(db.prepare("SELECT session FROM session_list_rows WHERE ws='mine'").get()?.session, "old-count");
    assert.equal(db.prepare("SELECT connect FROM session_binding_rows WHERE session='old-count'").get()?.connect, "old-binding");
    assert.equal(db.prepare("SELECT session FROM archive_pin_rows WHERE session='old-count'").get()?.session, "old-count");
    assert.deepEqual(rows(SESSION_UP_JOBS, "old-count"), [{ id: "old-job" }]);
    assert.equal(db.prepare("SELECT ready FROM workspace_up_meta").get()?.ready, 1);
    assert.deepEqual(rows("SELECT session, ws FROM workspace_up_sessions"), [{ session: "old-count", ws: "mine" }]);
    assert.equal(db.prepare("SELECT name FROM widget_source_rows WHERE thread=? AND path='/w/bundle.html'").get(thread)?.name, "bundle.html");
    assert.equal(db.prepare("SELECT complete FROM cc_sessions WHERE session='old-cc'").get()?.complete, 1);
    assert.equal(db.prepare("SELECT n FROM card_posts WHERE thread=?").get(thread)?.n, 1);
    assert.equal(db.prepare("SELECT complete FROM legacy_people_time_scopes WHERE thread=?").get(saidThread)?.complete, 1);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
