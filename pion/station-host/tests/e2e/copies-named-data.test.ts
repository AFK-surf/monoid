// Two stations whose data directories are named through links (a person's data directory on another disk): a chat and
// a file sent in it on the one are kept by the other all the same, read and written where each really is. Beside
// fault-replica-retire.test.ts, on its harness.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setupRetireHarness, skip, given, readJson, pair, chat, attach } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a station's chat and its file kept by the other where both stations' data directories are named through links", { skip, timeout: 120_000 }, async () => {
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-named-test" }, models: ["claude-opus-5-5"] }];
  const config = { language: "en", updateChannel: "beta", profiles, maxNudges: 0 };
  const { a, b, stations, store } = await pair(["alpha", "beta"], [config, config], [{}, {}], [true, true]);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  const one = await chat(alpha.door, store(a.data), "cc", "a chat on a station named through a link", both);
  const bytes = Buffer.from("a file of a station named through a link\n");
  const hash = await attach(alpha.door, one.thread, "named.txt", bytes, "its file");
  const kept = join(b.data, "replicas", "w1", a.id);
  const head = await given("alpha's copy kept on beta, with the chat and its file", () => {
    if (!existsSync(kept)) return null;
    for (const gen of readdirSync(kept)) {
      const h = readJson(join(kept, gen, "head.json"));
      if (h !== null && h.chats === 1 && hash in (h.files ?? {}) && existsSync(join(kept, "files", hash))) return h;
    }
    return null;
  }, both, 60_000);
  assert.equal(head.origin, a.id);
  assert.deepEqual(readFileSync(join(kept, "files", hash)), bytes);
  await Promise.all([alpha.stop(), beta.stop()]);
});
