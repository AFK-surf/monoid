import assert from "node:assert/strict";
import { test } from "node:test";
import { SESSIONS_AT_WORK, SESSIONS_AT_WORK_CANDIDATES, workspaceSessionsToMeasure, workspaceWorking } from "../src/jobs/workspace-size.ts";
import { Store } from "../src/store/store.ts";

for (const matching of [false, true]) test(`a workspace sweep does not read unrelated running jobs (${matching ? "one matching job" : "no matching job"})`, () => {
  const reads: number[] = [];
  for (const unrelated of [40, 400]) {
    const store = Store.open(":memory:"), db = store.db;
    try {
      store.insertSession({ key: "mine", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "mine", createdAt: 1, lastActiveAt: 1 });
      for (let i = 0; i < unrelated; i++) store.insertJob({ id: `remote_${i}`, sessionKey: `other-${i}`,
        name: "queued", command: "true", cwd: "/", port: null, token: `token-${i}`, state: "running", pgid: null,
        exitCode: null, startedAt: i, endedAt: null, restarts: 0, log: "/dev/null", watch: false, queued: true });
      if (matching) store.insertJob({ id: "mine-job", sessionKey: "mine", name: "mine", command: "true", cwd: "/", port: null,
        token: "mine-job", state: "running", pgid: null, exitCode: null, startedAt: 1, endedAt: null, restarts: 0, log: "/dev/null", watch: false });
      let seen = 0;
      db.function("workspace_sweep_job_seen", () => { seen++; return 1; });
      const observed = new Proxy(db, { get(target, property) {
        if (property === "prepare") return (sql: string) => target.prepare(sql === SESSIONS_AT_WORK
          ? sql.replaceAll("WHERE session = s.key", "WHERE session = s.key AND workspace_sweep_job_seen()") : sql);
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      assert.deepEqual(workspaceSessionsToMeasure(observed, []).map((s) => s.key), matching ? ["mine"] : []);
      reads.push(seen);
    } finally { store.close(); }
  }
  assert.deepEqual(reads, matching ? [1, 1] : [0, 0]);
});

test("a workspace sweep includes running sessions, processes, jobs and waits only", () => {
  const store = Store.open(":memory:");
  try {
    for (const key of ["idle", "turn", "process", "service", "waiting", "archived"]) {
      store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: 1, lastActiveAt: 1 });
    }
    store.setRunning("turn", true);
    store.insertJob({ id: "service-job", sessionKey: "service", name: "service", command: "true", cwd: "/", port: 9000,
      token: "service-job", state: "running", pgid: null, exitCode: null, startedAt: 1, endedAt: null, restarts: 0, log: "/dev/null", watch: false });
    store.db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared) VALUES ('t','waiting','user',0,1,'completed','waiting')").run();
    store.db.prepare("UPDATE sessions SET archived_at=1 WHERE key='archived'").run();
    const selected = workspaceSessionsToMeasure(store.db, ["process"]).map((s) => s.key).sort();
    assert.deepEqual(selected, ["process", "service", "turn", "waiting"]);
  } finally { store.close(); }
});

test("a workspace sweep keeps answering while an old active-job lookup is being prepared", () => {
  const store = Store.open(":memory:");
  try {
    for (const key of ["job", "idle"]) store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc",
      workspace: `/w/${key}`, token: key, createdAt: 1, lastActiveAt: 1 });
    store.insertJob({ id: "watch", sessionKey: "job", name: "watch", command: "true", cwd: "/", port: null,
      token: "watch", state: "running", pgid: null, exitCode: null, startedAt: 1, endedAt: null, restarts: 0, log: "/dev/null", watch: true });
    store.db.exec("DROP TABLE active_watch_jobs; DROP TABLE active_other_jobs");
    assert.deepEqual(workspaceSessionsToMeasure(store.db, []).map((s) => s.key), ["job"]);
    assert.deepEqual([...store.runningJobSessions([])], []);
  } finally { store.close(); }
});

