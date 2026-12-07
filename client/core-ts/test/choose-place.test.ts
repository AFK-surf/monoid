// POST /scheduling/place as a new chat is made by automatic assignment (src/choose-place.ts, choose-calls.ts): the
// workspace's scheduling policy, answered by the station, decides where it is made. Made-up stations and people.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { Choose } from "../src/choose.ts";
import { installChoose } from "../src/choose-calls.ts";
import { placeNew } from "../src/choose-place.ts";
import { handlers } from "../src/core/execute.ts";
import { Data } from "../src/data.ts";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const PROFILE = [{ id: "p1", runtimes: ["claude"], enabled: true, models: ["claude-opus-5-5"] }];
// (the office's own account: what a chat made there runs on)
const OFFICE = [{ id: "o1", runtimes: ["claude"], enabled: true, models: ["claude-opus-5-5"] }];
const STATIONS: J[] = [
  { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
  { id: "rig1", station: "ws1/rig1", name: "Rig", online: true, mode: "tasks", acceptAutoChats: true, overview: { counts: { running: 0 } } },
  { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 0 } } },
  { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, overview: { counts: { running: 2 } } },
];

/// The choices of workspace ws1 over STATIONS, and a station answering `POST /scheduling/place` as `answer` says.
function rig(make: (host: FakeHost, store: Store, data: Data) => Choose = (host, store, data) => new Choose({ store, data, now: () => host.nowMs(), agent: () => null })) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  Effect.runSync(data.open(["s1"]));
  const store = new Store(host, runner);
  const asked: { station: string; path: string; body: J }[] = [];
  let answer: () => Effect.Effect<unknown, CoreError> = () => Effect.succeed({ ok: true, mode: "off", epoch: 0, policyHash: "" });
  const inner: J = {
    store, data, host, router: { owners: [] }, scheduler: { enqueue: () => {} }, views: { agent: () => null },
    stations: {
      link: () => undefined,
      requests: { call: (addr: J, method: string, path: string, body: J) => Effect.suspend(() => { asked.push({ station: addr.toString(), path: `${method} ${path}`, body }); return answer(); }) },
    },
  };
  const choose = make(host, store, data);
  store.watch({ topic: "stations", scope: "ws1" }, () => {});
  store.set({ topic: "stations", scope: "ws1" }, { ok: STATIONS });
  for (const s of STATIONS) {
    const ov = { topic: "overview" as const, station: s.station };
    store.watch(ov, () => {});
    const profiles = s.id === "office" ? OFFICE : PROFILE;
    store.set(ov, { ok: { profiles } });
    const part = { topic: "stationPart" as const, scope: "ws1", station: s.station, part: "profiles" };
    store.watch(part, () => {});
    store.set(part, { ok: profiles });
  }
  const view = (): J => {
    const v = choose.compute({ topic: "newChat", scope: "ws1" });
    assert.ok(v !== undefined && "ok" in v);
    return v.ok;
  };
  const answers = (a: () => Effect.Effect<unknown, CoreError>) => { answer = a; };
  const place = (station: string) => Effect.runSyncExit(placeNew(inner, choose, station, "new", { runtime: "claude", model: "claude-opus-5-5" }));
  return { choose, inner, asked, answers, view, place };
}

const enforce = (decision: J) => () => Effect.succeed({ ok: true, mode: "enforce", epoch: 3, policyHash: "h", decision });
const failure = (exit: Exit.Exit<void, CoreError>): string => {
  assert.ok(Exit.isFailure(exit), "refused");
  const reason = (exit.cause as J).reasons?.[0];
  assert.equal(reason?._tag, "Fail", String(reason?.defect?.stack ?? reason?.defect));
  assert.ok(reason.error instanceof CoreError);
  return reason.error.message;
};

test("automatic assignment asks the station once; a station from before, off and shadow make the chat where it was to be made", () => {
  const { choose, asked, answers, view, place } = rig();
  choose.pickNew("ws1", { autoStation: true });
  assert.equal(view().station.id, "mm1");
  const first = place("ws1/mm1");
  assert.ok(Exit.isSuccess(first), "off: " + String((first as J).cause?.reasons?.[0]?.defect?.stack ?? (first as J).cause));
  assert.deepEqual(asked, [{ station: "ws1/mm1", path: "POST /scheduling/place", body: { request: { kind: "chat", workspace: "ws1", runtime: "claude", model: "claude-opus-5-5" } } }]);
  for (const status of [404, 405, 501]) {
    answers(() => Effect.fail(new CoreError("station", "no route POST /scheduling/place", status)));
    assert.ok(Exit.isSuccess(place("ws1/mm1")), `a station from before (${status})`);
  }
  answers(() => Effect.succeed({ ok: true, mode: "shadow", epoch: 2, policyHash: "h", decision: { action: "admit_now", selected: { targetId: "mm2" } } }));
  assert.ok(Exit.isSuccess(place("ws1/mm1")), "shadow: decided, not followed");
  assert.equal(view().station.id, "mm1", "shadow changes no pick");
  answers(enforce({ action: "admit_now", selected: { targetId: "mm1", accountId: "p1" } }));
  assert.ok(Exit.isSuccess(place("ws1/mm1")), "enforce on the station shown");
  assert.equal(asked.length, 6);
});

