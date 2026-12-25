// FB-68: an account restricted by its provider (e.g. Anthropic Verification Portal) keeps answering 200 OK on
// `/v1/models` and `/api/oauth/usage` with 0% utilization. A turn hitting that error must immediately mark the profile
// blocked across background quota rounds, propagate to the host (and other borrowers), notify workspace managers once,
// fail over to a healthy profile without retrying on the restricted one, and never be re-selected by repick or new chats.
// As defense-in-depth, repick after a failed turn also moves off the failing profile when another healthy one exists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Accounts, OUTSIDE_RESTRICTED_PROBE_COOLDOWN_MS, type AccountsDeps, type LoginLost } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { type ClaudeProbe, classifyProbe, OUTSIDE_RESTRICTED_PROBE_TIMEOUT_MS, probeRestricted, probeTold } from "../src/accounts/claude-probe.ts";
import { claudeProfileRestricted, type ProfileCheck, type ProfileQuota } from "../src/accounts/profiles.ts";
import { blocked as quotaBlocked } from "../src/accounts/quota.ts";
import { Sharing } from "../src/share/index.ts";
import { parsePoolConfig, poolHealth } from "../src/share/pool.ts";
import { Notifier, ProfileLoginCooldown } from "../src/cloud/notify.ts";
import { Cloud } from "../src/cloud/state.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { setStationLang } from "../src/ops/i18n.ts";
import { Store } from "../src/store/store.ts";
import { temp } from "./accounts-fakes.ts";
import { Rig, message, settle, testClock } from "./hub-fakes.ts";

const RESTRICTED_MSG =
  "API Error: Your account can't receive replies from Claude right now. You can find the next step in the Anthropic Verification Portal";

const okQuota = (at: number, usedPercent = 0): ProfileQuota => ({
  state: "ok",
  windows: [{ label: "5 小时", usedPercent, resetsAt: null }],
  detail: null,
  checkedAt: at,
});

function accountsRig(o: {
  data?: string;
  store?: Store;
  profiles: unknown[];
  check?: AccountsDeps["check"];
  quota?: AccountsDeps["quota"];
  claudeProbe?: AccountsDeps["claudeProbe"];
  agyClosed?: AccountsDeps["agyClosed"];
  shared?: AccountsDeps["shared"];
  clock?: AccountsDeps["clock"];
}) {
  const data = o.data ?? temp("fb68");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: o.profiles, connects: [] }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  const lost: LoginLost[] = [];
  const back: string[] = [];
  let recheck: ((id: string, force?: boolean, reason?: string) => Promise<unknown>) | undefined;
  const store = o.store ?? Store.open(":memory:", null);
  const accounts = new Accounts({
    data,
    store,
    config,
    machine: null,
    checkOnStart: false,
    check: o.check ?? (async () => ({ state: "ok", detail: "fake", models: [], checkedAt: 0 })),
    quota: o.quota ?? (async () => okQuota(0)),
    claudeProbe: o.claudeProbe,
    agyClosed: o.agyClosed,
    resetQuota: null,
    discover: async () => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: "" }) as any,
    hub: { accounts: { setHealth: () => {}, healthOf: () => ({}), setRecheck: (f) => { recheck = f; } } },
    shared: o.shared,
    loginLost: (l) => lost.push(l),
    loginBack: (id) => back.push(id),
    clock: o.clock,
  });
  accounts.start();
  return {
    data,
    config,
    store,
    accounts,
    lost,
    back,
    recheck: (id: string, force = false, reason?: string) => recheck!(id, force, reason),
    close: () => accounts.close(),
  };
}

const lent = (id: string) => ({
  id,
  name: id,
  runtime: "claude",
  home: `homes/${id}`,
  access: { kind: "subscription" },
  share: { borrowed: true, host: "host-a", id: `share-${id}` },
});

test("FB-68: quota.blocked recognizes Anthropic Verification Portal refusal wording", () => {
  assert.equal(quotaBlocked(RESTRICTED_MSG), true);
  assert.equal(quotaBlocked("Your account cannot receive replies right now"), true);
});

