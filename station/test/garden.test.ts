import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sessionInstructions } from "../src/agents/instructions.ts";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, type CloudState, readState, writeState } from "../src/cloud/state.ts";
import {
  GardenSync,
  gardenDir,
  gardenGitconfigContent,
  gardenGitconfigPath,
  gardenPromptLine,
  validGardenOrigin,
} from "../src/garden/index.ts";
import {
  applyGitIdentityEnv,
  codexGitIdentityConfig,
  resolveSessionGitEnv,
  setGitIdentity,
} from "../src/ops/git-identity.ts";
import type { DynamicMcpSpec } from "../src/tools/managed-mcp.ts";

function baseState(overrides: Partial<CloudState> = {}): CloudState {
  return {
    origin: "https://app.still.fail",
    station: "a".repeat(64),
    workspace: "ws_home",
    workspace_name: "Home",
    name: "Station 1",
    relay_url: "https://relay.still.fail",
    relay_urls: ["https://relay.still.fail"],
    grant_keys: {},
    peers: [],
    revocations: [],
    ...overrides,
  };
}

test("cloud.json persists and restores garden for full workspaces and strips it for rigs", () => {
  const data = mkdtempSync(join(tmpdir(), "stillfail-garden-state-"));
  try {
    const gardenHome = {
      origin: "https://monoid.garden",
      tenant_slug: "acme",
      handle: "monoid-bot",
      token: "mg_tok_home_123",
    };
    const gardenJoined = {
      origin: "http://127.0.0.1:8787",
      tenant_slug: "local-dev",
      handle: "dev-bot",
      token: "mg_tok_joined_456",
    };
    writeState(
      data,
      baseState({
        garden: gardenHome,
        joined: [
          { workspace: "ws_joined", workspace_name: "Joined", name: "S1", peers: [], revocations: [], garden: gardenJoined },
          {
            workspace: "ws_rig",
            workspace_name: "Rig",
            name: "S1",
            peers: [],
            revocations: [],
            rig: { owner: "u1", owner_email: "a@example.com", owner_name: "Alice", person: "b".repeat(64) },
            garden: gardenHome,
          },
        ],
      }),
    );
    const loaded = readState(data)!;
    assert.deepEqual(loaded.garden, gardenHome);
    assert.deepEqual(loaded.joined?.find((j) => j.workspace === "ws_joined")?.garden, gardenJoined);
    assert.equal(loaded.joined?.find((j) => j.workspace === "ws_rig")?.garden, undefined);

    // Presence state frame updates garden and strips it on rig/oneway.
    const cloud = new Cloud(data);
    applyState(
      cloud,
      JSON.stringify({
        type: "state",
        workspace: "ws_home",
        workspace_name: "Home",
        name: "Station 1",
        origin: "https://app.still.fail",
        relay_url: "https://relay.still.fail",
        relay_urls: ["https://relay.still.fail"],
        grant_keys: {},
        peers: [],
        revocations: [],
        garden: { origin: "https://monoid.garden/", tenant_slug: "acme-2", handle: "bot-2", token: "mg_tok_updated" },
        workspaces: [
          {
            workspace: "ws_oneway",
            workspace_name: "Oneway",
            name: "S1",
            access: "oneway",
            peers: [],
            revocations: [],
            garden: gardenHome,
          },
        ],
      }),
    );
    assert.deepEqual(cloud.gardenFor("ws_home"), {
      origin: "https://monoid.garden",
      tenant_slug: "acme-2",
      handle: "bot-2",
      token: "mg_tok_updated",
    });
    assert.equal(cloud.gardenFor("ws_oneway"), null);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("GardenSync reconciles dynamic MCP, 0600 gitconfig, injection guards, orphan cleanup, and rig exclusion", async () => {
  const data = mkdtempSync(join(tmpdir(), "stillfail-garden-sync-"));
  try {
    // Injection and origin validation checks.
    assert.equal(validGardenOrigin("https://monoid.garden/"), "https://monoid.garden");
    assert.equal(validGardenOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
    assert.equal(validGardenOrigin("http://monoid.garden"), null);
    assert.equal(validGardenOrigin("https://monoid.garden/path"), null);
    assert.equal(validGardenOrigin('https://monoid.garden"]\n[core]'), null);
    assert.equal(gardenGitconfigContent("https://monoid.garden", "bad token\nwith newline"), null);
    assert.equal(
      gardenGitconfigContent("https://monoid.garden", "mg_tok_abc"),
      '[http "https://monoid.garden/"]\n\textraheader = Authorization: Bearer mg_tok_abc\n',
    );

    const dynamic = new Map<string, DynamicMcpSpec>();
    const cleared: string[] = [];
    const fakeMcp = {
      async setDynamicServer(key: string, spec: DynamicMcpSpec) {
        dynamic.set(key, spec);
      },
      async clearDynamicServer(key: string) {
        dynamic.delete(key);
        cleared.push(key);
      },
    };
    const sync = new GardenSync(data, fakeMcp);
    const garden = {
      origin: "https://monoid.garden",
      tenant_slug: "acme",
      handle: "monoid-bot",
      token: "mg_tok_live_1",
    };

    await sync.sync(
      baseState({
        garden,
        joined: [
          {
            workspace: "ws_rig",
            workspace_name: "Rig",
            name: "S1",
            peers: [],
            revocations: [],
            rig: { owner: "u1", owner_email: "a@example.com", owner_name: "Alice", person: "b".repeat(64) },
            garden,
          },
        ],
      }),
    );

    // Full workspace mounted; rig excluded.
    assert.ok(dynamic.has("garden:ws_home"));
    assert.equal(dynamic.has("garden:ws_rig"), false);
    assert.deepEqual(dynamic.get("garden:ws_home"), {
      name: "garden",
      workspace: "ws_home",
      cfg: {
        type: "http",
        url: "https://monoid.garden/mcp",
        headers: { Authorization: "Bearer mg_tok_live_1" },
        enabled: true,
        shared: false,
      },
    });

    const cfgPath = gardenGitconfigPath(data, "ws_home");
    const rigCfgPath = gardenGitconfigPath(data, "ws_rig");
    assert.ok(existsSync(cfgPath));
    assert.equal(existsSync(rigCfgPath), false);
    assert.equal(
      readFileSync(cfgPath, "utf8"),
      '[http "https://monoid.garden/"]\n\textraheader = Authorization: Bearer mg_tok_live_1\n',
    );
    if (process.platform !== "win32") {
      assert.equal(statSync(gardenDir(data)).mode & 0o777, 0o700);
      assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    }

    // Disconnect removes gitconfig and clears dynamic MCP server.
    await sync.sync(baseState());
    assert.equal(existsSync(cfgPath), false);
    assert.equal(dynamic.has("garden:ws_home"), false);
    assert.ok(cleared.includes("garden:ws_home"));

    // Removed station (`removed_at` set) also removes gitconfig and clears dynamic MCP server.
    await sync.sync(baseState({ garden }));
    assert.equal(existsSync(cfgPath), true);
    assert.equal(dynamic.has("garden:ws_home"), true);
    await sync.sync(baseState({ garden, removed_at: 1_700_000_000 }));
    assert.equal(existsSync(cfgPath), false);
    assert.equal(dynamic.has("garden:ws_home"), false);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("Real git config --get-urlmatch resolves Garden header with and without member identity, and ignores missing file", async () => {
  const data = mkdtempSync(join(tmpdir(), "stillfail-garden-git-"));
  try {
    const sync = new GardenSync(data, null);
    await sync.sync(
      baseState({
        garden: {
          origin: "https://monoid.garden",
          tenant_slug: "acme",
          handle: "monoid-bot",
          token: "mg_tok_git_real",
        },
      }),
    );

    const runGit = (args: string[], env: Record<string, string | undefined>) =>
      spawnSync("git", args, {
        cwd: data,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: data, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env },
        encoding: "utf8",
      });

    // 1. No member git identity configured -> include.path still injected!
    const noMemberId = await resolveSessionGitEnv(data, "ws_home", null);
    assert.ok(noMemberId !== null);
    assert.equal(noMemberId.member, undefined);
    assert.equal(noMemberId.gardenConfigPath, gardenGitconfigPath(data, "ws_home"));

    const envNoMember: Record<string, string | undefined> = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "advice.detachedHead",
      GIT_CONFIG_VALUE_0: "false",
    };
    applyGitIdentityEnv(envNoMember, noMemberId);
    assert.equal(envNoMember.GIT_CONFIG_COUNT, "2");
    assert.equal(envNoMember.GIT_CONFIG_KEY_0, "advice.detachedHead");
    assert.equal(envNoMember.GIT_CONFIG_KEY_1, "include.path");
    assert.equal(envNoMember.STILLFAIL_GIT_MEMBER, undefined);

    const matched = runGit(["config", "--get-urlmatch", "http.extraheader", "https://monoid.garden/acme/repo.git"], envNoMember);
    assert.equal(matched.status, 0);
    assert.equal(matched.stdout.trim(), "Authorization: Bearer mg_tok_git_real");

    const otherOrigin = runGit(["config", "--get-urlmatch", "http.extraheader", "https://github.com/org/repo.git"], envNoMember);
    assert.notEqual(otherOrigin.status, 0);
    assert.equal(otherOrigin.stdout.trim(), "");

    // Codex config also carries include.path without member identity.
    const codexCfg = codexGitIdentityConfig(noMemberId);
    assert.equal(codexCfg["shell_environment_policy.set.GIT_CONFIG_COUNT"], "1");
    assert.equal(codexCfg["shell_environment_policy.set.GIT_CONFIG_KEY_0"], "include.path");
    assert.equal(codexCfg["shell_environment_policy.set.GIT_CONFIG_VALUE_0"], gardenGitconfigPath(data, "ws_home"));

    // 2. With member git identity configured -> both user.* and Garden header active!
    await setGitIdentity(data, {
      workspace: "ws_home",
      email: "alice@example.com",
      gitName: "Alice Dev",
      gitEmail: "alice@acme.test",
    });
    const withMemberId = await resolveSessionGitEnv(data, "ws_home", "alice@example.com");
    const envWithMember: Record<string, string | undefined> = {};
    applyGitIdentityEnv(envWithMember, withMemberId);
    assert.equal(envWithMember.STILLFAIL_GIT_MEMBER, "alice@example.com");
    assert.equal(runGit(["config", "--get", "user.name"], envWithMember).stdout.trim(), "Alice Dev");
    assert.equal(runGit(["config", "--get", "user.email"], envWithMember).stdout.trim(), "alice@acme.test");
    assert.equal(
      runGit(["config", "--get-urlmatch", "http.extraheader", "https://monoid.garden/acme/repo.git"], envWithMember).stdout.trim(),
      "Authorization: Bearer mg_tok_git_real",
    );

    // 3. Disconnect deletes file -> existing env silently stops matching with zero errors!
    await sync.sync(baseState());
    const afterDisconnect = runGit(["config", "--get-urlmatch", "http.extraheader", "https://monoid.garden/acme/repo.git"], envNoMember);
    assert.notEqual(afterDisconnect.status, 0);
    assert.equal(afterDisconnect.stdout.trim(), "");
    assert.equal(afterDisconnect.stderr.trim(), "");
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("sessionInstructions appends the exact 1-line Garden hint only when connected", () => {
  const without = sessionInstructions("/tmp/ws", null, "/tmp/repos", "/tmp/MEMORY.md", "", "", "Station 1");
  assert.equal(without.includes("Monoid Garden is connected"), false);

  const garden = { origin: "https://monoid.garden", tenant_slug: "acme", handle: "monoid-bot" };
  const withGarden = sessionInstructions("/tmp/ws", null, "/tmp/repos", "/tmp/MEMORY.md", "", "", "Station 1", true, true, "", null, true, garden);
  assert.ok(withGarden.includes(gardenPromptLine(garden)));
});
