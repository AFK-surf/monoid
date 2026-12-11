// Generic chat_find engine in TS core:
// - 1x vs 3x bounded SQLite work for `@` menu (`chatSearch`), `search`, and `shareIn`
// - All 3 entry points: by words (`chatFindRanked`/`chatFindRecent`/`chatFindOutside`), batch by id (`chatFindByIds`), batch by link (`chatFindByLinks`)
// - Alternating Pion <-> TS DB opens keep the table/index/triggers without rebuilding
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  CHAT_FIND_ORIGIN,
  CHAT_FIND_OUTSIDE,
  CHAT_FIND_PENDING,
  ChatFindState,
  chatFindAllMade,
  chatFindFillAt,
  chatFindFillPart,
  ensureChatFind,
} from "../src/db/chat-find.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { ensureChatColumns, migrate } from "../src/db/schema.ts";
import { holdLanguage } from "../src/i18n.ts";
import { setup, ui, workspace } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

function openFreshDb(): NodeSql {
  const sql = new NodeSql(new DatabaseSync(":memory:"));
  migrate(sql);
  ensureChatColumns(sql, () => ({ state: null, watched: false }));
  ensureChatFind(sql);
  return sql;
}

function insertChats(sql: NodeSql, station: string, n: number): void {
  sql.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < n; i++) {
    const id = `c-${i}`;
    const title = i % 10 === 0 ? `Deploy plan ${i}` : `迁移任务 ${i}`;
    const doc = JSON.stringify({
      id,
      session: id,
      thread: i + 1,
      title,
      agents: [{ key: id, runtime: "claude" }],
      lastActiveAt: 1000 + i,
      ...(i % 15 === 1 ? { origin: { surface: "slack", channel: "C1" }, connect: "c-slack" } : {}),
      ...(i % 20 === 2 ? { outside: "OtherWS" } : {}),
    });
    sql.run(
      "INSERT INTO chat (station, archived, id, ord, thread, session, last_active, json) VALUES (?, 0, ?, ?, ?, ?, ?, ?)",
      [station, id, i, i + 1, id, 1000 + i, doc],
    );
  }
  sql.exec("COMMIT");
}

test("chat_find: TS and Pion keys coexist without dropping or recreating the table", () => {
  const sql = openFreshDb();
  const st = "ws/st1";
  insertChats(sql, st, 25);
  // Simulate Pion having derived all rows under `pion/1/zh/`
  sql.exec("BEGIN IMMEDIATE");
  sql.run("UPDATE chat_find SET key = 'pion/1/zh/', title = 'pion-title', rest = ''");
  sql.exec("COMMIT");
  assert.equal(chatFindAllMade(sql, "pion/1/zh/"), true);
  assert.equal(chatFindAllMade(sql, "ts/1/zh/"), false);

  // Re-running ensureChatFind (simulating TS opening a Pion DB) must NOT drop/recreate chat_find or reset fill
  const before = sql.all("SELECT count(*) FROM chat_find WHERE key = 'pion/1/zh/'")[0]![0];
  ensureChatFind(sql);
  const after = sql.all("SELECT count(*) FROM chat_find WHERE key = 'pion/1/zh/'")[0]![0];
  assert.equal(before, 25);
  assert.equal(after, 25, "ensureChatFind must keep existing rows without rebuilding");
  assert.equal(chatFindFillAt(sql), null);

  // TS derives in bounded steps under `ts/1/zh/`
  const state = new ChatFindState();
  let steps = 0;
  while (state.hasLeft(sql, "ts/1/zh/")) {
    sql.exec("BEGIN IMMEDIATE");
    const res = state.makePart(sql, "ts/1/zh/", 10, (r) => ({
      station: r.station,
      id: r.id,
      thread: r.thread,
      lastActive: r.lastActive,
      flags: 0,
      session: r.id,
      agents: `\n${r.id}\n`,
      shared: "\n",
      title: `deploy plan ${r.id}`,
      rest: "",
    }));
    sql.exec("COMMIT");
    state.noted(res.made, res.gone);
    steps++;
    assert.ok(steps < 10);
  }
  assert.equal(chatFindAllMade(sql, "ts/1/zh/"), true);
  assert.ok(steps >= 3, "derived in bounded batches of 10");
  sql.close();
});

