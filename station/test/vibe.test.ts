import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import {
  VIBE_LIVE_RENEW_LEAD_MS,
  VIBE_LIVE_RENEW_RETRY_MS,
  VIBE_OIDC_ENTRY,
  VibeDriver,
  vibeAuthMechanismFile,
  vibeAuthMechanismJson,
  vibeExpiryIn,
  vibeHome,
  vibeInstructionsFile,
  vibeLeaseUntil,
  vibeLentFile,
  vibeLentTokens,
  vibeOptionCatalog,
  vibeProbeEnv,
  vibeRenew,
  vibeScrubbed,
  vibeSessions,
  vibeThresholds,
  vibeTokensFile,
  vibeTokensIn,
  vibeTurnUsage,
  vibeVersionOk,
} from "../src/agents/vibe.ts";
import { ProfileLoginOver } from "../src/accounts/console.ts";
import { fxContext, instructionsHash } from "../src/agents/fx.ts";
import { allLeft } from "../src/agents/runner.ts";
import { accessKinds } from "../src/accounts/profiles.ts";
import { LoginManager } from "../src/accounts/login.ts";
import { tr } from "../src/ops/i18n.ts";
import { launcherPython } from "../src/platform/python-launcher.ts";
import { profileEnv, profileRuntimes } from "../src/agents/profiles.ts";
import { POOL_LOGIN_RUNTIMES, saidUrl } from "../src/share/pool-login.ts";
import { Sharing } from "../src/share/index.ts";
import { Cloud } from "../src/cloud/state.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { checkConfig } from "../src/accounts/check.ts";
import type { OpenOptions, Profile, RuntimeEvent } from "../src/agents/runtime.ts";

const data = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "vibe-") : "/tmp/vibe-");
const drivers: VibeDriver[] = [];
after(async () => {
  await Promise.all(drivers.map((d) => d.shutdown()));
  rmSync(data, { recursive: true, force: true });
});
const fakeDir = fileURLToPath(new URL("./fake", import.meta.url));
const fakePath = `${fakeDir}${delimiter}${process.env.PATH}`;
let n = 0;

function setup(env: Record<string, string> = {}, access: Profile["access"] = { kind: "subscription" }, instructions = "Use chat_post to answer.") {
  const id = ++n;
  const dump = join(data, `dump-${id}`);
  const options: OpenOptions = {
    key: `vibe-test-${id}`,
    profile: { id: "vibe", runtime: "vibe", home: join(data, `home-${id}`), access, env: { PATH: fakePath, FAKE_DUMP: dump, ...env } },
    cwd: data,
    instructions,
    mcpToken: "test-token",
    mcpUrl: "http://127.0.0.1:12345/mcp",
    route: "test",
  };
  const events: RuntimeEvent[] = [];
  const waiters: Array<{ turn: number; resolve: () => void }> = [];
  let turns = 0;
  const onEvent = (e: RuntimeEvent) => {
    events.push(e);
    if (e.type !== "turnEnded") return;
    turns++;
    while (waiters[0]?.turn === turns) waiters.shift()!.resolve();
  };
  const nextTurnEnd = (turn = 1) => new Promise<void>((resolve) => {
    if (turn <= turns) return resolve();
    waiters.push({ turn, resolve });
  });
  const driver = new VibeDriver({ data });
  drivers.push(driver);
  return { options, events, onEvent, nextTurnEnd, driver, dump };
}

const ended = (events: RuntimeEvent[]) => events.filter((e) => e.type === "turnEnded");
const lines = (path: string) => {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {}
  const nl = raw.lastIndexOf("\n");
  return nl < 0 ? [] : raw.slice(0, nl).split("\n").filter(Boolean).map((s) => JSON.parse(s));
};
const rpc = (dump: string) => lines(`${dump}.rpc`);
const started = (dump: string) => lines(dump);
const sent = (dump: string, method: string) => rpc(dump).filter((m) => m.method === method).map((m) => m.params);
const prompts = (dump: string) => sent(dump, "session/prompt").map((p) => p.prompt.map((b: { text: string }) => b.text).join(""));

test("vibe launcher selects its own Python, including a copied Windows uv launcher", () => {
  const entrypoint = "from vibe.acp.entrypoint import main";
  const entry = `\n${entrypoint}\n`;
  const parse = (launcher: string, file: string, windows: boolean) => launcherPython(launcher, file, entrypoint, windows);
  const posix = "/tools/vibe/bin/python";
  assert.equal(parse(`#!${posix}${entry}`, "/tools/vibe-acp", false), posix);
  const longPath = "/my tools/vibe/bin/python";
  assert.equal(parse(`#!/bin/sh\n'''exec' '${longPath}' "$0" "$@"\n' '''\n${entry}`, "/tools/vibe-acp", false), longPath);
  assert.equal(parse(`#!/usr/bin/env python${entry}`, "/tools/vibe-acp", false), null);
  const windows = "D:\\custom tools\\mistral-vibe\\Scripts\\python.exe";
  assert.equal(parse(`MZ\0__main__.py#!${windows}${entry}`, "C:\\bin\\vibe-acp.exe", true), windows);
  assert.equal(parse(`MZ\0__main__.py#!python.exe${entry}`, "D:\\vibe\\Scripts\\vibe-acp.exe", true), "D:\\vibe\\Scripts\\python.exe");
  assert.equal(parse(`MZ\0__main__.py#!D:python.exe${entry}`, "C:\\bin\\vibe-acp.exe", true), null);
  assert.equal(parse(`MZ\0__main__.py#!\\Scripts\\python.exe${entry}`, "C:\\bin\\vibe-acp.exe", true), null);
  assert.equal(parse(`#!${posix}\nprint('custom launcher')\n`, "/tools/vibe-acp", false), null);
});

