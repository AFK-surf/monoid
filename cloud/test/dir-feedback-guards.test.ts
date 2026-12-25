import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { clock } from "../src/auth.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryFeedback } from "../src/directory/feedback.ts";
import { initSchema } from "../src/directory/schema.ts";
import { chatWorkspaceNamed } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";
import type { AccountEvent, AdminList } from "../src/types.ts";

const WS_1 = "01JABCDEFGHJKMNPQRSTVWXYZ1";

function makeFixture() {
  const sqlite = new DatabaseSync(":memory:");
  const ctx = {
    storage: {
      sql: {
        exec(query: string, ...args: unknown[]) {
          if (args.length === 0 && query.includes(";") && !/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query)) {
            sqlite.exec(query);
            return { toArray: () => [], rowsWritten: 0 };
          }
          const stmt = sqlite.prepare(query);
          if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
            const rows = stmt.all(...(args as never[]));
            return { toArray: () => rows, rowsWritten: rows.length };
          }
          const res = stmt.run(...(args as never[]));
          return { toArray: () => [], rowsWritten: Number(res.changes) };
        },
      },
      transactionSync<T>(fn: () => T): T {
        sqlite.exec("BEGIN");
        try {
          const out = fn();
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState;

  const db = new DirectoryDb(ctx, { PUBLIC_ORIGIN: "https://app.still.fail" } as Env);
  initSchema(db, {
    freePlan() {},
    stationMembers() {},
    stationCapFloor() {},
  });

  const adminChanges: AdminList[][] = [];
  const toldEvents: Array<{ subs: string[]; events: AccountEvent[] }> = [];
  const host = {
    adminChanged(...lists: AdminList[]) {
      adminChanges.push(lists);
    },
    tell(subs: Iterable<string>, ...events: AccountEvent[]) {
      toldEvents.push({ subs: [...subs], events });
    },
  } as unknown as DirectoryHost;

  const feedback = new DirectoryFeedback(db, host);

  db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'Alice', 100)");
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Alpha', 'u1', 100)", WS_1);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'u1', 'owner', 100)", WS_1);
  db.run("INSERT INTO stations (id, last_seen, version) VALUES ('st_1', 100, '1.0.0')");
  db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, 'st_1', 'willow', 100, 'u1')", WS_1);

  return { sqlite, db, feedback, adminChanges, toldEvents };
}

function setClockSec(t: test.TestContext, sec: number): void {
  const orig = clock.now;
  clock.now = () => sec * 1000;
  t.after(() => {
    clock.now = orig;
  });
}

test("fixedUntold handles valid non-object JSON context and non-array fixed_parts without throwing", (t) => {
  setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.db.run(
    `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, status, fixed_in, fixed_parts, created_at, updated_at)
     VALUES ('fb_bad', 1, 'k1', 'stable', 'station:st_1', 'st_1', ?, NULL, 'bad json shape', 'body', 'station', 'ada', 'null', 'fixed', 500, 'null', 1000, 1000)`,
    WS_1,
  );
  f.db.run(
    `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, status, fixed_in, fixed_parts, created_at, updated_at)
     VALUES ('fb_arr', 2, 'k2', 'stable', 'station:st_1', 'st_1', ?, NULL, 'array context', 'body', 'station', 'ada', '[1,2]', 'fixed', 501, '{"bad":true}', 1000, 1000)`,
    WS_1,
  );
  f.db.run(
    `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, status, fixed_in, fixed_parts, created_at, updated_at)
     VALUES ('fb_ok', 3, 'k3', 'beta', 'station:st_1', 'st_1', ?, NULL, 'good row', 'body', 'station', 'ada', '{"session":"s3","thread":"t3","desktopPlatform":"mac"}', 'fixed', 502, '["station", 42]', 1000, 1000)`,
    WS_1,
  );

  const untold = f.feedback.fixedUntold("st_1");
  assert.deepEqual(untold, [
    {
      desktopPlatform: null,
      id: "fb_bad",
      number: 1,
      title: "bad json shape",
      channel: "stable",
      version: 500,
      parts: [],
      session: null,
      thread: null,
    },
    {
      desktopPlatform: null,
      id: "fb_arr",
      number: 2,
      title: "array context",
      channel: "stable",
      version: 501,
      parts: [],
      session: null,
      thread: null,
    },
    {
      desktopPlatform: "mac",
      id: "fb_ok",
      number: 3,
      title: "good row",
      channel: "beta",
      version: 502,
      parts: ["station"],
      session: "s3",
      thread: "t3",
    },
  ]);
});

