// A whole station moved (station_move `all`) between two Pion station hosts over real loopback iroh, beyond what the
// restored retirement suite holds: a chat a Feishu mention began goes with its connect, and its thread goes on on the
// station picked; a workspace's service account (no runtime) goes with the rest. Under scripts/native.ts run (mesh runner
// archive-rs reader launcher), as fault-replica-retire-move.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeFeishu } from "../../../../station/test/feishu-fake.ts";
import { setupRetireHarness, skip, closers, pair, readJson, rows, given, movePage, http } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a whole move carries a chat a Feishu mention began with its connect, and the chat's thread goes on there", { skip, timeout: 120_000 }, async () => {
  const feishu = await FakeFeishu.start();
  closers.push(() => void feishu.close());
  const profile = { id: "p", name: "P", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "fixture-only" }, models: ["claude-opus-5-5"] };
  const connect = { id: "f1", kind: "feishu", enabled: true, name: "test", bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_test", appSecret: "fixture", domain: "feishu" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [profile], connects: [connect], maxNudges: 0 }, { language: "en", profiles: [], maxNudges: 0 }], [{ STILLFAIL_FEISHU_API: feishu.base }, { STILLFAIL_FEISHU_API: feishu.base }]);
  const log = () => `${source.err().slice(-600)}\n${dest.err().slice(-600)}`;
  await given("Feishu connected", () => feishu.sockets.length > 0, log);
  feishu.message({ id: "om_first", chat: "oc_fixture", at: true, text: "hi" });
  const chat = await given("the Feishu chat here", () => rows<{ key: string }>(a.data, "SELECT key FROM sessions WHERE connect = 'f1'")[0], log);
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", async () => { const p = await movePage(source.door, b.id); return p?.moving === null && p?.last?.station === b.id && p.last; }, log, 90_000);
  assert.equal(last.failed, null, JSON.stringify(last));
  assert.ok(last.done.includes(`chats ${chat.key}`) && last.done.includes(`connects f1@${a.id}`), JSON.stringify(last.done));
  // the chat there under its connect as that station knows it, the connect gone from here
  assert.deepEqual(rows<{ connect: string }>(b.data, "SELECT connect FROM sessions WHERE key = ?", chat.key).map((r) => r.connect), [`f1@${a.id}`]);
  assert.deepEqual(readJson(`${a.data}/config.json`).connects ?? [], []);
  // what its platform says on the thread from now on reaches the chat there, never a new one
  const before = rows<{ n: number }>(b.data, "SELECT COUNT(*) AS n FROM entries e JOIN thread_sessions ts ON ts.thread = e.thread WHERE ts.session = ?", chat.key)[0]!.n;
  await given("its socket there", () => feishu.sockets.filter((s) => s.readyState === 1).length > 0, log, 30_000);
  feishu.message({ id: "om_second", chat: "oc_fixture", parent: "om_first", root: "om_first", at: true, text: "again" });
  await given("the thread's message in the chat there", () => rows<{ n: number }>(b.data, "SELECT COUNT(*) AS n FROM entries e JOIN thread_sessions ts ON ts.thread = e.thread WHERE ts.session = ?", chat.key)[0]!.n > before, log, 30_000);
  assert.equal(rows(b.data, "SELECT key FROM sessions WHERE connect = ?", `f1@${a.id}`).length, 1, "no second chat for the thread");
  await Promise.all([source.stop(), dest.stop()]);
});

test("a whole move carries a workspace's service account, there its own", { skip, timeout: 90_000 }, async () => {
  const profile = { id: "colab-1", name: "Colab fixture", home: "homes/colab-1", access: { kind: "service", service: "colab" } };
  const { a, b, stations: [source, dest] } = await pair(["source", "dest"], [{ language: "en", profiles: [profile] }, { language: "en", profiles: [] }]);
  const preview = await http(source.door, "/admin-api/retire/preview");
  assert.deepEqual(preview.json?.accounts?.map((x: any) => x.id), ["colab-1"], preview.text);
  const moved = await http(source.door, "/admin-api/move", { body: { to: b.id, all: true } });
  assert.equal(moved.status, 202, moved.text);
  const last = await given("the whole move ended", async () => { const p = await movePage(source.door, b.id); return p?.moving === null && p?.last?.station === b.id && p.last; }, () => source.err().slice(-600), 60_000);
  const holds = (data: string) => (readJson(`${data}/config.json`).profiles ?? []).some((p: any) => p.access?.service === "colab" && p.share?.borrowed !== true);
  assert.equal(last.failed, null, JSON.stringify(last));
  assert.equal(holds(b.data), true, "there its own");
  assert.equal(holds(a.data), false, "gone from here");
  await Promise.all([source.stop(), dest.stop()]);
});
