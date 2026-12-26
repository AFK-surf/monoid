// Per-person inbox triage state (api/routes/inbox-state.ts): LWW merge, GC, 400/413/403, isolation, and inboxState events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/store.ts";
import { routes } from "../src/api/routes/inbox-state.ts";
import { INBOX_STATE_BODY_MOST, INBOX_STATE_ENTRIES_MOST, INBOX_STATE_JSON_MOST, canonicalInboxState, emptyInboxState, inboxStateOf, mergeInboxState } from "../../shared/inbox-state.ts";
import type { InboxKept, InboxState } from "../../shared/inbox-state.ts";

const INBOX_LONG_KEPT = 195;
const INBOX_LONG_BYTES = 59876;

const ME = { workspace: "w1", sub: "u1", email: "lin@example.com", role: "member", name: "Lin", home: true, device: "d1" };
const OTHER = { ...ME, sub: "u2", email: "kai@example.com", name: "Kai" };
const NO_SUB = { ...ME, sub: "" };

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "inbox-state-"));
  const s = Store.open(join(dir, "stillfail.db"));
  return { s, done: () => { s.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("inbox-state: pure LWW merge, expired snooze GC, and 256-entry cap", () => {
  const a = inboxStateOf({
    v: 1,
    dismissed: { "fail:st/1@100": { at: 100 }, "trouble:st@50": { at: 50 } },
    snoozed: { "chat:st/1": { until: 5000, at: 100, wakeSeq: 3 }, "chat:st/old": { until: 1000, at: 80 } },
  });
  const b = inboxStateOf({
    v: 1,
    dismissed: { "fail:st/1@100": { at: 200, deleted: true }, "trouble:st@50": { at: 40, deleted: true } },
    snoozed: { "chat:st/1": { until: 9000, at: 200, wakeSeq: 4 } },
  });
  const merged = mergeInboxState(a, b, 2000);
  assert.deepEqual(merged.dismissed["fail:st/1@100"], { at: 200, deleted: true });
  assert.deepEqual(merged.dismissed["trouble:st@50"], { at: 50 });
  assert.deepEqual(merged.snoozed["chat:st/1"], { until: 9000, at: 200, wakeSeq: 4 });
  assert.equal(merged.snoozed["chat:st/old"], undefined, "expired snooze GC'd");

  // Cap at 256 entries, evicting tombstones first then oldest active entries.
  const big = emptyInboxState();
  for (let i = 0; i < 200; i++) big.dismissed[`d:${i}`] = { at: 1000 + i };
  for (let i = 0; i < 100; i++) big.dismissed[`t:${i}`] = { at: 500 + i, deleted: true };
  const trimmed = mergeInboxState(big, emptyInboxState(), 2000);
  assert.equal(Object.keys(trimmed.dismissed).length + Object.keys(trimmed.snoozed).length, INBOX_STATE_ENTRIES_MOST);
  assert.equal(trimmed.dismissed["d:0"]?.at, 1000, "active entries preserved while tombstones evicted");
  assert.equal(trimmed.dismissed["t:0"], undefined, "oldest tombstone evicted");
});

test("inbox-state route: GET/PUT LWW, 403/400/413, member isolation, and inboxState event", async () => {
  const { s, done } = makeStore();
  try {
    const told: Array<[string, string]> = [];
    let now = 1000;
    const at = routes({ kept: s, told: (ws, sub) => told.push([ws, sub]), now: () => now });
    const ask = async (method: "GET" | "PUT", who: typeof ME, raw?: string | object) => {
      const body = raw === undefined ? Buffer.alloc(0) : Buffer.from(typeof raw === "string" ? raw : JSON.stringify(raw));
      const a = await at.find((x) => x.method === method)!.handle({ method, path: "/inbox-state", query: [], headers: {}, body, viewer: who } as never, [] as never);
      return { status: a.status, body: JSON.parse(a.body.toString("utf8")) };
    };

    assert.equal((await ask("GET", NO_SUB)).status, 403);
    assert.equal((await ask("PUT", NO_SUB, { state: emptyInboxState() })).status, 403);
    assert.deepEqual(await ask("GET", ME), { status: 200, body: { state: null } });

    // 400 invalid JSON / invalid shape, 413 oversized
    assert.equal((await ask("PUT", ME, "{")).status, 400);
    assert.equal((await ask("PUT", ME, { state: { v: 2, dismissed: {}, snoozed: {} } })).status, 400);
    assert.equal((await ask("PUT", ME, "x".repeat(INBOX_STATE_BODY_MOST + 1))).status, 413);

    // PUT merges and notifies once; identical PUT does not re-notify
    const p1 = await ask("PUT", ME, {
      state: { v: 1, dismissed: { "connect:st/1@a": { at: 100 } }, snoozed: { "chat:st/1": { until: 5000, at: 100 } } },
    });
    assert.equal(p1.status, 200);
    assert.deepEqual(told, [["w1", "u1"]]);

    const p1Again = await ask("PUT", ME, {
      state: { v: 1, dismissed: { "connect:st/1@a": { at: 100 } }, snoozed: { "chat:st/1": { until: 5000, at: 100 } } },
    });
    assert.equal(p1Again.status, 200);
    assert.equal(told.length, 1, "no duplicate event when unchanged");

    // Member isolation
    assert.deepEqual(await ask("GET", OTHER), { status: 200, body: { state: null } });

    // LWW merge from second device
    const p2 = await ask("PUT", ME, {
      state: { v: 1, dismissed: { "connect:st/1@a": { at: 200, deleted: true } }, snoozed: {} },
    });
    assert.equal(p2.status, 200);
    assert.deepEqual(p2.body.state.dismissed["connect:st/1@a"], { at: 200, deleted: true });
    assert.deepEqual(p2.body.state.snoozed["chat:st/1"], { until: 5000, at: 100 });
    assert.equal(told.length, 2);
  } finally {
    done();
  }
});

test("inbox-state: a chat newly dismissed or snoozed is put aside once, for its notifications to go from the person's phones", async () => {
  const { newlyAside } = await import("../src/api/routes/inbox-state.ts");
  const was = inboxStateOf({ v: 1, dismissed: { "chat:w1/st/old": { at: 1 } }, snoozed: { "chat:w1/st/later": { until: 9000, at: 1 } } });
  const merged = inboxStateOf({
    v: 1,
    dismissed: { "chat:w1/st/old": { at: 1 }, "chat:w1/st/chat:c-1/x": { at: 2 }, "chat:w1/st/thread:4": { at: 2 }, "fail:w1/st/1@1": { at: 2 }, "chat:w1/st/undone": { at: 2, deleted: true }, "chat:w2/st/other": { at: 2 }, "chat:w1/st2/elsewhere": { at: 2 } },
    snoozed: { "chat:w1/st/later": { until: 9000, at: 1 }, "chat:w1/st/z": { until: 9000, at: 2 }, "chat:w1/st/woke": { until: 0, at: 2 } },
  });
  assert.deepEqual(newlyAside("w1", "st", was, merged, 5000).sort(), ["chat:c-1/x", "z"], "a session's own slashes kept; another workspace's or station's none");
  assert.deepEqual(newlyAside("w1", "st", null, merged, 5000).sort(), ["chat:c-1/x", "later", "old", "z"]);
  assert.deepEqual(newlyAside("w1", "st2", null, merged, 5000), ["elsewhere"], "station st2's own alone");
  assert.deepEqual(newlyAside("w1", null, null, merged, 5000), [], "this station's id unknown: none");
});

test("inbox-state: chats kept read parse with their dots and context, and a state without them keeps its bytes", () => {
  const plain = { v: 1, dismissed: { "fail:st/1@100": { at: 100 } }, snoozed: {} };
  assert.equal(JSON.stringify(inboxStateOf(plain)), JSON.stringify(plain));
  assert.equal(JSON.stringify(inboxStateOf({ ...plain, kept: {}, keptCtx: {} })), JSON.stringify(plain));
  // (`at` and `seq` made of the dots, the dots sorted and one of each; the context covers them; a tombstone is nothing)
  const s = inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { a: { at: 1, dots: [["devB", 1, 7], ["devA", 3, 5, 4], ["devA", 3, 6]] }, b: { at: 2, deleted: true } } });
  assert.equal(JSON.stringify(s), '{"v":1,"dismissed":{},"snoozed":{},"kept":{"a":{"at":7,"seq":4,"dots":[["devA",3,6,4],["devB",1,7]]}},"keptCtx":{"devA":3,"devB":1}}');
  for (const bad of [{ kept: { k: { at: 1, dots: [["", 1, 1]] } } }, { kept: { k: { at: 1, dots: [["a", 0, 1]] } } }, { kept: { k: { at: 1, dots: [] } } }, { kept: { k: { at: 1, dots: [["a", 1]] } } }, { keptCtx: [] }, { keptCtx: { a: 0 } }, { keptCtx: { ["x".repeat(65)]: 1 } }]) {
    assert.throws(() => inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, ...bad }), /inboxState: (kept|invalid keptCtx)/);
  }
});

