// A model control's panel (`pick`) and a new chat's page (`newChat`) read the workspace's stations by what they show:
// each one's name, mark, whether it is up and joined, and its profiles as its page has them, never its page nor its
// row, which its machine's readings (`host`) and how it is reached (`way`) make again every few seconds. On a phone
// (0.1.10130, 2026-11-18) an open panel read every station's page with the models each could run (`stationsWhole`),
// made again with the panel as any of them came: 42 times in a row, 3.16 s. And the models another station could lend
// are made once a profile and a minute, not again as each draft is changed in the panel.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Choose, projectBorrowOverview } from "../src/choose.ts";
import { conformTy } from "../src/conform.ts";
import { holdLanguage } from "../src/i18n.ts";
import type { Topic } from "../src/protocol.ts";
import { spent, spentClock } from "../src/spent.ts";
import { borrowable, models, sourced } from "../src/views/models.ts";
import { work, workSince } from "../src/work.ts";
import { CHAT, UP, fixture, hostReading, more, OPENS, records, STATIONS } from "./real-size.ts";
import { setup } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

const PICK: Topic = { topic: "pick", station: CHAT.station, of: "new" };

/// The workspace of real size (real-size.ts) with a new chat's page and its model control's panel open, each view made
/// counted by its topic.
async function opened() {
  let choose: Choose | undefined;
  const t = setup({ all: true, owners: ({ host, store, data, views }) => [(choose = new Choose({ store, data, now: () => host.nowMs(), agent: (s, k) => views.agent(s, k) }))] });
  const base = t.host.nowMs();
  for (const [table, k, value] of records(base)) t.data.put(table, k, value);
  t.store.subscribe(1, 1, { topic: "newChat", scope: "ws" }, true);
  t.store.subscribe(1, 2, PICK, true);
  for (let round = 0; round < 2; round++) {
    for (const [topic, value] of [...fixture(base, OPENS), ...more(base)]) t.set(topic, value);
    await t.host.time.pass(100);
  }
  t.host.takeEmitted();
  const made = new Map<string, number>();
  const compute = t.router.compute.bind(t.router);
  t.router.compute = (topic) => {
    made.set(topic.topic, (made.get(topic.topic) ?? 0) + 1);
    return compute(topic);
  };
  return { t, choose: choose!, made, base };
}

test("an_open_model_panel_reads_no_stations_page_and_is_not_made_again_as_their_machines_readings_come", async () => {
  const { t, made, base } = await opened();
  const pick = t.store.get(PICK) as J;
  assert.ok(pick.options.length > 20, "the panel's models");
  assert.ok(!t.store.liveTopics().some((topic) => topic.topic === "stationsWhole" || topic.topic === "station"), "no station's page, no stations whole");
  // Each station up's machine read and its way measured anew, 20 times.
  for (let i = 1; i <= 20; i++) {
    for (const [n, at] of UP.entries()) {
      const st = STATIONS.findIndex((s) => `ws/${s.id}` === at);
      t.set({ topic: "host", station: at }, hostReading(base + i * 1000, st, 0.2 + ((i + n) % 7) * 0.05));
      t.set({ topic: "way", station: at }, { via: i % 2 === 0 ? "direct" : "relay", rttMs: 18 + i + n });
    }
    await t.host.time.pass(100);
  }
  assert.equal(made.get("pick") ?? 0, 0, "the panel not made again");
  assert.equal(made.get("stationsWhole") ?? 0, 0, "no stations whole made");
  assert.equal(made.get("station") ?? 0, 0, "no station's page made");
  assert.ok((made.get("stations") ?? 0) > 0, "(the stations' list, which shows them, made again)");
  assert.deepEqual(t.store.get(PICK), pick, "the panel as it was");
});

