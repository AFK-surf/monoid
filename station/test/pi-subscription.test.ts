// A Pi profile signed in to the Google AI Ultra plan (Pi 1.9.0's `google-ai-ultra` provider): the access it takes, the
// command a person is shown, the sign-in in a terminal of its own (against a stand-in `pi` saying what Pi 1.9.0 says),
// its check (`pi auth check`), its allowance, its sharing, and the failure that asks to sign in again.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type LoginJob, LoginManager, parse, piTooOld } from "../src/accounts/login.ts";
import { Accounts } from "../src/accounts/index.ts";
import { accessKinds, checkProfile, loginCommand, runtimesOf } from "../src/accounts/profiles.ts";
import { checkQuota } from "../src/accounts/quota.ts";
import { piHome } from "../src/agents/pi.ts";
import { profileRuntimes } from "../src/agents/profiles.ts";
import { failureOf } from "../src/agents/runtime.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import { platform, WINDOWS } from "../src/platform/index.ts";
import { shareRefusal } from "../src/share/index.ts";
import { Store } from "../src/store/store.ts";
import { exe, machine, temp, upon } from "./accounts-fakes.ts";

const NO_TERMINAL = WINDOWS && "no terminal to sign in in";

/// Its link as Pi 1.9.0 prints it: Google's, coming back to Pi's own loopback port, asking for the plan's allowance.
const LINK = "https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A4567%2Foauth2callback&response_type=code&scope=openid+email+profile+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgenerative-language.peruserquota&state=s1";
const SAID = [
  "Open this URL to sign in:",
  `  ${LINK}`,
  "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
  "  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services",
  "Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here: (http://127.0.0.1:4567/oauth2callback): ",
].join("\n");

/// A stand-in `pi`: what it was run with goes to $FAKE_DUMP; `auth check` answers by `<dir>/state`; `auth login` says
/// what Pi 1.9.0 says (an older Pi's refusal where $FAKE_PI is `old`), takes the final URL of this sign-in (`state=s1`).
const FAKE_PI = `#!/bin/sh
printf '%s\\n' "$*|$PI_CODING_AGENT_DIR|$PI_TELEMETRY|$PI_SKIP_VERSION_CHECK|\${GEMINI_API_KEY-unset}|\${PI_CODING_AGENT_SESSION_DIR-unset}" >> "\${FAKE_DUMP:-/dev/null}"
if [ "$1" = auth ] && [ "$2" = check ]; then
  case "$(cat "$PI_CODING_AGENT_DIR/state" 2>/dev/null)" in
    ready) echo '{"status":"ready","provider":"google-ai-ultra"}'; exit 0;;
    invalid) echo '{"status":"invalid","provider":"google-ai-ultra","reason":"refresh_failed"}'; exit 2;;
    old) echo '{"status":"not_ready","provider":"google-ai-ultra","reason":"provider_not_found"}'; exit 1;;
    broken) echo 'something broke' >&2; exit 3;;
  esac
  echo '{"status":"not_ready","provider":"google-ai-ultra","reason":"credentials_not_configured"}'; exit 1
fi
if [ "$FAKE_PI" = old ]; then echo 'Unknown provider "google-ai-ultra".' >&2; echo 'Providers: anthropic, google' >&2; exit 1; fi
cat <<'EOF'
${SAID}
EOF
IFS= read -r line
case "$line" in
  *state=s1*) mkdir -p "$PI_CODING_AGENT_DIR"; echo ready > "$PI_CODING_AGENT_DIR/state"; echo 'Google AI Ultra plan connected. Credentials saved to auth.json'; exit 0;;
esac
echo 'Failed to log in to Google AI Ultra: Sign-in state mismatch' >&2
exit 1
`;

const job = (): LoginJob => ({ profile: "p", runtime: "pi", state: "starting", url: null, userCode: null, error: null, startedAt: 0, expiresAt: 0 });

