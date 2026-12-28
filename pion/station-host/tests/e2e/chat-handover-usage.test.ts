// Live multi-station E2E parity test over real iroh mesh + fake Claude runner for:
// - chat-handover-usage (lines 190-250): UsageSyncWorker -> move.pion handover.usage -> recount_session_usage merge & recompute
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createHandoverLiveHarness,
  given,
  homeThreadOf,
  readDb,
  readJson,
  skip,
  writeDb,
} from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

test("chat-handover-usage (190-250): live UsageSyncWorker + move.pion handover.usage + recount_session_usage merges destination calls and recomputes deleted session_usage", { skip, timeout: 180_000 }, async () => {
  const c = await h.startCluster(["alpha", "beta"]);
  const [a, b] = c.dirs as [typeof c.dirs[0], typeof c.dirs[0]];
  const chat = await c.chatOn(0, "seed");
  await c.moveChat(0, 1, chat.key);
  const tidB = await given("chat on beta", () => homeThreadOf(b.data, chat.key), c.logs);

  // Simulate legacy handover without inline usage: remove out/*.json usage:true on A, seed a-1..a-3 on A and b-1..b-2 on B.
  const outDir = join(a.data, "replica", "handover", "out");
  if (existsSync(outDir)) for (const f of readdirSync(outDir)) rmSync(join(outDir, f), { force: true });
  rmSync(join(a.data, "replica", "handover", "usage-synced.json"), { force: true });
  const t0 = Date.now();
  writeDb(a.data, (db) => {
    db.prepare("DELETE FROM usage WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM usage_files WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM session_usage WHERE session = ?").run(chat.key);
    const ins = db.prepare("INSERT INTO usage(id,session,thread,runtime,profile,model,input,output,cache_read,cache_write,cache_write_long,calls,context,at) VALUES(?,?,?,'claude','cc','claude-sonnet-4-5',?,?,0,0,0,1,?,?)");
    ins.run("a-1", chat.key, chat.thread, 100, 10, 1000, t0 + 1000);
    ins.run("a-2", chat.key, chat.thread, 200, 20, 2000, t0 + 2000);
    ins.run("a-3", chat.key, null, 300, 30, 3000, t0 + 3000);
    db.prepare("INSERT INTO usage_files(path,session,offset) VALUES(?,?,900)").run(join(a.data, "transcripts", "claude", "one.jsonl"), chat.key);
  });
  writeDb(b.data, (db) => {
    db.prepare("DELETE FROM usage WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM usage_files WHERE session = ?").run(chat.key);
    db.prepare("DELETE FROM session_usage WHERE session = ?").run(chat.key);
    // Reset compact usage scope on B so it matches a clean legacy handover where no calls arrived inline.
    try { db.prepare("DELETE FROM usage_totals WHERE session = ?").run(chat.key); } catch {}
    try { db.prepare("DELETE FROM usage_minute_scope WHERE session = ?").run(chat.key); } catch {}
    const ins = db.prepare("INSERT INTO usage(id,session,thread,runtime,profile,model,input,output,cache_read,cache_write,cache_write_long,calls,context,at) VALUES(?,?,?,'claude','cc','claude-sonnet-4-5',?,?,0,0,0,1,?,?)");
    ins.run("b-1", chat.key, tidB, 1000, 100, 4000, t0 + 10000);
    ins.run("b-2", chat.key, tidB, 2000, 200, 5000, t0 + 11000);
    db.prepare("INSERT INTO usage_files(path,session,offset) VALUES(?,?,400)").run(join(b.data, "transcripts", "claude", "two.jsonl"), chat.key);
  });

  // Restart alpha so UsageSyncWorker runs on start and pushes handover.usage over real iroh to beta's move.pion handler.
  await c.launched[0]!.stop();
  c.launched[0] = await h.launch(a.data, a.app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const portA2 = await given("alpha2 mesh port", () => c.launched[0]!.meshPort(), c.logs);
  c.peers[0]!.ips = [`127.0.0.1:${portA2}`];
  await given("alpha2 online", () => readJson(join(a.data, "run", "presence.json"))?.online === true && c.plane.connected(a.id), c.logs);
  c.plane.pushAll();

  const keptOnB = () => readDb(b.data, (db) => {
    const r = db.prepare("SELECT usage FROM session_usage WHERE session = ?").get(chat.key) as { usage: string } | undefined;
    return r ? JSON.parse(r.usage) : null;
  });
  const merged = await given("recount_session_usage merged 5 calls on B", () => {
    const k = keptOnB();
    return k && k.modelCalls === 5 ? k : null;
  }, c.logs, 30_000);
  assert.equal(merged.modelCalls, 5, JSON.stringify(merged));
  assert.equal(merged.inputTokens, 3600, JSON.stringify(merged));
  assert.equal(merged.outputTokens, 360, JSON.stringify(merged));
  assert.equal(merged.contextTokens, 5000, JSON.stringify(merged));
  const idsB = readDb(b.data, (db) => (db.prepare("SELECT id FROM usage WHERE session = ? ORDER BY id").all(chat.key) as { id: string }[]).map((r) => r.id));
  assert.deepEqual(idsB, ["a-1", "a-2", "a-3", "b-1", "b-2"]);

  // Lose usage-synced.json on A and delete session_usage on B: restart A recomputes session_usage without doubling calls.
  await c.launched[0]!.stop();
  rmSync(join(a.data, "replica", "handover", "usage-synced.json"), { force: true });
  writeDb(b.data, (db) => db.prepare("DELETE FROM session_usage WHERE session = ?").run(chat.key));
  assert.equal(keptOnB(), null);
  c.launched[0] = await h.launch(a.data, a.app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const portA3 = await given("alpha3 mesh port", () => c.launched[0]!.meshPort(), c.logs);
  c.peers[0]!.ips = [`127.0.0.1:${portA3}`];
  await given("alpha3 online", () => readJson(join(a.data, "run", "presence.json"))?.online === true && c.plane.connected(a.id), c.logs);
  c.plane.pushAll();

  const recomputed = await given("session_usage recomputed on B", () => keptOnB(), c.logs, 30_000);
  assert.equal(recomputed.modelCalls, 5, JSON.stringify(recomputed));
  assert.equal(recomputed.inputTokens, 3600, JSON.stringify(recomputed));
  assert.equal(recomputed.outputTokens, 360, JSON.stringify(recomputed));
  assert.equal(recomputed.contextTokens, 5000, JSON.stringify(recomputed));
  const idsB2 = readDb(b.data, (db) => (db.prepare("SELECT id FROM usage WHERE session = ? ORDER BY id").all(chat.key) as { id: string }[]).map((r) => r.id));
  assert.deepEqual(idsB2, ["a-1", "a-2", "a-3", "b-1", "b-2"], "no calls doubled on resync");
  for (const l of c.launched) await l.stop();
});
