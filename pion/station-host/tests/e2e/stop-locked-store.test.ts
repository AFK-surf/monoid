// A station stopped while another process holds its store throughout stops in its time whatever the number of turns,
// over before the stop, over during it or still under way, and the next one ends each of them as it ended
// and gives no agent its message twice.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { createHandoverLiveHarness, given, http, idle, linesOf, readDb, skip } from "./chat-handover-live-harness.ts";

const h = createHandoverLiveHarness();
after(() => h.cleanup());

// `over` turns met the lock before the stop, `later` ones end while it stops, `running` ones after it.
for (const [over, later, running] of (process.env.STOP_TURNS ?? "4,0,0;2,2,2").split(";").map((s) => s.split(",").map(Number)) as [number, number, number][]) {
  test(`a store locked throughout the stop: ${over} turns over, ${later} over meanwhile, ${running} running`, { skip, timeout: 170_000 }, async (t) => {
    const c = await h.startCluster(["alpha"]);
    const { data, app } = c.dirs[0]!;
    const turns = over + later + running;
    const chats = [];
    for (let i = 0; i < turns; i++) chats.push(await c.chatOn(0, `chat ${i} init`));
    const holds = ["hold", "hold-later", "hold-last"].map((f) => join(c.out, f));
    for (const f of holds) writeFileSync(f, "");
    const prompts = () => linesOf(join(c.out, "prompts.log"));
    // The station's note that an agent has its message, made as the message is written to it, is refused from here on:
    // whether the lock came before it would be chance.
    const db = new DatabaseSync(join(data, "stillfail.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("CREATE TRIGGER not_noted BEFORE UPDATE OF delivered_at ON deliveries WHEN NEW.delivered_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'refused for the test'); END");
    for (const [i, chat] of chats.entries()) {
      const text = `${i < over ? "hold-this-turn" : i < over + later ? "hold-this-later-turn" : "hold-this-last-turn"} fails-and-goes number-${i}-`;
      const r = await http(c.launched[0]!.door, `/admin-api/threads/${chat.thread}/messages`, { body: { text } });
      assert.ok(r.status < 300, r.text);
      await given(`turn ${i} under way`, () => prompts().some((l) => l.includes(`number-${i}-`)), c.logs);
    }
    const { child, door } = c.launched[0]!;
    // (refused by the trigger until the lock is taken, by the lock from then on; the trigger goes as the lock does)
    db.exec("BEGIN IMMEDIATE; DROP TRIGGER not_noted");
    const open = db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE delivered_at IS NULL").get() as { n: number };
    assert.equal(open.n, turns, "every message is with its agent, and none is noted so");
    rmSync(holds[0]!);
    const began = performance.now();
    const stopped = c.launched[0]!.stop().catch(() => undefined);
    rmSync(holds[1]!);
    await stopped;
    const took = Math.round(performance.now() - began);
    db.exec("COMMIT");
    db.close();
    t.diagnostic(`stopped in ${took} ms, exit ${child.exitCode}`);
    // (what the lock may hold up and what a stop takes without it, well under the 20 s it is ended at)
    assert.ok(took < 14_000, `stopped in ${took} ms\n${c.logs()}`);
    // (past its time it ends itself with 1, and the next one takes what it was writing for cut off)
    assert.equal(child.exitCode, 0, `stopped in its time: ${took} ms\n${c.logs()}`);
    rmSync(holds[2]!);
    c.launched[0] = await h.launch(data, app, { PATH: c.path, FAKE_OUT: c.out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: c.peers[0]!.ips[0]! }, door);
    // (a message the next one took for not given would have begun its second turn by the time nothing waits)
    await given("no message waits", () => readDb(data, (d) => d.prepare("SELECT 1 FROM deliveries WHERE delivered_at IS NULL").get() === undefined), () => c.logs());
    for (const chat of chats) await idle(data, chat.key);
    const ends = readDb(data, (d) => d.prepare("SELECT outcome, detail, COUNT(*) AS n FROM turns WHERE outcome<>'completed' GROUP BY outcome, detail").all());
    assert.deepEqual(ends.map((r) => ({ ...r })), [{ outcome: "failed", detail: "model: refused for the test", n: turns }]);
    for (const i of chats.keys()) assert.equal(prompts().filter((l) => l.includes(`number-${i}-`)).length, 1, `message ${i} given once`);
    await c.launched[0]!.stop();
  });
}