test("adminFeedbackItem wraps non-object JSON context as { text } instead of returning non-object values", (t) => {
  setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  f.db.run(
    `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, status, created_at, updated_at)
     VALUES ('fb_null', 1, 'k1', 'stable', 'station:st_1', 'st_1', ?, NULL, 'null ctx', 'body', 'station', 'ada', 'null', 'new', 1000, 1000)`,
    WS_1,
  );
  f.db.run(
    `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, status, created_at, updated_at)
     VALUES ('fb_arr', 2, 'k2', 'stable', 'station:st_1', 'st_1', ?, NULL, 'arr ctx', 'body', 'station', 'ada', '[1,2]', 'new', 1000, 1000)`,
    WS_1,
  );
  f.db.run(
    `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, status, created_at, updated_at)
     VALUES ('fb_none', 3, 'k3', 'stable', 'station:st_1', 'st_1', ?, NULL, 'no ctx', 'body', 'station', 'ada', NULL, 'new', 1000, 1000)`,
    WS_1,
  );

  assert.deepEqual(f.feedback.adminFeedbackItem("fb_null").context, { text: "null" });
  assert.deepEqual(f.feedback.adminFeedbackItem("fb_arr").context, { text: "[1,2]" });
  assert.equal(f.feedback.adminFeedbackItem("fb_none").context, null);
});

test("feedbackOf notifies adminChanged('feedback') once when marking undelivered team replies delivered", (t) => {
  setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  const added = f.feedback.addFeedback({
    key: "k_deliver",
    channel: "stable",
    sender: "station:st_1",
    station: "st_1",
    workspace: WS_1,
    account: null,
    title: "help",
    body: "details",
    area: "station",
    reporter: "ada",
    context: JSON.stringify({ workspace: WS_1, session: "chat_1" }),
    logs: null,
  });
  assert.ok(added);

  const replied = f.feedback.replyToFeedback(added.id, "team@example.test", "Fixed in next build");
  assert.equal("delivery" in replied && replied.delivery, "pending");
  f.adminChanges.length = 0;

  // First read marks delivered_at and notifies open admin consoles.
  const first = f.feedback.feedbackOf("u1", WS_1);
  assert.equal(first.feedback.length, 1);
  assert.deepEqual(f.adminChanges, [["feedback"]]);
  assert.equal(f.feedback.adminFeedbackItem(added.id).replies?.[0]?.delivery, "delivered");

  // Second read has no newly delivered replies and emits no redundant admin event.
  f.adminChanges.length = 0;
  f.feedback.feedbackOf("u1", WS_1);
  assert.deepEqual(f.adminChanges, []);
});

test("chatWorkspaceNamed falls back to context.link when context.workspace is empty or blank", (t) => {
  setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  const ctxEmpty = JSON.stringify({
    workspace: "",
    link: `https://app.still.fail/o/${WS_1}/st_1/chat_1`,
    session: "chat_1",
  });
  const ctxSpaces = JSON.stringify({
    workspace: "   ",
    link: `https://app.still.fail/o/${WS_1}/st_1/chat_2`,
    session: "chat_2",
  });
  assert.equal(chatWorkspaceNamed(ctxEmpty), WS_1);
  assert.equal(chatWorkspaceNamed(ctxSpaces), WS_1);

  const added = f.feedback.addFeedback({
    key: "k_link_fallback",
    channel: "stable",
    sender: "station:st_1",
    station: "st_1",
    workspace: WS_1,
    account: null,
    title: "link fallback",
    body: "details",
    area: "station",
    reporter: "ada",
    context: ctxEmpty,
    logs: null,
  });
  assert.ok(added);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = ?", added.id)?.chat_workspace, WS_1);

  const replied = f.feedback.replyToFeedback(added.id, "team@example.test", "Reply via link workspace");
  assert.equal("delivery" in replied && replied.delivery, "pending");
  assert.equal(f.feedback.feedbackOf("u1", WS_1).feedback.length, 1);
  assert.ok(f.feedback.feedbackLatestFor([WS_1])[WS_1]);
});

test("addFeedback keeps chat_workspace NULL for account reports and toldFixed ignores wontfix reports", (t) => {
  setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  const acct = f.feedback.addFeedback({
    key: "k_acct",
    channel: "stable",
    sender: "account:u1",
    station: null,
    workspace: null,
    account: "u1",
    title: "web report",
    body: "details",
    area: "web",
    reporter: "Alice",
    context: JSON.stringify({ workspace: WS_1, session: "chat_1" }),
    logs: null,
  });
  assert.ok(acct);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = ?", acct.id)?.chat_workspace, null);

  const st = f.feedback.addFeedback({
    key: "k_wontfix",
    channel: "stable",
    sender: "station:st_1",
    station: "st_1",
    workspace: WS_1,
    account: null,
    title: "wontfix report",
    body: "details",
    area: "station",
    reporter: "ada",
    context: JSON.stringify({ workspace: WS_1, session: "chat_2" }),
    logs: null,
  });
  assert.ok(st);
  f.feedback.setFeedbackStatus(st.id, "wontfix");
  f.feedback.markFixed([{ number: st.number, version: 900, parts: ["station"] }]);
  assert.equal(f.feedback.fixedUntold("st_1").length, 0);

  f.adminChanges.length = 0;
  f.feedback.toldFixed("st_1", [st.id]);
  assert.equal(f.db.one("SELECT told_at FROM feedback WHERE id = ?", st.id)?.told_at, null);
  assert.deepEqual(f.adminChanges, []);
});
