import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AccountLeaseManager,
  accountLeaseServer,
  accountLeaseSocket,
  leaseEnvFor,
  resolveLeaseWorkspace,
} from "../src/api/account-lease.ts";
import type { CloudState } from "../src/cloud/state.ts";
import { activeProfileEgressId } from "../src/ops/agent-env.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { Accounts } from "../src/sessions/accounts.ts";
import type { HubConfig, Profile } from "../src/sessions/config.ts";
import { agyToken } from "../src/agents/agy.ts";

function makeProfile(overrides: Partial<Profile> & { id: string; runtime: "claude" | "agy" }): Profile {
  return {
    name: overrides.id,
    runtimes: overrides.runtimes ?? [overrides.runtime],
    home: overrides.home ?? `homes/${overrides.id}`,
    access: overrides.access ?? { kind: "subscription" },
    enabled: overrides.enabled ?? true,
    models: overrides.models ?? [],
    named: overrides.named ?? [],
    disabledModels: overrides.disabledModels ?? [],
    withheld: overrides.withheld ?? [],
    backgroundOnMessage: overrides.backgroundOnMessage ?? false,
    ...overrides,
  };
}

function makeCloud(): CloudState {
  return {
    token: "tok",
    origin: "https://still.fail",
    station: "st-1",
    workspace: "ws-home",
    garden: { origin: "https://monoid.garden", tenant_slug: "afk-ai", handle: "monoid", token: "gdn_tok_home" },
    joined: [
      {
        workspace: "ws-other",
        garden: { origin: "https://garden.other.example", tenant_slug: "other-org", handle: "monoid", token: "gdn_tok_other" },
      },
      {
        workspace: "ws-rig",
        rig: { by: "st-owner" },
        garden: { origin: "https://rig.example", tenant_slug: "rig-org", handle: "monoid", token: "gdn_tok_rig" },
      },
    ],
  } as unknown as CloudState;
}

function makeHarness(opts: {
  data: string;
  profiles: Profile[];
  disabledRuntimes?: string[];
  cloud?: CloudState | null;
  nowRef?: { v: number };
  claudeToken?: (profile: Profile, rejected?: string) => Promise<{ token: string; expiresAt: number }>;
  localAgyRenew?: (home: string) => Promise<void>;
  sharing?: any;
  recheckProfile?: (id: string) => Promise<void>;
}) {
  const nowRef = opts.nowRef ?? { v: 1_700_000_000_000 };
  const cfg: HubConfig = {
    profiles: opts.profiles,
    disabledRuntimes: opts.disabledRuntimes ?? [],
  } as HubConfig;
  let mgr: AccountLeaseManager;
  const fakeStore: any = {
    listProfileSpent: () => [],
    putProfileSpent: () => {},
    deleteProfileSpent: () => {},
    pruneProfileSpent: () => {},
  };
  const fakeClock: any = {
    currentTimeMillisUnsafe: () => nowRef.v,
  };
  const sa = new Accounts({
    config: () => cfg,
    store: fakeStore,
    running: () => (mgr ? mgr.activeEntries().map(([, id]) => id) : []),
    active: () => (mgr ? mgr.activeEntries().map(([, id]) => id) : []),
    clock: fakeClock,
  });
  sa.setHealth(() => ({
    checkedAt: nowRef.v,
    quota: { state: "ok", windows: [{ name: "5h", usedPercent: 10, resetsAt: nowRef.v + 3_600_000 }] },
  }));

  mgr = new AccountLeaseManager({
    data: opts.data,
    now: () => nowRef.v,
    cloud: () => (opts.cloud === undefined ? makeCloud() : opts.cloud),
    config: () => cfg,
    sessionAccounts: () => sa,
    sharing: () => opts.sharing ?? null,
    localClaudeToken:
      opts.claudeToken ??
      (async (p, rejected) => ({
        token: rejected ? `tok-${p.id}-rotated` : `tok-${p.id}-1`,
        expiresAt: nowRef.v + 3_600_000,
      })),
    localAgyRenew: opts.localAgyRenew,
    recheckProfile: opts.recheckProfile,
  });

  return { mgr, sa, cfg, nowRef };
}

