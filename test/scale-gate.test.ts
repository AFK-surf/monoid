// The scale gate's judging (scripts/scale-gate.ts) on counts made up to be each way a journey can come to grow with the
// data: what must fail it does, by the measure that says so, and what grows as its output does passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Run, type Sums, dropOneFails, held, judge, keyOf, likely } from "../scripts/scale-gate.ts";

const s = (calls: number, steps: number, more: Partial<{ fullscan: number; sorts: number; autoindex: number; max: number }> = {}): Sums =>
  [calls, steps, more.fullscan ?? 0, more.sorts ?? 0, more.autoindex ?? 0, more.max ?? Math.ceil(steps / Math.max(1, calls))];
const run = (sql: Record<string, Sums>, out = 1000): Run => ({ sql, out });
const kinds = (r: ReturnType<typeof judge>) => r.map((v) => `${v.fp ?? "*"}:${v.kind}`).sort();

test("the same counts at both sizes pass", () => {
  const a = run({ q: s(3, 900), r: s(1, 40) });
  assert.deepEqual(judge("j", "chats", a, a), []);
});

test("a statement whose steps a run grow with the data, its output the same, fails on its steps", () => {
  const r = judge("chats", "chats", run({ count: s(5, 5 * 2107) }), run({ count: s(5, 5 * 6270) }));
  assert.deepEqual(kinds(r), ["count:steps", "count:stepsMax"]);
  assert.match(likely(r[0]!), /range read grows/);
});

test("an N+1 (as many steps a run, run once a row more) fails on its calls", () => {
  const r = judge("list", "stations", run({ one: s(5, 5 * 13) }), run({ one: s(15, 15 * 13) }));
  assert.deepEqual(kinds(r), ["one:calls"]);
  assert.match(likely(r[0]!), /N\+1/);
});

test("a table read whole or an automatic index fails wherever it is, its output grown or not", () => {
  const scan = run({ q: s(1, 50_000, { fullscan: 49_000 }), idx: s(1, 900, { autoindex: 1 }) }, 3000);
  const r = judge("search", "messages", run({ q: s(1, 20_000, { fullscan: 19_000 }), idx: s(1, 300, { autoindex: 1 }) }), scan);
  assert.ok(kinds(r).includes("q:fullscan") && kinds(r).includes("idx:autoindex"));
});

test("a statement run only at the larger size, its output the same, fails", () => {
  assert.deepEqual(kinds(judge("card", "stations", run({ a: s(1, 10) }), run({ a: s(1, 10), b: s(1, 1655) }))), ["b:new"]);
});

test("a list read whole once again after a change (as many runs, steps with the window) fails what the journey runs, the change's output the same", () => {
  // (a message sent: what is written and told the same, the window of chats read again three times as wide)
  const r = judge("a message, propagated", "chats", run({ window: s(3, 3 * 39_170), write: s(4, 400) }, 2100), run({ window: s(3, 3 * 117_510), write: s(4, 400) }, 2100));
  assert.deepEqual(kinds(r), ["window:steps", "window:stepsMax"]);
});

test("a journey whose output grows is held to each unit of it: as much for each passes, more for each fails", () => {
  const small = run({ rows: s(1, 1000), names: s(10, 200) }, 1000);
  assert.deepEqual(judge("list whole", "chats", small, run({ rows: s(1, 3000), names: s(30, 600) }, 3000)), [], "three times the rows for three times the output");
  const worse = judge("list whole", "chats", small, run({ rows: s(1, 9000), names: s(30, 600) }, 3000));
  assert.ok(kinds(worse).includes("*:perOutSteps") && kinds(worse).includes("rows:stepsPerG"), kinds(worse).join(", "));
  assert.equal(judge("list whole", "chats", small, run({ rows: s(1, 3000), names: s(90, 1800) }, 3000)).some((v) => v.kind === "perOutCalls"), true);
});

test("a failure says the journey's steps at the larger size and the statement's share of them", () => {
  const [v] = judge("j", "chats", run({ a: s(1, 100), b: s(1, 1000) }), run({ a: s(1, 300), b: s(1, 1000) }));
  assert.equal(v!.journeySteps, 1300);
  assert.equal(Math.round(v!.share! * 100), 23);
});

test("held: one in no table fails, one within its entry passes, one over it fails, an entry no longer over and a why of nothing fail", () => {
  const found = judge("chats", "chats", run({ count: s(5, 5 * 2107) }), run({ count: s(5, 5 * 6270) }));
  const measured = new Set(["chats", "gone"]);
  const keys = found.map(keyOf);
  const within = Object.fromEntries(keys.map((k) => [k, 7000]));
  const why = { count: "the chat list's counts, read over every chat" };
  assert.equal(held(found, {}, {}, measured, () => undefined).length, 2, "in no table");
  assert.deepEqual(held(found, { KNOWN: within }, why, measured, () => undefined), []);
  assert.equal(held(found, { KNOWN: Object.fromEntries(keys.map((k) => [k, 6000])) }, why, measured, () => undefined).length, 2, "over its entry");
  assert.match(held([], { KNOWN: within }, why, measured, () => undefined).join("\n"), /no longer over/);
  assert.match(held(found, { KNOWN: within }, {}, measured, () => undefined).join("\n"), /no why of count/);
  assert.match(held(found, { KNOWN: within }, { ...why, other: "x" }, measured, () => undefined).join("\n"), /no table names/);
  assert.match(held([], { KNOWN: { "nowhere | chats | x | steps": 1 } }, { x: "y" }, measured, () => undefined).join("\n"), /measured nowhere/);
});

test("dropOneFails: a table less its first entry fails on that entry's violation; a table naming nothing found does not prove it", () => {
  const found = judge("chats", "chats", run({ count: s(5, 5 * 2107) }), run({ count: s(5, 5 * 6270) }));
  const measured = new Set(["chats"]);
  const why = { count: "the chat list's counts" };
  const known = Object.fromEntries(found.map((v) => [keyOf(v), 7000]));
  assert.equal(dropOneFails(found, { KNOWN: known, GROWS: {} }, why, measured), true);
  assert.equal(dropOneFails(found, { KNOWN: { "chats | chats | other | steps": 1, ...known } }, { ...why, other: "x" }, measured), false);
});
