// Unit & integration tests for chat color dot labels in client/core-ts:
// - `chat.color` operation request & `parseCall` (`chatChange` with optimistic overlay + rollback)
// - `chats` topic `color` filter parameter (alone and combined with `mine`, `project`, `unclassified`, `tag`, `groupBy="project"`)
// - `ListedChat`, `ChatItem` (`chatRow`), and `ChatView` (`chat`) `color` projection & omission when unset
// - SQLite schema upgrade from legacy DB (no `color` column on `chat` / `chat_tag`) -> backfill + `chat_color` covering index
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { parseCall } from "../src/core/calls.ts";
import { handlers } from "../src/core/execute.ts";
import { CHAT_MADE, CHAT_MADE_ALT, ensureChatColumns, migrate } from "../src/db/schema.ts";
import { CoreError } from "../src/error.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { holdLanguage } from "../src/i18n.ts";
import * as ops from "../src/ops.ts";
import { parseTopic } from "../src/protocol.ts";
import { ViewCalls } from "../src/views/calls.ts";
import { setup, ui, workspace, overview } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

test("chat.color op and parseCall map set and clear cleanly", () => {
  const setOp = ops.request("chat.color", { station: "ws/s1", thread: 42, color: "red" });
  assert.ok(setOp);
  assert.equal(setOp.method, "PUT");
  assert.equal(setOp.path, "/threads/42/color");
  assert.deepEqual(setOp.body, { color: "red" });

  const clearOp = ops.request("chat.color", { station: "ws/s1", thread: 42, color: "" });
  assert.ok(clearOp);
  assert.equal(clearOp.method, "PUT");
  assert.equal(clearOp.path, "/threads/42/color");
  assert.deepEqual(clearOp.body, { color: null });

  const setCall = parseCall("chat.color", { station: "ws/s1", thread: 42, color: " blue " });
  assert.equal(setCall.kind, "chatChange");
  assert.equal(setCall.thread, 42);
  assert.equal(setCall.color, "blue");

  const clearCall = parseCall("chat.color", { station: "ws/s1", thread: 42, color: "" });
  assert.equal(clearCall.kind, "chatChange");
  assert.equal(clearCall.color, "");

  assert.deepEqual(parseTopic({ topic: "chats", scope: "ws", color: "green" }), { topic: "chats", scope: "ws", mine: false, color: "green" });
  assert.deepEqual(parseTopic({ topic: "chats", scope: "ws" }), { topic: "chats", scope: "ws", mine: false });
});

