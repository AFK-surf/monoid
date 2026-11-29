// A Claude subscription signed in by a token `claude setup-token` made (accounts/claude-token.ts): taken only once
// Anthropic lists models for it, kept as its login in Claude Code's own form with no refresh token and a year's end, the
// login before (its sign-in under way, its account, its being found over) gone with it; its allowance, which it may not
// read, said not told rather than refused, here and on a station borrowing it; handed out and lent as any login, its
// refusal at the end the refusal of a login with nothing to renew it with.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Accounts, type AccountsDeps } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { checkedClaudeToken, claudeTokenOf, ClaudeTokenRefused } from "../src/accounts/claude-token.ts";
import { CLAUDE_TOKEN_LIFE_MS, claudeOAuthToken, claudeTokenLogin, saveClaudeToken } from "../src/accounts/oauth.ts";
import { RenewRefused } from "../src/accounts/console.ts";
import { URLS, type ProfileQuota } from "../src/accounts/profiles.ts";
import { claudeUsage, claudeWithRefresh } from "../src/accounts/quota.ts";
import { routes } from "../src/api/routes/accounts.ts";
import type { Request } from "../src/api/request.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { exe, fakeLogin, provider, script, temp, upon } from "./accounts-fakes.ts";

const TOKEN = "sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA_bbbb-cccc";
const OTHER = "sk-ant-oat01-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ_yyyy-xxxx";
const owner = { sub: "sub-owner", email: "owner@example.com", name: "", role: "owner", workspace: "ws", device: "d" };

const creds = (home: string) => JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8"));

/// Anthropic standing in: the model list answered `models` (its status), the allowance 403 for want of `user:profile`.
async function anthropic(models: () => number) {
  return provider((asked) => {
    if (asked.url.startsWith("/v1/models")) return models() === 200 ? { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } } : { status: models(), body: { error: { message: "no" } } };
    if (asked.url.startsWith("/api/oauth/usage")) return { status: 403, body: { error: { type: "permission_error", error_code: "oauth_scope_insufficient", required_scopes: ["user:profile"] } } };
    return { status: 404, body: {} };
  });
}

function rig(o: { profiles?: unknown[]; anthropic: string; quota?: AccountsDeps["quota"]; shared?: AccountsDeps["shared"]; resetQuota?: AccountsDeps["resetQuota"] }) {
  const data = temp("setup-token");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: o.profiles ?? [], connects: [] }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  const fake = join(data, "fake-login");
  script(fake, fakeLogin());
  let recheck: ((id: string, force?: boolean) => Promise<unknown>) | undefined;
  const accounts = new Accounts({
    data,
    store: Store.open(":memory:", null),
    config,
    loginCommands: { claude: exe(fake), codex: exe(fake) },
    machine: null,
    checkOnStart: false,
    check: async () => ({ state: "ok", detail: "fake", models: ["claude-opus-5-5"], checkedAt: 0 }),
    quota: o.quota ?? null,
    resetQuota: o.resetQuota ?? null,
    discover: async () => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: "" }) as any,
    hub: { accounts: { setHealth: () => {}, healthOf: () => ({}), setRecheck: (f) => { recheck = f; } } },
    shared: o.shared,
    urls: { ...URLS, anthropic: o.anthropic, claudeToken: o.anthropic },
  });
  accounts.start();
  const table = routes({ accounts, overview: () => ({ profiles: accounts.profilesView() }) });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<[number, any]> => {
    const r: Request = { method, path, query: [], headers, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), viewer: owner, lang: "zh" };
    for (const route of table) {
      const found = route.method === method ? route.pattern.exec(path) : null;
      if (found) {
        const a = await route.handle(r, found.slice(1));
        return [a.status, JSON.parse(String(a.body))];
      }
    }
    return [404, { error: `no route ${method} ${path}` }];
  };
  const saved = () => JSON.parse(readFileSync(join(data, "config.json"), "utf8")).profiles as any[];
  return { data, accounts, call, saved, recheck: (id: string, force = false) => recheck!(id, force), close: () => accounts.close() };
}

