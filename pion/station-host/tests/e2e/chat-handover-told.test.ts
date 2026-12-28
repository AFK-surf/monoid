// Live multi-station E2E parity test over real iroh mesh + fake Claude runner for:
// - chat-handover-told (lines 26-580): live move page `at`, `came_from` A->B->C->A, cross-station session_send/chat_read/session_history, and 409 moved
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createHandoverLiveHarness,
  given,
  homeThreadOf,
  http,
  idle,
  linesOf,
  readDb,
  skip,
  tool,
} from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

test("chat-handover-told (live HTTP + mesh): move page `at`, `came_from` A->B->C->A, and cross-station session_send/chat_read/session_history", { skip, timeout: 180_000 }, async () => {
  const c = await h.startCluster(["alpha", "beta", "gamma"]);
  const [a, b, g] = c.dirs as [typeof c.dirs[0], typeof c.dirs[0], typeof c.dirs[0]];
  const stay = await c.chatOn(0, "stay");
  const mover = await c.chatOn(0, "mover");
  const atC = await c.chatOn(0, "at-c");

  // Move atC to gamma: GET /move?to=beta shows at="gamma"; GET /move?to=gamma has no `at`; GET /move (no to) works.
  await c.moveChat(0, 2, atC.key);
  const pgB = (await http(c.launched[0]!.door, `/admin-api/move?to=${b.id}`)).json;
  const rowAtCOnB = pgB.modules.find((m: any) => m.id === "chats").items.find((x: any) => x.id === atC.key);
  assert.equal(rowAtCOnB.at, "gamma", JSON.stringify(rowAtCOnB));
  const pgG = (await http(c.launched[0]!.door, `/admin-api/move?to=${g.id}`)).json;
  const rowAtCOnG = pgG.modules.find((m: any) => m.id === "chats").items.find((x: any) => x.id === atC.key);
  assert.equal("at" in rowAtCOnG, false, JSON.stringify(rowAtCOnG));
  assert.equal((await http(c.launched[0]!.door, "/admin-api/move")).status, 200);

  // Move mover A -> B and verify came_from + 409 moved on stale A.
  const firstSend = await http(c.launched[0]!.door, `/admin-api/threads/${mover.thread}/messages`, {
    body: { text: "only once" },
  });
  assert.equal(firstSend.status, 200, firstSend.text);
  await idle(a.data, mover.key);

  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), null);
  await c.moveChat(0, 1, mover.key);
  assert.equal(readDb(b.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), a.id);

  const there = await given("mover thread on B", () => homeThreadOf(b.data, mover.key), c.logs);
  const onceCount = readDb(b.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text = 'only once'").get(there) as { n: number }).n);
  assert.equal(onceCount, 1);

  const staleA = await http(c.launched[0]!.door, `/admin-api/threads/${mover.thread}/messages`, {
    body: { text: "stale on A" },
  });
  assert.equal(staleA.status, 409, staleA.text);
  assert.equal(staleA.json?.moved?.station, b.id);

  // Cross-station session_send, chat_read, session_history from `stay` on A to `mover` on B.
  const sent = await tool(c.launched[0]!.door, stay.token, "session_send", { to: mover.key, text: "where are you now?" });
  assert.equal(sent.error, false, sent.text);
  await given("session_send delivered to mover on B", () =>
    linesOf(join(c.out, "prompts.log")).some((l) => l.startsWith(`beta ${mover.token} `) && l.includes("where are you now?")), c.logs);
  await idle(b.data, mover.key);

  const rd = await tool(c.launched[0]!.door, stay.token, "chat_read", { chat: mover.key });
  assert.equal(rd.error, false, rd.text);
  assert.ok(rd.text.includes("beta-reply-"), rd.text);

  const hist = await tool(c.launched[0]!.door, stay.token, "session_history", { chat: mover.key });
  assert.equal(hist.error, false, hist.text);
  assert.ok(hist.text.includes("beta-trace-"), hist.text);

  // Continue chain B -> C -> A and verify came_from + handed_over cleared + live message delivery back on A.
  await c.moveChat(1, 2, mover.key);
  assert.equal(readDb(g.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), b.id);
  await c.moveChat(2, 0, mover.key);
  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT came_from FROM sessions WHERE key = ?").get(mover.key) as { came_from: string | null }).came_from), null);
  assert.equal(readDb(a.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM handed_over WHERE session = ?").get(mover.key) as { n: number }).n), 0);
  const backThread = await given("mover thread back on A", () => homeThreadOf(a.data, mover.key), c.logs);
  const alphaBefore = readDb(a.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text LIKE 'alpha-reply-%'").get(backThread) as { n: number }).n);
  const backSend = await http(c.launched[0]!.door, `/admin-api/threads/${backThread}/messages`, {
    body: { text: "back on A" },
  });
  assert.ok(backSend.status < 300, backSend.text);
  await given("alpha replied after triangular return", () =>
    readDb(a.data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text LIKE 'alpha-reply-%'").get(backThread) as { n: number }).n > alphaBefore), c.logs);
  await idle(a.data, mover.key);

  for (const l of c.launched) await l.stop();
});