test("FB-68: a local restricted subscription stays blocked across background quota rounds, persists, and recovers on explicit check/quota", async () => {
  const statusPushed: string[] = [];
  const data = temp("fb68-local");
  const dbPath = join(data, "stillfail.db");
  const store1 = Store.open(dbPath, null);
  const r = accountsRig({
    data,
    store: store1,
    profiles: [{ id: "diana", name: "diana@garvi.art", runtime: "claude", home: "homes/diana", access: { kind: "subscription" } }],
    shared: { status: async () => ({ check: null, quota: null }), view: () => null, statusUpdated: (id) => statusPushed.push(id) },
  });
  try {
    await r.accounts.check("diana");
    await r.accounts.refreshQuota("diana");
    assert.equal(r.accounts.health("diana").quota?.state, "ok");

    await r.recheck("diana", false, RESTRICTED_MSG);
    assert.equal(r.accounts.health("diana").quota?.state, "blocked");
    assert.equal(r.accounts.health("diana").quota?.restricted, true);
    assert.equal(r.lost.length, 1);
    assert.equal(r.lost[0]!.restricted, true);
    assert.equal(r.lost[0]!.station, null);
    assert.deepEqual(statusPushed, ["diana"]);

    // Background quota refresh and check must NOT resurrect the restricted account even though `/api/oauth/usage` answers ok.
    await r.accounts.refreshQuota("diana");
    await r.accounts.check("diana");
    assert.equal(r.accounts.health("diana").quota?.state, "blocked");
    assert.equal(r.lost.length, 1, "managers are not spammed on repeat checks");

    // Repeated restriction reports stay idempotent.
    await r.recheck("diana", false, RESTRICTED_MSG);
    assert.equal(r.lost.length, 1);
    assert.deepEqual(statusPushed, ["diana"]);
  } finally {
    await r.close();
  }

  // Persists across station restart.
  const store2 = Store.open(dbPath, null);
  const r2 = accountsRig({
    data,
    store: store2,
    profiles: [{ id: "diana", name: "diana@garvi.art", runtime: "claude", home: "homes/diana", access: { kind: "subscription" } }],
    shared: { status: async () => ({ check: null, quota: null }), view: () => null, statusUpdated: (id) => statusPushed.push(id) },
  });
  try {
    assert.equal(r2.accounts.health("diana").quota?.state, "blocked");
    assert.equal(r2.accounts.health("diana").quota?.restricted, true);
    await r2.accounts.refreshQuota("diana");
    assert.equal(r2.accounts.health("diana").quota?.state, "blocked", "still blocked after restart + routine quota round");

    // Explicit user quota refresh after verifying in the portal clears the restriction and notifies borrowers.
    await r2.accounts.askedQuota("diana");
    assert.equal(r2.accounts.health("diana").quota?.state, "ok");
    assert.equal(r2.back.includes("diana"), true);
    assert.deepEqual(statusPushed, ["diana", "diana"]);
  } finally {
    await r2.close();
  }
});

const AGY_CLOSED =
  "⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product. Submit Appeal: https://antigravity.google.com/appeal";