/// The kept chats of a state as one line: its keys and its context.
const keptOf = (st: { kept?: Record<string, unknown>; keptCtx?: Record<string, number> }) => `${Object.keys(st.kept ?? {}).join(",")}|${JSON.stringify(st.keptCtx ?? {})}`;
const dotted = (n: number, from: number, actor: string) => {
  const kept: Record<string, { at: number; dots: [string, number, number][] }> = {};
  for (let i = 0; i < n; i++) kept[`s${from + i}`] = { at: 1000 + from + i, dots: [[actor, from + i, 1000 + from + i]] };
  return kept;
};
const st = (o: object) => inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, ...o });

test("inbox-state ORSWOT: any order of merging three devices' states comes to the same bytes, a chat kept by two kept while one keeping stands", () => {
  // (A kept X at 30, B kept X at 20, A then took X out: B's keeping of X stands, at its time)
  const a = st({ kept: { X: { at: 30, dots: [["A", 1, 30]] } } });
  const b = st({ kept: { X: { at: 20, dots: [["B", 1, 20]] } } });
  const c = st({ keptCtx: { A: 1 } });
  const m = (x: ReturnType<typeof st>, y: ReturnType<typeof st>) => mergeInboxState(x, y, 0);
  const want = '{"v":1,"dismissed":{},"snoozed":{},"kept":{"X":{"at":20,"dots":[["B",1,20]]}},"keptCtx":{"A":1,"B":1}}';
  for (const got of [m(m(a, b), c), m(m(b, a), c), m(m(a, c), b), m(m(c, a), b), m(m(b, c), a), m(m(c, b), a), m(a, m(b, c))]) {
    assert.equal(JSON.stringify(got), want);
  }
});

