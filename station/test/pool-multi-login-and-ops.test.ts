import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Accounts } from "../src/accounts/index.ts";
import type { LoginJob } from "../src/accounts/login.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Sharing } from "../src/share/index.ts";
import { parsePoolConfig, PoolConfigError } from "../src/share/pool.ts";
import { POOL_LOGIN_BUSY, POOL_LOGIN_SLOTS, POOL_LOGIN_VIEWER, POOL_NOT_POOL, type PoolLoginDeps, PoolLoginRefused, PoolLogins } from "../src/share/pool-login.ts";
import { Store } from "../src/store/store.ts";

const WINDOWS = process.platform === "win32";
const temp = (prefix: string) => mkdtempSync(join(tmpdir(), `${prefix}-`));
const refused = (status: number, message: string) => (e: unknown) =>
  e instanceof PoolLoginRefused && e.status === status && e.message === message;

class FakeAccounts {
  pool = true;
  left = 0;
  at = 1_700_000_000_000;
  profiles: any[] = [];
  jobs = new Map<string, LoginJob>();
  pendings = new Map<string, { created: string | null; error: string | null }>();
  started: string[] = [];
  cancelled: string[] = [];
  dropped: string[] = [];
  submitted: { key: string; code: string }[] = [];
  next = 0;
  runs = 0;
  file?: string;

  private job(id: string): LoginJob {
    const j: LoginJob = {
      profile: id,
      runtime: "claude",
      state: "needs_code",
      url: "https://claude.com/cai/oauth/authorize?code=true&state=abc",
      userCode: null,
      error: null,
      startedAt: this.at,
      expiresAt: this.at + 15 * 60_000,
      run: ++this.runs,
      pool: true,
    };
    this.jobs.set(id, j);
    return { ...j };
  }

  deps(): PoolLoginDeps {
    return {
      isPool: () => this.pool,
      leftGen: () => this.left,
      now: () => this.at,
      profile: (id) => this.profiles.find((p) => p.id === id),
      file: this.file,
      newLogin: async (input) => {
        const key = `login-${++this.next}`;
        this.started.push(`new:${JSON.stringify(input)}`);
        this.pendings.set(key, { created: null, error: null });
        return { id: key, job: this.job(key) };
      },
      startLogin: async (id) => {
        this.started.push(`profile:${id}`);
        return this.job(id);
      },
      dropLogin: async (key) => {
        this.dropped.push(key);
        this.pendings.delete(key);
        const j = this.jobs.get(key);
        if (j && j.state !== "done" && j.state !== "failed") j.state = "cancelled";
        return true;
      },
      cancel: (key) => {
        this.cancelled.push(key);
        const j = this.jobs.get(key);
        if (j) j.state = "cancelled";
        return true;
      },
      job: (key) => (this.jobs.has(key) ? { ...this.jobs.get(key)! } : null),
      pending: (key) => this.pendings.get(key) ?? null,
      submitCode: async (key, code) => {
        this.submitted.push({ key, code });
        const j = this.jobs.get(key)!;
        j.state = "verifying";
        return { ...j };
      },
    };
  }
}

const poolCloud = () =>
  ({
    state: {
      origin: "https://cloud.example",
      workspace: "pool-ws",
      workspace_name: "Pool Team",
      station: "a".repeat(64),
      token: "t",
    },
    home: () => "pool-ws",
    membership: () => null,
    workspaces: () => ["pool-ws"],
    removed: () => false,
    onChange: () => () => {},
  }) as any;