function steerSetup() {
  const tools = mkdtempSync(join(data, "tools-"));
  const bin = join(tools, "bin");
  const pathBin = join(tools, "path");
  mkdirSync(bin);
  mkdirSync(pathBin);
  writeFileSync(join(tools, "pyvenv.cfg"), "");
  writeFileSync(join(bin, "vibe-acp"), `#!${join(bin, "python")}\nfrom vibe.acp.entrypoint import main\n`, { mode: 0o755 });
  symlinkSync(join(bin, "vibe-acp"), join(pathBin, "vibe-acp"));
  const interpreter = join(bin, "python");
  copyFileSync(join(fakeDir, "vibe-acp"), join(tools, "fake-python"));
  copyFileSync(join(fakeDir, "vibe.mjs"), join(bin, "vibe.mjs"));
  symlinkSync(join(tools, "fake-python"), interpreter);
  return setup({ PATH: `${pathBin}${delimiter}${fakePath}`, FAKE_VIBE_STEER: "1" }, { kind: "subscription" }, "");
}

type SteerAction = { action: "end" } | { action: "accept" | "read" | "reject" | "wrong-id" | "truthy"; request: number; sessionId?: string };

test("vibe keeps two accepted messages in the running prompt and confirms Read only for matching delivery IDs", { skip: process.platform === "win32" }, async () => {
  const { options, events, onEvent, nextTurnEnd, driver, dump } = steerSetup();
  const session = await driver.open(options, onEvent);
  try {
    assert.deepEqual(started(dump)[0].args.map((a: string) => a.split("/").at(-1)), ["-I", "vibe-bridge.py"]);
    assert.equal(await session.steer("idle"), false);
    const reads = () => events.filter((e) => e.type === "steerRead").length;
    const act = (...actions: SteerAction[]) => session.request("fixture", "_test/vibe", { actions });
    await session.prompt("长轮");
    await act();
    const owner = session.turnNow().owner;
    const first = "请选择下一步\n- 同意";
    const second = "已确认，请继续。";
    const early = session.steer(first);
    await act({ action: "read", request: 0 }, { action: "wrong-id", request: 0 });
    assert.equal(reads(), 0);
    await act({ action: "accept", request: 0 });
    assert.equal(await early, true);
    assert.equal(reads(), 1);

    const late = session.steer(second);
    await act({ action: "accept", request: 1 });
    assert.equal(await late, true);
    await act({ action: "read", request: 0 }, { action: "read", request: 1, sessionId: "another-session" });
    assert.equal(reads(), 1);
    await act({ action: "read", request: 1 }, { action: "read", request: 1 }, { action: "accept", request: 1 });
    assert.equal(reads(), 2);

    const rejected = session.steer("拒绝后交给下一轮");
    await act({ action: "read", request: 2 }, { action: "reject", request: 2 });
    assert.equal(await rejected, false);
    const invalid = session.steer("布尔值以外的回执");
    await act({ action: "read", request: 3 }, { action: "truthy", request: 3 });
    assert.equal(await invalid, false);
    assert.equal(reads(), 2);
    assert.equal(ended(events).length, 0);
    assert.equal(session.turnNow().owner, owner);
    assert.deepEqual(session.turnNow().steering, []);
    assert.deepEqual(prompts(dump), ["长轮"]);
    for (const req of rpc(dump).filter((x) => x.method === "_monoid/steer")) {
      assert.match(req.id, /^vibe:[0-9a-f-]{36}$/);
      assert.equal(req.params.deliveryId, req.id);
      assert.equal(req.params.sessionId, session.id());
    }

    const done = nextTurnEnd();
    const expired = session.steer("回执晚于本轮结束");
    await act({ action: "end" }, { action: "accept", request: 4 }, { action: "read", request: 4 });
    assert.equal(await expired, false);
    await done;
    assert.equal(reads(), 2);
    const next = nextTurnEnd(2);
    await session.prompt("拒绝后交给下一轮");
    await next;
    assert.deepEqual(prompts(dump), ["长轮", "拒绝后交给下一轮"]);
    const kept = lines(join(vibeSessions(options.profile.home), `${session.id()}.jsonl`)).filter((x) => x.type === "user");
    assert.deepEqual(kept.map(({ text, steered }) => [text, steered]), [
      ["长轮", undefined], [first, true], [second, true], ["拒绝后交给下一轮", undefined],
    ]);
  } finally {
    await session.dispose();
  }
});

test("a custom Vibe launcher still takes the next prompt without requesting an extension", async () => {
  const { driver, options, onEvent, nextTurnEnd, dump } = setup({ FAKE_VIBE_STEER: "1" }, { kind: "subscription" }, "");
  const session = await driver.open(options, onEvent);
  try {
    await session.prompt("长轮");
    assert.equal(await session.steer("下一轮"), false);
    assert.equal(sent(dump, "_monoid/steer").length, 0);
    const done = nextTurnEnd();
    await session.request("fixture", "_test/vibe", { actions: [{ action: "end" }] });
    await done;
    const next = nextTurnEnd(2);
    await session.prompt("下一轮");
    await next;
    assert.deepEqual(prompts(dump), ["长轮", "下一轮"]);
  } finally {
    await session.dispose();
  }
});

