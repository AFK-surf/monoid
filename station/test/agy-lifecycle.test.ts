// Second half of the Antigravity CLI runtime suite (browser sign-in, quota, keychain, skills, hooks, Vertex, proxy & handover; see agy.test.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { after, describe, test } from "node:test";
import { AGY_SKILL_BUDGET, AGY_STALL_MS, AgyUnreached, agyUnreached, agyUnopenedLines, AGY_STOP_COMMAND, AGY_STOP_HOOK, AGY_TERMINAL_NOTICE_GRACE_MS, agyExperimentsFailed, agyLogFile, agySkillBytes, agySkills, agySkillsFitted, agyWithOmittedSkills, refreshAgySkillLinks, AGY_CATALOG_RETRY_MS, AGY_FILE_TOKENS, AGY_TOOL_BUDGET, AGY_TOOL_CEILING, AGY_TOOL_WRAP, AgyDriver, AgyNoCatalog, AgyNoExperiments, SESSIONS, AGY_BRING_TRIES, agyAccountFile, agyBringIn, agyHasCustomUpstreamEnv, agyIsConsumerToken, agyRunnerIsProxied, agyVersionSupportsProxy, agyRebase, agyRebased, agyLentFile, agyPlan, agyPlanIn, agyRenew, agySessionPlan, agyTakeBack, agyTokenReady, agyKeychain, goKeyringValue, isUnixSocketListening, probeAgyProxyVersion, readLinuxAgyKeyring, agyBaseModel, agyCatalog, agyConversations, agyEnv, agyHome, agyToken, agyVariant, classifyFailure, geminiDir, noticeFailure, readBoundedRegularFile, type AgyVersionProbeChild } from "../src/agents/agy.ts";
import { stationPionBinary } from "../src/read/mb-reader.ts";
import { mcpSocket, mcpUnixUrl, openAgentsDoor } from "../src/tools/http.ts";
import { REPO_RULES_HOOK } from "../src/agents/repo-rules.ts";
import { ACP_PROXY_MAX_REARMS, ACP_STALL_MS, MCP_SCOPE_HEADER, splitMcpServers } from "../src/agents/acp.ts";
import { STOP_GRACE_MS } from "../src/agents/own-process.ts";
import type { OpenOptions, RuntimeEvent } from "../src/agents/runtime.ts";
import { allLeft } from "../src/agents/runner.ts";
import { runnerId } from "../src/agents/process.ts";
import { billedPerUse, profileRuntimes, vertexKeyFile } from "../src/agents/profiles.ts";
import { Accounts, accountEmailSoon } from "../src/accounts/index.ts";
import { uncheckOutdated } from "../src/accounts/models.ts";
import { accessKinds, checkProfile, loginCommand } from "../src/accounts/profiles.ts";
import { LoginManager, type LoginState, agyCallbackCode } from "../src/accounts/login.ts";
import { fakeBrowser } from "./accounts-fakes.ts";
import { checkQuota } from "../src/accounts/quota.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { readAgentEnvFrom } from "../src/ops/agent-env.ts";
import { Accounts as SessionAccounts } from "../src/sessions/accounts.ts";
import { urgency } from "../src/sessions/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";
import { tr } from "../src/ops/i18n.ts";
import { platform } from "../src/platform/index.ts";
import { transcriptPath, readTimeline, isPosting } from "./reference/transcript.ts";
import { callsOf } from "./usage-counter-reference.ts";
import { CHAT_CREATE } from "../src/tools/chat.ts";
import { failureOf, ModelUnsupportedError } from "../src/agents/runtime.ts";
import { hearLines } from "../src/ops/log.ts";
import { cannotStartWords, isNonSessionOpenError } from "../src/sessions/actor.ts";
import { settle, testClock } from "./hub-fakes.ts";
import { CORE, HIDDEN, INDIRECT, McpEndpoint } from "../src/tools/mcp.ts";
import { stationTools } from "./station-tools.ts";

import { closed, data, drivers, ended, fake, fifoClosed, heardDelta, openings, rpc, setup, until, wentDeaf } from "./_agy-helpers.ts";

let n = 10_000;

const signedInBefore = (home: string, fields: Record<string, unknown>) => {
  mkdirSync(join(geminiDir(home), "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(home), JSON.stringify(fields));
};

test("signed in again over a sign-in there is (a person's and a company's): `agy` runs in an empty HOME of its own, so it asks how to sign in; the new sign-in replaces the old once done, and the empty HOME goes", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  await Promise.all(([false, true] as const).map(async (enterprise) => {
    const home = join(data, `again-${enterprise}`);
    const dump = join(data, `again-${enterprise}-dump`);
    const env = { ...process.env, PATH: fake, FAKE_DUMP: dump, ...(enterprise ? { FAKE_AGY_LICENSES: "1" } : {}) } as Record<string, string>;
    signedInBefore(home, { token: { access_token: "ya29.old", token_type: "Bearer" }, auth_method: enterprise ? "gcp" : "oauth", id_token_email: "before@x.test", ...(enterprise ? { project_id: "old-project" } : {}) });
    const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
    const id = enterprise ? "a-ent" : "a-per";
    const wait = async (state: LoginState) => until(() => logins.get(id)?.state === state);
    try {
      await logins.start({ id, runtime: "agy", home, ...(enterprise ? { enterprise } : {}) }, "en");
      await wait("needs_code");
      const run = JSON.parse(readFileSync(dump, "utf8").trim().split("\n").at(-1)!);
      assert.equal(run.unifiedLogin, "0");
      assert.equal(run.fileTokens, AGY_FILE_TOKENS.SSH_CLIENT);
      assert.equal(run.forceFileTokens, AGY_FILE_TOKENS.AGY_CLI_FORCE_FILE_TOKEN_STORAGE);
      assert.ok(run.home.startsWith(join(data, "run", "agy-login")), run.home);
      // The old one untouched while the new is under way.
      assert.equal(JSON.parse(readFileSync(agyToken(home), "utf8")).token.access_token, "ya29.old");
      await logins.submitCode(id, "4/0Ab-again", "en");
      await wait("done");
      const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
      assert.equal(file.token.access_token, "ya29.4/0Ab-again");
      if (enterprise) assert.deepEqual([file.project_id, file.user_tier], ["company-project", "gcp-ge-ultra-tier"]);
      assert.equal(JSON.parse(readFileSync(agyAccountFile(home), "utf8")).email, enterprise ? "someone@company.com" : "someone@gmail.com");
      await until(() => !existsSync(run.home));
    } finally {
      await logins.close();
    }
  }));
});

test("a sign-in again given up or failed leaves the sign-in there as it was", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const home = join(data, "kept");
  const env = { ...process.env, PATH: fake, FAKE_DUMP: join(data, "kept-dump") } as Record<string, string>;
  const before = { token: { access_token: "ya29.kept", token_type: "Bearer", refresh_token: "r" }, auth_method: "gcp", id_token_email: "before@company.test", project_id: "kept-project", region: "global" };
  signedInBefore(home, before);
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const wait = async (state: LoginState) => until(() => logins.get("k")?.state === state);
  try {
    // Given up once its code went in (its file in its HOME written with only its token).
    await logins.start({ id: "k", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    await logins.submitCode("k", "4/0Ab-dropped", "en");
    await wait("needs_project");
    logins.cancel("k");
    assert.deepEqual(JSON.parse(readFileSync(agyToken(home), "utf8")), before);
    // Failed: its project refused.
    await logins.start({ id: "k", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    await logins.submitCode("k", "4/0Ab-refused", "en");
    await wait("needs_project");
    await logins.submitCode("k", "bad-project", "en");
    await wait("failed");
    assert.deepEqual(JSON.parse(readFileSync(agyToken(home), "utf8")), before);
    await until(() => !readdirSync(join(data, "run", "agy-login")).some((n) => n.startsWith("k-")));
  } finally {
    await logins.close();
  }
});

test("an Antigravity CLI account signed in again: its sessions' processes start again and its copies are told; a borrowed one's, once its host's new sign-in is lent", { skip: process.platform === "win32" && "no terminal to sign in in" }, async (t) => {
  const dir = join(data, "again-accounts");
  mkdirSync(dir, { recursive: true });
  const saved = { PATH: process.env.PATH, FAKE_DUMP: process.env.FAKE_DUMP };
  Object.assign(process.env, { PATH: fake, FAKE_DUMP: join(dir, "dump") });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const borrowedCopy = { id: "sh-0123456789abcdef0123", name: "Google AI Pro", runtime: "agy", access: { kind: "subscription" }, home: "homes/sh-0123456789abcdef0123", env: {}, share: { id: "sh-0123456789abcdef0123", borrowed: true, host: "host-station" } };
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "gem", name: "Google AI Pro", runtime: "agy", access: { kind: "subscription" }, home: "homes/gem", env: {} }, borrowedCopy] }));
  signedInBefore(join(dir, "homes", "gem"), { token: { access_token: "ya29.old", token_type: "Bearer" }, auth_method: "oauth", id_token_email: "someone@gmail.com" });
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const steps: string[] = [];
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    loginCommands: { claude: "claude", codex: "codex", agy: "agy" },
    check: async () => ({ state: "ok", detail: "", models: ["gemini-3.5-flash"], checkedAt: 1 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
    hub: { accounts: { setHealth() {}, healthOf: () => ({}) as never }, profileLoginChanged: (id) => void steps.push(`restart ${id}`) },
    shared: {
      status: async () => ({ check: { state: "ok", detail: "", models: null, checkedAt: 1 }, quota: null }),
      view: () => null,
      loginUpdated: (id) => void steps.push(`told ${id ?? ""}`),
      lendAgy: async (p) => (steps.push(`lent ${p.id}`), Date.now() + 3600_000),
    },
  });
  const viewer = { email: "owner@x.test" } as never;
  accounts.start();
  try {
    await accounts.startLogin("gem", viewer, "en");
    await until(() => accounts.logins.get("gem")?.state === "needs_code");
    await accounts.logins.submitCode("gem", "4/0Ab-new", "en");
    await until(() => steps.includes("restart gem"));
    assert.deepEqual(steps, ["told gem", "restart gem"]);
    assert.equal(JSON.parse(readFileSync(agyToken(join(dir, "homes", "gem")), "utf8")).token.access_token, "ya29.4/0Ab-new");
    // A copy whose host signed in again: what it lends now written first, then its sessions' processes start again.
    steps.length = 0;
    await accounts.sharedChanged(borrowedCopy.id, false);
    assert.deepEqual(steps, [`lent ${borrowedCopy.id}`, `restart ${borrowedCopy.id}`]);
  } finally {
    await accounts.close();
    store.close();
  }
});

describe("agy-lifecycle parallel 0a", { concurrency: 4 }, () => {
test("a Google sign-in done in the station's browser: its code read off the page Google comes back to, its tab closed, nothing to paste; another sign-in's page left alone", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const home = join(data, "in-station");
  const env = { ...process.env, PATH: fake, FAKE_AGY_LICENSES: "1" } as Record<string, string>;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  const b = fakeBrowser();
  logins.attach(b.pages);
  const wait = async (state: LoginState) => until(() => logins.get("s")?.state === state);
  try {
    await logins.start({ id: "s", runtime: "agy", home, enterprise: true }, "en");
    await wait("needs_code");
    assert.equal(logins.get("s")!.browser, true);
    await logins.openPage("s", "en");
    const [tab] = [...b.tabs.keys()];
    const state = new URL(logins.get("s")!.url!).searchParams.get("state");
    // Another sign-in's page (its state not this one's): nothing taken.
    b.went(tab!, "https://antigravity.google/oauth-callback?code=4%2F0Ab-other&state=someone-else");
    assert.equal(logins.get("s")!.state, "needs_code");
    assert.ok(b.tabs.has(tab!));
    // This one's: its code sent, its tab closed, and on through its licence to done.
    b.went(tab!, `https://antigravity.google/oauth-callback?code=4%2F0Ab-station&state=${state}`);
    assert.equal(logins.get("s")!.state, "verifying");
    assert.ok(!b.tabs.has(tab!), "its tab closed");
    await wait("done");
    const file = JSON.parse(readFileSync(agyToken(home), "utf8"));
    assert.deepEqual([file.token.access_token, file.project_id], ["ya29.4/0Ab-station", "company-project"]);
  } finally {
    await logins.close();
  }
  assert.equal(agyCallbackCode("https://antigravity.google/oauth-callback/?code=c&state=s", "https://accounts.google.com/o/oauth2/auth?state=s"), "c");
  assert.equal(agyCallbackCode("https://antigravity.google/oauth-callback?state=s", "https://accounts.google.com/o/oauth2/auth?state=s"), null);
  assert.equal(agyCallbackCode("https://evil.example/oauth-callback?code=c&state=s", "https://accounts.google.com/o/oauth2/auth?state=s"), null);
  assert.equal(agyCallbackCode("https://antigravity.google/oauth-callback?code=c&state=t", "https://accounts.google.com/o/oauth2/auth?state=s"), null);
  assert.equal(agyCallbackCode(null, null), null);
});

test("a company's sign-in that `agy` refuses after its code ends at once saying why, without its `[Auth Error]`", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const home = join(data, "auth-error");
  const env = { ...process.env, PATH: fake, FAKE_AGY_LICENSES: "1", FAKE_AGY_AUTH_ERROR: "1" } as Record<string, string>;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env);
  try {
    await logins.start({ id: "e", runtime: "agy", home, enterprise: true }, "en");
    await until(() => logins.get("e")?.state === "needs_code");
    await logins.submitCode("e", "4/0Ab-x", "en");
    await until(() => logins.get("e")?.state === "failed");
    assert.equal(logins.get("e")!.error, tr("en", "station.login.agyFailed", { error: "Failed to select license: 403 PERMISSION_DENIED" }));
  } finally {
    await logins.close();
  }
});

test("a sign-in menu this station does not answer (`agy`'s unified one, or a plan asked after its code) fails at once saying what it shows, its clock never moved, its HOME gone", { skip: process.platform === "win32" && "no terminal to sign in in" }, async () => {
  const time = testClock();
  const left = join(data, "run", "agy-login");
  const stages = (id: string) => (existsSync(left) ? readdirSync(left).filter((n) => n.startsWith(`${id}-`)) : []);
  const [prefix, suffix] = tr("en", "station.login.agyUnsupportedMenu", { screen: "\u0000" }).split("\u0000");
  await Promise.all(([
    ["um", "menu", false, /Sign in to your account.*Continue with Google.*Use enterprise SSO/],
    ["ue", "menu", true, /Sign in to your account.*Use enterprise SSO/],
    ["up", "plan", false, /Select a plan:/],
    ["uf", "plan-for", false, /Select a plan for lin@example\.com:/],
  ] as const).map(async ([id, mode, enterprise, shown]) => {
    const env = { ...process.env, PATH: fake, FAKE_DUMP: join(data, `${id}-dump`), FAKE_AGY_UNIFIED: mode } as Record<string, string>;
    const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" }, () => env, time.clock);
    try {
      await logins.start({ id, runtime: "agy", home: join(data, id), enterprise }, "en");
      if (mode !== "menu") {
        await until(() => logins.get(id)?.state === "needs_code");
        await logins.submitCode(id, "4/0Ab-plan", "en");
      }
      await until(() => logins.get(id)?.state === "failed");
      const error = logins.get(id)!.error ?? "";
      assert.ok(error.startsWith(prefix) && error.endsWith(suffix), error);
      const screen = error.slice(prefix.length, error.length - suffix.length);
      assert.match(screen, shown);
      assert.ok([...screen].length <= 301, screen);
      // (no sign-in written in the profile)
      assert.equal(existsSync(agyToken(join(data, id))), false);
      await until(() => stages(id).length === 0);
    } finally {
      await logins.close();
    }
  }));
});
});

