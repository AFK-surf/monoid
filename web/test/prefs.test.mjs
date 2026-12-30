import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Minimal in-memory mocks for window/localStorage, preact/compat, and core().
const store = new Map();
const fakeStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.localStorage = fakeStorage;
globalThis.window = {};

let onTopic = null;
const calls = [];
const fakeCore = {
  subscribe(_topic, cb) {
    onTopic = cb;
    return () => {};
  },
  call(name, params) {
    return new Promise((resolve, reject) => {
      calls.push({ name, params, resolve, reject });
    });
  },
};
globalThis.__fakeCore = fakeCore;

const reactMock = `export const core = () => globalThis.__fakeCore;`;
const preactMock = `export function useSyncExternalStore() { return undefined; }`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./core/react.ts") return { url: "data:text/javascript," + encodeURIComponent(reactMock), shortCircuit: true };
    if (specifier === "preact/compat") return { url: "data:text/javascript," + encodeURIComponent(preactMock), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const mod = await import("../src/prefs.ts");

const flush = () => new Promise((r) => setImmediate(r));

test("web prefs: chatViewOptions defaults, 2-level merge/null delete, refusal rollback, and out-of-order protection", async () => {
  // Initial defaults include chatViewOptions: {}.
  assert.deepEqual(mod.prefs().chatViewOptions, {});

  // Confirm baseline from core.
  onTopic({ boardViews: { ws1: "board" }, chatViewOptions: { "ws1\nboard": { grouping: "status", showEmpty: "true" } } });
  assert.equal(mod.prefs().boardViews.ws1, "board");
  assert.deepEqual(mod.prefs().chatViewOptions["ws1\nboard"], { grouping: "status", showEmpty: "true" });

  // 1. Single refused write MUST roll back to latest confirmed value and update shadow copy.
  const seen = [];
  const stop = mod.onPrefs(() => seen.push(mod.prefs().boardViews.ws1));
  mod.setPrefs({ boardViews: { ws1: "invalid:bad" } });
  assert.equal(mod.prefs().boardViews.ws1, "invalid:bad"); // optimistic
  assert.equal(calls.length, 1);
  calls[0].reject(new Error("invalid:boardViews.ws1"));
  await flush();
  assert.equal(mod.prefs().boardViews.ws1, "board"); // rolled back!
  assert.equal(JSON.parse(store.get("stillfail.prefs")).boardViews.ws1, "board");
  assert.deepEqual(seen, ["invalid:bad", "board"]);
  stop();

  // 2. Out-of-order rejection: write #1 fails while newer write #2 is still pending -> #2 stays visible!
  mod.setPrefs({ boardViews: { ws1: "builtin:a/v1" } }); // calls[1]
  mod.setPrefs({ boardViews: { ws1: "plugin:b/v2" } }); // calls[2]
  assert.equal(mod.prefs().boardViews.ws1, "plugin:b/v2");
  calls[1].reject(new Error("rejected"));
  await flush();
  assert.equal(mod.prefs().boardViews.ws1, "plugin:b/v2"); // NOT clobbered by #1's failure!
  calls[2].resolve({ ok: true });
  await flush();
  assert.equal(mod.prefs().boardViews.ws1, "plugin:b/v2");

  // 3. Out-of-order success: newer write #4 settles OK before older write #3 -> late #3 MUST NOT overwrite #4!
  mod.setPrefs({ boardViews: { ws1: "builtin:old/v1" } }); // calls[3]
  mod.setPrefs({ boardViews: { ws1: "builtin:new/v2" } }); // calls[4]
  calls[4].resolve({ ok: true });
  await flush();
  assert.equal(mod.prefs().boardViews.ws1, "builtin:new/v2");
  calls[3].resolve({ ok: true });
  await flush();
  assert.equal(mod.prefs().boardViews.ws1, "builtin:new/v2"); // late older reply ignored!

  // 4. Late topic echo arriving while a newer write #5 is in flight does NOT clobber #5.
  mod.setPrefs({ boardViews: { ws1: "plugin:latest/v3" } }); // calls[5]
  onTopic({ boardViews: { ws1: "builtin:stale/v0" }, chatViewOptions: { "ws1\nboard": { grouping: "status", showEmpty: "true" } } });
  assert.equal(mod.prefs().boardViews.ws1, "plugin:latest/v3");
  calls[5].resolve({ ok: true });
  await flush();
  assert.equal(mod.prefs().boardViews.ws1, "plugin:latest/v3");

  // 5. chatViewOptions 2-level shallow merge, single-option null delete, and empty outer cleanup.
  mod.setPrefs({ chatViewOptions: { "ws1\nboard": { ordering: "active" } } }); // calls[6]
  assert.deepEqual(mod.prefs().chatViewOptions["ws1\nboard"], { grouping: "status", showEmpty: "true", ordering: "active" });
  calls[6].resolve({ ok: true });
  await flush();

  mod.setPrefs({ chatViewOptions: { "ws1\nboard": { showEmpty: null } } }); // calls[7]
  assert.deepEqual(mod.prefs().chatViewOptions["ws1\nboard"], { grouping: "status", ordering: "active" });
  calls[7].reject(new Error("refused"));
  await flush();
  assert.deepEqual(mod.prefs().chatViewOptions["ws1\nboard"], { grouping: "status", showEmpty: "true", ordering: "active" });

  mod.setPrefs({ chatViewOptions: { "ws1\nboard": { grouping: null, showEmpty: null, ordering: null } } }); // calls[8]
  assert.equal(mod.prefs().chatViewOptions["ws1\nboard"], undefined);
  calls[8].resolve({ ok: true });
  await flush();
  assert.equal(mod.prefs().chatViewOptions["ws1\nboard"], undefined);
});

// Helper to run isolated prefs.ts instances so module-level state starts clean per test scenario.
async function freshPrefs() {
  const s = new Map();
  let subSeq = 0;
  const subs = [];
  const calls = [];
  const fake = {
    subscribe(_topic, cb, onErr) {
      const id = ++subSeq;
      const entry = { id, cb, onErr, closed: false };
      subs.push(entry);
      return () => { entry.closed = true; };
    },
    call(name, params) {
      return new Promise((resolve, reject) => {
        calls.push({ name, params, resolve, reject });
      });
    },
  };
  globalThis.localStorage = {
    getItem: (k) => (s.has(k) ? s.get(k) : null),
    setItem: (k, v) => s.set(k, String(v)),
    removeItem: (k) => s.delete(k),
  };
  globalThis.__fakeCore = fake;
  const m = await import(`../src/prefs.ts?case=${Math.random()}`);
  return { m, s, subs, calls };
}

function applyRef(base, patch) {
  const next = structuredClone(base);
  for (const [k, v] of Object.entries(patch)) {
    if (k === "chatViewOptions") {
      if (v === null) { next.chatViewOptions = {}; continue; }
      const outer = structuredClone(next.chatViewOptions ?? {});
      for (const [sk, inner] of Object.entries(v)) {
        if (inner === null) { delete outer[sk]; continue; }
        const cur = { ...(outer[sk] ?? {}) };
        for (const [ok, ov] of Object.entries(inner)) {
          if (ov === null) delete cur[ok];
          else cur[ok] = ov;
        }
        if (Object.keys(cur).length === 0) delete outer[sk];
        else outer[sk] = cur;
      }
      next.chatViewOptions = outer;
    } else if (v === null) {
      if (k === "appearance") next.appearance = "system";
      else if (k === "onlyMine") next.onlyMine = false;
      else next[k] = {};
    } else if (typeof v === "object" && !Array.isArray(v)) {
      const cur = { ...(next[k] ?? {}) };
      for (const [sk, sv] of Object.entries(v)) {
        if (sv === null) delete cur[sk];
        else cur[sk] = sv;
      }
      next[k] = cur;
    } else {
      next[k] = v;
    }
  }
  return next;
}

test("web prefs P1-9: 72-case matrix (9 pairs x 2 reply orders x 4 outcomes) for outer delete vs inner edit", async () => {
  const k = "ws1\nboard";
  const pairs = [
    [{ chatViewOptions: { [k]: { a: "1" } } }, { chatViewOptions: { [k]: null } }],
    [{ chatViewOptions: { [k]: null } }, { chatViewOptions: { [k]: { a: "1" } } }],
    [{ chatViewOptions: { [k]: { a: "1" } } }, { chatViewOptions: null }],
    [{ chatViewOptions: null }, { chatViewOptions: { [k]: { a: "1" } } }],
    [{ chatViewOptions: { [k]: { a: "1" } } }, { chatViewOptions: { [k]: { a: "2" } } }],
    [{ chatViewOptions: { [k]: { a: "1" } } }, { chatViewOptions: { [k]: { b: "2" } } }],
    [{ chatViewOptions: { [k]: { a: null } } }, { chatViewOptions: { [k]: { a: "2" } } }],
    [{ boardViews: { ws1: "one" } }, { boardViews: { ws1: "two" } }],
    [{ appearance: "dark" }, { appearance: null }],
  ];
  const baseSnap = { appearance: "light", onlyMine: true, boardViews: { ws1: "board" }, chatViewOptions: { [k]: { keep: "v" } } };
  let checked = 0;
  for (let pi = 0; pi < pairs.length; pi++) {
    const [A, B] = pairs[pi];
    for (const bFirst of [false, true]) {
      for (const [aOk, bOk] of [[true, true], [true, false], [false, true], [false, false]]) {
        const { m, s, subs, calls } = await freshPrefs();
        m.prefs();
        subs[0].cb(baseSnap);
        m.setPrefs(A);
        m.setPrefs(B);
        assert.equal(calls.length, 2);

        const settle = (idx, ok) => {
          if (ok) calls[idx].resolve({ ok: true });
          else calls[idx].reject(new Error("refused"));
        };
        const first = bFirst ? 1 : 0;
        const second = bFirst ? 0 : 1;
        settle(first, first === 0 ? aOk : bOk);
        await flush();

        // Intermediate assertion: apply only patches not yet rejected in submission order.
        let expMid = structuredClone(baseSnap);
        if (!(first === 0 && !aOk)) expMid = applyRef(expMid, A);
        if (!(first === 1 && !bOk)) expMid = applyRef(expMid, B);
        assert.deepEqual(m.prefs().chatViewOptions, expMid.chatViewOptions, `mid cvo pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        assert.deepEqual(m.prefs().boardViews, expMid.boardViews, `mid bv pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        assert.equal(m.prefs().appearance, expMid.appearance, `mid app pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);

        settle(second, second === 0 ? aOk : bOk);
        await flush();

        let expEnd = structuredClone(baseSnap);
        if (aOk) expEnd = applyRef(expEnd, A);
        if (bOk) expEnd = applyRef(expEnd, B);
        assert.deepEqual(m.prefs().chatViewOptions, expEnd.chatViewOptions, `end cvo pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        assert.deepEqual(m.prefs().boardViews, expEnd.boardViews, `end bv pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        assert.equal(m.prefs().appearance, expEnd.appearance, `end app pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        const saved = JSON.parse(s.get("stillfail.prefs"));
        assert.deepEqual(saved.chatViewOptions, expEnd.chatViewOptions, `saved cvo pair=${pi}`);
        assert.equal(saved.appearance, expEnd.appearance, `saved app pair=${pi}`);

        // P1-10: After both writes settle, a fresh unversioned authoritative snapshot MUST overwrite memory & shadow copy!
        const freshSnap = {
          appearance: "system",
          onlyMine: false,
          boardViews: { ws1: "plugin:b/fresh" },
          chatViewOptions: { [k]: { fresh: "yes" } },
        };
        subs[subs.length - 1].cb(freshSnap);
        assert.deepEqual(m.prefs().chatViewOptions, freshSnap.chatViewOptions, `fresh cvo pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        assert.deepEqual(m.prefs().boardViews, freshSnap.boardViews, `fresh bv pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        assert.equal(m.prefs().appearance, freshSnap.appearance, `fresh app pair=${pi} bFirst=${bFirst} ${aOk}/${bOk}`);
        const savedFresh = JSON.parse(s.get("stillfail.prefs"));
        assert.deepEqual(savedFresh.chatViewOptions, freshSnap.chatViewOptions, `savedFresh cvo pair=${pi}`);
        assert.deepEqual(savedFresh.boardViews, freshSnap.boardViews, `savedFresh bv pair=${pi}`);
        assert.equal(savedFresh.appearance, freshSnap.appearance, `savedFresh app pair=${pi}`);
        checked += 1;
      }
    }
  }
  assert.equal(checked, 72);
});

test("web prefs P1-10: stale topic isolation and null defaults never write 'undefined'", async () => {
  // 1. Late 'one' snapshot after both 'one' and 'two' acked does not revert 'two'.
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    subs[0].cb({ boardViews: { ws1: "board" } });
    m.setPrefs({ boardViews: { ws1: "one" } });
    m.setPrefs({ boardViews: { ws1: "two" } });
    calls[0].resolve({ ok: true });
    await flush();
    calls[1].resolve({ ok: true });
    await flush();
    assert.equal(m.prefs().boardViews.ws1, "two");
    subs[0].cb({ boardViews: { ws1: "one" } }); // stale callback on old subscription!
    assert.equal(m.prefs().boardViews.ws1, "two");
    assert.equal(JSON.parse(s.get("stillfail.prefs")).boardViews.ws1, "two");
  }

  // 2. 'one' acked, 'two' in flight, stale 'board' arrives, 'two' rejected -> stays 'one'!
  {
    const { m, subs, calls } = await freshPrefs();
    m.prefs();
    subs[0].cb({ boardViews: { ws1: "board" } });
    m.setPrefs({ boardViews: { ws1: "one" } });
    calls[0].resolve({ ok: true });
    await flush();
    m.setPrefs({ boardViews: { ws1: "two" } });
    subs[0].cb({ boardViews: { ws1: "board" } });
    subs[subs.length - 1].cb({ boardViews: { ws1: "board" } }); // even on new sub while pending
    calls[1].reject(new Error("refused"));
    await flush();
    assert.equal(m.prefs().boardViews.ws1, "one");
  }

  // 3. Clearing appearance / onlyMine via null restores defaults and never writes "undefined".
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    subs[0].cb({ appearance: "dark", onlyMine: true });
    m.setPrefs({ appearance: null, onlyMine: null });
    assert.equal(m.prefs().appearance, "system");
    assert.equal(m.prefs().onlyMine, false);
    subs[0].cb({ appearance: "system", onlyMine: false });
    calls[0].resolve({ ok: true });
    await flush();
    assert.equal(m.prefs().appearance, "system");
    assert.equal(m.prefs().onlyMine, false);
    assert.equal(s.get("stillfail.appearance"), undefined);
    assert.equal(JSON.parse(s.get("stillfail.prefs")).appearance, "system");
  }
});

test("web prefs P2-3/P2-14: order-independent exact unknown_topic + unknown_call fallback, similar codes roll back", async () => {
  // 1. Legacy core lacking prefs entirely (unknown_topic first, unknown_call second).
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    subs[0].onErr({ code: "unknown_topic", message: "unknown_topic" });
    m.setPrefs({ appearance: "dark" });
    calls[0].reject({ code: "unknown_call", message: "unknown_call" });
    await flush();
    assert.equal(m.prefs().appearance, "dark");
    assert.equal(s.get("stillfail.appearance"), "dark");
    assert.equal(subs.length, 1);
  }
  // 2. Reverse order: unknown_call first, unknown_topic second -> held write confirmed locally without extra resubscribe!
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    m.setPrefs({ appearance: "dark" });
    calls[0].reject({ code: "unknown_call", message: "unknown_call" });
    await flush();
    assert.equal(m.prefs().appearance, "dark"); // held pending probe
    subs[0].onErr({ code: "unknown_topic", message: "unknown_topic" });
    await flush();
    assert.equal(m.prefs().appearance, "dark");
    assert.equal(s.get("stillfail.appearance"), "dark");
    assert.equal(subs.length, 1);
  }
  // 3. unknown_call first, then topic delivers a value -> held write MUST roll back!
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    m.setPrefs({ appearance: "dark" });
    calls[0].reject({ code: "unknown_call", message: "unknown_call" });
    await flush();
    subs[0].cb({ appearance: "system" });
    await flush();
    assert.equal(m.prefs().appearance, "system");
    assert.equal(s.get("stillfail.appearance"), undefined);
  }
  // 4. Similar strings (not_unknown_topic / not_unknown_call) MUST NOT trigger legacy fallback!
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    subs[0].onErr({ code: "not_unknown_topic", message: "not_unknown_topic" });
    m.setPrefs({ appearance: "dark" });
    calls[0].reject({ code: "not_unknown_call", message: "not_unknown_call" });
    await flush();
    assert.equal(m.prefs().appearance, "system");
    assert.equal(s.get("stillfail.appearance"), undefined);
  }
  // 5. Normal core supporting prefs rejecting a field still rolls back.
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    subs[0].cb({ appearance: "system" });
    m.setPrefs({ appearance: "dark" });
    calls[0].reject({ code: "invalid_params", message: "invalid:appearance" });
    await flush();
    assert.equal(m.prefs().appearance, "system");
    assert.equal(s.get("stillfail.appearance"), undefined);
  }
  // 6. P1-10: unversioned snapshot dropped during pending write B triggers re-read once B is rejected.
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    subs[0].cb({ appearance: "system", boardViews: { ws1: "board" } });
    m.setPrefs({ boardViews: { ws1: "one" } });
    calls[0].resolve({ ok: true });
    await flush();
    const subsBefore = subs.length;
    m.setPrefs({ boardViews: { ws1: "two" } });
    subs[subs.length - 1].cb({ appearance: "dark", boardViews: { ws1: "one" } }); // dropped while B pending
    calls[1].reject(new Error("refused"));
    await flush();
    assert.ok(subs.length > subsBefore, "re-subscribed after dropping unversioned snapshot during pending write");
    subs[subs.length - 1].cb({ appearance: "dark", boardViews: { ws1: "one" } });
    assert.equal(m.prefs().appearance, "dark");
    assert.equal(s.get("stillfail.appearance"), "dark");
  }
});