test("vibe restores accepted steering on handover and ignores unwritten or stopped requests", { skip: process.platform === "win32" }, async () => {
  const { options, driver, onEvent, dump } = steerSetup();
  let session = await driver.open(options, onEvent);
  try {
    await session.prompt("长轮");
    const act = (...actions: SteerAction[]) => session.request("fixture", "_test/vibe", { actions });
    const written = session.steer("交接前已写入，交接后读取");
    await act({ action: "accept", request: 0 });
    assert.equal(await written, true);
    const owner = session.turnNow().owner;
    const unwritten = session.steer("等待回执期间交接");
    await act();
    await driver.freeze();
    const snapshot = session.snapshot();
    session.detach();
    assert.equal(await unwritten, false);
    await allLeft();
    const after = setup();
    session = await after.driver.adopt(options, snapshot, after.onEvent);
    assert.equal(session.turnNow().owner, owner);
    const reads = () => after.events.filter((e) => e.type === "steerRead").length;
    const now = session.steer("交接后送达");
    await act({ action: "accept", request: 1 }, { action: "read", request: 1 }, { action: "accept", request: 2 }, { action: "read", request: 2 });
    assert.equal(await now, true);
    assert.equal(reads(), 0);
    await act({ action: "accept", request: 0 }, { action: "read", request: 0 });
    assert.equal(reads(), 2);

    const stopped = session.steer("停止时等待回执");
    await act();
    const done = after.nextTurnEnd();
    await session.abort();
    assert.equal(await stopped, false);
    await done;
    await act({ action: "accept", request: 3 }, { action: "read", request: 3 });
    assert.equal(reads(), 2);
    assert.deepEqual(ended(after.events)[0]?.outcome, { kind: "aborted" });
    const kept = lines(join(vibeSessions(options.profile.home), `${session.id()}.jsonl`));
    assert.deepEqual(kept.filter((x) => x.steered).map((x) => x.text), ["交接前已写入，交接后读取", "交接后送达"]);
    assert.deepEqual(prompts(dump), ["长轮"]);
  } finally {
    await session.dispose();
  }
});

test("vibe helpers: catalog, usage (cachedReadTokens), version, scrubbed env, Mistral API provider", () => {
  const opts = [
    {
      id: "model",
      category: "model",
      currentValue: "devstral-2",
      options: [
        { value: "devstral-2", name: "Devstral 2", _meta: { thinking_levels: ["off", "low", "medium", "high"] } },
        { value: "mistral-large-latest", name: "Mistral Large", _meta: { thinking_levels: ["off", "low", "high"] } },
      ],
    },
    { id: "thinking", category: "thought_level", currentValue: "off", options: [{ value: "off" }, { value: "low" }, { value: "medium" }, { value: "high" }] },
  ];
  assert.deepEqual(vibeOptionCatalog(opts), {
    models: ["devstral-2", "mistral-large-latest"],
    efforts: { "devstral-2": ["low", "medium", "high"], "mistral-large-latest": ["low", "high"] },
  });
  assert.deepEqual(vibeTurnUsage({ result: { usage: { inputTokens: 3500, outputTokens: 420, cachedReadTokens: 1200 } } }), {
    inputTokens: 2300,
    cacheReadTokens: 1200,
    cacheWriteTokens: 0,
    outputTokens: 420,
  });
  assert.equal(vibeTurnUsage({ result: { usage: {} } }), null);
  assert.equal(vibeVersionOk("3.2.4"), true);
  assert.equal(vibeVersionOk("3.3.0"), true);
  assert.equal(vibeVersionOk("3.2.3"), false);
  assert.equal(vibeVersionOk(undefined), false);
  assert.deepEqual(vibeScrubbed({ PATH: "/bin", VIBE_HOME: "/x", VIBE_MODEL: "a", MISTRAL_API_KEY: "secret" }), { PATH: "/bin" });
  assert.deepEqual(vibeProbeEnv(), { VIBE_TOKEN_STORE: "file", VIBE_ENABLE_TELEMETRY: "false", VIBE_ENABLE_UPDATE_CHECKS: "false", VIBE_ENABLE_AUTO_APPROVE: "true", VIBE_CLI_OIDC_FLOW: "device" });
  assert.equal(isAbsolute(vibeHome(join("homes", "v1"))), true);
  assert.deepEqual(accessKinds("vibe"), ["subscription", "api-provider", "env"]);
  const mistralKeyProfile: Profile = { id: "m1", home: "/h", access: { kind: "api-provider", provider: "mistral", key: "mk-test" } };
  assert.equal(profileRuntimes(mistralKeyProfile).includes("vibe"), true);
  assert.deepEqual(profileEnv(mistralKeyProfile, "vibe"), { MISTRAL_API_KEY: "mk-test" });
});