test("chat_find: upgrade fill marks existing rows in bounded steps without O(N) open", () => {
  const sql = openFreshDb();
  const st = "ws/st1";
  insertChats(sql, st, 50);
  // Simulate an older DB before chat_find existed
  sql.exec("DROP TRIGGER chat_find_put; DROP TRIGGER chat_find_set; DROP TRIGGER chat_find_drop; DROP TABLE chat_find;");
  sql.run("DELETE FROM meta WHERE key IN ('kept chat_find', 'chat_find fill')");
  ensureChatFind(sql);
  assert.equal(chatFindFillAt(sql), 0, "existing chat rows start fill from rowid 0");
  let fillSteps = 0;
  while (true) {
    const at = chatFindFillAt(sql);
    if (at === null) break;
    sql.exec("BEGIN IMMEDIATE");
    chatFindFillPart(sql, at, 15);
    sql.exec("COMMIT");
    fillSteps++;
    assert.ok(fillSteps < 10);
  }
  assert.ok(fillSteps >= 4, "filled 50 rows in bounded batches of 15");
  assert.equal(sql.all("SELECT count(*) FROM chat_find")[0]![0], 50);
  sql.close();
});

test("chat_find: TS three entry points (words, batch by id, batch by link) and shareIn flags", async () => {
  const t = setup({ all: true });
  const now = t.host.nowMs();
  t.set(workspace(), { id: "ws", stations: [{ id: "st", name: "Studio", last_seen: null, version: null }] });
  const st = "ws/st";
  const rows: J[] = [];
  for (let i = 0; i < 30; i++) {
    rows.push({
      id: `c-${i}`,
      session: `c-${i}`,
      thread: i + 1,
      title: i % 5 === 0 ? `Deploy release ${i}` : `日常讨论 ${i}`,
      agents: [{ key: `c-${i}`, runtime: "claude" }],
      unread: false,
      mine: true,
      lastActiveAt: now - (30 - i) * 1000,
      ...(i === 29 ? { origin: { surface: "slack", channel: "C1" }, connect: "c-slack" } : {}),
      ...(i === 28 ? { outside: "OtherWS" } : {}),
    });
  }
  t.set({ topic: "chatRows", station: st }, rows);
  await t.host.settle();

  // Entry 1: by words (`chatSearch`)
  const u = ui();
  t.subscribe(1, { topic: "chatSearch", scope: "ws", query: "deploy", limit: 8 });
  await t.read(u, 1);
  assert.equal(u.value.items.length, 6);
  assert.equal(u.value.items[0].id, "c-25");

  // Entry 1 (shareIn flags): excludes origin (c-29) and outside (c-28)
  const shareRows = t.views.shareInRows("ws", "", 30)!;
  assert.ok(!shareRows.some((r: J) => r.id === "c-29" || r.id === "c-28"), "shareIn leaves out origin and outside");
  assert.equal(shareRows.length, 28);

  // Entry 2: batch lookup by id
  const byIds = t.data.chatFindByIds([[st, "c-0"], [st, "c-5"], [st, "missing"]], { columnsOnly: true });
  assert.equal(byIds.size, 2);
  assert.equal(byIds.get(`${st}\u0001c-0`)?.title, "Deploy release 0");
  assert.equal(byIds.get(`${st}\u0001c-5`)?.title, "Deploy release 5");

  // Entry 3: batch lookup by link
  const l0 = "https://still.fail/w/ws/s/st/chats/c-0";
  const l5 = "https://still.fail/chats/c-5";
  const byLinks = t.data.chatFindByLinks(
    [l0, l5, "https://example.com/other"],
    (link) => {
      if (link === l0) return { station: st, id: "c-0" };
      if (link === l5) return { station: st, id: "c-5" };
      return null;
    },
    { columnsOnly: true },
  );
  assert.equal(byLinks.size, 2);
  assert.equal(byLinks.get(l0)?.title, "Deploy release 0");
  assert.equal(byLinks.get(l5)?.title, "Deploy release 5");
  assert.equal(t.views.chatTitleOfLink(l0), "Deploy release 0");
  assert.equal(t.views.chatTitleOfLink(l5, st), "Deploy release 5");
  // Also verify flag constants match Pion
  assert.equal(CHAT_FIND_PENDING | CHAT_FIND_ORIGIN | CHAT_FIND_OUTSIDE, 49);
});