test("inbox-state ORSWOT: a chat cleared on one device leaves one kept meanwhile on another, whatever the clocks", () => {
  const a = st({ keptCtx: { devA: 1 } });
  const b = st({ kept: { A: { at: 10, dots: [["devA", 1, 10]] }, B: { at: 20, dots: [["devB", 1, 20]] } } });
  assert.equal(keptOf(mergeInboxState(a, b, 0)), 'B|{"devA":1,"devB":1}');
  assert.equal(keptOf(mergeInboxState(b, a, 0)), 'B|{"devA":1,"devB":1}', "either way round");
});

test("inbox-state ORSWOT: 256 cleared, one kept since, an older copy of the 256 brings none back", () => {
  const now = st({ kept: { fresh: { at: 9999, dots: [["d", 257, 9999]] } }, keptCtx: { d: 257 } });
  const old = st({ kept: dotted(256, 1, "d") });
  assert.equal(keptOf(mergeInboxState(now, old, 0)), 'fresh|{"d":257}');
});

test("inbox-state ORSWOT: at the cap, one taken out and another kept never brings the first back", () => {
  const old = st({ kept: dotted(256, 1, "d") });
  const now = st({ kept: { ...dotted(255, 1, "d"), s257: { at: 5000, dots: [["d", 257, 5000]] } }, keptCtx: { d: 257 } });
  const merged = mergeInboxState(now, old, 0);
  assert.equal(Object.keys(merged.kept ?? {}).length, 256);
  assert.equal(merged.kept?.["s256"], undefined, "the one taken out stays out");
  assert.ok(merged.kept?.["s257"] !== undefined && merged.kept?.["s1"] !== undefined);
});