test("pool logins: 4 concurrent slots, 5th busy, same profile_id mutex, isolated cancel, role leave cancels all, logins[] & login compat", async () => {
  // parsePoolConfig rejects login + logins together, duplicate ids, >8 directives
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        login: { id: "a", action: "run", runtime: "claude" },
        logins: [{ id: "b", action: "run", runtime: "codex" }],
      }),
    (e: unknown) => e instanceof PoolConfigError && e.message === "give login or logins, not both",
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        logins: [
          { id: "dup", action: "run", runtime: "claude" },
          { id: "dup", action: "cancel" },
        ],
      }),
    (e: unknown) => e instanceof PoolConfigError && e.message.includes("duplicate id"),
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        logins: Array.from({ length: 9 }, (_, i) => ({ id: `l_${i}`, action: "run", runtime: "claude" })),
      }),
    (e: unknown) => e instanceof PoolConfigError && e.message.includes("at most 8"),
  );

  const a = new FakeAccounts();
  a.profiles = [
    { id: "p1", runtime: "claude", access: { kind: "subscription" } },
    { id: "p2", runtime: "codex", access: { kind: "subscription" } },
    { id: "p3", runtime: "agy", access: { kind: "subscription" } },
  ];
  const logins = new PoolLogins(a.deps());
  assert.equal(POOL_LOGIN_SLOTS, 4);

  // Start 2 new accounts + 2 different profile re-logins concurrently (4 total)
  await logins.start({ id: "l1", runtime: "claude" });
  a.at += 100;
  await logins.start({ id: "l2", profile_id: "p1" });
  a.at += 100;
  await logins.start({ id: "l3", profile_id: "p2" });
  a.at += 100;
  await logins.start({ id: "l4", runtime: "copilot" });

  assert.deepEqual(
    logins.saidAll().map((s) => s.id),
    ["l1", "l2", "l3", "l4"],
    "active logins sorted by started_at asc",
  );
  assert.equal(logins.said()!.id, "l1", "legacy login field returns earliest active");

  // 5th concurrent login is refused with 409 pool_login_busy
  await assert.rejects(logins.start({ id: "l5", profile_id: "p3" }), refused(409, POOL_LOGIN_BUSY));

  // Cancel only l2; l1, l3, l4 stay active
  const cancelled = await logins.cancel("l2");
  assert.equal(cancelled!.state, "cancelled");
  assert.deepEqual(
    logins.saidAll().map((s) => [s.id, s.state]),
    [
      ["l1", "needs_code"],
      ["l3", "needs_code"],
      ["l4", "needs_code"],
      ["l2", "cancelled"],
    ],
    "active first (started_at asc), then ended (ended_at desc)",
  );

  // Same profile_id (p2) concurrent re-login is refused with 409 pool_login_busy even though a slot is free!
  await assert.rejects(logins.start({ id: "l_dup_p2", profile_id: "p2" }), refused(409, POOL_LOGIN_BUSY));

  // Different profile_id (p3) takes the freed 4th slot
  a.at += 100;
  await logins.start({ id: "l5", profile_id: "p3" });
  assert.equal(logins.saidAll().filter((s) => s.state === "needs_code").length, 4);

  // Single configured() batch with cancel + run frees slot first, then starts new run
  a.at += 100;
  await logins.configured([
    { id: "l6", action: "run", runtime: "codex" },
    { id: "l1", action: "cancel" },
  ]);
  assert.equal((await logins.get("l1")).state, "cancelled");
  assert.equal((await logins.get("l6")).state, "needs_code");

  // Leaving pool role cancels ALL active logins
  a.pool = false;
  a.left += 1;
  await logins.configured([], a.left, false);
  const afterLeave = new Map(logins.saidAll().map((s) => [s.id, s.state]));
  for (const id of ["l3", "l4", "l5", "l6"]) {
    assert.equal(afterLeave.get(id), "cancelled", `${id} cancelled on pool role leave`);
  }
  await logins.close();
});