test("a Google account's tier, as people know its plan; a sign-in's file whole only with a company's licence or project; renewed and lent with what it holds", async () => {
  const plans = [
    ["free-tier", "Free"],
    ["g1-plus-tier", "Plus"],
    ["g1-pro-tier", "Pro"],
    ["g1-ultra-lite-tier", "Ultra 5x"],
    ["g1-ultra-tier", "Ultra 20x"],
    ["gcp-ge-standard-tier", "Enterprise"],
    ["gcp-ge-plus-tier", "Enterprise Plus"],
    ["gcp-ge-ultra-tier", "Enterprise Ultra"],
    ["ws-gemini-teams-standard-tier", "Team Standard"],
    ["ws-gemini-teams-premium-tier", "Team Premium"],
    ["gcp-standard-tier", "Enterprise"],
    ["gcp-other-tier", "Enterprise"],
    ["", null],
    ["unknown", null],
  ] as const;
  for (const [id, plan] of plans) assert.equal(agyPlan({ id }), plan, id);
  assert.equal(agyPlan(null, true), "Enterprise");
  const sessionPlan = (tier: { id?: string; name?: string }) => agySessionPlan({ _meta: { antigravity: { tier } } });
  assert.equal(sessionPlan({ id: " G1-ULTRA-LITE-TIER ", name: "Google AI Ultra" }), "Ultra 5x");
  assert.equal(sessionPlan({ id: "g1-ultra-tier", name: "Google AI Ultra" }), "Ultra 20x");
  assert.equal(sessionPlan({ id: "future-tier", name: " Google AI Future " }), "Google AI Future");
  assert.equal(sessionPlan({ name: "Google AI Pro Trial" }), "Google AI Pro Trial");
  assert.equal(sessionPlan({ id: "constructor", name: "Unknown" }), null);
  assert.equal(agySessionPlan({ sessionId: "s" }), null);
  assert.equal(agyPlanIn('{"auth_method":"consumer","tier_display_name":"Google AI Pro Trial"}'), "Google AI Pro Trial");
  assert.equal(agyPlanIn('{"auth_method":"gcp","user_tier":"gcp-future-tier","tier_display_name":"Pay As You Go"}'), "Pay As You Go");
  const token = { access_token: "ya29.x" };
  assert.equal(agyTokenReady(JSON.stringify({ token, auth_method: "consumer" }), false), true);
  assert.equal(agyTokenReady(JSON.stringify({ token, auth_method: "oauth" }), false), true);
  assert.equal(agyTokenReady(JSON.stringify({ token, auth_method: "gcp" }), false), false);
  assert.equal(agyTokenReady(JSON.stringify({ token, auth_method: "gcp", project_id: "p" }), false), true);
  assert.equal(agyTokenReady(JSON.stringify({ token, auth_method: "gcp", user_tier: "gcp-ge-ultra-tier" }), true), true);
  assert.equal(agyTokenReady(JSON.stringify({ token }), true), false);
  assert.equal(agyTokenReady(JSON.stringify({ token: { access_token: "" }, project_id: "p" }), false), false);
  assert.equal(agyTokenReady("not json", false), false);
  // Lent: the rest of the host's file kept, never its refresh token; a host from before lends none of it.
  const stored = { auth_method: "gcp", id_token_email: "a@company.com", project_id: "p", region: "us-central1", user_tier: "gcp-ge-ultra-tier", tier_display_name: "Gemini Enterprise Ultra", wif_provider: "w" };
  const lent = JSON.parse(agyLentFile({ token: { access_token: "a", refresh_token: "r" }, email: "a@company.com", auth_method: "gcp", stored }));
  assert.deepEqual(lent, { ...stored, token: { access_token: "a" } });
  assert.deepEqual(JSON.parse(agyLentFile({ token: { access_token: "a", refresh_token: "r" }, email: null, auth_method: null })), { token: { access_token: "a" }, auth_method: "consumer" });
  // Renewed by `agy models`, which writes back its token alone: the company's project and tier kept.
  const home = join(data, "renew-company");
  const renewDump = join(data, "renew-company.dump");
  mkdirSync(join(geminiDir(home), "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(home), JSON.stringify({ ...stored, token: { access_token: "old", refresh_token: "r", expiry: "2020-01-01T00:00:00Z" } }));
  const prevDump = process.env.FAKE_DUMP;
  process.env.FAKE_DUMP = renewDump;
  try {
    await agyRenew(home, join(fileURLToPath(new URL("./fake", import.meta.url)), "agy"));
  } finally {
    if (prevDump === undefined) delete process.env.FAKE_DUMP; else process.env.FAKE_DUMP = prevDump;
  }
  const renewEnv = JSON.parse(readFileSync(renewDump, "utf8").trim().split("\n")[0]!);
  assert.equal(renewEnv.home, join(agyHome(home), "renewing"));
  assert.equal(renewEnv.userProfile, join(agyHome(home), "renewing"));
  assert.equal(renewEnv.updates, "true");
  const renewed = JSON.parse(readFileSync(agyToken(home), "utf8"));
  assert.deepEqual([renewed.token.access_token, renewed.token.refresh_token, renewed.project_id, renewed.region, renewed.user_tier, renewed.tier_display_name], ["renewed", "r", "p", "us-central1", "gcp-ge-ultra-tier", "Gemini Enterprise Ultra"]);
});

test("a Google account's sign-in: refused at once where there is no terminal; without a sign-in its allowance says signed out; its login command", async () => {
  const terminal = platform.terminalSoon;
  platform.terminalSoon = async () => null;
  const logins = new LoginManager(data, { claude: "claude", codex: "codex", agy: "agy" });
  try {
    const job = await logins.start({ id: "nt", runtime: "agy", home: join(data, "no-terminal") }, "en");
    assert.deepEqual([job.state, job.error], ["failed", tr("en", "station.login.agyNoTerminal")]);
  } finally {
    platform.terminalSoon = terminal;
    await logins.close();
  }
  const q = await checkQuota({ id: "p", runtime: "agy", home: join(data, "no-signin"), access: { kind: "subscription" } } as never, {}, undefined, undefined, "en");
  assert.deepEqual([q.state, q.detail], ["unavailable", tr("en", "station.quota.signInExpired")]);
  assert.equal(loginCommand("agy", "/h"), `AGY_UNIFIED_LOGIN=0 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 SSH_CLIENT='${AGY_FILE_TOKENS.SSH_CLIENT}' HOME=/h/agy agy`);
});

describe("agy-lifecycle parallel 0b", { concurrency: 4 }, () => {
test("an Antigravity CLI account's Gemini and Claude / GPT windows weigh only on their own models in the pool", () => {
  const cfg = hubConfig(
    {
      profiles: [
        { id: "ag1", name: "AG1", runtime: "agy", home: "/h1", access: { kind: "subscription" }, model: "gemini-4-carbon-medium", models: ["gemini-4-carbon-medium", "claude-opus-5-5-medium"] },
        { id: "ag2", name: "AG2", runtime: "agy", home: "/h2", access: { kind: "subscription" }, model: "gemini-4-carbon-medium", models: ["gemini-4-carbon-medium", "claude-opus-5-5-medium"] },
      ],
    },
    "/x",
  );
  const sessions = new Map<string, any>([
    ["s-gemini", { key: "s-gemini", runtime: "agy", profile: "ag1", profilePinned: false, model: "gemini-4-carbon-medium", effort: null }],
    ["s-claude", { key: "s-claude", runtime: "agy", profile: "ag1", profilePinned: false, model: "claude-opus-5-5-medium", effort: null }],
  ]);
  const pool = new SessionAccounts({
    config: () => cfg,
    store: {
      getSession: (k: string) => sessions.get(k),
      setSessionProfile: (k: string, id: string, pinned: boolean) => {
        const s = sessions.get(k);
        if (s) {
          s.profile = id;
          s.profilePinned = pinned;
        }
      },
      lastTurn: () => ({ endedAt: 1000 }),
      recentlyCompacted: () => false,
      capAdmitted: () => null,
      compactionsReady: () => false,
      lastContexts: () => [],
      compactionPoints: () => new Map(),
    } as never,
    running: () => [],
    clock: { currentTimeMillisUnsafe: () => 2000 } as never,
  });
  const ag1Quota = {
    state: "ok",
    checkedAt: 1500,
    windows: [
      { label: "5 小时 · Gemini", usedPercent: 15, resetsAt: 5000, scope: "gemini" },
      { label: "每周 · Gemini", usedPercent: 25, resetsAt: 9000, scope: "gemini" },
      { label: "5 小时 · Claude / GPT", usedPercent: 100, resetsAt: 6000, scope: "3p" },
      { label: "每周 · Claude / GPT", usedPercent: 40, resetsAt: 9000, scope: "3p" },
    ],
  };
  const ag2Quota = {
    state: "ok",
    checkedAt: 1500,
    windows: [
      { label: "5 小时 · Gemini", usedPercent: 100, resetsAt: 7000, scope: "gemini" },
      { label: "每周 · Gemini", usedPercent: 100, resetsAt: 8000, scope: "gemini" },
      { label: "5 小时 · Claude / GPT", usedPercent: 100, resetsAt: 8500, scope: "3p" },
      { label: "每周 · Claude / GPT", usedPercent: 50, resetsAt: 9000, scope: "3p" },
    ],
  };
  pool.setHealth((id) => ({
    check: { state: "ok", detail: "ok", models: ["gemini-4-carbon-medium", "claude-opus-5-5-medium"], checkedAt: 1500 },
    quota: id === "ag1" ? ag1Quota : ag2Quota,
  }));
  // Gemini on ag1 is still healthy even though ag1's Claude / GPT 5h window is at 100%.
  assert.equal(pool.runOn("s-gemini").id, "ag1");
  // Claude on ag1 sees only the 3P window (refills at 6000), while ag2's 3P window is also full (8500): stays on ag1 and refills at 6000.
  assert.equal(pool.refillsAt("s-claude"), 6000);

  // On a Pro account whose separate Argon weekly cap (`scoped`) is used up, Argon sessions move off it while Hydrogen
  // and Flash sessions on the same account remain healthy under the main Gemini pool.
  sessions.set("s-argon", { key: "s-argon", runtime: "agy", profile: "ag1", profilePinned: false, model: "gemini-4-argon-medium", effort: null });
  sessions.set("s-hydrogen", { key: "s-hydrogen", runtime: "agy", profile: "ag1", profilePinned: false, model: "gemini-4-hydrogen-medium", effort: null });
  pool.setHealth((id) => ({
    check: { state: "ok", detail: "ok", models: ["gemini-4-argon-medium", "gemini-4-hydrogen-medium", "claude-opus-5-5-medium"], checkedAt: 1500 },
    quota:
      id === "ag1"
        ? { ...ag1Quota, scoped: [{ label: "每周 · Argon", usedPercent: 100, resetsAt: 9500, scope: "Argon" }] }
        : {
            state: "ok",
            checkedAt: 1500,
            windows: [
              { label: "5 小时 · Gemini", usedPercent: 10, resetsAt: 7000, scope: "gemini" },
              { label: "每周 · Gemini", usedPercent: 20, resetsAt: 8000, scope: "gemini" },
              { label: "5 小时 · Claude / GPT", usedPercent: 10, resetsAt: 8500, scope: "3p" },
              { label: "每周 · Claude / GPT", usedPercent: 10, resetsAt: 9000, scope: "3p" },
            ],
          },
  }));
  assert.equal(pool.runOn("s-argon").id, "ag2");
  assert.equal(pool.runOn("s-hydrogen").id, "ag1");
});

/// An Antigravity CLI pool of two accounts over sessions kept in memory, on a clock the test moves.
function agyPool(models: string[]) {
  const cfg = hubConfig(
    {
      profiles: ["ag1", "ag2"].map((id) => ({ id, name: id.toUpperCase(), runtime: "agy", home: `/${id}`, access: { kind: "subscription" }, model: models[0], models })),
    },
    "/x",
  );
  const sessions = new Map<string, any>();
  const t = { now: 2000, compacted: false };
  const pool = new SessionAccounts({
    config: () => cfg,
    store: {
      getSession: (k: string) => sessions.get(k),
      setSessionProfile: (k: string, id: string, pinned: boolean) => {
        const s = sessions.get(k);
        if (s) {
          s.profile = id;
          s.profilePinned = pinned;
        }
      },
      lastTurn: () => ({ endedAt: 1000 }),
      recentlyCompacted: () => t.compacted,
      capAdmitted: () => null,
      compactionsReady: () => false,
      lastContexts: () => [],
      compactionPoints: () => new Map(),
    } as never,
    running: () => [],
    clock: { currentTimeMillisUnsafe: () => t.now } as never,
  });
  const session = (key: string, model: string, profile = "ag1") => sessions.set(key, { key, runtime: "agy", profile, profilePinned: false, model, effort: null });
  return { pool, sessions, t, session, at: (key: string) => sessions.get(key).profile as string };
}

test("an Antigravity CLI limit that names no model passes over its model's group on the account, a Pro account's own Argon week only Argon; a reset or a newer read lets them run again", () => {
  const models = ["gemini-4-carbon-medium", "gemini-4-argon-medium", "gemini-4-hydrogen-medium", "gemini-4-flash-medium", "claude-opus-5-5-medium", "claude-sonnet-5-5-medium"];
  const { pool, t, session, at } = agyPool(models);
  const quota = (checkedAt: number, scoped?: unknown[]) => ({
    state: "ok",
    checkedAt,
    windows: [
      { label: "5 小时 · Gemini", usedPercent: 10, resetsAt: 50_000, minutes: 300, scope: "gemini" },
      { label: "每周 · Gemini", usedPercent: 16, resetsAt: 900_000, minutes: 10080, scope: "gemini" },
      { label: "5 小时 · Claude / GPT", usedPercent: 60, resetsAt: 60_000, minutes: 300, scope: "3p" },
      { label: "每周 · Claude / GPT", usedPercent: 40, resetsAt: 900_000, minutes: 10080, scope: "3p" },
    ],
    ...(scoped ? { scoped } : {}),
  });
  let ag1 = quota(1500);
  pool.setHealth((id) => ({ check: { state: "ok", models }, quota: id === "ag1" ? ag1 : quota(1500) }));
  session("s-claude", "claude-opus-5-5-medium");
  session("s-gemini", "gemini-4-carbon-medium");
  session("s-sonnet", "claude-sonnet-5-5-medium");
  // Its Claude turn ran into "Individual quota reached", its allowance not read again since (checkedAt before then):
  // its Claude / GPT group is passed over there, its Gemini runs on (2026-11-16: the whole account was).
  assert.deepEqual(pool.spend("s-claude", "ag1"), ["AG1", "AG2"]);
  assert.equal(pool.runOn("s-gemini").id, "ag1");
  assert.equal(at("s-gemini"), "ag1");
  assert.equal(pool.runOn("s-sonnet").id, "ag2");
  // Reset by hand, the group runs there again at once.
  pool.resetAllowance("ag1");
  session("s-sonnet", "claude-sonnet-5-5-medium");
  assert.equal(pool.runOn("s-sonnet").id, "ag1");
  // Spent again, then its allowance read again after it: what that says counts.
  t.now = 3000;
  session("s-claude", "claude-opus-5-5-medium");
  pool.spend("s-claude", "ag1");
  session("s-sonnet", "claude-sonnet-5-5-medium");
  assert.equal(pool.runOn("s-sonnet").id, "ag2");
  ag1 = quota(3500);
  t.now = 4000;
  session("s-sonnet", "claude-sonnet-5-5-medium");
  assert.equal(pool.runOn("s-sonnet").id, "ag1");

  // A Pro account's own Argon week used up: an Argon turn's limit passes over Argon alone there, its Hydrogen and Flash
  // run on under the Gemini group.
  ag1 = quota(3500, [{ label: "每周 · Argon", usedPercent: 100, resetsAt: 900_000, minutes: 10080, scope: "Argon" }]);
  session("s-argon", "gemini-4-argon-medium");
  session("s-hydrogen", "gemini-4-hydrogen-medium");
  session("s-flash", "gemini-4-flash-medium");
  pool.spend("s-argon", "ag1");
  assert.equal(at("s-argon"), "ag2");
  assert.equal(pool.runOn("s-hydrogen").id, "ag1");
  assert.equal(pool.runOn("s-flash").id, "ag1");
  assert.equal(pool.runOn("s-gemini").id, "ag1");
  // Its Argon week read not yet full (95%, the Gemini group's at 16%): still Argon's own, Argon alone passed over until
  // a newer read or a reset.
  t.now = 5000;
  ag1 = quota(4500, [{ label: "每周 · Argon", usedPercent: 95, resetsAt: 900_000, minutes: 10080, scope: "Argon" }]);
  session("s-argon", "gemini-4-argon-medium");
  pool.spend("s-argon", "ag1");
  assert.equal(at("s-argon"), "ag2");
  assert.equal(pool.runOn("s-hydrogen").id, "ag1");
  session("s-argon", "gemini-4-argon-medium");
  assert.equal(pool.runOn("s-argon").id, "ag2");
  pool.resetAllowance("ag1");
  session("s-argon", "gemini-4-argon-medium");
  assert.equal(pool.runOn("s-argon").id, "ag1");
  // And a read after its limit that says its Argon week has room lets it run there too.
  t.now = 6000;
  pool.spend("s-argon", "ag1");
  session("s-argon", "gemini-4-argon-medium");
  assert.equal(pool.runOn("s-argon").id, "ag2");
  ag1 = quota(6500, [{ label: "每周 · Argon", usedPercent: 30, resetsAt: 900_000, minutes: 10080, scope: "Argon" }]);
  t.now = 7000;
  session("s-argon", "gemini-4-argon-medium");
  assert.equal(pool.runOn("s-argon").id, "ag1");
});

test("an Antigravity CLI session stays on its account when quota is temporarily unavailable even if cheapToLeave is true", () => {
  const models = ["gemini-4-neon"];
  const { pool, t, session } = agyPool(models);
  t.compacted = true;
  session("s-gem", "gemini-4-neon", "ag1");
  let ag1Check: "ok" | "failed" = "ok";
  pool.setHealth((id) => ({
    account: id,
    check: { state: id === "ag1" ? ag1Check : "ok", detail: "ok", models, checkedAt: 9_000 },
    quota:
      id === "ag1"
        ? { state: "unavailable", windows: [], detail: "无法连接服务商", checkedAt: 10_000 }
        : {
            state: "ok",
            checkedAt: 10_000,
            windows: [
              { label: "5 小时 · Gemini", usedPercent: 5, resetsAt: 200_000, minutes: 300, scope: "gemini" },
              { label: "每周 · Gemini", usedPercent: 5, resetsAt: 900_000, minutes: 10080, scope: "gemini" },
            ],
          },
  }));
  // Even with cheapToLeave (recentlyCompacted=true) and another nearly empty account, stays on ag1 while check is ok.
  assert.equal(pool.runOn("s-gem").id, "ag1");
  // Once ag1's login check actually fails, moves immediately.
  ag1Check = "failed";
  assert.equal(pool.runOn("s-gem").id, "ag2");
});

test("an Antigravity CLI account's used-up Claude / GPT five hours does not move its Gemini sessions off it, and a nearly full one moves none; a window due to refill counts as refilled", () => {
  const models = ["gemini-4-carbon-medium", "claude-opus-5-5-medium"];
  const { pool, t, session } = agyPool(models);
  const hour = 60 * 60 * 1000;
  const quota = (gemini5h: number, p5h: number) => ({
    state: "ok",
    checkedAt: 1500,
    windows: [
      { label: "5 小时 · Gemini", usedPercent: gemini5h, resetsAt: 2 * hour, minutes: 300, scope: "gemini" },
      { label: "每周 · Gemini", usedPercent: 30, resetsAt: 100 * hour, minutes: 10080, scope: "gemini" },
      { label: "5 小时 · Claude / GPT", usedPercent: p5h, resetsAt: 2 * hour, minutes: 300, scope: "3p" },
      { label: "每周 · Claude / GPT", usedPercent: 40, resetsAt: 100 * hour, minutes: 10080, scope: "3p" },
    ],
  });
  let p5h = 95;
  pool.setHealth((id) => ({ check: { state: "ok", models }, quota: id === "ag1" ? quota(20, p5h) : quota(20, 10) }));
  t.compacted = true;
  session("s-gemini", "gemini-4-carbon-medium");
  session("s-claude", "claude-opus-5-5-medium");
  assert.equal(pool.runOn("s-gemini").id, "ag1");
  // Its Claude session, where that five hours does weigh, stays too: a nearly full window alone moves nothing, even
  // when leaving loses little (just compacted).
  assert.equal(pool.runOn("s-claude").id, "ag1");
  // That five hours used up: the Claude session moves, the Gemini one stays.
  p5h = 100;
  assert.equal(pool.runOn("s-gemini").id, "ag1");
  assert.equal(pool.runOn("s-claude").id, "ag2");

  // Read before its five hours refilled: due by now, it is not crowded and weighs as a whole window again.
  const now = 10 * hour;
  const week = { label: "每周", usedPercent: 20, resetsAt: now + 72 * hour, minutes: 10080 };
  const stale = { state: "ok", windows: [{ label: "5 小时", usedPercent: 90, resetsAt: now - 1, minutes: 300 }, week] };
  const refilled = { state: "ok", windows: [{ label: "5 小时", usedPercent: 0, resetsAt: now - 1, minutes: 300 }, week] };
  assert.equal(urgency(stale, now).crowded, false);
  assert.deepEqual(urgency(stale, now), urgency(refilled, now));
  const shortOnly = (used: number) => ({ state: "ok", windows: [{ label: "5 小时", usedPercent: used, resetsAt: now - 1, minutes: 300 }] });
  assert.deepEqual(urgency(shortOnly(90), now), urgency(shortOnly(0), now));
});
});

test("macOS keychain: `agy` is kept to the profile's file, and a sign-in it had moved into the machine's one keychain item is taken back only by the profile whose account it is", async () => {
  const dir = join(data, "keychain-accounts");
  mkdirSync(dir, { recursive: true });
  const unsignedHome = join(dir, "homes", "unsigned");
  const preExistingHome = join(dir, "homes", "preexisting");
  const notedHome = join(dir, "homes", "noted");
  const otherHome = join(dir, "homes", "other");
  const envHome = join(dir, "homes", "env");
  const apiHome = join(dir, "homes", "api");
  // `linkTranscripts` creates `agy/sessions` even before a profile has ever signed in.
  mkdirSync(join(agyHome(unsignedHome), SESSIONS), { recursive: true });
  mkdirSync(join(geminiDir(unsignedHome), "antigravity-cli"), { recursive: true });
  // A profile signed in before `account.json` existed, whose token file `agy acp` moved into the keychain: whose
  // account the item is cannot be told, so it signs in again.
  mkdirSync(agyConversations(preExistingHome), { recursive: true });
  writeFileSync(join(agyConversations(preExistingHome), "c1.db"), "db");
  // A profile signed in via station (noted email), then its token file moved into the keychain by `agy`.
  const token = JSON.stringify({ token: { access_token: "ya29.x" }, auth_method: "consumer", id_token_email: "someone@gmail.com" });
  mkdirSync(join(geminiDir(notedHome), "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(notedHome), token);
  // Another account's profile, its file moved too: the one item holds the account signed in last, not this one.
  mkdirSync(agyHome(otherHome), { recursive: true });
  writeFileSync(agyAccountFile(otherHome), JSON.stringify({ email: "other@gmail.com" }));

  const hadKeychain = platform.hasKeychain;
  const read = agyKeychain.read;
  platform.hasKeychain = true;
  let item: string | null = null;
  let reads = 0;
  agyKeychain.read = async () => {
    reads++;
    return item;
  };
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  config.update((raw) => {
    raw.profiles = [
      { id: "ag-u", name: "Unsigned", runtime: "agy", home: unsignedHome, access: { kind: "subscription" } },
      { id: "ag-p", name: "PreExisting", runtime: "agy", home: preExistingHome, access: { kind: "subscription" } },
      { id: "ag-n", name: "Noted", runtime: "agy", home: notedHome, access: { kind: "subscription" } },
      { id: "ag-o", name: "Other", runtime: "agy", home: otherHome, access: { kind: "subscription" } },
      { id: "ag-env", name: "Env", runtime: "agy", home: envHome, access: { kind: "env" } },
      { id: "ag-api", name: "Api", runtime: "agy", home: apiHome, access: { kind: "api-provider", provider: "google", key: "bad-key" } },
    ];
  });
  let driverMode: "ok" | "auth" | "crash" = "ok";
  let driverCalls = 0;
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    check: (req, lang) =>
      req.kind === "api-provider"
        ? Promise.resolve({ state: "failed", detail: "Google refused the key (401)", models: null, checkedAt: 0 })
        : checkProfile({ ...req, env: {}, machine: false, lang }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
    agy: () =>
      ({
        models: async () => {
          driverCalls++;
          if (driverMode === "auth") throw new Error("Authentication required");
          if (driverMode === "crash") throw new Error("spawn agy ENOENT");
          return ["gemini-3.5-flash", "gemini-3.1-pro"];
        },
      }) as never,
  });
  try {
    // Its processes keep the sign-in in the file alone: never the keychain's one item for every profile.
    const { options } = setup();
    assert.equal(agyEnv(options).SSH_CLIENT, AGY_FILE_TOKENS.SSH_CLIENT);
    assert.equal(agyEnv(options).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");

    // 1. The first check notes the email; then `agy` (before) moved the file into the keychain, as go-keyring writes it.
    const first = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home: notedHome, env: {}, machine: false, lang: "en" });
    assert.equal(first.state, "ok");
    assert.match(first.detail, /someone@gmail\.com/);
    assert.equal(reads, 0, "a profile with its file reads no keychain");
    rmSync(agyToken(notedHome));
    item = `go-keyring-base64:${Buffer.from(token).toString("base64")}`;
    assert.equal(await accountEmailSoon("agy", notedHome), "someone@gmail.com");

    // 2. The item is this profile's account: taken back into its file, and it is signed in on it.
    const back = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home: notedHome, env: {}, machine: false, lang: "en" });
    assert.equal(back.state, "ok");
    assert.match(back.detail, /someone@gmail\.com/);
    assert.equal(readFileSync(agyToken(notedHome), "utf8"), token);

    // 3. The item is another account's: not taken, signed out (it ran on someone@'s quota before).
    const other = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home: otherHome, env: {}, machine: false, lang: "en" });
    assert.equal(other.state, "login");
    assert.equal(existsSync(agyToken(otherHome)), false);

    // 4. Unsigned and pre-existing profiles (no noted account) stay `login` without probing `agy acp`.
    assert.equal((await accounts.check("ag-u", "en")).state, "login");
    assert.equal((await accounts.check("ag-p", "en")).state, "login");
    assert.equal(driverCalls, 0);

    // 5. The taken-back profile probes `agy acp` and reports `ok` with models.
    const nCheck = await accounts.check("ag-n", "en");
    assert.equal(nCheck.state, "ok");
    assert.deepEqual(nCheck.models, ["gemini-3.5-flash", "gemini-3.1-pro"]);

    // 6. A revoked sign-in (`Authentication required`) flips a subscription check back to `login` while preserving known models.
    driverMode = "auth";
    const revoked = await accounts.check("ag-n", "en");
    assert.equal(revoked.state, "login");
    assert.equal(revoked.detail, tr("en", "station.profile.signedOut"));
    assert.deepEqual(revoked.models, ["gemini-3.5-flash", "gemini-3.1-pro"]);

    // 7. Non-subscription `agy` profiles (`env` and `api-provider`) never get mapped to `login`:
    //    `env` reports `failed` (`agyFailed`), and an already-failed `api-provider` key check preserves its `keyRefused` error without spawning `agy acp`.
    const callsBeforeEnv = driverCalls;
    const envFailed = await accounts.check("ag-env", "en");
    assert.equal(envFailed.state, "failed");
    assert.match(envFailed.detail, /Authentication required/);
    assert.equal(driverCalls, callsBeforeEnv + 1);

    const apiFailed = await accounts.check("ag-api", "en");
    assert.equal(apiFailed.state, "failed");
    assert.equal(apiFailed.detail, "Google refused the key (401)");
    assert.equal(driverCalls, callsBeforeEnv + 1, "already-failed api-provider check does not spawn agy acp");

    // 8. Non-auth launch error still reports `failed`.
    driverMode = "crash";
    const crashed = await accounts.check("ag-n", "en");
    assert.equal(crashed.state, "failed");
    assert.match(crashed.detail, /ENOENT/);
  } finally {
    platform.hasKeychain = hadKeychain;
    agyKeychain.read = read;
    await accounts.close();
    store.close();
  }
});