test("Pi takes the Google AI Ultra plan as its subscription, first; DeepSeek Harness still none", () => {
  assert.deepEqual(accessKinds("pi"), ["subscription", "opencode-go", "anthropic-api", "api-provider", "env"]);
  assert.deepEqual(accessKinds("dsh"), ["opencode-go", "anthropic-api", "api-provider", "env"]);
  assert.deepEqual(runtimesOf("subscription", "pi"), ["pi"]);
  assert.deepEqual(runtimesOf("subscription", "dsh"), []);
  assert.deepEqual(profileRuntimes({ id: "p", runtime: "pi", home: "/h", access: { kind: "subscription" } }), ["pi"]);
  assert.equal(loginCommand("pi", "/h"), `PI_CODING_AGENT_DIR=${piHome("/h")} pi auth login google-ai-ultra`);
});

test("Pi's sign-in is read off what it says: its link once it asks for the final URL, an older Pi's refusal", () => {
  const j = job();
  assert.equal(parse(j, SAID.slice(0, SAID.indexOf("Continue with"))), false, "not before it asks");
  assert.equal(parse(j, SAID), true);
  assert.deepEqual([j.state, j.url], ["needs_code", LINK]);
  const other = job();
  assert.equal(parse(other, SAID.replace("generative-language.peruserquota", "cloud-platform")), false, "another Google sign-in's link is not its");
  assert.equal(piTooOld('Unknown provider "google-ai-ultra".\nProviders: anthropic, google'), true);
  assert.equal(piTooOld("Provider google-ai-ultra not found"), true);
  assert.equal(piTooOld("Failed to log in to Google AI Ultra: Sign-in state mismatch"), false);
});

