// Members' keyed writes whose effect must not come twice, kept in the store (src/api/kept-writes.ts): what the process
// before left, either engine's, is answered or said unknown, never done again; what is kept, taken away and left begun
// by each answer; the reads bounded by the `at` index. Across real processes and engines:
// pion/station-host/tests/e2e/cross-engine-writes-once.test.ts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { KeptWrites, beginWrite, keptWriteKind, outcomeUnknown } from "../src/api/kept-writes.ts";
import { type Answer, type KeptWrite, Refused, type Request, json } from "../src/api/request.ts";
import { routes as driveRoutes } from "../src/api/routes/drive.ts";
import { Drive, DriveError } from "../src/drive/drive.ts";
import { KEPT_SEND_MS, KEPT_WRITE_DROP, KEPT_WRITE_OF, KEPT_WRITES_DROP, KEPT_WRITES_PAGE, Store } from "../src/store/store.ts";

const NOW = 10_000_000;
const row = (path: string, key = "k1") => ({ viewer: "lin@example.com", workspace: "w", path, key });
const REMOVE = row("POST /drive/remove");
const RELAY = row("POST /threads/7/relay");
const APP = row("POST /slack/apps");
const code = (a: Answer) => JSON.parse(String(a.body)).code;
const known = (a: Answer) => JSON.parse(String(a.body)).errorCode?.key;

/// The store's writes as one process holds them, its clock the test's.
function process(store: Store) {
  const at = { now: NOW };
  const writes = new KeptWrites(() => store, () => at.now);
  let ran = 0;
  const ask = (k: typeof REMOVE, write: (kept: KeptWrite) => Answer) => writes.of(k).answered("en", async (kept) => (ran++, write(kept)));
  return { at, writes, ask, ran: () => ran };
}

test("which writes are kept: the seven routes, by method and path", () => {
  const kinds = ["/slack/apps", "/slack/config-tokens", "/station/restart", "/drive/remove", "/jobs/j/trigger", "/threads/1/relay", "/connects/c/slack-app"].map((p) => keptWriteKind("POST", p));
  assert.deepEqual(kinds, ["slackApp", "slackToken", "stationRestart", "driveRemove", "scheduleRun", "relay", "slackApp"]);
  for (const [method, path] of [["GET", "/slack/apps"], ["POST", "/jobs/j/pause"], ["POST", "/threads/1/messages"], ["POST", "/threads/1/2/relay"], ["POST", "/constructor"]] as const) assert.equal(keptWriteKind(method, path), null, `${method} ${path}`);
});

test("a success is kept with its body; a refusal takes the row away and is asked anew", async () => {
  const store = Store.open(":memory:");
  try {
    const p = process(store);
    const done = await p.ask(APP, (kept) => (kept.begin(), json(200, '{"appId":"A1"}')));
    assert.equal(done.status, 200);
    assert.deepEqual({ ...store.keptWrite(APP) }, { at: NOW, status: 200, body: '{"appId":"A1"}' });
    const refused = await p.ask(RELAY, (kept) => (kept.begin(), json(400, '{"error":"no"}')));
    assert.equal(refused.status, 400);
    assert.equal(store.keptWrite(RELAY), null);
    assert.equal((await p.ask(RELAY, () => json(200, "{}"))).status, 200, "asked again, done");
  } finally {
    store.close();
  }
});

test("a write begun and answered 5xx, unknown, or by a throw is told unknown to its retry in the same process, not done again", async () => {
  const fails: [string, (kept: KeptWrite) => Answer][] = [
    ["a 500", (kept) => (kept.begin(), json(500, '{"error":"broke"}'))],
    ["unknown", (kept) => (kept.begin(), outcomeUnknown("en", "station.outcomeUnknown.relay", 504))],
    ["a throw", (kept) => { kept.begin(); throw new Error("broke"); }],
  ];
  for (const [what, write] of fails) {
    const store = Store.open(":memory:");
    try {
      const p = process(store);
      const first = await p.ask(RELAY, write).catch(() => null);
      assert.ok(first === null || first.noCache === true, `${what}: not kept as the key's answer`);
      assert.equal(store.keptWrite(RELAY)?.status, 0, `${what}: left begun`);
      const again = await p.ask(RELAY, () => json(200, "{}"));
      assert.deepEqual([again.status, code(again), known(again)], [409, "outcome_unknown", "station.outcomeUnknown.relay"], what);
      assert.equal(p.ran(), 1, what);
      // Past its ten minutes the key says nothing any more.
      p.at.now += KEPT_SEND_MS;
      assert.equal((await p.ask(RELAY, () => json(200, "{}"))).status, 200, what);
    } finally {
      store.close();
    }
  }
});