test("go-keyring's stored values, as `agy` left them in the keychain", () => {
  const text = JSON.stringify({ id_token_email: "a@b.c" });
  assert.equal(goKeyringValue(`go-keyring-base64:${Buffer.from(text).toString("base64")}`), text);
  assert.equal(goKeyringValue(`go-keyring-encoded:${Buffer.from(text).toString("hex")}`), text);
  assert.equal(goKeyringValue(text), text);
});

test("Linux and Windows keep `agy` on file tokens, and Linux takes back a matching Secret Service item", async () => {
  const dir = join(data, "linux-keyring");
  const notedHome = join(dir, "noted");
  const otherHome = join(dir, "other");
  const unsignedHome = join(dir, "unsigned");
  const windowsHome = join(dir, "windows");
  mkdirSync(agyHome(notedHome), { recursive: true });
  mkdirSync(agyHome(otherHome), { recursive: true });
  mkdirSync(agyHome(unsignedHome), { recursive: true });
  mkdirSync(agyHome(windowsHome), { recursive: true });
  const token = JSON.stringify({ token: { access_token: "ya29.linux" }, auth_method: "consumer", id_token_email: "linux@gmail.com" });
  writeFileSync(agyAccountFile(notedHome), JSON.stringify({ email: "linux@gmail.com" }));
  writeFileSync(agyAccountFile(otherHome), JSON.stringify({ email: "other@gmail.com" }));
  writeFileSync(agyAccountFile(windowsHome), JSON.stringify({ email: "linux@gmail.com" }));

  const hadKeychain = platform.hasKeychain;
  const hadOs = platform.os;
  const read = agyKeychain.read;
  let reads = 0;
  agyKeychain.read = async () => {
    reads++;
    return token;
  };
  try {
    // Non-keychain platforms (Linux and Windows) always pass AGY_FILE_TOKENS so `agy` stays on file storage.
    const { options } = setup();
    platform.hasKeychain = false;
    platform.os = "linux";
    assert.equal(agyEnv(options).SSH_CLIENT, AGY_FILE_TOKENS.SSH_CLIENT);
    assert.equal(agyEnv(options).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");

    // Matching Linux Secret Service item is taken back into the profile's token file.
    const back = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home: notedHome, env: {}, machine: false, lang: "en" });
    assert.equal(back.state, "ok");
    assert.match(back.detail, /linux@gmail\.com/);
    assert.equal(readFileSync(agyToken(notedHome), "utf8"), token);
    assert.equal(reads, 1);

    // Another account's profile and an unsigned profile do not claim the shared keyring item.
    const other = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home: otherHome, env: {}, machine: false, lang: "en" });
    assert.equal(other.state, "login");
    assert.equal(existsSync(agyToken(otherHome)), false);
    assert.equal(reads, 2);

    const unsigned = await checkProfile({ runtime: "agy", kind: "subscription", key: "", via: {}, home: unsignedHome, env: {}, machine: false, lang: "en" });
    assert.equal(unsigned.state, "login");
    assert.equal(reads, 2, "unsigned profile skips keyring lookup");

    // Windows also passes AGY_FILE_TOKENS, while agyTakeBack skips macOS/Linux keyring lookup.
    platform.os = "windows";
    assert.equal(agyEnv(options).SSH_CLIENT, AGY_FILE_TOKENS.SSH_CLIENT);
    assert.equal(agyEnv(options).AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(await agyTakeBack(windowsHome), false);
    assert.equal(reads, 2);
  } finally {
    platform.hasKeychain = hadKeychain;
    platform.os = hadOs;
    agyKeychain.read = read;
  }
});

test("readLinuxAgyKeyring skips headless environments, reads unlocked items via Gio, and falls back to secret-tool only when python3 or gi is missing", async () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const token = JSON.stringify({ id_token_email: "linux@gmail.com" });

  // No session D-Bus address and no XDG_RUNTIME_DIR/bus socket -> skips spawning any helper.
  assert.equal(
    await readLinuxAgyKeyring({}, async (file, args) => {
      calls.push({ file, args });
      return { error: null, stdout: token };
    }),
    null,
  );
  assert.equal(calls.length, 0);

  // With DBUS_SESSION_BUS_ADDRESS, queries python3 Gio helper first.
  const busEnv = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
  assert.equal(
    await readLinuxAgyKeyring(busEnv, async (file, args) => {
      calls.push({ file, args });
      return { error: null, stdout: `${token}\n` };
    }),
    token,
  );
  assert.deepEqual(calls.map((c) => c.file), ["python3"]);

  // Item absent or keyring locked (python3 exits 1): returns null without falling back to secret-tool.
  calls.length = 0;
  assert.equal(
    await readLinuxAgyKeyring(busEnv, async (file, args) => {
      calls.push({ file, args });
      return { error: Object.assign(new Error("not found"), { code: 1 }), stdout: "" };
    }),
    null,
  );
  assert.deepEqual(calls.map((c) => c.file), ["python3"]);

  // Missing python3 (ENOENT) or missing gi (exit code 3): falls back to secret-tool.
  for (const code of ["ENOENT", 3] as const) {
    calls.length = 0;
    assert.equal(
      await readLinuxAgyKeyring(busEnv, async (file, args) => {
        calls.push({ file, args });
        if (file === "python3") return { error: Object.assign(new Error("missing"), { code }), stdout: "" };
        return { error: null, stdout: `  ${token}\n` };
      }),
      token,
    );
    assert.deepEqual(calls.map((c) => c.file), ["python3", "secret-tool"]);
    assert.deepEqual(calls[1]!.args, ["lookup", "service", "gemini", "username", "antigravity"]);
  }

  // Blank output or failed secret-tool returns null.
  assert.equal(
    await readLinuxAgyKeyring(busEnv, async (file) => {
      if (file === "python3") return { error: Object.assign(new Error("no gi"), { code: 3 }), stdout: "" };
      return { error: null, stdout: "   \n" };
    }),
    null,
  );
});

test("uncheckOutdated migrates legacy tiered agy model IDs in config.json to base models", () => {
  const raw: any = {
    profiles: [
      {
        id: "ag",
        runtime: "agy",
        access: { kind: "subscription" },
        model: "gemini-4-carbon-high",
        models: ["gemini-4-carbon-high", "claude-opus-5-5-medium"],
      },
    ],
    connects: [{ id: "sl", bind: { runtime: "agy", model: "gemini-4-carbon-high" } }],
  };
  const { changes } = uncheckOutdated(raw, () => ["gemini-4-carbon", "claude-opus-5-5", "gpt-oss-120b"], new Set());
  assert.equal(changes.length, 1);
  assert.deepEqual(raw.profiles[0].models, ["gemini-4-carbon", "claude-opus-5-5"]);
  assert.equal(raw.profiles[0].model, "gemini-4-carbon");
  assert.equal(raw.connects[0].bind.model, "gemini-4-carbon");
});

test("a Claude session at max effort crossing runtimes to Antigravity CLI lands on medium", async () => {
  const cfg = hubConfig(
    {
      profiles: [
        { id: "cc", name: "CC", runtime: "claude", home: "/cc", access: { kind: "subscription" }, model: "claude-opus-5-5", models: ["claude-opus-5-5"] },
        { id: "ag", name: "AG", runtime: "agy", home: "/ag", access: { kind: "subscription" }, model: "gemini-4-carbon", models: ["gemini-4-carbon", "claude-opus-5-5"] },
      ],
    },
    "/x",
  );
  const sessions = new Map<string, any>([
    ["s-opus", { key: "s-opus", runtime: "claude", profile: "cc", profilePinned: false, model: "claude-opus-5-5", effort: "max", runtimeSessionId: "cc-1" }],
  ]);
  const pool = new SessionAccounts({
    config: () => cfg,
    store: {
      getSession: (k: string) => sessions.get(k),
      setSessionProfile: (k: string, id: string, pinned: boolean) => Object.assign(sessions.get(k), { profile: id, profilePinned: pinned }),
      setSessionRuntime: (k: string, runtime: string, profile: string, profilePinned: boolean, model: string | null, effort: string | null) =>
        Object.assign(sessions.get(k), { runtime, profile, profilePinned, model, effort, runtimeSessionId: null }),
      setSessionContextBefore: () => {},
      ranIn: () => {},
      lastTurn: () => ({ endedAt: 1000 }),
      recentlyCompacted: () => false,
      capAdmitted: () => null,
      compactionsReady: () => false,
      lastContexts: () => [],
      compactionPoints: () => new Map(),
    } as never,
    running: () => [],
    clock: { currentTimeMillisUnsafe: () => 2000 } as never,
  });
  pool.setHealth((id) => ({
    check: {
      state: "ok",
      models: id === "cc" ? ["claude-opus-5-5"] : ["gemini-4-carbon", "claude-opus-5-5"],
      modelEfforts: id === "ag" ? { agy: { "gemini-4-carbon": ["low", "medium", "high"], "claude-opus-5-5": ["low", "medium", "high"] } } : undefined,
    },
    quota: { state: "ok", windows: [] },
  }));

  assert.deepEqual(pool.spend("s-opus", "cc"), ["CC", "AG"]);
  const moved = sessions.get("s-opus")!;
  assert.equal(moved.runtime, "agy");
  assert.equal(moved.effort, null);

  const { options, driver, dump } = setup({ FAKE_AGY_SUBSCRIPTION: "1" });
  const session = await driver.open({ ...options, model: moved.model, effort: moved.effort ?? undefined }, () => {});
  assert.equal(session.currentModelId, "claude-opus-5-5-medium");
  assert.equal(rpc(dump).find((m) => m.method === "session/set_model").params.modelId, "claude-opus-5-5-medium");
  await session.dispose();
});

test("opening Antigravity sessions keeps --gemini-dir/config/hooks.json enabled across concurrent sessions and silences instructions-less ones via STILLFAIL_REPO_RULES", async () => {
  const { options, driver } = setup();
  const ws = mkdtempSync(join(data, "agy-hooks-ws-"));
  const hooksFile = join(geminiDir(options.profile.home), "config", "hooks.json");
  mkdirSync(dirname(hooksFile), { recursive: true });
  writeFileSync(hooksFile, JSON.stringify({ custom: { PostInvocation: [{ command: "echo {}" }] }, stillfail: { enabled: false } }));

  const s = await driver.open({ ...options, cwd: ws }, () => {});
  const hooks = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.deepEqual(hooks.custom, { PostInvocation: [{ command: "echo {}" }] });
  assert.equal(Array.isArray(hooks.stillfail?.PostToolUse), true);
  assert.equal(hooks.stillfail?.enabled, undefined);
  const matcher = new RegExp(`^(?:${hooks.stillfail.PostToolUse[0].matcher})$`);
  for (const tool of ["run_command", "read_file", "write_file", "edit_file", "view_file", "grep_search", "find_by_name", "list_dir"]) {
    assert.equal(matcher.test(tool), true, tool);
  }
  const cmd: string = hooks.stillfail.PostToolUse[0].hooks[0].command;
  assert.equal(cmd.includes(REPO_RULES_HOOK), true);
  assert.match(cmd, platform.os === "windows" ? /^call ".*" ".*" 2>nul \|\| echo \{\}$/ : /\|\| printf '\{\}'$/);
  assert.equal(hooks.stillfail.PostInvocation[0].command, cmd);
  const stopCmd: string = hooks.stillfail.Stop[0].command;
  assert.equal(stopCmd.includes(AGY_STOP_HOOK), true);
  assert.match(stopCmd, platform.os === "windows" ? /^call ".*" ".*" 2>nul \|\| echo \{\}$/ : /\|\| printf '\{\}'$/);

  // Opening a terminal-continued session (`instructions: ""`) on the same profile home while `s` is alive leaves
  // shared `hooks.json` enabled and silences only that process's hook via `STILLFAIL_REPO_RULES=0` (scrubbed otherwise).
  const userRepo = mkdtempSync(join(data, "agy-user-repo-"));
  const s2 = await driver.open({ ...options, key: `${options.key}-term`, cwd: userRepo, instructions: "", skills: undefined }, () => {});
  try {
    const afterTerm = JSON.parse(readFileSync(hooksFile, "utf8"));
    assert.equal(Array.isArray(afterTerm.stillfail?.PostToolUse), true);
    assert.equal(Array.isArray(afterTerm.stillfail?.Stop), true);
    assert.equal(afterTerm.stillfail?.enabled, undefined);
  } finally {
    await s2.dispose();
    await s.dispose();
  }

  assert.equal(agyEnv({ ...options, instructions: "" }).STILLFAIL_REPO_RULES, "0");
  const prev = process.env.STILLFAIL_REPO_RULES;
  const prevState = process.env.STILLFAIL_AGY_STATE_DIR;
  process.env.STILLFAIL_REPO_RULES = "0";
  process.env.STILLFAIL_AGY_STATE_DIR = "/tmp/leaked-agy-state";
  try {
    assert.equal(agyEnv(options).STILLFAIL_REPO_RULES, undefined);
    assert.equal(agyEnv(options).STILLFAIL_AGY_STATE_DIR, undefined);
  } finally {
    if (prev === undefined) delete process.env.STILLFAIL_REPO_RULES;
    else process.env.STILLFAIL_REPO_RULES = prev;
    if (prevState === undefined) delete process.env.STILLFAIL_AGY_STATE_DIR;
    else process.env.STILLFAIL_AGY_STATE_DIR = prevState;
  }
});

describe("agy-lifecycle parallel", { concurrency: 4 }, () => {
test("Antigravity sessions materialize shared and symlinked preset skills into .agent/skills with non-symlink SKILL.md", async () => {
  const { options, driver } = setup();
  const ws = mkdtempSync(join(data, "agy-ws-"));
  const shared = mkdtempSync(join(data, "agy-shared-skills-"));
  const preset = mkdtempSync(join(data, "agy-preset-skills-"));
  mkdirSync(join(shared, "team-skill", "scripts"), { recursive: true });
  mkdirSync(join(shared, "team-skill", ".venv"), { recursive: true });
  writeFileSync(join(shared, "team-skill", "SKILL.md"), "---\nname: team-skill\ndescription: v1\n---\n");
  writeFileSync(join(shared, "team-skill", "scripts", "run.sh"), "#!/bin/sh\n");
  writeFileSync(join(shared, "team-skill", ".venv", "huge"), "skip");
  mkdirSync(join(preset, "deploy"), { recursive: true });
  writeFileSync(join(preset, "deploy", "SKILL.md"), "---\nname: deploy\ndescription: preset\n---\n");

  mkdirSync(join(ws, ".agents", "skills"), { recursive: true });
  symlinkSync(join(preset, "deploy"), join(ws, ".agents", "skills", "deploy"), "dir");

  const s = await driver.open({ ...options, cwd: ws, skills: shared }, () => {});
  await s.dispose();

  const teamDir = join(ws, ".agent", "skills", "team-skill");
  const deployDir = join(ws, ".agent", "skills", "deploy");
  assert.equal(existsSync(join(teamDir, "SKILL.md")), true);
  assert.equal(lstatSync(teamDir).isSymbolicLink(), false);
  assert.equal(lstatSync(join(teamDir, "SKILL.md")).isSymbolicLink(), false);
  assert.equal(readFileSync(join(teamDir, "SKILL.md"), "utf8"), "---\nname: team-skill\ndescription: v1\n---\n");
  assert.equal(existsSync(join(teamDir, "scripts", "run.sh")), true);
  assert.equal(existsSync(join(teamDir, ".venv")), false);
  assert.equal(existsSync(join(deployDir, "SKILL.md")), true);
  assert.equal(lstatSync(join(deployDir, "SKILL.md")).isSymbolicLink(), false);

  // Atomic replacement of SKILL.md and removal of a preset skill update .agent/skills on the next session open.
  writeFileSync(join(shared, "team-skill", "SKILL.md.next"), "---\nname: team-skill\ndescription: v2\n---\n");
  rmSync(join(shared, "team-skill", "SKILL.md"));
  writeFileSync(join(shared, "team-skill", "SKILL.md"), readFileSync(join(shared, "team-skill", "SKILL.md.next")));
  rmSync(join(shared, "team-skill", "SKILL.md.next"));
  rmSync(join(ws, ".agents", "skills", "deploy"), { force: true });
  const sNext = await driver.open({ ...options, cwd: ws, skills: shared }, () => {});
  await sNext.dispose();
  assert.equal(readFileSync(join(teamDir, "SKILL.md"), "utf8"), "---\nname: team-skill\ndescription: v2\n---\n");
  assert.equal(existsSync(deployDir), false);

  // A session continued from a terminal (skills: undefined) writes no .agent/skills.
  const userRepo = mkdtempSync(join(data, "agy-user-skills-"));
  const sTerm = await driver.open({ ...options, cwd: userRepo, instructions: "", skills: undefined }, () => {});
  await sTerm.dispose();
  assert.equal(existsSync(join(userRepo, ".agent")), false);
});

test("Antigravity CLI is declared the station's tools within what it keeps, chat_post among them, once it wraps each", async () => {
  // As the station lists them to an `agy` session (sessions/agents.ts LISTINGS): fitted to AGY_TOOL_BUDGET.
  const all = stationTools();
  const listed = async (budget: number): Promise<any[]> => {
    const e = new McpEndpoint(() => "s", all, undefined, () => ({ budget }));
    const reply: any = await e.handle("POST", "Bearer t", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    return reply.body.result.tools;
  };
  const weighed = (list: any[]) => list.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t)), 0);
  const list = await listed(AGY_TOOL_BUDGET);
  const names = list.map((t) => t.name);
  const bytes = weighed(list);
  assert.ok(bytes <= AGY_TOOL_BUDGET, `listed ${bytes} B`);
  // What `agy` makes of them (agents/agy.ts AGY_TOOL_BUDGET): each given its description's prefix and `toolSummary`.
  const wrapped = bytes + list.length * AGY_TOOL_WRAP;
  assert.ok(wrapped <= AGY_TOOL_CEILING, `${list.length} tools, ${bytes} B listed, come to ${wrapped} B in agy, over ${AGY_TOOL_CEILING}`);
  // The tools every turn needs are declared whatever the rest weigh, chat_post (the heaviest) first of all,
  // and search stays declared directly so agy sessions can find skills left out of .agent/skills.
  for (const name of ["chat_post", "chat_state", ...CORE, "search"]) assert.ok(names.includes(name), `${name} is not declared`);
  // And the rest are still reached, through station_tool.
  assert.equal(names.at(-1), INDIRECT);
  const indirect: string[] = list.at(-1).inputSchema.properties.name.enum;
  assert.deepEqual([...names.slice(0, -1), ...indirect].sort(), all.filter((t) => !HIDDEN.includes(t.name)).map((t) => t.name).sort());
  // Earlier budgets (45,000 on 1.5.8; 26,000 on 1.5.9 with Windows skill paths) pushed agy's pool past its ceiling and dropped chat_post.
  for (const oldBudget of [45_000, 26_000]) {
    const before = await listed(oldBudget);
    assert.ok(weighed(before) + before.length * AGY_TOOL_WRAP > AGY_TOOL_CEILING);
  }
});