test("an Antigravity account Google closed for its terms is blocked on its first turn and stays so through a check by hand until a turn works again", async () => {
  let closed = true;
  let asked = 0;
  const r = accountsRig({
    profiles: [{ id: "agy-a", name: "a@gmail.com", runtime: "agy", home: "homes/agy-a", access: { kind: "subscription" } }],
    // (its models and `/usage` answer as ever: only a turn is told)
    agyClosed: async () => {
      asked++;
      return closed ? AGY_CLOSED : null;
    },
  });
  try {
    await r.accounts.check("agy-a");
    await r.accounts.refreshQuota("agy-a");
    assert.equal(r.accounts.health("agy-a").quota?.state, "ok");
    const back = r.back.length;

    // A turn failing on the notice (actor's `recheck` with its words): blocked at once, managers told once.
    await r.recheck("agy-a", false, AGY_CLOSED);
    assert.equal(r.accounts.health("agy-a").quota?.state, "blocked");
    assert.equal(r.accounts.health("agy-a").quota?.restricted, true);
    assert.match(r.accounts.health("agy-a").quota?.detail ?? "", /antigravity\.google\.com\/appeal/);
    assert.equal(r.lost.length, 1);
    assert.equal(asked, 0, "a turn's words need no turn of its own");

    // A check and an allowance asked by hand run a turn, which still says so: blocked, not told again.
    await r.accounts.askedCheck("agy-a", "en", true);
    assert.equal(r.accounts.health("agy-a").quota?.state, "blocked");
    assert.equal(r.accounts.health("agy-a").quota?.restricted, true);
    await r.accounts.askedQuota("agy-a");
    assert.equal(r.accounts.health("agy-a").quota?.state, "blocked");
    assert.equal(asked, 2);
    assert.equal(r.lost.length, 1);
    assert.equal(r.back.length, back, "not let back");

    // The appeal granted: the next check by hand finds a turn working and lets it back.
    closed = false;
    await r.accounts.askedCheck("agy-a", "en", true);
    assert.equal(r.accounts.health("agy-a").quota?.state, "ok");
    assert.deepEqual(r.back.slice(back), ["agy-a"]);
  } finally {
    await r.close();
  }
});

test("FB-68: a borrowed profile reports restriction to its upgraded host, propagates to other borrowers, and avoids duplicate alerts", async () => {
  const hostPushed: string[] = [];
  const host = accountsRig({
    profiles: [{ id: "diana", name: "diana@garvi.art", runtime: "claude", home: "homes/diana", access: { kind: "subscription" } }],
    shared: { status: async () => ({ check: null, quota: null }), view: () => null, statusUpdated: (id) => hostPushed.push(id) },
  });
  const borrowerA = accountsRig({
    profiles: [lent("sh-diana")],
    shared: {
      status: async (_p, recheck, restricted) => {
        const h = await host.accounts.lentHealth("diana", recheck === true, restricted);
        return { check: h.check ?? null, quota: h.quota ?? null };
      },
      view: () => null,
      hostName: () => "AFK-东京服务器",
    },
  });
  const borrowerB = accountsRig({
    profiles: [lent("sh-diana")],
    shared: {
      status: async (_p, recheck, restricted) => {
        const h = await host.accounts.lentHealth("diana", recheck === true, restricted);
        return { check: h.check ?? null, quota: h.quota ?? null };
      },
      view: () => null,
      hostName: () => "AFK-东京服务器",
    },
  });
  try {
    await host.accounts.check("diana");
    await host.accounts.refreshQuota("diana");
    await borrowerA.accounts.check("sh-diana");
    await borrowerB.accounts.check("sh-diana");
    assert.equal(borrowerA.accounts.health("sh-diana").quota?.state, "ok");
    assert.equal(borrowerB.accounts.health("sh-diana").quota?.state, "ok");

    // Borrower A hits the Anthropic Verification Portal error -> host blocks it and alerts managers once.
    await borrowerA.recheck("sh-diana", false, RESTRICTED_MSG);
    assert.equal(host.accounts.health("diana").quota?.state, "blocked");
    assert.equal(borrowerA.accounts.health("sh-diana").quota?.state, "blocked");
    assert.equal(host.lost.length, 1);
    assert.equal(host.lost[0]!.restricted, true);
    assert.equal(borrowerA.lost.length, 0, "upgraded host already notified its workspace managers");
    assert.deepEqual(hostPushed, ["diana"], "host triggers share version bump for other borrowers");

    // Borrower B receives the share.changed update and immediately blocks the account too.
    await borrowerB.accounts.sharedChanged("sh-diana", false);
    assert.equal(borrowerB.accounts.health("sh-diana").quota?.state, "blocked");

    // Clicking refresh on a borrower while host is still blocked cannot bypass the host-side block.
    await borrowerA.accounts.askedQuota("sh-diana");
    assert.equal(borrowerA.accounts.health("sh-diana").quota?.state, "blocked");

    // Admin verifies in portal and clicks Check on host -> host recovers and pushes to borrowers.
    await host.accounts.askedCheck("diana");
    assert.equal(host.accounts.health("diana").quota?.state, "ok");
    assert.deepEqual(hostPushed, ["diana", "diana"]);
    await borrowerA.accounts.sharedChanged("sh-diana", false);
    await borrowerB.accounts.sharedChanged("sh-diana", false);
    assert.equal(borrowerA.accounts.health("sh-diana").quota?.state, "ok");
    assert.equal(borrowerB.accounts.health("sh-diana").quota?.state, "ok");
  } finally {
    await borrowerA.close();
    await borrowerB.close();
    await host.close();
  }
});

