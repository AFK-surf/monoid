// What this machine's own Claude Code and Codex sign-ins are said to be, against `stillfail-station-pion`
// (station/test/accounts-login.test.ts "the machine's own logins …"): read from the machine's own homes, in the
// station's language, and said as such where one is signed out, not installed, unreadable or kept in a keychain.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchOwned } from "./owner-door.ts";
import { stationDir, given, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const jwt = (claims: object) => ["{}", JSON.stringify(claims), "x"].map((s) => Buffer.from(s).toString("base64url")).join(".");
const claudeFile = (tier: string) => JSON.stringify({ claudeAiOauth: { accessToken: "at", expiresAt: Date.now() + 3_600_000, subscriptionType: "max", rateLimitTier: tier } });

/// The machine's Claude Code and Codex as one station's overview says them: `clis` its commands (null: not installed),
/// `files` what its home holds.
async function machineLogins(clis: { claude: string | null; codex: string | null }, files: Record<string, string>, env: Record<string, string> = {}) {
  const a = stationDir({ language: "zh", profiles: [{ id: "sub", runtime: "claude", home: "homes/sub", access: { kind: "subscription" } }] });
  const home = fresh("home");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(home, name, ".."), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  const path = binOf("a-reply");
  rmSync(join(path, "claude"), { force: true });
  // (a Mac's own Keychain is not asked: it has no login of Claude Code's)
  for (const [name, text] of Object.entries({ ...clis, security: "#!/bin/sh\nexit 44\n" })) {
    if (text === null) continue;
    writeFileSync(join(path, name), text);
    chmodSync(join(path, name), 0o755);
  }
  const station = await launchOwned(a, { PATH: path, HOME: home, FAKE_OUT: fresh("out"), FAKE_STATION: "a", ...env }, "zh");
  const { ask } = station;
  try {
    const got = await given("both read", async () => {
      const said = (await ask("GET", "/overview")).json?.machineLogins ?? [];
      const of = (runtime: string) => said.find((l: any) => l.runtime === runtime);
      return of("claude") && of("codex") ? { claude: of("claude"), codex: of("codex") } : null;
    }, station.err);
    return { ...got, order: [got.claude, got.codex].map((l: any) => l.runtime), failed: await signIn(ask, station.err) };
  } finally {
    await station.stop();
  }
}

/// What a sign-in of a Claude Code account says there once it failed, null where it did not at once.
async function signIn(ask: (method: string, route: string, body?: unknown) => Promise<any>, err: () => string): Promise<string | null> {
  const r = await ask("POST", "/profiles/sub/login", {});
  if (r.status !== 200) return r.json?.error ?? r.text;
  const job = await given("the sign-in's end", async () => {
    const p = ((await ask("GET", "/overview")).json?.profiles ?? []).find((x: any) => x.id === "sub");
    return p?.login?.state === "failed" || p?.login?.state === "done" ? p.login : null;
  }, err);
  return job.state === "failed" ? job.error : null;
}

test("blackbox HTTP: the machine's own logins are read from its own homes, whatever the station's environment names, Ultra told from Max by its tier", { skip, timeout: 60000 }, async () => {
  // Each answers for the machine's own home alone.
  const claude = `#!/bin/sh\n[ -n "$CLAUDE_CONFIG_DIR" ] && exit 3\n[ "$2" = status ] && echo '{"loggedIn":true,"authMethod":"claude.ai","email":"ana@example.com","subscriptionType":"max"}'\nexit 0\n`;
  const codex = `#!/bin/sh\n[ "$CODEX_HOME" = "$HOME/.codex" ] || exit 3\necho "Logged in using ChatGPT"\n`;
  const files = (tier: string) => ({
    ".claude/.credentials.json": claudeFile(tier),
    ".codex/auth.json": JSON.stringify({ tokens: { id_token: jwt({ email: "bo@example.com", "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }) } }),
  });
  const max = await machineLogins({ claude, codex }, files("default_claude_max_5x"), { CLAUDE_CONFIG_DIR: "/elsewhere" });
  assert.deepEqual([max.claude.text, max.claude.usable, max.claude.plan], ["Claude Code 已登录 ana@example.com（Max）", true, "max"]);
  assert.deepEqual([max.codex.email, max.codex.plan, max.codex.text], ["bo@example.com", "plus", "Codex 已登录 bo@example.com（Plus）"]);
  const ultra = await machineLogins({ claude, codex }, files("default_claude_max_20x"));
  assert.equal(ultra.claude.plan, "ultra");
});

test("blackbox HTTP: the machine's logins signed out, not installed, kept in a keychain or not to be read are said as such, and a Claude Code that cannot run fails a sign-in saying so", { skip, timeout: 60000 }, async () => {
  const out = await machineLogins({ claude: `#!/bin/sh\necho '{"loggedIn":false}'\nexit 1\n`, codex: null }, {});
  assert.deepEqual([out.claude.installed, out.claude.loggedIn, out.claude.text], [true, false, "Claude Code 未登录"]);
  assert.deepEqual([out.codex.installed, out.codex.text], [false, "未安装 Codex"]);

  const kept = await machineLogins({
    claude: `#!/bin/sh\n[ "$2" = status ] && echo '{"loggedIn":true,"email":"ana@example.com","subscriptionType":"pro"}'\nexit 0\n`,
    codex: `#!/bin/sh\necho "Logged in using ChatGPT"\n`,
  }, {});
  assert.deepEqual([kept.claude.usable, kept.claude.text], [false, "Claude Code 已登录 ana@example.com（Pro），登录信息在钥匙串中，station 无法读取"]);
  assert.deepEqual([kept.codex.usable, kept.codex.text], [false, "Codex 已登录，登录信息保存在钥匙串中"]);

  // What an npm install leaves where its native binary did not come: a file no system runs (no `#!`).
  const stub = await machineLogins({ claude: 'echo "Error: claude native binary not installed." >&2\nexit 1\n', codex: null }, {});
  assert.deepEqual([stub.claude.installed, stub.claude.loggedIn, stub.claude.text], [true, false, "无法读取 Claude Code 的登录信息"]);
  assert.ok(stub.failed !== null && (stub.failed.startsWith("无法运行登录命令") || stub.failed.includes("claude native binary not installed")), String(stub.failed));
});