test("agy Verification Required notice is classified as auth failure (single-line and trailing after partial text)", async () => {
  assert.equal(classifyFailure("Verification Required"), "auth");
  assert.equal(noticeFailure("⚠ Verification Required"), "auth");
  assert.equal(noticeFailure("  ⚠ Verification Required  "), "auth");
  assert.equal(noticeFailure("partial output\n⚠ Verification Required\n"), "auth");
  const { options, events, driver } = setup();
  const s = await driver.open(options, (e) => events.push(e));
  await s.prompt("verification-required");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "failed", reason: "auth", message: "⚠ Verification Required" } });
  await s.prompt("verification-required-mid-turn");
  await until(() => ended(events).length === 2);
  assert.deepEqual(ended(events)[1], { type: "turnEnded", outcome: { kind: "failed", reason: "auth", message: "⚠ Verification Required" } });
  await s.dispose();
});

test("agy session/load ghost history replay on first prompt is discarded and original prompt is transparently resent once", async () => {
  const { options, events, driver, dump } = setup();
  const s = await driver.open({ ...options, model: "gemini-3.1-pro" }, (e) => events.push(e));
  await s.prompt("initial turn");
  await until(() => ended(events).length === 1);
  const id = s.id();
  await s.dispose();

  // Reopen via session/load with FAKE_AGY_LOAD_REPLAY=1: first prompt replays ghost history and ends without usage;
  // driver must discard ghost history, not emit turnEnded, not duplicate the user line, and resend once with a new prompt id.
  const dump2 = join(data, `dump-replay-${++n}`);
  const opts2: OpenOptions = {
    ...options,
    key: `agy-replay-${n}`,
    resume: id,
    profile: { ...options.profile, env: { ...(options.profile.env as Record<string, string>), FAKE_DUMP: dump2, FAKE_AGY_LOAD_REPLAY: "1" } },
  };
  const events2: RuntimeEvent[] = [];
  const resumed = await driver.open(opts2, (e) => events2.push(e));
  await resumed.prompt("real question after load");
  await until(() => ended(events2).length === 1);
  assert.deepEqual(ended(events2), [{ type: "turnEnded", outcome: { kind: "completed" } }]);
  const prompts = rpc(dump2).filter((m) => m.method === "session/prompt");
  assert.equal(prompts.length, 2, "driver resent the prompt once after ghost replay");
  assert.notEqual(prompts[0].id, prompts[1].id, "resent prompt uses a fresh prompt:<uuid> id");
  assert.ok(String(prompts[1].id).startsWith("prompt:"));
  assert.equal(prompts[0].params.prompt[0].text, "real question after load");
  assert.equal(prompts[1].params.prompt[0].text, "real question after load");

  const path = transcriptPath("agy", options.profile.home, id)!;
  const entries = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(entries.filter((e) => e.type === "user" && e.text === "real question after load").length, 1, "user prompt written only once");
  assert.equal(entries.some((e) => e.text === "ghost history replay text" || e.result === "ghost history output"), false, "ghost replay history not written to transcript");
  assert.equal(entries.filter((e) => e.type === "assistant").at(-1)?.text, "first real question after load");
  assert.equal(entries.filter((e) => e.type === "end").length, 2, "only initial turn and real resumed turn wrote end lines");
  await resumed.dispose();

  // At most 1 resend: if the resent prompt also ends without usage, it completes normally instead of looping.
  const dump3 = join(data, `dump-replay-once-${++n}`);
  const opts3: OpenOptions = {
    ...options,
    key: `agy-replay-once-${n}`,
    resume: id,
    profile: { ...options.profile, env: { ...(options.profile.env as Record<string, string>), FAKE_DUMP: dump3, FAKE_AGY_LOAD_REPLAY: "2" } },
  };
  const events3: RuntimeEvent[] = [];
  const resumed2 = await driver.open(opts3, (e) => events3.push(e));
  await resumed2.prompt("double empty");
  await until(() => ended(events3).length === 1);
  assert.deepEqual(ended(events3), [{ type: "turnEnded", outcome: { kind: "completed" } }]);
  assert.equal(rpc(dump3).filter((m) => m.method === "session/prompt").length, 2, "never resends more than once");
  await resumed2.dispose();

  // session/new (not session/load) never triggers load_replay_guard even when end_turn has no usage.
  const { options: newOpts, events: newEvents, driver: newDriver, dump: newDump } = setup();
  const fresh = await newDriver.open(newOpts, (e) => newEvents.push(e));
  await fresh.prompt("no-usage-end");
  await until(() => ended(newEvents).length === 1);
  assert.deepEqual(ended(newEvents), [{ type: "turnEnded", outcome: { kind: "completed" } }]);
  assert.equal(rpc(newDump).filter((m) => m.method === "session/prompt").length, 1, "session/new never resends");
  await fresh.dispose();
});

test("google-vertex writes and updates its key file before start, authenticates agent-platform (and gemini-api-key only for google), and fails IAM denied notices as auth", async () => {
  const sa1 = JSON.stringify({
    type: "service_account",
    project_id: "proj-one",
    client_email: "bot@proj-one.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nkey1\n-----END PRIVATE KEY-----\n",
  });
  const sa2 = JSON.stringify({
    type: "service_account",
    project_id: "proj-two",
    client_email: "bot@proj-two.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nkey2\n-----END PRIVATE KEY-----\n",
  });

  // 1. google-vertex profile: writes key file, sets ADC env (no GEMINI_API_KEY), authenticates agent-platform.
  const id1 = ++n;
  const dump1 = join(data, `dump-vertex-${id1}`);
  const home = join(data, `home-vertex-${id1}`);
  const driver = new AgyDriver({ data });
  drivers.push(driver);
  const events1: RuntimeEvent[] = [];
  const baseOpts = (key: string, dump: string): OpenOptions => ({
    key: `agy-vertex-${++n}`,
    profile: { id: "vx", runtime: "agy", home, access: { kind: "api-provider", provider: "google-vertex", key }, env: { PATH: fake, FAKE_DUMP: dump } },
    cwd: data,
    instructions: "",
    mcpToken: "t",
    mcpUrl: "http://127.0.0.1:12345/mcp",
    route: "vertex-test",
  });
  const s1 = await driver.open(baseOpts(sa1, dump1), (e) => events1.push(e));
  assert.equal(readFileSync(vertexKeyFile(home), "utf8"), sa1);
  const started1 = JSON.parse(readFileSync(dump1, "utf8").trim().split("\n")[0]!);
  assert.deepEqual(
    [started1.key, started1.adcAuth, started1.project, started1.location, started1.credentials],
    [null, "1", "proj-one", "global", vertexKeyFile(home)],
  );
  assert.deepEqual(
    rpc(dump1).filter((m) => m.method === "authenticate").map((m) => m.params.methodId),
    ["agent-platform"],
  );
  // IAM permission denied notice fails the turn as auth.
  assert.equal(
    noticeFailure("⚠ Permission 'aiplatform.endpoints.predict' denied on resource '//aiplatform.googleapis.com/projects/demo-project/locations/global/publishers/google/models/gemini-4-carbon' (or it may not exist)."),
    "auth",
  );
  assert.equal(
    noticeFailure("partial\n⚠ Permission 'aiplatform.endpoints.predict' denied on resource '//aiplatform.googleapis.com/projects/demo-project'."),
    null,
  );
  // Vertex request refusal notice fails the turn as other (one-line only).
  assert.equal(
    noticeFailure("⚠ Unable to submit request because mcp_stillfail_station_task functionDeclaration parameters.action schema didn't specify the schema type field."),
    "other",
  );
  assert.equal(
    noticeFailure("partial\n⚠ Unable to submit request because bad schema."),
    null,
  );
  await s1.prompt("vertex-iam-denied");
  await until(() => ended(events1).length === 1);
  assert.equal(ended(events1)[0]!.outcome.kind, "failed");
  assert.equal((ended(events1)[0]!.outcome as any).reason, "auth");
  await s1.dispose();

  // Key changed in config -> rewritten before next start with updated project.
  const dump2 = join(data, `dump-vertex-${++n}`);
  const s2 = await driver.open(baseOpts(sa2, dump2), () => {});
  assert.equal(readFileSync(vertexKeyFile(home), "utf8"), sa2);
  const started2 = JSON.parse(readFileSync(dump2, "utf8").trim().split("\n")[0]!);
  assert.equal(started2.project, "proj-two");
  await s2.dispose();

  // 2. google (Gemini API key) authenticates gemini-api-key, not agent-platform.
  const { options: gOpts, driver: gDriver, dump: gDump } = setup();
  const gs = await gDriver.open(gOpts, () => {});
  assert.deepEqual(
    rpc(gDump).filter((m) => m.method === "authenticate").map((m) => m.params.methodId),
    ["gemini-api-key"],
  );
  await gs.dispose();
});

test("Accounts.newKeyedProfile adds a google-vertex profile with runtimes ['agy'], lists it in apiProviders, and probes agy catalog", async () => {
  const dir = mkdtempSync(join(data, "acc-vertex-"));
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const viewer = { sub: "sub-owner", email: "a@b.c", name: "A", role: "owner" as const, workspace: "ws", device: "d" };
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    agy: () => ({
      models: async () => ["gemini-4-neon"],
      catalog: async () => ({ models: ["gemini-4-neon"], efforts: { "gemini-4-neon": ["low", "medium", "high"] }, defaults: { "gemini-4-neon": "medium" } }),
    }),
  });
  try {
    assert.ok(accounts.apiProviders().some((p) => p.id === "google-vertex" && p.group === "labs"));
    await assert.rejects(
      accounts.newKeyedProfile({ access: { kind: "api-provider", provider: "google-vertex", key: "not-a-service-account" } }, viewer, "zh"),
      /服务账号 JSON/,
    );
    const sa = JSON.stringify({
      type: "service_account",
      project_id: "proj-acc",
      client_email: "bot@proj-acc.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nk\n-----END PRIVATE KEY-----\n",
    });
    const id = await accounts.newKeyedProfile({ access: { kind: "api-provider", provider: "google-vertex", key: sa } }, viewer, "zh");
    const profile = accounts.profiles().find((p) => p.id === id)!;
    assert.ok(profile);
    assert.deepEqual(profile.runtimes, ["agy"]);
    assert.equal(profile.runtime, "agy");
    assert.equal(billedPerUse(profile), true);
    const checked = await accounts.check(id, "zh");
    assert.equal(checked.state, "ok");
    assert.deepEqual(checked.models, ["gemini-4-neon"]);
  } finally {
    await accounts.close();
    store.close();
  }
});

test("agy subscription falls back to google-vertex when spent (notifying billedFallback) and returns when usable again", async () => {
  const sa = JSON.stringify({
    type: "service_account",
    project_id: "proj-fb",
    client_email: "bot@proj-fb.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nk\n-----END PRIVATE KEY-----\n",
  });
  const cfg = hubConfig(
    {
      profiles: [
        { id: "ag-sub", name: "Google AI", runtime: "agy", home: "/h/sub", access: { kind: "subscription" }, models: ["gemini-4-neon"] },
        { id: "ag-vertex", name: "Google Vertex AI", home: "/h/vx", access: { kind: "api-provider", provider: "google-vertex", key: sa }, models: ["gemini-4-neon"] },
      ],
    },
    "/x",
  );
  const sessions = new Map<string, any>([
    ["s-fb", { key: "s-fb", runtime: "agy", profile: "ag-sub", profilePinned: false, model: "gemini-4-neon", effort: "medium" }],
  ]);
  const fallbacks: Array<{ session: string; profile: string }> = [];
  let now = 2000;
  const pool = new SessionAccounts({
    config: () => cfg,
    store: {
      getSession: (k: string) => sessions.get(k),
      setSessionProfile: (k: string, p: string, pinned: boolean) => {
        const row = sessions.get(k);
        if (row) {
          row.profile = p;
          row.profilePinned = pinned;
        }
      },
      lastTurn: () => ({ endedAt: 1000 }),
      recentlyCompacted: () => false,
      capAdmitted: () => null,
      compactionsReady: () => false,
      lastContexts: () => [],
      compactionPoints: () => new Map(),
    } as never,
    running: () => [],
    clock: { currentTimeMillisUnsafe: () => now } as never,
    billedFallback: (info) => fallbacks.push({ session: info.session, profile: info.profile.id }),
  });
  pool.setHealth(() => ({ check: { state: "ok", detail: "ok", models: ["gemini-4-neon"], checkedAt: 1500 } }));

  // Subscription hits its allowance -> spend moves to google-vertex and notifies billedFallback.
  const moved = pool.spend("s-fb", "ag-sub");
  assert.deepEqual(moved, ["Google AI", "Google Vertex AI"]);
  assert.equal(sessions.get("s-fb").profile, "ag-vertex");
  assert.deepEqual(fallbacks, [{ session: "s-fb", profile: "ag-vertex" }]);

  // Once the subscription is usable again, runOn moves the session back before the next turn.
  pool.resetAllowance("ag-sub");
  now += 1000;
  const back = pool.runOn("s-fb");
  assert.equal(back.id, "ag-sub");
  assert.equal(sessions.get("s-fb").profile, "ag-sub");
});

test("agy scopeSpent is not cleared by a near-exhausted or unavailable quota poll, and Vertex fallback does not return to a near-exhausted subscription", () => {
  const sa = JSON.stringify({
    type: "service_account",
    project_id: "proj-thrash",
    client_email: "bot@proj-thrash.iam.gserviceaccount.com",
    private_key: "-----BEGIN PRIVATE KEY-----\nk\n-----END PRIVATE KEY-----\n",
  });
  const cfg = hubConfig(
    {
      profiles: [
        { id: "ag-sub1", name: "Sub 1", runtime: "agy", home: "/h/sub1", access: { kind: "subscription" }, models: ["gemini-4-neon", "claude-opus-5-5"] },
        { id: "ag-sub2", name: "Sub 2", runtime: "agy", home: "/h/sub2", access: { kind: "subscription" }, models: ["gemini-4-neon", "claude-opus-5-5"] },
        { id: "ag-vertex", name: "Google Vertex AI", home: "/h/vx", access: { kind: "api-provider", provider: "google-vertex", key: sa }, models: ["gemini-4-neon"] },
      ],
    },
    "/x",
  );
  const sessions = new Map<string, any>([
    ["s-gem", { key: "s-gem", runtime: "agy", profile: "ag-sub1", profilePinned: false, model: "gemini-4-neon", effort: "medium" }],
    ["s-3p", { key: "s-3p", runtime: "agy", profile: "ag-sub1", profilePinned: false, model: "claude-opus-5-5", effort: "medium" }],
  ]);
  let now = 10_000;
  const hour = 60 * 60 * 1000;
  const agyQuota = (checkedAt: number, gemWeek: number, gemReset = now + 76 * hour, p3Week = 20) => ({
    state: "ok",
    checkedAt,
    windows: [
      { label: "每周 · Gemini", usedPercent: gemWeek, resetsAt: gemReset, minutes: 10080, scope: "gemini" },
      { label: "5 小时 · Gemini", usedPercent: 2, resetsAt: now + 3 * hour, minutes: 300, scope: "gemini" },
      { label: "每周 · Claude / GPT", usedPercent: p3Week, resetsAt: now + 76 * hour, minutes: 10080, scope: "3p" },
      { label: "5 小时 · Claude / GPT", usedPercent: 5, resetsAt: now + 3 * hour, minutes: 300, scope: "3p" },
    ],
  });
  let sub1Quota: any = agyQuota(9_000, 99);
  let sub2Quota: any = agyQuota(9_000, 100);
  const pool = new SessionAccounts({
    config: () => cfg,
    store: {
      getSession: (k: string) => sessions.get(k),
      setSessionProfile: (k: string, p: string, pinned: boolean) => {
        const row = sessions.get(k);
        if (row) {
          row.profile = p;
          row.profilePinned = pinned;
        }
      },
      lastTurn: () => ({ endedAt: 1000 }),
      recentlyCompacted: () => false,
      capAdmitted: () => null,
      compactionsReady: () => false,
      lastContexts: () => [],
      compactionPoints: () => new Map(),
    } as never,
    running: () => [],
    clock: { currentTimeMillisUnsafe: () => now } as never,
  });
  pool.setHealth((id) => ({
    account: id,
    check: { state: "ok", detail: "ok", models: id === "ag-vertex" ? ["gemini-4-neon"] : ["gemini-4-neon", "claude-opus-5-5"], checkedAt: 9_000 },
    quota: id === "ag-sub1" ? sub1Quota : id === "ag-sub2" ? sub2Quota : { state: "unsupported", windows: [], checkedAt: 9_000 },
  }));

  // Sub 1 at 99% hits Individual quota reached -> moves to Google Vertex AI (Sub 2 is 100%).
  assert.deepEqual(pool.spend("s-gem", "ag-sub1"), ["Sub 1", "Google Vertex AI"]);
  assert.equal(sessions.get("s-gem").profile, "ag-vertex");
  // The other group (Claude / GPT) on Sub 1 is still unaffected.
  assert.equal(pool.runOn("s-3p").id, "ag-sub1");

  // 5 minutes later, quota polls return 99%, unavailable, 100%, and bounce back to 98% / 99%:
  // neither clears Sub 1's scopeSpent nor pulls the Vertex session onto near-exhausted Sub 2 (99% / 98% / 96%).
  now += 5 * 60_000;
  sub1Quota = agyQuota(now, 99);
  sub2Quota = agyQuota(now, 99);
  assert.equal(pool.runOn("s-gem").id, "ag-vertex", "99% poll does not clear scopeSpent or pull off Vertex");

  now += 5 * 60_000;
  sub1Quota = { state: "unavailable", windows: [], checkedAt: now };
  sub2Quota = agyQuota(now, 96);
  assert.equal(pool.runOn("s-gem").id, "ag-vertex", "unavailable poll does not clear scopeSpent and 96% Sub 2 stays too full");

  // Sub 1 briefly reads 100% then drips back to 98%: scopeSpent was not prematurely deleted at 100%.
  now += 5 * 60_000;
  sub1Quota = agyQuota(now, 100);
  assert.equal(pool.runOn("s-gem").id, "ag-vertex");
  now += 5 * 60_000;
  sub1Quota = agyQuota(now, 98);
  assert.equal(pool.runOn("s-gem").id, "ag-vertex", "100% -> 98% drip does not clear scopeSpent");

  // Even after SPENT_FOR_MS (1h) expires, Vertex does not jump back to 98% Sub 1.
  now += hour + 1000;
  assert.equal(pool.runOn("s-gem").id, "ag-vertex", "expired scopeSpent still does not return off Vertex to 98% subscription");

  // Once Sub 2 genuinely recovers to <= 95% (at least 5% headroom), runOn returns from Vertex immediately.
  sub2Quota = agyQuota(now, 95);
  assert.equal(pool.runOn("s-gem").id, "ag-sub2");
  assert.equal(sessions.get("s-gem").profile, "ag-sub2");

  // Returning to Sub 1 when its weekly window resets (resetsAt <= now) clears scopeSpent immediately on a newer poll.
  sessions.get("s-gem").profile = "ag-sub1";
  const resetAt = now + 20 * 60_000;
  sub1Quota = agyQuota(now, 99, resetAt);
  sub2Quota = agyQuota(now, 100);
  assert.deepEqual(pool.spend("s-gem", "ag-sub1"), ["Sub 1", "Google Vertex AI"]);
  now += 5 * 60_000;
  sub1Quota = agyQuota(now, 100, resetAt);
  assert.equal(pool.runOn("s-gem").id, "ag-vertex");
  now = resetAt + 1000;
  assert.equal(pool.runOn("s-gem").id, "ag-sub1", "past resetsAt with checked > at clears scopeSpent and returns off Vertex");
});