test("vibe session: VIBE_HOME, scrubbed env, auto-approve mode, <stillfail-context> once, usage, and resume", async (t) => {
  const saved = { MISTRAL_API_KEY: process.env.MISTRAL_API_KEY, VIBE_ACTIVE_MODEL: process.env.VIBE_ACTIVE_MODEL };
  Object.assign(process.env, { MISTRAL_API_KEY: "inherited-key", VIBE_ACTIVE_MODEL: "inherited-model" });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const { options, events, onEvent, nextTurnEnd, driver, dump } = setup({ MISTRAL_API_KEY: "profile-key-ignored-on-sub" });
  const session = await driver.open(options, onEvent);
  const [first] = started(dump);
  assert.deepEqual(first.args, []);
  assert.deepEqual(first.env, {
    VIBE_HOME: vibeHome(options.profile.home),
    VIBE_TOKEN_STORE: "file",
    VIBE_ENABLE_TELEMETRY: "false",
    VIBE_ENABLE_UPDATE_CHECKS: "false",
    VIBE_ENABLE_AUTO_APPROVE: "true",
    VIBE_CLI_OIDC_FLOW: null,
    MISTRAL_API_KEY: null,
    VIBE_ACTIVE_MODEL: null,
  });
  assert.deepEqual(sent(dump, "session/set_mode"), [{ sessionId: session.id(), modeId: "auto-approve" }]);
  const firstTurn = nextTurnEnd();
  await session.prompt("hello");
  await firstTurn;
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  assert.deepEqual(prompts(dump), [fxContext(options.instructions, "hello")]);
  const sid = session.id();
  await session.dispose();
  const kept = lines(join(vibeSessions(options.profile.home), `${sid}.jsonl`));
  assert.deepEqual(kept.map((l) => l.type), ["session", "user", "assistant", "usage", "end"]);
  assert.deepEqual(kept[3].usage, { inputTokens: 2300, cacheReadTokens: 1200, cacheWriteTokens: 0, outputTokens: 420 });
  assert.equal(kept[3].context, 4096);
  assert.equal(kept[3].window, 131072);
  assert.equal(existsSync(vibeInstructionsFile(options.profile.home, sid)), true);
  assert.equal(readFileSync(vibeInstructionsFile(options.profile.home, sid), "utf8").trim(), instructionsHash(options.instructions));

  // Resume with same instructions: no context resent; uses session/resume.
  const same = setup();
  const again = await same.driver.open({ ...options, profile: { ...options.profile, env: { ...(options.profile.env as Record<string, string>), FAKE_DUMP: same.dump } }, resume: sid }, same.onEvent);
  assert.equal(again.id(), sid);
  assert.equal(sent(same.dump, "session/resume").length, 1);
  assert.equal(sent(same.dump, "session/load").length, 0);
  const secondTurn = same.nextTurnEnd();
  await again.prompt("follow up");
  await secondTurn;
  assert.deepEqual(prompts(same.dump), ["follow up"]);
  await again.dispose();
});

test("vibe model/thinking retune, catalog, version check, and auth failure classification", async () => {
  const { options, events, onEvent, nextTurnEnd, driver, dump } = setup();
  const session = await driver.open({ ...options, model: "mistral-large-latest", effort: "high" }, onEvent);
  assert.deepEqual(sent(dump, "session/set_config_option").map((p) => [p.configId, p.value]), [
    ["model", "mistral-large-latest"],
    ["thinking", "high"],
  ]);
  assert.equal(session.retune!({ ...options, model: "devstral-2", effort: "medium" }), true);
  assert.equal(session.retune!({ ...options, model: "unknown-model" }), false);
  const turn = nextTurnEnd();
  await session.prompt("hi");
  await turn;
  await session.dispose();

  // Too old version rejected
  const old = setup({ FAKE_VIBE_VERSION: "3.2.3" });
  await assert.rejects(old.driver.open(old.options, () => {}), /3\.2\.4/);

  // Auth failure classified as auth
  const expired = setup({ FAKE_VIBE_FAIL: "1" });
  const s2 = await expired.driver.open(expired.options, expired.onEvent);
  const expiredTurn = expired.nextTurnEnd();
  await s2.prompt("hi");
  await expiredTurn;
  assert.deepEqual(ended(expired.events)[0], {
    type: "turnEnded",
    outcome: { kind: "failed", reason: "auth", message: "Your Mistral sign-in has expired." },
  });
  await s2.dispose();
});