test("drafts_changed_in_an_open_panel_make_no_lent_model_again", async () => {
  const { t, choose, made } = await opened();
  choose.set(CHAT.station, "new", { otherStations: true });
  await t.host.time.pass(100);
  const pick = t.store.get(PICK) as J;
  const lendable = pick.options.filter((o: J) => o.availability === "borrowable");
  assert.ok(lendable.length > 0, "other stations lend it models");
  const before = made.get("pick") ?? 0;
  const pages = made.get("newChat") ?? 0;
  const from = { ...work };
  const efforts = ["low", "medium", "high"];
  for (let i = 0; i < 10; i++) {
    choose.set(CHAT.station, "new", i % 2 === 0 ? { effort: efforts[i % 3] } : { model: pick.options[i % 4].model });
    await t.host.time.pass(100);
  }
  const makes = (made.get("pick") ?? 0) - before;
  assert.equal(makes, 10, "the panel made again for each draft");
  // (none: the new chat's page, made again with it, takes its own station's as the panel has them, made once for its
  // overview while the minute is the same; main made every model of every profile each other station lends again too,
  // and the page's own station's each time)
  assert.ok((made.get("newChat") ?? 0) - pages > 0, "the page made again");
  assert.equal(workSince(from).models, 0, "no models made again");
  const after = t.store.get(PICK) as J;
  assert.deepEqual(
    after.options.filter((o: J) => o.availability === "borrowable").map((o: J) => [o.model, o.fromText, o.fromStation]),
    lendable.map((o: J) => [o.model, o.fromText, o.fromStation]),
  );
  // Stripped ModelOption projection: no internal accounts/efforts/contexts/borrow leaked onto PickView.options or valueOption.
  for (const o of after.options as J[]) {
    assert.equal("accounts" in o, false, "pick.options strips accounts");
    assert.equal("efforts" in o, false, "pick.options strips efforts");
    assert.equal("contexts" in o, false, "pick.options strips contexts");
    assert.equal("borrow" in o, false, "pick.options strips borrow");
  }
  assert.equal("accounts" in after.valueOption, false, "pick.valueOption strips accounts");
});

test("the_panels_models_are_those_every_stations_page_with_its_models_would_give", async () => {
  // What the panel offered as it read `stationsWhole` (views.ts, kept for its own tests): its station's own models
  // said where their accounts are, then those the others up could lend, each the same (projected to ModelOption).
  const { t, choose } = await opened();
  choose.set(CHAT.station, "new", { otherStations: true });
  t.store.subscribe(1, 3, { topic: "stationsWhole", scope: "ws" }, true);
  await t.host.time.pass(100);
  const whole = t.store.get({ topic: "stationsWhole", scope: "ws" });
  const overview = t.store.get({ topic: "overview", station: CHAT.station });
  const now = t.host.nowMs();
  const own = models(overview, now);
  const was = [...sourced(own, overview, whole), ...borrowable(whole, CHAT.station, own, null, now)];
  const pick = t.store.get(PICK) as J;
  const shapeOption = (o: J) => {
    const r = conformTy("ModelOption", o);
    assert.ok("ok" in r, "option conforms to ModelOption");
    const { usual: _u, usualText: _t, usualMost: _m, liked: _l, ...rest } = r.ok as J;
    return rest;
  };
  assert.ok(was.some((o) => o.availability === "borrowable"));
  assert.deepEqual(JSON.parse(JSON.stringify(pick.options.map(shapeOption))), JSON.parse(JSON.stringify(was.map(shapeOption))));
});

