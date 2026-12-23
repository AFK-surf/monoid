// A job's runs through the sessions program as the station runs them (actor_store.pion's `bindJobRuns`, `endTurn`):
// the run a notify opened is told with its notice, bound to the turn the notice is handed to, and settled as that turn
// ends; the agent never reads what carried it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionKey } from "../src/sessions/hub.ts";
import { Rig, message, settle } from "./hub-fakes.ts";

test("a job's notice wakes a turn that takes its run, and that turn's end says what came of it", async () => {
  const r = new Rig();
  try {
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "盯 CI" });
    r.claude.last().complete();
    await settle();
    r.store.insertJob({
      id: "job_w", sessionKey: key, name: "盯 CI", command: "sleep 600", cwd: "/", port: null, token: "tw", state: "running",
      pgid: null, exitCode: null, startedAt: Date.now(), endedAt: null, restarts: 0, log: "/dev/null", watch: true,
    });
    const run = r.store.addJobNotice("job_w", "CI green");
    r.hub.notify(key, 'Job "盯 CI" (job_w) says: CI green', run);
    await settle();
    const session = r.claude.last();
    const told = session.prompts[session.prompts.length - 1]!;
    assert.ok(told.includes("CI green") && !told.includes("\u001e") && !told.includes(run), told);
    const latest = (r.store.db.prepare("SELECT id FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(key) as { id: string }).id;
    const row = () => r.store.db.prepare("SELECT turn_id, outcome FROM job_runs WHERE id = ?").get(run) as { turn_id: string | null; outcome: string };
    assert.equal(row().turn_id, latest, "bound to the turn it woke");
    assert.equal(row().outcome, "running");
    await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "盯 CI" });
    session.complete();
    await settle();
    assert.equal(row().outcome, "noop", "went back to waiting saying nothing");
  } finally {
    await r.close();
  }
});