test("FB-68: against an older host that keeps answering ok with newer quota timestamps, a restricted borrowed profile stays blocked", async () => {
  let quotaAt = 1000;
  const r = accountsRig({
    profiles: [lent("sh-old")],
    shared: {
      // Simulates an older host ignoring `restricted` and advancing quota.checkedAt every round.
      status: async () => ({ check: { state: "ok", detail: "ok", models: null, checkedAt: quotaAt } as ProfileCheck, quota: okQuota(quotaAt) }),
      view: () => null,
      hostName: () => "AFK-东京服务器",
    },
  });
  try {
    await r.accounts.check("sh-old");
    assert.equal(r.accounts.health("sh-old").quota?.state, "ok");
    await r.recheck("sh-old", false, RESTRICTED_MSG);
    assert.equal(r.accounts.health("sh-old").quota?.state, "blocked");
    assert.equal(r.lost.length, 1, "borrower notifies managers when older host did not block it");
    assert.equal(r.lost[0]!.restricted, true);
    assert.equal(r.lost[0]!.station, "AFK-东京服务器");

    // Subsequent background rounds with newer host timestamps must NOT undo the local restriction.
    quotaAt = 5000;
    await r.accounts.refreshQuota("sh-old");
    assert.equal(r.accounts.health("sh-old").quota?.state, "blocked");
    quotaAt = 9000;
    await r.accounts.check("sh-old", "zh", false, true);
    assert.equal(r.accounts.health("sh-old").quota?.state, "blocked");
  } finally {
    await r.close();
  }
});

test("FB-68: a restricted profile fails over immediately on first refusal and is skipped by new chats and repick", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles = raw.profiles.filter((p: any) => p.runtime !== "claude");
      raw.profiles.push(
        { id: "sh-restricted", runtime: "claude", home: "homes/sh-restricted", name: "diana@garvi.art" },
        { id: "healthy", runtime: "claude", home: "homes/healthy", name: "healthy" },
      );
    });
    const healths: Record<string, any> = {
      "sh-restricted": { check: { state: "ok", detail: "", models: null, checkedAt: 0 }, quota: okQuota(0, 0) },
      healthy: { check: { state: "ok", detail: "", models: null, checkedAt: 0 }, quota: okQuota(0, 60) },
    };
    r.hub.accounts.setHealth((id) => healths[id] ?? {});
    const seenReasons: (string | undefined)[] = [];
    r.hub.accounts.setRecheck(async (id, _force, reason) => {
      seenReasons.push(reason);
      if (id === "sh-restricted" && reason?.includes("Verification Portal")) {
        healths[id] = {
          ...healths[id],
          quota: { state: "blocked", windows: [], detail: "Account restricted", checkedAt: 1, restricted: true },
        };
      }
    });

    const m = message();
    await r.accept(m);
    await settle();
    const first = r.claude.last();
    const key = first.options.route;
    assert.equal(first.options.profile.id, "sh-restricted", "0% used profile is initially picked");

    first.end({ kind: "failed", reason: "auth", message: RESTRICTED_MSG });
    await settle();

    assert.equal(seenReasons.length, 1);
    assert.equal(seenReasons[0], RESTRICTED_MSG, "actor passes failure message to recheck");
    assert.equal(r.claude.count(), 2, "moves directly to healthy without retrying on the restricted profile");
    const recovered = r.claude.last();
    assert.equal(recovered.options.profile.id, "healthy");
    await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "all_done", done: "Recovered on healthy profile." });
    recovered.complete();
    await settle();
    assert.ok(!r.chat.texts().some((t) => t.includes("Verification Portal")), "error does not leak to the chat when failover succeeds");

    // repick and new chats stay away from the blocked profile.
    r.store.setSessionProfile(key, "sh-restricted", false, null);
    r.hub.accounts.repick(key);
    assert.equal(r.session(key).profile, "healthy");

    await r.accept(message());
    await settle();
    assert.equal(r.claude.last().options.profile.id, "healthy");
  } finally {
    await r.close();
  }
});

