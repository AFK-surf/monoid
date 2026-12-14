// The inbox's chats kept read (Linear-style): `inboxState.kept` projected into `WorkspaceMark.items` as `read: true`
// rows, never counted, listed once beside what the chat is listed for otherwise, left out of a summary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyInboxState, inboxStateOf, mergeInboxState } from "../src/inbox-state.ts";
import { applyInboxPhase2Mark, liveKept, type KeptResolver } from "../src/views/inbox-marks.ts";

const now = 10_000;
const mark = {
  alert: 1,
  unread: 1,
  badge: 2,
  tone: "alert",
  label: "1 个出错 · 1 个有新消息",
  items: [
    { kind: "alert", workspace: "w1", station: "w1/st1", stationName: "Willow", session: "s1", title: "Build", what: "failed", failure: "w1/st1/s1@100", at: 9000 },
    { kind: "done", workspace: "w1", station: "w1/st1", stationName: "Willow", session: "s3", title: "Done", what: "ok", seq: 2, at: 7000 },
  ],
};

// (what marks.ts keptReadItem gives: a listed chat read, by its key)
const rows: Record<string, { title: string; at: number; seq: number }> = {
  s1: { title: "Build", at: 9000, seq: 7 },
  s3: { title: "Done", at: 7000, seq: 2 },
  s4: { title: "Review", at: 8000, seq: 11 },
  s5: { title: "Older", at: 1000, seq: 3 },
};
let asked: string[] = [];
const keptOf: KeptResolver = (key, entry) => {
  asked.push(key);
  const session = key.slice("chat:w1/st1/".length);
  const r = rows[session];
  if (r === undefined) return null;
  return { kind: "done", workspace: "w1", station: "w1/st1", stationName: "Willow", session, title: r.title, what: "", seq: r.seq ?? entry.seq, read: true, dismissKey: key, at: r.at };
};

test("kept chats are listed read, in their place among the unread by time, and counted nowhere", () => {
  const state = inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { "chat:w1/st1/s4": { at: 9500, seq: 11 }, "chat:w1/st1/s5": { at: 9600 }, "chat:w1/st1/gone": { at: 9700 } } });
  asked = [];
  const out = applyInboxPhase2Mark(mark, state, [], {}, now, false, true, keptOf);
  assert.deepEqual(out.items.map((i: any) => [i.session, i.read === true]), [["s1", false], ["s4", true], ["s3", false], ["s5", true]]);
  assert.equal(out.alert, 1);
  assert.equal(out.unread, 1);
  assert.equal(out.badge, 2);
  assert.equal(out.tone, "alert");
  assert.equal(out.label, mark.label);
  assert.equal(out.wait, undefined);
  assert.deepEqual(asked, ["chat:w1/st1/gone", "chat:w1/st1/s4", "chat:w1/st1/s5"], "each kept key read once, in key order");
});

test("a chat kept read but listed for something else (unread again, failed) is listed once, as that", () => {
  const state = inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { "chat:w1/st1/s1": { at: 9500 }, "chat:w1/st1/s3": { at: 9500 } } });
  asked = [];
  const out = applyInboxPhase2Mark(mark, state, [], {}, now, false, true, keptOf);
  assert.deepEqual(out.items.map((i: any) => [i.session, i.read === true]), [["s1", false], ["s3", false]]);
  assert.deepEqual(asked, ["chat:w1/st1/s1", "chat:w1/st1/s3"], "each key read once, to find the chat it is now");
});

test("a kept chat snoozed goes with the snoozed, read; taken out (deleted) it is not listed", () => {
  const state = inboxStateOf({
    v: 1,
    dismissed: {},
    snoozed: { "chat:w1/st1/s4": { until: now + 60_000, at: 9000 } },
    kept: { "chat:w1/st1/s4": { at: 9500 }, "chat:w1/st1/s5": { at: 9600, deleted: true } },
  });
  const out = applyInboxPhase2Mark(mark, state, [], {}, now, false, true, keptOf);
  assert.equal(out.snoozedCount, 1);
  assert.equal(out.snoozedItems[0].read, true);
  assert.equal(out.snoozedItems[0].snoozedUntil, now + 60_000);
  assert.equal(out.items.some((i: any) => i.read === true), false);
  assert.deepEqual(liveKept(state).map(([k]) => k), ["chat:w1/st1/s4"]);
});

