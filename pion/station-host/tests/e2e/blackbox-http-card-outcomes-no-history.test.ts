// Black-box parity of station/test/card-outcomes-no-history.test.ts against `stillfail-station-pion`: decision
// statistics (card_outcomes, read as GET /usage?history=1 `cards`/`picked` or `cardsIncomplete`) on a database from
// before they existed. The binary opening a store whose derived tables are gone keeps new decisions from then on but
// never says the missing history is complete, across restarts; a store at version 12 whose chats were filed away in
// archive files (the Rust station's way, `fileAway`) is brought back by the binary with its entries but no
// rebuilt decisions; one whose archive holds no decision leaves the statistics available; and an answer in an archive
// never changes an outcome already kept. What only the process sees (the install reading no entry's column, under an
// SQLite authorizer; Node's MinuteReader) is held by the Pion unit tests the parity table names.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { constants, zstdCompressSync } from "node:zlib";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { emptyStore, stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { TestStore } from "./test-store.ts";

setupRetireHarness();

const card = { type: "options" as const, options: [{ label: "yes" }] };

/// A station's data directory in w1, made before it first runs; `prepare` may write its store as an older one did.
function stationData() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  return { a, grantKeys, signMemberJwt };
}

/// The binary run on that directory, its owner on the member door.
async function run(d: ReturnType<typeof stationData>) {
  const { a, grantKeys, signMemberJwt } = d;
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys };
  const p = await plane(() => membership);
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
  assert.ok(owner.helloReply.ok);
  const ask = async (method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const outcomes = () => db.prepare("SELECT thread, n, answered, said FROM card_outcomes ORDER BY thread, n").all() as { thread: number; n: number; answered: number; said: number }[];
  /// The decision statistics GET /usage?history=1 says.
  const history = async () => {
    const r = await ask("GET", "/usage?history=1");
    assert.equal(r.status, 200, r.text);
    assert.equal(typeof r.json?.history, "object", r.text);
    return r.json.history;
  };
  /// A message appended to thread `tid` as the store's own writes do (the binary's triggers keep card_outcomes).
  const say = (tid: number, authorKind: "agent" | "person", text: string, withCard = false) => {
    const m = Number((db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid) as { m: number }).m);
    db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at, card) VALUES (?, ?, 'message', ?, ?, ?, ?, ?, ?)")
      .run(tid, m + 1, `${tid}.${m + 1}`, authorKind, authorKind, text, Date.now(), withCard ? JSON.stringify(card) : null);
  };
  const stop = async () => {
    db.close();
    await ep.close();
    await station.stop();
  };
  return { station, ask, db, outcomes, history, say, stop };
}

/// A store at version 12 with chats filed away to archive files, as the Rust station left it.
async function v12(d: ReturnType<typeof stationData>, write: (store: TestStore, db: DatabaseSync) => void) {
  await emptyStore(d.a.data);
  const store = new TestStore(d.a.data);
  const db = new DatabaseSync(join(d.a.data, "stillfail.db"), { timeout: 5000 });
  try {
    write(store, db);
    db.exec("PRAGMA user_version = 12");
  } finally {
    db.close();
    store.close();
  }
}

