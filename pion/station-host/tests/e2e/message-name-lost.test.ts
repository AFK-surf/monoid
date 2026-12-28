// A message written to a busy Claude Code whose name the store failed to keep: a reply that names another message does not
// say that it was read, though the station was updated in between.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHandoverLiveHarness, given, http, idle, linesOf, readDb, skip, writeDb } from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

for (const update of [true, false]) {
  test(`a message whose name was not kept is read once by an agent that went with it unread${update ? ", its station updated before" : ""}`, { skip, timeout: 120_000 }, async () => {
    const c = await h.startCluster(["alpha"]);
    const { data, app } = c.dirs[0]!;
    const chat = await c.chatOn(0, "chat init");
    const say = async (text: string) => {
      const r = await http(c.launched[0]!.door, `/admin-api/threads/${chat.thread}/messages`, { body: { text } });
      assert.ok(r.status < 300, r.text);
    };
    const read = (text: string) => linesOf(join(c.out, "prompts.log")).filter((l) => l.includes(text)).length;
    const ofChat = (table: string) => readDb(data, (db) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session = ? AND thread = ?`).get(chat.key, chat.thread) as { n: number }).n);

    const hold = join(c.out, "hold");
    writeFileSync(hold, "");
    await say("hold-this-turn says-it-read-this fails-and-goes");
    await given("the agent busy", () => read("hold-this-turn") === 1, c.logs);
    const names = ofChat("written_ids");
    writeDb(data, (db) => db.exec("CREATE TRIGGER no_name BEFORE INSERT ON written_ids BEGIN SELECT RAISE(FAIL,'no write'); END"));
    await say("one more thing");
    await given("it is written", () => readDb(data, (db) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'written_steers'").get()) !== undefined && ofChat("written_steers") === 1, c.logs);
    writeDb(data, (db) => db.exec("DROP TRIGGER no_name"));
    assert.equal(ofChat("written_ids"), names, "its name was not kept");
    if (update) {
      const door = c.launched[0]!.door;
      await c.launched[0]!.stop();
      c.launched[0] = await h.launch(data, app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: c.peers[0]!.ips[0]! }, door);
    }
    assert.equal(read("one more thing"), 0, "not read before");
    rmSync(hold);
    await given("the turn over", () => readDb(data, (db) => db.prepare("SELECT 1 FROM turns WHERE session_key = ? AND outcome = 'failed'").get(chat.key)) !== undefined, c.logs);
    await idle(data, chat.key);
    await say("anything else");
    await given("the next message read", () => read("anything else") > 0, c.logs);
    await idle(data, chat.key);
    assert.deepEqual([read("hold-this-turn"), read("one more thing"), read("anything else")], [1, 1, 1]);
    await c.launched[0]!.stop();
  });
}