test("web prefs R5 P2-8: 30-case capability probe matrix and connection swap cleanup", async () => {
  const topicOutcomes = ["unknown_topic", "storage_error", "invalid_params", "not_unknown_topic", "value"];
  const callOutcomes = ["unknown_call", "invalid_params", "not_unknown_call"];
  let checked = 0;
  for (const tOut of topicOutcomes) {
    for (const cOut of callOutcomes) {
      for (const callFirst of [false, true]) {
        const { m, s, subs, calls } = await freshPrefs();
        m.prefs();
        m.setPrefs({ appearance: "dark", chatViewOptions: { "ws1\nboard": { grouping: "status" } } });
        const fireTopic = () => {
          if (tOut === "value") subs[0].cb({ appearance: "system", chatViewOptions: {} });
          else subs[0].onErr({ code: tOut, message: tOut });
        };
        const fireCall = () => {
          calls[0].reject({ code: cOut, message: cOut });
        };
        if (callFirst) {
          fireCall();
          await flush();
          fireTopic();
          await flush();
        } else {
          fireTopic();
          await flush();
          fireCall();
          await flush();
        }
        const wantLocal = tOut === "unknown_topic" && cOut === "unknown_call";
        const label = `t=${tOut} c=${cOut} callFirst=${callFirst}`;
        assert.equal(m.prefs().appearance, wantLocal ? "dark" : "system", label);
        assert.equal(s.get("stillfail.appearance"), wantLocal ? "dark" : undefined, label);
        const saved = JSON.parse(s.get("stillfail.prefs"));
        assert.equal(saved.appearance, wantLocal ? "dark" : "system", `shadow ${label}`);
        checked += 1;
      }
    }
  }
  assert.equal(checked, 30);

  // Connection swap unsubscribes old conn, drops held unknown_call write, and subscribes new conn.
  {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    m.setPrefs({ appearance: "dark" });
    calls[0].reject({ code: "unknown_call", message: "unknown_call" });
    await flush();
    const newSubs = [];
    const newCalls = [];
    globalThis.__fakeCore = {
      subscribe(_topic, cb, onErr) {
        const entry = { cb, onErr, closed: false };
        newSubs.push(entry);
        return () => { entry.closed = true; };
      },
      call(name, params) {
        return new Promise((resolve, reject) => newCalls.push({ name, params, resolve, reject }));
      },
    };
    m.setPrefs({ onlyMine: true });
    assert.equal(subs[0].closed, true, "old connection unsubscribed");
    assert.equal(newSubs.length, 1, "new connection subscribed");
    assert.equal(m.prefs().appearance, "system", "held write from old conn cleared");
    assert.equal(s.get("stillfail.appearance"), undefined, "shadow appearance cleared");
    newCalls[0].resolve({ ok: true });
    await flush();
    assert.equal(m.prefs().onlyMine, true);
  }
});

