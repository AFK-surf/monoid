// Tests for zero-CDP X11PoolBrowser backend selection, launch arguments, xauth framing, and AccountBrowsers wiring.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccountBrowsers } from "../src/browser/account-browsers.ts";
import type { PoolBrowserEnd } from "../src/browser/pool-browser-wire.ts";
import type { PoolBrowserLike } from "../src/browser/pool-browser.ts";
import {
  DEFAULT_POOL_NETNS_HELPER,
  X11_POOL_PRIMARY_TAB,
  buildXauthBuffer,
  clampX11PoolSize,
  parsePoolBrowserBackend,
  poolBrowserPolicyDir,
  resolvePoolNetnsHelper,
  shouldUseX11PoolBrowser,
  x11PoolChromiumArgs,
  x11PoolLaunchArgs,
  x11PoolOpenTabArgs,
} from "../src/browser/pool-x11-browser.ts";

test("parsePoolBrowserBackend and resolvePoolNetnsHelper normalize env settings", () => {
  assert.equal(parsePoolBrowserBackend(undefined), "auto");
  assert.equal(parsePoolBrowserBackend(""), "auto");
  assert.equal(parsePoolBrowserBackend("auto"), "auto");
  assert.equal(parsePoolBrowserBackend("  X11 "), "x11");
  assert.equal(parsePoolBrowserBackend("CDP"), "cdp");
  assert.equal(parsePoolBrowserBackend("unknown"), "auto");

  assert.equal(resolvePoolNetnsHelper({}), DEFAULT_POOL_NETNS_HELPER);
  assert.equal(resolvePoolNetnsHelper({ STILLFAIL_POOL_NETNS_HELPER: " /opt/bin/pool-netns " }), "/opt/bin/pool-netns");
});

test("shouldUseX11PoolBrowser enforces fail-safe auto probing and legacy passkey fallback", async () => {
  const okDeps = {
    os: "linux",
    env: {},
    uid: 1000,
    gid: 1000,
    binary: "/usr/bin/chromium",
    isExecutable: async () => true,
    isDirectory: async () => true,
    sudoOk: async () => true,
    findTool: async () => "/usr/bin/tool",
    readPasskeys: async () => [],
  };

  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", okDeps), true);
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, env: { STILLFAIL_POOL_BROWSER_BACKEND: "cdp" } }), false);
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, os: "macos", env: { STILLFAIL_POOL_BROWSER_BACKEND: "x11" } }), true);

  // Non-Linux falls back to CDP in auto mode.
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, os: "macos" }), false);
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, os: "windows" }), false);

  // Missing helper, missing sudo, or root uid/gid (pool-netns refuses --uid 0 / --gid 0) falls back to CDP.
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, isExecutable: async () => false }), false);
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, sudoOk: async () => false }), false);
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, uid: 0 }), false);
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, gid: 0 }), false);

  // Missing any required X11 tool falls back to CDP.
  for (const missing of ["Xvfb", "openbox", "ffmpeg", "xdotool", "xclip"]) {
    assert.equal(
      await shouldUseX11PoolBrowser("/tmp/profile", {
        ...okDeps,
        findTool: async (name) => (name === missing ? null : `/usr/bin/${name}`),
      }),
      false,
      `missing ${missing}`,
    );
  }

  // Non-empty or unreadable legacy passkeys must fall back to CDP (never silently drop passkeys).
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, readPasskeys: async () => [{ credentialId: "pk-1" }] }), false);
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, readPasskeys: async () => null }), false);

  // Supported Chrome/Chromium binaries require their managed policy directory to exist; unsupported browsers fall back to CDP.
  assert.equal(poolBrowserPolicyDir("/usr/bin/google-chrome-stable"), "/etc/opt/chrome/policies/managed");
  assert.equal(poolBrowserPolicyDir("/usr/bin/google-chrome"), "/etc/opt/chrome/policies/managed");
  assert.equal(poolBrowserPolicyDir("/opt/google/chrome/chrome"), "/etc/opt/chrome/policies/managed");
  assert.equal(poolBrowserPolicyDir("/usr/bin/chromium"), "/etc/chromium/policies/managed");
  assert.equal(poolBrowserPolicyDir("/usr/bin/chromium-browser"), "/etc/chromium/policies/managed");
  assert.equal(poolBrowserPolicyDir("/usr/bin/microsoft-edge"), null);
  assert.equal(poolBrowserPolicyDir(""), null);

  assert.equal(
    await shouldUseX11PoolBrowser("/tmp/profile", {
      ...okDeps,
      binary: "/usr/bin/google-chrome-stable",
      isDirectory: async (p) => p === "/etc/opt/chrome/policies/managed",
    }),
    true,
  );
  assert.equal(
    await shouldUseX11PoolBrowser("/tmp/profile", {
      ...okDeps,
      binary: "/usr/bin/google-chrome-stable",
      isDirectory: async () => false,
    }),
    false,
  );
  assert.equal(
    await shouldUseX11PoolBrowser("/tmp/profile", {
      ...okDeps,
      binary: "/usr/bin/google-chrome-stable",
      isDirectory: async (p) => p === "/etc/chromium/policies/managed",
    }),
    false,
  );
  assert.equal(
    await shouldUseX11PoolBrowser("/tmp/profile", {
      ...okDeps,
      binary: "/usr/bin/chromium",
      isDirectory: async (p) => p === "/etc/chromium/policies/managed",
    }),
    true,
  );
  assert.equal(
    await shouldUseX11PoolBrowser("/tmp/profile", {
      ...okDeps,
      binary: "/usr/bin/chromium",
      isDirectory: async () => false,
    }),
    false,
  );
  assert.equal(
    await shouldUseX11PoolBrowser("/tmp/profile", {
      ...okDeps,
      binary: "/usr/bin/chromium",
      isDirectory: async (p) => p === "/etc/opt/chrome/policies/managed",
    }),
    false,
  );
  assert.equal(await shouldUseX11PoolBrowser("/tmp/profile", { ...okDeps, binary: "/usr/bin/microsoft-edge" }), false);
  assert.equal(
    await shouldUseX11PoolBrowser("/tmp/profile", {
      ...okDeps,
      binary: "/usr/bin/microsoft-edge",
      env: { STILLFAIL_POOL_BROWSER_BACKEND: "x11" },
    }),
    true,
  );
});