test("chats topic filters by color alone and combined with project, unclassified, tag, mine, and groupBy", async () => {
  const t = setup();
  t.router.all = true;
  try {
    t.set(workspace(), {
      id: "ws",
      name: "WS",
      stations: [{ id: "s1", name: "S1", online: true }],
    });
    t.set(overview("ws/s1"), {
      counts: { running: 0 },
      features: ["projects"],
      connects: [],
      slackUsers: [],
    });
    const now = 1_796_000_000_000;
    const mkRow = (id: string, thread: number, extra: Record<string, unknown> = {}) => ({
      id,
      session: id,
      thread,
      title: `Chat ${id}`,
      agents: [],
      last: { seq: 1, text: "hi" },
      unread: false,
      mine: true,
      lastActiveAt: now - thread * 1000,
      connect: null,
      origin: null,
      people: [],
      creator: { id: "u1" },
      ...extra,
    });
    t.set({ topic: "chatRows", station: "ws/s1" }, [
      mkRow("c1", 1, { color: "red", project: "alpha", tags: ["bug"] }),
      mkRow("c2", 2, { color: "red", project: "beta", tags: ["ops"] }),
      mkRow("c3", 3, { color: "red", tags: ["bug"] }),
      mkRow("c4", 4, { color: "blue", project: "alpha", tags: ["bug"], mine: false }),
      mkRow("c5", 5, { project: "alpha" }),
    ]);

    const readIds = async (id: number, topic: Record<string, unknown>): Promise<string[]> => {
      const u = ui();
      t.window(topic, 30);
      t.subscribe(id, topic);
      await t.read(u, id);
      const val = u.value as J;
      if (Array.isArray(val.groups)) return val.groups.flatMap((g: J) => g.items.map((r: J) => r.id));
      return val.days.flatMap((d: J) => d.items.map((r: J) => r.id));
    };

    // Unfiltered preserves color when set and omits when unset
    const uAll = ui();
    t.window({ topic: "chats", scope: "ws", mine: false }, 30);
    t.subscribe(1, { topic: "chats", scope: "ws", mine: false });
    await t.read(uAll, 1);
    const allItems: J[] = (uAll.value as J).days.flatMap((d: J) => d.items);
    assert.equal(allItems.find((r) => r.id === "c1")?.color, "red");
    assert.equal("color" in allItems.find((r) => r.id === "c5"), false);

    // Color alone
    assert.deepEqual(await readIds(2, { topic: "chats", scope: "ws", mine: false, color: "red" }), ["c1", "c2", "c3"]);
    assert.deepEqual(await readIds(3, { topic: "chats", scope: "ws", mine: false, color: "blue" }), ["c4"]);
    assert.deepEqual(await readIds(4, { topic: "chats", scope: "ws", mine: true, color: "blue" }), []);

    // Color + project / unclassified / tag
    assert.deepEqual(await readIds(5, { topic: "chats", scope: "ws", mine: false, color: "red", project: "alpha" }), ["c1"]);
    assert.deepEqual(await readIds(6, { topic: "chats", scope: "ws", mine: false, color: "red", unclassified: true }), ["c3"]);
    assert.deepEqual(await readIds(7, { topic: "chats", scope: "ws", mine: false, color: "red", tag: "bug" }), ["c1", "c3"]);
    assert.deepEqual(await readIds(8, { topic: "chats", scope: "ws", mine: false, color: "red", project: "alpha", tag: "bug" }), ["c1"]);

    // Color + groupBy="project" keeps accurate per-group counts
    const uGrp = ui();
    const grpTopic = { topic: "chats", scope: "ws", mine: false, color: "red", groupBy: "project" };
    t.window(grpTopic, 30);
    t.subscribe(9, grpTopic);
    await t.read(uGrp, 9);
    const groups: J[] = (uGrp.value as J).groups;
    assert.deepEqual(
      groups.map((g) => [g.key, g.chatCount, g.items.map((r: J) => r.id)]),
      [
        ["unclassified", 1, ["c3"]],
        ["project:alpha", 1, ["c1"]],
        ["project:beta", 1, ["c2"]],
      ],
    );

    // chatRow preserves color
    const uRow = ui();
    t.subscribe(10, { topic: "chatRow", station: "ws/s1", session: "c1" });
    await t.read(uRow, 10);
    assert.equal((uRow.value as J).color, "red");
  } finally {
    t.store.runner.shutdown();
  }
});

test("chat.color optimistic overlay updates filtered list immediately and rolls back on failure", async () => {
  const t = setup();
  t.router.all = true;
  const origOp = handlers.op;
  try {
    t.set(workspace(), {
      id: "ws",
      name: "WS",
      stations: [{ id: "s1", name: "S1", online: true }],
    });
    t.set(overview("ws/s1"), { counts: { running: 0 }, connects: [], slackUsers: [] });
    const now = 1_796_000_000_000;
    t.set({ topic: "chatRows", station: "ws/s1" }, [
      {
        id: "c1",
        session: "c1",
        thread: 10,
        title: "Alpha",
        agents: [],
        last: { seq: 1, text: "hi" },
        unread: false,
        mine: true,
        lastActiveAt: now,
        connect: null,
        origin: null,
        people: [],
        creator: { id: "u1" },
      },
    ]);

    const uPurple = ui();
    const purpleTopic = { topic: "chats", scope: "ws", mine: false, color: "purple" };
    t.window(purpleTopic, 30);
    t.subscribe(1, purpleTopic);
    await t.read(uPurple, 1);
    assert.deepEqual((uPurple.value as J).days, []);

    const inner = {
      data: t.data,
      host: t.host,
      cloudSync: { needsWriteVerification: () => false },
    } as J;
    const viewCalls = new ViewCalls(inner, t.views);
    viewCalls.install();

    let failNext = true;
    handlers.op = () =>
      failNext ? Effect.fail(new CoreError("http_500", "boom", 500)) : Effect.succeed({ ok: true, thread: { id: 10, color: "purple" } });

    // Failure rolls back overlay cleanly
    const failCall = parseCall("chat.color", { station: "ws/s1", thread: 10, color: "purple" });
    const failRes = await Effect.runPromise(Effect.result(handlers.chatChange!(inner, failCall, (() => {}) as J, ["c", 1] as J, null as J)));
    assert.equal(failRes._tag, "Failure");
    assert.equal(t.views.local.asChanging("ws/s1", { id: "c1", thread: 10 }).color, undefined);

    // Success keeps overlay until station row arrives, and enters color-filtered list immediately
    failNext = false;
    const okRes = await Effect.runPromise(Effect.result(handlers.chatChange!(inner, failCall, (() => {}) as J, ["c", 2] as J, null as J)));
    assert.equal(okRes._tag, "Success");
    await t.read(uPurple, 1);
    const items: J[] = (uPurple.value as J).days.flatMap((d: J) => d.items);
    assert.deepEqual(items.map((r) => [r.id, r.color]), [["c1", "purple"]]);

    // Clearing color removes it from purple filter immediately
    const clearCall = parseCall("chat.color", { station: "ws/s1", thread: 10, color: "" });
    const clearRes = await Effect.runPromise(Effect.result(handlers.chatChange!(inner, clearCall, (() => {}) as J, ["c", 3] as J, null as J)));
    assert.equal(clearRes._tag, "Success");
    await t.read(uPurple, 1);
    assert.deepEqual((uPurple.value as J).days, []);
  } finally {
    handlers.op = origOp;
    t.store.runner.shutdown();
  }
});

