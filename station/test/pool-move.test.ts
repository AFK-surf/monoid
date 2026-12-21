import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkConfig } from "../src/accounts/check.ts";
import { Refused } from "../src/mesh/bus.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Sharing } from "../src/share/index.ts";
import { OUTSIDE_SHARE_METHODS, parsePoolConfig, POOL_CONSUMER_ASKS, POOL_HOST_TELLS, PoolConfigError } from "../src/share/pool.ts";

const SRC_ST = "a".repeat(64);
const DST_ST = "b".repeat(64);
const BAD_ST = "e".repeat(64);

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), `${prefix}-`));

const makeCloud = (station: string, home: string) =>
  ({
    state: {
      origin: "https://cloud.example",
      workspace: home,
      workspace_name: "Pool Team",
      station,
      token: "t",
    },
    home: () => home,
    membership: () => null,
    workspaces: () => [home],
    removed: () => false,
    onChange: () => () => {},
  }) as any;

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

function codexJwt(email: string, accountId: string, userId: string): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({
      email,
      sub: userId,
      "https://api.openai.com/auth": {
        chatgpt_account_id: accountId,
        chatgpt_user_id: userId,
      },
    }),
  ).toString("base64url");
  return `${hdr}.${body}.sig`;
}

function writeClaudeProfile(dir: string, id: string, email: string, token: string): void {
  const homeDir = join(dir, "homes", id);
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email } }));
  writeFileSync(join(homeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
  const cfgPath = join(dir, "config.json");
  const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : { profiles: [] };
  cfg.profiles.push({
    id,
    name: `Synthetic ${id}`,
    runtime: "claude",
    access: { kind: "subscription" },
    home: `homes/${id}`,
    env: {},
  });
  writeFileSync(cfgPath, JSON.stringify(cfg));
}

function writeCodexProfile(dir: string, id: string, email: string, accountId: string, userId: string): void {
  const homeDir = join(dir, "homes", id);
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, "auth.json"), JSON.stringify({ tokens: { account_id: accountId, id_token: codexJwt(email, accountId, userId), access_token: `tok-${accountId}` } }));
  const cfgPath = join(dir, "config.json");
  const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : { profiles: [] };
  cfg.profiles.push({
    id,
    name: `Codex ${id}`,
    runtime: "codex",
    access: { kind: "subscription" },
    home: `homes/${id}`,
    env: {},
  });
  writeFileSync(cfgPath, JSON.stringify(cfg));
}

function makeClaudeTakeReq(moveId: string, pid: string, email: string, token: string, asWs?: string) {
  return {
    method: "share.poolTake",
    move_id: moveId,
    profileId: pid,
    profile: {
      runtime: "claude",
      name: "Moved",
      access: { kind: "subscription" },
      env: { HTTPS_PROXY: "http://old-proxy" },
    },
    email,
    credentials: {
      ".claude.json": b64(JSON.stringify({ oauthAccount: { emailAddress: email } })),
      ".credentials.json": b64(JSON.stringify({ claudeAiOauth: { accessToken: token } })),
    },
    ...(asWs ? { from: asWs, as: asWs } : {}),
  };
}

function makeSharing(dir: string, station: string, home: string, ask: (st: string, ws: string | null, req: any) => Promise<any>) {
  const config = new ConfigFile(dir);
  config.check = checkConfig;
  return new Sharing({
    data: dir,
    config,
    cloud: makeCloud(station, home),
    ask,
    agentHome: () => join(dir, "agent"),
    env: {},
    claudeToken: async () => {
      throw new Error("no lend");
    },
    codexRenewRunning: async () => false,
    status: async () => ({ check: null, quota: null }),
    changed: () => {},
  });
}

