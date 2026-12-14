// The chats a restart cut off, kept across restarts (store.ts `CUT_OFF_KEPT`, host_sessions cut_off_kept_test.pion the
// same cases): read by the open sessions (sessions_live), each by its latest turn (turns_by_session), never by every
// turn ended this week (turns_ended). Archived chats, however many and however cut off, cost nothing and are not offered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CUT_OFF_KEPT, Store } from "../src/store/store.ts";
import { testClock } from "./hub-fakes.ts";

const DAY = 24 * 60 * 60_000;
const CUT = "other: cut off by restart";

function rig() {
  const time = testClock(), store = Store.open(":memory:", null, time.clock);
  const now = store.now();
  const session = (key: string) =>
    store.insertSession({ key, connect: "chat", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: now, lastActiveAt: now });
  const ins = store.db.prepare("INSERT INTO turns(id, session_key, kind, started_at, ended_at, outcome, detail) VALUES(?,?,'message',?,?,?,?)");
  const turn = (id: string, key: string, started: number, detail: string | null) =>
    ins.run(id, key, started, started + 1, detail === null ? "completed" : "aborted", detail);
  return { store, now, session, turn };
}

test("CUT_OFF_KEPT goes by the open sessions, each by its latest turn, never by turns_ended", () => {
  const { store } = rig();
  try {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${CUT_OFF_KEPT}`).all(0, 10).map((r: any) => String(r.detail));
    const text = plan.join("\n");
    assert.ok(plan.some((d) => /^(SCAN|SEARCH) s USING (COVERING )?INDEX sessions_live\b/.test(d)), text);
    assert.ok(plan.some((d) => /SEARCH u USING COVERING INDEX turns_by_session\b/.test(d)), text);
    assert.ok(plan.some((d) => /SEARCH t USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(d)), text);
    assert.ok(!/turns_ended/.test(text), text);
    assert.ok(!plan.some((d) => /^SCAN (t|u|turns)\b/.test(d) || /^SCAN s$/.test(d)), text);
  } finally {
    store.close();
  }
});

test("a hundred archived chats cut off, with a long past, cost nothing and are not offered: the one open chat is", () => {
  const { store, now, session, turn } = rig();
  try {
    store.db.exec("BEGIN IMMEDIATE");
    for (let n = 0; n < 100; n++) {
      const key = `old-${n}`;
      session(key);
      for (let k = 0; k < 30; k++) turn(`${key}-${k}`, key, now - DAY + k * 10, null);
      turn(`${key}-cut`, key, now - DAY + 1000, CUT);
    }
    session("open");
    turn("open-0", "open", now - DAY, null);
    turn("open-cut", "open", now - DAY + 500, CUT);
    store.db.exec("COMMIT");
    // (before they are archived, all are offered, newest cut off first)
    assert.equal(store.cutOffKept(now - 7 * DAY, 200).length, 101);
    for (let n = 0; n < 100; n++) store.setArchived(`old-${n}`, true, "p");
    assert.deepEqual(store.cutOffKept(now - 7 * DAY, 200), ["open"]);
    let seen = 0;
    store.db.function("seen_turn", (_rowid) => { seen++; return 1; });
    const counted = CUT_OFF_KEPT.replace("AND t.ended_at >= ?1", "AND seen_turn(t.rowid) AND t.ended_at >= ?1");
    assert.notEqual(counted, CUT_OFF_KEPT);
    assert.equal(store.db.prepare(counted).all(now - 7 * DAY, 200).length, 1);
    assert.equal(seen, 1, `${seen} turns looked at for 1 open session among 100 archived of 3,100 turns`);
  } finally {
    store.close();
  }
});

test("CUT_OFF_KEPT: the latest turn by rowid among those started at once, let be until a later cut off, a chat left running too", () => {
  const { store, now, session, turn } = rig();
  try {
    // (two turns started at once: the one written last is the latest)
    session("tie-cut"); turn("a1", "tie-cut", now - 100, null); turn("a2", "tie-cut", now - 100, CUT);
    session("tie-on"); turn("b1", "tie-on", now - 90, CUT); turn("b2", "tie-on", now - 90, null);
    // (a later turn taken up after the cut off: not offered)
    session("taken"); turn("c1", "taken", now - 80, CUT); turn("c2", "taken", now - 70, null);
    // (a week and more ago: not offered)
    session("old"); turn("d1", "old", now - 8 * DAY, CUT);
    // (still marked running as the process before left it: offered, recover reads before runningSessions clears it)
    session("running"); turn("e1", "running", now - 60, CUT);
    store.db.prepare("UPDATE sessions SET running = 1 WHERE key = 'running'").run();
    const since = now - 7 * DAY;
    assert.deepEqual(store.cutOffKept(since, 20), ["running", "tie-cut"]);
    assert.deepEqual(store.cutOffKept(since, 1), ["running"], "newest cut off first, `most` at most");
    store.letCutOffBe(["tie-cut"]);
    assert.deepEqual(store.cutOffKept(since, 20), ["running"], "let be stays let be");
    turn("a3", "tie-cut", now - 10, CUT);
    assert.deepEqual(store.cutOffKept(since, 20), ["tie-cut", "running"], "a later cut off offered again");
  } finally {
    store.close();
  }
});