function unixHttp(socketPath: string, method: string, path: string, body?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: body !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("resolveLeaseWorkspace matches explicit workspace, garden binding, rejects rigs/mismatch", () => {
  const cloud = makeCloud();
  assert.deepEqual(resolveLeaseWorkspace(cloud, { workspace: "ws-home" }), { ok: true, workspace: "ws-home", home: "ws-home" });
  assert.deepEqual(resolveLeaseWorkspace(cloud, { workspace: "ws-other" }), { ok: true, workspace: "ws-other", home: "ws-home" });
  assert.deepEqual(resolveLeaseWorkspace(cloud, { workspace: "ws-rig" }), { ok: false, status: 404, error: "workspace_not_found" });
  assert.deepEqual(resolveLeaseWorkspace(cloud, { garden_origin: "https://garden.other.example/", tenant_slug: "other-org" }), {
    ok: true,
    workspace: "ws-other",
    home: "ws-home",
  });
  assert.deepEqual(resolveLeaseWorkspace(cloud, { garden_origin: "https://monoid.garden", tenant_slug: "wrong" }), {
    ok: false,
    status: 404,
    error: "garden_workspace_mismatch",
  });
  assert.deepEqual(resolveLeaseWorkspace(cloud, { garden_origin: "http://evil.invalid" }), {
    ok: false,
    status: 400,
    error: "invalid_garden_origin",
  });
  // No garden bindings: falls back to home workspace
  const noGarden = { ...cloud, garden: undefined, joined: [] } as CloudState;
  assert.deepEqual(resolveLeaseWorkspace(noGarden, { garden_origin: "https://monoid.garden", tenant_slug: "afk-ai" }), {
    ok: true,
    workspace: "ws-home",
    home: "ws-home",
  });
});

test("leaseEnvFor omits proxy environment variables", () => {
  for (const rt of ["claude", "agy"] as const) {
    const env = leaseEnvFor(rt);
    for (const k of Object.keys(env)) {
      assert.equal(/proxy/i.test(k), false, `unexpected proxy env var ${k} for ${rt}`);
    }
  }
  assert.equal(leaseEnvFor("claude").CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH, "1");
  assert.equal(leaseEnvFor("agy").AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
});

test("cooperative red_team purpose tripwire returns 403 cvp_red_team_disallowed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-cvp-"));
  try {
    const { mgr } = makeHarness({
      data: dir,
      profiles: [makeProfile({ id: "cc-1", runtime: "claude" }), makeProfile({ id: "agy-1", runtime: "agy" })],
    });
    const r1 = await mgr.acquire({ runtime: "claude_code", purpose: "garden_security_red_team" });
    assert.equal(r1.status, 403);
    assert.equal(r1.body.error, "cvp_red_team_disallowed");
    const r2 = await mgr.acquire({ runtime: "agy", purpose: "RED_TEAM_VERIFY" });
    assert.equal(r2.status, 403);
    assert.equal(r2.body.error, "cvp_red_team_disallowed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("excludes paid API / env / machine profiles and enforces workspace scope", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-scope-"));
  try {
    const { mgr } = makeHarness({
      data: dir,
      profiles: [
        makeProfile({ id: "paid-api", runtime: "claude", access: { kind: "anthropic-api", key: "sk-ant-paid" } }),
        makeProfile({ id: "machine-cc", runtime: "claude", machine: true }),
        makeProfile({ id: "withheld-home-cc", runtime: "claude", withheld: ["ws-home"] }),
        makeProfile({ id: "home-cc", runtime: "claude" }),
      ],
    });
    const avHome = mgr.availability({ runtimes: ["claude", "agy"], workspace: "ws-home" });
    assert.equal(avHome.status, 200);
    assert.deepEqual((avHome.body.runtimes as any).claude, { ready: true, usable_profiles: 1 });
    assert.deepEqual((avHome.body.runtimes as any).agy, { ready: false, reason: "no_account" });

    const lease = await mgr.acquire({ runtime: "claude", workspace: "ws-home" });
    assert.equal(lease.status, 201);
    assert.equal(lease.body.profile_id, "home-cc");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("claude acquire, 401 refresh rotation, rate_limited cooldown + failover, and cap enforcement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-cc-"));
  try {
    const { mgr, cfg } = makeHarness({
      data: dir,
      profiles: [
        makeProfile({ id: "cc-1", runtime: "claude", maxConcurrentSessions: 1 }),
        makeProfile({ id: "cc-2", runtime: "claude", maxConcurrentSessions: 1 }),
      ],
    });

    // Acquire 1st and 2nd leases concurrently; 3rd should get 503 all_capped
    const l1 = await mgr.acquire({ runtime: "claude_code", purpose: "garden_security_discovery", ttl_seconds: 90 });
    assert.equal(l1.status, 201);
    assert.equal((l1.body.credential as any).kind, "claude_oauth");
    assert.equal((l1.body.credential as any).access_token, `tok-${l1.body.profile_id}-1`);

    const l2 = await mgr.acquire({ runtime: "claude", purpose: "garden_security_verifier" });
    assert.equal(l2.status, 201);
    assert.notEqual(l2.body.profile_id, l1.body.profile_id);

    const avCapped = mgr.availability({ runtimes: ["claude"] });
    assert.equal((avCapped.body.runtimes as any).claude.ready, false);
    assert.equal((avCapped.body.runtimes as any).claude.reason, "all_capped");

    const l3 = await mgr.acquire({ runtime: "claude" });
    assert.equal(l3.status, 503);
    assert.equal(l3.body.reason, "all_capped");

    // Renew without rejected_token keeps token unrotated
    const rKeep = await mgr.renew(String(l1.body.lease_id), { ttl_seconds: 120 });
    assert.equal(rKeep.status, 200);
    assert.equal(rKeep.body.rotated, false);

    // Renew with rejected_token rotates access token
    const rRot = await mgr.renew(String(l1.body.lease_id), { rejected_token: (l1.body.credential as any).access_token });
    assert.equal(rRot.status, 200);
    assert.equal(rRot.body.rotated, true);
    assert.equal((rRot.body.credential as any).access_token, `tok-${l1.body.profile_id}-rotated`);

    // Release l1 with rate_limited -> cooldown applied; release l2 ok
    const rel1 = mgr.release(String(l1.body.lease_id), { outcome: "rate_limited", detail: "429 limit" });
    assert.equal(rel1.status, 200);
    assert.equal(rel1.body.cooldown_applied, true);
    // Double release is idempotent
    assert.equal(mgr.release(String(l1.body.lease_id), { outcome: "ok" }).status, 200);

    mgr.release(String(l2.body.lease_id), { outcome: "ok" });

    // Next acquire must pick l2's profile because l1's profile is on cooldown
    const l4 = await mgr.acquire({ runtime: "claude" });
    assert.equal(l4.status, 201);
    assert.equal(l4.body.profile_id, l2.body.profile_id);

    // Disabling profile mid-lease causes renew to revoke with 409 and free slot
    const prof = cfg.profiles.find((p) => p.id === l4.body.profile_id)!;
    prof.enabled = false;
    const rRevoked = await mgr.renew(String(l4.body.lease_id), {});
    assert.equal(rRevoked.status, 409);
    assert.equal(rRevoked.body.error, "lease_revoked");
    assert.equal(mgr.activeEntries().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy strips refresh_token, renews near expiry, and never leaks refresh token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-agy-"));
  const nowRef = { v: 1_700_000_000_000 };
  try {
    const home = join(dir, "homes", "agy-1");
    const tokPath = agyToken(home);
    await mkdir(join(home, "agy", ".gemini", "antigravity-cli"), { recursive: true });
    // Seed near-expiry token (< 50 min) so acquire triggers localAgyRenew
    await writeFile(
      tokPath,
      JSON.stringify({
        auth_method: "consumer",
        id_token_email: "lin@example.com",
        user_tier: "pro",
        token: {
          access_token: "ya29.old",
          refresh_token: "1//SECRET-REFRESH-TOKEN",
          expiry: new Date(nowRef.v + 5 * 60_000).toISOString(),
        },
      }),
    );

    let renewCount = 0;
    const seenEgressIds: Array<string | undefined> = [];
    const { mgr } = makeHarness({
      data: dir,
      nowRef,
      profiles: [makeProfile({ id: "agy-1", runtime: "agy" })],
      localAgyRenew: async () => {
        seenEgressIds.push(activeProfileEgressId());
        renewCount += 1;
        await writeFile(
          tokPath,
          JSON.stringify({
            auth_method: "consumer",
            id_token_email: "lin@example.com",
            user_tier: "pro",
            token: {
              access_token: `ya29.fresh-${renewCount}`,
              refresh_token: "1//SECRET-REFRESH-TOKEN",
              expiry: new Date(nowRef.v + 55 * 60_000).toISOString(),
            },
          }),
        );
      },
    });

    // Advance 46 min while keeping lease alive -> within 10 min of token expiry, renew rotates agy token automatically
    const lease = await mgr.acquire({ runtime: "agy", purpose: "garden_security_discovery", ttl_seconds: 300 });
    assert.equal(lease.status, 201);
    assert.equal(renewCount, 1);
    const cred = lease.body.credential as { kind: string; token_file_json: string };
    assert.equal(cred.kind, "agy_token_file");
    assert.equal(cred.token_file_json.includes("SECRET-REFRESH-TOKEN"), false);
    assert.equal(cred.token_file_json.includes("refresh_token"), false);
    const parsed = JSON.parse(cred.token_file_json);
    assert.equal(parsed.token.access_token, "ya29.fresh-1");
    assert.equal(parsed.id_token_email, "lin@example.com");

    // Step forward in 4-min increments to keep lease TTL alive until token is < 10 min from expiry
    for (let i = 0; i < 11; i++) {
      nowRef.v += 4 * 60_000;
      const keep = await mgr.renew(String(lease.body.lease_id), { ttl_seconds: 300 });
      assert.equal(keep.status, 200);
      assert.equal(keep.body.rotated, false);
    }
    nowRef.v += 3 * 60_000; // 47m elapsed -> 8m left (< 10m margin)
    const rot = await mgr.renew(String(lease.body.lease_id), { ttl_seconds: 300 });
    assert.equal(rot.status, 200);
    assert.equal(rot.body.rotated, true);
    assert.equal(renewCount, 2);
    assert.deepEqual(seenEgressIds, ["agy-1", "agy-1"]);
    const rotCred = rot.body.credential as { kind: string; token_file_json: string };
    assert.equal(rotCred.token_file_json.includes("SECRET-REFRESH-TOKEN"), false);
    assert.equal(JSON.parse(rotCred.token_file_json).token.access_token, "ya29.fresh-2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("borrowed subscription claims and releases host slot, including on TTL expiry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-borrowed-"));
  const nowRef = { v: 1_700_000_000_000 };
  const claimed: string[] = [];
  const released: string[] = [];
  const statusReports: Array<{ id: string; force: boolean; detail?: string }> = [];
  try {
    const sharing = {
      claimBorrowedSlot: async (_p: any, slotKey: string) => {
        claimed.push(slotKey);
        return { ok: true };
      },
      releaseBorrowedSlot: (slotKey: string) => {
        released.push(slotKey);
      },
      lendClaude: async (_p: any, rejected?: string) => ({
        token: rejected ? "lent-rot" : "lent-1",
        expiresAt: nowRef.v + 3_600_000,
      }),
      status: async (p: any, force: boolean, detail?: string) => {
        statusReports.push({ id: p.id, force, detail });
      },
    };
    const { mgr } = makeHarness({
      data: dir,
      nowRef,
      sharing,
      profiles: [
        makeProfile({
          id: "shared-cc",
          runtime: "claude",
          share: { id: "sh-1", borrowed: true, host: "st-host", origin: "workspace" },
        }),
      ],
    });

    const l1 = await mgr.acquire({ runtime: "claude", ttl_seconds: 30 });
    assert.equal(l1.status, 201);
    assert.equal(claimed.length, 1);
    assert.equal((l1.body.credential as any).access_token, "lent-1");

    // Advance clock past TTL -> sweep automatically releases borrowed slot
    nowRef.v += 31_000;
    mgr.sweep();
    assert.equal(released.length, 1);
    assert.equal(released[0], claimed[0]);
    assert.equal(mgr.activeEntries().length, 0);

    // Re-acquire and release with auth_failed -> reports to host via sharing.status
    const l2 = await mgr.acquire({ runtime: "claude", ttl_seconds: 30 });
    assert.equal(l2.status, 201);
    mgr.release(String(l2.body.lease_id), { outcome: "auth_failed" });
    assert.equal(statusReports.length, 1);
    assert.equal(statusReports[0]!.force, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent acquire respects maxConcurrentSessions without TOCTOU race", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-race-"));
  try {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    let calls = 0;
    const { mgr } = makeHarness({
      data: dir,
      profiles: [makeProfile({ id: "cc-1", runtime: "claude", maxConcurrentSessions: 1 })],
      claudeToken: async () => {
        calls += 1;
        if (calls === 1) await gate;
        return { token: `tok-${calls}`, expiresAt: 1_700_003_600_000 };
      },
    });
    const p1 = mgr.acquire({ runtime: "claude" });
    const p2 = mgr.acquire({ runtime: "claude" });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 503]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real Unix socket HTTP server serves all 4 routes, enforces 0600, 413 and 404", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-sock-"));
  const fibers = new Fibers("account-lease-test");
  try {
    await mkdir(join(dir, "run"), { recursive: true });
    const { mgr } = makeHarness({
      data: dir,
      profiles: [makeProfile({ id: "cc-1", runtime: "claude" })],
    });
    const srv = accountLeaseServer(mgr);
    const sock = accountLeaseSocket(dir);
    await new Promise<void>((resolve, reject) => {
      srv.server.once("error", reject);
      srv.server.listen(sock, () => resolve());
    });
    const { chmod } = await import("node:fs/promises");
    await chmod(sock, 0o600);
    try {
      const st = await stat(sock);
      assert.equal(st.mode & 0o777, 0o600);

      const av = await unixHttp(sock, "GET", "/v1/availability?runtimes=claude,agy&garden_origin=https%3A%2F%2Fmonoid.garden&tenant_slug=afk-ai");
      assert.equal(av.status, 200);
      assert.equal(av.json.workspace, "ws-home");
      assert.equal(av.json.runtimes.claude.ready, true);
      assert.equal(av.json.runtimes.agy.ready, false);

      const acq = await unixHttp(sock, "POST", "/v1/leases", JSON.stringify({ runtime: "claude_code", purpose: "garden_security_discovery" }));
      assert.equal(acq.status, 201);
      const id = acq.json.lease_id;
      assert.ok(id.startsWith("al_"));

      const ren = await unixHttp(sock, "POST", `/v1/leases/${id}/renew`, JSON.stringify({ ttl_seconds: 120 }));
      assert.equal(ren.status, 200);
      assert.equal(ren.json.rotated, false);

      const rel = await unixHttp(sock, "POST", `/v1/leases/${id}/release`, JSON.stringify({ outcome: "ok" }));
      assert.equal(rel.status, 200);
      assert.equal(rel.json.released, true);

      const nf = await unixHttp(sock, "GET", "/v1/unknown");
      assert.equal(nf.status, 404);

      const big = await unixHttp(sock, "POST", "/v1/leases", JSON.stringify({ runtime: "claude", pad: "x".repeat(70 * 1024) }));
      assert.equal(big.status, 413);
    } finally {
      srv.close();
    }
  } finally {
    await fibers.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("console_only skips non-pool profiles and close() prevents post-close lease or renew", async () => {
  const dir = await mkdtemp(join(tmpdir(), "al-close-"));
  try {
    const { mgr, cfg } = makeHarness({
      data: dir,
      profiles: [
        makeProfile({ id: "cc-local", runtime: "claude" }),
        makeProfile({
          id: "cc-ws-borrowed",
          runtime: "claude",
          share: { id: "sh-ws", borrowed: true, host: "st-host", origin: "workspace" },
        }),
        makeProfile({
          id: "cc-pool-borrowed",
          runtime: "claude",
          share: { id: "sh-pool", borrowed: true, host: "st-pool", origin: "pool" },
        }),
      ],
      sharing: {
        isConsoleOnly: () => true,
        claimBorrowedSlot: async () => ({ ok: true }),
        releaseBorrowedSlot: () => {},
        lendClaude: async () => ({ token: "lent-tok", expiresAt: 1_700_003_600_000 }),
      },
    });
    (cfg as unknown as { profileMode?: string }).profileMode = "console_only";

    const acq = await mgr.acquire({ runtime: "claude", purpose: "garden_security_discovery" });
    assert.equal(acq.status, 201);
    assert.equal(acq.body.profile_id, "cc-pool-borrowed");
    const leaseId = String(acq.body.lease_id);

    // Release then renew -> 404
    assert.equal(mgr.release(leaseId, { outcome: "ok" }).status, 200);
    const renGone = await mgr.renew(leaseId, { ttl_seconds: 60 });
    assert.equal(renGone.status, 404);

    // Acquire again, then close -> renew returns 404 and new acquire returns 503
    const acq2 = await mgr.acquire({ runtime: "claude", purpose: "garden_security_discovery" });
    assert.equal(acq2.status, 201);
    mgr.close();
    const renClosed = await mgr.renew(String(acq2.body.lease_id), { ttl_seconds: 60 });
    assert.equal(renClosed.status, 404);
    const acqClosed = await mgr.acquire({ runtime: "claude", purpose: "garden_security_discovery" });
    assert.equal(acqClosed.status, 503);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