test("pool move config validation and outside allowlist boundaries", () => {
  assert.ok(OUTSIDE_SHARE_METHODS.has("share.poolTake"));
  assert.ok(!POOL_CONSUMER_ASKS.has("share.poolTake"));
  assert.ok(!POOL_HOST_TELLS.has("share.poolTake"));

  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "none",
        leases: [],
        trusted_hosts: [],
        move_accepts: [{ id: "mv_1", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "claude-1" }],
      }),
    PoolConfigError,
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "consumer",
        leases: [],
        trusted_hosts: [],
        move_ops: [{ id: "mv_1", profile_id: "claude-1", to_station: DST_ST, to_workspace: "ws-dst" }],
      }),
    PoolConfigError,
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_ops: [
          { id: "dup", profile_id: "p1", to_station: DST_ST, to_workspace: "ws-dst" },
          { id: "dup", profile_id: "p2", to_station: DST_ST, to_workspace: "ws-dst" },
        ],
      }),
    PoolConfigError,
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_accepts: [{ id: "mv_bad", from_station: "short", from_workspace: "ws-src", source_profile_id: "claude-1" }],
      }),
    PoolConfigError,
  );
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_accepts: [{ id: "mv_eg", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "claude-1", egress: { source_ip: "not-an-ip" } }],
      }),
    PoolConfigError,
  );

  const ok = parsePoolConfig({
    revision: 2,
    role: "pool",
    leases: [],
    trusted_hosts: [],
    move_accepts: [{ id: "mv_a", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "claude-1", runtime: "claude", egress: { source_ip: "10.0.0.2" } }],
    move_ops: [{ id: "mv_b", profile_id: "claude-2", to_station: DST_ST, to_workspace: "ws-dst" }],
  });
  assert.equal(ok.move_accepts?.length, 1);
  assert.equal(ok.move_ops?.length, 1);
  assert.equal(ok.move_accepts?.[0]?.egress?.source_ip, "10.0.0.2");
});

