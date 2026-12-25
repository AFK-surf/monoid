import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Accounts, type AccountsDeps } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import {
  CLAUDE_GROVE_BACKOFF_MS,
  claudeGroveAccountFingerprint,
  claudeGroveCacheKey,
  claudeGroveSkipBackground,
  clearClaudeGroveDisabled,
  isClaudeGroveDisabledOnDisk,
  isClaudeGroveSkipped,
  markClaudeGroveDisabledOnDisk,
  recordClaudeGroveOutcome,
} from "../src/accounts/profiles.ts";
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

test("Claude signedOut on quota checks once to mark login and does not re-check on subsequent signedOut reads", async (t) => {
  let checkCalls = 0;
  let signedOut = false;
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
    check: async () => {
      checkCalls++;
      if (signedOut) return { state: "login", detail: "expired", models: ["claude-opus-5-5"], checkedAt: now() };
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

  signedOut = true;
  await accounts.refreshQuota("cc");
  await settle();
  assert.equal(checkCalls, 2, "first signedOut checks once to confirm login");
  assert.equal(accounts.health("cc").check?.state, "login");
  assert.deepEqual(accounts.health("cc").check?.models, ["claude-opus-5-5"], "kept models preserved");

  await accounts.refreshQuota("cc");
  await settle();
  assert.equal(checkCalls, 2, "subsequent signedOut while already login does not re-check");
});

test("disableClaudeGrove marker is bound to account fingerprint, invalidates on swap, and clears on re-login", async () => {
  const home = temp("grove-marker");
  mkdirSync(home, { recursive: true });
  const origin = "https://api.anthropic.com";

  // Without credentials / accountUuid, fingerprint is null and disk marker misses (fail-closed).
  assert.equal(await claudeGroveAccountFingerprint(home), null);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, origin, null), false);

  // Account A writes credentials -> fingerprint A matches marker.
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken: "rt-account-A" } }));
  const fpA = await claudeGroveAccountFingerprint(home);
  assert.ok(fpA && !fpA.includes("rt-account-A"), "fingerprint is hashed, never raw token");
  await markClaudeGroveDisabledOnDisk(home, origin, fpA);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, origin, fpA), true);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, "https://proxy.example.com", fpA), false, "different origin misses");
  assert.equal(readFileSync(join(home, ".stillfail-grove-disabled"), "utf8").trim(), `${origin}\n${fpA}`);

  // External credential replacement (Account A -> Account B) invalidates marker immediately.
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken: "rt-account-B" } }));
  const fpB = await claudeGroveAccountFingerprint(home);
  assert.ok(fpB && fpB !== fpA);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, origin, fpB), false, "account swap misses old marker");

  // Re-login cleanup deletes marker file cleanly.
  await markClaudeGroveDisabledOnDisk(home, origin, fpB);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, origin, fpB), true);
  await clearClaudeGroveDisabled(home, origin);
  assert.equal(await isClaudeGroveDisabledOnDisk(home, origin, fpB), false, "cleared marker misses");

  // Background check hitting a 10m 4xx backoff must preserve backoff TTL (never upgrade to permanent disabled).
  const keyB = claudeGroveCacheKey(origin, home, fpB);
  const t0 = 1_800_000_000_000;
  recordClaudeGroveOutcome(keyB, "backoff", t0);
  assert.equal(await claudeGroveSkipBackground(keyB, home, origin, fpB, t0 + 60_000), true, "skipped during 10m backoff");
  assert.equal(isClaudeGroveSkipped(keyB, t0 + CLAUDE_GROVE_BACKOFF_MS - 1), true, "still backed off before 10m");
  assert.equal(isClaudeGroveSkipped(keyB, t0 + CLAUDE_GROVE_BACKOFF_MS), false, "backoff expires at 10m (not permanent)");
  assert.equal(await claudeGroveSkipBackground(keyB, home, origin, fpB, t0 + CLAUDE_GROVE_BACKOFF_MS), false, "retryable after 10m");
});