/// A thread archived as stations before 2026-10-25 did it: its entries written to its archive file, a line of JSON
/// each as serde wrote EntryRow (what is none left out, but for target and declared), zstd at level 3, and taken out of
/// the database.
function fileAway(d: ReturnType<typeof stationData>, db: DatabaseSync, thread: number) {
  const entries = db.prepare("SELECT n, ts, author_kind, author, text, options, card, at FROM entries WHERE thread = ? ORDER BY n").all(thread) as
    { n: number; ts: string; author_kind: string; author: string; text: string; options: string | null; card: string | null; at: number }[];
  const lines = entries.map((e) => `${JSON.stringify({
    thread, n: e.n, kind: "message", target: null, ts: e.ts, authorKind: e.author_kind, author: e.author, text: e.text, attachments: [], quotes: [], declared: null,
    ...(e.options === null ? {} : { options: JSON.parse(e.options) }), ...(e.card === null ? {} : { card: JSON.parse(e.card) }), at: e.at,
  })}\n`);
  const dir = join(d.a.data, "archive", "threads");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${thread}.jsonl.zst`), zstdCompressSync(Buffer.from(lines.join("")), { params: { [constants.ZSTD_c_compressionLevel]: 3 } }));
  db.prepare("DELETE FROM entries WHERE thread = ?").run(thread);
  db.prepare("UPDATE threads SET archived_at = ? WHERE id = ?").run(Date.now(), thread);
}

test("blackbox: an old database keeps new decisions but never reports its missing history as complete", { skip, timeout: 120000 }, async () => {
  const d = stationData();
  // First run: a chat whose agent asks with a card (chat_post on the agents' door) and a person answers.
  let s = await run(d);
  const created = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Decisions" });
  assert.equal(created.status, 200, created.text);
  const key = created.json.key as string;
  const tid = created.json.thread.id as number;
  const to = (() => {
    const t = s.db.prepare("SELECT channel, thread_ts FROM threads WHERE id = ?").get(tid) as { channel: string; thread_ts: string };
    return `${t.channel}/${t.thread_ts}`;
  })();
  const askWithCard = async (text: string) => {
    const token = (s.db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
    const res = await fetch(`http://127.0.0.1:${s.station.door}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: { to, text, card } } }),
    });
    assert.equal(res.status, 200);
    const json: any = await res.json();
    assert.ok(!json.error && json.result?.isError !== true, JSON.stringify(json));
  };
  await askWithCard("pick");
  const answered = await s.ask("POST", `/threads/${tid}/messages`, { text: "yes" });
  assert.equal(answered.status, 200, answered.text);
  await given("the card answered", () => s.outcomes().length === 1 && s.outcomes()[0]!.answered === 1, s.station.err);
  const before = await s.history();
  assert.equal(before.cards, 1, JSON.stringify(before));
  assert.equal(before.cardsIncomplete, undefined);
  await s.stop();

  // As a station from before either derived table existed: the chat statistics and the decision outcomes gone.
  const raw = new DatabaseSync(join(d.a.data, "stillfail.db"));
  const objects = raw.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'table')").all() as { type: string; name: string }[];
  for (const type of ["trigger", "table"] as const) {
    for (const object of objects.filter((x) => x.type === type && x.name.startsWith("usage_chat_"))) {
      raw.exec(`DROP ${type.toUpperCase()} "${object.name.replaceAll('"', '""')}"`);
    }
  }
  raw.exec("DROP TRIGGER card_outcomes_asked; DROP TRIGGER card_outcomes_answered; DROP TRIGGER card_outcomes_dropped; DROP TABLE card_outcomes");
  raw.close();

  // Opened by the binary: the decisions are not rebuilt from old messages, and never said complete, even once the
  // other chat summaries are.
  s = await run(d);
  assert.equal(s.outcomes().length, 0);
  await given("the chat statistics built again", async () => (await s.history()).places?.chat >= 1, s.station.err);
  const incomplete = await s.history();
  assert.equal(incomplete.cardsIncomplete, true, JSON.stringify(incomplete));
  assert.equal(incomplete.cards, undefined);
  assert.equal(incomplete.picked, undefined);
  // New decisions are kept from now on.
  await askWithCard("new pick");
  assert.equal((await s.ask("POST", `/threads/${tid}/messages`, { text: "yes" })).status, 200);
  await given("the new card answered", () => s.outcomes().length === 1 && s.outcomes()[0]!.answered === 1, s.station.err);
  assert.deepEqual(s.outcomes().map((r) => [r.answered, r.said]), [[1, 1]]);
  assert.equal((await s.history()).cardsIncomplete, true);
  await s.stop();

  // And across a restart: the new decision kept, the history still incomplete.
  s = await run(d);
  try {
    assert.equal(s.outcomes().length, 1);
    const after = await s.history();
    assert.equal(after.cardsIncomplete, true, JSON.stringify(after));
    assert.equal(after.cards, undefined);
  } finally {
    await s.stop();
  }
});