test("agy is given the skills that fit beside the station's tools: the session's own first, then the shared ones smallest first", async () => {
  assert.equal(agySkillBytes("---\nname: a\ndescription: bb\n---\nbody that is not declared", "/w/.agent/skills/a/SKILL.md"), "name: a\ndescription: bb".length + "/w/.agent/skills/a/SKILL.md".length + 64);
  const { kept, left } = agySkillsFitted([
    { name: "big", bytes: 600, own: false }, { name: "small", bytes: 200, own: false }, { name: "mine", bytes: 500, own: true }, { name: "mid", bytes: 300, own: false },
  ], 1000);
  assert.deepEqual([...kept], ["mine", "small", "mid"]);
  assert.deepEqual(left, ["big"]);

  // A workspace of 149 skills of some 400 bytes each (Hypershell's, 2026-11-25): what agy is given stays in the budget.
  const ws = mkdtempSync(join(tmpdir(), "agy-ws-many-"));
  const shared = mkdtempSync(join(tmpdir(), "agy-skills-many-"));
  try {
    for (let i = 0; i < 149; i++) {
      mkdirSync(join(shared, `skill-${i}`));
      writeFileSync(join(shared, `skill-${i}`, "SKILL.md"), `---\nname: skill-${i}\ndescription: ${"x".repeat(380)}\n---\nbody\n`);
    }
    // As a session has them (agent-home.ts `sessionSkills`): every shared skill linked into .agents/skills, beside one
    // of its own that sorts last and is bigger than any shared one.
    mkdirSync(join(ws, ".agents", "skills"), { recursive: true });
    for (let i = 0; i < 149; i++) symlinkSync(join(shared, `skill-${i}`), join(ws, ".agents", "skills", `skill-${i}`), "dir");
    mkdirSync(join(ws, ".agents", "skills", "z-own"));
    writeFileSync(join(ws, ".agents", "skills", "z-own", "SKILL.md"), `---\nname: z-own\ndescription: ${"y".repeat(900)}\n---\n`);
    const result = await agySkills(ws, shared);
    const given = readdirSync(join(ws, ".agent", "skills"));
    assert.ok(given.includes("z-own"), "the session's own skill is given first");
    assert.equal(result.kept, given.length);
    assert.equal(result.left.length, 150 - given.length);
    const bytes = given.reduce((n, name) => n + agySkillBytes(readFileSync(join(ws, ".agent", "skills", name, "SKILL.md"), "utf8"), join(ws, ".agent", "skills", name, "SKILL.md")), 0);
    assert.ok(given.length > 10 && given.length < 149, `${given.length} given`);
    assert.ok(bytes <= AGY_SKILL_BUDGET, `${bytes} bytes`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(shared, { recursive: true, force: true });
  }
});

test("refreshAgySkillLinks relinks materialized .agent/skills hard links after atomic rename and prunes removed skills", async () => {
  const ws = mkdtempSync(join(tmpdir(), "agy-refresh-ws-"));
  const shared = mkdtempSync(join(tmpdir(), "agy-refresh-shared-"));
  try {
    mkdirSync(join(shared, "alpha"), { recursive: true });
    mkdirSync(join(shared, "beta"), { recursive: true });
    writeFileSync(join(shared, "alpha", "SKILL.md"), "---\nname: alpha\ndescription: v1\n---\nold body\n");
    writeFileSync(join(shared, "beta", "SKILL.md"), "---\nname: beta\ndescription: keep\n---\n");
    await agySkills(ws, shared);

    const alphaDst = join(ws, ".agent", "skills", "alpha", "SKILL.md");
    assert.equal(readFileSync(alphaDst, "utf8"), "---\nname: alpha\ndescription: v1\n---\nold body\n");

    // Atomic rename creates a new inode, leaving the session's hard link pointing at the old version until refreshed.
    writeFileSync(join(shared, "alpha", "SKILL.md.tmp"), "---\nname: alpha\ndescription: v2\n---\nnew body\n");
    renameSync(join(shared, "alpha", "SKILL.md.tmp"), join(shared, "alpha", "SKILL.md"));
    rmSync(join(shared, "beta"), { recursive: true, force: true });

    await refreshAgySkillLinks(ws, shared);
    assert.equal(readFileSync(alphaDst, "utf8"), "---\nname: alpha\ndescription: v2\n---\nnew body\n");
    assert.equal(statSync(alphaDst).ino, statSync(join(shared, "alpha", "SKILL.md")).ino);
    assert.equal(existsSync(join(ws, ".agent", "skills", "beta")), false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(shared, { recursive: true, force: true });
  }
});

test("agy tells the session when workspace skills are omitted from .agent/skills, on new and resumed sessions, and never on empty instructions", async () => {
  assert.equal(agyWithOmittedSkills("Base.", 0), "Base.");
  assert.equal(agyWithOmittedSkills("", 5), "");
  assert.match(agyWithOmittedSkills("Base.", 1), /^Base\.\n\nNote: 1 additional workspace skill was omitted from \.agent\/skills[\s\S]*search with kinds=\["skill"\][\s\S]*skill_read/);
  assert.match(agyWithOmittedSkills("Base.", 12), /^Base\.\n\nNote: 12 additional workspace skills were omitted from \.agent\/skills/);

  const shared = mkdtempSync(join(data, "agy-omitted-shared-"));
  const smallShared = mkdtempSync(join(data, "agy-fit-shared-"));
  const ws = mkdtempSync(join(data, "agy-omitted-ws-"));
  const smallWs = mkdtempSync(join(data, "agy-fit-ws-"));
  const termWs = mkdtempSync(join(data, "agy-omitted-term-"));
  for (let i = 0; i < 149; i++) {
    mkdirSync(join(shared, `skill-${i}`));
    writeFileSync(join(shared, `skill-${i}`, "SKILL.md"), `---\nname: skill-${i}\ndescription: ${"x".repeat(380)}\n---\nbody\n`);
  }
  mkdirSync(join(smallShared, "only-one"));
  writeFileSync(join(smallShared, "only-one", "SKILL.md"), "---\nname: only-one\ndescription: tiny\n---\n");

  const { options, driver, dump } = setup();
  const s = await driver.open({ ...options, cwd: ws, skills: shared }, () => {});
  const givenCount = readdirSync(join(ws, ".agent", "skills")).length;
  const omitted = 149 - givenCount;
  assert.ok(omitted > 0);
  const opened = rpc(dump).find((m) => m.method === "session/new").params;
  assert.equal(opened._meta.antigravity.systemPrompt.append, agyWithOmittedSkills(options.instructions, omitted));
  const id = s.id();
  await s.dispose();

  const resumed = await driver.open({ ...options, cwd: ws, skills: shared, resume: id }, () => {});
  const loaded = rpc(dump).filter((m) => m.method === "session/load").at(-1).params;
  assert.equal(loaded._meta.antigravity.systemPrompt.append, agyWithOmittedSkills(options.instructions, omitted));
  await resumed.dispose();

  // When all skills fit, instructions stay untouched.
  const fit = setup();
  const sFit = await fit.driver.open({ ...fit.options, cwd: smallWs, skills: smallShared }, () => {});
  assert.equal(rpc(fit.dump).find((m) => m.method === "session/new").params._meta.antigravity.systemPrompt.append, fit.options.instructions);
  await sFit.dispose();

  // Instructions-less (terminal) sessions stay untouched even when skills are omitted.
  const term = setup();
  const sTerm = await term.driver.open({ ...term.options, cwd: termWs, skills: shared, instructions: "" }, () => {});
  assert.equal(rpc(term.dump).find((m) => m.method === "session/new").params._meta, undefined);
  await sTerm.dispose();
});

function invokeStopHook(stateDir: string, conversationId: string, fullyIdle: boolean) {
  const shell = process.platform === "win32" ? ["cmd", ["/c", AGY_STOP_COMMAND]] as const : ["sh", ["-c", AGY_STOP_COMMAND]] as const;
  const ran = spawnSync(shell[0], shell[1], {
    input: JSON.stringify({ conversationId, hookEventName: "Stop", fullyIdle, terminationReason: "NO_TOOL_CALL", cwd: data }),
    env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
  });
  assert.equal(ran.status, 0, ran.stderr.toString());
}

test("Antigravity Stop hook tracks background work before turnEnded, ignores subagent stops, clears via watcher while idle, and cleans up on dispose", async () => {
  const { options, events, driver, dump } = setup();
  let bgAtTurnEnd: ReturnType<Awaited<ReturnType<AgyDriver["open"]>>["background"]> | null = null;
  let session!: Awaited<ReturnType<AgyDriver["open"]>>;
  session = await driver.open(options, (e) => {
    events.push(e);
    if (e.type === "turnEnded" && bgAtTurnEnd === null) bgAtTurnEnd = session.background();
  });
  const started = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!);
  assert.equal(typeof started.stateDir, "string");
  const stateDir: string = started.stateDir;
  assert.deepEqual(session.background(), []);

  // Turn ends with fullyIdle: false (subagent / background command / schedule active).
  await session.prompt("bg-hold");
  await until(() => ended(events).length === 1);
  // `settled()` must have read the Stop hook's file BEFORE `turnEnded` reached the listener (zero race with evictIdle).
  assert.equal(bgAtTurnEnd!.length, 1);
  assert.equal(bgAtTurnEnd![0]!.id, "agy-background");
  assert.equal(bgAtTurnEnd![0]!.kind, "command");
  assert.equal(typeof bgAtTurnEnd![0]!.startedAt, "number");
  assert.equal(session.background().length, 1);
  const taskEvents = () => events.filter((e) => e.type === "live" && e.event.kind === "tasks").map((e) => (e as Extract<RuntimeEvent, { type: "live" }>).event);
  assert.equal((taskEvents().at(-1) as { tasks: unknown[] } | undefined)?.tasks.length, 1);

  // A subagent's own Stop hook with fullyIdle: true must not clear the parent's holding state.
  await session.prompt("bg-subagent-stop");
  await until(() => ended(events).length === 2);
  assert.equal(session.background().length, 1);

  // Later, while idle (no new prompt), the parent's reactive turn finishes and runs Stop with fullyIdle: true.
  invokeStopHook(stateDir, session.id(), true);
  await until(() => session.background().length === 0);
  assert.deepEqual(session.background(), []);
  assert.deepEqual((taskEvents().at(-1) as { tasks: unknown[] }).tasks, []);

  // Disposing removes the per-process state directory.
  await session.dispose();
  assert.equal(existsSync(stateDir), false);
});

test("Antigravity handover and crash recovery preserve background holding state and clear via watcher when fullyIdle turns true", async () => {
  // 1. Handover (with snapshot)
  const { options, events, driver, dump } = setup();
  const s1 = await driver.open(options, (e) => events.push(e));
  const stateDir: string = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!).stateDir;
  await s1.prompt("bg-hold");
  await until(() => ended(events).length === 1);
  assert.equal(s1.background().length, 1);

  await driver.freeze();
  const snap = s1.snapshot();
  driver.detach();
  await allLeft();
  assert.equal(existsSync(stateDir), true, "handover keeps stateDir for the live process");

  const driver2 = new AgyDriver({ data });
  drivers.push(driver2);
  const events2: RuntimeEvent[] = [];
  const s2 = await driver2.adopt(options, snap, (e) => events2.push(e));
  assert.equal(s2.background().length, 1, "adopted session preserves holding state across handover");
  invokeStopHook(stateDir, s2.id(), true);
  await until(() => s2.background().length === 0);
  assert.deepEqual(s2.background(), []);
  await s2.dispose();
  assert.equal(existsSync(stateDir), false);

  // 2. Crash recovery (no snapshot)
  const c = setup();
  const c1 = await c.driver.open(c.options, (e) => c.events.push(e));
  const cStateDir: string = JSON.parse(readFileSync(c.dump, "utf8").trim().split("\n")[0]!).stateDir;
  await c1.prompt("bg-hold");
  await until(() => ended(c.events).length === 1);
  assert.equal(c1.background().length, 1);

  c.driver.detach();
  await allLeft();
  const cDriver2 = new AgyDriver({ data });
  drivers.push(cDriver2);
  const c2 = await cDriver2.adopt(c.options, null, () => {});
  assert.equal(c2.background().length, 1, "crash recovery discovers stateDir and restores holding state");
  invokeStopHook(cStateDir, c2.id(), true);
  await until(() => c2.background().length === 0);
  await c2.dispose();
  assert.equal(existsSync(cStateDir), false);
});

test("Antigravity dispose waits for in-flight stateDir removal triggered by exited()", async () => {
  const { options, events, driver, dump } = setup();
  const s = await driver.open(options, (e) => events.push(e));
  const stateDir: string = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!).stateDir;
  await s.prompt("bg-hold");
  await until(() => ended(events).length === 1);
  // Populate stateDir with many entries so the async rm() started by exited() during super.dispose()
  // is still in flight when dispose() reaches #removeStateDir().
  for (let i = 0; i < 200; i++) writeFileSync(join(stateDir, `pad-${i}.tmp`), "x");
  await s.dispose();
  assert.equal(existsSync(stateDir), false, "dispose must await stateDir removal started by exited()");
});