describe("a Claude subscription on a setup token", { concurrency: true }, () => {
  test("what is pasted is a token once a terminal's wrapping is taken out; a sign-in's code or an API key is not", () => {
    assert.equal(claudeTokenOf(`  ${TOKEN.slice(0, 20)}\n  ${TOKEN.slice(20)}\n`), TOKEN);
    assert.equal(claudeTokenOf("abcd#efgh"), null);
    assert.equal(claudeTokenOf("sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA"), null);
    assert.equal(claudeTokenOf("sk-ant-oat01-short"), null);
  });

  test("a token is taken once Anthropic lists models for it: refused is a 400, not reached a 502", async () => {
    let status = 200;
    const p = await anthropic(() => status);
    const urls = { ...URLS, anthropic: p.base };
    try {
      assert.equal(await checkedClaudeToken(TOKEN, urls, null, "zh"), TOKEN);
      const asked = p.asked.at(-1)!;
      assert.equal(asked.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(asked.headers["anthropic-beta"], "oauth-2025-04-20");
      for (const [s, expected] of [[401, 400], [403, 400], [503, 502]] as const) {
        status = s;
        await assert.rejects(checkedClaudeToken(TOKEN, urls, null, "zh"), (e) => e instanceof ClaudeTokenRefused && e.status === expected);
      }
      await assert.rejects(checkedClaudeToken("not a token", urls, null, "zh"), (e) => e instanceof ClaudeTokenRefused && e.status === 400);
      // Nothing listening: not reached.
      await assert.rejects(checkedClaudeToken(TOKEN, { ...URLS, anthropic: "http://127.0.0.1:1" }, null, "zh"), (e) => e instanceof ClaudeTokenRefused && e.status === 502);
    } finally {
      await p.close();
    }
  });

  test("a new profile is made of a token Anthropic takes, its login in Claude Code's form; one refused makes nothing", async () => {
    let status = 401;
    const p = await anthropic(() => status);
    const r = rig({ anthropic: p.base });
    try {
      const before = Date.now();
      const [refused, said] = await r.call("POST", "/profiles/claude-token", { token: TOKEN });
      assert.equal(refused, 400);
      assert.match(said.error, /401/);
      assert.deepEqual(r.saved(), [], "no profile");
      assert.deepEqual(existsSync(join(r.data, "homes")) ? readdirSync(join(r.data, "homes")) : [], [], "no home left");

      status = 200;
      const [made, body] = await r.call("POST", "/profiles/claude-token", { token: TOKEN });
      assert.equal(made, 200);
      assert.equal(body.id, "claude-subscription");
      const profile = r.saved().find((x) => x.id === body.id);
      assert.deepEqual([profile.runtime, profile.access, profile.home, profile.newAccountProtection], ["claude", { kind: "subscription" }, "homes/claude-subscription", true]);
      const home = join(r.data, "homes", body.id);
      const oauth = creds(home).claudeAiOauth;
      assert.equal(oauth.accessToken, TOKEN);
      assert.equal(oauth.refreshToken, undefined);
      assert.deepEqual(oauth.scopes, ["user:inference"]);
      assert.ok(oauth.expiresAt >= before + CLAUDE_TOKEN_LIFE_MS && oauth.expiresAt <= Date.now() + CLAUDE_TOKEN_LIFE_MS, "a year from now");
      assert.ok(claudeTokenLogin(oauth));
      if (process.platform !== "win32") assert.equal(statSync(join(home, ".credentials.json")).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(join(r.data, "homes")), [body.id], "its trial home renamed, none other left");
      assert.ok(body.overview.profiles.some((x: any) => x.id === body.id));
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("made in place of a sign-in under way, that sign-in is dropped", async () => {
    const p = await anthropic(() => 200);
    const r = rig({ anthropic: p.base });
    try {
      const [, started] = await r.call("POST", "/logins", { runtime: "claude" });
      await upon((wake) => r.accounts.onChange(wake), () => r.accounts.logins.get(started.id)?.state === "needs_code", "sign-in under way");
      const [status] = await r.call("POST", "/profiles/claude-token", { token: TOKEN, login: started.id });
      assert.equal(status, 200);
      assert.equal(r.accounts.hasPending(started.id), false);
      assert.equal(existsSync(join(r.data, "homes", started.id)), false, "its home taken away");
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("a subscription signed in anew by a token: the login before and whose it was are gone, found over no more", async () => {
    const p = await anthropic(() => 200);
    const sub = { id: "cc", name: "a@x.com", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } };
    const r = rig({ anthropic: p.base, profiles: [sub, { ...sub, id: "m", home: "homes/m", machine: true }, { ...sub, id: "cx", runtime: "codex", home: "homes/cx" }, { ...sub, id: "lent", home: "homes/lent", share: { borrowed: true, host: "h", id: "s" } }] });
    const home = join(r.data, "homes", "cc");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", refreshToken: "r1", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference", "user:profile"] } }));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "a@x.com" }, numStartups: 3 }));
    try {
      // Found over: a runtime refused on it, and its recheck said so.
      await r.recheck("cc", true);
      assert.equal(r.accounts.health("cc").check?.state, "login");

      const [status, body] = await r.call("POST", "/profiles/cc/login-token", { token: ` ${TOKEN}\n` });
      assert.equal(status, 200);
      assert.equal(body.id, "cc");
      assert.deepEqual(creds(home).claudeAiOauth.accessToken, TOKEN);
      assert.equal(creds(home).claudeAiOauth.refreshToken, undefined);
      assert.deepEqual(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")), { numStartups: 3 }, "the account signed in before no longer named");
      await upon((wake) => r.accounts.onChange(wake), () => r.accounts.health("cc").check?.state === "ok", "checked again, good");

      assert.equal((await r.call("POST", "/profiles/m/login-token", { token: TOKEN }))[0], 400, "the machine's login is the machine's");
      assert.equal((await r.call("POST", "/profiles/cx/login-token", { token: TOKEN }))[0], 400, "Claude's alone");
      assert.equal((await r.call("POST", "/profiles/lent/login-token", { token: TOKEN }))[0], 409, "another station's");
      assert.equal((await r.call("POST", "/profiles/none/login-token", { token: TOKEN }))[0], 404);
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("its allowance, which it may not read, is not told rather than refused; one asked anyway and refused for want of leave is too", async () => {
    const p = await anthropic(() => 200);
    try {
      const home = temp("token-quota");
      await saveClaudeToken(home, TOKEN, Date.now(), "zh");
      const q = await claudeWithRefresh({}, home, { ...URLS, anthropic: p.base, claudeToken: p.base }, "zh");
      assert.deepEqual([q.state, q.detail, q.signedOut], ["unsupported", "用 claude setup-token 登录的账号无法显示额度，改用浏览器登录可查看额度", undefined]);
      assert.equal(p.asked.length, 0, "not asked");
      const asked = await claudeUsage(p.base, TOKEN, "zh");
      assert.deepEqual([asked.state, asked.signedOut], ["unsupported", undefined]);
    } finally {
      await p.close();
    }
  });

  test("rechecked after a refusal, an allowance not told is as good as one told: here and on a station borrowing it", async () => {
    const p = await anthropic(() => 200);
    const unsupported = (at: number): ProfileQuota => ({ state: "unsupported", windows: [], detail: "x", checkedAt: at });
    let hostRead = 1000;
    const r = rig({
      anthropic: p.base,
      profiles: [
        { id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
        { id: "lent", name: "lent", runtime: "claude", home: "homes/lent", access: { kind: "subscription" }, share: { borrowed: true, host: "host-a", id: "share-lent" } },
      ],
      quota: async () => unsupported(Date.now()),
      shared: { status: async (_p, recheck) => ({ check: { state: "ok", detail: "", models: null, checkedAt: 1 }, quota: unsupported(recheck ? ++hostRead : hostRead) }) as any, view: () => null, hostName: () => "Host A" },
    });
    try {
      await r.accounts.check("cc");
      await r.recheck("cc");
      assert.equal(r.accounts.health("cc").check?.state, "ok");
      await r.accounts.check("lent");
      assert.equal(r.accounts.health("lent").check?.state, "ok");
      await r.recheck("lent");
      assert.equal(r.accounts.health("lent").check?.state, "ok", "its host read it anew: not taken for over");
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("its limits are not reset: it may not read them", async () => {
    const p = await anthropic(() => 200);
    const r = rig({ anthropic: p.base, profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }], resetQuota: async () => ({ outcome: "reset" }) });
    try {
      await saveClaudeToken(join(r.data, "homes", "cc"), TOKEN, Date.now(), "zh");
      const [status, body] = await r.call("POST", "/profiles/cc/reset-quota", {}, { "idempotency-key": "k1" });
      assert.deepEqual([status, body.error], [409, "用 claude setup-token 登录的账号无法重置额度"]);
    } finally {
      await r.close();
      await p.close();
    }
  });

  test("handed out and lent as any login: kept a year; refused, it has nothing to renew it with, unless a newer one was given meanwhile", async () => {
    const home = temp("token-renew");
    const now = Date.now();
    await saveClaudeToken(home, TOKEN, now, "zh");
    // (nothing is asked of the token endpoint: there is no refresh token to send)
    const endpoint = "http://127.0.0.1:1/token";
    const [given, expiresAt] = await claudeOAuthToken({}, home, null, endpoint, "zh", 3_600_000);
    assert.equal(given, TOKEN);
    assert.equal(expiresAt, now + CLAUDE_TOKEN_LIFE_MS, "a station borrowing it keeps it (one with no end it would not)");
    await assert.rejects(claudeOAuthToken({}, home, TOKEN, endpoint, "zh"), (e) => e instanceof RenewRefused && e.status === null);
    await saveClaudeToken(home, OTHER, now, "zh");
    assert.equal((await claudeOAuthToken({}, home, TOKEN, endpoint, "zh"))[0], OTHER, "a newer one pasted meanwhile is given");
    // Run out: over, as a login whose renewal is refused.
    await saveClaudeToken(home, OTHER, now - CLAUDE_TOKEN_LIFE_MS, "zh");
    await assert.rejects(claudeOAuthToken({}, home, null, endpoint, "zh"), (e) => e instanceof RenewRefused);
  });
});
