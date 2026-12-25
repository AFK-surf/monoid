import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Accounts, type AccountsDeps } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { isClaudeGroveDisabledOnDisk, markClaudeGroveDisabledOnDisk } from "../src/accounts/profiles.ts";
import { parseQuotaRetryAfterMs } from "../src/accounts/quota.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { temp } from "./accounts-fakes.ts";
import { settle, testClock } from "./hub-fakes.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const BASE = 1_800_000_000_000;

function makeRig(
  t: TestContext,
  opts: {
    profiles: unknown[];
    check?: AccountsDeps["check"];
    quota?: AccountsDeps["quota"];
    random?: () => number;
    following?: () => boolean;
    checkOnStart?: boolean;
    seedStatus?: (store: Store) => void;
  },
) {
  const data = temp("claude-pacing");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: opts.profiles, connects: [] }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  const store = Store.open(":memory:", null);
  opts.seedStatus?.(store);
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
    checkOnStart: opts.checkOnStart ?? false,
    check: opts.check ?? (async () => ({ state: "ok", detail: "ok", models: [], checkedAt: now() })),
    quota: opts.quota ?? null,
    resetQuota: null,
    discover: async () => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: "" }) as any,
  });
  t.after(async () => {
    await accounts.close();
    store.close();
  });
  return { accounts, time, now, data, store };
}

test("Claude usage pacing spans [30m, 60m] for random=0, 0.5, 1 while Codex keeps 5m", async (t) => {
  for (const [sample, expectedMin] of [[0, 30], [0.5, 45], [1, 60]] as const) {
    const claudeTimes: number[] = [];
    const codexTimes: number[] = [];
    const { accounts, time, now } = makeRig(t, {
      profiles: [
        { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
        { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "subscription" } },
      ],
      random: () => sample,
      quota: async (p) => {
        if (p.id === "cc") claudeTimes.push((now() - BASE) / MIN);
        else codexTimes.push((now() - BASE) / MIN);
        return { state: "ok", windows: [{ label: "5h", usedPercent: 10, resetsAt: null }], detail: null, checkedAt: now() };
      },
    });
    await time.adjust(BASE);
    accounts.followed();
    await settle();
    assert.deepEqual(claudeTimes, [0], `sample=${sample}: initial poll at t=0`);
    assert.deepEqual(codexTimes, [0]);

    // Advance 5m: Codex polls again on its 5m cadence; Claude does not.
    await time.adjust(5 * MIN);
    accounts.refreshQuotas(false);
    await settle();
    assert.deepEqual(codexTimes, [0, 5], `sample=${sample}: Codex keeps 5m cadence`);
    assert.deepEqual(claudeTimes, [0], `sample=${sample}: Claude does not poll at 5m`);

    // Just before expectedMin: still no Claude poll.
    await time.adjust((expectedMin - 5) * MIN - 1);
    await settle();
    assert.deepEqual(claudeTimes, [0], `sample=${sample}: no poll before ${expectedMin}m`);

    // At expectedMin: Claude self-rescheduled timer fires.
    await time.adjust(1);
    await settle();
    assert.deepEqual(claudeTimes, [0, expectedMin], `sample=${sample}: Claude polls at ${expectedMin}m`);
  }
});

test("Multiple Claude accounts Fisher-Yates stagger across 45m on follow and re-stagger on wake", async (t) => {
  const hits: { id: string; atMin: number }[] = [];
  let isFollowing = true;
  const { accounts, time, now } = makeRig(t, {
    profiles: Array.from({ length: 6 }, (_, i) => ({
      id: `cc${i}`, name: `Claude ${i}`, runtime: "claude", home: `homes/cc${i}`, access: { kind: "subscription" },
    })),
    random: () => 0.25,
    following: () => isFollowing,
    quota: async (p) => {
      hits.push({ id: p.id, atMin: (now() - BASE) / MIN });
      return { state: "ok", windows: [], detail: null, checkedAt: now() };
    },
  });
  await time.adjust(BASE);
  accounts.followed();
  await settle();
  // Only 1 account fires synchronously at t=0; the other 5 are staggered across 45m.
  assert.equal(hits.length, 1, "not a synchronized burst at t=0");

  await time.adjust(45 * MIN);
  await settle();
  const firstById = new Map<string, number>();
  for (const h of hits) if (!firstById.has(h.id)) firstById.set(h.id, h.atMin);
  assert.equal(firstById.size, 6, "all 6 accounts polled across the 45m window");
  assert.equal(new Set(firstById.values()).size, 6, "every account received a distinct staggered slot");

  // Simulate idle/unfollowed period > 60m, then wake (`followed()`): re-staggers instead of bursting all 6.
  isFollowing = false;
  await time.adjust(90 * MIN);
  await settle();
  hits.length = 0;
  isFollowing = true;
  accounts.followed();
  await settle();
  assert.equal(hits.length, 1, "wake after idle re-staggers instead of bursting all 6 accounts");
});

