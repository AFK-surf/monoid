// Tests for zero-CDP X11PoolBrowser backend selection, launch arguments, xauth framing, and AccountBrowsers wiring.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccountBrowsers } from "../src/browser/account-browsers.ts";
import type { PoolBrowserEnd } from "../src/browser/pool-browser-wire.ts";
import type { PoolBrowserLike } from "../src/browser/pool-browser.ts";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { ACCOUNT_CHROME_ARGS } from "../src/browser/chrome.ts";
import { helperMessage } from "../src/screens/desktop.ts";
import {
  DEFAULT_POOL_NETNS_HELPER,
  X11PoolView,
  X11_POOL_PRIMARY_TAB,
  buildXauthBuffer,
  clampX11PoolSize,
  parsePoolBrowserBackend,
  poolBrowserPolicyDir,
  resolvePoolNetnsHelper,
  sanitizePoolCursorShape,
  shouldUseX11PoolBrowser,
  x11PoolChromiumArgs,
  x11PoolLaunchArgs,
  x11PoolOpenTabArgs,
  x11PoolScreenLinuxEnv,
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

// Note: `stillfail-screen-linux` currently emits `OUT_CURSOR` in H.264 mode (JPEG `OUT_CURSOR` emission is tracked in W1);
// this test verifies `X11PoolView`'s env sanitization, persistent `IN_INPUT`, and `OUT_CURSOR` protocol forwarding.
test("x11PoolScreenLinuxEnv strips Wayland env vars and X11PoolView speaks persistent IN_INPUT + OUT_CURSOR", { timeout: 5000 }, async () => {
  const sanitized = x11PoolScreenLinuxEnv(
    { PATH: "/usr/bin", XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", XAUTHORITY: "/old/xauth" },
    ":105",
    "/tmp/run/xauth",
  );
  assert.equal(sanitized.DISPLAY, ":105");
  assert.equal(sanitized.XAUTHORITY, "/tmp/run/xauth");
  assert.equal(sanitized.PATH, "/usr/bin");
  assert.equal("XDG_SESSION_TYPE" in sanitized, false);
  assert.equal("WAYLAND_DISPLAY" in sanitized, false);

  assert.equal(sanitizePoolCursorShape("pointer"), "pointer");
  assert.equal(sanitizePoolCursorShape("text"), "text");
  assert.equal(sanitizePoolCursorShape("not-allowed"), "not-allowed");
  assert.equal(sanitizePoolCursorShape("custom:0123456789abcdef"), "default");
  assert.equal(sanitizePoolCursorShape("INVALID SHAPE"), "default");
  assert.equal(sanitizePoolCursorShape(""), "default");

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const emitter = new EventEmitter();
  const fakeChild = Object.assign(emitter, {
    stdin,
    stdout,
    stderr: null,
    pid: 42424,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill() {
      if (!this.killed) {
        this.killed = true;
        this.exitCode = 0;
        emitter.emit("close", 0, null);
      }
      return true;
    },
  }) as unknown as ChildProcess;

  let spawnedBin = "";
  let spawnedArgs: string[] = [];
  let spawnedEnv: NodeJS.ProcessEnv = {};
  const jpeg = Buffer.from([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]);
  const framePayload = Buffer.alloc(9 + jpeg.length);
  framePayload[0] = 1;
  framePayload.writeBigUInt64BE(1234n, 1);
  jpeg.copy(framePayload, 9);

  let handshake: Record<string, unknown> | null = null;
  let inBuf = Buffer.alloc(0);
  const inputOps: Array<Record<string, unknown>> = [];
  const nextRequested = Promise.withResolvers<void>();
  stdin.on("data", (chunk: Buffer) => {
    inBuf = Buffer.concat([inBuf, chunk]);
    if (handshake === null) {
      const nl = inBuf.indexOf(0x0a);
      if (nl < 0) return;
      handshake = JSON.parse(inBuf.subarray(0, nl).toString("utf8"));
      inBuf = inBuf.subarray(nl + 1);
      // Emit OUT_INFO, OUT_CONFIG, and OUT_CURSOR right after receiving the handshake line.
      stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg", encoder: "JPEG (software)", regions: true }))));
      const cfg = Buffer.alloc(8);
      cfg.writeUInt32BE(1280, 0);
      cfg.writeUInt32BE(900, 4);
      stdout.write(helperMessage(2, cfg));
      stdout.write(helperMessage(6, Buffer.from(JSON.stringify({ x: 0.5, y: 0.5, shape: "pointer" }))));
    }
    while (inBuf.length >= 5) {
      const kind = inBuf[0]!;
      const len = inBuf.readUInt32BE(1);
      if (inBuf.length < 5 + len) break;
      const body = inBuf.subarray(5, 5 + len);
      inBuf = inBuf.subarray(5 + len);
      if (kind === 1) {
        // Respond to TO_HELPER.next (kind=1) with OUT_FRAME (kind=3), matching pull-based protocol.
        nextRequested.resolve();
        stdout.write(helperMessage(3, framePayload));
      } else if (kind === 3) {
        inputOps.push(JSON.parse(body.toString("utf8")));
      }
    }
  });

  const view = new X11PoolView({
    env: { PATH: "/usr/bin", XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":0" },
    display: ":105",
    xauthority: "/tmp/run/xauth",
    screen: { width: 1280, height: 900 },
    outSize: { width: 1280, height: 900 },
    now: () => 1000,
    used: () => {},
    onClose: () => {},
    screenLinuxBinary: "/fake/stillfail-screen-linux",
    startScreenLinux: (bin, args, env) => {
      spawnedBin = bin;
      spawnedArgs = args;
      spawnedEnv = env;
      return fakeChild;
    },
  });

  try {
    assert.equal(spawnedBin, "/fake/stillfail-screen-linux");
    assert.deepEqual(spawnedArgs, ["view"]);
    assert.equal(spawnedEnv.DISPLAY, ":105");
    assert.equal(spawnedEnv.XAUTHORITY, "/tmp/run/xauth");
    assert.equal("XDG_SESSION_TYPE" in spawnedEnv, false);
    assert.equal("WAYLAND_DISPLAY" in spawnedEnv, false);

    const cursors: string[] = [];
    view.watchCursor((shape) => cursors.push(shape));

    const frame = await view.next();
    await nextRequested.promise;
    assert.ok(frame);
    assert.deepEqual(Buffer.from(frame.data), jpeg);
    assert.equal(await view.cursorShape(), "pointer");
    assert.deepEqual(cursors, ["pointer"]);
    assert.deepEqual(handshake, { codec: "jpeg", maxWidth: 1280, maxHeight: 900, fps: 15 });

    // Send input ops and verify persistent IN_INPUT binary frames.
    await view.input({ t: "pointer", kind: "move", x: 0.25, y: 0.75, buttons: 0 });
    await view.input({ t: "pointer", kind: "down", x: 0.25, y: 0.75, buttons: 1 });
    await view.input({ t: "text", text: "ok" });

    assert.deepEqual(inputOps, [
      { op: "mouse", type: "move", x: 0.25, y: 0.75, button: 0 },
      { op: "mouse", type: "down", x: 0.25, y: 0.75, button: 0 },
      { op: "text", text: "ok" },
    ]);
  } finally {
    view.close();
  }
});

test("X11PoolBrowser anti-ban invariants preserve transparent pool-netns egress args and ACCOUNT_CHROME_ARGS", () => {
  const launch = x11PoolLaunchArgs({
    helper: "/usr/lib/monoid/pool-netns",
    uid: 1000,
    gid: 1000,
    proxySock: "/tmp/run/egress.sock",
    chromium: "/usr/bin/chromium",
    profile: "/home/monoid/acct/.stillfail-browser-profile",
    initialUrl: "https://claude.ai/oauth/authorize",
    display: ":101",
    xauthority: "/tmp/run/xauth",
    home: "/home/monoid",
    lang: "en_US.UTF-8",
    egressSourceIp: "203.0.113.10",
    egressDns: "1.1.1.1",
    callbackPort: 1455,
  });
  const sep = launch.args.indexOf("--");
  assert.ok(sep > 0);
  const helperArgs = launch.args.slice(0, sep);
  const chromeArgs = launch.args.slice(sep + 1);
  assert.ok(helperArgs.includes("--uid"));
  assert.ok(helperArgs.includes("--gid"));
  assert.ok(helperArgs.includes("--proxy-sock"));
  assert.ok(helperArgs.includes("--egress-source-ip"));
  assert.ok(helperArgs.includes("203.0.113.10"));
  assert.ok(helperArgs.includes("--egress-dns"));
  assert.ok(helperArgs.includes("1.1.1.1"));
  assert.ok(helperArgs.includes("--callback-port"));
  assert.ok(helperArgs.includes("1455"));
  assert.ok(helperArgs.includes("--watch-stdin"));
  assert.ok(!chromeArgs.some((a) => a.startsWith("--proxy-server")));
  assert.ok(!chromeArgs.some((a) => a.startsWith("--proxy-bypass-list")));
  assert.ok(!chromeArgs.some((a) => a.includes("--remote-debugging-port")));
  assert.ok(!chromeArgs.some((a) => a.includes("--remote-debugging-pipe")));
  assert.ok(!chromeArgs.some((a) => a.includes("--enable-automation")));
  for (const arg of ACCOUNT_CHROME_ARGS) {
    assert.ok(chromeArgs.includes(arg), `missing ACCOUNT_CHROME_ARGS entry: ${arg}`);
  }
});

test("X11PoolView handles close() and reduceFrameSize() before stillfail-screen-linux ready without leaking or spawning ffmpeg", { timeout: 5000 }, async () => {
  // 1. close() before OUT_INFO immediately destroys pending native child without leaking.
  const stdin1 = new PassThrough();
  const stdout1 = new PassThrough();
  const emitter1 = new EventEmitter();
  let killed1 = false;
  const fakeChild1 = Object.assign(emitter1, {
    stdin: stdin1,
    stdout: stdout1,
    stderr: null,
    pid: 42425,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill() {
      if (!killed1) {
        killed1 = true;
        this.killed = true;
        this.exitCode = 0;
        emitter1.emit("close", 0, null);
      }
      return true;
    },
  }) as unknown as ChildProcess;

  const view1 = new X11PoolView({
    env: { PATH: "/usr/bin", DISPLAY: ":106" },
    display: ":106",
    xauthority: "/tmp/run/xauth",
    screen: { width: 1280, height: 900 },
    outSize: { width: 1280, height: 900 },
    now: () => 1000,
    used: () => {},
    onClose: () => {},
    screenLinuxBinary: "/fake/stillfail-screen-linux",
    startScreenLinux: () => fakeChild1,
  });
  view1.close();
  assert.equal(killed1 || stdin1.writableEnded, true, "pending native child must be torn down on early close()");

  // 2. reduceFrameSize() before OUT_INFO shrinks outSize without spawning ffmpeg, then sends IN_BOUNDS (kind=8) once ready.
  const stdin2 = new PassThrough();
  const stdout2 = new PassThrough();
  const emitter2 = new EventEmitter();
  const fakeChild2 = Object.assign(emitter2, {
    stdin: stdin2,
    stdout: stdout2,
    stderr: null,
    pid: 42426,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill() {
      if (!this.killed) {
        this.killed = true;
        this.exitCode = 0;
        emitter2.emit("close", 0, null);
      }
      return true;
    },
  }) as unknown as ChildProcess;

  const boundsReceived = Promise.withResolvers<Record<string, unknown>>();
  let inBuf2 = Buffer.alloc(0);
  let sawHandshake2 = false;
  stdin2.on("data", (chunk: Buffer) => {
    inBuf2 = Buffer.concat([inBuf2, chunk]);
    if (!sawHandshake2) {
      const nl = inBuf2.indexOf(0x0a);
      if (nl < 0) return;
      sawHandshake2 = true;
      inBuf2 = inBuf2.subarray(nl + 1);
    }
    while (inBuf2.length >= 5) {
      const kind = inBuf2[0]!;
      const len = inBuf2.readUInt32BE(1);
      if (inBuf2.length < 5 + len) break;
      const body = inBuf2.subarray(5, 5 + len);
      inBuf2 = inBuf2.subarray(5 + len);
      if (kind === 8) boundsReceived.resolve(JSON.parse(body.toString("utf8")));
    }
  });

  const view2 = new X11PoolView({
    env: { PATH: "/usr/bin", DISPLAY: ":107" },
    display: ":107",
    xauthority: "/tmp/run/xauth",
    screen: { width: 1280, height: 900 },
    outSize: { width: 1280, height: 900 },
    now: () => 1000,
    used: () => {},
    onClose: () => {},
    screenLinuxBinary: "/fake/stillfail-screen-linux",
    startScreenLinux: () => fakeChild2,
  });
  try {
    // Call reduceFrameSize() BEFORE OUT_INFO arrives.
    view2.reduceFrameSize();
    stdout2.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg", encoder: "JPEG (software)", regions: true }))));
    const bounds = await boundsReceived.promise;
    assert.deepEqual(bounds, { maxWidth: 1024, maxHeight: 720 });
  } finally {
    view2.close();
  }
});

test("X11PoolView falls back seamlessly to ffmpeg on post-ready crash or stdin EPIPE and skips Ctrl+V if closed during xclip", { timeout: 5000 }, async () => {
  const makeFakeChild = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      stdin,
      stdout,
      stderr: null,
      pid: 42430,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      kill() {
        if (!this.killed) {
          this.killed = true;
          this.exitCode = 0;
          emitter.emit("close", 0, null);
        }
        return true;
      },
    }) as unknown as ChildProcess;
    return { child, stdin, stdout, emitter };
  };

  const fallbackJpeg = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);

  // 1. Post-ready crash: child exits after OUT_INFO while view.next() is pending -> no onClose, ffmpeg fallback serves frame.
  {
    const native = makeFakeChild();
    let ffmpegSpawns = 0;
    let onCloseCount = 0;
    const readySent = Promise.withResolvers<void>();
    native.stdin.on("data", (chunk: Buffer) => {
      if (chunk.includes(0x0a)) {
        native.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg" }))));
        readySent.resolve();
      }
    });
    const view = new X11PoolView({
      env: { PATH: "/usr/bin", DISPLAY: ":108" },
      display: ":108",
      xauthority: "/tmp/run/xauth",
      screen: { width: 1280, height: 900 },
      outSize: { width: 1280, height: 900 },
      now: () => 1000,
      used: () => {},
      onClose: () => { onCloseCount++; },
      screenLinuxBinary: "/fake/stillfail-screen-linux",
      startScreenLinux: () => native.child,
      spawnFfmpeg: () => {
        ffmpegSpawns++;
        const ff = makeFakeChild();
        queueMicrotask(() => ff.stdout.write(fallbackJpeg));
        return ff.child;
      },
    });
    try {
      await readySent.promise;
      const pendingFrame = view.next();
      // Crash native helper after ready while view.next() is awaiting.
      native.emitter.emit("close", 1, null);
      const frame = await pendingFrame;
      assert.equal(onCloseCount, 0, "post-ready crash must fall back instead of closing view");
      assert.equal(ffmpegSpawns, 1, "expected exactly one fallback ffmpeg spawn");
      assert.ok(frame);
      assert.deepEqual(Buffer.from(frame.data), fallbackJpeg);
    } finally {
      view.close();
    }
  }

  // 2. stdin EPIPE after ready triggers fail-open fallback without hanging next().
  {
    const native = makeFakeChild();
    let ffmpegSpawns = 0;
    let onCloseCount = 0;
    const readySent = Promise.withResolvers<void>();
    native.stdin.on("data", (chunk: Buffer) => {
      if (chunk.includes(0x0a)) {
        native.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg" }))));
        readySent.resolve();
      }
    });
    const view = new X11PoolView({
      env: { PATH: "/usr/bin", DISPLAY: ":109" },
      display: ":109",
      xauthority: "/tmp/run/xauth",
      screen: { width: 1280, height: 900 },
      outSize: { width: 1280, height: 900 },
      now: () => 1000,
      used: () => {},
      onClose: () => { onCloseCount++; },
      screenLinuxBinary: "/fake/stillfail-screen-linux",
      startScreenLinux: () => native.child,
      spawnFfmpeg: () => {
        ffmpegSpawns++;
        const ff = makeFakeChild();
        queueMicrotask(() => ff.stdout.write(fallbackJpeg));
        return ff.child;
      },
    });
    try {
      await readySent.promise;
      const pendingFrame = view.next();
      native.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      const frame = await pendingFrame;
      assert.equal(onCloseCount, 0, "stdin EPIPE must fall back instead of closing view");
      assert.equal(ffmpegSpawns, 1, "expected fallback ffmpeg after EPIPE");
      assert.ok(frame);
      assert.deepEqual(Buffer.from(frame.data), fallbackJpeg);
    } finally {
      view.close();
    }
  }

  // 3. Closing view while xclip is running during paste() must never send Ctrl+V after xclip exits.
  {
    const native = makeFakeChild();
    const xclipProc = makeFakeChild();
    const xclipStarted = Promise.withResolvers<void>();
    const inputOps: Array<Record<string, unknown>> = [];
    let inBuf = Buffer.alloc(0);
    let sawHandshake = false;
    native.stdin.on("data", (chunk: Buffer) => {
      inBuf = Buffer.concat([inBuf, chunk]);
      if (!sawHandshake) {
        const nl = inBuf.indexOf(0x0a);
        if (nl < 0) return;
        sawHandshake = true;
        inBuf = inBuf.subarray(nl + 1);
        native.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg" }))));
      }
      while (inBuf.length >= 5) {
        const kind = inBuf[0]!;
        const len = inBuf.readUInt32BE(1);
        if (inBuf.length < 5 + len) break;
        const body = inBuf.subarray(5, 5 + len);
        inBuf = inBuf.subarray(5 + len);
        if (kind === 3) inputOps.push(JSON.parse(body.toString("utf8")));
      }
    });
    const view = new X11PoolView({
      env: { PATH: "/usr/bin", DISPLAY: ":110" },
      display: ":110",
      xauthority: "/tmp/run/xauth",
      screen: { width: 1280, height: 900 },
      outSize: { width: 1280, height: 900 },
      now: () => 1000,
      used: () => {},
      onClose: () => {},
      screenLinuxBinary: "/fake/stillfail-screen-linux",
      startScreenLinux: () => native.child,
      spawnXclip: () => {
        xclipStarted.resolve();
        return xclipProc.child;
      },
    });
    const pastePromise = view.paste("secret-code");
    await xclipStarted.promise;
    view.close();
    xclipProc.emitter.emit("exit", 0, null);
    await pastePromise;
    assert.equal(
      inputOps.some((op) => op.op === "key" && op.evdev === 47),
      false,
      "must never send Ctrl+V after view.close() during xclip",
    );
  }

  // 4. Post-ready OUT_INFO {"error":"boom"} closes helper stdin, falls back to ffmpeg, and resolves pending next().
  {
    const native = makeFakeChild();
    let ffmpegSpawns = 0;
    let onCloseCount = 0;
    const readySent = Promise.withResolvers<void>();
    native.stdin.on("data", (chunk: Buffer) => {
      if (chunk.includes(0x0a)) {
        native.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg" }))));
        readySent.resolve();
      }
    });
    const view = new X11PoolView({
      env: { PATH: "/usr/bin", DISPLAY: ":111" },
      display: ":111",
      xauthority: "/tmp/run/xauth",
      screen: { width: 1280, height: 900 },
      outSize: { width: 1280, height: 900 },
      now: () => 1000,
      used: () => {},
      onClose: () => { onCloseCount++; },
      screenLinuxBinary: "/fake/stillfail-screen-linux",
      startScreenLinux: () => native.child,
      spawnFfmpeg: () => {
        ffmpegSpawns++;
        const ff = makeFakeChild();
        queueMicrotask(() => ff.stdout.write(fallbackJpeg));
        return ff.child;
      },
    });
    try {
      await readySent.promise;
      const pendingFrame = view.next();
      // Emit a second OUT_INFO with {error: "boom"} after ready.
      native.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ error: "boom", code: "capture" }))));
      const frame = await pendingFrame;
      assert.equal(onCloseCount, 0, "post-ready OUT_INFO error must fall back instead of closing view");
      assert.equal(native.stdin.writableEnded || native.child.killed, true, "helper stdin must be closed on post-ready OUT_INFO error");
      assert.equal(ffmpegSpawns, 1, "expected fallback ffmpeg after post-ready OUT_INFO error");
      assert.ok(frame);
      assert.deepEqual(Buffer.from(frame.data), fallbackJpeg);
    } finally {
      view.close();
    }
  }

  // 5. Pre-ready stdin EPIPE (before first OUT_INFO, without closing old helper stdout) falls back to ffmpeg immediately.
  {
    const native = makeFakeChild();
    // Override kill() so old helper stdout never emits "close" — HelperView.close() must reject ready immediately.
    native.child.kill = () => true;
    let ffmpegSpawns = 0;
    let onCloseCount = 0;
    const view = new X11PoolView({
      env: { PATH: "/usr/bin", DISPLAY: ":112" },
      display: ":112",
      xauthority: "/tmp/run/xauth",
      screen: { width: 1280, height: 900 },
      outSize: { width: 1280, height: 900 },
      now: () => 1000,
      used: () => {},
      onClose: () => { onCloseCount++; },
      screenLinuxBinary: "/fake/stillfail-screen-linux",
      startScreenLinux: () => native.child,
      spawnFfmpeg: () => {
        ffmpegSpawns++;
        const ff = makeFakeChild();
        queueMicrotask(() => ff.stdout.write(fallbackJpeg));
        return ff.child;
      },
    });
    try {
      const pendingFrame = view.next();
      // Emit EPIPE before any OUT_INFO arrives and without closing native.stdout.
      native.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      const frame = await pendingFrame;
      assert.equal(onCloseCount, 0, "pre-ready stdin EPIPE must fall back instead of closing view");
      assert.equal(ffmpegSpawns, 1, "expected immediate fallback ffmpeg without waiting for old stdout close");
      assert.ok(frame);
      assert.deepEqual(Buffer.from(frame.data), fallbackJpeg);
    } finally {
      view.close();
    }
  }

  // 6. xclip stdin EPIPE (both after cancelPaste and uncancelled) never throws uncaughtException.
  {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      // 6a: cancelPaste() before deferred write callback returns EPIPE -> resolves cleanly, zero KeyV, zero uncaughtException.
      const native = makeFakeChild();
      const inputOps: Array<Record<string, unknown>> = [];
      let inBuf = Buffer.alloc(0);
      let sawHandshake = false;
      native.stdin.on("data", (chunk: Buffer) => {
        inBuf = Buffer.concat([inBuf, chunk]);
        if (!sawHandshake) {
          const nl = inBuf.indexOf(0x0a);
          if (nl < 0) return;
          sawHandshake = true;
          inBuf = inBuf.subarray(nl + 1);
          native.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg" }))));
        }
        while (inBuf.length >= 5) {
          const kind = inBuf[0]!;
          const len = inBuf.readUInt32BE(1);
          if (inBuf.length < 5 + len) break;
          const body = inBuf.subarray(5, 5 + len);
          inBuf = inBuf.subarray(5 + len);
          if (kind === 3) inputOps.push(JSON.parse(body.toString("utf8")));
        }
      });

      const writeCbHolder: { cb: ((err?: Error | null) => void) | null } = { cb: null };
      const writeStarted = Promise.withResolvers<void>();
      const spawnDeferredXclip = () => {
        const emitter = new EventEmitter();
        const stdin = new Writable({
          write(_chunk, _enc, cb) {
            writeCbHolder.cb = cb;
            writeStarted.resolve();
          },
        });
        return Object.assign(emitter, {
          stdin,
          stdout: null,
          stderr: null,
          pid: 42450,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          killed: false,
          kill() {
            this.killed = true;
            return true;
          },
        }) as unknown as ChildProcess;
      };

      const viewA = new X11PoolView({
        env: { PATH: "/usr/bin", DISPLAY: ":113" },
        display: ":113",
        xauthority: "/tmp/run/xauth",
        screen: { width: 1280, height: 900 },
        outSize: { width: 1280, height: 900 },
        now: () => 1000,
        used: () => {},
        onClose: () => {},
        screenLinuxBinary: "/fake/stillfail-screen-linux",
        startScreenLinux: () => native.child,
        spawnXclip: spawnDeferredXclip,
      });
      try {
        const pA = viewA.paste("cancelled-secret");
        await writeStarted.promise;
        viewA.cancelPaste();
        writeCbHolder.cb?.(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        await pA;
        assert.equal(uncaught.length, 0, "cancelled xclip EPIPE must not raise uncaughtException");
        assert.equal(inputOps.some((op) => op.op === "key" && op.evdev === 47), false, "must not send KeyV");
      } finally {
        viewA.close();
      }

      // 6b: uncancelled xclip stdin EPIPE -> paste() rejects cleanly with EPIPE, zero uncaughtException.
      const nativeB = makeFakeChild();
      nativeB.stdin.on("data", (chunk: Buffer) => {
        if (chunk.includes(0x0a)) {
          nativeB.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "jpeg" }))));
        }
      });
      const writeCbHolderB: { cb: ((err?: Error | null) => void) | null } = { cb: null };
      const writeStartedB = Promise.withResolvers<void>();
      const viewB = new X11PoolView({
        env: { PATH: "/usr/bin", DISPLAY: ":114" },
        display: ":114",
        xauthority: "/tmp/run/xauth",
        screen: { width: 1280, height: 900 },
        outSize: { width: 1280, height: 900 },
        now: () => 1000,
        used: () => {},
        onClose: () => {},
        screenLinuxBinary: "/fake/stillfail-screen-linux",
        startScreenLinux: () => nativeB.child,
        spawnXclip: () => {
          const emitter = new EventEmitter();
          const stdin = new Writable({
            write(_chunk, _enc, cb) {
              writeCbHolderB.cb = cb;
              writeStartedB.resolve();
            },
          });
          return Object.assign(emitter, {
            stdin,
            stdout: null,
            stderr: null,
            pid: 42451,
            exitCode: null as number | null,
            signalCode: null as NodeJS.Signals | null,
            killed: false,
            kill() {
              this.killed = true;
              return true;
            },
          }) as unknown as ChildProcess;
        },
      });
      try {
        const pB = viewB.paste("fail-secret");
        await writeStartedB.promise;
        writeCbHolderB.cb?.(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        await assert.rejects(pB, /EPIPE/);
        assert.equal(uncaught.length, 0, "uncancelled xclip EPIPE must not raise uncaughtException");
      } finally {
        viewB.close();
      }
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }
});