test("servePoolTake: same-ws, cross-ws, unauthorized peer, strict egress, idempotent replay, email & codex identity dedup", async () => {
  const dir = temp("pool-move-target");
  let sharing: Sharing | null = null;
  try {
    mkdirSync(join(dir, "homes"), { recursive: true });
    mkdirSync(join(dir, "agent", "skills"), { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [] }));
    writeCodexProfile(dir, "codex-existing", "maya@example.com", "acct-personal", "user-1");
    sharing = makeSharing(dir, DST_ST, "ws-dst", async () => {
      throw new Error("no outbound");
    });

    await sharing.putPoolConfig(
      parsePoolConfig({
        revision: 1,
        role: "pool",
        egress_strict: true,
        leases: [],
        trusted_hosts: [],
        move_accepts: [
          { id: "mv_no_eg", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "claude-1", runtime: "claude" },
          { id: "mv_ok", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "claude-1", runtime: "claude", egress: { source_ip: "10.0.0.9" } },
          { id: "mv_same", from_station: SRC_ST, from_workspace: "ws-dst", source_profile_id: "claude-same", runtime: "claude", egress: { source_ip: "10.0.0.10" } },
        ],
      }),
    );

    // Unauthorized peer is refused transiently (not prefixed with permanent:).
    await assert.rejects(
      sharing.handleOutside(BAD_ST, makeClaudeTakeReq("mv_ok", "claude-1", "lin@example.com", "tok-1", "ws-src"), "ws-dst"),
      (e: unknown) => e instanceof Error && !e.message.startsWith("permanent:"),
    );

    // Strict egress without binding fails permanently.
    await assert.rejects(
      sharing.handleOutside(SRC_ST, makeClaudeTakeReq("mv_no_eg", "claude-1", "lin@example.com", "tok-1", "ws-src"), "ws-dst"),
      (e: unknown) => e instanceof Error && e.message.startsWith("permanent:") && e.message.includes("egress_strict"),
    );

    // Cross-ws accept writes profile, resets env, pre-installs egress.
    const taken = await sharing.handleOutside(SRC_ST, makeClaudeTakeReq("mv_ok", "claude-1", "lin@example.com", "tok-1", "ws-src"), "ws-dst");
    assert.equal(taken.taken, true);
    assert.equal(taken.profile_id, "claude-1");
    const cfg1 = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    const prof1 = cfg1.profiles.find((p: any) => p.id === "claude-1");
    assert.ok(prof1);
    assert.deepEqual(prof1.env, {});
    const poolJson1 = JSON.parse(readFileSync(join(dir, "share", "pool.json"), "utf8"));
    assert.equal(poolJson1.account_egress["claude-1"].source_ip, "10.0.0.9");

    // Idempotent replay preserves refreshed target token.
    const credPath = join(dir, "homes", "claude-1", ".credentials.json");
    writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { accessToken: "tok-refreshed" } }));
    const replay = await sharing.handleOutside(SRC_ST, makeClaudeTakeReq("mv_ok", "claude-1", "lin@example.com", "tok-1", "ws-src"), "ws-dst");
    assert.deepEqual(replay, { taken: true, profile_id: "claude-1" });
    assert.ok(readFileSync(credPath, "utf8").includes("tok-refreshed"));

    // Same-ws handle works with matching workspace.
    const sameTaken = await sharing.handle(SRC_ST, makeClaudeTakeReq("mv_same", "claude-same", "kai@example.com", "tok-kai"), "ws-dst");
    assert.equal(sameTaken.taken, true);
    assert.equal(sameTaken.profile_id, "claude-same");

    // Carry-forward preserves target egress binding when an unrelated config omits account_egress.
    const stAfter = await sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", egress_strict: true, leases: [], trusted_hosts: [] }));
    assert.equal(stAfter.pool_move_supported, true);
    const poolJson2 = JSON.parse(readFileSync(join(dir, "share", "pool.json"), "utf8"));
    assert.equal(poolJson2.account_egress["claude-1"].source_ip, "10.0.0.9");
    assert.equal(poolJson2.account_egress["claude-same"].source_ip, "10.0.0.10");

    // Duplicate email fails permanently.
    await sharing.putPoolConfig(
      parsePoolConfig({
        revision: 3,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_accepts: [
          { id: "mv_dup", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "claude-dup" },
          { id: "mv_cx_same", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "codex-same" },
          { id: "mv_cx_other", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "codex-other" },
        ],
      }),
    );
    await assert.rejects(
      sharing.handleOutside(SRC_ST, makeClaudeTakeReq("mv_dup", "claude-dup", "LIN@EXAMPLE.COM", "tok-2", "ws-src"), "ws-dst"),
      (e: unknown) => e instanceof Error && e.message.startsWith("permanent:") && e.message.includes("already has an account"),
    );

    // Codex dedup uses ChatGPT workspace/user identity instead of email alone.
    await sharing.putPoolConfig(
      parsePoolConfig({
        revision: 4,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_accepts: [
          { id: "mv_cx_same", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "codex-same" },
          { id: "mv_cx_other", from_station: SRC_ST, from_workspace: "ws-src", source_profile_id: "codex-other" },
        ],
      }),
    );
    const makeCodexReq = (moveId: string, pid: string, accountId: string) => ({
      method: "share.poolTake",
      move_id: moveId,
      profileId: pid,
      profile: { runtime: "codex", name: pid, access: { kind: "subscription" }, env: {} },
      email: "maya@example.com",
      credentials: {
        "auth.json": b64(JSON.stringify({ tokens: { account_id: accountId, id_token: codexJwt("maya@example.com", accountId, "user-1"), access_token: `tok-${accountId}` } })),
      },
      from: "ws-src",
      as: "ws-src",
    });
    await assert.rejects(
      sharing.handleOutside(SRC_ST, makeCodexReq("mv_cx_same", "codex-same", "acct-personal"), "ws-dst"),
      (e: unknown) => e instanceof Error && e.message.startsWith("permanent:") && e.message.includes("Codex"),
    );
    const cxTeam = await sharing.handleOutside(SRC_ST, makeCodexReq("mv_cx_other", "codex-other", "acct-team"), "ws-dst");
    assert.equal(cxTeam.taken, true);
    assert.equal(cxTeam.profile_id, "codex-other");
  } finally {
    await sharing?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source side: moving locks, transient retry, cancel-while-in-flight removes source on taken:true, permanent failure unlocks", async () => {
  const dir = temp("pool-move-source");
  let sharing: Sharing | null = null;
  try {
    mkdirSync(join(dir, "homes"), { recursive: true });
    mkdirSync(join(dir, "agent", "skills"), { recursive: true });
    writeClaudeProfile(dir, "claude-move", "kai@example.com", "tok-kai");
    writeClaudeProfile(dir, "claude-perm", "maya@example.com", "tok-maya");

    let resolveInflight!: (v: any) => void;
    let askMode: "hold" | "transient" | "perm" = "transient";
    let calls = 0;
    let onHold!: () => void;
    const holdReached = new Promise<void>((r) => { onHold = r; });

    sharing = makeSharing(dir, SRC_ST, "ws-src", async (_st, _ws, req) => {
      if (req.method !== "share.poolTake") throw new Error("unexpected method");
      calls++;
      if (askMode === "transient") throw new Error("dial timeout");
      if (askMode === "perm") throw new Refused("permanent: target pool already has an account for maya@example.com");
      onHold();
      return await new Promise((resolve) => {
        resolveInflight = resolve;
      });
    });

    // Transient failure keeps lock and records no result.
    const st1 = await sharing.putPoolConfig(
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_ops: [{ id: "mv_1", profile_id: "claude-move", to_station: DST_ST, to_workspace: "ws-dst" }],
      }),
    );
    assert.equal(st1.pool_move_supported, true);
    const acc1 = st1.accounts.find((a: any) => a.profile_id === "claude-move");
    assert.equal(acc1.lendable, false);
    assert.ok(String(acc1.refusal).includes("being moved"));
    await assert.rejects(
      sharing.handleOutside(DST_ST, { method: "share.lend", id: "sh-1", as: "ws-dst" }, "ws-src"),
      Error,
    );
    await sharing.drainPoolMoves();
    assert.equal(calls, 1);
    const stAfterTransient = await sharing.poolState();
    assert.equal((stAfterTransient.move_results ?? []).length, 0);

    // Permanent failure unlocks profile without deleting it.
    askMode = "perm";
    await sharing.putPoolConfig(
      parsePoolConfig({
        revision: 2,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_ops: [{ id: "mv_perm", profile_id: "claude-perm", to_station: DST_ST, to_workspace: "ws-dst" }],
      }),
    );
    await sharing.drainPoolMoves();
    const stPerm = await sharing.poolState();
    const permRes = stPerm.move_results.find((r: any) => r.id === "mv_perm");
    assert.equal(permRes.state, "failed");
    assert.ok(permRes.error.includes("already has an account"));
    assert.ok(existsSync(join(dir, "homes", "claude-perm")));

    // Cancel while in flight: if target still answers taken:true, source profile and home MUST be removed.
    askMode = "hold";
    await sharing.putPoolConfig(
      parsePoolConfig({
        revision: 3,
        role: "pool",
        leases: [],
        trusted_hosts: [],
        move_ops: [{ id: "mv_hold", profile_id: "claude-move", to_station: DST_ST, to_workspace: "ws-dst" }],
      }),
    );
    await holdReached;
    await sharing.putPoolConfig(parsePoolConfig({ revision: 4, role: "pool", leases: [], trusted_hosts: [] }));
    resolveInflight({ taken: true, profile_id: "claude-move-2" });

    await sharing.drainPoolMoves();
    const stDone = await sharing.poolState();
    const doneRes = stDone.move_results.find((r: any) => r.id === "mv_hold");
    assert.deepEqual(doneRes, { id: "mv_hold", state: "done", target_profile_id: "claude-move-2" });
    const cfgFinal = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    assert.ok(!cfgFinal.profiles.some((p: any) => p.id === "claude-move"));
    assert.ok(!existsSync(join(dir, "homes", "claude-move")));
    assert.ok(cfgFinal.profiles.some((p: any) => p.id === "claude-perm"));
  } finally {
    await sharing?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
