// Live multi-station E2E parity test over real iroh mesh + fake Claude runner for:
// - chat-handover-opener (lines 39-107): all 4 FB-109 topologies with live iroh session.notice & Claude runner prompt delivery
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createHandoverLiveHarness,
  given,
  http,
  idle,
  linesOf,
  readDb,
  skip,
  writeDb,
} from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

test("chat-handover-opener (39-107): all 4 FB-109 topologies deliver live session.notice to moved leader's Claude runner", { skip, timeout: 180_000 }, async () => {
  const c = await h.startCluster(["alpha", "beta", "gamma"]);
  const [a, b, g] = c.dirs as [typeof c.dirs[0], typeof c.dirs[0], typeof c.dirs[0]];
  const promptsFor = (station: string, token: string) =>
    linesOf(join(c.out, "prompts.log")).filter((l) => l.startsWith(`${station} ${token} `)).join("\n");
  const linkLed = (fromData: string, fromId: string, parent: string, atData: string, atId: string, child: string) => {
    writeDb(atData, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES('',?,?,?,'drill','Drill',NULL,1,100)").run(child, fromId, parent));
    writeDb(fromData, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES(?,?,'',?,'drill','Drill',NULL,1,100)").run(atId, child, parent));
  };
  const runChildTurn = async (idx: number, child: { key: string; thread: number }, msg: string) => {
    const r = await http(c.launched[idx]!.door, `/admin-api/threads/${child.thread}/messages`, { body: { text: msg } });
    assert.ok(r.status < 300, r.text);
    await given("child turn done", () => readDb(c.dirs[idx]!.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text = ?").get(child.thread, msg) as { n: number }).n > 0), c.logs);
    await idle(c.dirs[idx]!.data, child.key);
  };
  const noStationNotice = (data: string, thread: number) => {
    const notes = readDb(data, (db) => (db.prepare("SELECT text FROM entries WHERE thread = ? AND author_kind = 'station'").all(thread) as { text: string }[]).map((r) => r.text));
    assert.deepEqual(notes, [], `unexpected station notices: ${JSON.stringify(notes)}`);
  };

  // Topology 1 & 2: leader on A leads child on B; leader moves A -> B; child ends turn (and again with stale parent_station=A).
  const p1 = await c.chatOn(0, "p1 init");
  const c1 = await c.chatOn(1, "c1 init");
  linkLed(a.data, a.id, p1.key, b.data, b.id, c1.key);
  await c.moveChat(0, 1, p1.key);
  await runChildTurn(1, c1, "drill-1");
  await given("p1 told on beta (topology 1)", () => /The chat you lead, .+?ended its turn all_done/s.test(promptsFor("beta", p1.token)), c.logs);
  await idle(b.data, p1.key);
  noStationNotice(b.data, c1.thread);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c1.key) as { parent_station: string }).parent_station), "");
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT state FROM opened_chats WHERE child_station = '' AND child = ?").get(c1.key) as { state: string }).state), "all_done");

  // Topology 2: pre-FB-109 stale parent_station = A on B -> A redirects B -> delivered locally on B.
  const toldCount = (station: string, token: string) =>
    linesOf(join(c.out, "prompts.log")).filter((l) => l.startsWith(`${station} ${token} `) && /The chat you lead, .+?ended its turn all_done/s.test(l)).length;
  assert.equal(toldCount("beta", p1.token), 1, "topology 1 delivered exactly once before topology 2");
  writeDb(b.data, (db) => db.prepare("UPDATE opened_chats SET parent_station = ? WHERE child_station = '' AND child = ?").run(a.id, c1.key));
  await runChildTurn(1, c1, "drill-2");
  await given("p1 told a second time on beta (topology 2)", () => toldCount("beta", p1.token) >= 2, c.logs);
  await given("c1 parent_station healed to '' (topology 2)", () => readDb(b.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c1.key) as { parent_station: string }).parent_station === ""), c.logs);
  await idle(b.data, p1.key);
  noStationNotice(b.data, c1.thread);

  // Topology 3: parent & child both on A -> parent moves A -> B -> child on A tells parent on B over iroh mesh.
  const p3 = await c.chatOn(0, "p3 init");
  const c3 = await c.chatOn(0, "c3 init");
  writeDb(a.data, (db) => db.prepare("INSERT OR REPLACE INTO opened_chats(child_station,child,parent_station,parent,key,title,link,led,created_at) VALUES('',?,'',?,'drill','Drill',NULL,1,100)").run(c3.key, p3.key));
  await c.moveChat(0, 1, p3.key);
  await runChildTurn(0, c3, "drill-3");
  await given("p3 told on beta (topology 3)", () => /The chat you lead, .+?ended its turn all_done/s.test(promptsFor("beta", p3.token)), c.logs);
  await idle(b.data, p3.key);
  noStationNotice(a.data, c3.thread);
  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c3.key) as { parent_station: string }).parent_station), b.id);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT state FROM opened_chats WHERE child_station = ? AND child = ?").get(a.id, c3.key) as { state: string }).state), "all_done");

  // Topology 4: parent on A leads child on B -> parent moves A -> C -> A redirects B -> C, parent on C receives toldTo.
  const p4 = await c.chatOn(0, "p4 init");
  const c4 = await c.chatOn(1, "c4 init");
  linkLed(a.data, a.id, p4.key, b.data, b.id, c4.key);
  await c.moveChat(0, 2, p4.key);
  await runChildTurn(1, c4, "drill-4");
  await given("p4 told on gamma (topology 4)", () => /The chat you lead, .+?ended its turn all_done/s.test(promptsFor("gamma", p4.token)), c.logs);
  await idle(g.data, p4.key);
  noStationNotice(b.data, c4.thread);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT parent_station FROM opened_chats WHERE child_station = '' AND child = ?").get(c4.key) as { parent_station: string }).parent_station), g.id);
  assert.equal(readDb(g.data, (db) => (db.prepare("SELECT state FROM opened_chats WHERE child_station = ? AND child = ?").get(b.id, c4.key) as { state: string }).state), "all_done");

  for (const l of c.launched) await l.stop();
});