test("a summary, or the inbox off, reads nothing kept and goes as it came where nothing else is kept", () => {
  const state = inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { "chat:w1/st1/s4": { at: 9500 } } });
  asked = [];
  const summaryMark = { ...mark, items: [], itemCount: 2, itemTone: "alert", actionCount: 1 };
  assert.equal(applyInboxPhase2Mark(summaryMark, state, [], {}, now, true, true, keptOf), summaryMark);
  assert.equal(applyInboxPhase2Mark(mark, state, [], {}, now, false, false, keptOf), mark);
  assert.deepEqual(asked, []);
  // (nothing kept: the same object, as before)
  assert.equal(applyInboxPhase2Mark(mark, emptyInboxState(), [], {}, now, false, true, keptOf), mark);
});

test("a chat kept under its old station's key and its new one is listed once, by the new, and taken out by either for good", () => {
  // (s9 went from st0 to st1: its old key resolves where it went; the item says the chat it is now)
  const moved: KeptResolver = (key, entry) => {
    const session = key.slice(key.lastIndexOf("/") + 1);
    if (session !== "s9") return null;
    return { kind: "done", workspace: "w1", station: "w1/st1", stationName: "Willow", session, title: "Moved", what: "", seq: entry.seq ?? 1, read: true, dismissKey: "chat:w1/st1/s9", at: 5000 };
  };
  const both = (oldE: object, newE: object) => inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { "chat:w1/st0/s9": oldE, "chat:w1/st1/s9": newE } });
  const listed = (state: ReturnType<typeof both>) => applyInboxPhase2Mark({ ...mark, items: [] }, state, [], {}, now, false, true, moved).items;
  assert.deepEqual(listed(both({ at: 100 }, { at: 200 })).map((i: any) => i.dismissKey), ["chat:w1/st1/s9"]);
  assert.deepEqual(listed(both({ at: 400, seq: 7 }, { at: 300, seq: 2 })).map((i: any) => i.seq), [7], "the latest of its keys");
  // (a tombstone of before is nothing: taking out leaves the keys out, `inbox.keep {remove}`)
  assert.deepEqual(listed(both({ at: 100, deleted: true }, { at: 200 })).map((i: any) => i.dismissKey), ["chat:w1/st1/s9"]);
});

test("two of one time keep their place as one is read: 待处理's own order, by station then chat", () => {
  const rank = (a: string) => (a === "w1/st1" ? 0 : 1);
  const a = { kind: "done", workspace: "w1", station: "w1/st1", stationName: "Willow", session: "a", title: "A", what: "", seq: 1, at: 7000 };
  const b = { ...a, session: "b", title: "B" };
  const state = inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { "chat:w1/st1/a": { at: 9000 } } });
  const resolve: KeptResolver = (key) => (key === "chat:w1/st1/a" ? { ...a, read: true, dismissKey: key } : null);
  const out = applyInboxPhase2Mark({ alert: 0, unread: 1, badge: 1, items: [b] }, state, [], {}, now, false, true, resolve, rank);
  assert.deepEqual(out.items.map((i: any) => i.session), ["a", "b"]);
});

test("the core's carried state: any order of three devices' merges is the same; a clear leaves what another kept; nothing cleared comes back", () => {
  const st = (o: object) => inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, ...o });
  const a = st({ kept: { X: { at: 30, dots: [["A", 1, 30]] } } });
  const b = st({ kept: { X: { at: 20, dots: [["B", 1, 20]] } } });
  const c = st({ keptCtx: { A: 1 } });
  const m = (x: ReturnType<typeof st>, y: ReturnType<typeof st>) => mergeInboxState(x, y, 0);
  const all = [m(m(a, b), c), m(m(b, a), c), m(m(a, c), b), m(m(c, a), b), m(m(b, c), a), m(m(c, b), a), m(a, m(b, c))].map((x) => JSON.stringify(x));
  assert.equal(new Set(all).size, 1);
  assert.equal(all[0], '{"v":1,"dismissed":{},"snoozed":{},"kept":{"X":{"at":20,"dots":[["B",1,20]]}},"keptCtx":{"A":1,"B":1}}');
  const cleared = st({ keptCtx: { devA: 1 } });
  const other = st({ kept: { A: { at: 10, dots: [["devA", 1, 10]] }, B: { at: 20, dots: [["devB", 1, 20]] } } });
  assert.deepEqual(Object.keys(mergeInboxState(cleared, other, 0).kept ?? {}), ["B"]);
  const old: Record<string, { at: number; dots: [string, number, number][] }> = {};
  for (let i = 1; i <= 256; i++) old[`s${i}`] = { at: 1000 + i, dots: [["d", i, 1000 + i]] };
  const kept: Record<string, unknown> = { ...old, s257: { at: 5000, dots: [["d", 257, 5000]] } };
  delete kept["s256"];
  const merged = mergeInboxState(st({ kept, keptCtx: { d: 257 } }), st({ kept: old }), 0);
  assert.equal(Object.keys(merged.kept ?? {}).length, 256);
  assert.equal(merged.kept?.s256, undefined);
});
