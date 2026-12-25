// FB-186: pause routine background quota polling after terminal auth expiry (`login` / `authRevoked` / `codexRevoked`)
// or provider block (`blocked`), and apply 5m -> 15m -> 30m -> 60m exponential backoff on consecutive `unanswered` reads
// on the existing polling tick without adding timers.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Accounts, type AccountsDeps } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import type { ProfileCheck, ProfileQuota } from "../src/accounts/profiles.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { temp } from "./accounts-fakes.ts";
import { settle, testClock } from "./hub-fakes.ts";

const MIN = 60_000;

function makeRig(
  t: TestContext,
  opts: {
    profiles: unknown[];
    check?: AccountsDeps["check"];
    quota?: AccountsDeps["quota"];
    shared?: AccountsDeps["shared"];
    random?: () => number;
    following?: () => boolean;
  },
) {
  const data = temp("fb186");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: opts.profiles, connects: [] }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  const store = Store.open(":memory:", null);
  const time = testClock();
  const now = () => time.clock.currentTimeMillisUnsafe();
  const accounts = new Accounts({
    data,
    store,
    config,
    machine: null,
    clock: time.clock,
    random: opts.random ?? (() => 0.5),
    following: opts.following ?? (() => true),
    checkOnStart: false,
    check: opts.check ?? (async () => ({ state: "ok", detail: "ok", models: [], checkedAt: now() })),
    quota: opts.quota ?? null,
    resetQuota: null,
    discover: async () => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: "" }) as any,
    shared: opts.shared,
  });
  t.after(async () => {
    await accounts.close();
    store.close();
  });
  return { accounts, time, now, data };
}

