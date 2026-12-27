// A chat's agent is told how its job ended though the machine loses power, or its station is updated, before the agent
// read it: once, and by no later start again.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHandoverLiveHarness, given, http, idle, linesOf, readDb, skip, tool } from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

for (const lost of [true, false]) test(`an agent is told once how its job ended though ${lost ? "the machine loses power" : "its station is updated"} before it read so`, { skip, timeout: 120_000 }, async () => {
  const c = await h.startCluster(["alpha"]);
  const { data, app } = c.dirs[0]!;
  const start = async (door?: number) => {
    c.launched[0] = await h.launch(data, app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: c.peers[0]!.ips[0]! }, door);
  };
  const prompts = () => linesOf(join(c.out, "prompts.log"));
  const told = () => prompts().filter((l) => /Job \\"build\\" \(.+?\) ended with exit code 3/.test(l));
  const jobEnded = () => readDb(data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE name = 'build' AND ended_at IS NOT NULL").get() as { n: number }).n === 1);
  // (a store from before kept none)
  const kept = () => readDb(data, (db) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'station_notices'").get() ? (db.prepare("SELECT COUNT(*) AS n FROM station_notices").get() as { n: number }).n : 0);

  const chat = await c.chatOn(0, "init");
  const [hold, go] = [join(c.out, "hold"), join(c.out, "go")];
  writeFileSync(hold, "");
  const job = await tool(c.launched[0]!.door, chat.token, "job_start", { name: "build", command: `while [ ! -e '${go}' ]; do sleep 0.05; done; echo compiled; exit 3` });
  assert.equal(job.error, false, job.text);
  const busy = await http(c.launched[0]!.door, `/admin-api/threads/${chat.thread}/messages`, { body: { text: "hold-this-turn then-read-on" } });
  assert.ok(busy.status < 300, busy.text);
  await given("the agent busy", () => prompts().some((l) => l.includes("hold-this-turn")), c.logs);
  writeFileSync(go, "");
  await given("the job's end kept", jobEnded, c.logs);
  if (lost) await h.cutPower(data, c.launched[0]!);
  else {
    await given("it written into the agent's turn", () => readDb(data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM written_ids WHERE session = ? AND thread = 0").get(chat.key) as { n: number }).n) > 0, c.logs);
    await c.launched[0]!.stop();
  }
  assert.equal(told().length, 0, "not read before");
  if (lost) rmSync(hold);

  await start(lost ? undefined : c.launched[0]!.door);
  if (!lost) rmSync(hold);
  await given("nothing kept once it was read", () => kept() === 0, c.logs);
  await idle(data, chat.key);
  await c.launched[0]!.stop();
  await start();
  const more = await http(c.launched[0]!.door, `/admin-api/threads/${chat.thread}/messages`, { body: { text: "anything else" } });
  assert.ok(more.status < 300, more.text);
  await given("the next message read", () => prompts().some((l) => l.includes("anything else")), c.logs);
  await idle(data, chat.key);
  assert.equal(told().length, 1, told().join("\n"));
  assert.match(told()[0]!, /compiled/);
  await c.launched[0]!.stop();
});