test("FB-68: repick moves off a profile whose last turn failed even with an unrecognized error and 0% usage", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles = raw.profiles.filter((p: any) => p.runtime !== "claude");
      raw.profiles.push(
        { id: "broken-0pct", runtime: "claude", home: "homes/broken-0pct", name: "broken-0pct" },
        { id: "healthy-60pct", runtime: "claude", home: "homes/healthy-60pct", name: "healthy-60pct" },
      );
    });
    r.hub.accounts.setHealth((id) => ({
      check: { state: "ok", detail: "", models: null, checkedAt: 0 },
      quota: okQuota(0, id === "broken-0pct" ? 0 : 60),
    }));

    const m = message();
    await r.accept(m);
    await settle();
    const first = r.claude.last();
    const key = first.options.route;
    assert.equal(first.options.profile.id, "broken-0pct");

    // Turn fails with an unrecognized model error, leaving broken-0pct looking healthy at 0% usage.
    first.end({ kind: "failed", reason: "model", message: "API Error: unknown per-account failure" });
    await settle();
    assert.equal(r.session(key).profile, "broken-0pct");

    // repick must move off broken-0pct to healthy-60pct instead of picking broken-0pct again.
    r.hub.accounts.repick(key);
    assert.equal(r.session(key).profile, "healthy-60pct");
  } finally {
    await r.close();
  }
});

test("FB-68: notifyProfileLogin formats restricted accounts with restricted alert wording", () => {
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: {
      origin: "https://app.still.fail",
      station: "st1",
      workspace: "ws1",
      workspace_name: "WS1",
      name: "AFK-东京服务器",
      peers: [],
      revocations: [],
      joined: [],
    },
    lock: null,
  });
  const sent: any[] = [];
  const notifier = new Notifier(
    Store.open(":memory:", null),
    {} as any,
    cloud,
    async (notices) => { sent.push(...notices); },
  );
  try {
    setStationLang("zh");
    const cooldown = new ProfileLoginCooldown();
    const count = notifier.notifyProfileLogin(
      {
        workspaces: ["ws1"],
        profileId: "diana",
        profile: "diana@garvi.art",
        runtimeTitle: "Claude Code",
        stationName: "AFK-东京服务器",
        at: 1000,
        restricted: true,
      },
      cooldown,
    );
    assert.equal(count, 1);
    // Repeated restricted events for the same account within cooldown produce zero extra alerts.
    assert.equal(
      notifier.notifyProfileLogin(
        {
          workspaces: ["ws1"],
          profileId: "diana",
          profile: "diana@garvi.art",
          runtimeTitle: "Claude Code",
          stationName: "AFK-东京服务器",
          at: 2000,
          restricted: true,
        },
        cooldown,
      ),
      0,
    );
    const queued = (notifier as any).waiting[0];
    assert.equal(queued.audience, "managers");
    assert.match(queued.text, /已被服务商限制/);
    assert.match(queued.text, /diana@garvi\.art/);
  } finally {
    notifier.close();
  }
});