test("Antigravity textOnly session isolates cwd, drops approvals, cancels permissions, skips transcript, and cleans up files on dispose", async () => {
  const { options, events, driver, dump } = setup();
  const s = await driver.open({ ...options, mcpUrl: "", mcpToken: "", textOnly: true }, (e) => events.push(e));
  const started = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!);
  assert.deepEqual(started.args, ["acp", "--gemini-dir", geminiDir(options.profile.home), "--disable-telemetry"]);
  assert.notEqual(started.cwd, options.cwd);
  assert.equal(existsSync(started.cwd), true);
  const opened = rpc(dump).find((m) => m.method === "session/new").params;
  assert.deepEqual(opened.mcpServers, []);
  assert.equal(realpathSync(opened.cwd), realpathSync(started.cwd));
  await s.prompt("ask-permission");
  await until(() => ended(events).length === 1);
  const permReply = rpc(dump).find((m) => m.id === "perm-1");
  assert.deepEqual(permReply?.result, { outcome: { outcome: "cancelled" } });
  const id = s.id();
  const transcriptFile = join(agyHome(options.profile.home), "sessions", `${id}.jsonl`);
  assert.equal(existsSync(transcriptFile), false);
  const cli = join(geminiDir(options.profile.home), "antigravity-cli");
  const dbFile = join(cli, "conversations", `${id}.db`);
  const annFile = join(cli, "annotations", `${id}.pbtxt`);
  const brainDir = join(cli, "brain", id);
  mkdirSync(join(cli, "annotations"), { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  writeFileSync(annFile, "annotation");
  writeFileSync(join(brainDir, "note.md"), "note");
  assert.equal(existsSync(dbFile), true);
  await s.dispose();
  assert.equal(existsSync(started.cwd), false);
  assert.equal(existsSync(dbFile), false);
  assert.equal(existsSync(annFile), false);
  assert.equal(existsSync(brainDir), false);
});

test("Antigravity open() throws ModelUnsupportedError (not AgyNoCatalog) when non-empty availableModels omits the requested model or session/set_model returns Unknown model ID", async () => {
  // 1. Non-empty availableModels omits claude-opus-5-5 -> immediate ModelUnsupportedError without sending session/set_model
  const { options, events, driver, dump } = setup();
  let missingErr: unknown = null;
  await driver.open({ ...options, model: "claude-opus-5-5" }, (e) => events.push(e)).then(
    () => assert.fail("expected ModelUnsupportedError"),
    (e) => (missingErr = e),
  );
  assert.ok(missingErr instanceof ModelUnsupportedError, String(missingErr));
  assert.ok(!(missingErr instanceof AgyNoCatalog));
  assert.equal((missingErr as ModelUnsupportedError).profileId, options.profile.id);
  assert.match((missingErr as Error).message, /Unknown model ID: claude-opus-5-5/);
  assert.equal(rpc(dump).filter((m) => m.method === "session/set_model").length, 0, "no doomed session/set_model RPC when catalog already omits the model");
  assert.equal(isNonSessionOpenError(missingErr), true, "resume must not fall back to a fresh open on the same profile");

  // 2. Model is listed in availableModels, but session/set_model rejects it with Unknown model ID -> ModelUnsupportedError
  const rejected = setup({ FAKE_AGY_REJECT_SET_MODEL: "gemini-3.1-pro" });
  let setErr: unknown = null;
  await rejected.driver.open({ ...rejected.options, model: "gemini-3.1-pro" }, (e) => rejected.events.push(e)).then(
    () => assert.fail("expected ModelUnsupportedError"),
    (e) => (setErr = e),
  );
  assert.ok(setErr instanceof ModelUnsupportedError, String(setErr));
  assert.equal((setErr as ModelUnsupportedError).profileId, rejected.options.profile.id);
  assert.match((setErr as Error).message, /Unknown model ID: gemini-3\.1-pro/);
  assert.equal(rpc(rejected.dump).filter((m) => m.method === "session/set_model").length, 1);
  assert.equal(isNonSessionOpenError(setErr), true);
});

test("Antigravity subscription empty catalog surfaces invalid_grant or verification refusal at once without 7s connection-failed retries", async () => {
  const mkSub = (env: Record<string, string>) => {
    const built = setup(env);
    const home = built.options.profile.home;
    mkdirSync(join(geminiDir(home), "antigravity-cli"), { recursive: true });
    writeFileSync(
      agyToken(home),
      JSON.stringify({ token: { access_token: "ya29.revoked", token_type: "Bearer", refresh_token: "1//revoked" }, auth_method: "consumer", id_token_email: "user@example.test" }),
    );
    const subProfile = { ...built.options.profile, access: { kind: "subscription" as const } };
    return { ...built, options: { ...built.options, profile: subProfile } };
  };

  // 1. Revoked OAuth token (`invalid_grant`): fails immediately as auth, never retries AGY_CATALOG_RETRY_MS. What its
  // `agy -p /usage` left running (its updater) ends with it, the probe ended as a group (FB-152).
  const childFifo = join(data, "probe-child.fifo");
  spawnSync("mkfifo", [childFifo]);
  const childGone = fifoClosed(childFifo);
  const revoked = mkSub({
    FAKE_AGY_OFFLINE: "100",
    FAKE_AGY_CHILD: childFifo,
    FAKE_AGY_USAGE_ERROR: 'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": oauth2: "invalid_grant" "Bad Request"',
  });
  const time1 = testClock();
  const driver1 = new AgyDriver({ data, clock: time1.clock });
  drivers.push(driver1);
  let err1: unknown = null;
  await driver1.open({ ...revoked.options, model: "gemini-3.1-pro" }, (e) => revoked.events.push(e)).then(
    () => assert.fail("expected auth failure"),
    (e) => (err1 = e),
  );
  assert.ok(!(err1 instanceof AgyNoCatalog), `revoked token must not surface as AgyNoCatalog: ${String(err1)}`);
  assert.equal(time1.asked(), 0, "must not wait on AGY_CATALOG_RETRY_MS once /usage proves invalid_grant");
  assert.equal(readFileSync(revoked.dump + ".offline", "utf8"), "1", "single acp attempt before immediate auth failure");
  assert.equal(classifyFailure((err1 as Error).message), "auth");
  assert.equal(failureOf((err1 as Error).message), "auth");
  assert.equal(isNonSessionOpenError(err1), true);
  const usageLine = readFileSync(revoked.dump, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((l) => Array.isArray(l.args) && l.args.includes("/usage"));
  assert.equal(usageLine?.home, agyHome(revoked.options.profile.home));
  assert.equal(usageLine?.userProfile, agyHome(revoked.options.profile.home));
  assert.equal(usageLine?.updates, "true");
  await childGone;

  // 2. Account verification gate (`Verify your account`): fails immediately with verification link, no retries.
  const verifyUrl = "https://accounts.google.com/v3/signin/continue?plt=test-token";
  const blocked = mkSub({
    FAKE_AGY_OFFLINE: "100",
    FAKE_AGY_USAGE_ERROR: `Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue: ${verifyUrl}`,
  });
  const time2 = testClock();
  const driver2 = new AgyDriver({ data, clock: time2.clock });
  drivers.push(driver2);
  let err2: unknown = null;
  await driver2.open({ ...blocked.options, model: "gemini-3.1-pro" }, (e) => blocked.events.push(e)).then(
    () => assert.fail("expected verification failure"),
    (e) => (err2 = e),
  );
  assert.ok(!(err2 instanceof AgyNoCatalog), `verification block must not surface as AgyNoCatalog: ${String(err2)}`);
  assert.equal(time2.asked(), 0, "must not retry AGY_CATALOG_RETRY_MS on verification gate");
  assert.match((err2 as Error).message, /Verify your account/);
  assert.ok((err2 as Error).message.includes(verifyUrl));
});

test("Accounts maps Antigravity signedOut quota and AgyNoCatalog auth/blocked probes to login or blocked instead of failed connection error", async () => {
  const dir = join(data, "agy-accounts-revoked");
  const home = join(dir, "homes", "ag-sub");
  mkdirSync(join(geminiDir(home), "antigravity-cli"), { recursive: true });
  writeFileSync(
    agyToken(home),
    JSON.stringify({ token: { access_token: "ya29.tok", token_type: "Bearer", refresh_token: "1//ref" }, auth_method: "consumer", id_token_email: "user@example.test" }),
  );
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ profiles: [{ id: "ag-sub", name: "user@example.test", runtime: "agy", home: "homes/ag-sub", access: { kind: "subscription" } }], connects: [] }),
  );
  const config = new ConfigFile(dir);
  const store = Store.open(":memory:", null);
  let catalogCalls = 0;
  let catalogMode: "ok" | "no-catalog" | "verify" = "ok";
  let gated: (() => Promise<never>) | null = null;
  let quotaResult: any = { state: "ok", windows: [{ label: "5 小时 · Gemini", usedPercent: 10, resetsAt: null }], detail: null, checkedAt: 0 };
  const lost: string[] = [];
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    check: async () => ({ state: "ok", detail: "Signed in", models: null, checkedAt: 0 }),
    quota: async () => quotaResult,
    resetQuota: null,
    discover: async () => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: "" }) as any,
    agy: () => ({
      catalog: async () => {
        catalogCalls++;
        if (gated !== null) return gated();
        if (catalogMode === "ok") return { models: ["gemini-4-neon"], efforts: { "gemini-4-neon": ["low", "high"] }, defaults: { "gemini-4-neon": "high" } };
        if (catalogMode === "verify") throw new Error("Eligibility check failed: Verify your account to continue: https://accounts.google.com/v3/signin/continue?plt=xyz");
        throw new AgyNoCatalog();
      },
      models: async () => ["gemini-4-neon"],
    }),
    loginLost: (l) => lost.push(l.id),
  });
  accounts.start();
  try {
    // Initial check succeeds and caches models; let its background initial quota read settle before simulating revocation.
    const first = await accounts.check("ag-sub", "en");
    assert.equal(first.state, "ok");
    assert.deepEqual(first.models, ["gemini-4-neon"]);
    await settle();
    const callsAfterFirst = catalogCalls;

    // 1. Quota probe reports signedOut: transitions check directly to `login` without calling agy.catalog and without clobbering to `failed`.
    catalogMode = "no-catalog";
    quotaResult = { state: "unavailable", windows: [], detail: tr("zh", "station.quota.signInExpired"), checkedAt: 0, signedOut: true };
    await accounts.refreshQuota("ag-sub");
    const afterQuota = accounts.health("ag-sub");
    assert.equal(afterQuota.check?.state, "login");
    assert.deepEqual(afterQuota.check?.models, ["gemini-4-neon"], "preserves known models");
    assert.equal(catalogCalls, callsAfterFirst, "signedOut agy quota does not spawn agy acp catalog retries");
    assert.deepEqual(lost, ["ag-sub"]);

    // 2. Manual re-check (`check`) hitting AgyNoCatalog confirms signedOut via quotaFn -> stays `login` (not `failed: connection failed`).
    const rechecked = await accounts.check("ag-sub", "en");
    assert.equal(rechecked.state, "login");
    assert.equal(rechecked.detail, tr("en", "station.profile.signedOut"));
    assert.deepEqual(rechecked.models, ["gemini-4-neon"]);

    // 3. AgyNoCatalog with blocked verification quota -> persists blocked quota with verification link.
    const verifyUrl = "https://accounts.google.com/v3/signin/continue?plt=abc";
    quotaResult = { state: "blocked", windows: [], detail: tr("en", "station.quota.agyVerifyAt", { url: verifyUrl }), checkedAt: 0 };
    const blockedCheck = await accounts.check("ag-sub", "en");
    assert.equal(accounts.health("ag-sub").quota?.state, "blocked");
    assert.ok(accounts.health("ag-sub").quota?.detail?.includes(verifyUrl));
    assert.ok(blockedCheck.detail.includes(verifyUrl));
    assert.doesNotMatch(blockedCheck.detail, /connection failed/);

    // 4. Direct verification error from driver -> persists blocked quota with verification link.
    catalogMode = "verify";
    quotaResult = { state: "ok", windows: [], detail: null, checkedAt: 0 };
    const directVerify = await accounts.check("ag-sub", "en");
    assert.equal(accounts.health("ag-sub").quota?.state, "blocked");
    assert.ok(accounts.health("ag-sub").quota?.detail?.includes("https://accounts.google.com/v3/signin/continue?plt=xyz"));
    assert.ok(directVerify.detail.includes("https://accounts.google.com/v3/signin/continue?plt=xyz"));

    // 5. AgyNoCatalog with transient/network quota failure stays `failed` with agyFailed.
    catalogMode = "no-catalog";
    quotaResult = { state: "unavailable", windows: [], detail: "unreachable", checkedAt: 0, unanswered: true };
    const netFailed = await accounts.check("ag-sub", "en");
    assert.equal(netFailed.state, "failed");
    assert.match(netFailed.detail, /connection failed/);

    // 6. A check answering after a newer one was kept is older news (`checkStale`): the verification block it read is
    //    not kept over the newer check's allowance either.
    catalogMode = "ok";
    quotaResult = { state: "ok", windows: [{ label: "5 小时 · Gemini", usedPercent: 20, resetsAt: null }], detail: null, checkedAt: 0 };
    await accounts.refreshQuota("ag-sub");
    assert.equal(accounts.health("ag-sub").quota?.state, "ok");
    let reached!: () => void;
    const atCatalog = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    gated = async () => {
      reached();
      await gate;
      throw new Error("Eligibility check failed: Verify your account to continue: https://accounts.google.com/v3/signin/continue?plt=old");
    };
    const older = accounts.check("ag-sub", "en");
    await atCatalog;
    gated = null;
    const newer = await accounts.check("ag-sub", "en");
    assert.equal(newer.state, "ok");
    release();
    await older;
    assert.equal(accounts.health("ag-sub").check?.state, "ok", "the newer check stands");
    assert.equal(accounts.health("ag-sub").quota?.state, "ok", "a stale check's verification block is not kept");
  } finally {
    await accounts.close();
    store.close();
  }
});
});