test("FB-186: terminal signedOut (login) pauses routine background polling for Claude and Agy subscriptions", async (t) => {
  const calls: string[] = [];
  let claudeSignedOut = false;
  let agySignedOut = false;
  const { accounts, time, now } = makeRig(t, {
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
      { id: "ag", name: "Agy", runtime: "agy", home: "homes/ag", access: { kind: "subscription" } },
    ],
    check: async (opts) => {
      if (opts.profile?.id === "cc" && claudeSignedOut) {
        return { state: "login", detail: "登录已过期或失效", models: null, checkedAt: now() };
      }
      return { state: "ok", detail: "ok", models: [], checkedAt: now() };
    },
    quota: async (p) => {
      calls.push(p.id);
      if (p.id === "cc" && claudeSignedOut) {
        return { state: "unavailable", windows: [], detail: "Claude 登录续期被拒绝（400），请重新登录", checkedAt: now(), signedOut: true };
      }
      if (p.id === "ag" && agySignedOut) {
        return { state: "unavailable", windows: [], detail: "登录已过期或失效", checkedAt: now(), signedOut: true };
      }
      return { state: "ok", windows: [{ label: "5 小时", usedPercent: 10, resetsAt: null }], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(1_800_000_000_000);
  await accounts.check("cc");
  await accounts.check("ag");
  await accounts.refreshQuota("cc");
  await accounts.refreshQuota("ag");
  await settle();
  calls.length = 0;

  // Both accounts hit terminal signedOut.
  claudeSignedOut = true;
  agySignedOut = true;
  await time.adjust(45 * MIN);
  accounts.refreshQuotas(false);
  await settle();
  assert.equal(accounts.health("cc").check?.state, "login");
  assert.equal(accounts.health("ag").check?.state, "login");
  const afterExpireCalls = calls.length;
  assert.ok(afterExpireCalls >= 1);

  // Subsequent routine rounds (including Agy self-reschedule timers) must make ZERO provider calls.
  for (let i = 0; i < 6; i++) {
    await time.adjust(5 * MIN);
    accounts.refreshQuotas(false);
    await settle();
  }
  assert.equal(calls.length, afterExpireCalls, "no routine quota calls or OAuth refreshes while in login state");

  // Manual refresh penetrates the circuit breaker and resumes routine polling once healthy again.
  claudeSignedOut = false;
  agySignedOut = false;
  await accounts.askedQuota("cc");
  await accounts.askedQuota("ag");
  await settle();
  assert.equal(accounts.health("cc").quota?.state, "ok");
  assert.equal(accounts.health("cc").check?.state, "ok");
  assert.equal(accounts.health("ag").quota?.state, "ok");
  assert.equal(accounts.health("ag").check?.state, "ok");

  calls.length = 0;
  await time.adjust(5 * MIN);
  accounts.refreshQuotas(false);
  await settle();
  assert.ok(calls.includes("ag"), "Agy routine polling resumes after recovery");
  assert.ok(!calls.includes("cc"), "Claude respects its 45m pacing cadence after recovery");
  await time.adjust(40 * MIN);
  accounts.refreshQuotas(false);
  await settle();
  assert.ok(calls.includes("cc"), "Claude routine polling resumes on its 45m cadence after recovery");
});

test("FB-186: provider blocked (403 suspended and restricted) pauses routine polling until manual refresh or re-enable", async (t) => {
  const calls: string[] = [];
  let ccBlocked = true;
  let agBlocked = true;
  const { accounts, time, now } = makeRig(t, {
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
      { id: "ag", name: "Agy", runtime: "agy", home: "homes/ag", access: { kind: "subscription" } },
    ],
    quota: async (p) => {
      calls.push(p.id);
      if (p.id === "cc" && ccBlocked) {
        return { state: "blocked", windows: [], detail: "This organization has been disabled.", checkedAt: now() };
      }
      if (p.id === "ag" && agBlocked) {
        return { state: "blocked", restricted: true, windows: [], detail: "Verify your account", checkedAt: now() };
      }
      return { state: "ok", windows: [{ label: "5 小时", usedPercent: 5, resetsAt: null }], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(1_800_000_000_000);
  await accounts.refreshQuota("cc");
  await accounts.refreshQuota("ag");
  await settle();
  assert.equal(accounts.health("cc").quota?.state, "blocked");
  assert.equal(accounts.health("ag").quota?.state, "blocked");
  calls.length = 0;

  for (let i = 0; i < 6; i++) {
    await time.adjust(5 * MIN);
    accounts.refreshQuotas(false);
    await settle();
  }
  assert.equal(calls.length, 0, "blocked profiles are skipped on routine background rounds");

  // Re-enabling a disabled profile or manual refresh penetrates and recovers.
  ccBlocked = false;
  agBlocked = false;
  const owner = { sub: "u1", email: "owner@example.com", name: "Owner", role: "owner", workspace: "ws1", home: true, device: "d1" } as any;
  await accounts.putProfile("cc", { enabled: false }, owner, "en");
  await accounts.putProfile("cc", { enabled: true }, owner, "en");
  await settle();
  assert.equal(accounts.health("cc").quota?.state, "ok", "re-enabling reads quota and recovers");

  await accounts.askedQuota("ag");
  await settle();
  assert.equal(accounts.health("ag").quota?.state, "ok", "manual refresh clears restricted block");

  calls.splice(0);
  await time.adjust(5 * MIN);
  accounts.refreshQuotas(false);
  await settle();
  assert.ok(calls.includes("ag"));
  await time.adjust(40 * MIN);
  accounts.refreshQuotas(false);
  await settle();
  assert.ok(calls.includes("cc"));
});

test("FB-186: consecutive unanswered reads back off 5m -> 15m -> 30m -> 60m cap, preserve 30m standing ok, and reset on answer or manual refresh", async (t) => {
  const callTimes: number[] = [];
  let mode: "ok" | "unanswered" = "ok";
  const base = 1_800_000_000_000;
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "subscription" } }],
    quota: async () => {
      callTimes.push((now() - base) / MIN);
      if (mode === "unanswered") {
        return { state: "unavailable", windows: [], detail: "无法连接服务商，请检查此 station 的网络或代理", checkedAt: now(), unanswered: true };
      }
      return { state: "ok", windows: [{ label: "5 小时", usedPercent: 20, resetsAt: null }], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(base);
  // t = 0m: initial ok reading.
  await accounts.refreshQuota("cx");
  assert.equal(accounts.health("cx").quota?.state, "ok");
  callTimes.length = 0;

  // Network goes down; tick every 5 minutes for 180 minutes.
  mode = "unanswered";
  for (let m = 5; m <= 180; m += 5) {
    await time.adjust(5 * MIN);
    accounts.refreshQuotas(false);
    await settle();
    if (m === 25) {
      // At 25m (< 30m QUOTA_STANDS_MS), previous ok reading still stands.
      assert.equal(accounts.health("cx").quota?.state, "ok", "previous ok still stands at 25m");
    }
    if (m === 55) {
      // At 55m (>= 30m QUOTA_STANDS_MS), unanswered reading transitions to unavailable.
      assert.equal(accounts.health("cx").quota?.state, "unavailable", "transitions to unavailable once standing expires");
    }
  }
  // Exact poll schedule: 5m (streak 1 -> +5m=10m), 10m (streak 2 -> +15m=25m), 25m (streak 3 -> +30m=55m),
  // 55m (streak 4 -> +60m=115m), 115m (streak 5 -> +60m=175m), 175m (streak 6 -> +60m=235m).
  assert.deepEqual(callTimes, [5, 10, 25, 55, 115, 175]);

  // Manual refresh clears backoff and penetrates immediately; recovery restores normal 5m cadence.
  mode = "ok";
  callTimes.length = 0;
  await time.adjust(5 * MIN); // t = 185m (well inside the 60m backoff window)
  await accounts.askedQuota("cx");
  assert.equal(accounts.health("cx").quota?.state, "ok");
  assert.deepEqual(callTimes, [185]);

  await time.adjust(5 * MIN); // t = 190m
  accounts.refreshQuotas(false);
  await settle();
  assert.deepEqual(callTimes, [185, 190], "normal 5m cadence resumes immediately after recovery");
});

test("FB-186: local Agy consecutive unanswered reads stretch self-reschedule delay 5m -> 15m -> 30m -> 60m", async (t) => {
  const agyTimes: number[] = [];
  const base = 1_800_000_000_000;
  // random = 0.5 -> jitter = floor(0.5 * 90001) - 45000 = 0ms for exact deterministic checks.
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "ag", name: "Agy", runtime: "agy", home: "homes/ag", access: { kind: "subscription" } }],
    random: () => 0.5,
    quota: async () => {
      agyTimes.push((now() - base) / MIN);
      return { state: "unavailable", windows: [], detail: "network down", checkedAt: now(), unanswered: true };
    },
  });

  await time.adjust(base);
  accounts.followed();
  await settle();
  // Advance 120 minutes in 5m increments; agy's own reschedule timers drive the polls.
  for (let m = 5; m <= 120; m += 5) {
    await time.adjust(5 * MIN);
    accounts.refreshQuotas(false);
    await settle();
  }
  // 0m (streak 1 -> +5m=5m), 5m (streak 2 -> +15m=20m), 20m (streak 3 -> +30m=50m), 50m (streak 4 -> +60m=110m), 110m (streak 5 -> +60m=170m).
  assert.deepEqual(agyTimes, [0, 5, 20, 50, 110]);
});

test("FB-186: borrowed subscriptions are not locally circuit-broken so host recovery still propagates", async (t) => {
  let hostCalls = 0;
  let hostState: "login" | "ok" = "login";
  const base = 1_800_000_000_000;
  const { accounts, time, now } = makeRig(t, {
    profiles: [
      {
        id: "sh-1",
        name: "Borrowed Claude",
        runtime: "claude",
        home: "homes/sh-1",
        access: { kind: "subscription" },
        share: { borrowed: true, host: "host-a", id: "share-1" },
      },
    ],
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: now() }),
    shared: {
      status: async () => {
        hostCalls++;
        if (hostState === "login") {
          return {
            check: { state: "login", detail: "over", models: null, checkedAt: now() } as ProfileCheck,
            quota: { state: "unavailable", windows: [], detail: "over", checkedAt: now() } as ProfileQuota,
          };
        }
        return {
          check: { state: "ok", detail: "ok", models: null, checkedAt: now() } as ProfileCheck,
          quota: { state: "ok", windows: [{ label: "5 小时", usedPercent: 0, resetsAt: null }], detail: null, checkedAt: now() } as ProfileQuota,
        };
      },
      view: () => null,
      hostName: () => "Host A",
    },
  });

  await time.adjust(base);
  await accounts.refreshQuota("sh-1");
  assert.equal(accounts.health("sh-1").check?.state, "login");
  const before = hostCalls;

  hostState = "ok";
  await time.adjust(5 * MIN);
  accounts.refreshQuotas(false);
  await settle();
  assert.ok(hostCalls > before, "borrowed profile still queries its host on routine round");
  assert.equal(accounts.health("sh-1").check?.state, "ok");
});