test("enforce elsewhere: nothing made here, the policy's station picked, and sending again makes it there without asking again", () => {
  const { choose, asked, answers, view, place } = rig();
  choose.pickNew("ws1", { autoStation: true });
  assert.equal(view().station.id, "mm1");
  answers(enforce({ action: "admit_now", selected: { targetId: "office", accountId: "office-claude" } }));
  assert.match(failure(place("ws1/mm1")), /Office/);
  // (the policy's, though not on the allowlist: what the station decided stands over the core's own pick)
  assert.equal(view().station.id, "office");
  choose.assertCreateStation("ws1/office");
  // (made there with what is picked there: its own profiles, never the first station's)
  choose.pickNew("ws1", { profile: "p1" });
  const ask = choose.create("ws1/office");
  assert.notEqual(ask.profile, "p1", "never the first station's account");
  assert.ok(Exit.isSuccess(Effect.runSyncExit(placeNew(rig().inner, choose, "ws1/office", "new", ask))), "taken without asking");
  assert.equal(asked.length, 1, "asked once");
  // (taken: the next new chat is asked again)
  assert.notEqual(choose.placeAsk("ws1/office", "new", ask), null);
});

test("enforce refused, a station of the policy's not up, or the station failing: nothing made, never the policy got round", () => {
  const { choose, answers, view, place } = rig();
  choose.pickNew("ws1", { autoStation: true });
  answers(enforce({ action: "reject", selected: null, candidates: [], why: "capacity" }));
  assert.match(failure(place("ws1/mm1")), /capacity/);
  assert.equal(view().station.id, "mm1", "refused: the pick stays");
  answers(enforce({ action: "admit_now", selected: { targetId: "gone-9" } }));
  assert.match(failure(place("ws1/mm1")), /gone-9/);
  answers(enforce({ action: "admit_now", selected: { targetId: "rig1" } }));
  assert.match(failure(place("ws1/mm1")), /rig1/, "a task-only station takes no chat");
  for (const status of [500, 503, 403]) {
    answers(() => Effect.fail(new CoreError("station", "the station is busy; try again shortly", status)));
    assert.match(failure(place("ws1/mm1")), /busy/, `${status}`);
  }
  answers(() => Effect.fail(new CoreError("mesh", "offline")));
  assert.match(failure(place("ws1/mm1")), /offline/);
});

test("a station picked by hand or a board draft's: the scheduler is not asked", () => {
  const { choose, asked, view, place, inner } = rig();
  choose.pickNew("ws1", { station: "mm2" });
  assert.equal(view().autoStation, false);
  assert.ok(Exit.isSuccess(place("ws1/mm2")));
  choose.pickNew("ws1", { autoStation: true });
  assert.ok(Exit.isSuccess(Effect.runSyncExit(placeNew(inner, choose, "ws1/mm1", "board:b1", { runtime: "claude" }))));
  assert.equal(asked.length, 0);
});

test("newChat.create: refused by the policy, no chat is asked to be made; picked by hand, made as before", async () => {
  let choose!: Choose;
  const made: string[] = [];
  const held: { inner?: J } = {};
  let refuse = true;
  rig((host, store, data) => {
    const inner: J = {
      store, data, host, router: { owners: [] }, scheduler: { enqueue: () => {} }, views: { agent: () => null }, presets: undefined,
      stations: { link: () => undefined, requests: { call: (addr: J, method: string, path: string, body: J) => Effect.suspend(() => { made.push(`${method} ${path} ${addr}`); return refuse ? enforce({ action: "reject", selected: null, why: "capacity" })() : Effect.succeed({ ok: true, mode: "off" }); }) } },
    };
    choose = installChoose(inner);
    held.inner = inner;
    return choose;
  });
  const was = handlers.chatCreate;
  handlers.chatCreate = (_i, call) => Effect.sync(() => { made.push(`chatCreate ${(call as J).station}`); return { key: "pending:1" }; });
  try {
    const create = (station: string) => Effect.runPromiseExit(handlers.choose!(held.inner!, { kind: "choose", name: "newChat.create", params: { station } }, (() => {}) as J, ["c", "r"] as J, null as J));
    choose.pickNew("ws1", { autoStation: true });
    const refused = await create("ws1/mm1");
    assert.ok(Exit.isFailure(refused));
    assert.deepEqual(made, ["POST /scheduling/place ws1/mm1"], "0 chatCreate");
    refuse = false;
    made.length = 0;
    assert.ok(Exit.isSuccess(await create("ws1/mm1")));
    assert.deepEqual(made, ["POST /scheduling/place ws1/mm1", "chatCreate ws1/mm1"]);
    made.length = 0;
    choose.pickNew("ws1", { station: "mm2" });
    assert.ok(Exit.isSuccess(await create("ws1/mm2")));
    assert.deepEqual(made, ["chatCreate ws1/mm2"], "picked by hand: not asked");
  } finally {
    handlers.chatCreate = was;
  }
});