test("a workspace sweep follows changing sessions and jobs", () => {
  const store = Store.open(":memory:");
  try {
    for (let i = 0; i < 8; i++) store.insertSession({ key: `s${i}`, connect: "ember", runtime: "claude", profile: "cc",
      workspace: `/w/${i}`, token: `s${i}`, createdAt: 1, lastActiveAt: 1 });
    store.db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared) VALUES ('t','s3','user',0,1,'completed','waiting')").run();
    const put = store.db.prepare(`INSERT OR REPLACE INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log, watch)
      VALUES (?, ?, 'job', 'true', '/', ?, ?, 1, '/dev/null', ?)`);
    const session = store.db.prepare("UPDATE sessions SET running = ?, archived_at = ? WHERE key = ?");
    let seed = 0x54821;
    const next = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    const processState = (key: string) => key === "s5" ? "running" : "cold";
    for (let i = 0; i < 120; i++) {
      const id = `job-${next(16)}`, key = `s${next(8)}`;
      put.run(id, key, id, next(3) === 0 ? "exited" : "running", next(2));
      session.run(next(4) === 0 ? 1 : 0, next(5) === 0 ? 1 : null, `s${next(8)}`);
      const expected = store.liveSessions().filter((s) => workspaceWorking(store, processState, s.key)).map((s) => s.key);
      assert.deepEqual(workspaceSessionsToMeasure(store.db, ["s5"]).map((s) => s.key), expected);
    }
  } finally { store.close(); }
});

