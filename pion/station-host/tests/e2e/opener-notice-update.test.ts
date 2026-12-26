// A leader busy as its station is updated is told once how a chat it leads ended: what was written into its turn, and
// it has yet to read, is that turn's, which goes on with the next station.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHandoverLiveHarness, given, http, idle, linesOf, readDb, skip, writeDb } from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

// A leader busy with `text`, a chat it leads ended meanwhile, and its station updated: the next one, `text`'s turn going on.
async function updated(text: string) {
  const c = await h.startCluster(["alpha"]);
  const { data, app } = c.dirs[0]!;
  const leader = await c.chatOn(0, "leader init");
  const led = await c.chatOn(0, "led init");
  writeDb(data, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES('',?,'',?,'drill','Drill',NULL,1,100)").run(led.key, leader.key));
  const prompts = () => linesOf(join(c.out, "prompts.log"));
  const told = () => prompts().filter((l) => /The chat you lead, .+?ended its turn all_done/s.test(l));
  const owed = () => JSON.parse(readDb(data, (db) => (db.prepare("SELECT owed FROM opened_chats WHERE child = ?").get(led.key) as { owed: string | null }).owed) ?? "[]") as { written?: unknown }[];
  const say = async (thread: number, text: string) => {
    const r = await http(c.launched[0]!.door, `/admin-api/threads/${thread}/messages`, { body: { text } });
    assert.ok(r.status < 300, r.text);
  };

  const hold = join(c.out, "hold");
  writeFileSync(hold, "");
  await say(leader.thread, `hold-this-turn ${text}`);
  await given("the leader busy", () => prompts().some((l) => l.includes("hold-this-turn")), c.logs);
  await say(led.thread, "work");
  await given("the end written into the leader's turn", () => owed()[0]?.written !== undefined, c.logs);
  await idle(data, led.key);
  const door = c.launched[0]!.door;
  await c.launched[0]!.stop();
  assert.equal(told().length, 0, "not read before");

  c.launched[0] = await h.launch(data, app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: c.peers[0]!.ips[0]! }, door);
  rmSync(hold);
  return { c, data, leader, told, owed, say, prompts };
}

test("a busy leader is told of an end once though its station is updated before it read so", { skip, timeout: 120_000 }, async () => {
  const { c, data, leader, told, owed, say, prompts } = await updated("then-read-on");
  await given("the leader told", () => told().length > 0, c.logs);
  await given("nothing owed once it was read", () => owed().length === 0, c.logs);
  await say(leader.thread, "anything else");
  await given("the next message read", () => prompts().some((l) => l.includes("anything else")), c.logs);
  await idle(data, leader.key);
  assert.equal(told().length, 1, told().join("\n"));
  assert.ok(!told()[0]!.includes("You may have read this already"));
  await c.launched[0]!.stop();
});

test("a turn that fails after the update, the end never read, has it said again with the next message, and not before", { skip, timeout: 120_000 }, async () => {
  const { c, data, leader, told, owed, say, prompts } = await updated("then-fail");
  await idle(data, leader.key);
  assert.equal(owed().length, 1, "owed still");
  await say(leader.thread, "anything else");
  await given("the next message read", () => prompts().some((l) => l.includes("anything else")), c.logs);
  await given("nothing owed once it was read", () => owed().length === 0, c.logs);
  await idle(data, leader.key);
  assert.equal(told().length, 1, told().join("\n"));
  assert.ok(told()[0]!.includes("anything else"), "a turn of its own: " + told()[0]);
  assert.ok(told()[0]!.includes("You may have read this already"));
  await c.launched[0]!.stop();
});