test("web prefs R6 P1-9: reading prefs without window never calls core()", async () => {
  const prevWin = globalThis.window;
  const prevCore = globalThis.__fakeCore;
  let coreCalls = 0;
  delete globalThis.window;
  globalThis.__fakeCore = {
    subscribe() { coreCalls += 1; return () => {}; },
    call() { coreCalls += 1; return Promise.resolve({ ok: true }); },
  };
  try {
    const m = await import(`../src/prefs.ts?nowin=${Date.now()}-${Math.random()}`);
    const p = m.prefs();
    assert.equal(p.appearance, "system");
    assert.equal(coreCalls, 0);
  } finally {
    if (prevWin !== undefined) globalThis.window = prevWin;
    globalThis.__fakeCore = prevCore;
  }
});

test("web prefs R6 P2-10: monotonic support evidence across both 6-order mixed matrices", async () => {
  const perms = [
    ["A", "B", "C"], ["A", "C", "B"],
    ["B", "A", "C"], ["B", "C", "A"],
    ["C", "A", "B"], ["C", "B", "A"],
  ];

  // Matrix 1: A=unknown_call (dark), B=OK (onlyMine=true), C=unversioned value(system, true) -> all 6 settle at light/true after fresh snapshot.
  for (const order of perms) {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    m.setPrefs({ appearance: "dark" });
    m.setPrefs({ onlyMine: true });
    for (const step of order) {
      if (step === "A") calls[0].reject({ code: "unknown_call", message: "unknown_call" });
      else if (step === "B") calls[1].resolve({ ok: true });
      else subs[0].cb({ appearance: "system", onlyMine: true });
      await flush();
    }
    assert.equal(m.prefs().appearance, "system", `M1 ${order.join("->")} appearance before refresh`);
    assert.equal(s.get("stillfail.appearance"), undefined, `M1 ${order.join("->")} shadow before refresh`);
    assert.equal(m.prefs().onlyMine, true, `M1 ${order.join("->")} onlyMine`);
    subs[subs.length - 1].cb({ appearance: "light", onlyMine: true });
    await flush();
    assert.equal(m.prefs().appearance, "light", `M1 ${order.join("->")} light after refresh`);
    assert.equal(s.get("stillfail.appearance"), "light", `M1 ${order.join("->")} shadow light`);
  }

  // Matrix 2: A=unknown_call (dark), B=storage_error (onlyMine=true), C=unknown_topic -> all 6 roll back to system/false.
  for (const order of perms) {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    m.setPrefs({ appearance: "dark" });
    m.setPrefs({ onlyMine: true });
    for (const step of order) {
      if (step === "A") calls[0].reject({ code: "unknown_call", message: "unknown_call" });
      else if (step === "B") calls[1].reject({ code: "storage_error", message: "storage_error" });
      else subs[0].onErr({ code: "unknown_topic", message: "unknown_topic" });
      await flush();
    }
    assert.equal(m.prefs().appearance, "system", `M2 ${order.join("->")} appearance`);
    assert.equal(s.get("stillfail.appearance"), undefined, `M2 ${order.join("->")} shadow`);
    assert.equal(m.prefs().onlyMine, false, `M2 ${order.join("->")} onlyMine`);
  }
});

