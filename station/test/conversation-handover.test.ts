import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { sessionKey } from "../src/sessions/hub.ts";
import { chatPage, connectHere, importRows, newCtx } from "../src/store/handover.ts";
import { Store } from "../src/store/store.ts";
import { backfillConversationsStep } from "../src/sessions/conversation-backfill.ts";
import { message } from "./hub-fakes.ts";
import { WS, A, B, world, endTurn } from "./move-world.ts";

test("two-agent conversation moves together and preserves conv across round-trip A -> B -> A", async () => {
  const w = world();
  const a = w.get(A);
  const b = w.get(B);
  const first = message({ text: "<@UBOT> hi" });
  await a.connects.receive("cl", { type: "message", message: first });
  await a.connects.receive("gpt", { type: "message", message: first });
  const cl = sessionKey("cl", first.channel, first.threadTs);
  const gpt = sessionKey("gpt", first.channel, first.threadTs);
  await endTurn(a, cl);
  await endTurn(a, gpt, "codex");

  const anchor = a.rig.store.conversationOf(cl);
  assert.equal(a.rig.store.conversationOf(gpt), anchor);
  assert.deepEqual(a.moves.handover.together(cl), [cl, gpt].sort());
  assert.deepEqual(a.moves.handover.together(gpt), [cl, gpt].sort());
  assert.equal(a.moves.handover.chatOf(cl), a.moves.handover.chatOf(gpt));

  const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: cl });
  await w.quiet();
  assert.equal(out.failed, null, JSON.stringify(out));
  assert.equal(b.rig.store.conversationOf(cl), anchor);
  assert.equal(b.rig.store.conversationOf(gpt), anchor);
  assert.deepEqual(b.rig.store.membersOf(anchor).sort(), [cl, gpt].sort());

  // Move back from B to A.
  const back = await a.moves.scheduler.back(WS, B, { module: "chats", item: cl });
  await w.quiet();
  assert.equal(back.failed, null, JSON.stringify(back));
  assert.equal(a.rig.store.conversationOf(cl), anchor);
  assert.equal(a.rig.store.conversationOf(gpt), anchor);
  assert.deepEqual(a.rig.store.membersOf(anchor).sort(), [cl, gpt].sort());
});