test("X11PoolBrowser launch and openTab command lines never pass --remote-debugging-port", () => {
  const profile = "/home/monoid/acct/.stillfail-browser-profile";
  const initialUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test";
  const chromeArgs = x11PoolChromiumArgs(profile, initialUrl);
  assert.ok(!chromeArgs.some((a) => a.includes("--remote-debugging-port")), "must never pass --remote-debugging-port");
  assert.ok(!chromeArgs.some((a) => a.includes("--remote-debugging-pipe")), "must never pass --remote-debugging-pipe");
  assert.ok(!chromeArgs.some((a) => a.includes("--enable-automation")), "must never pass --enable-automation");
  assert.ok(chromeArgs.includes(`--user-data-dir=${profile}`));
  assert.ok(chromeArgs.includes("--proxy-server=@POOL_PROXY_URL@"));
  assert.ok(chromeArgs.includes("--proxy-bypass-list=<-loopback>"));
  assert.ok(chromeArgs.includes("--window-position=0,0"));
  assert.ok(chromeArgs.includes("--window-size=1280,900"));
  assert.ok(chromeArgs.includes("--no-first-run"));
  assert.ok(chromeArgs.includes("--no-default-browser-check"));
  assert.ok(chromeArgs.includes("--disable-background-timer-throttling"));
  assert.equal(chromeArgs[chromeArgs.length - 1], initialUrl);

  const launch = x11PoolLaunchArgs({
    helper: "/usr/lib/monoid/pool-netns",
    uid: 1000,
    gid: 1000,
    proxySock: "/tmp/run/egress.sock",
    chromium: "/usr/bin/chromium",
    profile,
    initialUrl,
    display: ":100",
    xauthority: "/tmp/run/xauth",
    home: "/home/monoid",
    lang: "en_US.UTF-8",
  });
  assert.equal(launch.program, "sudo");
  assert.deepEqual(launch.args.slice(0, 19), [
    "-n",
    "/usr/lib/monoid/pool-netns",
    "--uid",
    "1000",
    "--gid",
    "1000",
    "--proxy-sock",
    "/tmp/run/egress.sock",
    "--watch-stdin",
    "--env",
    "DISPLAY=:100",
    "--env",
    "XAUTHORITY=/tmp/run/xauth",
    "--env",
    "HOME=/home/monoid",
    "--env",
    "LANG=en_US.UTF-8",
    "--",
    "/usr/bin/chromium",
  ]);
  assert.ok(!launch.args.some((a) => a.includes("--remote-debugging-port")));

  const openTab = x11PoolOpenTabArgs({
    helper: "/usr/lib/monoid/pool-netns",
    uid: 1000,
    gid: 1000,
    chromium: "/usr/bin/chromium",
    profile,
    url: "https://mail.example.com/magic",
    display: ":100",
    xauthority: "/tmp/run/xauth",
    home: "/home/monoid",
    lang: "en_US.UTF-8",
  });
  assert.equal(openTab.program, "sudo");
  assert.deepEqual(openTab.args, [
    "-n",
    "/usr/lib/monoid/pool-netns",
    "--uid",
    "1000",
    "--gid",
    "1000",
    "--no-policy",
    "--env",
    "DISPLAY=:100",
    "--env",
    "XAUTHORITY=/tmp/run/xauth",
    "--env",
    "HOME=/home/monoid",
    "--env",
    "LANG=en_US.UTF-8",
    "--",
    "/usr/bin/chromium",
    `--user-data-dir=${profile}`,
    "https://mail.example.com/magic",
  ]);
  assert.ok(!openTab.args.some((a) => a.includes("--remote-debugging-port")));
  assert.ok(!openTab.args.includes("--proxy-sock"));
});