test("volatile_overview_ticks_do_not_remake_pick_newChat_or_profiled_stationParts", async () => {
  const { t, made } = await opened();
  const profilesPart: Topic = { topic: "stationPart", scope: "ws", station: CHAT.station, part: "profiles" };
  const loginsPart: Topic = { topic: "stationPart", scope: "ws", station: CHAT.station, part: "machineLogins" };
  t.store.subscribe(1, 3, profilesPart, true);
  t.store.subscribe(1, 4, loginsPart, true);
  await t.host.time.pass(100);
  const pickBefore = t.store.get(PICK) as J;
  const profilesBefore = t.store.get(profilesPart) as J;
  const loginsBefore = t.store.get(loginsPart) as J;
  assert.ok(Array.isArray(profilesBefore) && profilesBefore.length > 0);
  assert.ok(Array.isArray(loginsBefore));

  made.clear();
  const from = { ...work };
  // Non-row volatile overview ticks (interrupted, slackUsers): neither pick, newChat, nor profiled stationParts wake.
  for (let i = 1; i <= 10; i++) {
    for (const at of UP) {
      const ov = t.data.shared({ topic: "overview", station: at }) as J;
      assert.ok(ov && typeof ov === "object");
      t.set({ topic: "overview", station: at }, {
        ...ov,
        interrupted: i % 2,
        slackUsers: [`U${i}`],
      });
    }
    await t.host.time.pass(100);
  }
  const nonRowDelta = workSince(from);
  assert.equal(made.get("pick") ?? 0, 0, "non-row volatile overview ticks must not remake pick");
  assert.equal(made.get("newChat") ?? 0, 0, "non-row volatile overview ticks must not remake newChat");
  assert.equal(made.get("stationPart") ?? 0, 0, "non-row volatile overview ticks must not remake profiles/machineLogins stationPart");
  assert.equal(nonRowDelta.profiledParts, 0, "no profiled part decorated on volatile ticks");
  assert.equal(nonRowDelta.models, 0, "no station models recomputed on volatile ticks");

  // Row volatile overview ticks (counts.running): stations/newChat update, while pick, stationPart, and models stay idle.
  made.clear();
  const fromCounts = { ...work };
  for (let i = 1; i <= 10; i++) {
    for (const at of UP) {
      const ov = t.data.shared({ topic: "overview", station: at }) as J;
      t.set({ topic: "overview", station: at }, {
        ...ov,
        counts: { ...(ov.counts ?? {}), running: i },
      });
    }
    await t.host.time.pass(100);
  }
  const countsDelta = workSince(fromCounts);
  assert.equal(made.get("pick") ?? 0, 0, "counts.running ticks must not remake pick");
  assert.equal(made.get("stationPart") ?? 0, 0, "counts.running ticks must not remake profiles/machineLogins stationPart");
  assert.equal(countsDelta.profiledParts, 0, "no profiled part decorated on counts.running ticks");
  assert.equal(countsDelta.models, 0, "no station models recomputed on counts.running ticks");
  assert.deepEqual(t.store.get(PICK), pickBefore);
  assert.deepEqual(t.store.get(profilesPart), profilesBefore);
  assert.deepEqual(t.store.get(loginsPart), loginsBefore);

  // Turning sharing off on another station must still propagate to pick.
  const other = UP.find((at) => at !== CHAT.station)!;
  const otherOv = t.data.shared({ topic: "overview", station: other }) as J;
  assert.equal(otherOv.sharing, true);
  t.set({ topic: "overview", station: other }, { ...otherOv, sharing: false });
  await t.host.time.pass(100);
  assert.ok((made.get("pick") ?? 0) > 0, "sharing change must update pick");

  // On a fresh core over the persisted DB, stationPart(profiles/machineLogins) reads only overviewFit + overviewProfiled.
  t.store.runner.shutdown();
  const fresh = setup({ all: true, host: t.host });
  const freshFrom = { ...work };
  fresh.store.subscribe(1, 1, profilesPart, true);
  fresh.store.subscribe(1, 2, loginsPart, true);
  await fresh.host.time.pass(100);
  const freshDelta = workSince(freshFrom);
  assert.equal(freshDelta.overviewsRead, 0, "cold stationPart(profiles/machineLogins) must not read whole overview");
  assert.equal(freshDelta.overviews, 0, "cold stationPart(profiles/machineLogins) must not decorate whole overview");
  assert.equal(freshDelta.profiledParts, 1, "profiles and machineLogins share one profiled decoration");
  assert.deepEqual((fresh.store.get(profilesPart) as J[]).map((p: J) => p.id), profilesBefore.map((p: J) => p.id));
  assert.deepEqual(
    (fresh.store.get(loginsPart) as J[]).map((l: J) => [l.runtime, l.email, l.offered, l.planText]),
    loginsBefore.map((l: J) => [l.runtime, l.email, l.offered, l.planText]),
  );
});

