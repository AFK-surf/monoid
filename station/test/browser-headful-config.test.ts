// Browser headless / binary configuration resolution, headful window size args,
// and AccountBrowsers config forwarding (chrome.ts, account-browsers.ts).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AccountBrowsers } from "../src/browser/account-browsers.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import { type ChromeHost, type Running, chromeArgs, chromeHost, chromeLaunchCommand, headfulAgent, parseHeadlessEnv, resolveBrowserSettings } from "../src/browser/chrome.ts";

const dirs: string[] = [];
const scratch = (name = "browser-headful-cfg-") => {
  const d = mkdtempSync(join(tmpdir(), name));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("parseHeadlessEnv handles booleans, case, whitespace, and invalid values", () => {
  assert.equal(parseHeadlessEnv(undefined), undefined);
  assert.equal(parseHeadlessEnv(""), undefined);
  assert.equal(parseHeadlessEnv("   "), undefined);
  assert.equal(parseHeadlessEnv("maybe"), undefined);
  assert.equal(parseHeadlessEnv("2"), undefined);

  for (const falsy of ["0", "false", "no", " FALSE ", "No", "\t0\n"]) {
    assert.equal(parseHeadlessEnv(falsy), false, JSON.stringify(falsy));
  }
  for (const truthy of ["1", "true", "yes", " TRUE ", "Yes", "\t1\n"]) {
    assert.equal(parseHeadlessEnv(truthy), true, JSON.stringify(truthy));
  }
});

test("resolveBrowserSettings applies config > STILLFAIL_BROWSER_HEADLESS > default true and trims binary", () => {
  // Default when neither config nor env is set.
  assert.deepEqual(resolveBrowserSettings(undefined, {}), { headless: true });
  assert.deepEqual(resolveBrowserSettings({}, {}), { headless: true });
  assert.equal("binary" in resolveBrowserSettings({}, {}), false);

  // Explicit config.browser.headless wins over env.
  assert.deepEqual(resolveBrowserSettings({ browser: { headless: false } }, { STILLFAIL_BROWSER_HEADLESS: "true" }), { headless: false });
  assert.deepEqual(resolveBrowserSettings({ browser: { headless: true } }, { STILLFAIL_BROWSER_HEADLESS: "0" }), { headless: true });

  // Env applies when config.browser.headless is absent or not a boolean.
  assert.deepEqual(resolveBrowserSettings({}, { STILLFAIL_BROWSER_HEADLESS: "false" }), { headless: false });
  assert.deepEqual(resolveBrowserSettings({ browser: { headless: "false" } }, { STILLFAIL_BROWSER_HEADLESS: "NO" }), { headless: false });
  assert.deepEqual(resolveBrowserSettings({ browser: {} }, { STILLFAIL_BROWSER_HEADLESS: " 1 " }), { headless: true });

  // Invalid or blank env falls back to default true.
  assert.deepEqual(resolveBrowserSettings({}, { STILLFAIL_BROWSER_HEADLESS: "" }), { headless: true });
  assert.deepEqual(resolveBrowserSettings({}, { STILLFAIL_BROWSER_HEADLESS: "invalid" }), { headless: true });

  // Binary trimming and blank/non-string ignoring.
  assert.deepEqual(resolveBrowserSettings({ browser: { binary: "  /usr/bin/google-chrome-stable  ", headless: false } }, {}), {
    binary: "/usr/bin/google-chrome-stable",
    headless: false,
  });
  assert.deepEqual(resolveBrowserSettings({ browser: { binary: "   " } }, {}), { headless: true });
  assert.equal("binary" in resolveBrowserSettings({ browser: { binary: "   " } }, {}), false);
  assert.equal("binary" in resolveBrowserSettings({ browser: { binary: 123 } }, {}), false);
});

test("chromeArgs headful includes --no-startup-window and --window-size=1280,900 without headless or user-agent override", () => {
  const headful = chromeArgs({ profile: "/d/browser/profile", port: 0, headless: false });
  assert.ok(headful.includes("--no-startup-window"));
  assert.ok(headful.includes("--window-size=1280,900"));
  assert.ok(!headful.some((a) => a.startsWith("--headless")));
  assert.ok(!headful.some((a) => a.startsWith("--user-agent=")));
  assert.ok(!headful.some((a) => a.startsWith("--force-device-scale-factor")));
  assert.ok(!headful.some((a) => a.startsWith("--screen-info")));

  const headless = chromeArgs({ profile: "/d/browser/profile", port: 0, headless: true });
  assert.ok(headless.includes("--headless=new"));
  assert.ok(headless.includes("--window-size=1280,900"));
  assert.ok(headless.includes("--force-device-scale-factor=2"));
  assert.ok(headless.includes("--screen-info={2880x1800}"));
  assert.ok(!headless.includes("--no-startup-window"));

  // Anti-bot hard invariants & interactive account launch priority (no nice 10).
  assert.ok(headful.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(headless.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(!headful.includes("--enable-automation") && !headless.includes("--enable-automation"));
  assert.ok(!headful.includes("--remote-debugging-pipe") && !headless.includes("--remote-debugging-pipe"));
  assert.equal(headfulAgent("Mozilla/5.0 HeadlessChrome/156.0.0.0 Safari/537.36").includes("HeadlessChrome"), false);

  const [interactiveCmd, interactiveArgs] = chromeLaunchCommand("/usr/bin/google-chrome", headless, false);
  assert.equal(interactiveCmd, "/usr/bin/google-chrome", "interactive account/login Chrome must not be downgraded with nice");
  assert.deepEqual(interactiveArgs, headless);
});

test("AccountBrowsers forwards dynamic browser() settings to chrome host on each start", async () => {
  const dir = scratch();
  const home = join(dir, "home-alice");
  mkdirSync(home, { recursive: true });

  const seen: { dir: string; profile: string; binary?: string; headless?: boolean }[] = [];
  let currentConfig: Record<string, unknown> = { browser: { binary: "/usr/bin/google-chrome-stable", headless: false } };
  let currentEnv: NodeJS.ProcessEnv = {};

  const makeFakeHost = (o: { dir: string; profile: string; binary?: string; headless?: boolean }): ChromeHost => {
    seen.push({ ...o });
    let alive = false;
    let seq = 0;
    const running = (): Running => ({
      pid: null,
      started: null,
      port: 9444,
      ws: `ws://127.0.0.1:9444/devtools/browser/${seq}`,
      binary: o.binary ?? "chrome",
      headless: o.headless ?? true,
      userAgent: "UA",
    });
    return {
      async find() {
        return alive ? running() : null;
      },
      async launch() {
        alive = true;
        return running();
      },
      async kill() {
        alive = false;
      },
      async holders() {
        return alive ? [1] : [];
      },
      async connect(): Promise<Cdp> {
        const listeners = new Set<(e: CdpEvent) => void>();
        let end!: () => void;
        const closed = new Promise<void>((r) => (end = r));
        return {
          closed,
          async send(method: string, params?: { url?: string; browserContextId?: string }) {
            if (method === "Target.getBrowserContexts") return { defaultBrowserContextId: "DEFAULT", browserContextIds: [] };
            if (method === "Target.getTargets") return { targetInfos: [] };
            if (method === "Target.createTarget") {
              const targetId = `T${++seq}`;
              // Chrome announces the new tab after answering. Without that event each open waits for Tabs.arrived's deadline.
              const targetInfo = { ...params, targetId, type: "page", title: "", attached: false };
              setImmediate(() => {
                for (const listener of listeners) listener({ method: "Target.targetCreated", params: { targetInfo } });
              });
              return { targetId };
            }
            if (method === "Target.attachToTarget") return { sessionId: `S${seq}` };
            if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "A1" };
            if (method === "WebAuthn.getCredentials") return { credentials: [] };
            if (method === "Browser.close") {
              alive = false;
              return {};
            }
            return {};
          },
          on(listener: (e: CdpEvent) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          close() {
            end();
          },
        };
      },
    };
  };

  const accounts = new AccountBrowsers({
    dir: join(dir, "accounts"),
    chrome: makeFakeHost,
    browser: () => resolveBrowserSettings(currentConfig, currentEnv),
  });

  const first = await accounts.open(home, "gen-1", "https://example.com/login", { workspace: "ws-1" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.binary, "/usr/bin/google-chrome-stable");
  assert.equal(seen[0]?.headless, false);
  await accounts.close(first.browser);

  // Update config/env before next start to verify per-start evaluation.
  currentConfig = {};
  currentEnv = { STILLFAIL_BROWSER_HEADLESS: "0" };
  const second = await accounts.open(home, "gen-2", "https://example.com/login", { workspace: "ws-1" });
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.binary, undefined);
  assert.equal(seen[1]?.headless, false);
  await accounts.close(second.browser);

  // Env unset -> default true.
  currentEnv = {};
  const third = await accounts.open(home, "gen-3", "https://example.com/login", { workspace: "ws-1" });
  assert.equal(seen.length, 3);
  assert.equal(seen[2]?.binary, undefined);
  assert.equal(seen[2]?.headless, true);
  await accounts.closeAll();
});

test("chromeHost re-evaluates resolve() on each installed() and launch() call", async () => {
  const dir = scratch("chrome-resolve-");
  let current: { binary?: string; headless?: boolean } = {
    binary: join(dir, "missing-chrome-1"),
    headless: false,
  };
  let calls = 0;
  const host = chromeHost({
    dir,
    startMs: 500,
    resolve: () => {
      calls++;
      return current;
    },
  });

  assert.equal(host.installed?.(), true);
  await assert.rejects(() => host.launch(), /missing-chrome-1/);

  current = { binary: join(dir, "missing-chrome-2"), headless: true };
  assert.equal(host.installed?.(), true);
  await assert.rejects(() => host.launch(), /missing-chrome-2/);
  assert.ok(calls >= 5, `expected resolve() to be called on init, installed(), and each launch(); got ${calls}`);
});