test("handover import into an old station without sessions.conv drops conv cleanly; later upgrade restores grouping", () => {
  const dir = mkdtempSync(join(tmpdir(), "conv-old-handover-"));
  try {
    // Source store (new station with conv column).
    const src = Store.open(join(dir, "src.db"));
    const t = src.openThread("slack:T1", "C1", "1.0", "Slack thread", "U1");
    src.insertSession({
      key: "slack:cl:C1:1.0", connect: "cl", scope: "thread", runtime: "claude", profile: "cc",
      workspace: join(dir, "w1"), token: "tok-1", createdAt: 1000, lastActiveAt: 1000, ws: null,
    });
    src.insertSession({
      key: "slack:gpt:C1:1.0", connect: "gpt", scope: "thread", runtime: "codex", profile: "cx",
      workspace: join(dir, "w2"), token: "tok-2", createdAt: 2000, lastActiveAt: 2000, ws: null,
    });
    src.joinThread(t.id, "slack:cl:C1:1.0", "cl");
    src.joinThread(t.id, "slack:gpt:C1:1.0", "gpt");
    assert.equal(src.conversationOf("slack:gpt:C1:1.0"), "slack:cl:C1:1.0");

    // Export rows from source.
    const sessionRows = [
      ...src.chatPage("sessions", "slack:cl:C1:1.0", null, 10),
      ...src.chatPage("sessions", "slack:gpt:C1:1.0", null, 10),
    ];
    assert.equal(sessionRows.find((r) => r.key === "slack:gpt:C1:1.0")?.conv, "slack:cl:C1:1.0");

    // Target DB simulating an old station without the `conv` column.
    const dstPath = join(dir, "dst.db");
    const init = Store.open(dstPath);
    init.close();
    const raw = new DatabaseSync(dstPath);
    raw.exec("DROP INDEX IF EXISTS sessions_conv");
    raw.exec("DROP INDEX IF EXISTS sessions_conv_todo");
    raw.exec("DROP INDEX IF EXISTS sessions_conv_grouped");
    raw.exec("ALTER TABLE sessions DROP COLUMN conv");
    const colsBefore = (raw.prepare("SELECT name FROM pragma_table_info('sessions')").all() as { name: string }[]).map((x) => x.name);
    assert.equal(colsBefore.includes("conv"), false);

    // Import into old schema: `conv` is dropped cleanly by columnsOf().
    const ctx = newCtx({ from: A, here: B, fromData: dir, toData: dir, connects: {}, profiles: {}, ws: "" });
    const touched = { sessions: new Set<string>(), threads: new Set<number>() };
    importRows(raw, ctx, "sessions", sessionRows, touched);
    const imported = raw.prepare("SELECT key FROM sessions ORDER BY key").all() as { key: string }[];
    assert.deepEqual(imported.map((r) => r.key), ["slack:cl:C1:1.0", "slack:gpt:C1:1.0"].sort());

    // Also import the thread + thread_sessions so upgrade backfill can regroup them.
    const tRows = src.chatPage("threads", t.id, null, 10);
    importRows(raw, ctx, "threads", tRows, touched);
    const tsRows = src.chatPage("thread_sessions", t.id, null, 10, ["slack:cl:C1:1.0", "slack:gpt:C1:1.0"]);
    importRows(raw, ctx, "thread_sessions", tsRows, touched);
    raw.close();

    // Reopen with new Store (adds `conv` column) and run background backfill step.
    const upgraded = Store.open(dstPath);
    upgraded.showChat(["slack:cl:C1:1.0", "slack:gpt:C1:1.0"], null);
    const settled = new Set<number>();
    let after = "";
    for (;;) {
      const step = backfillConversationsStep(upgraded, after, settled);
      if (step.done || step.after === null) break;
      after = step.after;
    }
    assert.equal(upgraded.conversationOf("slack:cl:C1:1.0"), "slack:cl:C1:1.0");
    assert.equal(upgraded.conversationOf("slack:gpt:C1:1.0"), "slack:cl:C1:1.0");
    assert.deepEqual(upgraded.membersOf("slack:cl:C1:1.0").sort(), ["slack:cl:C1:1.0", "slack:gpt:C1:1.0"].sort());
    upgraded.close();
    src.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connectHere preserves internal chat connect even when an older sender maps chat -> chat@origin", () => {
  const connects = { chat: "chat@st-old", "old-c": "new-c" };
  assert.equal(connectHere("chat", connects), "chat");
  assert.equal(connectHere("ember", connects), "chat");
  assert.equal(connectHere("stillfail", connects), "chat");
  assert.equal(connectHere("old-c", connects), "new-c");
  assert.equal(connectHere("keep", connects), "keep");
});

test("handover column and statement caches refresh automatically after ALTER TABLE on the same DatabaseSync", () => {
  const dir = mkdtempSync(join(tmpdir(), "handover-schema-cache-"));
  try {
    const store = Store.open(join(dir, "db.sqlite"));
    const db = store.db;
    const ctx = newCtx({ from: A, here: B, fromData: dir, toData: dir, connects: {}, profiles: {}, ws: "" });
    const touched = { sessions: new Set<string>(), threads: new Set<number>() };

    // Warm caches for sessions and usage on the initial schema.
    store.insertSession({
      key: "chat:s0", connect: "chat", scope: "thread", runtime: "claude", profile: "cc",
      workspace: join(dir, "w0"), token: "tok-0", createdAt: 500, lastActiveAt: 500, ws: null,
    });
    const baseSession = chatPage(db, "sessions", "chat:s0", null, 1)[0]!;
    importRows(db, ctx, "sessions", [{ ...baseSession, key: "chat:s1", token: "tok-1", workspace: join(dir, "w1") }], touched);
    db.prepare("INSERT INTO usage (id, at, session, runtime, input, cache_read, cache_write, cache_write_long, output, context_window) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("u1", 1000, "chat:s1", "claude", 10, 0, 0, 0, 5, 200_000);
    const usageBefore = chatPage(db, "usage", "chat:s1", null, 10);
    assert.equal(usageBefore.length, 1);
    assert.equal(usageBefore[0]!.context_window, 200_000);

    // Alter both tables on the same DatabaseSync handle: add a column to sessions, drop a USAGE_COLUMNS entry from usage.
    db.exec("ALTER TABLE sessions ADD COLUMN extra_note TEXT");
    importRows(db, ctx, "sessions", [{ ...baseSession, key: "chat:s2", token: "tok-2", workspace: join(dir, "w2"), extra_note: "kept" }], touched);
    const s2 = db.prepare("SELECT extra_note FROM sessions WHERE key = ?").get("chat:s2") as { extra_note: string | null };
    assert.equal(s2.extra_note, "kept");

    // Drop the added column again and confirm importRows stops referencing it instead of reusing the stale statement.
    db.exec("ALTER TABLE sessions DROP COLUMN extra_note");
    importRows(db, ctx, "sessions", [{ ...baseSession, key: "chat:s3", token: "tok-3", workspace: join(dir, "w3"), extra_note: "ignored" }], touched);
    const s3 = db.prepare("SELECT key FROM sessions WHERE key = ?").get("chat:s3") as { key: string } | undefined;
    assert.equal(s3?.key, "chat:s3");

    // Drop context_window from usage and confirm chatPage refreshes its cached column set and SELECT statement.
    db.exec("ALTER TABLE usage DROP COLUMN context_window");
    const usageAfter = chatPage(db, "usage", "chat:s1", null, 10);
    assert.equal(usageAfter.length, 1);
    assert.equal("context_window" in usageAfter[0]!, false);
    assert.equal(usageAfter[0]!.input, 10);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