test("Pi's check says ready with the plan's models, signed out or invalid as a sign-in, an older Pi as one to update", async () => {
  const m = machine({ pi: FAKE_PI });
  const home = join(m.home, "profile");
  const dump = join(m.home, "dump");
  const env = { ...m.env, FAKE_DUMP: dump, GEMINI_API_KEY: "g", PI_CODING_AGENT_SESSION_DIR: "/s" };
  const check = () => checkProfile({ runtime: "pi", kind: "subscription", key: "", via: {}, home, env, machine: false, lang: "en" });
  const state = (s: string) => writeFileSync(join(piHome(home), "state"), s);
  const signedOut = await check();
  assert.deepEqual([signedOut.state, signedOut.detail, signedOut.models], ["login", tr("en", "station.profile.signedOut"), null]);
  mkdirSync(piHome(home), { recursive: true });
  state("ready");
  const ready = await check();
  assert.deepEqual([ready.state, ready.detail, ready.models], ["ok", tr("en", "station.profile.signedIn"), ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"]]);
  state("invalid");
  assert.equal((await check()).state, "login");
  state("old");
  const old = await check();
  assert.deepEqual([old.state, old.detail], ["failed", tr("en", "station.login.piTooOld")]);
  state("broken");
  const broken = await check();
  assert.equal(broken.state, "failed");
  assert.match(broken.detail, /something broke/);
  // Run in the profile's Pi directory, with no other directory or key.
  const runs = readFileSync(dump, "utf8").trim().split("\n");
  assert.ok(runs.every((l) => l === `auth check --provider google-ai-ultra --json|${piHome(home)}|0|1|unset|unset`), runs.join("\n"));
});

test("its allowance has nothing to read; it is never shared; its plan's sign-in running out asks to sign in again", async () => {
  const profile = { id: "p", runtime: "pi", home: "/h", access: { kind: "subscription" } } as never;
  const q = await checkQuota(profile, {}, undefined, undefined, "en");
  assert.deepEqual([q.state, q.detail], ["unsupported", tr("en", "station.quota.piUnsupported")]);
  assert.equal(shareRefusal({ id: "p", runtime: "pi", access: { kind: "subscription" } }), "a Google AI Ultra sign-in cannot be shared with other stations yet");
  assert.equal(shareRefusal({ id: "p", runtime: "pi", access: { kind: "opencode-go", key: "k" } }), null, "a key's is as before");
  assert.equal(failureOf("Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again."), "auth");
});

test("Pi's sign-in runs in a terminal of its own: the final URL pasted back is typed in, a wrong one fails with what Pi said, an older Pi says to update", { skip: NO_TERMINAL }, async () => {
  const m = machine({ pi: FAKE_PI });
  const home = join(m.home, "profile");
  const dump = join(m.home, "dump");
  let env: Record<string, string> = { ...m.env, FAKE_DUMP: dump, GEMINI_API_KEY: "g", PI_CODING_AGENT_DIR: "/mine" };
  const logins = new LoginManager(join(m.home, "data"), { claude: "claude", codex: "codex", pi: exe(join(m.bin, "pi")) }, () => env);
  const reached = (state: string) => upon((wake) => logins.changes(wake), () => (logins.get("p")?.state === state ? logins.get("p")! : undefined), state);
  try {
    await logins.start({ id: "p", runtime: "pi", home }, "en");
    assert.equal((await reached("needs_code")).url, LINK);
    await logins.submitCode("p", "http://127.0.0.1:4567/oauth2callback?state=other&code=c", "en");
    assert.match((await reached("failed")).error ?? "", /Failed to log in to Google AI Ultra: Sign-in state mismatch$/, "with what Pi said");
    await logins.start({ id: "p", runtime: "pi", home }, "en");
    await reached("needs_code");
    await logins.submitCode("p", " http://127.0.0.1:4567/oauth2callback?state=s1&code=c ", "en");
    await reached("done");
    assert.equal(readFileSync(join(piHome(home), "state"), "utf8").trim(), "ready", "signed in where its sessions read it");
    const runs = readFileSync(dump, "utf8").trim().split("\n");
    assert.ok(runs.every((l) => l === `auth login google-ai-ultra|${piHome(home)}|0|1|unset|unset`), runs.join("\n"));
    env = { ...env, FAKE_PI: "old" };
    await logins.start({ id: "p", runtime: "pi", home }, "en");
    assert.equal((await reached("failed")).error, tr("en", "station.login.piTooOld"));
  } finally {
    await logins.close();
  }
});

test("where there is no terminal for Pi's sign-in, it fails at once and says so", async () => {
  const terminal = platform.terminalSoon;
  platform.terminalSoon = async () => null;
  const logins = new LoginManager(temp("pi-no-terminal"), { claude: "claude", codex: "codex", pi: "pi" });
  try {
    const job = await logins.start({ id: "nt", runtime: "pi", home: join(temp("pi-no-terminal-home"), "h") }, "en");
    assert.deepEqual([job.state, job.error], ["failed", tr("en", "station.login.piNoTerminal")]);
  } finally {
    platform.terminalSoon = terminal;
    await logins.close();
  }
});

test("a Pi account through the accounts: `login.new` with runtime pi makes a Google AI Ultra plan profile, named so", { skip: NO_TERMINAL }, async () => {
  const m = machine({ pi: FAKE_PI });
  const dir = temp("pi-accounts");
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    loginCommands: { claude: "claude", codex: "codex", pi: exe(join(m.bin, "pi")) },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  const viewer = { email: "owner@example.com" } as never;
  accounts.start();
  try {
    const { id } = await accounts.newLogin({ runtime: "pi" }, viewer, "en");
    const asked = await upon((wake) => accounts.logins.changes(wake), () => (accounts.logins.get(id)?.state === "needs_code" ? accounts.logins.get(id)! : undefined), "its link");
    assert.equal(asked.url, LINK);
    const made = upon((wake) => config.listen(wake), () => (config.raw().profiles ?? [])[0], "the profile made");
    await accounts.logins.submitCode(id, "http://127.0.0.1:4567/oauth2callback?state=s1&code=c", "en");
    const profile = await made;
    assert.deepEqual([profile.runtime, profile.access, profile.name], ["pi", { kind: "subscription" }, tr(stationLang(), "station.profile.piSubscription")]);
    assert.equal(readFileSync(join(piHome(join(dir, profile.home)), "state"), "utf8").trim(), "ready", "its sign-in moved with its home");
  } finally {
    await accounts.close();
    store.close();
  }
});