test("buildXauthBuffer writes valid FamilyLocal and FamilyWild MIT-MAGIC-COOKIE-1 entries and clampX11PoolSize aligns even", () => {
  const cookie = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const buf = buildXauthBuffer("pool-host", 107, cookie);
  assert.equal(buf.readUInt16BE(0), 256); // FamilyLocal
  assert.ok(buf.includes(Buffer.from("MIT-MAGIC-COOKIE-1", "ascii")));
  assert.ok(buf.includes(cookie));
  // Second entry starts with FamilyWild (0xffff).
  assert.ok(buf.includes(Buffer.from([0xff, 0xff, 0x00, 0x00])));

  assert.deepEqual(clampX11PoolSize(1281, 901), { width: 1280, height: 900 });
  assert.deepEqual(clampX11PoolSize(4000, 3000), { width: 1280, height: 900 });
  assert.deepEqual(clampX11PoolSize(1100, 700), { width: 994, height: 700 });
  assert.deepEqual(clampX11PoolSize(900, 900), { width: 900, height: 632 });
  assert.deepEqual(clampX11PoolSize(100, 100), { width: 360, height: 252 });
});

test("AccountBrowsers routes pool sign-in to zero-CDP X11 backend when selected, capturing callback askedUrl and cleaning up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acct-x11-pool-"));
  const home = join(dir, "acct-home");
  await mkdir(home, { recursive: true });
  let startedUrl = "";
  let stoppedReason: PoolBrowserEnd | null = null;
  let noteReq: ((u: string) => void) | null = null;

  const accounts = new AccountBrowsers({
    dir: join(dir, "runs"),
    browser: () => ({ binary: "/usr/bin/chromium", headless: false }),
    x11Pool: ({ noteRequest }) => {
      noteReq = noteRequest;
      let isOpen = false;
      const fake: PoolBrowserLike & { stop(reason: PoolBrowserEnd): Promise<void> } = {
        get open() { return isOpen; },
        async start(url: string) {
          startedUrl = url;
          isOpen = true;
          return X11_POOL_PRIMARY_TAB;
        },
        tabs() { return { active: X11_POOL_PRIMARY_TAB, tabs: [{ id: X11_POOL_PRIMARY_TAB, host: "", title: "Sign in", primary: true }] }; },
        watch() { return () => {}; },
        async openTab() {},
        switchTab() {},
        async closeTab() {},
        async state() { return { tabId: X11_POOL_PRIMARY_TAB, host: "", title: "Sign in", canBack: true, canForward: true, loading: false }; },
        async navigate() {},
        async view() { throw new Error("not used"); },
        close(reason: PoolBrowserEnd) { isOpen = false; stoppedReason = reason; },
        detach() { isOpen = false; },
        async stop(reason: PoolBrowserEnd) { isOpen = false; stoppedReason = reason; },
      };
      return fake;
    },
  });

  try {
    const opened = await accounts.open(home, "gen-1", "https://accounts.google.com/o/oauth2/v2/auth", { pool: true });
    assert.equal(opened.targetId, X11_POOL_PRIMARY_TAB);
    assert.equal(startedUrl, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.ok(opened.browser.browser.poolBrowser(X11_POOL_PRIMARY_TAB)?.open);

    noteReq!("http://localhost:7887/callback?error=access_denied&error_description=account_on_hold");
    // Sticky callback defense-in-depth: a later /favicon.ico must never overwrite a recorded OAuth callback URL.
    noteReq!("http://localhost:7887/favicon.ico");
    assert.equal(
      opened.browser.browser.askedUrl(X11_POOL_PRIMARY_TAB),
      "http://localhost:7887/callback?error=access_denied&error_description=account_on_hold",
    );

    await accounts.close(opened.browser);
    assert.equal(stoppedReason, "cancelled");
  } finally {
    await accounts.closeAll();
    await rm(dir, { recursive: true, force: true });
  }
});
