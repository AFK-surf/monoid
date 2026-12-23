// What a push keeps of a notice's code (`forPush`, src/ops/notice-code.ts): the one rule the Pion station's `notice_for_push`
// (pion/station/packages/readops_chats/src/notices.pion) is held to by the same vectors (notice-for-push-golden.json),
// whose `output` is the exact bytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { forPush } from "../src/ops/notice-code.ts";

type Golden = { version: number; cases: { name: string; input: unknown; output: string | null }[]; rawCases: { name: string; raw: string; output: string | null }[] };
const golden: Golden = JSON.parse(readFileSync(fileURLToPath(new URL("./notice-for-push-golden.json", import.meta.url)), "utf8"));

test("forPush gives the bytes of every golden vector", () => {
  assert.equal(golden.version, 1);
  assert.ok(golden.cases.length >= 40);
  for (const c of golden.cases) {
    const out = forPush(c.input);
    assert.equal(out === undefined ? null : JSON.stringify(out), c.output, c.name);
  }
});

test("forPush gives the bytes of every golden raw JSON text, as parsed", () => {
  assert.ok(golden.rawCases.length >= 15);
  for (const c of golden.rawCases) {
    const out = forPush(JSON.parse(c.raw));
    assert.equal(out === undefined ? null : JSON.stringify(out), c.output, c.name);
  }
});

test("forPush cuts to the push's bounds, drops what a push does not carry and never gives a null", () => {
  const why = (v: unknown) => ({ key: "station.notice.failedWhy", args: { why: v } });
  assert.deepEqual(forPush({ ...why("x"), failed: true }), why("x"));
  assert.equal(forPush({ ...why("x"), restAt: 4 }), undefined, "a code with a quoted tail is void whole");
  assert.deepEqual(forPush(why("s".repeat(280))), why("s".repeat(280)));
  assert.deepEqual(forPush(why("s".repeat(281))), why("s".repeat(279) + "…"));
  // (a surrogate pair is never cut: 278 units, the pair, then more)
  assert.deepEqual(forPush(why("a".repeat(278) + "😀tail")), why("a".repeat(278) + "…"));
  assert.equal((forPush(why({ list: Array.from({ length: 25 }, () => "a") })) as any).args.why.list.length, 20);
  assert.equal(forPush(why("s".repeat(4001))), undefined, "over what a code may hold");
  assert.equal(forPush({ key: "station.notice.failedWhy", args: {} }), undefined, "empty args");
  assert.notEqual(forPush({ key: "station.refused.readOnly" }), undefined, "the catalog is the cloud's to check, not the push's");
  for (const bad of [null, undefined, "x", 3, [], { key: 1 }, { args: { a: "b" } }]) assert.equal(forPush(bad), undefined);
});