test("inbox-state ORSWOT: 64 actors seen and one more merged still read back, the one keeping a chat among them", () => {
  const ctx: Record<string, number> = {};
  for (let i = 0; i < 64; i++) ctx[`old${String(i).padStart(2, "0")}`] = i + 1;
  const merged = mergeInboxState(st({ keptCtx: ctx }), st({ kept: { X: { at: 5, dots: [["new", 1, 5]] } } }), 0);
  const again = inboxStateOf(JSON.parse(JSON.stringify(merged)));
  assert.equal(Object.keys(again.keptCtx ?? {}).length, 64);
  assert.equal(again.keptCtx?.["new"], 1);
  assert.equal(again.keptCtx?.["old00"], undefined, "the least counted let go of");
  assert.ok(again.kept?.["X"] !== undefined);
});

// Three devices offline each keep the same 256 chats of long keys: merged, every chat carries three dots, more than a
// station takes in one body. The state is held under INBOX_STATE_JSON_MOST, so each PUT, and one after, is taken.
function longKept(actor: string, shift: number): InboxState {
  const kept: Record<string, InboxKept> = {};
  for (let k = 0; k < 256; k++) {
    const at = 1791277200000 + k * 10 + shift;
    kept[`chat:01ABCDEFGHJKMNPQRSTVWXYZ01/${"ab".repeat(32)}/c-${k.toString(16).padStart(32, "0")}`] = { at, seq: 1234, dots: [[actor, k + 1, at, 1234]] };
  }
  return { v: 1, dismissed: {}, snoozed: {}, kept, keptCtx: { [actor]: 256 } };
}

test("inbox-state route: three devices' 256 long keys kept merge under the body a station takes, and a PUT after is taken too", async () => {
  const { s, done } = makeStore();
  try {
    const at = routes({ kept: s, told: () => {}, now: () => 1000 });
    const put = async (state: InboxState) => {
      const body = Buffer.from(JSON.stringify({ state }));
      assert.ok(body.length <= INBOX_STATE_BODY_MOST, `a body of ${body.length} bytes`);
      const a = await at.find((x) => x.method === "PUT")!.handle({ method: "PUT", path: "/inbox-state", query: [], headers: {}, body, viewer: ME } as never, [] as never);
      return { status: a.status, state: (JSON.parse(a.body.toString("utf8")) as { state: InboxState }).state };
    };
    const devices = [longKept("a1a1a1a1a1a1a1a1", 1), longKept("b2b2b2b2b2b2b2b2", 2), longKept("c3c3c3c3c3c3c3c3", 3)];
    let last: InboxState | null = null;
    for (const d of devices) {
      const r = await put(d);
      assert.equal(r.status, 200);
      last = r.state;
    }
    const text = canonicalInboxState(last!);
    assert.ok(Buffer.byteLength(text, "utf8") <= INBOX_STATE_JSON_MOST, `${Buffer.byteLength(text, "utf8")} bytes`);
    const n = Object.keys(last!.kept ?? {}).length;
    assert.equal(n, INBOX_LONG_KEPT, "the oldest let go of first, the fewest that bring it under");
    assert.equal(Buffer.byteLength(text, "utf8"), INBOX_LONG_BYTES);
    // (the bytes the Pion station answers, and the Pion core keeps: inbox_state_test.pion, cc_inbox_state_test.pion)
    assert.equal(createHash("sha256").update(JSON.stringify(last)).digest("hex"), "c2c6cb265b4f3cf8d2625d67beee1512b97e47370267482ba0ed9a0714de367e");
    assert.equal(createHash("sha256").update(text).digest("hex"), "11b987081f66b9c5cde86050ccd9ef534fd0d072c836a7068a599a098648f909");
    // (the same whatever order the devices came in)
    assert.equal(canonicalInboxState(mergeInboxState(mergeInboxState(devices[2]!, devices[0]!, 0), devices[1]!, 0)), text);
    // (a device merges it, takes one out and puts again: taken)
    const mine = mergeInboxState(devices[0]!, last!, 0);
    const gone = Object.keys(mine.kept!).sort().at(-1)!;
    const { [gone]: _, ...rest } = mine.kept!;
    const again = await put({ ...mine, kept: rest });
    assert.equal(again.status, 200);
    assert.equal(again.state.kept?.[gone], undefined);
  } finally {
    done();
  }
});