test("probeRestricted: detects error frames, prioritizes over rate_limit_event, checks failed stderr, and ignores exit-0 normal replies", () => {
  // 1. result frame with is_error: true (Verification Portal)
  const portalFrame = JSON.stringify({
    type: "result",
    is_error: true,
    result: "API Error: Your account can't receive replies from Claude right now. Visit the Anthropic Verification Portal.",
  });
  assert.equal(
    probeRestricted(portalFrame, "", false),
    "Your account can't receive replies from Claude right now. Visit the Anthropic Verification Portal.",
  );

  // 2. type: "error" frame (organization disabled / account on hold / suspended)
  const errFrame = JSON.stringify({ type: "error", error: { message: "This organization has been disabled." } });
  assert.equal(probeRestricted(errFrame, "", false), "This organization has been disabled.");

  // 3. Coexisting rate_limit_event + restricted result frame: restriction is detected (takes priority over probeTold)
  const rlFrame = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } });
  const combined = `${rlFrame}\n${portalFrame}`;
  assert.notEqual(probeTold(combined), null);
  assert.equal(
    probeRestricted(combined, "", false),
    "Your account can't receive replies from Claude right now. Visit the Anthropic Verification Portal.",
  );

  // 4. Non-zero exit stderr fallback
  assert.equal(probeRestricted("", "Error: Your account is on hold pending verification", true), "Error: Your account is on hold pending verification");
  assert.equal(probeRestricted("", "Error: Your account is on hold pending verification", false), null, "exit-0 ignores stderr");

  // 5. Exit-0 normal model reply containing restriction words must NEVER false-positive
  const normalReply = JSON.stringify({
    type: "result",
    is_error: false,
    result: "The Anthropic Verification Portal says your account is suspended or organization has been disabled.",
  });
  const assistantReply = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "Your account can't receive replies from Claude right now." }] },
  });
  assert.equal(probeRestricted(`${assistantReply}\n${normalReply}`, "", false), null);
  assert.equal(probeRestricted(`${assistantReply}\n${normalReply}`, "", true), null, "is_error:false and assistant frames are excluded even on non-zero exit");

  // 6. Unified 5-step priority on timeout/killed (`classifyProbe`):
  //    - rate_limit_event before timeout preserves `{ told }`
  //    - restricted error frame before timeout preserves `{ restricted }`
  //    - exit-0 normal reply containing sensitive words never returns `{ restricted }`
  assert.deepEqual(classifyProbe(rlFrame, "", true, true), { told: { status: "allowed" } });
  assert.deepEqual(classifyProbe(`${rlFrame}\n${portalFrame}`, "", true, true), {
    restricted: "Your account can't receive replies from Claude right now. Visit the Anthropic Verification Portal.",
  });
  assert.deepEqual(classifyProbe(`${assistantReply}\n${normalReply}`, "", false, false), { silent: true });
});

test("claudeProfileRestricted: blocks explicit restriction bodies while sparing setup-token scope 403s", async () => {
  assert.equal(
    claudeProfileRestricted(JSON.stringify({ error: { type: "permission_error", message: "This organization has been disabled." } })),
    "This organization has been disabled.",
  );
  assert.equal(
    claudeProfileRestricted(JSON.stringify({ error: { message: "Your account can't receive replies. Visit the Anthropic Verification Portal." } })),
    "Your account can't receive replies. Visit the Anthropic Verification Portal.",
  );
  assert.equal(
    claudeProfileRestricted(JSON.stringify({ error: { type: "permission_error", message: "oauth_scope_insufficient: missing user:profile scope requirement" } })),
    null,
    "setup-token 403 oauth_scope_insufficient must never block",
  );
  assert.equal(
    claudeProfileRestricted(JSON.stringify({ error: { message: "Token does not meet scope requirement for this endpoint" } })),
    null,
    "scope requirement 403 must never block",
  );
  assert.equal(claudeProfileRestricted(JSON.stringify({ error: { message: "Forbidden" } })), null, "plain 403 must never block");
  // >500-char JSON error body still parses cleanly instead of falling back to truncated raw JSON.
  const paddedJson = JSON.stringify({
    request_id: "req_" + "x".repeat(600),
    error: { message: "This organization has been disabled." },
  });
  assert.equal(claudeProfileRestricted(paddedJson), "This organization has been disabled.");
  // Empty string candidate falls through to the next non-empty field.
  assert.equal(
    claudeProfileRestricted(JSON.stringify({ error: { message: "   " }, detail: "Your account is on hold" })),
    "Your account is on hold",
  );

  // End-to-end: check() consumes ProfileCheck.restricted, marks blocked, and strips transient field from persisted check.
  const pushed: string[] = [];
  const r = accountsRig({
    profiles: [{ id: "kyc", name: "kyc@example.com", runtime: "claude", home: "homes/kyc", access: { kind: "subscription" } }],
    check: async () => ({ state: "ok", detail: "signed in", models: ["claude-sonnet-4-5"], checkedAt: 0, restricted: "This organization has been disabled." }),
    shared: { status: async () => ({ check: null, quota: null }), view: () => null, statusUpdated: (id) => pushed.push(id) },
  });
  try {
    const chk = await r.accounts.check("kyc");
    assert.equal("restricted" in chk, false, "transient restricted field is stripped from ProfileCheck");
    assert.equal(r.accounts.health("kyc").quota?.state, "blocked");
    assert.equal(r.accounts.health("kyc").quota?.restricted, true);
    assert.match(String(r.accounts.health("kyc").quota?.detail), /This organization has been disabled/);
    assert.equal(r.lost.length, 1);
    assert.deepEqual(pushed, ["kyc"]);
  } finally {
    await r.close();
  }
});