test("web prefs R6 P2-11: pending writes from old connection never cross-confirm or block new connection", async () => {
  for (const topicFirst of [false, true]) {
    const { m, s, subs, calls } = await freshPrefs();
    m.prefs();
    m.setPrefs({ appearance: "dark", chatViewOptions: { "ws1\nboard": { grouping: "status" } } });
    // Leave calls[0] pending across connection swap.
    const newSubs = [];
    const newCalls = [];
    globalThis.__fakeCore = {
      subscribe(_topic, cb, onErr) {
        const entry = { cb, onErr, closed: false };
        newSubs.push(entry);
        return () => { entry.closed = true; };
      },
      call(name, params) {
        return new Promise((resolve, reject) => newCalls.push({ name, params, resolve, reject }));
      },
    };
    assert.equal(m.prefs().appearance, "system", "swap drops pending old-conn entry immediately");
    assert.equal(subs[0].closed, true, "old connection unsubscribed");
    assert.equal(newSubs.length, 1, "new connection subscribed");
    if (topicFirst) {
      newSubs[0].onErr({ code: "unknown_topic", message: "unknown_topic" });
      await flush();
      calls[0].reject({ code: "unknown_call", message: "unknown_call" });
      await flush();
    } else {
      calls[0].reject({ code: "unknown_call", message: "unknown_call" });
      await flush();
      newSubs[0].onErr({ code: "unknown_topic", message: "unknown_topic" });
      await flush();
    }
    assert.equal(m.prefs().appearance, "system", "old-conn unknown_call never pairs with new-conn unknown_topic");
    assert.equal(s.get("stillfail.appearance"), undefined, "shadow stays clean");
    assert.deepEqual(m.prefs().chatViewOptions, {});
  }

  // Stuck old-conn write never blocks new-conn write.
  {
    const { m, subs, calls } = await freshPrefs();
    m.prefs();
    m.setPrefs({ appearance: "dark" });
    void calls[0]; // never settles
    const newSubs = [];
    const newCalls = [];
    globalThis.__fakeCore = {
      subscribe(_topic, cb, onErr) {
        const entry = { cb, onErr, closed: false };
        newSubs.push(entry);
        return () => { entry.closed = true; };
      },
      call(name, params) {
        return new Promise((resolve, reject) => newCalls.push({ name, params, resolve, reject }));
      },
    };
    m.prefs();
    assert.equal(subs[0].closed, true);
    newSubs[0].cb({ appearance: "light", onlyMine: false });
    m.setPrefs({ onlyMine: true });
    newCalls[0].resolve({ ok: true });
    await flush();
    assert.equal(m.prefs().appearance, "light");
    assert.equal(m.prefs().onlyMine, true);
  }
});

test("web prefs R7 P1: onPrefs watcher calling prefs() during connection swap never recurses", async () => {
  const { m, subs } = await freshPrefs();
  const observed = [];
  const off = m.onPrefs(() => { observed.push(m.prefs().appearance); });
  m.setPrefs({ appearance: "dark" });
  const newSubs = [];
  const newCalls = [];
  globalThis.__fakeCore = {
    subscribe(_topic, cb, onErr) {
      const entry = { cb, onErr, closed: false };
      newSubs.push(entry);
      return () => { entry.closed = true; };
    },
    call(name, params) {
      return new Promise((resolve, reject) => newCalls.push({ name, params, resolve, reject }));
    },
  };
  assert.doesNotThrow(() => {
    assert.equal(m.prefs().appearance, "system");
  });
  assert.equal(subs[0].closed, true, "old connection unsubscribed");
  assert.equal(newSubs.length, 1, "new connection subscribed immediately");
  assert.ok(observed.includes("system"), "watcher received reset appearance without RangeError");
  newSubs[0].cb({ appearance: "light" });
  assert.equal(m.prefs().appearance, "light");
  assert.equal(observed[observed.length - 1], "light");
  off();
});