test("agyIsConsumerToken, agyHasCustomUpstreamEnv, agyVersionSupportsProxy, and AgyDriver upstreamProxy launch scoping", async () => {
  assert.equal(agyIsConsumerToken(JSON.stringify({ auth_method: "consumer", token: { access_token: "ya29.ok" } })), true);
  assert.equal(agyIsConsumerToken(JSON.stringify({ auth_method: "oauth", token: { access_token: "ya29.ok" } })), true);
  assert.equal(agyIsConsumerToken(JSON.stringify({ auth_method: "consumer", project_id: "gcp-proj", token: { access_token: "ya29.ok" } })), false);
  assert.equal(agyIsConsumerToken(JSON.stringify({ auth_method: "gcp", token: { access_token: "ya29.ok" } })), false);
  assert.equal(agyIsConsumerToken(JSON.stringify({ auth_method: "consumer", token: {} })), false);

  assert.equal(agyHasCustomUpstreamEnv({ PATH: "/usr/bin" }), false);
  assert.equal(agyHasCustomUpstreamEnv({ CLOUD_CODE_URL: "https://custom.example" }), true);
  assert.equal(agyHasCustomUpstreamEnv({ AGY_LLM_GATEWAY_PROXY_URL: "http://127.0.0.1:8080" }), true);
  assert.equal(agyHasCustomUpstreamEnv({ https_proxy: "http://127.0.0.1:8080" }), true);
  assert.equal(agyHasCustomUpstreamEnv({ HTTP_PROXY: "http://127.0.0.1:8080" }), true);
  assert.equal(agyHasCustomUpstreamEnv({ ALL_PROXY: "socks5://127.0.0.1:1080" }), true);
  assert.equal(agyHasCustomUpstreamEnv({ CLOUD_CODE_URL: "   " }), false);

  assert.equal(agyVersionSupportsProxy("1.5.20\n"), true);
  assert.equal(agyVersionSupportsProxy("1.5.25"), true);
  assert.equal(agyVersionSupportsProxy("1.6.0"), true);
  assert.equal(agyVersionSupportsProxy("agy v1.6.0\n"), true);
  assert.equal(agyVersionSupportsProxy("1.5.20-rc.1"), false);
  assert.equal(agyVersionSupportsProxy("1.5.25+dirty"), false);
  assert.equal(agyVersionSupportsProxy("1.6.0-rc.1"), false);
  assert.equal(agyVersionSupportsProxy("1.5.21"), false);
  assert.equal(agyVersionSupportsProxy("1.5.19"), false);
  assert.equal(agyVersionSupportsProxy("1.6.1"), false);
  assert.equal(agyVersionSupportsProxy("1.7.0"), false);

  const makeSub = (tokenObj: Record<string, unknown>, extraEnv: Record<string, string> = {}, agyFastReset?: boolean) => {
    const id = ++n;
    const dump = join(data, `dump-proxy-${id}`);
    const home = join(data, `home-proxy-${id}`);
    mkdirSync(dirname(agyToken(home)), { recursive: true });
    writeFileSync(agyToken(home), JSON.stringify(tokenObj));
    const options: OpenOptions = {
      key: `agy-proxy-${id}`,
      profile: {
        id: "sub",
        runtime: "agy",
        home,
        access: { kind: "subscription" },
        ...(agyFastReset !== undefined ? { agyFastReset } : {}),
        env: { PATH: fake, FAKE_DUMP: dump, ...extraEnv },
      },
      cwd: data,
      instructions: "Use chat_post.",
      mcpToken: "test-token",
      mcpUrl: "http://127.0.0.1:12345/mcp",
      route: "test",
    };
    return { options, dump };
  };

  // Use the real compiled `stillfail-station-pion` binary when present (release/STILLFAIL_STATION_PION), or a minimal
  // executable wrapper stub on test shards that do not build `station-pion` (the real binary's proxy protocol, drain,
  // and SIGKILL semantics are tested directly in `pion/station-host/host_connects/tests` and `tests/lifecycle.mjs`).
  let testProxyBin = stationPionBinary();
  if (!testProxyBin && process.platform !== "win32") {
    const stub = join(data, "fake-stillfail-station-pion");
    writeFileSync(
      stub,
      [
        "#!/bin/sh",
        'if [ "$1" != "agy-upstream-proxy" ] || [ "$2" != "--verified" ] || [ "$3" != "--" ]; then exit 99; fi',
        "shift 3",
        "export AGY_LLM_GATEWAY_PROXY_URL=http://p:0123456789abcdef0123456789abcdef0123456789abcdef@127.0.0.1:1",
        'exec "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    testProxyBin = stub;
  }

  // 0. Without a live, owner-only 0o600 `<data>/run/mcp.sock`, AgyDriver MUST NOT enable the proxy (never hand
  //    the station MCP bearer to an HTTP URL on a proxied launch).
  const noSockDriver = new AgyDriver({ data, upstreamProxy: true, proxyBinary: testProxyBin });
  drivers.push(noSockDriver);
  assert.equal(await isUnixSocketListening(mcpSocket(data)), false);
  const noSockSub = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, { NODE_DEBUG: "http" }, true);
  const sNoSock = await noSockDriver.open(noSockSub.options, () => {});
  const startNoSock = JSON.parse(readFileSync(noSockSub.dump, "utf8").trim().split("\n")[0]!);
  assert.equal(startNoSock.agyProxyUrl, null, "proxy must stay off when <data>/run/mcp.sock is not listening");
  assert.equal(startNoSock.nodeDebug, "http", "diagnostic env preserved when proxy is inactive");
  const openNoSock = readFileSync(`${noSockSub.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/new");
  assert.equal(openNoSock?.params?.mcpServers?.[0]?.url, `${noSockSub.options.mcpUrl}/core`);
  await sNoSock.dispose();

  if (process.platform !== "win32") {
    // Non-0o600 socket and stale (closed) socket must both be rejected by isUnixSocketListening.
    const badSockDir = mkdtempSync("/tmp/agy-bad-");
    const badSockPath = mcpSocket(badSockDir);
    mkdirSync(dirname(badSockPath), { recursive: true });
    const tmpSrv = createServer();
    try {
      await new Promise<void>((res, rej) => { tmpSrv.once("error", rej); tmpSrv.listen(badSockPath, () => res()); });
      chmodSync(badSockPath, 0o644);
      assert.equal(await isUnixSocketListening(badSockPath), false, "group/world-readable socket must be rejected");
      chmodSync(badSockPath, 0o600);
      assert.equal(await isUnixSocketListening(badSockPath), true, "live 0o600 socket accepted");
      await new Promise<void>((res) => tmpSrv.close(() => res()));
      assert.equal(await isUnixSocketListening(badSockPath), false, "closed/removed socket rejected");
    } finally {
      tmpSrv.close();
      rmSync(badSockDir, { recursive: true, force: true });
    }
  }

  // Start the station's own `<data>/run/mcp.sock` beside the TCP door so proxy-enabled launches route MCP over unix://.
  const door = await openAgentsDoor(
    { port: 0 },
    new McpEndpoint(() => "s1", []),
    () => ({ status: 404, body: undefined }),
    () => null,
    () => [],
    () => ({ status: 404, body: undefined }),
    mcpSocket(data),
  );
  try {
    // 0a. Missing `stillfail-station-pion` binary (`proxyBinary: null`) fails open cleanly even when `agyFastReset: true`.
    const noBinDriver = new AgyDriver({ data, upstreamProxy: true, proxyBinary: null });
    drivers.push(noBinDriver);
    const noBinSub = makeSub(
      { auth_method: "consumer", token: { access_token: "ya29.consumer" } },
      { NODE_DEBUG: "http" },
      true,
    );
    const sNoBin = await noBinDriver.open(noBinSub.options, () => {});
    const startNoBin = JSON.parse(readFileSync(noBinSub.dump, "utf8").trim().split("\n")[0]!);
    assert.equal(startNoBin.agyProxyUrl, null, "missing stillfail-station-pion binary must fail open to direct agy");
    assert.equal(startNoBin.nodeDebug, "http", "diagnostic env preserved when binary is absent");
    assert.equal(existsSync(`${noBinSub.dump}.version`), false, "agy --version must NOT be probed when binary is absent");
    const openNoBin = readFileSync(`${noBinSub.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/new");
    assert.equal(openNoBin?.params?.mcpServers?.[0]?.url, `${noBinSub.options.mcpUrl}/core`, "fail-open keeps HTTP MCP URL");
    await sNoBin.dispose();

    const proxyDriver = new AgyDriver({ data, upstreamProxy: true, proxyBinary: testProxyBin });
    drivers.push(proxyDriver);

    // 0b. Off by default (`agyFastReset` absent): even with live 0o600 mcp.sock, valid consumer token, and verified
    //     agy CLI, launch stays byte-identical to direct launch — no wrapper, no --version probe, no unix:// mcp.sock.
    const defaultOff = makeSub(
      { auth_method: "consumer", token: { access_token: "ya29.consumer" } },
      { NODE_DEBUG: "http" },
    );
    const sDefaultOff = await proxyDriver.open(defaultOff.options, () => {});
    const startDefaultOff = JSON.parse(readFileSync(defaultOff.dump, "utf8").trim().split("\n")[0]!);
    assert.equal(startDefaultOff.agyProxyUrl, null, "proxy must stay off by default when agyFastReset is unset");
    assert.equal(startDefaultOff.nodeDebug, "http", "diagnostic env untouched when agyFastReset is unset");
    assert.equal(existsSync(`${defaultOff.dump}.version`), false, "agy --version must NOT be probed when agyFastReset is unset");
    assert.equal(existsSync(join(data, "run", "agy-state", runnerId("agy", defaultOff.options.key))), false, "direct launch must not eagerly mkdir proxy stateDir");
    const openDefaultOff = readFileSync(`${defaultOff.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/new");
    assert.equal(openDefaultOff?.params?.mcpServers?.[0]?.url, `${defaultOff.options.mcpUrl}/core`, "default off keeps HTTP MCP URL");
    await sDefaultOff.dispose();

    // 1. Turned on (`agyFastReset: true`): consumer subscription wraps with `stillfail-station-pion agy-upstream-proxy`,
    //    probes --version ONCE per launch (--verified), passes per-process authenticated AGY_LLM_GATEWAY_PROXY_URL only
    //    in child env (never HTTPS_PROXY, CLOUD_CODE_URL, AGY_CA_CERT, or argv), routes stillfail MCP over the station's
    //    `unix://<data>/run/mcp.sock` for both `session/new` and `session/load`, and scrubs Node diagnostic env vars
    //    while keeping NODE_EXTRA_CA_CERTS.
    const sub = makeSub(
      { auth_method: "consumer", token: { access_token: "ya29.consumer" } },
      { NODE_DEBUG: "http,child_process", NODE_OPTIONS: "--inspect", NODE_EXTRA_CA_CERTS: "/tmp/custom-ca.pem" },
      true,
    );
    const s1 = await proxyDriver.open(sub.options, () => {});
    const start1 = JSON.parse(readFileSync(sub.dump, "utf8").trim().split("\n")[0]!);
    assert.ok(!start1.args.includes("--cloud_code_endpoint"), "proxy URL must not be in argv");
    assert.ok(start1.args.includes("--log-file") && start1.args[start1.args.indexOf("--log-file") + 1] === agyLogFile(start1.stateDir), "proxied subscription launch preserves --log-file");
    assert.equal(start1.nodeDebug, null, "NODE_DEBUG must be scrubbed from wrapper launch env");
    assert.equal(start1.nodeOptions, null, "NODE_OPTIONS must be scrubbed from wrapper launch env");
    assert.equal(start1.nodeExtraCaCerts, "/tmp/custom-ca.pem", "NODE_EXTRA_CA_CERTS must be preserved");
    assert.equal(start1.cloudCodeUrl, null, "CLOUD_CODE_URL must never be overridden");
    assert.equal(start1.agyCaCert, null, "AGY_CA_CERT must never be set");
    assert.equal(start1.httpsProxy, null, "HTTPS_PROXY must stay unset so child tools are unaffected");
    if (process.platform !== "win32") {
      assert.ok(testProxyBin && existsSync(testProxyBin));
      assert.equal(existsSync(join(data, "run", "agy-state", runnerId("agy", sub.options.key))), true, "proxied launch creates stateDir before starting wrapper");
      const expectedUnixUrl = mcpUnixUrl(data);
      assert.match(start1.agyProxyUrl ?? "", /^http:\/\/p:[0-9a-f]{48}@127\.0\.0\.1:\d+$/);
      assert.equal(readFileSync(`${sub.dump}.version`, "utf8").trim().split("\n").length, 1, "agy --version must be probed once per launch");
      const rpcs = readFileSync(`${sub.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const openRpc = rpcs.find((r) => r.method === "session/new");
      assert.equal(openRpc?.params?.mcpServers?.[0]?.url, expectedUnixUrl, "session/new must route station MCP over unix://<data>/run/mcp.sock");
      assert.deepEqual(openRpc?.params?.mcpServers?.[0]?.headers?.[1], { name: MCP_SCOPE_HEADER, value: "core" }, "stillfail names its scope over unix://");
      assert.equal(statSync(mcpSocket(data)).mode & 0o777, 0o600);
      assert.equal(s1.toolsUrl, sub.options.mcpUrl, "toolsUrl continues tracking the station HTTP MCP URL");
      const sid1 = s1.id();
      await s1.dispose();

      // 1b. Handover (`freeze` + `detach` + `adopt`) preserves proxied flag in snapshot and keeps station mcp.sock alive.
      const subHand = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, {}, true);
      const handDriver = new AgyDriver({ data, upstreamProxy: true, proxyBinary: testProxyBin });
      drivers.push(handDriver);
      const sHand = await handDriver.open(subHand.options, () => {});
      await handDriver.freeze();
      const snap = sHand.snapshot();
      assert.equal((snap as any).proxied, true, "snapshot records proxied launch across handover");
      handDriver.detach();
      await allLeft();
      assert.equal(existsSync(mcpSocket(data)), true, "station mcp.sock stays alive across handover");
      const adoptDriver = new AgyDriver({ data, upstreamProxy: true, proxyBinary: testProxyBin });
      drivers.push(adoptDriver);
      const sAdopted = await adoptDriver.adopt(subHand.options, snap, () => {});
      await sAdopted.dispose();
      await sHand.dispose();

      // 1c. Abrupt proxy death (`SIGKILL` on the wrapper pid): session closes immediately instead of hanging, and
      //     reopen via `session/load` also uses `unix://<data>/run/mcp.sock` (never HTTP).
      const subKill = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, {}, true);
      const killEvents: RuntimeEvent[] = [];
      const sKill = await proxyDriver.open(subKill.options, (e) => killEvents.push(e));
      const runnerPid: number = (sKill as any).proc.info.pid;
      assert.ok(typeof runnerPid === "number" && runnerPid > 0);
      process.kill(runnerPid, "SIGKILL");
      await until(() => closed(killEvents));
      const reopened = await proxyDriver.open({ ...subKill.options, resume: sKill.id() }, () => {});
      assert.equal(reopened.id(), sKill.id());
      const loadRpc = readFileSync(`${subKill.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/load");
      assert.equal(loadRpc?.params?.mcpServers?.[0]?.url, expectedUnixUrl, "session/load must also route station MCP over unix://<data>/run/mcp.sock");
      await reopened.dispose();

      // Reopening s1 via session/load also gets unix://<data>/run/mcp.sock.
      const s1Load = await proxyDriver.open({ ...sub.options, resume: sid1 }, () => {});
      const loadRpc1 = readFileSync(`${sub.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/load");
      assert.equal(loadRpc1?.params?.mcpServers?.[0]?.url, expectedUnixUrl);
      await s1Load.dispose();

      // 1d. Toggled back off (`agyFastReset: false`): returns to direct launch with no wrapper, no --version probe,
      //     and HTTP MCP URL.
      const toggledOff = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, { NODE_DEBUG: "http" }, false);
      const sToggledOff = await proxyDriver.open(toggledOff.options, () => {});
      const startToggledOff = JSON.parse(readFileSync(toggledOff.dump, "utf8").trim().split("\n")[0]!);
      assert.equal(startToggledOff.agyProxyUrl, null, "toggled off agyFastReset=false must disable proxy");
      assert.equal(startToggledOff.nodeDebug, "http", "diagnostic env preserved when agyFastReset is toggled off");
      assert.equal(existsSync(`${toggledOff.dump}.version`), false, "agy --version must NOT be probed when agyFastReset is false");
      const openToggledOff = readFileSync(`${toggledOff.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/new");
      assert.equal(openToggledOff?.params?.mcpServers?.[0]?.url, `${toggledOff.options.mcpUrl}/core`, "toggled off restores HTTP MCP URL");
      await sToggledOff.dispose();
    } else {
      assert.equal(start1.agyProxyUrl, null, "Windows falls back directly to agy");
      await s1.dispose();
    }

    // 2. Unverified / prerelease agy CLI versions fail open without wrapping and keep diagnostic env untouched.
    for (const ver of ["1.5.19", "1.5.20-rc.1", "1.5.21", "1.6.0-rc.1", "1.6.1", "fail"]) {
      const unver = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, { FAKE_AGY_CLI_VERSION: ver, NODE_DEBUG: "http" }, true);
      const su = await proxyDriver.open(unver.options, () => {});
      const startU = JSON.parse(readFileSync(unver.dump, "utf8").trim().split("\n")[0]!);
      assert.equal(startU.agyProxyUrl, null, `unverified agy version ${ver} must skip proxy`);
      assert.equal(startU.nodeDebug, "http", `diagnostic env must stay intact when proxy is inactive (${ver})`);
      const openU = readFileSync(`${unver.dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/new");
      assert.equal(openU?.params?.mcpServers?.[0]?.url, `${unver.options.mcpUrl}/core`, "direct agy uses station HTTP MCP URL");
      await su.dispose();
    }

    // 3. Enterprise / GCP project subscription skips wrapper and leaves AGY_LLM_GATEWAY_PROXY_URL unset.
    const gcp = makeSub({ auth_method: "gcp", project_id: "corp-1", token: { access_token: "ya29.gcp" } }, {}, true);
    const s2 = await proxyDriver.open(gcp.options, () => {});
    const start2 = JSON.parse(readFileSync(gcp.dump, "utf8").trim().split("\n")[0]!);
    assert.equal(start2.agyProxyUrl, null);
    await s2.dispose();

    // 4. Explicit CLOUD_CODE_URL, HTTPS_PROXY, HTTP_PROXY, or AGY_LLM_GATEWAY_PROXY_URL in effective env skips wrapper.
    const custom = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, { HTTPS_PROXY: "http://127.0.0.1:8888" }, true);
    const s3 = await proxyDriver.open(custom.options, () => {});
    const start3 = JSON.parse(readFileSync(custom.dump, "utf8").trim().split("\n")[0]!);
    assert.equal(start3.agyProxyUrl, null);
    assert.equal(start3.httpsProxy, "http://127.0.0.1:8888");
    await s3.dispose();

    const customGw = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, { AGY_LLM_GATEWAY_PROXY_URL: "http://127.0.0.1:8889" }, true);
    const s3b = await proxyDriver.open(customGw.options, () => {});
    const start3b = JSON.parse(readFileSync(customGw.dump, "utf8").trim().split("\n")[0]!);
    assert.equal(start3b.agyProxyUrl, "http://127.0.0.1:8889");
    await s3b.dispose();

    readAgentEnvFrom(() => ({ agentEnv: { CLOUD_CODE_URL: "https://agent-env.example" } }));
    try {
      const viaAgentEnv = makeSub({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }, {}, true);
      const s4 = await proxyDriver.open(viaAgentEnv.options, () => {});
      const start4 = JSON.parse(readFileSync(viaAgentEnv.dump, "utf8").trim().split("\n")[0]!);
      assert.equal(start4.agyProxyUrl, null);
      assert.equal(start4.cloudCodeUrl, "https://agent-env.example");
      await s4.dispose();
    } finally {
      readAgentEnvFrom(() => null);
    }
  } finally {
    await door.close(0);
  }
});

test("direct AgySession ignores _proxy_reset.json while proxied AgySession re-arms up to ACP_PROXY_MAX_REARMS cap", async () => {
  const time = testClock();

  // 1. Direct (non-proxied, e.g. failed-open with agyFastReset: true) session MUST ignore _proxy_reset.json and stall out at AGY_STALL_MS.
  const directDriver = new AgyDriver({ data, clock: time.clock });
  drivers.push(directDriver);
  const directSetup = setup({}, { agyFastReset: true });
  const sDirect = await directDriver.open(directSetup.options, (e) => directSetup.events.push(e));
  const directStateDir: string = JSON.parse(readFileSync(directSetup.dump, "utf8").trim().split("\n")[0]!).stateDir;
  await sDirect.prompt("deaf");
  await until(() => directSetup.events.some((e) => e.type === "live" && e.event.kind === "delta"));
  await settle(5);
  await time.adjust(AGY_STALL_MS - 40_000);
  await settle(10);
  assert.equal(existsSync(directStateDir), false, "direct launch must not create stateDir eagerly");
  mkdirSync(directStateDir, { recursive: true });
  const directResetFile = join(directStateDir, "_proxy_reset.json");
  writeFileSync(`${directResetFile}.1.tmp`, JSON.stringify({ seq: 1, event: "reset", level: 1, at: Date.now() }));
  renameSync(`${directResetFile}.1.tmp`, directResetFile);
  await settle(20);
  assert.equal(sDirect.lastProxySeq, 0, "direct session must not advance lastProxySeq");
  assert.equal(sDirect.proxyRearms, 0, "direct session must not re-arm stall watchdog on _proxy_reset.json");
  await time.adjust(40_000);
  await until(() => closed(directSetup.events));
  const directOutcome = ended(directSetup.events)[0]?.outcome;
  assert.equal(directOutcome?.kind, "failed");
  if (directOutcome?.kind === "failed") assert.equal(directOutcome.stalled, true);

  if (!platform.hasUnixSockets) return;

  // 2. Proxied session re-arms AGY_STALL_MS on valid bounded _proxy_reset.json signals up to ACP_PROXY_MAX_REARMS.
  const door = await openAgentsDoor(
    { port: 0 },
    new McpEndpoint(() => "s1", []),
    () => ({ status: 404, body: undefined }),
    () => null,
    () => [],
    () => ({ status: 404, body: undefined }),
    mcpSocket(data),
  );
  try {
    let proxyBin = stationPionBinary();
    if (proxyBin === null) {
      const stubPath = join(data, `stillfail-station-pion-rearm-stub-${n}`);
      writeFileSync(
        stubPath,
        `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
exec "$@"
`,
      );
      chmodSync(stubPath, 0o755);
      proxyBin = stubPath;
    }
    const proxyDriver = new AgyDriver({ data, clock: time.clock, upstreamProxy: true, proxyBinary: proxyBin });
    drivers.push(proxyDriver);
    const id = ++n;
    const dump = join(data, `dump-proxied-rearm-${id}`);
    const home = join(data, `home-proxied-rearm-${id}`);
    const tokFile = agyToken(home);
    mkdirSync(dirname(tokFile), { recursive: true });
    writeFileSync(tokFile, JSON.stringify({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }));
    const events: RuntimeEvent[] = [];
    const options: OpenOptions = {
      key: `agy-proxied-rearm-${id}`,
      profile: {
        id: "ag-rearm",
        runtime: "agy",
        home,
        access: { kind: "subscription" },
        agyFastReset: true,
        env: { PATH: fake, FAKE_DUMP: dump },
      },
      cwd: data,
      instructions: "be helpful",
      mcpToken: "tok-rearm",
      mcpUrl: `http://127.0.0.1:${door.port}/mcp`,
      route: "chat",
    };
    const s = await proxyDriver.open(options, (e) => events.push(e));
    const startLine = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!);
    const stateDir: string = startLine.stateDir;
    assert.ok(existsSync(stateDir), "stateDir must be created before turn starts so watcher attaches");
    const openRpc = readFileSync(`${dump}.rpc`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.method === "session/new");
    assert.equal(openRpc?.params?.mcpServers?.[0]?.url, mcpUnixUrl(data), "proxied re-arm test must actually launch proxied over unix://");

    await s.prompt("deaf");
    await until(() => events.some((e) => e.type === "live" && e.event.kind === "delta"));
    await settle(5);

    const writeReset = (seq: number, event: "reset" | "retry", level: number) => {
      const file = join(stateDir, "_proxy_reset.json");
      const tmp = `${file}.${seq}.tmp`;
      writeFileSync(tmp, JSON.stringify({ seq, event, level, at: Date.now() }));
      renameSync(tmp, file);
    };

    // Symlink, FIFO (must not block open on POSIX), and >4 KiB files must be rejected.
    const targetOutside = join(data, `outside-reset-${n}.json`);
    writeFileSync(targetOutside, JSON.stringify({ seq: 99, event: "reset", level: 1, at: Date.now() }));
    symlinkSync(targetOutside, join(stateDir, "_proxy_reset.json"));
    assert.equal(await readBoundedRegularFile(join(stateDir, "_proxy_reset.json"), 4096), null, "symlink rejected");
    rmSync(join(stateDir, "_proxy_reset.json"), { force: true });
    const fifoPath = join(stateDir, "_proxy_reset.json");
    const mk = spawnSync("mkfifo", [fifoPath]);
    if (mk.status === 0) {
      assert.equal(await readBoundedRegularFile(fifoPath, 4096), null, "FIFO must return null without blocking");
      rmSync(fifoPath, { force: true });
    }
    writeFileSync(join(stateDir, "_proxy_reset.json"), `${JSON.stringify({ seq: 98, event: "reset", level: 1 })}${" ".repeat(4200)}`);
    assert.equal(await readBoundedRegularFile(join(stateDir, "_proxy_reset.json"), 4096), null, ">4 KiB file rejected");
    rmSync(join(stateDir, "_proxy_reset.json"), { force: true });
    assert.equal(s.lastProxySeq, 0);
    assert.equal(s.proxyRearms, 0);

    for (let i = 1; i <= ACP_PROXY_MAX_REARMS; i++) {
      await time.adjust(AGY_STALL_MS - 40_000);
      await settle(10);
      assert.equal(closed(events), false, `must stay alive before signal ${i}`);
      writeReset(i, i % 2 === 1 ? "reset" : "retry", i <= 2 ? 1 : 2);
      await until(() => s.proxyRearms === i);
      await settle(10);
    }

    // A 5th signal without genuine ACP output exceeds ACP_PROXY_MAX_REARMS and must NOT extend the deadline again.
    await time.adjust(AGY_STALL_MS - 40_000);
    await settle(10);
    const sawFifthWatch = new Promise<void>((resolve) => {
      const w = watch(stateDir, (_event, name) => {
        if (name === "_proxy_reset.json" || name === null) {
          w.close();
          resolve();
        }
      });
    });
    writeReset(ACP_PROXY_MAX_REARMS + 1, "reset", 2);
    await sawFifthWatch;
    await settle(10);
    assert.equal(s.proxyRearms, ACP_PROXY_MAX_REARMS);
    assert.equal(closed(events), false, "still before final 40s remainder");

    await time.adjust(40_000);
    await until(() => closed(events));
    const outcome = ended(events)[0]?.outcome;
    assert.equal(outcome?.kind, "failed");
    if (outcome?.kind === "failed") assert.equal(outcome.stalled, true);
  } finally {
    await door.close(0);
  }
});

test("proxied AgySession advances lastProxySeq without spending proxyRearms during passive background wait", async () => {
  if (!platform.hasUnixSockets) return;
  const time = testClock();
  const door = await openAgentsDoor(
    { port: 0 },
    new McpEndpoint(() => "s1", []),
    () => ({ status: 404, body: undefined }),
    () => null,
    () => [],
    () => ({ status: 404, body: undefined }),
    mcpSocket(data),
  );
  try {
    let proxyBin = stationPionBinary();
    if (proxyBin === null) {
      const stubPath = join(data, `stillfail-station-pion-passive-stub-${++n}`);
      writeFileSync(
        stubPath,
        `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
exec "$@"
`,
      );
      chmodSync(stubPath, 0o755);
      proxyBin = stubPath;
    }
    const proxyDriver = new AgyDriver({ data, clock: time.clock, upstreamProxy: true, proxyBinary: proxyBin });
    drivers.push(proxyDriver);
    const id = ++n;
    const dump = join(data, `dump-proxied-passive-${id}`);
    const home = join(data, `home-proxied-passive-${id}`);
    const tokFile = agyToken(home);
    mkdirSync(dirname(tokFile), { recursive: true });
    writeFileSync(tokFile, JSON.stringify({ auth_method: "consumer", token: { access_token: "ya29.consumer" } }));
    const events: RuntimeEvent[] = [];
    const options: OpenOptions = {
      key: `agy-proxied-passive-${id}`,
      profile: {
        id: "ag-passive",
        runtime: "agy",
        home,
        access: { kind: "subscription" },
        agyFastReset: true,
        env: { PATH: fake, FAKE_DUMP: dump },
      },
      cwd: data,
      instructions: "be helpful",
      mcpToken: "tok-passive",
      mcpUrl: `http://127.0.0.1:${door.port}/mcp`,
      route: "chat",
    };
    const s = await proxyDriver.open(options, (e) => events.push(e));
    const stateDir: string = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!).stateDir;

    await s.prompt("deaf-bg-text");
    await until(() => heardDelta(events, "Waiting for background workflow..."));
    await settle(5);

    const writeReset = (seq: number) => {
      const file = join(stateDir, "_proxy_reset.json");
      const tmp = `${file}.${seq}.tmp`;
      writeFileSync(tmp, JSON.stringify({ seq, event: "reset", level: 1, at: Date.now() }));
      renameSync(tmp, file);
    };

    // During passive wait, _proxy_reset.json advances lastProxySeq without spending proxyRearms.
    writeReset(1);
    await until(() => s.lastProxySeq === 1);
    writeReset(2);
    await until(() => s.lastProxySeq === 2);
    await settle(10);
    assert.equal(s.proxyRearms, 0, "passive wait must not spend proxyRearms");

    // Passive wait stays on the 15-minute ceiling (survives 8 minutes).
    await time.adjust(AGY_STALL_MS * 2);
    await settle(20);
    assert.equal(closed(events), false, "passive wait survives 8 minutes");

    // Once bg1 ends, the 4-minute watchdog re-arms with the full ACP_PROXY_MAX_REARMS budget intact.
    s.hostedProc().write(JSON.stringify({ jsonrpc: "2.0", method: "test/finish-bg" }));
    await until(() => events.some((e) => e.type === "live" && e.event.kind === "end" && e.event.id === "call:bg1"));
    await settle(5);

    for (let i = 1; i <= ACP_PROXY_MAX_REARMS; i++) {
      await time.adjust(AGY_STALL_MS - 40_000);
      await settle(10);
      assert.equal(closed(events), false, `must stay alive before post-passive signal ${i}`);
      writeReset(2 + i);
      await until(() => s.proxyRearms === i);
      await settle(10);
    }
    assert.equal(s.lastProxySeq, 2 + ACP_PROXY_MAX_REARMS, "lastProxySeq tracked all signals cleanly");
    assert.equal(s.proxyRearms, ACP_PROXY_MAX_REARMS, "full proxyRearms budget remained available after passive wait");

    await time.adjust(AGY_STALL_MS);
    await until(() => closed(events));
    const outcome = ended(events)[0]?.outcome;
    assert.equal(outcome?.kind, "failed");
    if (outcome?.kind === "failed") assert.equal(outcome.stalled, true);
  } finally {
    await door.close(0);
  }
});

describe("agy-lifecycle parallel 2", { concurrency: 4 }, () => {
test("agyRunnerIsProxied classifies proxied and direct runners", () => {
  assert.equal(agyRunnerIsProxied({ program: "/opt/stillfail-station-pion", args: ["agy-upstream-proxy", "--verified", "--", "agy"] }), true);
  assert.equal(agyRunnerIsProxied({ program: "node", args: ["/app/assets/agents/agy-upstream-proxy.mjs", "--", "agy"] }), true);
  assert.equal(agyRunnerIsProxied({ program: "node", args: ["C:\\stillfail\\agy-upstream-proxy.mjs", "--", "agy"] }), true);
  assert.equal(agyRunnerIsProxied({ program: "agy", args: ["acp", "--", "agy-upstream-proxy.mjs"] }), false);
  assert.equal(agyRunnerIsProxied({ program: "agy", args: ["acp"] }), false);
});

test("probeAgyProxyVersion validates version output and enforces soft SIGTERM and hard SIGKILL deadlines deterministically", async () => {
  type TimerEntry = { at: number; fn: () => void; cancelled: boolean };
  const makeClock = () => {
    let now = 0;
    const entries: TimerEntry[] = [];
    return {
      after(ms: number, fn: () => void) {
        const entry: TimerEntry = { at: now + ms, fn, cancelled: false };
        entries.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
      advance(ms: number) {
        now += ms;
        while (true) {
          let nextIdx = -1;
          for (let i = 0; i < entries.length; i++) {
            const e = entries[i]!;
            if (e.cancelled || e.at > now) continue;
            if (nextIdx < 0 || e.at < entries[nextIdx]!.at) nextIdx = i;
          }
          if (nextIdx < 0) break;
          const [fired] = entries.splice(nextIdx, 1);
          fired!.fn();
        }
      },
      pending() {
        return entries.filter((e) => !e.cancelled).length;
      },
    };
  };

  const makeChild = (pid: number) => {
    const emitter = new EventEmitter();
    const stdoutEmitter = new EventEmitter();
    const stderrEmitter = new EventEmitter();
    let stdoutDestroyed = false;
    let stderrDestroyed = false;
    const childKills: Array<NodeJS.Signals | number | undefined> = [];
    const child: AgyVersionProbeChild = {
      pid,
      stdout: {
        on: (ev, fn) => stdoutEmitter.on(ev, fn),
        destroy: () => {
          stdoutDestroyed = true;
        },
      },
      stderr: {
        on: (ev, fn) => stderrEmitter.on(ev, fn),
        destroy: () => {
          stderrDestroyed = true;
        },
      },
      on: (ev, fn) => emitter.on(ev, fn as (...args: unknown[]) => void),
      kill: (sig) => {
        childKills.push(sig);
        return true;
      },
    };
    return {
      child,
      emitter,
      stdoutEmitter,
      stderrEmitter,
      childKills,
      destroyed: () => stdoutDestroyed && stderrDestroyed,
    };
  };

  // (a) Verified version exiting 0 resolves true, cancels timers, sends no signals, and destroys stdio.
  {
    const clock = makeClock();
    const fake = makeChild(1001);
    const kills: Array<[number, NodeJS.Signals]> = [];
    const probe = probeAgyProxyVersion("/usr/bin/agy", { PATH: "/usr/bin" }, 500, 200, {
      spawn: () => fake.child,
      kill: (pid, sig) => kills.push([pid, sig]),
      after: clock.after,
    });
    assert.equal(clock.pending(), 1, "soft timeout timer armed");
    fake.stdoutEmitter.emit("data", Buffer.from("1.5.20\n"));
    fake.emitter.emit("exit", 0, null);
    fake.emitter.emit("close", 0, null);
    assert.equal(await probe, true);
    assert.equal(clock.pending(), 0, "soft timer cancelled on normal close");
    assert.deepEqual(kills, []);
    assert.deepEqual(fake.childKills, []);
    assert.equal(fake.destroyed(), true);
  }

  // (b) Unverified version or non-zero exit resolves false without signals.
  {
    const clock = makeClock();
    const fake = makeChild(1002);
    const kills: Array<[number, NodeJS.Signals]> = [];
    const probe = probeAgyProxyVersion("/usr/bin/agy", {}, 500, 200, {
      spawn: () => fake.child,
      kill: (pid, sig) => kills.push([pid, sig]),
      after: clock.after,
    });
    fake.stdoutEmitter.emit("data", Buffer.from("1.5.20-rc.1\n"));
    fake.emitter.emit("exit", 0, null);
    fake.emitter.emit("close", 0, null);
    assert.equal(await probe, false);
    assert.equal(clock.pending(), 0);
    assert.deepEqual(kills, []);

    const fakeErr = makeChild(1003);
    const killsErr: Array<[number, NodeJS.Signals]> = [];
    const probeErr = probeAgyProxyVersion("/usr/bin/agy", {}, 500, 200, {
      spawn: () => fakeErr.child,
      kill: (pid, sig) => {
        killsErr.push([pid, sig]);
      },
      after: clock.after,
    });
    fakeErr.stdoutEmitter.emit("data", Buffer.from("1.5.20\n"));
    fakeErr.emitter.emit("exit", 1, null);
    assert.equal(await probeErr, false);
    assert.equal(clock.pending(), 0);
    assert.deepEqual(killsErr, []);
  }

  // (c) SIGTERM-ignoring shim: sends SIGTERM at timeoutMs, waits hardKillMs, then sends SIGKILL and settles false.
  {
    const clock = makeClock();
    const fake = makeChild(2042);
    const kills: Array<[number, NodeJS.Signals]> = [];
    let settled = false;
    const probe = probeAgyProxyVersion("/usr/bin/agy", {}, 500, 200, {
      spawn: () => fake.child,
      kill: (pid, sig) => kills.push([pid, sig]),
      after: clock.after,
    }).then((v) => {
      settled = true;
      return v;
    });
    fake.stdoutEmitter.emit("data", Buffer.from("1.5.20\n"));
    clock.advance(499);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.deepEqual(kills, []);
    assert.deepEqual(fake.childKills, []);

    clock.advance(1);
    await Promise.resolve();
    if (platform.os !== "windows") {
      assert.deepEqual(kills, [[-2042, "SIGTERM"]]);
    } else {
      assert.deepEqual(fake.childKills, ["SIGTERM"]);
    }
    assert.equal(settled, false, "probe stays pending until hardKillMs or child exit");
    assert.equal(clock.pending(), 1, "hard SIGKILL timer armed");

    clock.advance(199);
    await Promise.resolve();
    assert.equal(settled, false);

    clock.advance(1);
    assert.equal(await probe, false, "hard SIGKILL deadline settles false");
    if (platform.os !== "windows") {
      assert.deepEqual(kills, [[-2042, "SIGTERM"], [-2042, "SIGKILL"]]);
    } else {
      assert.deepEqual(fake.childKills, ["SIGTERM", "SIGKILL"]);
    }
    assert.equal(clock.pending(), 0);
    assert.equal(fake.destroyed(), true);
  }

  // (d) Leader exits immediately on SIGTERM (grandchild may still trap SIGTERM in same process group):
  //     probe settles false right away while hard SIGKILL stays armed and still fires at +hardKillMs.
  {
    const clock = makeClock();
    const fake = makeChild(3099);
    const kills: Array<[number, NodeJS.Signals]> = [];
    const probe = probeAgyProxyVersion("/usr/bin/agy", {}, 500, 200, {
      spawn: () => fake.child,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
        if (sig === "SIGTERM") {
          fake.emitter.emit("exit", null, "SIGTERM");
          fake.emitter.emit("close", null, "SIGTERM");
        }
      },
      after: clock.after,
    });
    if (platform.os === "windows") {
      const origKill = fake.child.kill;
      fake.child.kill = (sig) => {
        const res = origKill(sig);
        if (sig === "SIGTERM") {
          fake.emitter.emit("exit", null, "SIGTERM");
          fake.emitter.emit("close", null, "SIGTERM");
        }
        return res;
      };
    }

    clock.advance(500);
    assert.equal(await probe, false, "leader exit on SIGTERM settles probe false immediately");
    assert.equal(clock.pending(), 1, "hard SIGKILL timer remains armed for grandchildren in process group");
    clock.advance(200);
    if (platform.os !== "windows") {
      assert.deepEqual(kills, [[-3099, "SIGTERM"], [-3099, "SIGKILL"]]);
    } else {
      assert.deepEqual(fake.childKills, ["SIGTERM", "SIGKILL"]);
    }
    assert.equal(clock.pending(), 0);
  }

  // (e) POSIX fallback to child.kill when process-group kill(-pid) throws, and synchronous spawn error returns false.
  {
    const clock = makeClock();
    const fake = makeChild(4123);
    const probe = probeAgyProxyVersion("/usr/bin/agy", {}, 100, 50, {
      spawn: () => fake.child,
      kill: () => {
        throw new Error("ESRCH");
      },
      after: clock.after,
    });
    clock.advance(100);
    clock.advance(50);
    assert.equal(await probe, false);
    assert.deepEqual(fake.childKills, ["SIGTERM", "SIGKILL"]);

    const probeThrow = await probeAgyProxyVersion("/missing/agy", {}, 100, 50, {
      spawn: () => {
        throw new Error("ENOENT");
      },
      after: clock.after,
    });
    assert.equal(probeThrow, false);
    assert.equal(clock.pending(), 0);
  }
});

test("agyExperimentsFailed distinguishes unrecovered post-auth ListExperiments failures from pre-auth noise and recovered Mendel flags", () => {
  assert.equal(agyExperimentsFailed(""), false);
  assert.equal(
    agyExperimentsFailed(
      [
        "E1206 14:10:52.355311 86 errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.",
        "I1206 14:10:52.397504 39 server_oauth.go:226] OAuth: authenticated successfully as a@example.com",
      ].join("\n"),
    ),
    false,
  );
  assert.equal(
    agyExperimentsFailed(
      [
        "E1206 14:10:52.355311 86 errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.",
        'E1206 14:10:52.849818 39 errorreport.go:282] Failed to poll ListExperiments: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments": EOF',
      ].join("\n"),
    ),
    true,
  );
  assert.equal(
    agyExperimentsFailed(
      [
        'E1206 14:10:52.849818 39 errorreport.go:282] Failed to poll ListExperiments: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments": EOF',
        "I1206 14:11:53.858826 86 http_helpers.go:109] UseAICodeMendel routing switch changed: false -> true",
      ].join("\n"),
    ),
    false,
  );
  assert.equal(
    agyExperimentsFailed(
      [
        'E1206 14:10:52.849818 39 errorreport.go:282] Failed to poll ListExperiments: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments": EOF',
        "I1204 16:50:20.634000 873 code_assist_client.go:822] CCPA routed this account to AICode; serving AICode FetchConfig flags after 967ms",
      ].join("\n"),
    ),
    false,
  );
});

test("Antigravity open() retries consumer subscriptions on AGY_CATALOG_RETRY_MS when startup ListExperiments fails, opens anyway after retries exhaust, and skips non-consumer profiles", async () => {
  const consumerSetup = (env: Record<string, string>, token: Record<string, unknown> = { token: { access_token: "ya29.consumer" }, auth_method: "consumer" }) => {
    const s = setup(env);
    const profile = { ...s.options.profile, access: { kind: "subscription" as const } };
    mkdirSync(dirname(agyToken(profile.home)), { recursive: true });
    writeFileSync(agyToken(profile.home), JSON.stringify(token));
    return { ...s, options: { ...s.options, profile } };
  };

  // 1. Consumer subscription: first two opens fail ListExperiments -> retried on AGY_CATALOG_RETRY_MS, succeeds on 3rd.
  const { options, events, dump } = consumerSetup({ FAKE_AGY_NO_EXPERIMENTS: "2" });
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  let opened: Awaited<ReturnType<AgyDriver["open"]>> | undefined;
  let failed: unknown = null;
  const opening = driver.open({ ...options, model: "gemini-3.1-pro" }, (e) => events.push(e)).then(
    (s) => {
      opened = s;
      return s;
    },
    (e) => {
      failed = e;
      return undefined;
    },
  );
  await Promise.race([time.begun(1), opening]);
  assert.equal(failed, null, String(failed));
  await time.adjust(AGY_CATALOG_RETRY_MS[0]!);
  await Promise.race([time.begun(2), opening]);
  assert.equal(failed, null, String(failed));
  await time.adjust(AGY_CATALOG_RETRY_MS[1]!);
  const session = await opening;
  assert.equal(failed, null, String(failed));
  assert.ok(session !== undefined && session === opened);
  assert.equal(readFileSync(dump + ".noexp", "utf8"), "3");
  const starts = readFileSync(dump, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(starts.length, 3);
  assert.deepEqual(starts[2].args, ["acp", "--gemini-dir", geminiDir(options.profile.home), "--dangerously-skip-permissions", "--disable-telemetry", "--log-file", agyLogFile(starts[2].stateDir)]);
  assert.equal(existsSync(starts[0].stateDir), false, "failed attempt 1 stateDir and acp.log cleaned up");
  assert.equal(existsSync(starts[1].stateDir), false, "failed attempt 2 stateDir and acp.log cleaned up");
  assert.equal(existsSync(starts[2].stateDir), true, "live attempt 3 stateDir remains");
  assert.deepEqual(events.filter((e) => e.type === "closed"), []);
  await session.dispose();
  assert.equal(existsSync(starts[2].stateDir), false);

  // 2. Consumer subscription with retries exhausted and non-empty model catalog: opens anyway (relies on toolsLost).
  const stuck = consumerSetup({ FAKE_AGY_NO_EXPERIMENTS: "100" });
  const time2 = testClock();
  const driver2 = new AgyDriver({ data, clock: time2.clock });
  drivers.push(driver2);
  let err: unknown = null;
  const opening2 = driver2.open({ ...stuck.options, model: "gemini-3.1-pro" }, (e) => stuck.events.push(e)).then(
    (s) => s,
    (e) => {
      err = e;
      return undefined;
    },
  );
  for (const [i, wait] of AGY_CATALOG_RETRY_MS.entries()) {
    await Promise.race([time2.begun(i + 1), opening2]);
    await time2.adjust(wait);
  }
  const degraded = await opening2;
  assert.equal(err, null, String(err));
  assert.ok(degraded !== undefined);
  assert.equal(readFileSync(stuck.dump + ".noexp", "utf8"), String(AGY_CATALOG_RETRY_MS.length + 1));
  assert.deepEqual(stuck.events.filter((e) => e.type === "closed"), []);
  await degraded.dispose();

  // 3. Non-consumer profiles (API key and GCP company subscription) open on attempt 1 without retrying ListExperiments.
  const api = setup({ FAKE_AGY_NO_EXPERIMENTS: "100" });
  const apiSession = await api.driver.open({ ...api.options, model: "gemini-3.1-pro" }, (e) => api.events.push(e));
  assert.equal(readFileSync(api.dump, "utf8").trim().split("\n").length, 1);
  assert.equal(existsSync(api.dump + ".noexp"), false, "API-key launch omits --log-file");
  await apiSession.dispose();

  const company = consumerSetup(
    { FAKE_AGY_NO_EXPERIMENTS: "100" },
    { token: { access_token: "ya29.company" }, auth_method: "gcp", project_id: "acme-proj" },
  );
  const companySession = await company.driver.open({ ...company.options, model: "gemini-3.1-pro" }, (e) => company.events.push(e));
  assert.equal(readFileSync(company.dump, "utf8").trim().split("\n").length, 1);
  await companySession.dispose();

  // Sanity: AgyNoExperiments classifies as network when thrown directly.
  assert.equal(failureOf(new AgyNoExperiments().message), "network");
});

test("agy handover preserves elapsed silence budget, fatal notice hang ends in 15s as auth, and expired-lease stall classifies as auth", async () => {
  const time = testClock();
  const driver = new AgyDriver({ data, clock: time.clock });
  drivers.push(driver);
  const ended = (ev: RuntimeEvent[]) => ev.filter((e): e is Extract<RuntimeEvent, { type: "turnEnded" }> => e.type === "turnEnded");
  const closed = (ev: RuntimeEvent[]) => ev.some((e) => e.type === "closed");
  const heardDelta = (ev: RuntimeEvent[], text: string) => ev.some((e) => e.type === "live" && e.event.kind === "delta" && e.event.text.includes(text));

  // 1. Handover mid-silent-turn subtracts already-elapsed silence instead of resetting the 15-minute stall budget.
  const ho = setup();
  const sHo = await driver.open(ho.options, (e) => ho.events.push(e));
  await sHo.prompt("deaf");
  await until(() => heardDelta(ho.events, "first "));
  await settle(5);
  const preElapsed = 10 * 60_000;
  await time.adjust(preElapsed);
  await settle(20);
  assert.deepEqual(ended(ho.events), [], "still alive after 10m of silence before handover");
  await driver.freeze();
  const snap = sHo.snapshot();
  assert.equal(typeof snap.silentSince, "number", "snapshot persists silentSince on busy silent turn");
  sHo.detach();
  await allLeft();
  const next = new AgyDriver({ data, clock: time.clock });
  drivers.push(next);
  const hoLater: RuntimeEvent[] = [];
  await next.adopt(ho.options, snap, (e) => hoLater.push(e));
  await settle(5);
  await time.adjust(ACP_STALL_MS - preElapsed - 1);
  await settle(20);
  assert.deepEqual(ended(hoLater), [], "still alive 1 ms before remaining 5m ceiling");
  await time.adjust(1);
  await until(() => closed(hoLater));
  assert.equal(ended(hoLater).length, 1);
  const hoOutcome = ended(hoLater)[0]!.outcome;
  assert.equal(hoOutcome.kind, "failed");
  if (hoOutcome.kind === "failed") {
    assert.equal(hoOutcome.reason, "network");
    assert.equal(hoOutcome.silent, true);
  }

  // 2. Fatal `⚠ agent executor error: ... oauth2: token expired` that hangs without replying to session/prompt
  //    ends in AGY_TERMINAL_NOTICE_GRACE_MS (15s) and classifies as `auth` instead of waiting 15m as `network, silent`.
  const oauthHang = setup();
  const sOauth = await driver.open(oauthHang.options, (e) => oauthHang.events.push(e));
  await sOauth.prompt("oauth2-expired-hang");
  await until(() => heardDelta(oauthHang.events, "oauth2: token expired"));
  await settle(5);
  await time.adjust(AGY_TERMINAL_NOTICE_GRACE_MS - 1);
  await settle(20);
  assert.deepEqual(ended(oauthHang.events), [], "still alive 1 ms before AGY_TERMINAL_NOTICE_GRACE_MS");
  await time.adjust(1);
  await until(() => closed(oauthHang.events));
  assert.equal(ended(oauthHang.events).length, 1);
  const oauthOutcome = ended(oauthHang.events)[0]!.outcome;
  assert.equal(oauthOutcome.kind, "failed");
  if (oauthOutcome.kind === "failed") {
    assert.equal(oauthOutcome.reason, "auth", "fatal oauth2 notice hang must classify as auth");
    assert.match(oauthOutcome.message, /oauth2: token expired and refresh token is not set/);
    assert.equal("silent" in oauthOutcome, false, "real auth failure must not be marked silent");
  }

  // 3. Silent stall on an already-expired borrowed lease classifies as `auth` so actors trigger borrowed-lease reopen.
  const lentStall = setup();
  const sLent = await driver.open(lentStall.options, (e) => lentStall.events.push(e));
  sLent.signInUntil = Date.now() - 60_000;
  sLent.signInOpenedAt = Date.now() - 3_600_000;
  await sLent.prompt("deaf");
  await until(() => heardDelta(lentStall.events, "first "));
  await settle(5);
  await time.adjust(ACP_STALL_MS);
  await until(() => closed(lentStall.events));
  assert.equal(ended(lentStall.events).length, 1);
  const lentOutcome = ended(lentStall.events)[0]!.outcome;
  assert.equal(lentOutcome.kind, "failed");
  if (lentOutcome.kind === "failed") {
    assert.equal(lentOutcome.reason, "auth", "silent stall on expired borrowed lease must classify as auth");
    assert.equal(lentOutcome.message, "Antigravity CLI sign-in expired");
    assert.equal("silent" in lentOutcome, false);
  }
});
});
