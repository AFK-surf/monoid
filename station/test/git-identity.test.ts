// Per-member Git commit identity and isolated GH_CONFIG_DIR tests:
// storage/validation, real concurrent git commit isolation without touching ~/.gitconfig, Codex thread-level
// shell_environment_policy, gh api user sync, per-member login isolation, MCP tool and admin routes, and driver envs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agyEnv } from "../src/agents/agy.ts";
import { devinEnv } from "../src/agents/devin.ts";
import { grokEnv } from "../src/agents/grok.ts";
import { hermesEnv } from "../src/agents/hermes.ts";
import { gitIdentityRoutes, gitIdentityTools } from "../src/git-identity/module.ts";
import { Logins } from "../src/logins/index.ts";
import { act } from "../src/logins/tool.ts";
import {
  applyGitIdentityEnv,
  codexGitIdentityConfig,
  deleteGitIdentity,
  ensureMemberGhDir,
  getGitIdentity,
  githubHostFromCommand,
  hasMemberGhLogin,
  listGitIdentities,
  memberGhDir,
  normalizeGithubHost,
  normalizeMemberEmail,
  probeMemberGh,
  resolveMemberEmail,
  resolveSessionGitIdentity,
  setGitIdentity,
  syncMemberGitIdentity,
} from "../src/ops/git-identity.ts";
import { openOptions } from "../src/sessions/actor.ts";
import { applyJobGitIdentity } from "../src/jobs/jobs.ts";
import { Store } from "../src/store/store.ts";

function tempDir(prefix = "sf-git-id-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeFakeGhHosts(dataDir: string, email: string, user: string, host = "github.com"): string {
  const dir = memberGhDir(dataDir, email);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "hosts.yml"), `${host}:\n    user: ${user}\n    git_protocol: https\n`, { mode: 0o600 });
  return dir;
}

test("email, host, and Slack identity resolution", () => {
  assert.equal(normalizeMemberEmail("  Alice@Example.COM "), "alice@example.com");
  assert.equal(normalizeMemberEmail("local"), null);
  assert.equal(normalizeMemberEmail("slack:c1:U123"), null);

  assert.equal(normalizeGithubHost(undefined), "github.com");
  assert.equal(normalizeGithubHost("GHE.Company.COM"), "ghe.company.com");
  assert.throws(() => normalizeGithubHost("https://github.com/evil"), /invalid GitHub host/);

  assert.equal(resolveMemberEmail("Alice@Example.com"), "alice@example.com");
  assert.equal(
    resolveMemberEmail("slack:c1:U999", (u) => (u === "U999" ? "bob@example.com" : null)),
    "bob@example.com",
  );
  assert.equal(
    resolveMemberEmail("slack:c1:U888", (u) => (u === "slack:c1:U888" ? "carol@example.com" : null)),
    "carol@example.com",
  );
  assert.equal(resolveMemberEmail("slack:c1:U000", () => null), null);

  assert.equal(githubHostFromCommand(["gh", "auth", "login", "-h", "ghe.internal"]), "ghe.internal");
  assert.equal(githubHostFromCommand(["gh", "auth", "login", "--hostname=git.corp.local"]), "git.corp.local");
  assert.equal(githubHostFromCommand(["gh", "auth", "login", "--web"]), "github.com");
});