test("parseQuotaRetryAfterMs parses delta-seconds, HTTP-date, clamps to 24h, and rejects invalid values", () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0);
  assert.equal(parseQuotaRetryAfterMs("120", now), 120_000);
  assert.equal(parseQuotaRetryAfterMs("0", now), 0);
  assert.equal(parseQuotaRetryAfterMs("999999", now), 24 * HOUR);
  assert.equal(parseQuotaRetryAfterMs("Fri, 25 Dec 2026 12:15:00 GMT", now), 15 * MIN);
  assert.equal(parseQuotaRetryAfterMs("Fri, 25 Dec 2026 11:00:00 GMT", now), 0);
  assert.equal(parseQuotaRetryAfterMs("Sun, 27 Dec 2026 12:00:00 GMT", now), 24 * HOUR);
  assert.equal(parseQuotaRetryAfterMs("garbage", now), undefined);
  assert.equal(parseQuotaRetryAfterMs(null, now), undefined);
});

test("Claude 429/5xx backoff escalates 30m -> 60m -> 120m -> 240m -> 360m cap with ±20% jitter, honors Retry-After, and manual refresh clears it", async (t) => {
  const callTimes: number[] = [];
  let nextRetryAfterMs: number | undefined;
  let mode: "ok" | "unanswered" = "ok";
  // random = 0.5 -> 0% jitter for deterministic ladder verification.
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
    random: () => 0.5,
    quota: async () => {
      callTimes.push((now() - BASE) / MIN);
      if (mode === "unanswered") {
        return {
          state: "unavailable",
          windows: [],
          detail: "rate limited",
          checkedAt: now(),
          unanswered: true,
          ...(nextRetryAfterMs !== undefined ? { retryAfterMs: nextRetryAfterMs } : {}),
        };
      }
      return { state: "ok", windows: [], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(BASE);
  await accounts.refreshQuota("cc");
  callTimes.length = 0;

  // Trigger 6 consecutive unanswered failures via Claude's self-rescheduled timers:
  // t=45m (streak 1 -> +30m = 75m), 75m (streak 2 -> +60m = 135m), 135m (streak 3 -> +120m = 255m),
  // 255m (streak 4 -> +240m = 495m), 495m (streak 5 -> +360m = 855m), 855m (streak 6 -> +360m = 1215m).
  mode = "unanswered";
  await time.adjust(900 * MIN);
  await settle();
  assert.deepEqual(callTimes, [45, 75, 135, 255, 495, 855]);

  // Manual refresh clears backoff and immediately recovers.
  mode = "ok";
  callTimes.length = 0;
  await time.adjust(5 * MIN); // t = 905m (well inside the 360m backoff)
  await accounts.askedQuota("cc");
  assert.deepEqual(callTimes, [905]);
  assert.equal(accounts.health("cc").quota?.state, "ok");

  // Retry-After larger than backoff step (e.g. 90m > 30m step 1) wins via max(Retry-After, backoff).
  mode = "unanswered";
  nextRetryAfterMs = 90 * MIN;
  callTimes.length = 0;
  await time.adjust(45 * MIN); // fires at +45m -> returns retryAfterMs=90m
  await settle();
  assert.equal(callTimes.length, 1);
  const firstFailAt = callTimes[0]!;
  await time.adjust(89 * MIN);
  await settle();
  assert.equal(callTimes.length, 1, "respects Retry-After (90m) over 30m step-1 backoff");
  await time.adjust(1 * MIN);
  await settle();
  assert.equal(callTimes.length, 2);
  assert.equal(callTimes[1]! - firstFailAt, 90);
});

test("lentHealth (share.status) respects Claude 30m freshness floor and active backoff", async (t) => {
  let quotaCalls = 0;
  let unanswered = false;
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
    random: () => 0.5,
    following: () => false,
    quota: async () => {
      quotaCalls++;
      if (unanswered) {
        return { state: "unavailable", windows: [], detail: "429", checkedAt: now(), unanswered: true, retryAfterMs: 60 * MIN };
      }
      return { state: "ok", windows: [{ label: "5h", usedPercent: 15, resetsAt: null }], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(BASE);
  await accounts.lentHealth("cc");
  assert.equal(quotaCalls, 1);

  // At 5m and 29m: lentHealth must NOT bypass Claude's 30m freshness window.
  await time.adjust(5 * MIN);
  await accounts.lentHealth("cc");
  await time.adjust(24 * MIN);
  await accounts.lentHealth("cc");
  assert.equal(quotaCalls, 1, "lentHealth stays cached under 30m");

  // At 45m (past scheduled due): lentHealth refreshes, hits 429 with 60m Retry-After.
  unanswered = true;
  await time.adjust(16 * MIN);
  await accounts.lentHealth("cc");
  assert.equal(quotaCalls, 2);

  // During 60m backoff (at +35m): lentHealth must NOT re-probe.
  await time.adjust(35 * MIN);
  await accounts.lentHealth("cc");
  assert.equal(quotaCalls, 2, "lentHealth respects active Claude backoff");
});

test("CHECK_ON_START skips quotaPollingPaused accounts and staggers multiple Claude subscriptions", async (t) => {
  const checked: { id: string; at: number }[] = [];
  const { accounts, time, now } = makeRig(t, {
    profiles: [
      { id: "cc-paused", name: "Paused", runtime: "claude", home: "homes/cc-paused", access: { kind: "subscription" } },
      { id: "cc-blocked", name: "Blocked", runtime: "claude", home: "homes/cc-blocked", access: { kind: "subscription" } },
      { id: "cc-1", name: "Claude 1", runtime: "claude", home: "homes/cc-1", access: { kind: "subscription" } },
      { id: "cc-2", name: "Claude 2", runtime: "claude", home: "homes/cc-2", access: { kind: "subscription" } },
      { id: "cc-3", name: "Claude 3", runtime: "claude", home: "homes/cc-3", access: { kind: "subscription" } },
    ],
    checkOnStart: true,
    following: () => false,
    random: () => 0.25,
    seedStatus: (store) => {
      store.setProfileCheck("cc-paused", { state: "login", detail: "expired", models: null, checkedAt: 1000 });
      store.setProfileQuota("cc-blocked", { state: "blocked", windows: [], detail: "disabled", checkedAt: 1000 });
    },
    check: async (opts) => {
      checked.push({ id: opts.profile!.id, at: now() });
      return { state: "ok", detail: "ok", models: [], checkedAt: now() };
    },
  });

  accounts.start();
  // Let the CHECK_ON_START_MS fiber park on TestClock before advancing.
  await settle();
  // At 3s: only 1 of the 3 healthy Claude accounts starts immediately; paused/blocked are skipped.
  await time.adjust(3_000);
  await settle();
  assert.equal(checked.length, 1, "startup staggers multiple Claude accounts instead of bursting all 3");
  assert.ok(!checked.some((c) => c.id === "cc-paused" || c.id === "cc-blocked"), "paused accounts skipped on start");

  // Across the 60s startup stagger window, all 3 healthy accounts complete at distinct times.
  await time.adjust(60_000);
  await settle();
  assert.equal(checked.length, 3, "all 3 healthy Claude accounts checked across startup window");
  assert.equal(new Set(checked.map((c) => c.at)).size, 3, "distinct startup check timestamps");
  assert.ok(!checked.some((c) => c.id === "cc-paused" || c.id === "cc-blocked"), "paused accounts still skipped");
});

test("Claude signedOut on quota marks login directly without triggering a redundant check(recheck=true)", async (t) => {
  let checkCalls = 0;
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
    check: async () => {
      checkCalls++;
      return { state: "ok", detail: "ok", models: ["claude-opus-5-5"], checkedAt: now() };
    },
    quota: async () => ({
      state: "unavailable",
      windows: [],
      detail: "Claude 登录续期被拒绝（400），请重新登录",
      checkedAt: now(),
      signedOut: true,
    }),
  });

  await time.adjust(BASE);
  await accounts.check("cc");
  assert.equal(checkCalls, 1);
  assert.deepEqual(accounts.health("cc").check?.models, ["claude-opus-5-5"]);

  await accounts.refreshQuota("cc");
  await settle();
  assert.equal(checkCalls, 1, "no follow-up check(recheck=true) after Claude quota signedOut");
  assert.equal(accounts.health("cc").check?.state, "login");
  assert.deepEqual(accounts.health("cc").check?.models, ["claude-opus-5-5"], "kept models preserved");
});

test("disableClaudeGrove marker persists across restarts scoped by Anthropic origin", async () => {
  const home = temp("grove-marker");
  mkdirSync(home, { recursive: true });
  const origin = "https://api.anthropic.com";
  assert.equal(await isClaudeGroveDisabledOnDisk(home, origin), false);
  await markClaudeGroveDisabledOnDisk(home, origin);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, origin), true);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, "https://proxy.example.com"), false, "different origin does not match");
  assert.equal(readFileSync(join(home, ".stillfail-grove-disabled"), "utf8").trim(), origin);
});