test("X11PoolView negotiates H.264 (60fps, 2Mbps), recovers oversized frames via IN_RATE+IN_KEYFRAME, and fails open to ffmpeg JPEG", async () => {
  const makeFakeChild = () => {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      pid: 42500,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      kill() {
        this.killed = true;
        return true;
      },
    }) as unknown as ChildProcess;
    return { child, stdin, stdout, emitter };
  };

  // 1. H.264 negotiation: startup JSON, OUT_CONFIG (avcC), OUT_FRAME (IDR + P), IN_RATE + IN_KEYFRAME on reduceFrameSize.
  {
    const fake = makeFakeChild();
    const avcc = Buffer.from([0x01, 0x42, 0xc0, 0x1f, 0xff, 0xe1]);
    let startReq: Record<string, unknown> | null = null;
    const rates: number[] = [];
    let keyframes = 0;
    let nextCalls = 0;
    let inBuf: Buffer = Buffer.alloc(0);

    fake.stdin.on("data", (chunk: Buffer) => {
      inBuf = Buffer.concat([inBuf, chunk]);
      if (startReq === null) {
        const nl = inBuf.indexOf(0x0a);
        if (nl < 0) return;
        startReq = JSON.parse(inBuf.subarray(0, nl).toString("utf8"));
        inBuf = inBuf.subarray(nl + 1);
        fake.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ width: 1280, height: 900, codec: "h264", encoder: "OpenH264 (software)" }))));
      }
      while (inBuf.length >= 5) {
        const kind = inBuf[0]!;
        const len = inBuf.readUInt32BE(1);
        if (inBuf.length < 5 + len) break;
        const body = inBuf.subarray(5, 5 + len);
        inBuf = inBuf.subarray(5 + len);
        if (kind === 1) {
          nextCalls++;
          if (nextCalls === 1) {
            const cfg = Buffer.alloc(8 + avcc.length);
            cfg.writeUInt32BE(1280, 0);
            cfg.writeUInt32BE(900, 4);
            avcc.copy(cfg, 8);
            fake.stdout.write(helperMessage(2, cfg));
            const frame = Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 1]), Buffer.from([0, 0, 0, 2, 0x65, 0x88])]);
            fake.stdout.write(helperMessage(3, frame));
          } else {
            const frame = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 2]), Buffer.from([0, 0, 0, 2, 0x41, 0x9a])]);
            fake.stdout.write(helperMessage(3, frame));
          }
        } else if (kind === 2) {
          keyframes++;
        } else if (kind === 7 && body.length === 4) {
          rates.push(body.readUInt32BE(0));
        }
      }
    });

    const view = new X11PoolView({
      env: { PATH: "/usr/bin", DISPLAY: ":120" },
      display: ":120",
      xauthority: "/tmp/run/xauth",
      screen: { width: 1280, height: 900 },
      outSize: { width: 1280, height: 900 },
      now: () => 1000,
      used: () => {},
      onClose: () => {},
      h264: true,
      screenLinuxBinary: "/fake/stillfail-screen-linux",
      startScreenLinux: () => fake.child,
    });
    try {
      const f1 = await view.next();
      assert.deepEqual(startReq, { codec: "h264", maxWidth: 1280, maxHeight: 900, fps: 60, bitrate: 2_000_000 });
      assert.ok(f1);
      assert.equal(f1.key, true);
      assert.equal(f1.config?.codec, "h264");
      assert.equal(f1.config?.width, 1280);
      assert.equal(f1.config?.height, 900);
      assert.deepEqual(Buffer.from(f1.config?.description ?? []), avcc);
      assert.deepEqual(Buffer.from(f1.data), Buffer.from([0, 0, 0, 2, 0x65, 0x88]));

      const f2 = await view.next();
      assert.ok(f2);
      assert.equal(f2.key, false);

      // reduceFrameSize() in H.264 mode lowers bitrate via IN_RATE (0.7x, floor 400_000) and sends IN_KEYFRAME.
      view.reduceFrameSize();
      view.reduceFrameSize();
      for (let i = 0; i < 6; i++) view.reduceFrameSize();
      view.requestKeyframe();
      await new Promise((r) => setImmediate(r));
      assert.equal(rates[0], 1_400_000);
      assert.equal(rates[1], 980_000);
      assert.equal(rates[rates.length - 1], 400_000);
      assert.equal(keyframes, 9);
    } finally {
      view.close();
    }
  }

  // 2. Fail-open fallback: H.264 encoder init error falls back to ffmpeg MJPEG transparently.
  {
    const fakeNative = makeFakeChild();
    const fakeFfmpeg = makeFakeChild();
    let ffmpegStarted = false;
    fakeNative.stdin.on("data", (chunk: Buffer) => {
      if (chunk.includes(0x0a)) {
        fakeNative.stdout.write(helperMessage(1, Buffer.from(JSON.stringify({ error: "openh264 unavailable", code: "encoder" }))));
      }
    });
    const view = new X11PoolView({
      env: { PATH: "/usr/bin", DISPLAY: ":121" },
      display: ":121",
      xauthority: "/tmp/run/xauth",
      screen: { width: 1280, height: 900 },
      outSize: { width: 1280, height: 900 },
      now: () => 1000,
      used: () => {},
      onClose: () => {},
      h264: true,
      screenLinuxBinary: "/fake/stillfail-screen-linux",
      startScreenLinux: () => fakeNative.child,
      spawnFfmpeg: () => {
        ffmpegStarted = true;
        queueMicrotask(() => fakeFfmpeg.stdout.write(Buffer.from([0xff, 0xd8, 0xaa, 0xff, 0xd9])));
        return fakeFfmpeg.child;
      },
    });
    try {
      const f = await view.next();
      assert.equal(ffmpegStarted, true);
      assert.ok(f);
      assert.equal(f.config?.codec, "jpeg");
      assert.equal(f.config?.description, undefined);
      assert.deepEqual(Buffer.from(f.data), Buffer.from([0xff, 0xd8, 0xaa, 0xff, 0xd9]));
    } finally {
      view.close();
    }
  }
});