test("member Git identity CRUD, fingerprint stability, and single-user fallback", async () => {
  const data = tempDir();
  try {
    // Unconfigured member resolves to null (preserves existing machine-wide default).
    assert.equal(await resolveSessionGitIdentity(data, "alice@example.com"), null);
    assert.equal(await hasMemberGhLogin(data, "alice@example.com"), false);

    await assert.rejects(() => setGitIdentity(data, { email: "not-an-email", gitName: "X" }), /invalid member email/);
    await assert.rejects(() => setGitIdentity(data, { email: "alice@example.com" }), /provide at least/);
    await assert.rejects(() => setGitIdentity(data, { email: "alice@example.com", gitName: "Line1\nLine2" }), /single line/);
    await assert.rejects(() => setGitIdentity(data, { email: "alice@example.com", gitEmail: "bad" }), /invalid gitEmail/);

    const saved = await setGitIdentity(data, {
      email: "Alice@Example.com",
      gitName: "Alice Dev",
      gitEmail: "alice@users.noreply.github.com",
      githubLogin: "alice-dev",
    }, 1000);
    assert.equal(saved.email, "alice@example.com");
    assert.equal((await getGitIdentity(data, "alice@example.com"))?.gitName, "Alice Dev");

    const resolved1 = await resolveSessionGitIdentity(data, "alice@example.com");
    assert.ok(resolved1 !== null);
    assert.equal(resolved1.gitName, "Alice Dev");
    assert.equal(resolved1.gitEmail, "alice@users.noreply.github.com");
    assert.equal(resolved1.ghConfigDir, undefined);

    // Signing in to isolated GH_CONFIG_DIR updates resolved state and changes fingerprint.
    const ghDir = writeFakeGhHosts(data, "alice@example.com", "alice-dev");
    assert.equal(await hasMemberGhLogin(data, "alice@example.com"), true);
    const resolved2 = await resolveSessionGitIdentity(data, "alice@example.com");
    assert.ok(resolved2 !== null);
    assert.equal(resolved2.ghConfigDir, ghDir);
    assert.notEqual(resolved2.fingerprint, resolved1.fingerprint);

    assert.equal((await listGitIdentities(data)).length, 1);
    assert.equal(await deleteGitIdentity(data, "alice@example.com", { logout: true }), true);
    assert.equal(await getGitIdentity(data, "alice@example.com"), null);
    assert.equal(existsSync(ghDir), false);
    assert.equal(await resolveSessionGitIdentity(data, "alice@example.com"), null);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("two workspace members commit concurrently in the same repo with isolated git author and GH_CONFIG_DIR", async () => {
  const data = tempDir("sf-git-data-");
  const repo = tempDir("sf-git-repo-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Station Default"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "default@station.local"], { cwd: repo });

    await setGitIdentity(data, { email: "alice@example.com", gitName: "Alice Dev", gitEmail: "101+alice@users.noreply.github.com", githubLogin: "alice" });
    await setGitIdentity(data, { email: "bob@example.com", gitName: "Bob Eng", gitEmail: "202+bob@users.noreply.github.com", githubLogin: "bob" });
    const aliceGh = writeFakeGhHosts(data, "alice@example.com", "alice");
    const bobGh = writeFakeGhHosts(data, "bob@example.com", "bob");
    assert.notEqual(aliceGh, bobGh);

    const aliceId = await resolveSessionGitIdentity(data, "alice@example.com");
    const bobId = await resolveSessionGitIdentity(data, "bob@example.com");

    // Simulate a polluted station environment with global GH_TOKEN, GIT_AUTHOR_NAME, and existing GIT_CONFIG_COUNT=1.
    const baseEnv = (): Record<string, string> => ({
      ...(process.env as Record<string, string>),
      GH_TOKEN: "machine-global-token",
      GITHUB_TOKEN: "machine-global-token-2",
      GIT_AUTHOR_NAME: "Wrong Env Author",
      GIT_AUTHOR_EMAIL: "wrong@env.local",
      GIT_COMMITTER_NAME: "Wrong Env Committer",
      GIT_COMMITTER_EMAIL: "wrong-committer@env.local",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
    });

    const envAlice = applyGitIdentityEnv(baseEnv(), aliceId);
    const envBob = applyGitIdentityEnv(baseEnv(), bobId);

    // Credentials and author env vars are isolated and never clobber existing GIT_CONFIG_KEY_0.
    assert.equal(envAlice.GH_CONFIG_DIR, aliceGh);
    assert.equal(envBob.GH_CONFIG_DIR, bobGh);
    assert.equal(envAlice.GH_TOKEN, undefined);
    assert.equal(envAlice.GITHUB_TOKEN, undefined);
    assert.equal(envAlice.GIT_AUTHOR_NAME, undefined);
    assert.equal(envAlice.GIT_CONFIG_KEY_0, "core.autocrlf");
    assert.equal(envAlice.GIT_CONFIG_VALUE_0, "false");
    assert.equal(envAlice.STILLFAIL_GIT_MEMBER, "alice@example.com");
    assert.equal(envBob.STILLFAIL_GIT_MEMBER, "bob@example.com");

    // Alice commits.
    writeFileSync(join(repo, "alice.txt"), "hello from alice\n");
    execFileSync("git", ["add", "alice.txt"], { cwd: repo, env: envAlice });
    execFileSync("git", ["commit", "-q", "-m", "alice commit"], { cwd: repo, env: envAlice });

    // Bob commits in the same repo.
    writeFileSync(join(repo, "bob.txt"), "hello from bob\n");
    execFileSync("git", ["add", "bob.txt"], { cwd: repo, env: envBob });
    execFileSync("git", ["commit", "-q", "-m", "bob commit"], { cwd: repo, env: envBob });

    // Explicit --author still works when requested.
    writeFileSync(join(repo, "custom.txt"), "custom author\n");
    execFileSync("git", ["add", "custom.txt"], { cwd: repo, env: envAlice });
    execFileSync("git", ["commit", "-q", "--author=Guest <guest@example.com>", "-m", "guest commit"], { cwd: repo, env: envAlice });

    const logOut = execFileSync("git", ["log", "--reverse", "--format=%s | %an <%ae> | %cn <%ce>"], { cwd: repo, encoding: "utf8" }).trim().split("\n");
    assert.deepEqual(logOut, [
      "alice commit | Alice Dev <101+alice@users.noreply.github.com> | Alice Dev <101+alice@users.noreply.github.com>",
      "bob commit | Bob Eng <202+bob@users.noreply.github.com> | Bob Eng <202+bob@users.noreply.github.com>",
      "guest commit | Guest <guest@example.com> | Alice Dev <101+alice@users.noreply.github.com>",
    ]);

    // Repo local config remains completely untouched.
    assert.equal(execFileSync("git", ["config", "--local", "user.name"], { cwd: repo, encoding: "utf8" }).trim(), "Station Default");
    // Credential helper is set per-process to clear global helpers and delegate to `gh auth git-credential`.
    const helpers = execFileSync("git", ["config", "--get-all", "credential.https://github.com.helper"], { cwd: repo, env: envAlice, encoding: "utf8" }).trim().split("\n");
    assert.equal(helpers.at(-1), "!gh auth git-credential");
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("codexGitIdentityConfig isolates shared app-server threads via shell_environment_policy", async () => {
  const data = tempDir();
  try {
    await setGitIdentity(data, { email: "alice@example.com", gitName: "Alice Dev", gitEmail: "alice@example.com" });
    const ghDir = writeFakeGhHosts(data, "alice@example.com", "alice");
    const identity = await resolveSessionGitIdentity(data, "alice@example.com");

    const cfg = codexGitIdentityConfig(identity, {
      GH_TOKEN: "global-token",
      GIT_AUTHOR_NAME: "Global Author",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    });

    assert.equal(cfg["shell_environment_policy.set.GH_CONFIG_DIR"], ghDir);
    assert.equal(cfg["shell_environment_policy.set.GH_TOKEN"], "");
    assert.equal(cfg["shell_environment_policy.set.GIT_AUTHOR_NAME"], "Alice Dev");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_KEY_1"], "user.name");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_VALUE_1"], "Alice Dev");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_KEY_2"], "user.email");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_VALUE_2"], "alice@example.com");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_COUNT"], "7");
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("probeMemberGh and syncMemberGitIdentity populate noreply email and preserve custom overrides", async () => {
  const data = tempDir();
  try {
    writeFakeGhHosts(data, "alice@example.com", "alice-gh");
    let seenEnv: Record<string, string> = {};
    const fakeRunner = async (_args: string[], env: Record<string, string>) => {
      seenEnv = env;
      return {
        code: 0,
        stdout: JSON.stringify({ login: "alice-gh", name: "Alice Display", id: 4242, email: null }),
        stderr: "",
      };
    };

    const probed = await probeMemberGh(data, "alice@example.com", "github.com", { GH_TOKEN: "should-be-stripped" }, fakeRunner);
    assert.equal(seenEnv.GH_CONFIG_DIR, memberGhDir(data, "alice@example.com"));
    assert.equal(seenEnv.GH_TOKEN, undefined);
    assert.deepEqual(probed, {
      githubLogin: "alice-gh",
      githubHost: "github.com",
      gitName: "Alice Display",
      gitEmail: "4242+alice-gh@users.noreply.github.com",
    });

    const synced = await syncMemberGitIdentity(data, "alice@example.com", { runner: fakeRunner, now: 2000 });
    assert.equal(synced.gitName, "Alice Display");
    assert.equal(synced.gitEmail, "4242+alice-gh@users.noreply.github.com");
    assert.equal(synced.githubLogin, "alice-gh");

    // User customizes gitName/gitEmail; a default sync preserves those custom values.
    await setGitIdentity(data, { email: "alice@example.com", gitName: "Custom Name", gitEmail: "work@company.com" }, 3000);
    const preserved = await syncMemberGitIdentity(data, "alice@example.com", { runner: fakeRunner, now: 4000 });
    assert.equal(preserved.gitName, "Custom Name");
    assert.equal(preserved.gitEmail, "work@company.com");
    assert.equal(preserved.githubLogin, "alice-gh");

    // overwrite: true replaces them with GitHub values.
    const overwritten = await syncMemberGitIdentity(data, "alice@example.com", { runner: fakeRunner, overwrite: true, now: 5000 });
    assert.equal(overwritten.gitName, "Alice Display");
    assert.equal(overwritten.gitEmail, "4242+alice-gh@users.noreply.github.com");
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("per-member login isolates GH_CONFIG_DIR, scrubs GH_TOKEN, and allows concurrent member logins", async () => {
  const data = tempDir();
  const logins = new Logins({
    data,
    env: () => ({ ...(process.env as Record<string, string>), GH_TOKEN: "global-secret" }),
  });
  try {
    const outA = join(data, "out-a.txt");
    const outB = join(data, "out-b.txt");
    const cmd = (file: string) => `sh -c 'printf "%s|%s" "$GH_CONFIG_DIR" "\${GH_TOKEN:-unset}" > "${file}"'`;
    const starter = (email: string) => ({ by: { email, name: email }, workspace: "ws1", chat: `c-${email}`, chatTitle: "test" });

    const [textA, textB] = await Promise.all([
      act(logins, { command: cmd(outA), member: true }, { starter: () => starter("alice@example.com"), link: () => null }),
      act(logins, { command: cmd(outB), member: true }, { starter: () => starter("bob@example.com"), link: () => null }),
    ]);

    assert.match(textA, /alice@example\.com/);
    assert.match(textB, /bob@example\.com/);

    // Wait briefly for tiny sh commands to exit if not already finished.
    const deadline = Date.now() + 5000;
    while ((!existsSync(outA) || !existsSync(outB)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(execFileSync("cat", [outA], { encoding: "utf8" }), `${memberGhDir(data, "alice@example.com")}|unset`);
    assert.equal(execFileSync("cat", [outB], { encoding: "utf8" }), `${memberGhDir(data, "bob@example.com")}|unset`);
  } finally {
    await logins.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("git_identity MCP tool and admin API routes enforce permissions and notify on changes", async () => {
  const data = tempDir();
  try {
    const changed: string[] = [];
    const tools = gitIdentityTools({
      data,
      sessionMember: (s) => (s === "s1" ? "alice@example.com" : null),
      onChanged: (email) => changed.push(email),
    });
    const tool = tools[0]!;

    const setRes = JSON.parse(await tool.run("s1", { action: "set", gitName: "Alice", gitEmail: "alice@example.com" }));
    assert.equal(setRes.updated.gitName, "Alice");
    assert.deepEqual(changed, ["alice@example.com"]);

    const statusRes = JSON.parse(await tool.run("s1", { action: "status" }));
    assert.equal(statusRes.active, true);
    assert.equal(statusRes.gitEmail, "alice@example.com");

    const routes = gitIdentityRoutes(data, (email) => changed.push(`api:${email}`));
    const find = (method: string, path: string) => routes.find((r) => r.method === method && r.pattern.test(path))!;
    const req = (method: string, path: string, viewer: { email: string; role: string }, body?: unknown, query?: Record<string, string>) =>
      ({
        method,
        path,
        query: Object.entries(query ?? {}),
        headers: {},
        body: body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0),
        viewer: { sub: viewer.email, email: viewer.email, name: viewer.email, role: viewer.role, workspace: "ws1", home: true },
        lang: "en",
      }) as any;

    // Read-only viewer cannot write.
    const ro = await find("PUT", "/git-identities").handle(req("PUT", "/git-identities", { email: "alice@example.com", role: "viewer" }, { gitName: "X" }), []);
    assert.equal(ro.status, 403);

    // Regular member cannot edit someone else's identity.
    const other = await find("PUT", "/git-identities").handle(req("PUT", "/git-identities", { email: "bob@example.com", role: "member" }, { email: "alice@example.com", gitName: "Hijack" }), []);
    assert.equal(other.status, 403);

    // Regular member can edit their own identity.
    const self = await find("PUT", "/git-identities").handle(req("PUT", "/git-identities", { email: "bob@example.com", role: "member" }, { gitName: "Bob", gitEmail: "bob@example.com" }), []);
    assert.equal(self.status, 200);
    assert.equal(changed.at(-1), "api:bob@example.com");

    // Admin can delete another member's identity.
    const del = await find("DELETE", "/git-identities").handle(req("DELETE", "/git-identities", { email: "owner@example.com", role: "owner" }, undefined, { email: "bob@example.com" }), []);
    assert.equal(del.status, 200);
    assert.equal(await getGitIdentity(data, "bob@example.com"), null);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("openOptions and runtime env helpers propagate per-member gitIdentity", async () => {
  const data = tempDir();
  const ws = join(data, "ws");
  const agentHome = join(data, "agent-home");
  mkdirSync(ws, { recursive: true });
  mkdirSync(agentHome, { recursive: true });
  try {
    await setGitIdentity(data, { email: "alice@example.com", gitName: "Alice Dev", gitEmail: "alice@example.com" });
    const ghDir = writeFakeGhHosts(data, "alice@example.com", "alice");
    const identity = (await resolveSessionGitIdentity(data, "alice@example.com"))!;

    const opts = await openOptions(
      { key: "chat:c1", workspace: ws, token: "tok", model: null, effort: null, cwd: null },
      { id: "p1", runtime: "devin", home: join(data, "p1") },
      {
        mcpUrl: () => "http://127.0.0.1:9999/mcp",
        reposDir: () => join(data, "repos"),
        memoryPath: () => join(agentHome, "MEMORY.md"),
        gitIdentity: () => identity,
      },
      "",
      "alice@example.com",
    );
    assert.deepEqual(opts.gitIdentity, identity);

    for (const env of [devinEnv(opts), grokEnv(opts), await hermesEnv(opts), agyEnv(opts)]) {
      assert.equal(env.GH_CONFIG_DIR, ghDir);
      assert.equal(env.STILLFAIL_GIT_MEMBER, "alice@example.com");
      assert.ok(Number(env.GIT_CONFIG_COUNT) >= 4);
    }
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("applyJobGitIdentity injects session member Git identity into spawned job env", async () => {
  const data = tempDir("sf-jobs-git-");
  const work = join(data, "work");
  mkdirSync(work, { recursive: true });
  const store = Store.open(join(data, "station.db"));
  try {
    await setGitIdentity(data, { email: "alice@example.com", gitName: "Alice Job", gitEmail: "alice@example.com" });
    const aliceGh = writeFakeGhHosts(data, "alice@example.com", "alice");

    const now = Date.now();
    store.insertSession({
      key: "chat:alice-job",
      connect: "chat",
      scope: "thread",
      title: "alice",
      createdBy: "alice@example.com",
      runtime: "claude",
      profile: "p1",
      model: null,
      effort: null,
      workspace: work,
      token: "tok-alice-job",
      createdAt: now,
      lastActiveAt: now,
    });

    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: work };
    await applyJobGitIdentity(data, store, "chat:alice-job", env);
    const out = execFileSync("sh", ["-c", 'printf "%s|%s|%s" "$GH_CONFIG_DIR" "$(git config user.name)" "$(git config user.email)"'], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.equal(out, `${aliceGh}|Alice Job|alice@example.com`);
  } finally {
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