test("session_and_connect_pick_isolate_volatile_overviews_cache_models_and_record_pick_make", async () => {
  let clock = 1000;
  spentClock(() => (clock += 2));
  try {
    const { t, choose, made } = await opened();
    const ov0 = t.data.shared({ topic: "overview", station: CHAT.station }) as J;
    t.set({ topic: "overview", station: CHAT.station }, {
      ...ov0,
      sessionRuntimeChange: true,
      connectRuntimeChange: true,
    });
    await t.host.time.pass(100);

    const sessionPick: Topic = { topic: "pick", station: CHAT.station, of: `session:${CHAT.keys[0]}` };
    const connectId = ov0.connects?.[0]?.id;
    assert.ok(typeof connectId === "string" && connectId !== "", "fixture has a connect");
    const connectPick: Topic = { topic: "pick", station: CHAT.station, of: `connect:${connectId}` };
    const connectNewPick: Topic = { topic: "pick", station: CHAT.station, of: "connect-new:slack" };

    const spentBefore = spent["pick.make"] ?? 0;
    t.store.subscribe(1, 5, sessionPick, true);
    t.store.subscribe(1, 6, connectPick, true);
    t.store.subscribe(1, 7, connectNewPick, true);
    await t.host.time.pass(100);
    assert.ok((spent["pick.make"] ?? 0) > spentBefore, "pick.make timing recorded");
    assert.ok(((t.store.get(sessionPick) as J)?.options?.length ?? 0) > 0);
    assert.ok(((t.store.get(connectPick) as J)?.options?.length ?? 0) > 0);
    assert.ok(((t.store.get(connectNewPick) as J)?.options?.length ?? 0) > 0);

    // Volatile ticks on all stations must not wake session/connect/connectNew picks.
    made.clear();
    const from = { ...work };
    for (let i = 1; i <= 5; i++) {
      for (const at of UP) {
        const ov = t.data.shared({ topic: "overview", station: at }) as J;
        t.set({ topic: "overview", station: at }, {
          ...ov,
          counts: { ...(ov.counts ?? {}), running: 100 + i },
          interrupted: i,
        });
      }
      await t.host.time.pass(100);
    }
    assert.equal(made.get("pick") ?? 0, 0, "volatile ticks must not remake session/connect/connectNew picks");
    assert.equal(workSince(from).models, 0, "no models recomputed on volatile ticks");

    // Draft edits on session and connectNew reuse cached stationModels.
    const draftFrom = { ...work };
    choose.set(CHAT.station, `session:${CHAT.keys[0]}`, { effort: "high" });
    choose.set(CHAT.station, "connect-new:slack", { effort: "low" });
    choose.set(CHAT.station, `connect:${connectId}`, { effort: "medium" });
    await t.host.time.pass(100);
    assert.equal(workSince(draftFrom).models, 0, "draft edits reuse cached stationModels");

    // Non-volatile model fields (accountSubsets, profiles) must still wake pick and match SQL overviewProfiled.
    made.clear();
    const ovBefore = t.data.shared({ topic: "overview", station: CHAT.station }) as J;
    t.set({ topic: "overview", station: CHAT.station }, {
      ...ovBefore,
      accountSubsets: !ovBefore.accountSubsets,
      sharing: !ovBefore.sharing,
    });
    await t.host.time.pass(100);
    assert.ok((made.get("pick") ?? 0) >= 1, "accountSubsets/sharing change must wake pick");
    const memProfiled = t.data.overviewProfiled(CHAT.station);
    t.store.runner.shutdown();
    const fresh = setup({ all: true, host: t.host });
    const sqlProfiled = fresh.data.overviewProfiled(CHAT.station);
    assert.deepEqual(memProfiled, sqlProfiled, "in-memory overviewProfiled projection must equal SQL column");
  } finally {
    spentClock(() => 0);
  }
});