test("pool logins: 17+ ended logins re-asking first promotes it to logins[0] and login without displacing active", async () => {
  const a = new FakeAccounts();
  const logins = new PoolLogins(a.deps());
  // End 18 logins in the exact same millisecond to exercise monotonic ordering + cap at 16
  for (let i = 1; i <= 18; i++) {
    const id = `plg_${i}`;
    await logins.start({ id, runtime: "claude" });
    await logins.cancel(id);
  }
  const top16 = logins.saidAll();
  assert.equal(top16.length, 16);
  assert.equal(top16[0]!.id, "plg_18", "monotonic seq puts latest ended first even in same ms");
  assert.equal(logins.said()!.id, "plg_18");
  assert.ok(!top16.some((s) => s.id === "plg_1"), "plg_1 fell out of top 16 before being re-asked");

  // Re-asking plg_1 promotes it to logins[0] and login without restarting it
  await logins.configured({ id: "plg_1", action: "run", runtime: "claude" });
  assert.equal(a.started.length, 18, "plg_1 not restarted");
  assert.equal(logins.said()!.id, "plg_1");
  assert.equal(logins.saidAll()[0]!.id, "plg_1");

  // Active login always stays ahead of promoted ended login
  await logins.start({ id: "plg_active", runtime: "codex" });
  await logins.configured({ id: "plg_2", action: "cancel" });
  assert.equal(logins.said()!.id, "plg_active", "active login stays primary");
  assert.equal(logins.saidAll()[0]!.id, "plg_active");
  assert.equal(logins.saidAll()[1]!.id, "plg_2", "promoted ended login is first among ended");
  await logins.cancel("plg_active");

  // P2 #5: after POOL_LOGIN_KEPT_MS elapses, re-asking an expired ended id starts fresh instead of returning 404
  a.at += 10 * 60_000 + 1;
  const restartedExpired = await logins.start({ id: "plg_active", runtime: "codex" });
  assert.equal(restartedExpired.id, "plg_active");
  assert.equal(restartedExpired.state, "needs_code");
  await logins.close();
});