test("inbox-state ORSWOT: kept.assignedDots round-trips, is associative across 3-way merges, survives old-station echo, and omits when empty", () => {
  const plain = inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { A: { at: 10, dots: [["d1", 1, 10]] } } });
  assert.equal(plain.kept?.["A"]?.assignedDots, undefined);
  assert.ok(!canonicalInboxState(plain).includes("assignedDots"), "omitted when empty");

  const asgn = inboxStateOf({
    v: 1,
    dismissed: {},
    snoozed: {},
    kept: { A: { at: 10, dots: [["d1", 1, 10]], assignedDots: [["d1", 1]] } },
  });
  assert.deepEqual(asgn.kept?.["A"]?.assignedDots, [["d1", 1]]);
  assert.ok(canonicalInboxState(asgn).includes('"assignedDots":[["d1",1]]'));

  assert.throws(
    () => inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { A: { at: 10, dots: [["d1", 1, 10]], assignedDots: [["d1", 0]] } } }),
    /kept\.assignedDots must be \[actor, counter\]/,
  );
  assert.throws(
    () => inboxStateOf({ v: 1, dismissed: {}, snoozed: {}, kept: { A: { at: 10, dots: [["d1", 1, 10]], assignedDots: "yes" } } }),
    /kept\.assignedDots must be \[actor, counter\]/,
  );

  // Old-station echo: same dot (d1, 1) stripped of assignedDots merges with OR -> preserves assignedDots
  const mEcho = mergeInboxState(asgn, plain, 0);
  assert.deepEqual(mEcho.kept?.["A"]?.assignedDots, [["d1", 1]]);
  const mEchoRev = mergeInboxState(plain, asgn, 0);
  assert.equal(canonicalInboxState(mEcho), canonicalInboxState(mEchoRev));

  // 3-way associativity: A has a1(assigned), B has b1(plain), C observed & removed a1 -> (A+B)+C === A+(B+C)
  const stateA = inboxStateOf({
    v: 1,
    dismissed: {},
    snoozed: {},
    kept: { A: { at: 10, dots: [["a", 1, 10]], assignedDots: [["a", 1]] } },
    keptCtx: { a: 1 },
  });
  const stateB = inboxStateOf({
    v: 1,
    dismissed: {},
    snoozed: {},
    kept: { A: { at: 20, dots: [["b", 1, 20]] } },
    keptCtx: { b: 1 },
  });
  const stateC = inboxStateOf({
    v: 1,
    dismissed: {},
    snoozed: {},
    kept: {},
    keptCtx: { a: 1 },
  });
  const left = mergeInboxState(mergeInboxState(stateA, stateB, 0), stateC, 0);
  const right = mergeInboxState(stateA, mergeInboxState(stateB, stateC, 0), 0);
  assert.equal(canonicalInboxState(left), canonicalInboxState(right));
  assert.equal(left.kept?.["A"]?.assignedDots, undefined, "removed assigned dot must not leak onto surviving plain dot");
  assert.deepEqual(left.kept?.["A"]?.dots, [["b", 1, 20]]);

  // Re-assign with a new dot (d2, 1) after (d1, 1) removed
  const reassigned = inboxStateOf({
    v: 1,
    dismissed: {},
    snoozed: {},
    kept: { A: { at: 30, dots: [["d2", 1, 30]], assignedDots: [["d2", 1]] } },
    keptCtx: { a: 1, d2: 1 },
  });
  const mRe = mergeInboxState(stateA, reassigned, 0);
  assert.deepEqual(mRe.kept?.["A"]?.assignedDots, [["d2", 1]]);
  assert.equal(mRe.kept?.["A"]?.at, 30);
});

