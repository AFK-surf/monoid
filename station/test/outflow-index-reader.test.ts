import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Store } from "../src/store/store.ts";
import { Readers } from "../src/read/pool.ts";
import { OutflowChatIndex } from "../src/read/chat-index-builder.ts";
import { installOutflowChatIndex, outflowChatIndexStep } from "./reference/backfill/outflow-index.ts";
import { openStore } from "./reference/store.ts";
import { OUTFLOW_CHAT_KEYED, outflowChats } from "./reference/outflow.ts";
import { endsOnce, counted } from "./programs.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "outflow-reader-"));
  const path = join(dir, "stillfail.db");
  const store = Store.open(path);
  store.insertSession({ key: "a", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "a", createdAt: 1, lastActiveAt: 1, ws: "A" });
  const thread = store.openThreadOf("ember", "CHAT", "chat", "A chat", "ann@x", "a");
  store.joinThread(thread.id, "a", "ember");
  store.db.prepare("UPDATE threads SET created_at=10 WHERE id=?").run(thread.id);
  const say = (n: number, at: number) => store.db.prepare("INSERT INTO entries (thread,n,kind,author_kind,author,text,at) VALUES (?,?,'message','person','ann@x','body',?)").run(thread.id, n, at);
  say(1, 20);
  return { dir, path, store, thread, say, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a reader builds chat ordering on demand, then settles new messages before answering", async () => {
  const f = fixture();
  const previous = Promise.withResolvers<void>();
  const readers = new Readers(f.dir, 1, undefined, 1, { previousGone: previous.promise });
  try {
    assert.equal(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='outflow_chat_progress'").get(), undefined);
    const pending = readers.read("outflowChats", { since: 0, ws: { workspace: "A", home: false }, limit: 1 }, "en");
    // An unrelated read can use the reader while the requested index waits for the previous station.
    assert.ok(JSON.parse(await readers.read("resourceChats", { sessions: ["a"] }, "en")));
    assert.equal(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='outflow_chat_progress'").get(), undefined);
    previous.resolve();
    const first = JSON.parse(await pending);
    assert.deepEqual(first.chats.map((chat: any) => [chat.thread, chat.lastActiveAt]), [[f.thread.id, 20]]);
    f.say(2, 70);
    const second = JSON.parse(await readers.read("outflowChats", { since: 0, ws: { workspace: "A", home: false }, limit: 1 }, "en"));
    assert.deepEqual(second.chats.map((chat: any) => [chat.thread, chat.lastActiveAt]), [[f.thread.id, 70]]);
  } finally { readers.close(); previous.resolve(); f.close(); }
});

test("an abandoned chat export does not start an old-chat build after handover", async () => {
  const f = fixture();
  const previous = Promise.withResolvers<void>();
  const readers = new Readers(f.dir, 1, undefined, 1, { previousGone: previous.promise });
  const controller = new AbortController();
  try {
    const pending = readers.read("outflowChats", { since: 0, ws: { workspace: "A", home: false }, limit: 1 }, "en", { signal: controller.signal });
    await readers.read("resourceChats", { sessions: ["a"] }, "en");
    controller.abort();
    await assert.rejects(pending, /read cancelled/);
    previous.resolve();
    await Promise.resolve();
    assert.equal(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='outflow_chat_progress'").get(), undefined);
  } finally { readers.close(); previous.resolve(); f.close(); }
});

test("a stopped chat order worker resumes its pending request", async () => {
  const f = fixture();
  const file = join(f.dir, "worker.mjs"), marker = join(f.dir, "exited");
  endsOnce(file, marker);
  const builder = new OutflowChatIndex(f.path, {}, file);
  try {
    await builder.ready({ workspace: "A", home: false });
    assert.equal(existsSync(marker), true);
    assert.deepEqual(Object.values(f.store.db.prepare("SELECT scope,thread,at FROM outflow_chat_order").get()!), ["WA", f.thread.id, 20]);
  } finally { await builder.close(); f.close(); }
});

test("nearby chat exports reuse their index worker", async () => {
  const f = fixture();
  const file = join(f.dir, "worker.mjs"), starts = join(f.dir, "starts");
  counted(file, starts);
  const builder = new OutflowChatIndex(f.path, {}, file);
  try {
    await builder.ready({ workspace: "A", home: false });
    f.say(2, 70);
    await builder.ready({ workspace: "A", home: false });
    assert.equal(readFileSync(starts, "utf8"), "x");
  } finally { await builder.close(); f.close(); }
});

test("the exported page and its readiness check see the same snapshot", () => {
  const f = fixture();
  installOutflowChatIndex(f.store.db);
  while (!outflowChatIndexStep(f.store.db, "WA").done) { /* bounded batches */ }
  const reader = openStore(f.dir), viewer = { workspace: "A", home: false };
  try {
    reader.db.exec("BEGIN");
    // The first read pins the snapshot before a concurrent message makes the maintained order dirty.
    const first = outflowChats(reader, 0, viewer, { limit: 1, before: null }) as any;
    f.say(2, 70);
    const same = outflowChats(reader, 0, viewer, { limit: 1, before: null }) as any;
    assert.equal(first.chats[0].lastActiveAt, 20);
    assert.deepEqual(same, first);
    reader.db.exec("COMMIT");
    assert.throws(() => outflowChats(reader, 0, viewer, { limit: 1, before: null }), /order is still being prepared/);
    while (!outflowChatIndexStep(f.store.db, "WA").done) { /* bounded batches */ }
    assert.equal((outflowChats(reader, 0, viewer, { limit: 1, before: null }) as any).chats[0].lastActiveAt, 70);
  } finally { reader.db.close(); f.close(); }
});

test("a keyed read looks each asked chat up by its key in each scope's order, never its window", () => {
  const f = fixture();
  installOutflowChatIndex(f.store.db);
  while (!outflowChatIndexStep(f.store.db, "WA").done) { /* bounded batches */ }
  const reader = openStore(f.dir), viewer = { workspace: "A", home: false };
  try {
    const plan = (reader.db.prepare(`EXPLAIN QUERY PLAN ${OUTFLOW_CHAT_KEYED}`).all(JSON.stringify([f.thread.id]), "WA", 0) as { detail: string }[]).map((r) => r.detail);
    assert.ok(plan.some((d) => d.startsWith("SCAN k VIRTUAL TABLE INDEX")), plan.join(" | "));
    assert.ok(plan.includes("SEARCH o USING PRIMARY KEY (thread=? AND scope=?)"), plan.join(" | "));
    assert.ok(!plan.some((d) => d.includes("outflow_chat_scope_order")), plan.join(" | "));
    const keyed = (threads: number[], sessions: string[], since = 0) => outflowChats(reader, since, viewer, null, null, { threads, sessions }) as any;
    const asked = keyed([f.thread.id, 999], []);
    assert.deepEqual([asked.chats.map((c: any) => c.thread), asked.gone], [[f.thread.id], [999]]);
    assert.deepEqual(keyed([], ["a"]).chats.map((c: any) => c.thread), [f.thread.id], "by its session");
    assert.deepEqual(keyed([f.thread.id], [], 21).gone, [f.thread.id], "one before since is gone");
    let looked = 0;
    reader.db.setAuthorizer((action, table, column) => { if (table === "outflow_chat_order" && column === "at" && action === constants.SQLITE_READ) looked++; return constants.SQLITE_OK; });
    try {
      const none = keyed([], []);
      assert.deepEqual([none.chats, none.gone], [[], []]);
      assert.equal(looked, 0, "nothing asked looks nothing up");
      keyed([f.thread.id], []);
      assert.ok(looked > 0, "one asked is looked up");
    } finally { reader.db.setAuthorizer(null); }
  } finally { reader.db.close(); f.close(); }
});
