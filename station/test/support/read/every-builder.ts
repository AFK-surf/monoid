// Every builder of the station's reader, each given what it makes an index of in one store and asked until it says done:
// what a program run as `start` runs it does, whoever made the store and wherever the program lies (a build's, a
// release's laid out).
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { keyPart, sandboxName } from "../agents/sandbox-name.ts";
import { installLegacyAgent } from "../store/legacy-agent-build.ts";
import { installLegacySaid } from "../store/legacy-said-build.ts";
import { SESSION_COUNTS } from "../store/session-counts.ts";
import { SESSION_UP_JOBS } from "../store/session-up-jobs.ts";
import { installWorkspaceUpJobs } from "../store/workspace-up-jobs.ts";

/// A builder started on the store: a line of JSON given it, the next line it says, and its end.
export type Started = { send(line: unknown): void; next(): Promise<any>; close(): Promise<unknown> };

export const session = (db: DatabaseSync, key: string, runtimeSession: string | null = null) =>
  db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, runtime_session_id, token, created_at, last_active_at, ws)
    VALUES (?1, 'chat', 'thread', 'claude', 'cc', '/w', ?2, ?1, 1, 1, 'mine')`).run(key, runtimeSession);

const openThread = (db: DatabaseSync, ts: string): number =>
  Number(db.prepare("INSERT INTO threads (surface, channel, thread_ts, created_at) VALUES ('chat', 'CHAT', ?, 1)").run(ts).lastInsertRowid);

/// Runs every builder on `db`, a new store, and holds what each made to what the store says.
export async function everyBuilder(db: DatabaseSync, start: (builder: string) => Started): Promise<void> {
  const rows = (sql: string, ...given: (string | number)[]) => db.prepare(sql).all(...given).map((row) => ({ ...row }));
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
    const builderProcess = start(builder);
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
}
