// A copy handed over is let go only where the keeper it went to holds as much (places.ts `holdsAll`): a head further on
// of another run (a station rolled back, its old run's head handed to one keeper and its new run's to another) holds
// none of this one's, so the copy here stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Head, VERSION } from "../src/replica/format.ts";
import { type Held, holdsAll } from "../src/replica/places.ts";
import { HOME } from "./replica-fakes.ts";

const gen = "1-00000001";
const batch = (n: number) => `0000000001-${String(n).padStart(10, "0")}-aaaaaaaa.ndjson.zst`;
const head = (to: number, run: string): Head => ({
  v: VERSION, origin: "a".repeat(64), workspace: HOME, gen, name: "laptop", dataDir: "/tmp/a", made: to, to,
  batches: [batch(1)], files: {}, chats: 1, messages: 1, bytes: 1, runs: [{ run, from: 1 }],
});
const held = (h: Head): Held => ({ gens: [{ gen, head: h, batches: [...h.batches] }], files: [] });

test("a head further on holds as much only where it goes on from this one's run", () => {
  const mine = held(head(11, "bbbbbbbb"));
  assert.equal(holdsAll(mine, held(head(12, "bbbbbbbb"))), true, "the same run further on");
  assert.equal(holdsAll(mine, held(head(12, "aaaaaaaa"))), false, "another run further on keeps the copy here");
});