test("pool profile_ops: rename, disable, enable, idempotency across restart, invalid/borrowed/machine ignored safely, state fields", async () => {
  // Validation checks
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "none",
        leases: [],
        trusted_hosts: [],
        profile_ops: [{ id: "op_1", profile_id: "p1", name: "Renamed" }],
      }),
    (e: unknown) => e instanceof PoolConfigError && e.message.includes("only for a pool"),
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        profile_ops: [{ id: "op_1", profile_id: "p1", name: "   " }],
      }),
    (e: unknown) => e instanceof PoolConfigError && e.message.includes("name"),
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        profile_ops: [{ id: "op_1", profile_id: "p1" }],
      }),
    (e: unknown) => e instanceof PoolConfigError && e.message.includes("give name or enabled"),
  );

  const dir = temp("pool-profile-ops");
  try {
    mkdirSync(join(dir, "agent", "skills"), { recursive: true });
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        profiles: [
          { id: "p1", name: "Old Name", runtime: "claude", access: { kind: "subscription" }, home: "homes/p1", env: {} },
          { id: "p-borrowed", name: "Borrowed", runtime: "claude", access: { kind: "subscription" }, home: "homes/pb", env: {}, share: { borrowed: true, id: "sh-1234567890" } },
          { id: "p-machine", name: "Machine", runtime: "claude", access: { kind: "subscription" }, home: "homes/pm", env: {}, machine: true },
        ],
      }),
    );
    const config = new ConfigFile(dir);
    config.check = checkConfig;
    const store = Store.open(":memory:", null);
    let checkCalls: string[] = [];
    let quotaCalls: string[] = [];
    let cooldownCleared: string[] = [];
    let profileGoneCalls: string[] = [];
    let resolveCheck!: () => void;
    let resolveQuota!: () => void;
    const checkDone = new Promise<void>((r) => { resolveCheck = r; });
    const quotaDone = new Promise<void>((r) => { resolveQuota = r; });
    const accounts = new Accounts({
      data: dir,
      store,
      config,
      machine: null,
      checkOnStart: false,
      loginBack: (id) => cooldownCleared.push(id),
      hub: {
        accounts: { resetAllowance: () => {}, clearCreditCooldown: () => {} },
        profileGone: async (id: string) => {
          profileGoneCalls.push(id);
        },
      } as any,
      check: async (p) => {
        if (p.profile?.id) checkCalls.push(p.profile.id);
        resolveCheck();
        return { state: "ok", detail: "ok", models: null, checkedAt: 0 };
      },
      quota: async (p) => {
        quotaCalls.push(p.id);
        resolveQuota();
        return { state: "ok", windows: [], detail: null, checkedAt: 0 };
      },
    });

    let failNextProfileOp = false;
    let blockPoolWriteAfterOp = false;
    const makeSharing = (withHandler = true) =>
      new Sharing({
        data: dir,
        config,
        cloud: poolCloud(),
        ask: async () => {
          throw new Error("no peers");
        },
        agentHome: () => join(dir, "agent"),
        env: {},
        claudeToken: async () => {
          throw new Error("no lend");
        },
        codexRenewRunning: async () => false,
        status: async () => ({ check: null, quota: null }),
        changed: () => {},
        ...(withHandler
          ? {
              applyPoolProfileOp: async (profileId, patch) => {
                if (failNextProfileOp) {
                  failNextProfileOp = false;
                  throw new Error("transient config write failure");
                }
                const wasEnabled = accounts.profiles().find((p) => p.id === profileId)?.enabled !== false;
                await accounts.putProfile(profileId, patch, POOL_LOGIN_VIEWER);
                if (!wasEnabled && patch.enabled === true) {
                  void accounts.check(profileId).catch(() => {});
                }
                if (blockPoolWriteAfterOp) {
                  blockPoolWriteAfterOp = false;
                  chmodSync(join(dir, "share"), 0o500);
                }
              },
            }
          : {}),
      });

    const sharing = makeSharing();
    let restarted: Sharing | null = null;
    try {
      // Apply rename + disable on p1, plus invalid/borrowed/machine ops in the same config put
      const st1 = await sharing.putPoolConfig(
        parsePoolConfig({
          revision: 1,
          role: "pool",
          leases: [],
          trusted_hosts: [],
          profile_ops: [
            { id: "op_rename_disable", profile_id: "p1", name: "  New Label  ", enabled: false },
            { id: "op_missing", profile_id: "no-such", name: "Ghost" },
            { id: "op_borrowed", profile_id: "p-borrowed", name: "Nope" },
            { id: "op_machine", profile_id: "p-machine", enabled: false },
          ],
        }),
      );
      assert.equal(st1.account_ops_supported, true);
      assert.deepEqual(st1.applied_profile_ops, ["op_rename_disable", "op_missing", "op_borrowed", "op_machine"]);
      const p1Acc = st1.accounts.find((a: any) => a.profile_id === "p1");
      assert.equal(p1Acc.label, "New Label");
      assert.equal(p1Acc.enabled, false);
      assert.deepEqual(profileGoneCalls, ["p1"], "disabling triggers profileGone");
      // Borrowed and machine profiles untouched
      const raw1 = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
      assert.equal(raw1.profiles.find((p: any) => p.id === "p-borrowed").name, "Borrowed");
      assert.equal(raw1.profiles.find((p: any) => p.id === "p-machine").enabled, undefined);

      // Local manual rename after op_rename_disable; replaying op_rename_disable after restart must NOT overwrite local edit
      await accounts.putProfile("p1", { name: "Local Edit" }, POOL_LOGIN_VIEWER);
      await sharing.close();

      restarted = makeSharing();
      const st2 = await restarted.putPoolConfig(
        parsePoolConfig({
          revision: 2,
          role: "pool",
          leases: [],
          trusted_hosts: [],
          profile_ops: [
            { id: "op_rename_disable", profile_id: "p1", name: "Old Replay", enabled: false },
            { id: "op_enable", profile_id: "p1", enabled: true },
          ],
        }),
      );
      const p1Acc2 = st2.accounts.find((a: any) => a.profile_id === "p1");
      assert.equal(p1Acc2.label, "Local Edit", "replayed op_id does not overwrite local edit");
      assert.equal(p1Acc2.enabled, true, "new op_enable re-enables p1");
      assert.ok(st2.applied_profile_ops.includes("op_enable"));
      assert.ok(cooldownCleared.includes("p1"), "re-enabling clears cooldown");
      // Wait deterministically for background check & quota triggered on false -> true
      await Promise.all([checkDone, quotaDone]);
      assert.ok(checkCalls.includes("p1"), "re-enabling triggers health check");
      assert.ok(quotaCalls.includes("p1"), "re-enabling triggers quota refresh");

      // Transient config.json write failure must NOT mark op_id applied; retrying applies and persists it.
      failNextProfileOp = true;
      const stFail = await restarted.putPoolConfig(
        parsePoolConfig({
          revision: 3,
          role: "pool",
          leases: [],
          trusted_hosts: [],
          profile_ops: [{ id: "op_transient", profile_id: "p1", name: "After Retry" }],
        }),
      );
      assert.ok(!stFail.applied_profile_ops.includes("op_transient"), "failed write must not mark op_id applied");
      assert.equal(stFail.accounts.find((a: any) => a.profile_id === "p1").label, "Local Edit");

      const stRetry = await restarted.putPoolConfig(
        parsePoolConfig({
          revision: 4,
          role: "pool",
          leases: [],
          trusted_hosts: [],
          profile_ops: [{ id: "op_transient", profile_id: "p1", name: "After Retry" }],
        }),
      );
      assert.ok(stRetry.applied_profile_ops.includes("op_transient"), "retried op_id marked applied once write succeeds");
      assert.equal(stRetry.accounts.find((a: any) => a.profile_id === "p1").label, "After Retry");

      // P1 #2: config.json succeeds but 2nd pool.json write fails -> applied_profile_ops must NOT report op_id until persisted
      if (!WINDOWS && process.getuid?.() !== 0) {
        blockPoolWriteAfterOp = true;
        try {
          const stPoolFail = await restarted.putPoolConfig(
            parsePoolConfig({
              revision: 5,
              role: "pool",
              leases: [],
              trusted_hosts: [],
              profile_ops: [{ id: "op_pool_write_fail", profile_id: "p1", name: "Config OK Pool Fail" }],
            }),
          );
          assert.ok(!stPoolFail.applied_profile_ops.includes("op_pool_write_fail"), "unpersisted applied_profile_ops must not be reported");
        } finally {
          chmodSync(join(dir, "share"), 0o700);
        }
        const stPoolRetry = await restarted.putPoolConfig(
          parsePoolConfig({
            revision: 6,
            role: "pool",
            leases: [],
            trusted_hosts: [],
            profile_ops: [{ id: "op_pool_write_fail", profile_id: "p1", name: "Config OK Pool Fail" }],
          }),
        );
        assert.ok(stPoolRetry.applied_profile_ops.includes("op_pool_write_fail"), "reported once pool.json write succeeds");
      }

      // P1 #3: fallback config.updateSoon preserves withheld on redundant enabled: true and clears it on enabled: false
      await restarted.close();
      await config.updateSoon((raw) => {
        const target = raw.profiles.find((p: any) => p.id === "p1");
        target.withheld = ["ws-a"];
      });
      restarted = makeSharing(false);
      await restarted.putPoolConfig(
        parsePoolConfig({
          revision: 7,
          role: "pool",
          leases: [],
          trusted_hosts: [],
          profile_ops: [{ id: "op_redundant_enable", profile_id: "p1", enabled: true }],
        }),
      );
      const rawWithheld = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
      assert.deepEqual(rawWithheld.profiles.find((p: any) => p.id === "p1").withheld, ["ws-a"], "redundant enabled:true preserves withheld");
      await restarted.putPoolConfig(
        parsePoolConfig({
          revision: 8,
          role: "pool",
          leases: [],
          trusted_hosts: [],
          profile_ops: [{ id: "op_disable_clears", profile_id: "p1", enabled: false }],
        }),
      );
      const rawCleared = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
      assert.equal(rawCleared.profiles.find((p: any) => p.id === "p1").withheld, undefined, "enabled:false clears withheld");

      // Non-pool role must omit login_slots, account_ops_supported, applied_profile_ops
      const stNone = await restarted.putPoolConfig(parsePoolConfig({ revision: 9, role: "none", leases: [], trusted_hosts: [] }));
      assert.equal(stNone.login_slots, undefined, "login_slots omitted when role !== pool");
      assert.equal(stNone.account_ops_supported, undefined);
      assert.equal(stNone.applied_profile_ops, undefined);
    } finally {
      await restarted?.close().catch(() => {});
      await sharing.close().catch(() => {});
      accounts.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled account re-login: afterSignIn refreshes stale check and quota while keeping enabled: false, direct check still 409", { skip: WINDOWS ? "POSIX fake CLI" : false }, async () => {
  const dir = temp("disabled-relogin");
  try {
    const fakeCli = join(dir, "fake-claude");
    writeFileSync(
      fakeCli,
      `#!/bin/sh
echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=s1&code_challenge=public-challenge"
printf "Paste code here if prompted > "
read line
dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; mkdir -p "$dir"
printf '{"claudeAiOauth":{"accessToken":"tok","refreshToken":"ref","expiresAt":9999999999999}}' > "$dir/.credentials.json"
echo "Login successful"
exit 0
`,
    );
    chmodSync(fakeCli, 0o755);
    mkdirSync(join(dir, "homes", "p-off"), { recursive: true });
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        profiles: [
          { id: "p-off", name: "Disabled Sub", runtime: "claude", access: { kind: "subscription" }, home: "homes/p-off", env: {}, enabled: false },
        ],
      }),
    );
    const config = new ConfigFile(dir);
    config.check = checkConfig;
    const store = Store.open(":memory:", null);

    let checkCalls = 0;
    let quotaCalls = 0;
    const accounts = new Accounts({
      data: dir,
      store,
      config,
      machine: null,
      checkOnStart: false,
      loginCommands: { claude: fakeCli, codex: "codex" },
      check: async () => {
        checkCalls++;
        return { state: "ok", detail: "signed in", models: ["claude-sonnet-4-6"], checkedAt: 0 };
      },
      quota: async () => {
        quotaCalls++;
        return { state: "ok", windows: [{ key: "5h", label: "5h", usedPercent: 12, resetsAt: null }], detail: null, checkedAt: 0 };
      },
    });
    accounts.start();

    try {
      // Seed stale failed/login check and 400 quota in SQLite/memory before re-login
      store.setProfileCheck("p-off", { state: "login", detail: "SIGNED OUT", models: null, checkedAt: 1000 });
      store.setProfileQuota("p-off", { state: "failed", windows: [], detail: "400", checkedAt: 1000 });
      // Direct member check on disabled account must STILL return 409 station.profile.disabled
      await assert.rejects(
        accounts.check("p-off"),
        (e: any) => e?.status === 409,
        "direct check on disabled profile still refuses with 409",
      );
      assert.equal(checkCalls, 0);

      const waitUntil = (pred: () => boolean): Promise<void> => {
        if (pred()) return Promise.resolve();
        return new Promise<void>((resolve) => {
          const off = accounts.onChange(() => {
            if (pred()) {
              off();
              resolve();
            }
          });
        });
      };

      // Start re-login on the disabled profile and complete it
      const needsCode = waitUntil(() => accounts.logins.get("p-off")?.state === "needs_code");
      await accounts.startLogin("p-off", POOL_LOGIN_VIEWER, undefined, true);
      await needsCode;
      assert.equal(accounts.logins.get("p-off")?.state, "needs_code");

      const refreshed = waitUntil(() => accounts.health("p-off").check?.state === "ok" && accounts.health("p-off").quota?.state === "ok");
      await accounts.logins.submitCode("p-off", "ok-code#s1");
      await refreshed;
      assert.equal(accounts.health("p-off").check?.state, "ok", "afterSignIn refreshed check to ok");
      assert.equal(accounts.health("p-off").quota?.state, "ok", "afterSignIn refreshed quota to ok");
      assert.equal(checkCalls, 1);
      assert.equal(quotaCalls, 1);
      assert.equal(accounts.profiles().find((p) => p.id === "p-off")?.enabled, false, "profile remains disabled");

      // Direct check STILL returns 409 after re-login
      await assert.rejects(
        accounts.check("p-off"),
        (e: any) => e?.status === 409,
        "direct check remains 409 after re-login",
      );
    } finally {
      accounts.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
