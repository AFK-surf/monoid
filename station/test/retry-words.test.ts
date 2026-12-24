// What an agent is told as a person presses 重试 on a failed turn: never the message again, whatever became of it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GO_ON_AFTER_FAILED } from "../src/agents/instructions.ts";
import type { TurnOutcome } from "../src/agents/runtime.ts";
import { Rig, message, settle } from "./hub-fakes.ts";

const TASK = "publish the one release";
const model: TurnOutcome = { kind: "failed", reason: "model", message: "Internal server error" };

/// How far the turn got before it failed, and what in the words is there for it.
const cases: { name: string; got: string[]; end: TurnOutcome; says: RegExp }[] = [
  { name: "the message never reached the agent", got: [], end: { kind: "failed", reason: "other", message: "Codex did not answer turn/start", unanswered: true }, says: /what people last said may never have reached you, so if it is not in front of you, read the chat first/ },
  { name: "the work was half done", got: ["built it, publishing next"], end: model, says: /Check where you were, then continue the work/ },
  { name: "the work was done already", got: ["built it", "published it"], end: model, says: /do not repeat completed actions/ },
];

for (const { name, got, end, says } of cases)
  test(`retry: ${name}`, async () => {
    const r = new Rig();
    try {
      const m = message({ text: TASK });
      await r.accept(m, "gpt");
      await settle();
      const agent = r.codex.last();
      for (const text of got) agent.says(text);
      agent.end(end);
      await r.quiet();
      const prompts = () => r.codex.sessions.flatMap((s) => s.prompts);
      assert.equal(prompts().length, 1, "nothing goes on by itself");
      const turn = r.store.lastTurn(agent.options.route)!;
      assert.ok(turn.about, "its notice is the one to press on");
      await r.hub.retryFailed(agent.options.route, turn.about.thread, turn.about.seq);
      await r.quiet();
      assert.equal(prompts().length, 2);
      assert.ok(prompts()[1]!.includes(GO_ON_AFTER_FAILED), prompts()[1]);
      assert.ok(!prompts()[1]!.includes(TASK), "the message is not given again");
      assert.match(GO_ON_AFTER_FAILED, says);
    } finally {
      await r.close();
    }
  });

test("retry: the Pion station says the same words", () => {
  const source = readFileSync(new URL("../../pion/station-main/packages/station_drivers/src/instructions.pion", import.meta.url), "utf8");
  const said = /^pub let GO_ON_AFTER_FAILED : String = (".*")$/m.exec(source);
  assert.ok(said);
  assert.equal(JSON.parse(said[1]!), GO_ON_AFTER_FAILED);
});
