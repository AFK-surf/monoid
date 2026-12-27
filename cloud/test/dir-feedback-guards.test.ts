import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { clock } from "../src/auth.ts";
import { DirectoryAdmin } from "../src/directory/admin.ts";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { DirectoryFeedback } from "../src/directory/feedback.ts";
import { backfillFeedbackChatWorkspace, initSchema } from "../src/directory/schema.ts";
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
    flushDevices() {},
    resetFixesMarked() {},
    resetDevicesSeen() {},
    resetRelays() {},
    resetLocks() {},
    async scheduleAlarm() {},
    async scheduleExpiry() {},
  } as unknown as DirectoryHost;

  const feedback = new DirectoryFeedback(db, host);
  const admin = new DirectoryAdmin(db, host, () => undefined);

  db.run("INSERT INTO users (sub, email, email_lower, name, created_at) VALUES ('u1', 'u1@example.test', 'u1@example.test', 'Alice', 100)");
  db.run("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'Alpha', 'u1', 100)", WS_1);
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES (?, 'u1', 'owner', 100)", WS_1);
  db.run("INSERT INTO stations (id, last_seen, version) VALUES ('st_1', 100, '1.0.0')");
  db.run("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, 'st_1', 'willow', 100, 'u1')", WS_1);

  return { sqlite, db, feedback, admin, adminChanges, toldEvents };
}

function setClockSec(t: test.TestContext, sec: number): void {
  const orig = clock.now;
  clock.now = () => sec * 1000;
  t.after(() => {
    clock.now = orig;
  });
}