test("other_station_quota_ticks_do_not_wake_pick_and_cold_open_skips_lent_models", async () => {
  // Cold open with otherStations=false makes only the local station's models (0 lent models()).
  let coldChoose: Choose | undefined;
  const cold = setup({ all: true, owners: ({ host, store, data, views }) => [(coldChoose = new Choose({ store, data, now: () => host.nowMs(), agent: (s, k) => views.agent(s, k) }))] });
  const base = cold.host.nowMs();
  for (const [table, k, value] of records(base)) cold.data.put(table, k, value);
  for (const [topic, value] of [...fixture(base, OPENS), ...more(base)]) cold.set(topic, value);
  await cold.host.time.pass(100);
  const coldFrom = { ...work };
  cold.store.subscribe(1, 1, PICK, true);
  await cold.host.time.pass(100);
  const coldPick = cold.store.get(PICK) as J;
  assert.equal(coldPick.otherStations, false, "cold pick still detects borrowable models without building lent options");
  assert.equal(workSince(coldFrom).models, 1, "cold pick with otherStations=false runs models() only once (local station)");
  assert.ok(coldPick.options.every((o: J) => o.availability !== "borrowable"), "cold pick lists only local options");

  // Track recomputes on the opened workspace.
  const made = new Map<string, number>();
  const origCompute = cold.router.compute.bind(cold.router);
  cold.router.compute = (topic) => {
    made.set(topic.topic, (made.get(topic.topic) ?? 0) + 1);
    return origCompute(topic);
  };

  // Normal quota ticks (<100%, checkedAt, resetsAt) on other stations must NOT wake pick or run models().
  const otherStations = UP.filter((at) => at !== CHAT.station);
  assert.ok(otherStations.length > 0);
  const tickFrom = { ...work };
  for (let i = 1; i <= 15; i++) {
    for (const at of otherStations) {
      const ov = cold.data.shared({ topic: "overview", station: at }) as J;
      const nextProfiles = (ov.profiles ?? []).map((p: J) => {
        if (!p.quota || p.quota.state !== "ok" || !Array.isArray(p.quota.windows) || p.quota.windows.length === 0) return p;
        // Skip already-exhausted windows so we test strictly non-exhausted (<100%) quota ticks while keeping plan intact.
        if (p.quota.windows.some((w: J) => typeof w.usedPercent === "number" && w.usedPercent >= 100)) return p;
        return {
          ...p,
          quota: {
            ...p.quota,
            checkedAt: base + i * 1000,
            windows: p.quota.windows.map((w: J, wi: number) => ({
              ...w,
              usedPercent: 10 + ((i * 5 + wi * 7) % 85),
              resetsAt: base + 3600_000 + i * 1000,
            })),
          },
        };
      });
      cold.set({ topic: "overview", station: at }, { ...ov, profiles: nextProfiles });
    }
    await cold.host.time.pass(100);
  }
  assert.equal(made.get("pick") ?? 0, 0, "other-station non-exhausted quota ticks must not wake pick");
  assert.equal(workSince(tickFrom).models, 0, "other-station non-exhausted quota ticks must not call models()");

  // Open otherStations=true, find a borrowable model, and verify crossing 100% exhaustion + overageCredits + plan change DO wake pick.
  coldChoose!.set(CHAT.station, "new", { otherStations: true });
  await cold.host.time.pass(100);
  const expanded = cold.store.get(PICK) as J;
  const borrowed = (expanded.options as J[]).find((o) => o.availability === "borrowable");
  assert.ok(borrowed, "expanded panel lists borrowable models");
  // Find which other station lends `borrowed.model`.
  const lender = otherStations.find((at) => {
    const ov = cold.data.shared({ topic: "overview", station: at }) as J;
    return ov.sharing === true && (ov.profiles ?? []).some((p: J) => p.enabled !== false && (p.models ?? []).includes(borrowed.model));
  })!;
  assert.ok(lender, "found lender station");

  // 1) Exhausting lender profile (usedPercent -> 100) wakes pick and marks borrowed option spent.
  made.clear();
  const lenderOv = cold.data.shared({ topic: "overview", station: lender }) as J;
  cold.set({ topic: "overview", station: lender }, {
    ...lenderOv,
    profiles: lenderOv.profiles.map((p: J) => ({
      ...p,
      quota: { state: "ok", checkedAt: base + 99_000, windows: [{ label: "5 小时", usedPercent: 100, resetsAt: base + 7200_000 }] },
    })),
  });
  await cold.host.time.pass(100);
  assert.ok((made.get("pick") ?? 0) >= 1, "crossing usedPercent >= 100 on lender wakes pick");
  const afterExhaust = (cold.store.get(PICK) as J).options.find((o: J) => o.model === borrowed.model);
  assert.ok(afterExhaust?.spent, "exhausted borrowable model reports spent");

  // 2) Adding overageCredits clears exhaustion and wakes pick.
  made.clear();
  const lenderOv2 = cold.data.shared({ topic: "overview", station: lender }) as J;
  cold.set({ topic: "overview", station: lender }, {
    ...lenderOv2,
    profiles: lenderOv2.profiles.map((p: J) => ({
      ...p,
      quota: {
        state: "ok",
        checkedAt: base + 100_000,
        credits: { hasCredits: true, unlimited: true },
        windows: [{ label: "5 小时", usedPercent: 100, resetsAt: base + 7200_000 }],
      },
    })),
  });
  await cold.host.time.pass(100);
  assert.ok((made.get("pick") ?? 0) >= 1, "overageCredits change on lender wakes pick");
  const afterCredits = (cold.store.get(PICK) as J).options.find((o: J) => o.model === borrowed.model);
  assert.equal(afterCredits?.spent ?? null, null, "overageCredits clears spent on borrowable model");

  // 3) Drafting a borrowable model then hiding otherStations still allows choose.borrow() via preserved borrowOption.
  coldChoose!.set(CHAT.station, "new", { model: borrowed.model });
  coldChoose!.set(CHAT.station, "new", { otherStations: false });
  await cold.host.time.pass(100);
  const borrowReq = coldChoose!.borrow(CHAT.station, "new");
  assert.ok(borrowReq && borrowReq.op, "choose.borrow() succeeds via preserved borrowOption even with stripped PickView.options");

  // 4) Additional must-wake mutations on lender: check.plan (planText), share.allow, scoped 100% exhaustion, models change, enabled toggle.
  const mutateLender = async (label: string, edit: (ov: J) => J) => {
    made.clear();
    const cur = cold.data.shared({ topic: "overview", station: lender }) as J;
    cold.set({ topic: "overview", station: lender }, edit(cur));
    await cold.host.time.pass(100);
    assert.ok((made.get("pick") ?? 0) >= 1, `${label} on lender must wake pick`);
  };
  await mutateLender("check.plan change", (ov) => ({
    ...ov,
    profiles: ov.profiles.map((p: J) => ({ ...p, check: { ...(p.check ?? {}), state: "ok", plan: "ultra", checkedAt: base + 200_000 } })),
  }));
  const lenderId = lender.split("/")[1]!;
  const chatStationId = CHAT.station.split("/")[1]!;
  await mutateLender("share.allow change", (ov) => ({
    ...ov,
    profiles: ov.profiles.map((p: J) => ({
      ...p,
      share: { ...(p.share ?? { id: "sh-test", role: "host", host: lenderId }), allow: [chatStationId, "st-extra"] },
    })),
  }));
  await mutateLender("scoped 100% exhaustion", (ov) => ({
    ...ov,
    profiles: ov.profiles.map((p: J) => ({
      ...p,
      quota: {
        state: "ok",
        checkedAt: base + 210_000,
        windows: [{ scope: "gemini", usedPercent: 20, resetsAt: base + 7200_000 }],
        scoped: [{ scope: borrowed.model, usedPercent: 100, resetsAt: base + 7200_000 }],
      },
    })),
  }));
  await mutateLender("models change", (ov) => ({
    ...ov,
    profiles: ov.profiles.map((p: J) => ({ ...p, models: [...(p.models ?? []), "zz-extra-borrow-model"] })),
  }));
  await mutateLender("enabled toggle", (ov) => ({
    ...ov,
    profiles: ov.profiles.map((p: J, idx: number) => (idx === 0 ? { ...p, enabled: false } : p)),
  }));

  // 5) Invariant: borrowable() over full station overviews deepEquals borrowable() over projectBorrowOverview() (including borrow + spent).
  cold.store.subscribe(99, 1, { topic: "stationsWhole", scope: "ws" }, true);
  await cold.host.time.pass(100);
  const whole = cold.store.get({ topic: "stationsWhole", scope: "ws" }) as J[];
  const ownOv = cold.store.get({ topic: "overview", station: CHAT.station });
  const now = cold.host.nowMs();
  const own = models(ownOv, now);
  const fullBorrowed = borrowable(whole, CHAT.station, own, null, now);
  const projectedStations = whole.map((s) => ({
    ...s,
    overview: s.overview ? projectBorrowOverview(s.overview.sharing === true, s.overview.profiles) : null,
  }));
  const projectedBorrowed = borrowable(projectedStations, CHAT.station, own, null, now);
  assert.ok(fullBorrowed.length > 0, "fixture has borrowable models for projection invariant");
  assert.deepEqual(JSON.parse(JSON.stringify(projectedBorrowed)), JSON.parse(JSON.stringify(fullBorrowed)), "projectBorrowOverview preserves full borrowable() output (including borrow and spent)");
});