test("outside pool borrower restricted report: forged report does not block, 10m cooldown blocks DoS, host probe confirms restriction and updates poolState", async () => {
  const time = testClock();
  const pushed: string[] = [];
  let probeCalls = 0;
  let nextProbe: () => Promise<ClaudeProbe> = async () => ({ silent: true });
  const probeTimeouts: (number | undefined)[] = [];
  const r = accountsRig({
    profiles: [{ id: "pool-cc", name: "pool-cc@example.com", runtime: "claude", home: "homes/pool-cc", access: { kind: "subscription" } }],
    claudeProbe: async (_p, timeoutMs) => {
      probeCalls += 1;
      probeTimeouts.push(timeoutMs);
      return nextProbe();
    },
    shared: { status: async () => ({ check: null, quota: null }), view: () => null, statusUpdated: (id) => pushed.push(id) },
    clock: time.clock,
  });
  const POOL_ST = "a".repeat(64);
  const CUST_ST = "c".repeat(64);
  const cloud = {
    home: () => "ws-pool",
    station: () => POOL_ST,
    workspaces: () => ["ws-pool"],
    peers: () => [],
    peerWorkspaces: () => new Map(),
    onChange: () => () => {},
  } as any;
  const sharing = new Sharing({
    data: r.data,
    config: r.config,
    cloud,
    ask: async () => ({}),
    agentHome: () => r.data,
    env: {},
    claudeToken: async () => ({ token: "tok", expiresAt: time.clock.currentTimeMillisUnsafe() + 3600_000 }),
    codexRenewRunning: async () => false,
    status: async (id, recheck, restricted, verifyRestricted) => {
      const h = await r.accounts.lentHealth(id, recheck === true, restricted, verifyRestricted === true);
      return { check: h.check ?? null, quota: h.quota ?? null, ...(h.quotaUnanswered === true ? { quotaUnanswered: true } : {}) };
    },
    poolHealth: (id) => {
      const h = r.accounts.health(id);
      return { check: h.check ?? null, quota: h.quota ?? null };
    },
    changed: () => {},
    clock: time.clock,
  });
  try {
    await r.accounts.check("pool-cc");
    await r.accounts.refreshQuota("pool-cc");
    const put = await sharing.putPoolConfig(
      parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: "pool-cc", targets: [{ workspace: "ws-cust", station: CUST_ST }] }] }),
    );
    const shareId = put.accounts[0]!.share_id;

    // 1. Forged outside report + host probe returns normal (silent): account stays ok, zero alerts/pushes.
    await sharing.handleOutside(CUST_ST, { method: "share.status", id: shareId, as: "ws-cust", restricted: "FORGED_BORROWER_STRING Verification Portal" }, "ws-pool");
    assert.equal(probeCalls, 1);
    assert.equal(probeTimeouts[0], OUTSIDE_RESTRICTED_PROBE_TIMEOUT_MS, "outside verify uses tightened 18s probe timeout");
    assert.equal(r.accounts.health("pool-cc").quota?.state, "ok");
    assert.equal(r.lost.length, 0);
    assert.deepEqual(pushed, []);

    // 2. Repeat outside report within 10-minute cooldown: DoS protection skips claudeProbe.
    await time.adjust(OUTSIDE_RESTRICTED_PROBE_COOLDOWN_MS - 1_000);
    await sharing.handleOutside(CUST_ST, { method: "share.status", id: shareId, as: "ws-cust", restricted: "FORGED_AGAIN Verification Portal" }, "ws-pool");
    assert.equal(probeCalls, 1, "cooldown prevents repeated host probes within 10 minutes");

    // 3. Past 10-minute cooldown + host probe times out: fail-safe, account stays ok.
    await time.adjust(2_000);
    nextProbe = async () => ({ timeout: true });
    await sharing.handleOutside(CUST_ST, { method: "share.status", id: shareId, as: "ws-cust", restricted: "FORGED_TIMEOUT Verification Portal" }, "ws-pool");
    assert.equal(probeCalls, 2);
    assert.equal(r.accounts.health("pool-cc").quota?.state, "ok", "timeout probe fails safe");

    // 4. Explicit askedCheck clears cooldown so next outside report can probe immediately.
    await r.accounts.askedCheck("pool-cc", "en", true);
    let releaseProbe!: (v: ClaudeProbe) => void;
    nextProbe = () => new Promise<ClaudeProbe>((resolve) => { releaseProbe = resolve; });

    // 5. Two concurrent outside reports coalesce single-flight -> only ONE claudeProbe call.
    const p1 = sharing.handleOutside(CUST_ST, { method: "share.status", id: shareId, as: "ws-cust", restricted: "BORROWER_SPOOF_1 Verification Portal" }, "ws-pool");
    const p2 = sharing.handleOutside(CUST_ST, { method: "share.status", id: shareId, as: "ws-cust", restricted: "BORROWER_SPOOF_2 Verification Portal" }, "ws-pool");
    await settle();
    assert.equal(probeCalls, 3, "concurrent outside reports share one in-flight probe");

    releaseProbe({ restricted: "HOST_DIRECT_ERROR: Your account can't receive replies from Claude right now." });
    const [ans1, ans2] = await Promise.all([p1, p2]);
    assert.equal(ans1.quota?.state, "blocked");
    assert.equal(ans2.quota?.state, "blocked");
    const detail = String(r.accounts.health("pool-cc").quota?.detail ?? "");
    assert.ok(detail.includes("HOST_DIRECT_ERROR"), `detail must come from host probe: ${detail}`);
    assert.ok(!detail.includes("BORROWER_SPOOF"), `detail must never include borrower string: ${detail}`);
    assert.equal(r.accounts.health("pool-cc").quota?.restricted, true);
    assert.equal(r.lost.length, 1);
    assert.equal(r.lost[0]!.restricted, true);
    assert.deepEqual(pushed, ["pool-cc"]);

    // 6. poolHealth and GET /v1/pool/state immediately reflect health: "restricted".
    assert.equal(poolHealth(r.accounts.health("pool-cc").check, r.accounts.health("pool-cc").quota), "restricted");
    const state = await sharing.poolState();
    assert.equal(state.accounts.find((a: any) => a.profile_id === "pool-cc")?.health, "restricted");
  } finally {
    await sharing.close();
    await r.close();
  }
});

test("outside pool borrower restricted report skips claudeProbe when regular recheck already judged login or blocked", async () => {
  const time = testClock();
  let probeCalls = 0;
  const r = accountsRig({
    profiles: [{ id: "expired-cc", name: "expired@example.com", runtime: "claude", home: "homes/expired-cc", access: { kind: "subscription" } }],
    check: async () => ({ state: "login", detail: "sign in expired", models: null, checkedAt: 0 }),
    claudeProbe: async () => {
      probeCalls += 1;
      return { silent: true };
    },
    clock: time.clock,
  });
  try {
    await r.accounts.lentHealth("expired-cc", true, undefined, true);
    assert.equal(r.accounts.health("expired-cc").check?.state, "login");
    assert.equal(probeCalls, 0, "no claudeProbe when regular recheck already found login expired");
  } finally {
    await r.close();
  }
});