test("fixedUntold skips rows with malformed fixed_parts instead of coercing to [] while still delivering valid rows", (t) => {
  setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  const insertFixed = (id: string, num: number, channel: string, title: string, ctx: string | null, parts: string | null) => {
    f.db.run(
      `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, account, title, body, area, reporter, context, status, fixed_in, fixed_parts, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'station:st_1', 'st_1', ?, NULL, ?, 'body', 'station', 'ada', ?, 'fixed', ?, ?, 1000, 1000)`,
      id, num, `k_${id}`, channel, WS_1, title, ctx, 500 + num, parts,
    );
  };

  // Malformed fixed_parts rows must be skipped individually (never coerced to [] which marks a fix live).
  insertFixed("fb_null_parts", 1, "stable", "null parts", "null", "null");
  insertFixed("fb_obj_parts", 2, "stable", "object parts", "[1,2]", '{"bad":true}');
  insertFixed("fb_num_only", 3, "stable", "numeric array parts", '{"session":"s3"}', "[42]");
  insertFixed("fb_mixed_parts", 4, "stable", "mixed invalid element", '{"session":"s4"}', '["station", 42]');
  insertFixed("fb_corrupt_json", 5, "stable", "corrupt json parts", '{"session":"s5"}', "{broken");

  // Valid rows in the same batch (including empty [], SQL NULL, and non-object JSON context) must still deliver.
  insertFixed("fb_empty_ok", 6, "stable", "valid empty parts", '{"session":"s6"}', "[]");
  insertFixed("fb_null_ctx_ok", 7, "stable", "non-object context", "null", '["station"]');
  insertFixed("fb_full_ok", 8, "beta", "good row", '{"session":"s8","thread":"t8","desktopPlatform":"mac"}', '["station","desktop"]');

  const untold = f.feedback.fixedUntold("st_1");
  assert.deepEqual(untold, [
    {
      desktopPlatform: null,
      id: "fb_empty_ok",
      number: 6,
      title: "valid empty parts",
      channel: "stable",
      version: 506,
      parts: [],
      session: "s6",
      thread: null,
    },
    {
      desktopPlatform: null,
      id: "fb_null_ctx_ok",
      number: 7,
      title: "non-object context",
      channel: "stable",
      version: 507,
      parts: ["station"],
      session: null,
      thread: null,
    },
    {
      desktopPlatform: "mac",
      id: "fb_full_ok",
      number: 8,
      title: "good row",
      channel: "beta",
      version: 508,
      parts: ["station", "desktop"],
      session: "s8",
      thread: "t8",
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

test("initSchema recomputes legacy blank, padded, and stationless chat_workspace rows even when old migration marker is set", (t) => {
  setClockSec(t, 1000);
  const f = makeFixture();
  t.after(() => f.sqlite.close());

  // Simulate an existing database where 'feedback-chat-workspace' already ran before this change.
  assert.ok(f.db.one("SELECT 1 AS x FROM migrations WHERE name = 'feedback-chat-workspace'"));
  f.db.run("DELETE FROM migrations WHERE name = 'feedback-chat-workspace-normalized'");

  const insertLegacy = (id: string, num: number, station: string | null, ws: string | null, chatWs: string | null, ctx: string) => {
    f.db.run(
      `INSERT INTO feedback (id, number, key, channel, sender, station, workspace, chat_workspace, account, title, body, area, reporter, context, status, created_at, updated_at)
       VALUES (?, ?, ?, 'stable', ?, ?, ?, ?, ?, ?, 'body', 'station', 'ada', ?, 'new', 1000, 1000)`,
      id, num, `k_${id}`, station ? `station:${station}` : "account:u1", station, ws, chatWs, station ? null : "u1", `legacy ${id}`, ctx,
    );
  };

  insertLegacy("fb_empty", 1, "st_1", WS_1, null, JSON.stringify({ workspace: "", link: `https://app.still.fail/o/${WS_1}/st_1/c1`, session: "c1" }));
  insertLegacy("fb_spaces", 2, "st_1", WS_1, "   ", JSON.stringify({ workspace: "   ", link: `https://app.still.fail/o/${WS_1}/st_1/c2`, session: "c2" }));
  insertLegacy("fb_padded", 3, "st_1", WS_1, `  ${WS_1}  `, JSON.stringify({ workspace: `  ${WS_1}  `, session: "c3" }));
  insertLegacy("fb_blank_nolink", 4, "st_1", WS_1, "   ", JSON.stringify({ workspace: "   ", session: "c4" }));
  insertLegacy("fb_acct_stale", 5, null, null, WS_1, JSON.stringify({ workspace: WS_1, session: "c5" }));

  // Reopen with the old 'feedback-chat-workspace' marker still set.
  initSchema(f.db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
  assert.ok(f.db.one("SELECT 1 AS x FROM migrations WHERE name = 'feedback-chat-workspace'"));
  assert.ok(f.db.one("SELECT 1 AS x FROM migrations WHERE name = 'feedback-chat-workspace-normalized'"));

  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = 'fb_empty'")?.chat_workspace, WS_1);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = 'fb_spaces'")?.chat_workspace, WS_1);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = 'fb_padded'")?.chat_workspace, WS_1);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = 'fb_blank_nolink'")?.chat_workspace, null);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = 'fb_acct_stale'")?.chat_workspace, null);

  const r1 = f.feedback.replyToFeedback("fb_empty", "team@example.test", "Reply 1");
  const r2 = f.feedback.replyToFeedback("fb_spaces", "team@example.test", "Reply 2");
  const r3 = f.feedback.replyToFeedback("fb_padded", "team@example.test", "Reply 3");
  assert.ok("delivery" in r1 && r1.delivery === "pending");
  assert.ok("delivery" in r2 && r2.delivery === "pending");
  assert.ok("delivery" in r3 && r3.delivery === "pending");

  const shown = f.feedback.feedbackOf("u1", WS_1).feedback;
  assert.deepEqual(shown.map((item) => item.id), ["fb_padded", "fb_spaces", "fb_empty"]);
  const latest = f.feedback.feedbackLatestFor([WS_1])[WS_1];
  const maxReply = [r1.id, r2.id, r3.id].sort().at(-1)!;
  assert.equal(latest, `3:3:3:${maxReply}`);
});

test("addFeedback, backfill, and moveExport/moveImport keep chat_workspace consistent and toldFixed ignores wontfix", async (t) => {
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

  // Direct backfill and full export/import round-trip must preserve NULL for stationless account reports.
  backfillFeedbackChatWorkspace(f.db);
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
    context: JSON.stringify({ workspace: "", link: `https://app.still.fail/o/${WS_1}/st_1/chat_2`, session: "chat_2" }),
    logs: null,
  });
  assert.ok(st);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = ?", st.id)?.chat_workspace, WS_1);

  const exported = f.admin.moveExport();
  await f.admin.moveImport(exported);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = ?", acct.id)?.chat_workspace, null);
  assert.equal(f.db.one("SELECT chat_workspace FROM feedback WHERE id = ?", st.id)?.chat_workspace, WS_1);

  f.feedback.setFeedbackStatus(st.id, "wontfix");
  f.feedback.markFixed([{ number: st.number, version: 900, parts: ["station"] }]);
  assert.equal(f.feedback.fixedUntold("st_1").length, 0);

  f.adminChanges.length = 0;
  f.feedback.toldFixed("st_1", [st.id]);
  assert.equal(f.db.one("SELECT told_at FROM feedback WHERE id = ?", st.id)?.told_at, null);
  assert.deepEqual(f.adminChanges, []);
});