test("inbox-state ORSWOT: merging >64 live dots on one chat caps dots and assignedDots to 64 and survives GET/PUT round-trip", async () => {
  const mkState = (
    actor: string,
    count: number,
    baseAt: number,
    baseSeq: number,
    extra: Partial<Pick<InboxState, "dismissed" | "snoozed">> = {},
  ): InboxState => {
    const dots: [string, number, number, number][] = [];
    const assignedDots: [string, number][] = [];
    for (let i = 1; i <= count; i++) {
      dots.push([actor, i, baseAt + i, baseSeq + i]);
      assignedDots.push([actor, i]);
    }
    return inboxStateOf({
      v: 1,
      dismissed: extra.dismissed ?? {},
      snoozed: extra.snoozed ?? {},
      kept: { "chat:1": { at: baseAt + count, seq: baseSeq + count, dots, assignedDots } },
      keptCtx: { [actor]: count },
    });
  };

  const stateA = mkState("devA", 40, 1000, 0, { dismissed: { "d:1": { at: 500 } } });
  const stateB = mkState("devB", 40, 2000, 40, { snoozed: { "s:1": { until: 999999, at: 600 } } });
  const stateC = mkState("devC", 30, 1500, 10);

  // 1. Pure merge caps dots and assignedDots to 64, keeps the 64 newest dots, and round-trips through inboxStateOf.
  const merged = mergeInboxState(stateA, stateB, 0);
  const kept = merged.kept?.["chat:1"];
  assert.ok(kept, "chat stays kept after merge");
  assert.equal(kept.dots?.length, 64, "dots bounded to DOTS_MOST");
  assert.equal(kept.assignedDots?.length, 64, "assignedDots bounded to surviving dots");
  assert.equal(kept.at, 2040);
  assert.equal(kept.seq, 80);
  assert.deepEqual(merged.keptCtx, { devA: 40, devB: 40 }, "keptCtx preserves full causal context for dropped older dots");
  assert.equal(canonicalInboxState(inboxStateOf(merged)), canonicalInboxState(merged), "merged state passes inboxStateOf identically");
  // (byte-for-byte parity with Pion station `inbox_state_test.pion` and Pion client-core `cc_inbox_state_test.pion`)
  assert.equal(createHash("sha256").update(JSON.stringify(merged)).digest("hex"), "3807c946f935f3b63104b0d65ca60ba3dc009883a5f33f7fd11584073b936a46");
  assert.equal(createHash("sha256").update(canonicalInboxState(merged)).digest("hex"), "b9a7e195cd7d733cc676b79f315178a3ed477636227fee37938f817b5022b86d");

  // 2. Commutativity, idempotence, and 3-way associativity hold under the 64-dot cap.
  assert.equal(canonicalInboxState(mergeInboxState(stateB, stateA, 0)), canonicalInboxState(merged));
  assert.equal(canonicalInboxState(mergeInboxState(merged, merged, 0)), canonicalInboxState(merged));
  const left = mergeInboxState(mergeInboxState(stateA, stateB, 0), stateC, 0);
  const right = mergeInboxState(stateA, mergeInboxState(stateB, stateC, 0), 0);
  assert.equal(left.kept?.["chat:1"]?.dots?.length, 64);
  assert.equal(canonicalInboxState(left), canonicalInboxState(right));
  assert.equal(createHash("sha256").update(JSON.stringify(left)).digest("hex"), "17fd37a215a66c9c07ef710d99869846a708ad9c40c62e88cc0e3e21dfcc2519");
  assert.equal(createHash("sha256").update(canonicalInboxState(left)).digest("hex"), "d7188f2910b59cd0fee193da30a4db4ee45cf3f92e2a4621b07216a82646df7d");

  // 3. Stale snapshot carrying only dropped older dots does not resurrect them (covered by keptCtx).
  const staleOld = mkState("devA", 10, 1000, 0);
  assert.equal(canonicalInboxState(mergeInboxState(merged, staleOld, 0)), canonicalInboxState(merged));

  // 3b. Tie-breaker parity (same at, seq Some(0) > None, counter desc, actor desc) and dropping sole assigned dot omits assignedDots.
  const tieDa: ([string, number, number] | [string, number, number, number])[] = [];
  const tieAa: [string, number][] = [];
  const tieDb: ([string, number, number] | [string, number, number, number])[] = [];
  const tieAb: [string, number][] = [];
  for (let i = 1; i <= 40; i++) {
    tieDa.push(i <= 20 ? ["devA", i, 5000] : ["devA", i, 5000, i % 3]);
    tieDb.push(i <= 20 ? ["devB", i, 5000] : ["devB", i, 5000, i % 3]);
    if (i % 2 === 0) tieAa.push(["devA", i]);
    if (i % 2 === 1) tieAb.push(["devB", i]);
  }
  const tieMerged = mergeInboxState(
    st({ kept: { "chat:tie": { at: 5000, dots: tieDa, assignedDots: tieAa } }, keptCtx: { devA: 40 } }),
    st({ kept: { "chat:tie": { at: 5000, dots: tieDb, assignedDots: tieAb } }, keptCtx: { devB: 40 } }),
    0,
  );
  assert.equal(createHash("sha256").update(JSON.stringify(tieMerged)).digest("hex"), "a64221ee22ef527f418e9c684747d10d9a5b69b91b403fba821a749fdf903a49");
  assert.equal(createHash("sha256").update(canonicalInboxState(tieMerged)).digest("hex"), "7622750c1cf2f29c448922696704929e1a8357206d720645df3642eea2f425e5");

  const actMerged = mergeInboxState(
    st({
      kept: { "chat:actor": { at: 5000, dots: Array.from({ length: 33 }, (_, i) => ["devA", i + 1, 5000]), assignedDots: [["devA", 1]] } },
      keptCtx: { devA: 33 },
    }),
    st({
      kept: { "chat:actor": { at: 5000, dots: Array.from({ length: 32 }, (_, i) => ["devB", i + 1, 5000]) } },
      keptCtx: { devB: 32 },
    }),
    0,
  );
  assert.equal(actMerged.kept?.["chat:actor"]?.assignedDots, undefined);
  assert.equal(createHash("sha256").update(JSON.stringify(actMerged)).digest("hex"), "e86f49a1fdf24e7c592f79826d77d1ce2d439074734f82e1e70cb552fcaee40d");
  assert.equal(createHash("sha256").update(canonicalInboxState(actMerged)).digest("hex"), "a3727969e5bbe9046ccdf2f34eabc79e7dcd23d5d991142a590ae82400e517cb");

  // 4. End-to-end route round-trip: PUT(A) -> PUT(B) -> GET must not wipe state as unreadable, and PUT(merged) returns 200.
  const { s, done } = makeStore();
  try {
    const at = routes({ kept: s, told: () => {}, now: () => 1000 });
    const put = async (state: InboxState) =>
      at.find((x) => x.method === "PUT")!.handle(
        { method: "PUT", path: "/inbox-state", query: [], headers: {}, body: Buffer.from(JSON.stringify({ state })), viewer: ME } as never,
        [] as never,
      );
    const get = async () =>
      at.find((x) => x.method === "GET")!.handle(
        { method: "GET", path: "/inbox-state", query: [], headers: {}, body: Buffer.alloc(0), viewer: ME } as never,
        [] as never,
      );

    assert.equal((await put(stateA)).status, 200);
    const putB = await put(stateB);
    assert.equal(putB.status, 200);
    const got = await get();
    assert.equal(got.status, 200);
    const readBack = (JSON.parse(got.body.toString("utf8")) as { state: InboxState | null }).state;
    assert.ok(readBack !== null, "GET /inbox-state must not silently wipe persisted merged state");
    assert.deepEqual(readBack.dismissed, { "d:1": { at: 500 } });
    assert.deepEqual(readBack.snoozed, { "s:1": { until: 999999, at: 600 } });
    assert.equal(readBack.kept?.["chat:1"]?.dots?.length, 64);
    assert.equal((await put(readBack)).status, 200, "re-PUTting returned merged state must succeed");
  } finally {
    done();
  }
});