test("blackbox: restoring old archived chats does not reconstruct their decision statistics", { skip, timeout: 120000 }, async () => {
  const d = stationData();
  let threads: number[] = [];
  await v12(d, (store, db) => {
    threads = ["a", "b"].map((name) => store.openThread("CHAT", name));
    for (const thread of threads) {
      store.insertMessage({ thread, ts: "1", authorKind: "agent", author: "agent", text: "pick", card });
      store.insertMessage({ thread, ts: "2", authorKind: "person", author: "person", text: "yes" });
      fileAway(d, db, thread);
    }
  });
  let s = await run(d);
  try {
    for (const thread of threads) {
      assert.deepEqual((s.db.prepare("SELECT text FROM entries WHERE thread = ? ORDER BY n").all(thread) as { text: string }[]).map((r) => r.text), ["pick", "yes"]);
    }
    assert.equal((s.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version > 12, true);
    assert.equal(s.outcomes().length, 0);
    const history = await given("the chat statistics", async () => { const h = await s.history(); return h.places?.chat === 2 ? h : null; }, s.station.err);
    assert.equal(history.cardsIncomplete, true, JSON.stringify(history));
    assert.equal(history.cards, undefined);
    assert.deepEqual(history.places, { chat: 2 });
    s.say(threads[0]!, "agent", "new pick", true);
    s.say(threads[0]!, "person", "yes");
    assert.deepEqual(s.outcomes().map((r) => [r.answered, r.said]), [[1, 1]]);
  } finally {
    await s.stop();
  }
  s = await run(d);
  try {
    assert.equal(s.outcomes().length, 1);
    assert.equal((await s.history()).cardsIncomplete, true);
  } finally {
    await s.stop();
  }
});

test("blackbox: an old archive without decisions leaves existing decision statistics available", { skip, timeout: 120000 }, async () => {
  const d = stationData();
  let thread = 0;
  await v12(d, (store, db) => {
    thread = store.openThread("CHAT", "plain");
    store.insertMessage({ thread, ts: "1", authorKind: "person", author: "person", text: "hello" });
    store.insertMessage({ thread, ts: "2", authorKind: "agent", author: "agent", text: "hello" });
    fileAway(d, db, thread);
  });
  const s = await run(d);
  try {
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ?").get(thread) as { n: number }).n, 2);
    const history = await given("the chat statistics", async () => { const h = await s.history(); return h.places?.chat === 1 ? h : null; }, s.station.err);
    assert.equal(history.cardsIncomplete, undefined, JSON.stringify(history));
    assert.equal(history.cards, 0);
    s.say(thread, "agent", "pick", true);
    await given("the new decision counted", async () => (await s.history()).cards === 1, s.station.err);
    const after = await s.history();
    assert.equal(after.picked, 0);
  } finally {
    await s.stop();
  }
});

test("blackbox: an archived answer does not change an existing decision outcome", { skip, timeout: 120000 }, async () => {
  const d = stationData();
  let thread = 0;
  await v12(d, (store, db) => {
    thread = store.openThread("CHAT", "plain");
    store.insertMessage({ thread, ts: "1", authorKind: "agent", author: "agent", text: "question" });
    store.insertMessage({ thread, ts: "2", authorKind: "person", author: "person", text: "yes" });
    fileAway(d, db, thread);
    // An earlier decision may still be in a legacy store while its answer is in the archived log.
    db.prepare("INSERT INTO card_outcomes (thread, n, author, labels, answered, said) VALUES (?, 1, 'agent', '[\"yes\"]', 0, 0)").run(thread);
  });
  const s = await run(d);
  try {
    assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ?").get(thread) as { n: number }).n, 2);
    const outcome = s.db.prepare("SELECT answered, said FROM card_outcomes WHERE thread = ? AND n = 1").get(thread) as { answered: number; said: number };
    assert.deepEqual([outcome.answered, outcome.said], [0, 0]);
    const history = await s.history();
    assert.equal(history.cardsIncomplete, true, JSON.stringify(history));
    assert.equal(history.cards, undefined);
  } finally {
    await s.stop();
  }
});