test("Claude standing TTL (2h) preserves ok reading on first 429/5xx at 45m, expires past 2h", async (t) => {
  let mode: "ok" | "unanswered" = "ok";
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
    random: () => 0.5,
    quota: async () => {
      if (mode === "unanswered") {
        return { state: "unavailable", windows: [], detail: "429", checkedAt: now(), unanswered: true };
      }
      return { state: "ok", windows: [{ label: "5h", usedPercent: 22, resetsAt: null }], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(BASE);
  await accounts.refreshQuota("cc");
  assert.equal(accounts.health("cc").quota?.state, "ok");

  // At +45m (> 30m default QUOTA_STANDS_MS, < 2h CLAUDE_QUOTA_STANDS_MS): first 429 keeps ok reading.
  mode = "unanswered";
  await time.adjust(45 * MIN);
  await settle();
  assert.equal(accounts.health("cc").quota?.state, "ok", "ok reading stands on first 429 at 45m");

  // Past 2h (at +135m after 30m+60m backoff): transitions to unavailable.
  await time.adjust(90 * MIN);
  await settle();
  assert.equal(accounts.health("cc").quota?.state, "unavailable", "expires past 2h CLAUDE_QUOTA_STANDS_MS");
});

test("following() === true sleep/DarkWake jump re-staggers due Claude accounts instead of bursting", async (t) => {
  const hits: { id: string; atMin: number }[] = [];
  const { accounts, time, now } = makeRig(t, {
    profiles: Array.from({ length: 5 }, (_, i) => ({
      id: `cc${i}`, name: `Claude ${i}`, runtime: "claude", home: `homes/cc${i}`, access: { kind: "subscription" },
    })),
    random: () => 0.25,
    following: () => true,
    quota: async (p) => {
      hits.push({ id: p.id, atMin: (now() - BASE) / MIN });
      return { state: "ok", windows: [], detail: null, checkedAt: now() };
    },
  });

  await time.adjust(BASE);
  accounts.followed();
  await settle();
  await time.adjust(45 * MIN);
  await settle();
  hits.length = 0;

  // Simulate a 90m wall-clock jump (sleep/DarkWake) while following() stays true:
  // at the moment of wakeup, only 1 account fires immediately; the rest re-stagger across 45m.
  await time.adjust(90 * MIN);
  await settle();
  const atWake = hits.filter((h) => h.atMin === 135);
  assert.ok(atWake.length <= 1, `expected at most 1 immediate hit on DarkWake jump, got ${atWake.length}`);
});

test("recheckProfile skips redundant second check(recheck=true) when Claude readQuota already marked login", async (t) => {
  let checkCalls = 0;
  let signedOut = false;
  const { accounts, time, now } = makeRig(t, {
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
    check: async () => {
      checkCalls++;
      if (signedOut) return { state: "login", detail: "expired", models: ["claude-opus-5-5"], checkedAt: now() };
      return { state: "ok", detail: "ok", models: ["claude-opus-5-5"], checkedAt: now() };
    },
    quota: async () => ({
      state: "unavailable",
      windows: [],
      detail: "refresh refused 400",
      checkedAt: now(),
      signedOut: true,
    }),
  });

  await time.adjust(BASE);
  await accounts.check("cc");
  assert.equal(checkCalls, 1);

  signedOut = true;
  await accounts.recheckProfile("cc", false);
  assert.equal(checkCalls, 2, "readQuota checks once on signedOut, and recheckProfile must not call a second check(recheck=true)");
  assert.equal(accounts.health("cc").check?.state, "login");
});

test("recheckProfile still runs check to discover recovery when Claude was already in login state and quota succeeds or is skipped", async (t) => {
  const checkCalls = new Map<string, number>();
  const rig1 = makeRig(t, {
    profiles: [{ id: "cc1", name: "Claude 1", runtime: "claude", home: "homes/cc1", access: { kind: "subscription" } }],
    seedStatus: (store) => {
      store.setProfileCheck("cc1", { state: "login", detail: "expired", models: null, checkedAt: 1000 });
    },
    check: async (req) => {
      const id = req.profile?.id ?? "";
      checkCalls.set(id, (checkCalls.get(id) ?? 0) + 1);
      return { state: "ok", detail: "recovered", models: ["claude-opus-5-5"], checkedAt: rig1.now() };
    },
    quota: async () => ({
      state: "ok",
      windows: [{ label: "5h", usedPercent: 5, resetsAt: null }],
      detail: null,
      checkedAt: rig1.now(),
    }),
  });

  await rig1.time.adjust(BASE);
  assert.equal(rig1.accounts.health("cc1").check?.state, "login");
  // Case 1: quota succeeds (not signedOut) -> check runs and recovers
  await rig1.accounts.recheckProfile("cc1", false);
  assert.ok((checkCalls.get("cc1") ?? 0) >= 1, "recheckProfile must run check when quota did not report signedOut");
  assert.equal(rig1.accounts.health("cc1").check?.state, "ok", "cc1 recovered from login state");

  // Case 2: quotaFn is null (readQuota skipped) -> check still runs and recovers
  const rig2 = makeRig(t, {
    profiles: [{ id: "cc2", name: "Claude 2", runtime: "claude", home: "homes/cc2", access: { kind: "subscription" } }],
    seedStatus: (store) => {
      store.setProfileCheck("cc2", { state: "login", detail: "expired", models: null, checkedAt: 1000 });
    },
    check: async (req) => {
      const id = req.profile?.id ?? "";
      checkCalls.set(id, (checkCalls.get(id) ?? 0) + 1);
      return { state: "ok", detail: "recovered", models: ["claude-opus-5-5"], checkedAt: rig2.now() };
    },
    quota: null,
  });
  await rig2.time.adjust(BASE);
  assert.equal(rig2.accounts.health("cc2").check?.state, "login");
  await rig2.accounts.recheckProfile("cc2", false);
  assert.equal(checkCalls.get("cc2") ?? 0, 1, "recheckProfile must run check when readQuota is skipped");
  assert.equal(rig2.accounts.health("cc2").check?.state, "ok", "cc2 recovered from login state");
});

test("claudeRateLimit losslessly updates local OAuth subscriptions, skips borrowed/machine/restricted/login/authRevoked/stale-token, and preserves setup-token contract", async (t) => {
  const { accounts, time, now, data, store } = makeRig(t, {
    profiles: [
      { id: "cc-oauth", name: "OAuth", runtime: "claude", home: "homes/cc-oauth", access: { kind: "subscription" } },
      { id: "cc-unavail", name: "Unavail", runtime: "claude", home: "homes/cc-unavail", access: { kind: "subscription" } },
      { id: "cc-borrowed", name: "Borrowed", runtime: "claude", home: "homes/cc-borrowed", access: { kind: "subscription" }, share: { borrowed: true, host: "h1", id: "s1" } },
      { id: "cc-machine", name: "Machine", runtime: "claude", home: "homes/cc-machine", machine: true, access: { kind: "subscription" } },
      { id: "cc-restricted", name: "Restricted", runtime: "claude", home: "homes/cc-restricted", access: { kind: "subscription" } },
      { id: "cc-login", name: "Login", runtime: "claude", home: "homes/cc-login", access: { kind: "subscription" } },
      { id: "cc-revoked", name: "Revoked", runtime: "claude", home: "homes/cc-revoked", access: { kind: "subscription" } },
      { id: "cc-setup", name: "Setup", runtime: "claude", home: "homes/cc-setup", access: { kind: "subscription" } },
    ],
    seedStatus: (st) => {
      const rich = {
        state: "ok" as const,
        checkedAt: BASE - 2 * MIN,
        detail: null,
        plan: "max",
        extraUsage: true,
        resets: [{ kind: "five_hour", left: 2, expiries: [BASE + 24 * HOUR] }],
        resetCount: 2,
        resetExpiries: [BASE + 24 * HOUR],
        windows: [
          { label: "5 小时", kind: "rolling" as const, usedPercent: 10, resetsAt: BASE + 3 * HOUR, minutes: 300 },
          { label: "每周", kind: "weekly" as const, usedPercent: 20, resetsAt: BASE + 24 * HOUR, minutes: 10080 },
          { label: "每周 · Custom", kind: "weekly" as const, group: "Custom", scope: "Custom", usedPercent: 17, resetsAt: null, minutes: 10080 },
        ],
        scoped: [
          { label: "每周 · Fable", kind: "weekly" as const, group: "Fable", scope: "Fable", usedPercent: 82, resetsAt: BASE + 24 * HOUR, minutes: 10080 },
        ],
      };
      for (const id of ["cc-oauth", "cc-borrowed", "cc-machine", "cc-login", "cc-revoked", "cc-setup"]) st.setProfileQuota(id, rich);
      st.setProfileQuota("cc-unavail", { state: "unavailable", windows: [], detail: "net", checkedAt: BASE - 2 * MIN });
      st.setProfileQuota("cc-restricted", { state: "blocked", restricted: true, windows: [], detail: "restricted", checkedAt: BASE - 2 * MIN });
      st.setProfileCheck("cc-login", { state: "login", detail: "expired", models: null, checkedAt: BASE - 2 * MIN });
    },
  });

  const writeCreds = (id: string, oauth: Record<string, unknown>) => {
    const dir = join(data, "homes", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }));
  };
  const exp = BASE + HOUR;
  writeCreds("cc-oauth", { accessToken: "tok-o", refreshToken: "rt-o", scopes: ["user:inference", "user:profile"], expiresAt: exp });
  writeCreds("cc-unavail", { accessToken: "tok-u", refreshToken: "rt-u", scopes: ["user:inference", "user:profile"], expiresAt: exp });
  writeCreds("cc-borrowed", { accessToken: "tok-b", scopes: ["user:inference"], expiresAt: exp });
  writeCreds("cc-machine", { accessToken: "tok-m", refreshToken: "rt-m", scopes: ["user:inference", "user:profile"], expiresAt: exp });
  writeCreds("cc-restricted", { accessToken: "tok-r", refreshToken: "rt-r", scopes: ["user:inference", "user:profile"], expiresAt: exp });
  writeCreds("cc-login", { accessToken: "tok-l", refreshToken: "rt-l", scopes: ["user:inference", "user:profile"], expiresAt: exp });
  writeCreds("cc-revoked", { accessToken: "tok-v", refreshToken: "rt-v", scopes: ["user:inference", "user:profile"], expiresAt: exp });
  writeCreds("cc-setup", { accessToken: "tok-s", scopes: ["user:inference"], expiresAt: exp });

  // Mark cc-revoked as authRevoked without check.state === "login".
  (accounts as any).authRevoked.set("cc-revoked", BASE - MIN);

  await time.adjust(BASE);
  const info = {
    unifiedWindows: {
      five_hour: { utilization: 0.42, status: "allowed" }, // resetsAt omitted -> preserves unexpired BASE + 3h
      seven_day: { utilization: 0.55, status: "allowed" },
      seven_day_opus: { utilization: 0.12, status: "allowed" },
      seven_day_sonnet: { utilization: 0.33, status: "allowed" },
    },
  };

  // 0) Missing (adopted) or stale/swapped token is rejected immediately.
  await accounts.claudeRateLimit("cc-oauth", info);
  await accounts.claudeRateLimit("cc-oauth", info, "");
  await accounts.claudeRateLimit("cc-oauth", info, "tok-stale");
  assert.notEqual(accounts.health("cc-oauth").quota?.checkedAt, BASE, "missing/stale token must not update");

  // 1) Normal OAuth: lossless merge, preserves top-level scoped (Fable), non-standard window, unexpired resetsAt, resets/resetCount/resetExpiries/plan/extraUsage, NO seenAt.
  await accounts.claudeRateLimit("cc-oauth", info, "tok-o");
  const qOauth = accounts.health("cc-oauth").quota!;
  assert.equal(qOauth.state, "ok");
  assert.equal(qOauth.seenAt, undefined, "normal OAuth must not write seenAt");
  assert.equal(qOauth.plan, "max");
  assert.equal(qOauth.extraUsage, true);
  assert.equal(qOauth.resetCount, 2);
  assert.deepEqual(qOauth.resetExpiries, [BASE + 24 * HOUR]);
  assert.equal(qOauth.resets?.length, 1);
  assert.equal(qOauth.windows.find((w: { label: string }) => w.label === "5 小时")?.usedPercent, 42);
  assert.equal(qOauth.windows.find((w: { label: string }) => w.label === "5 小时")?.resetsAt, BASE + 3 * HOUR, "unexpired resetsAt preserved when omitted");
  assert.equal(qOauth.windows.find((w: { label: string }) => w.label === "每周")?.usedPercent, 55);
  assert.equal(qOauth.windows.find((w: { label: string }) => w.label === "每周 · Opus")?.usedPercent, 12);
  assert.equal(qOauth.windows.find((w: { label: string }) => w.label === "每周 · Sonnet")?.usedPercent, 33);
  assert.equal(qOauth.windows.find((w: { scope?: string }) => w.scope === "Custom")?.usedPercent, 17, "non-standard window in windows preserved");
  assert.equal(qOauth.scoped?.find((w: { scope?: string }) => w.scope === "Fable")?.usedPercent, 82, "top-level scoped Fable window preserved");

  // 1b) Non-ok (unavailable) -> ok establishes fresh reading without seenAt.
  await accounts.claudeRateLimit("cc-unavail", info, "tok-u");
  const qUnavail = accounts.health("cc-unavail").quota!;
  assert.equal(qUnavail.state, "ok");
  assert.equal(qUnavail.seenAt, undefined, "unavailable -> ok must not write seenAt");
  assert.equal(qUnavail.windows.find((w: { label: string }) => w.label === "5 小时")?.usedPercent, 42);

  // 2) Borrowed, machine, restricted, login, authRevoked: skipped completely.
  for (const [id, tok] of [["cc-borrowed", "tok-b"], ["cc-machine", "tok-m"], ["cc-restricted", "tok-r"], ["cc-login", "tok-l"], ["cc-revoked", "tok-v"]] as const) {
    await accounts.claudeRateLimit(id, info, tok);
    const q = accounts.health(id).quota!;
    assert.notEqual(q.checkedAt, BASE, `${id} must not be updated by claudeRateLimit`);
  }
  assert.equal(accounts.health("cc-restricted").quota?.restricted, true);

  // 3) Setup-token: preserves original contract (writes seenAt, does not preserve /api/oauth/usage-only fields).
  await accounts.claudeRateLimit("cc-setup", info, "tok-s");
  const qSetup = accounts.health("cc-setup").quota!;
  assert.equal(qSetup.seenAt, BASE, "setup-token writes seenAt");
  assert.equal(qSetup.windows.find((w: { label: string }) => w.label === "5 小时")?.usedPercent, 42);
  assert.equal(qSetup.plan, undefined, "setup-token does not mix /api/oauth/usage fields");
  assert.equal(qSetup.scoped, undefined, "setup-token does not mix scoped");
  void store;
  void now;
});