test("a write that failed before it was begun is done when asked again; one that cannot be kept as begun is not done", async () => {
  const store = Store.open(":memory:");
  try {
    const p = process(store);
    assert.equal((await p.ask(APP, () => json(503, "{}"))).status, 503);
    assert.equal((await p.ask(APP, (kept) => (kept.begin(), json(200, "{}")))).status, 200);
    const gone = new AbortController();
    gone.abort();
    const request = { signal: gone.signal } as Request;
    assert.throws(() => beginWrite(request), (e) => e instanceof Refused && e.status === 503, "its asker gone");
    store.db.exec("DROP TABLE kept_writes");
    let done = false;
    await assert.rejects(p.ask(RELAY, (kept) => { kept.begin(); done = true; return json(200, "{}"); }), (e) => e instanceof Refused && e.status === 503);
    assert.equal(done, false);
  } finally {
    store.close();
  }
});

test("an answer kept in the transaction that does it stands where what comes after fails", async () => {
  const store = Store.open(":memory:");
  try {
    const p = process(store);
    const a = await p.ask(RELAY, (kept) => { kept.begin(); kept.put(200, '{"thread":3}'); return json(500, "{}"); });
    assert.deepEqual([a.status, String(a.body)], [200, '{"thread":3}']);
    assert.equal(store.keptWrite(RELAY)?.status, 200);
  } finally {
    store.close();
  }
});

/// A drive of one root, and an admin API over `store` that serves it: one process on the station's data.
function drives() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "kept-writes-")));
  const root = join(base, "root");
  mkdirSync(root);
  const store = Store.open(join(base, "stillfail.db"));
  const config = { drive: { roots: [root] } } as any;
  const drive = new Drive({ config: () => config, protect: () => [], home: base });
  const admin = (now = NOW) => {
    const made = new Admin({ names: new Map(), read: async () => "{}" } as any, { store, clock: { currentTimeMillisUnsafe: () => now } as any });
    (made as any).routes.unshift(...driveRoutes({ drive, config: { raw: () => config } as any, home: base }));
    return (path: string, key: string) =>
      made.handle({
        method: "POST", path: "/drive/remove", query: [], headers: { "idempotency-key": key }, lang: "en",
        body: Buffer.from(JSON.stringify({ root, path, permanent: true })), viewer: { sub: "u", email: "lin@example.com", name: "Lin", role: "member", workspace: "w", device: "d" },
      });
  };
  return { base, root, store, drive, admin, close: () => { store.close(); rmSync(base, { recursive: true, force: true }); } };
}

test("the next process answers what the one before kept, and looks at a removal begun and never answered", async () => {
  const t = drives();
  const file = join(t.root, "a.txt");
  try {
    writeFileSync(file, "old");
    const first = await t.admin()("a.txt", "rm-1");
    assert.deepEqual([first.status, String(first.body)], [200, "{}"]);
    writeFileSync(file, "new");
    const again = await t.admin()("a.txt", "rm-1");
    assert.deepEqual([again.status, String(again.body)], [200, "{}"]);
    assert.ok(existsSync(file), "the file put there since stays");

    // (as either engine leaves it, killed between the two)
    t.store.beginKeptWrite(row(REMOVE.path, "rm-2"), NOW);
    const ask = t.admin();
    const there = await ask("a.txt", "rm-2");
    assert.deepEqual([there.status, code(there), known(there)], [409, "outcome_unknown", "station.outcomeUnknown.driveRemove"]);
    assert.ok(existsSync(file));
    assert.equal((await ask("", "rm-2")).status, 400, "the root itself");
    rmSync(file);
    const done = await ask("a.txt", "rm-2");
    assert.deepEqual([done.status, String(done.body)], [200, '{"ok":true}'], "looked at again, gone");
    // Its root taken out, nothing is known of what was in it.
    t.store.beginKeptWrite(row(REMOVE.path, "rm-3"), NOW);
    rmSync(t.root, { recursive: true });
    assert.equal((await t.admin()("a.txt", "rm-3")).status, 404);
  } finally {
    t.close();
  }
});

test("while the store does not read, a keyed write kept there is not done; the first that reads takes them up", async () => {
  const t = drives();
  const file = join(t.root, "a.txt");
  try {
    writeFileSync(file, "x");
    t.store.db.exec("ALTER TABLE kept_writes RENAME TO away");
    const ask = t.admin();
    const waits = await ask("a.txt", "rm-1");
    assert.deepEqual([waits.status, known(waits)], [503, "station.refused.station.starting"]);
    assert.ok(existsSync(file));
    t.store.db.exec("ALTER TABLE away RENAME TO kept_writes");
    assert.equal((await ask("a.txt", "rm-1")).status, 200);
    assert.ok(!existsSync(file));
  } finally {
    t.close();
  }
});

test("a removal not begun removes nothing; what is still there: a link itself, never what it points at", async () => {
  const t = drives();
  try {
    writeFileSync(join(t.root, "a.txt"), "x");
    await assert.rejects(t.drive.remove(t.root, "a.txt", false, true, () => { throw new Error("busy"); }));
    assert.ok(existsSync(join(t.root, "a.txt")));
    symlinkSync(join(t.root, "nowhere"), join(t.root, "link"));
    assert.equal(await t.drive.stillThere(t.root, "link"), true);
    assert.equal(await t.drive.stillThere(t.root, "b.txt"), false);
    assert.equal(await t.drive.stillThere(t.root, "no/such/folder"), false, "gone with the folder it was in");
    await assert.rejects(t.drive.stillThere(t.root, ""), (e) => (e as DriveError).code === "invalid_request");
  } finally {
    t.close();
  }
});