test("vibe delegated OIDC login flow via LoginManager sends _meta fields, requires completed status, and writes VIBE_HOME", async () => {
  const home = join(data, "vibe-login-home");
  const loginDump = join(data, "vibe-login-dump");
  const states: string[] = [];
  let seenUrl: string | null = null;
  let seenCode: string | null = null;
  const logins = new LoginManager(
    join(data, "login-run"),
    { claude: "claude", codex: "codex", vibe: join(fakeDir, "vibe-acp") },
  );
  let resolveDone!: () => void;
  const loginDone = new Promise<void>((r) => { resolveDone = r; });
  logins.changes((id) => {
    const job = logins.get(id);
    if (job) {
      states.push(job.state);
      if (job.url) seenUrl = job.url;
      if (job.userCode) seenCode = job.userCode;
      if (id === "vibe-sub" && (job.state === "done" || job.state === "failed")) resolveDone();
    }
  });
  const savedEnv = {
    FAKE_DUMP: process.env.FAKE_DUMP,
    FAKE_VIBE_AUTH_FAIL: process.env.FAKE_VIBE_AUTH_FAIL,
    FAKE_VIBE_DEVICE_FALLBACK: process.env.FAKE_VIBE_DEVICE_FALLBACK,
    VIBE_CLI_OIDC_FLOW: process.env.VIBE_CLI_OIDC_FLOW,
  };
  try {
    process.env.FAKE_DUMP = loginDump;
    // (a station's own choice is overridden: the sign-in is always the device flow)
    process.env.VIBE_CLI_OIDC_FLOW = "browser";
    delete process.env.FAKE_VIBE_AUTH_FAIL;
    await logins.start({ id: "vibe-sub", runtime: "vibe", home }, "en");
    if (logins.get("vibe-sub")?.state !== "done" && logins.get("vibe-sub")?.state !== "failed") await loginDone;
    assert.equal(logins.get("vibe-sub")?.state, "done");
    assert.equal(seenUrl, "https://auth.mistral.ai/oauth2/device/verify?user_code=VIBE-1234");
    assert.equal(seenCode, "VIBE-1234");
    assert.equal(started(loginDump)[0]?.env?.VIBE_CLI_OIDC_FLOW, "device");
    assert.equal(states.includes("needs_approval"), true);
    assert.equal(existsSync(join(vibeHome(home), "oidc_tokens.json")), true);
    assert.equal(existsSync(join(vibeHome(home), "auth_mechanism.json")), true);
    assert.equal(started(loginDump)[0]?.env?.VIBE_TOKEN_STORE, "file");
    assert.deepEqual(sent(loginDump, "authenticate"), [
      { methodId: "browser-auth-delegated", _meta: { action: "start", signInTarget: "mistral" } },
      { methodId: "browser-auth-delegated", _meta: { action: "complete", attemptId: "attempt-vibe-1" } },
    ]);

    // Non-"completed" status on complete response must fail instead of falsely succeeding.
    let resolveFail!: () => void;
    const failDone = new Promise<void>((r) => { resolveFail = r; });
    logins.changes((id) => {
      const job = logins.get(id);
      if (id === "vibe-incomplete" && (job?.state === "done" || job?.state === "failed")) resolveFail();
    });
    delete process.env.FAKE_DUMP;
    process.env.FAKE_VIBE_AUTH_FAIL = "incomplete";
    await logins.start({ id: "vibe-incomplete", runtime: "vibe", home: join(data, "vibe-login-incomplete") }, "en");
    if (logins.get("vibe-incomplete")?.state !== "done" && logins.get("vibe-incomplete")?.state !== "failed") await failDone;
    assert.equal(logins.get("vibe-incomplete")?.state, "failed");

    // A sign-in Vibe starts in any flow but the device one (its redirect at the station's own 127.0.0.1) fails at once,
    // never showing that link.
    let resolveBrowser!: () => void;
    const browserDone = new Promise<void>((r) => { resolveBrowser = r; });
    const browserUrls: string[] = [];
    logins.changes((id) => {
      const job = logins.get(id);
      if (id !== "vibe-browser") return;
      if (job?.url) browserUrls.push(job.url);
      if (job?.state === "done" || job?.state === "failed") resolveBrowser();
    });
    delete process.env.FAKE_VIBE_AUTH_FAIL;
    process.env.FAKE_VIBE_DEVICE_FALLBACK = "1";
    await logins.start({ id: "vibe-browser", runtime: "vibe", home: join(data, "vibe-login-browser") }, "en");
    if (logins.get("vibe-browser")?.state !== "done" && logins.get("vibe-browser")?.state !== "failed") await browserDone;
    assert.equal(logins.get("vibe-browser")?.state, "failed");
    assert.equal(logins.get("vibe-browser")?.error, tr("en", "station.vibe.notDeviceFlow"));
    assert.equal(logins.get("vibe-browser")?.url, null);
    assert.deepEqual(browserUrls, []);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await logins.close();
  }
});