/// `db` with the sessions each statement of the sweep looks at counted: `fast` the live ones SESSIONS_AT_WORK_CANDIDATES
/// checks (each it was given; an archived one only found by its key), `slow` those SESSIONS_AT_WORK reads (the latest
/// shown).
function countingSweep(db: Store["db"]): { db: Store["db"]; fast: () => number; slow: () => number } {
  let fast = 0, slow = 0;
  db.function("workspace_sweep_fast_read", () => { fast++; return 1; });
  db.function("workspace_sweep_session_read", () => { slow++; return 1; });
  const counted = new Proxy(db, { get(target, property) {
    if (property === "prepare") return (sql: string) => target.prepare(sql === SESSIONS_AT_WORK
      ? sql.replace("WHERE s.running = 1", "WHERE workspace_sweep_session_read() AND (s.running = 1").replace("= 'waiting'\n", "= 'waiting')\n")
      : sql === SESSIONS_AT_WORK_CANDIDATES ? sql.replace("WHERE s.archived_at IS NULL AND (", "WHERE s.archived_at IS NULL AND CASE WHEN s.archived_at IS NULL THEN workspace_sweep_fast_read() END AND (") : sql);
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return { db: counted, fast: () => fast, slow: () => slow };
}

test("a workspace sweep reads the sessions shown, the latest active first, MEASURED_MOST at most: never the archived", () => {
  const store = Store.open(":memory:");
  try {
    for (let i = 0; i < 30; i++) store.insertSession({ key: `old-${i}`, connect: "ember", runtime: "claude", profile: "cc",
      workspace: `/w/old-${i}`, token: `old-${i}`, createdAt: 1, lastActiveAt: 1 });
    store.db.exec("UPDATE sessions SET archived_at = 2, running = 1");
    for (let i = 0; i < 6; i++) store.insertSession({ key: `s${i}`, connect: "ember", runtime: "claude", profile: "cc",
      workspace: `/w/${i}`, token: `s${i}`, createdAt: 1, lastActiveAt: 10 + i });
    const sweep = countingSweep(store.db);
    // Ready: only the sessions it was given are looked at, none archived (running ones included) nor idle.
    assert.deepEqual(workspaceSessionsToMeasure(sweep.db, ["s1", "s4"], 4).map((s) => s.key), ["s4"]);
    assert.deepEqual([sweep.fast(), sweep.slow()], [2, 0], "s1 and s4 alone");
    // Either wait's lookup still being filled: the latest four shown, none archived, as before.
    for (const meta of ["session_recover_wait_meta", "session_awake_wait_meta"]) {
      store.db.exec(`UPDATE ${meta} SET complete = 0`);
      const before = [sweep.fast(), sweep.slow()];
      assert.deepEqual(workspaceSessionsToMeasure(sweep.db, ["s1", "s4"], 4).map((s) => s.key), ["s4"]);
      assert.deepEqual([sweep.fast() - before[0]!, sweep.slow() - before[1]!], [0, 4], `${meta} not complete: the latest four shown`);
      store.db.exec(`UPDATE ${meta} SET complete = 1`);
    }
    assert.deepEqual(workspaceSessionsToMeasure(sweep.db, ["s5"], 0), [], "none at most none");
  } finally { store.close(); }
});

test("a workspace sweep takes waits from their lookups: open turns waiting only when latest, rate limits never", () => {
  const store = Store.open(":memory:");
  try {
    for (const [i, key] of ["open-latest", "open-earlier", "rate-limited", "ended-waiting", "idle"].entries()) store.insertSession({ key,
      connect: "ember", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: 1, lastActiveAt: 10 + i });
    const turn = store.db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,detail,declared) VALUES (?,?,'user',?,?,?,?,?)");
    turn.run("a1", "open-latest", 1, 2, "completed", null, "final");
    turn.run("a2", "open-latest", 3, null, null, null, "waiting");
    turn.run("b1", "open-earlier", 1, null, null, null, "waiting");
    turn.run("b2", "open-earlier", 3, 4, "completed", null, "final");
    turn.run("c1", "rate-limited", 1, 2, "failed", "rate_limit: try later", null);
    turn.run("d1", "ended-waiting", 1, 2, "completed", null, "waiting");
    turn.run("e1", "idle", 1, 2, "completed", null, "final");
    const sweep = countingSweep(store.db);
    const want = store.liveSessions().filter((s) => workspaceWorking(store, () => "cold", s.key)).map((s) => s.key);
    assert.deepEqual(want, ["ended-waiting", "open-latest"]);
    assert.deepEqual(workspaceSessionsToMeasure(sweep.db, []).map((s) => s.key), want);
    assert.deepEqual([sweep.fast(), sweep.slow()], [2, 0], "read by the waits' lookups");
  } finally { store.close(); }
});

test("a workspace sweep read by its lookups answers as one read of the sessions shown, through changing turns", () => {
  const store = Store.open(":memory:");
  try {
    for (let i = 0; i < 10; i++) store.insertSession({ key: `s${i}`, connect: "ember", runtime: "claude", profile: "cc",
      workspace: `/w/${i}`, token: `s${i}`, createdAt: 1, lastActiveAt: 1 });
    const put = store.db.prepare(`INSERT OR REPLACE INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log, watch)
      VALUES (?, ?, 'job', 'true', '/', ?, ?, 1, '/dev/null', ?)`);
    const turn = store.db.prepare(`INSERT OR REPLACE INTO turns(id,session_key,kind,started_at,ended_at,outcome,detail,declared)
      VALUES (?,?,'user',?,?,?,?,?)`);
    const session = store.db.prepare("UPDATE sessions SET running = ?, archived_at = ?, last_active_at = ? WHERE key = ?");
    let seed = 0x2b1d7;
    const next = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    const sweep = countingSweep(store.db);
    for (let i = 0; i < 300; i++) {
      const id = `job-${next(12)}`;
      put.run(id, `s${next(10)}`, id, next(3) === 0 ? "exited" : "running", next(2));
      const ended = next(3) === 0 ? null : next(50);
      turn.run(`t-${next(20)}`, `s${next(10)}`, next(30), ended, ended === null ? null : next(2) ? "completed" : "failed",
        next(3) === 0 ? "rate_limit: x" : null, ["waiting", "final", null][next(3)]);
      session.run(next(4) === 0 ? 1 : 0, next(6) === 0 ? 1 : null, next(5), `s${next(10)}`);
      const processes = [`s${next(10)}`];
      for (const most of [1000, 3, 1]) {
        const fast = sweep.fast(), slow = sweep.slow();
        const got = workspaceSessionsToMeasure(sweep.db, processes, most).map((s) => s.key);
        assert.equal(sweep.slow(), slow, "read by the lookups");
        assert.ok(sweep.fast() >= fast);
        const want = (store.db.prepare(SESSIONS_AT_WORK).all(JSON.stringify(processes), most) as { key: string }[]).map((s) => s.key);
        assert.deepEqual(got, want, `step ${i}, at most ${most}`);
      }
    }
  } finally { store.close(); }
});