test("claudeRateLimit OAuth 60s write throttle, 100% steady-state & sub-minute jitter dedup, 5h..7h deferral, Retry-After preservation, !following no-spin, and lentHealth alignment", async (t) => {
  let quotaCalls = 0;
  let rand = 0.5;
  let isFollowing = true;
  let nextRetryAfterMs: number | undefined;
  const { accounts, time, now, data, store } = makeRig(t, {
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
    random: () => rand,
    following: () => isFollowing,
    seedStatus: (st) => {
      st.setProfileQuota("cc", {
        state: "ok",
        checkedAt: BASE - 2 * MIN,
        detail: null,
        windows: [{ label: "5 小时", kind: "rolling", usedPercent: 10, resetsAt: BASE + 3 * HOUR + 504, minutes: 300 }],
      });
    },
    quota: async () => {
      quotaCalls++;
      if (nextRetryAfterMs !== undefined) {
        const ra = nextRetryAfterMs;
        nextRetryAfterMs = undefined;
        return { state: "unavailable", windows: [], detail: "rate limited", checkedAt: now(), unanswered: true, retryAfterMs: ra };
      }
      return { state: "ok", windows: [{ label: "5 小时", kind: "rolling", usedPercent: 15, resetsAt: null, minutes: 300 }], detail: null, checkedAt: now() };
    },
  });
  const dir = join(data, "homes", "cc");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok", refreshToken: "rt", scopes: ["user:inference", "user:profile"], expiresAt: BASE + HOUR } }));

  let changedCount = 0;
  accounts.onChange(() => { changedCount++; });

  await time.adjust(BASE);
  const resetSec = Math.floor((BASE + 3 * HOUR) / 1000);
  const ev30 = { unifiedWindows: { five_hour: { utilization: 0.30, status: "allowed", resetsAt: resetSec } } };
  const ev30Jitter = { unifiedWindows: { five_hour: { utilization: 0.30, status: "allowed", resetsAt: resetSec + 0.504 } } };
  const ev35 = { unifiedWindows: { five_hour: { utilization: 0.35, status: "allowed", resetsAt: resetSec } } };
  const ev100 = { unifiedWindows: { five_hour: { utilization: 1.0, status: "rejected", resetsAt: resetSec } } };

  // 1) Value change writes immediately, broadcasts changed(), and defers active polling to +6h (rand=0.5).
  await accounts.claudeRateLimit("cc", ev30, "tok");
  assert.equal(changedCount, 1);
  assert.equal(store.profileStatus().get("cc")?.quota?.checkedAt, BASE);

  // 2) Identical value (including sub-minute resetsAt jitter .504Z vs .000Z) within 60s (+30s): skips SQLite write & broadcast, does NOT re-roll claudeDue.
  rand = 1.0;
  await time.adjust(30_000);
  await accounts.claudeRateLimit("cc", ev30Jitter, "tok");
  assert.equal(changedCount, 1, "identical with sub-minute resetsAt jitter within 60s must not broadcast");
  assert.equal(store.profileStatus().get("cc")?.quota?.checkedAt, BASE, "identical within 60s must not write DB");

  // 3) Identical value at >=60s (+60s total): writes through.
  await time.adjust(30_000);
  await accounts.claudeRateLimit("cc", ev30, "tok");
  assert.equal(changedCount, 2);
  assert.equal(store.profileStatus().get("cc")?.quota?.checkedAt, BASE + 60_000);

  // 4) Value change within 60s (+10s): writes immediately.
  await time.adjust(10_000);
  await accounts.claudeRateLimit("cc", ev35, "tok");
  assert.equal(changedCount, 3);
  assert.equal(store.profileStatus().get("cc")?.quota?.checkedAt, BASE + 70_000);

  // 5) Backwards clock (now < lastCheckedAt) with identical value: writes immediately, never stuck.
  await time.adjust(-20_000);
  await accounts.claudeRateLimit("cc", ev35, "tok");
  assert.equal(changedCount, 4, "backwards clock must write through immediately");
  assert.equal(store.profileStatus().get("cc")?.quota?.checkedAt, BASE + 50_000);

  // 6) Transition to 100%/rejected writes immediately, steady-state 100% -> 100% within 60s is THROTTLED, and recovery writes immediately.
  await time.adjust(5_000);
  await accounts.claudeRateLimit("cc", ev100, "tok");
  assert.equal(changedCount, 5, "non-full -> 100%/rejected bypasses throttle");
  await time.adjust(5_000);
  await accounts.claudeRateLimit("cc", ev100, "tok");
  assert.equal(changedCount, 5, "steady-state 100% -> 100% within 60s must be throttled");
  await time.adjust(5_000);
  await accounts.claudeRateLimit("cc", ev35, "tok");
  assert.equal(changedCount, 6, "recovery from 100% -> 35% bypasses throttle");

  // 7) Active fallback polling does not fire before +6h, and lentHealth (share.status) returns cached without active poll.
  await time.adjust(3 * HOUR);
  await settle();
  assert.equal(quotaCalls, 0, "no active poll during 6h passive deferral window");
  const lent = await accounts.lentHealth("cc");
  assert.equal(lent.quota?.windows[0]?.usedPercent, 35);
  assert.equal(quotaCalls, 0, "lentHealth returns cached quota within 5h..7h window");

  // 8) Manual refresh penetrates deferral immediately.
  await accounts.askedQuota("cc");
  assert.equal(quotaCalls, 1, "manual refresh still triggers active /api/oauth/usage immediately");

  // 9) Longer Retry-After (10h) is NEVER shortened by passive claudeRateLimit.
  nextRetryAfterMs = 10 * HOUR;
  await accounts.refreshQuota("cc");
  assert.equal(quotaCalls, 2);
  rand = 0.0; // would compute +5h if it shortened
  await accounts.claudeRateLimit("cc", ev35, "tok");
  await time.adjust(8 * HOUR);
  await settle();
  assert.equal(quotaCalls, 2, "passive event must not shorten a 10h Retry-After backoff");
  await time.adjust(2 * HOUR + 1_000);
  await settle();
  assert.equal(quotaCalls, 3, "active poll resumes after full 10h Retry-After");

  // 10) When !following(), deferClaudePassiveDue does not arm a Claude timer or fire polls.
  isFollowing = false;
  await accounts.claudeRateLimit("cc", ev30, "tok");
  await time.adjust(8 * HOUR);
  await settle();
  assert.equal(quotaCalls, 3, "no timer spin or poll when !following()");
});