test("legacy CHAT_MADE=3 DB upgrades chat.color, chat_tag.color, and chat_color covering index", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(sql);
  // Simulate a pre-color DB at CHAT_MADE = 3 without `color` column on `chat` or `chat_tag`
  sql.exec(`
    ALTER TABLE chat ADD COLUMN state;
    ALTER TABLE chat ADD COLUMN watched;
    ALTER TABLE chat ADD COLUMN made;
    ALTER TABLE chat ADD COLUMN hidden;
    ALTER TABLE chat ADD COLUMN led;
    ALTER TABLE chat ADD COLUMN title;
    ALTER TABLE chat ADD COLUMN archived_mark;
    ALTER TABLE chat ADD COLUMN archived_at;
    ALTER TABLE chat ADD COLUMN project;
    CREATE TABLE chat_tag (
      tag TEXT NOT NULL, pinned_at INTEGER, last_active INTEGER NOT NULL DEFAULT 0,
      station TEXT NOT NULL, ord REAL NOT NULL DEFAULT 0, id TEXT NOT NULL, archived INTEGER NOT NULL,
      mine INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, led INTEGER NOT NULL DEFAULT 0, watched INTEGER NOT NULL DEFAULT 0,
      thread INTEGER, session TEXT, project TEXT, state TEXT, tone TEXT, asks INTEGER NOT NULL DEFAULT 0, unread INTEGER,
      PRIMARY KEY (tag, archived, station, id)
    ) WITHOUT ROWID;
    INSERT INTO chat (station, id, archived, ord, thread, session, last_active, mine, running, asks, made, project, json)
    VALUES ('ws/s1', 'c1', 0, 1, 1, 'c1', 1000, 1, 0, 0, 3, 'alpha', '{"id":"c1","thread":1,"session":"c1","project":"alpha","tags":["ops"],"color":"orange"}');
  `);

  const made = ensureChatColumns(sql, () => ({ state: null, watched: false }));
  assert.equal(made.rows, 1);
  assert.equal(sql.all("SELECT color, made FROM chat WHERE id = 'c1'")[0]?.[0], "orange");
  assert.equal(sql.all("SELECT color, made FROM chat WHERE id = 'c1'")[0]?.[1], CHAT_MADE);
  assert.equal(sql.all("SELECT color FROM chat_tag WHERE id = 'c1' AND tag = 'ops'")[0]?.[0], "orange");
  const idxSql = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_color'")[0]?.[0] ?? "");
  assert.match(idxSql, /ON chat \(archived, color,/);
  const unmadeSql = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_unmade'")[0]?.[0] ?? "");
  assert.ok(unmadeSql.includes(`(${CHAT_MADE}, ${CHAT_MADE_ALT})`));
});