test("FB-186: a stale-generation Agy askQuota finishing after a newer sign-in does not cancel the newer generation's scheduled poll", async (t) => {
  const base = 1_800_000_000_000;
  let calls = 0;
  const g1Gate = Promise.withResolvers<void>();
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "ag", name: "Agy", runtime: "agy", home: "homes/ag", access: { kind: "subscription" } }],
    random: () => 0.5,
    quota: async () => {
      calls++;
      if (calls === 1) await g1Gate.promise;
      return { state: "ok", windows: [{ label: "5 小时", usedPercent: 5, resetsAt: null }], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(base);
  // Start G1 quota read and hold it in flight.
  const g1 = (accounts as any).askQuota("ag", true, false);
  await settle();
  assert.equal(calls, 1, "G1 quota read is in flight");

  // Simulate re-login advancing loginGeneration to G2 and a newer-generation schedule already armed.
  (accounts as any).loginGeneration.set("ag", 1);
  (accounts as any).scheduleAgyQuota("ag", 5 * MIN, true);
  assert.ok((accounts as any).agyQuotaDueAt.has("ag"), "G2 schedule is armed");

  // Now let stale G1 finish; its finally must NOT cancel G2's agyQuotaDueAt.
  g1Gate.resolve();
  await g1;
  assert.ok((accounts as any).agyQuotaDueAt.has("ag"), "stale G1 completion must preserve G2 agyQuotaDueAt");

  // Advancing 5m must fire the G2 scheduled poll.
  await time.adjust(5 * MIN);
  await settle();
  assert.equal(calls, 2, "G2 scheduled poll still fires after stale G1 completes");
});