test("a root that is no folder now, a link left to a disk taken out or a file in its place, says nothing of what was in it", async () => {
  const t = drives();
  try {
    t.store.beginKeptWrite(row(REMOVE.path, "rm-1"), NOW);
    const ask = t.admin();
    rmSync(t.root, { recursive: true });
    symlinkSync(join(t.base, "unplugged"), t.root);
    const dangling = await ask("a.txt", "rm-1");
    assert.deepEqual([dangling.status, code(dangling)], [404, "not_found"]);
    rmSync(t.root);
    writeFileSync(t.root, "a file");
    const file = await ask("a.txt", "rm-1");
    assert.deepEqual([file.status, code(file)], [409, "not_a_directory"]);
    // The disk back, what was in it gone: done.
    rmSync(t.root);
    mkdirSync(join(t.base, "unplugged"));
    symlinkSync(join(t.base, "unplugged"), t.root);
    assert.equal((await ask("a.txt", "rm-1")).status, 200);
  } finally {
    t.close();
  }
});

test("a kept write whose path does not read is passed over; the others are taken up", async () => {
  const t = drives();
  try {
    t.store.putKeptWrite({ ...REMOVE, path: "nonsense" }, NOW, 200, "{}");
    t.store.putKeptWrite({ ...REMOVE, path: "nonsense", key: "k2" }, NOW, 0, "");
    t.store.putKeptWrite(REMOVE, NOW, 200, '{"n":1}');
    assert.equal(String((await t.admin()("a.txt", "k1")).body), '{"n":1}');
  } finally {
    t.close();
  }
});

test("a schedule's run and its answer are written together or not at all", () => {
  const store = Store.open(":memory:");
  try {
    store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
    store.db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log, kind, prompt, paused, schedule_json) VALUES ('sch-1', 's1', 'daily', '', '/tmp', 'tok', 'paused', 1, '/tmp/none.log', 'schedule', 'look', 1, ?)")
      .run(JSON.stringify({ kind: "cron", expr: "0 9 * * *", tz: "UTC", mode: "wake" }));
    const runs = () => (store.db.prepare("SELECT count(*) AS n FROM job_runs").get() as { n: number }).n;
    const k = row("POST /jobs/sch-1/trigger");
    assert.throws(() => store.triggerSchedule("sch-1", () => { store.putKeptWrite(k, NOW, 200, "{}"); throw new Error("full"); }));
    assert.deepEqual([runs(), store.keptWrite(k)], [0, null]);
    assert.ok(store.triggerSchedule("sch-1", () => store.putKeptWrite(k, NOW, 200, "{}")) !== null);
    assert.deepEqual([runs(), store.keptWrite(k)?.status], [1, 200]);
    assert.equal(store.triggerSchedule("none", () => assert.fail("no run, no answer")), null);
  } finally {
    store.close();
  }
});

test("kept writes are read and let go by the at index, a page at a time: those past their ten minutes neither read nor kept", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    db.exec("BEGIN");
    for (let i = 0; i < 5_000; i++) store.putKeptWrite(row(APP.path, `old${i}`), NOW - KEPT_SEND_MS - i, 200, "{}");
    // (many of one moment: a page ends within it)
    for (let i = 0; i < 1_100; i++) store.putKeptWrite(row(APP.path, `live${i}`), NOW - (i % 2), i % 3 === 0 ? 0 : 200, "{}");
    db.exec("COMMIT");
    const plan = (sql: string, ...args: (number | string)[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join(" | ");
    assert.match(plan(KEPT_WRITES_PAGE, 1, 1, -1, 512), /SEARCH kept_writes USING INDEX kept_writes_at \(at>\?\)/);
    const others = plan(KEPT_WRITES_DROP, 1, 64) + plan(KEPT_WRITE_OF, "v", "w", "p", "k") + plan(KEPT_WRITE_DROP, "v", "w", "p", "k");
    assert.doesNotMatch(others, /SCAN kept_writes/);
    const read = store.keptWritesWithin(NOW);
    assert.equal(new Set(read.map((w) => w.key)).size, 1_100);
    assert.equal(read.length, 1_100, "each once, over three pages");
    assert.ok(read.every((w) => w.key.startsWith("live")));
    assert.equal(store.dropKeptWritesPast(NOW), 4_096, "a round's worth let go");
    assert.equal(store.dropKeptWritesPast(NOW), 5_000 - 4_096, "the rest");
    assert.equal(store.keptWritesWithin(0).length, 1_100, "those in their time stay");
  } finally {
    store.close();
  }
});