test("vibe share helpers strip refresh_token and vibeRenew refreshes via OIDC discovery", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibe-renew-"));
  try {
    mkdirSync(vibeHome(home), { recursive: true, mode: 0o700 });
    const seed = {
      version: 1,
      issuer: "https://auth.example.test",
      client_id: "cid-vibe",
      audience: "https://api.example.test",
      subject: "sub-1",
      access_token: "old-access",
      refresh_token: "old-refresh",
      id_token: "old-id",
      expires_at: 1000,
      session_id: "sess-1",
    };
    writeFileSync(
      vibeTokensFile(home),
      JSON.stringify({ version: 1, entries: { [VIBE_OIDC_ENTRY]: JSON.stringify(seed) } }),
    );
    const lentJson = vibeLentFile({ runtime: "vibe", tokens: seed, expiresAt: 1000_000 });
    const lentInner = vibeTokensIn(lentJson);
    assert.equal(lentInner?.access_token, "old-access");
    assert.equal(lentInner?.refresh_token, null);
    assert.equal(JSON.parse(vibeAuthMechanismJson()).mechanism, "oidc");

    // Successful OIDC discovery + refresh_token grant updates oidc_tokens.json in place.
    const fakeFetch = async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({ token_endpoint: "https://auth.example.test/oauth/token" }), { status: 200 });
      }
      if (s === "https://auth.example.test/oauth/token") {
        return new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    await vibeRenew(home, { fetch: fakeFetch as typeof fetch, now: () => 2_000_000 });
    const renewedRaw = readFileSync(vibeTokensFile(home), "utf8");
    const renewed = vibeTokensIn(renewedRaw);
    assert.equal(renewed?.access_token, "new-access");
    assert.equal(renewed?.refresh_token, "new-refresh");
    assert.equal(vibeExpiryIn(renewedRaw), (2000 + 3600) * 1000);

    // invalid_grant and 401/403 without invalid_grant are surfaced as permanent refusals.
    const failFetch = async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({ token_endpoint: "https://auth.example.test/oauth/token" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    };
    await assert.rejects(
      () => vibeRenew(home, { fetch: failFetch as typeof fetch, now: () => 10_000_000 }),
      /renewal was refused: invalid_grant/,
    );
    const fail401 = async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({ token_endpoint: "https://auth.example.test/oauth/token" }), { status: 200 });
      }
      return new Response("unauthorized", { status: 401 });
    };
    await assert.rejects(
      () => vibeRenew(home, { fetch: fail401 as typeof fetch, now: () => 10_000_000 }),
      /renewal was refused: 401/,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("vibe lease uses min(expires_at, id_token_expires_at), allowlists lent fields, and updates id_token_expires_at on renew", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibe-idtok-"));
  try {
    mkdirSync(vibeHome(home), { recursive: true, mode: 0o700 });
    const jwtWithExp = (expSec: number) =>
      `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "u1", exp: expSec })).toString("base64url")}.sig`;
    // id_token expires 45 min earlier than access_token (matching real Mistral OIDC 15m vs 60m).
    const nowSec = 10_000;
    const seed = {
      version: 1,
      issuer: "https://auth.example.test",
      client_id: "cid-vibe",
      audience: "https://api.example.test",
      subject: "sub-1",
      access_token: "acc-1",
      refresh_token: "ref-1",
      id_token: jwtWithExp(nowSec + 300),
      expires_at: nowSec + 3600,
      id_token_expires_at: nowSec + 300,
      session_id: "sess-1",
      future_secret: "must-not-leak",
    };
    assert.equal(vibeLeaseUntil(seed), (nowSec + 300) * 1000);
    assert.equal(vibeLeaseUntil({ expires_at: nowSec + 3600 }), (nowSec + 3600) * 1000);
    assert.equal(vibeLeaseUntil({ id_token_expires_at: nowSec + 300 }), (nowSec + 300) * 1000);

    // Allowlist strips unknown future fields and forces refresh_token: null.
    const lent = vibeLentTokens(seed);
    assert.equal(lent.refresh_token, null);
    assert.equal("future_secret" in lent, false);
    assert.equal(lent.access_token, "acc-1");

    // Renewal triggers because id_token_expires_at (5m left) < 12m even though access_token has 60m left.
    writeFileSync(vibeTokensFile(home), JSON.stringify({ version: 1, entries: { [VIBE_OIDC_ENTRY]: JSON.stringify(seed) } }));
    const newIdExp = nowSec + 900;
    const fakeFetch = async (url: string | URL | Request) => {
      if (String(url).endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({ token_endpoint: "https://auth.example.test/oauth/token" }), { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: "acc-2", id_token: jwtWithExp(newIdExp), refresh_token: "ref-2", expires_in: 3600 }), { status: 200 });
    };
    await vibeRenew(home, { fetch: fakeFetch as typeof fetch, now: () => nowSec * 1000 });
    const renewedRaw = readFileSync(vibeTokensFile(home), "utf8");
    const renewed = vibeTokensIn(renewedRaw);
    assert.equal(renewed?.access_token, "acc-2");
    assert.equal(renewed?.id_token_expires_at, newIdExp);
    assert.equal(vibeExpiryIn(renewedRaw), newIdExp * 1000);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("vibe borrowed session only arms live-renew during active turns, backs off on non-advancing expiry, stops on ProfileLoginOver, and scales thresholds from JWT", async () => {
  const mkJwt = (iat: number, exp: number) =>
    `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ iat, exp })).toString("base64url")}.sig`;
  assert.deepEqual(vibeThresholds({ id_token: mkJwt(1000, 1900) }), {
    ttlMs: 900_000, lendMs: 720_000, minMs: 600_000, liveLeadMs: 180_000, keepMs: 120_000,
  });
  assert.deepEqual(vibeThresholds({ id_token: mkJwt(1000, 1300) }), {
    ttlMs: 300_000, lendMs: 240_000, minMs: 200_000, liveLeadMs: 60_000, keepMs: 45_000,
  });
  assert.deepEqual(vibeThresholds({}), {
    ttlMs: 900_000, lendMs: 720_000, minMs: 600_000, liveLeadMs: 180_000, keepMs: 120_000,
  });

  const home = mkdtempSync(join(tmpdir(), "vibe-live-renew-"));
  try {
    mkdirSync(vibeHome(home), { recursive: true, mode: 0o700 });
    let nowMs = 1_000_000_000;
    const timers: Array<{ delay: number; fn: () => void; cancelled: boolean }> = [];
    const writeBundle = (accessToken: string, idExpMs: number) => {
      const idExpSec = Math.floor(idExpMs / 1000);
      const inner = {
        version: 1,
        issuer: "https://auth.mistral.ai",
        client_id: "cid",
        audience: "https://api.mistral.ai",
        subject: "sub-1",
        access_token: accessToken,
        refresh_token: null,
        id_token: mkJwt(idExpSec - 900, idExpSec),
        expires_at: idExpSec + 2700,
        id_token_expires_at: idExpSec,
      };
      writeFileSync(vibeTokensFile(home), JSON.stringify({ version: 1, entries: { [VIBE_OIDC_ENTRY]: JSON.stringify(inner) } }));
    };
    const initialUntil = nowMs + 15 * 60_000;
    writeBundle("acc-initial", initialUntil);

    let mode: "stale" | "advance" | "over" = "stale";
    let reborrowCalls = 0;
    const renewedUntil = nowMs + 27 * 60_000;
    let onTimerPush: (() => void) | null = null;
    const nextTimer = () => new Promise<void>((r) => { onTimerPush = r; });

    const profile: Profile = { id: "sh-vibe-1", name: "Borrowed Mistral", runtime: "vibe", access: { kind: "subscription" }, home, env: { PATH: fakePath } };
    const driver = new VibeDriver({
      data,
      now: () => nowMs,
      after: (delay, fn) => {
        const entry = { delay, fn, cancelled: false };
        timers.push(entry);
        const cb = onTimerPush;
        onTimerPush = null;
        cb?.();
        return () => { entry.cancelled = true; };
      },
      lent: {
        borrowed: (p) => p.id === profile.id,
        write: async () => {
          reborrowCalls++;
          if (mode === "stale") {
            // Host keeps returning the exact same non-advancing expiry (e.g. UseKept while offline).
            return initialUntil;
          }
          if (mode === "advance") {
            writeBundle(`acc-live-${reborrowCalls}`, renewedUntil);
            return renewedUntil;
          }
          throw new ProfileLoginOver(profile.id);
        },
      },
    });
    drivers.push(driver);
    const options: OpenOptions = { key: "vibe-live-renew-test", profile, cwd: home, instructions: "", mcpToken: "tok", mcpUrl: "http://127.0.0.1:1/mcp", route: "r1" };
    const openedAt = nowMs;
    const session = await driver.open(options, () => {});
    let activeSession = session;
    try {
      // Idle borrowed Vibe session arms NO timer and is hot-reloadable (never evicted by outlived).
      assert.equal(reborrowCalls, 0);
      assert.equal(timers.length, 0);
      assert.equal(session.credentialLease!().kind, "hot_reloadable");
      assert.equal(session.credentialLease!().expiresAtMs, initialUntil);

      // Snapshot + adopt round-trip mid-turn preserves signInUntil & signInOpenedAt and arms the live-renew timer.
      const snap = session.snapshot() as Record<string, unknown>;
      assert.equal(snap.signInUntil, initialUntil);
      assert.equal(snap.signInOpenedAt, openedAt);
      const busySnap = { ...snap, turn: { busy: true, aborting: false } };
      session.detach();
      const busySession = await driver.adopt(options, busySnap, () => {});
      activeSession = busySession;
      assert.equal(busySession.credentialLease!().expiresAtMs, initialUntil);
      assert.equal(timers.length, 1);
      assert.equal(timers[0]!.delay, initialUntil - VIBE_LIVE_RENEW_LEAD_MS - nowMs);

      // P1: host returns the exact same bundle -> must back off 30s (VIBE_LIVE_RENEW_RETRY_MS), never spin at 1s.
      nowMs = initialUntil - VIBE_LIVE_RENEW_LEAD_MS;
      const waitBackoff = nextTimer();
      timers[0]!.fn();
      await waitBackoff;
      assert.equal(reborrowCalls, 1);
      assert.equal(timers.length, 2);
      assert.equal(timers[1]!.delay, VIBE_LIVE_RENEW_RETRY_MS);

      // Next retry advances expiry -> updates disk & signInUntil and arms next normal lead timer.
      mode = "advance";
      const waitAdvanced = nextTimer();
      timers[1]!.fn();
      await waitAdvanced;
      assert.equal(reborrowCalls, 2);
      const onDisk = vibeTokensIn(readFileSync(vibeTokensFile(home), "utf8"));
      assert.equal(onDisk?.access_token, "acc-live-2");
      assert.equal(onDisk?.refresh_token, null);
      assert.equal(busySession.credentialLease!().expiresAtMs, renewedUntil);
      assert.equal(timers.length, 3);
      assert.equal(timers[2]!.delay, renewedUntil - VIBE_LIVE_RENEW_LEAD_MS - nowMs);

      // P2-2: ProfileLoginOver stops retrying permanently (no 4th timer scheduled).
      mode = "over";
      timers[2]!.fn();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(reborrowCalls, 3);
      assert.equal(timers.length, 3);
    } finally {
      await activeSession.dispose();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("vibe borrowed session clears LOGIN_OVER on next turn and throws when expired pre-turn re-borrow fails", async () => {
  const home = mkdtempSync(join(tmpdir(), "vibe-login-over-recover-"));
  try {
    mkdirSync(vibeHome(home), { recursive: true });
    let nowMs = 1_800_000_000_000;
    const t1Until = nowMs + 15 * 60_000;
    const t2Until = nowMs + 30 * 60_000;
    const writeTokens = (access: string, idExpMs: number) => {
      writeFileSync(
        vibeTokensFile(home),
        JSON.stringify({
          version: 1,
          entries: {
            [VIBE_OIDC_ENTRY]: JSON.stringify({
              access_token: access,
              refresh_token: null,
              expires_at: Math.floor((idExpMs + 45 * 60_000) / 1000),
              id_token_expires_at: Math.floor(idExpMs / 1000),
            }),
          },
        }),
      );
    };
    writeTokens("acc-initial", t1Until);

    let mode: "over" | "recover" | "offline" = "over";
    let writeCalls = 0;
    const profile: Profile = {
      id: "vibe-borrowed-recover",
      name: "Mistral Borrowed",
      runtime: "vibe",
      access: { kind: "subscription" },
      home,
      env: { PATH: fakePath },
    };
    const driver = new VibeDriver({
      data,
      now: () => nowMs,
      lent: {
        borrowed: (p) => p.id === profile.id,
        write: async () => {
          writeCalls++;
          if (mode === "over") throw new ProfileLoginOver("the host's login has expired: invalid_grant");
          if (mode === "offline") throw new Error("the host did not lend it");
          writeTokens("acc-recovered", t2Until);
          return t2Until;
        },
      },
    });
    drivers.push(driver);
    const options: OpenOptions = { key: "vibe-recover-test", profile, cwd: home, instructions: "", mcpToken: "tok", mcpUrl: "http://127.0.0.1:1/mcp", route: "r1" };
    let ended = 0;
    let resolveEnd: (() => void) | null = null;
    const waitEnd = () => new Promise<void>((r) => { resolveEnd = r; });

    const session = await driver.open(options, (ev) => {
      if (ev.type === "turnEnded") {
        ended++;
        resolveEnd?.();
      }
    });
    try {
      // Turn 1: token has 6m left (< minMs 10m, not yet expired); pre-turn write throws LOGIN_OVER ->
      // sets #loginOver for this turn, does not abort because token is still valid, turn succeeds.
      nowMs = t1Until - 6 * 60_000;
      const done1 = waitEnd();
      await session.prompt("turn-1");
      await done1;
      assert.equal(writeCalls, 1);
      assert.equal(ended, 1);

      // Host signs back in; Turn 2 clears #loginOver at prompt() start and re-borrows cleanly.
      mode = "recover";
      const done2 = waitEnd();
      await session.prompt("turn-2");
      await done2;
      assert.equal(writeCalls, 2);
      assert.equal(ended, 2);
      assert.equal(vibeTokensIn(readFileSync(vibeTokensFile(home), "utf8"))?.access_token, "acc-recovered");
      assert.equal(session.credentialLease!().expiresAtMs, t2Until);

      // P2-2: idle past t2Until (expired on disk) and host unreachable -> prompt() throws borrow error directly
      // without dispatching the turn to vibe-acp.
      nowMs = t2Until + 60_000;
      mode = "offline";
      await assert.rejects(() => session.prompt("turn-3-expired"), /the host did not lend it/);
      assert.equal(writeCalls, 3);
      assert.equal(ended, 2);
    } finally {
      await session.dispose();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("vibe pool purgeLent removes oidc_tokens.json and auth_mechanism.json, and pool login allows vibe", async () => {
  assert.equal((POOL_LOGIN_RUNTIMES as readonly string[]).includes("vibe"), true);
  const deviceUrl = "https://auth.mistral.ai/oauth2/device/verify?user_code=ABCD-1234";
  assert.equal(saidUrl(deviceUrl, "vibe"), deviceUrl);
  assert.equal(saidUrl("https://evil.example/oauth2/device/verify?user_code=ABCD-1234", "vibe"), null);

  const dir = mkdtempSync(join(tmpdir(), "vibe-pool-purge-"));
  try {
    const shareId = "sh-pool-vibe-1";
    const profileHome = join(dir, "homes", "pool-vibe");
    mkdirSync(vibeHome(profileHome), { recursive: true, mode: 0o700 });
    writeFileSync(vibeTokensFile(profileHome), JSON.stringify({ version: 1, entries: { [VIBE_OIDC_ENTRY]: JSON.stringify({ access_token: "acc", refresh_token: null, expires_at: 9999999999 }) } }));
    writeFileSync(vibeAuthMechanismFile(profileHome), vibeAuthMechanismJson());
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      profiles: [{
        id: "pool-vibe",
        name: "Pool Vibe",
        runtime: "vibe",
        access: { kind: "subscription" },
        home: "homes/pool-vibe",
        share: { id: shareId, host: "a".repeat(64), borrowed: true, origin: "pool" },
      }],
    }));
    const config = new ConfigFile(dir);
    config.check = checkConfig;
    const cloud = Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() { return { station: "b".repeat(64), workspace: "w", workspace_name: "w", peers: [], revocations: [], joined: [] }; },
      listen() { return () => {}; },
    }));
    const sharing = new Sharing({
      data: dir,
      config,
      cloud,
      ask: async () => ({}),
      agentHome: () => join(dir, "agent"),
      env: {},
      claudeToken: async () => ({ token: "", expiresAt: 0 }),
      codexRenewRunning: async () => false,
      status: async () => ({ check: { state: "ok", detail: "", models: [], checkedAt: 0 }, quota: null }),
      changed: () => {},
    });
    try {
      await (sharing as unknown as { purgeLent(id: string): Promise<void> }).purgeLent(shareId);
      assert.equal(existsSync(vibeTokensFile(profileHome)), false);
      assert.equal(existsSync(vibeAuthMechanismFile(profileHome)), false);
    } finally {
      await sharing.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
