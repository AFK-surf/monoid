import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import {
  VibeDriver,
  vibeHome,
  vibeInstructionsFile,
  vibeOptionCatalog,
  vibeProbeEnv,
  vibeScrubbed,
  vibeSessions,
  vibeTurnUsage,
  vibeVersionOk,
} from "../src/agents/vibe.ts";
import { fxContext, instructionsHash } from "../src/agents/fx.ts";
import { accessKinds } from "../src/accounts/profiles.ts";
import { LoginManager } from "../src/accounts/login.ts";
import { profileEnv, profileRuntimes } from "../src/agents/profiles.ts";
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
  const driver = new VibeDriver({ data });
  drivers.push(driver);
  return { options, events, driver, dump };
}

async function until(f: () => boolean | Promise<boolean>) {
  const end = Date.now() + 10_000;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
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
  assert.deepEqual(vibeProbeEnv(), { VIBE_ENABLE_TELEMETRY: "false", VIBE_ENABLE_UPDATE_CHECKS: "false", VIBE_ENABLE_AUTO_APPROVE: "true" });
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
  const { options, events, driver, dump } = setup({ MISTRAL_API_KEY: "profile-key-ignored-on-sub" });
  const session = await driver.open(options, (e) => events.push(e));
  const [first] = started(dump);
  assert.deepEqual(first.args, []);
  assert.deepEqual(first.env, {
    VIBE_HOME: vibeHome(options.profile.home),
    VIBE_ENABLE_TELEMETRY: "false",
    VIBE_ENABLE_UPDATE_CHECKS: "false",
    VIBE_ENABLE_AUTO_APPROVE: "true",
    MISTRAL_API_KEY: null,
    VIBE_ACTIVE_MODEL: null,
  });
  assert.deepEqual(sent(dump, "session/set_mode"), [{ sessionId: session.id(), modeId: "auto-approve" }]);
  await session.prompt("hello");
  await until(() => ended(events).length === 1);
  assert.deepEqual(ended(events)[0], { type: "turnEnded", outcome: { kind: "completed" } });
  assert.deepEqual(prompts(dump), [fxContext(options.instructions, "hello")]);
  await until(() => lines(join(vibeSessions(options.profile.home), `${session.id()}.jsonl`)).some((l) => l.type === "end"));
  const kept = lines(join(vibeSessions(options.profile.home), `${session.id()}.jsonl`));
  assert.deepEqual(kept.map((l) => l.type), ["session", "user", "assistant", "usage", "end"]);
  assert.deepEqual(kept[3].usage, { inputTokens: 2300, cacheReadTokens: 1200, cacheWriteTokens: 0, outputTokens: 420 });
  assert.equal(kept[3].context, 4096);
  assert.equal(kept[3].window, 131072);
  await until(() => existsSync(vibeInstructionsFile(options.profile.home, session.id())));
  assert.equal(readFileSync(vibeInstructionsFile(options.profile.home, session.id()), "utf8").trim(), instructionsHash(options.instructions));
  const sid = session.id();
  await session.dispose();

  // Resume with same instructions: no context resent; uses session/resume.
  const same = setup();
  const again = await same.driver.open({ ...options, profile: { ...options.profile, env: { ...(options.profile.env as Record<string, string>), FAKE_DUMP: same.dump } }, resume: sid }, (e) => same.events.push(e));
  assert.equal(again.id(), sid);
  assert.equal(sent(same.dump, "session/resume").length, 1);
  assert.equal(sent(same.dump, "session/load").length, 0);
  await again.prompt("follow up");
  await until(() => ended(same.events).length === 1);
  assert.deepEqual(prompts(same.dump), ["follow up"]);
  await again.dispose();
});

test("vibe model/thinking retune, catalog, version check, and auth failure classification", async () => {
  const { options, events, driver, dump } = setup();
  const session = await driver.open({ ...options, model: "mistral-large-latest", effort: "high" }, (e) => events.push(e));
  assert.deepEqual(sent(dump, "session/set_config_option").map((p) => [p.configId, p.value]), [
    ["model", "mistral-large-latest"],
    ["thinking", "high"],
  ]);
  assert.equal(session.retune!({ ...options, model: "devstral-2", effort: "medium" }), true);
  assert.equal(session.retune!({ ...options, model: "unknown-model" }), false);
  await session.prompt("hi");
  await until(() => ended(events).length === 1);
  await session.dispose();

  // Too old version rejected
  const old = setup({ FAKE_VIBE_VERSION: "3.2.3" });
  await assert.rejects(old.driver.open(old.options, () => {}), /3\.2\.4/);

  // Auth failure classified as auth
  const expired = setup({ FAKE_VIBE_FAIL: "1" });
  const s2 = await expired.driver.open(expired.options, (e) => expired.events.push(e));
  await s2.prompt("hi");
  await until(() => ended(expired.events).length === 1);
  assert.deepEqual(ended(expired.events)[0], {
    type: "turnEnded",
    outcome: { kind: "failed", reason: "auth", message: "Your Mistral sign-in has expired." },
  });
  await s2.dispose();
});

test("vibe delegated OIDC login flow via LoginManager writes credentials to VIBE_HOME", async () => {
  const home = join(data, "vibe-login-home");
  const states: string[] = [];
  let seenUrl: string | null = null;
  const logins = new LoginManager(
    join(data, "login-run"),
    { claude: "claude", codex: "codex", vibe: join(fakeDir, "vibe-acp") },
  );
  logins.changes((id) => {
    const job = logins.get(id);
    if (job) {
      states.push(job.state);
      if (job.url) seenUrl = job.url;
    }
  });
  try {
    await logins.start({ id: "vibe-sub", runtime: "vibe", home }, "en");
    await until(() => logins.get("vibe-sub")?.state === "done");
    assert.equal(seenUrl, "https://console.mistral.ai/auth/vibe?attempt=attempt-vibe-1");
    assert.equal(states.includes("needs_approval"), true);
    assert.equal(existsSync(join(vibeHome(home), "oidc_tokens.json")), true);
    assert.equal(existsSync(join(vibeHome(home), "auth_mechanism.json")), true);
  } finally {
    await logins.close();
  }
});
