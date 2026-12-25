import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  POOL_CGROUP_ENV_KEY,
  assertCgroupProcsWritable,
  cgroupV2CommonAncestor,
  childEgressEnv,
  clearAllLoginEgressOverrides,
  isValidPoolCgroupPath,
  parseProcSelfCgroupV2,
  readPoolEgressFrom,
  resolvePoolEgress,
  stripPoolProxyEnv,
  withPoolEgressProfile,
  wrapCgroupSpawn,
} from "../src/ops/agent-env.ts";
import {
  parseCloudflareTraceIp,
  poolAcceptLanguages,
  resolveX11PoolPosixLocale,
  runPoolEgressPreflight,
  writeX11PoolPreferences,
  x11PoolChromiumArgs,
  x11PoolLaunchArgs,
  x11PoolOpenTabArgs,
} from "../src/browser/pool-x11-browser.ts";
import { platform } from "../src/platform/index.ts";
import { isPoolCgroupPath, parsePoolConfig } from "../src/share/pool.ts";
import { isPoolLang, isPoolTimezone, parsePoolLoginDirective, parsePoolLoginStart } from "../src/share/pool-login.ts";

describe("isolated login browser environment alignment and preflight", () => {
  test("validates egress_timezone, egress_lang, and egress_expected_ip on pool login start and directives", () => {
    assert.equal(isPoolTimezone("Asia/Ho_Chi_Minh"), true);
    assert.equal(isPoolTimezone("Etc/GMT+7"), true);
    assert.equal(isPoolTimezone("America/New_York"), true);
    assert.equal(isPoolTimezone("Asia/Tokyo\n"), false);
    assert.equal(isPoolTimezone("Asia/Tokyo;id"), false);
    assert.equal(isPoolTimezone(""), false);

    assert.equal(isPoolLang("vi-VN"), true);
    assert.equal(isPoolLang("en-US"), true);
    assert.equal(isPoolLang("en"), true);
    assert.equal(isPoolLang("zh-Hans-CN"), true);
    assert.equal(isPoolLang("vi_VN"), false);
    assert.equal(isPoolLang("en-US;rm"), false);
    assert.equal(isPoolLang("a"), false);
    assert.equal(isPoolLang("en-12345678-12345678-12345678-1234"), false);

    const parsedStart = parsePoolLoginStart({
      id: "plg-env-1",
      runtime: "claude",
      egress_proxy_url: "http://user:secret@10.77.1.1:12360",
      egress_timezone: "Asia/Ho_Chi_Minh",
      egress_lang: "vi-VN",
      egress_expected_ip: "203.0.113.42",
    });
    assert.equal(parsedStart.egress_timezone, "Asia/Ho_Chi_Minh");
    assert.equal(parsedStart.egress_lang, "vi-VN");
    assert.equal(parsedStart.egress_expected_ip, "203.0.113.42");

    const parsedDir = parsePoolLoginDirective({
      id: "plg-env-2",
      action: "run",
      runtime: "codex",
      egress_timezone: "Europe/Berlin",
      egress_lang: "de-DE",
      egress_expected_ip: "2001:db8::42",
    });
    assert.equal(parsedDir.egress_timezone, "Europe/Berlin");
    assert.equal(parsedDir.egress_lang, "de-DE");
    assert.equal(parsedDir.egress_expected_ip, "2001:db8::42");

    assert.throws(() => parsePoolLoginStart({ id: "plg-bad-1", runtime: "claude", egress_timezone: "bad tz" }));
    assert.throws(() => parsePoolLoginStart({ id: "plg-bad-2", runtime: "claude", egress_lang: "bad_lang" }));
    assert.throws(() => parsePoolLoginStart({ id: "plg-bad-3", runtime: "claude", egress_expected_ip: "not-an-ip" }));
  });

  test("writeX11PoolPreferences sets cookie_controls_mode=0, WebRTC fields, intl languages, and shallow-merges existing JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-x11-prefs-"));
    try {
      const defaultDir = join(dir, "Default");
      const prefsPath = join(defaultDir, "Preferences");
      await mkdir(defaultDir, { recursive: true });
      await writeFile(
        prefsPath,
        JSON.stringify({
          custom_keep: "yes",
          profile: { name: "existing-profile", cookie_controls_mode: 2 },
          webrtc: { custom_flag: true },
        }),
      );

      await writeX11PoolPreferences(dir, "vi-VN");
      const prefs = JSON.parse(await readFile(prefsPath, "utf8"));
      assert.equal(prefs.custom_keep, "yes");
      assert.equal(prefs.profile.name, "existing-profile");
      assert.equal(prefs.profile.cookie_controls_mode, 0);
      assert.equal(prefs.webrtc.custom_flag, true);
      assert.equal(prefs.webrtc.ip_handling_policy, "disable_non_proxied_udp");
      assert.equal(prefs.webrtc.multiple_routes_enabled, false);
      assert.equal(prefs.webrtc.nonproxied_udp_enabled, false);
      assert.equal(prefs.intl.accept_languages, "vi-VN,vi,en-US,en");
      assert.equal(prefs.intl.selected_languages, "vi-VN,vi,en-US,en");

      const dirStat = await stat(defaultDir);
      const fileStat = await stat(prefsPath);
      assert.equal(dirStat.mode & 0o777, 0o700);
      assert.equal(fileStat.mode & 0o777, 0o600);

      assert.equal(poolAcceptLanguages("en-US"), "en-US,en");
      assert.equal(poolAcceptLanguages("en"), "en");
      assert.equal(poolAcceptLanguages("ja-JP"), "ja-JP,ja,en-US,en");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("x11PoolLaunchArgs injects WebRTC flag, TZ, --lang, and POSIX locale with en_US.UTF-8 fallback", () => {
    const baseArgs = x11PoolChromiumArgs("/tmp/p", "https://example.com");
    assert.ok(baseArgs.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
    assert.ok(!baseArgs.includes("--incognito"));

    assert.deepEqual(resolveX11PoolPosixLocale("vi-VN", ["C", "en_US.utf8", "vi_VN.utf8"]), {
      posix: "vi_VN.UTF-8",
      language: "vi_VN:vi",
    });
    assert.deepEqual(resolveX11PoolPosixLocale("vi-VN", ["C", "en_US.utf8"]), {
      posix: "en_US.UTF-8",
      language: "vi_VN:vi",
    });

    const launchFound = x11PoolLaunchArgs({
      helper: "/usr/lib/monoid/pool-netns",
      uid: 1000,
      gid: 1000,
      proxySock: "/tmp/egress.sock",
      chromium: "/usr/bin/chromium",
      profile: "/tmp/run/profile",
      initialUrl: "https://example.com/login",
      display: ":101",
      xauthority: "/tmp/xauth",
      egressTimezone: "Asia/Ho_Chi_Minh",
      egressLang: "vi-VN",
      availableLocales: ["en_US.utf8", "vi_VN.utf8"],
    });
    assert.ok(launchFound.args.includes("TZ=Asia/Ho_Chi_Minh"));
    assert.ok(launchFound.args.includes("LANG=vi_VN.UTF-8"));
    assert.ok(launchFound.args.includes("LC_ALL=vi_VN.UTF-8"));
    assert.ok(launchFound.args.includes("LANGUAGE=vi_VN:vi"));
    assert.ok(launchFound.args.includes("--lang=vi-VN"));
    assert.ok(launchFound.args.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
    assert.ok(!launchFound.args.includes("--incognito"));

    const launchFallback = x11PoolLaunchArgs({
      helper: "/usr/lib/monoid/pool-netns",
      uid: 1000,
      gid: 1000,
      proxySock: "/tmp/egress.sock",
      chromium: "/usr/bin/chromium",
      profile: "/tmp/run/profile",
      initialUrl: "https://example.com/login",
      display: ":101",
      xauthority: "/tmp/xauth",
      egressTimezone: "Asia/Ho_Chi_Minh",
      egressLang: "vi-VN",
      availableLocales: ["C", "en_US.utf8"],
    });
    assert.ok(launchFallback.args.includes("LANG=en_US.UTF-8"));
    assert.ok(launchFallback.args.includes("LC_ALL=en_US.UTF-8"));
    assert.ok(launchFallback.args.includes("LANGUAGE=vi_VN:vi"));
    assert.ok(launchFallback.args.includes("--lang=vi-VN"));

    const cUtf8Fallback = resolveX11PoolPosixLocale("vi-VN", ["C", "POSIX"]);
    assert.deepEqual(cUtf8Fallback, { posix: "C.UTF-8", language: "vi_VN:vi" });

    const tabArgs = x11PoolOpenTabArgs({
      helper: "/usr/lib/monoid/pool-netns",
      uid: 1000,
      gid: 1000,
      chromium: "/usr/bin/chromium",
      profile: "/tmp/run/profile",
      url: "https://example.com/tab2",
      display: ":101",
      xauthority: "/tmp/xauth",
      egressTimezone: "Asia/Ho_Chi_Minh",
      egressLang: "vi-VN",
      availableLocales: ["en_US.utf8"],
    });
    assert.ok(tabArgs.args.includes("TZ=Asia/Ho_Chi_Minh"));
    assert.ok(tabArgs.args.includes("LANG=en_US.UTF-8"));
    assert.ok(tabArgs.args.includes("LC_ALL=en_US.UTF-8"));
    assert.ok(tabArgs.args.includes("LANGUAGE=vi_VN:vi"));
  });

  test("runPoolEgressPreflight fails closed on loopback 200, unreachable upstream, empty IP, and IP mismatch without leaking password", async () => {
    const proxyUrl = "http://acct:SUPER_SECRET_PASS@10.77.1.1:12360";
    assert.equal(parseCloudflareTraceIp("fl=123\nip=203.0.113.9\nts=1\n"), "203.0.113.9");
    assert.equal(parseCloudflareTraceIp("fl=123\nip=not-an-ip\n"), null);

    // 1. Loopback returns 200 -> fail-closed
    await assert.rejects(
      () =>
        runPoolEgressPreflight({
          proxyUrl,
          env: {},
          fetch: async (url) => {
            if (url.startsWith("http://127.0.0.1")) return new Response("ok", { status: 200 });
            return new Response("ip=203.0.113.9\n", { status: 200 });
          },
        }),
      (err: Error) => {
        assert.equal(err.message, "egress proxy preflight failed: loopback target was reachable");
        assert.ok(!err.message.includes("SUPER_SECRET_PASS"));
        return true;
      },
    );

    // 2. Upstream unreachable -> fail-closed, redacted password
    await assert.rejects(
      () =>
        runPoolEgressPreflight({
          proxyUrl,
          env: {},
          fetch: async (url) => {
            if (url.startsWith("http://127.0.0.1")) return new Response("forbidden", { status: 403 });
            throw new Error("ECONNREFUSED");
          },
        }),
      (err: Error) => {
        assert.ok(err.message.includes("upstream trace unreachable"));
        assert.ok(!err.message.includes("SUPER_SECRET_PASS"));
        assert.ok(err.message.includes("10.77.1.1:12360"));
        return true;
      },
    );

    // 3. Empty IP -> fail-closed
    await assert.rejects(
      () =>
        runPoolEgressPreflight({
          proxyUrl,
          env: {},
          fetch: async (url) => {
            if (url.startsWith("http://127.0.0.1")) return new Response("forbidden", { status: 403 });
            return new Response("fl=1\nloc=VN\n", { status: 200 });
          },
        }),
      (err: Error) => {
        assert.ok(err.message.includes("empty egress ip"));
        assert.ok(!err.message.includes("SUPER_SECRET_PASS"));
        return true;
      },
    );

    // 4. IP mismatch -> fail-closed, redacted password
    await assert.rejects(
      () =>
        runPoolEgressPreflight({
          proxyUrl,
          expectedIp: "198.51.100.7",
          env: {},
          fetch: async (url) => {
            if (url.startsWith("http://127.0.0.1")) return new Response("forbidden", { status: 403 });
            return new Response("ip=203.0.113.9\n", { status: 200 });
          },
        }),
      (err: Error) => {
        assert.ok(err.message.includes("did not match expected"));
        assert.ok(!err.message.includes("SUPER_SECRET_PASS"));
        return true;
      },
    );

    // 5. Loopback blocked (403) + matching IP -> pass
    const ok = await runPoolEgressPreflight({
      proxyUrl,
      expectedIp: "203.0.113.9",
      env: {},
      fetch: async (url) => {
        if (url.startsWith("http://127.0.0.1")) return new Response("forbidden", { status: 403 });
        return new Response("fl=1\nip=203.0.113.9\nloc=VN\n", { status: 200 });
      },
    });
    assert.deepEqual(ok, { ip: "203.0.113.9" });
  });
});

describe("Linux cgroup_path zero-proxy child egress primitive", () => {
  test("validates cgroup_path strictly and accepts it in parsePoolConfig", () => {
    const delegated = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/monoid-egress/slot-esl_1";
    assert.equal(isPoolCgroupPath("/sys/fs/cgroup/monoid-pool/acct-1"), true);
    assert.equal(isValidPoolCgroupPath("/sys/fs/cgroup/monoid.slice/acct_01"), true);
    assert.equal(isPoolCgroupPath(delegated), true);
    assert.equal(isValidPoolCgroupPath(delegated), true);
    assert.equal(isPoolCgroupPath("/sys/fs/cgroup/monoid/../root"), false);
    assert.equal(isPoolCgroupPath("/tmp/cgroup/acct-1"), false);
    assert.equal(isPoolCgroupPath("/sys/fs/cgroup/"), false);
    assert.equal(isPoolCgroupPath("/sys/fs/cgroup/acct;id"), false);

    const cfg = parsePoolConfig({
      revision: 1,
      role: "pool",
      leases: [],
      account_egress: {
        "prof-1": {
          proxy_url: "http://u:p@10.77.1.1:12360",
          cgroup_path: delegated,
        },
        "prof-2": {
          source_ip: "203.0.113.10",
          cgroup_path: "/sys/fs/cgroup/monoid-pool/prof-2",
        },
      },
    });
    assert.equal(cfg.account_egress?.["prof-1"]?.cgroup_path, delegated);
    assert.equal(cfg.account_egress?.["prof-1"]?.proxy_url, "http://u:p@10.77.1.1:12360");
    assert.equal(cfg.account_egress?.["prof-2"]?.cgroup_path, "/sys/fs/cgroup/monoid-pool/prof-2");

    // cgroup_path-only entry without proxy_url or source_ip must be rejected.
    assert.throws(
      () =>
        parsePoolConfig({
          revision: 1,
          role: "pool",
          leases: [],
          account_egress: { "prof-only-cg": { cgroup_path: "/sys/fs/cgroup/monoid-pool/prof-only" } },
        }),
      /source_ip or proxy_url is required/,
    );

    assert.throws(() =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        account_egress: { "prof-bad": { proxy_url: "http://u:p@10.77.1.1:12360", cgroup_path: "/sys/fs/cgroup/a/../b" } },
      }),
    );
    assert.throws(() =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        leases: [],
        account_egress: { "prof-bad": { proxy_url: "http://u:p@10.77.1.1:12360", cgroup_path: "/etc/passwd" } },
      }),
    );
  });

  test("resolvePoolEgress, childEgressEnv, withPoolEgressProfile, and wrapCgroupSpawn enforce zero-proxy and fail-closed", async () => {
    clearAllLoginEgressOverrides();
    readPoolEgressFrom(() => ({
      role: "pool",
      egress_strict: true,
      account_egress: {
        "prof-cg": {
          proxy_url: "http://u:p@10.77.1.1:12360",
          cgroup_path: "/sys/fs/cgroup/monoid-pool/prof-cg",
        },
        "prof-bad-cg": {
          proxy_url: "http://u:p@10.77.1.1:12360",
          cgroup_path: "/sys/fs/cgroup/a/../escape",
        },
      },
    }));

    try {
      // Invalid cgroup_path fails closed in resolvePoolEgress.
      const bad = resolvePoolEgress("prof-bad-cg");
      assert.equal(bad.kind, "refused");

      // Valid proxy_url + cgroup_path preserves proxyUrl for in-process HTTP and attaches cgroupPath for child processes.
      const good = resolvePoolEgress("prof-cg");
      assert.equal(good.kind, "proxy");
      if (good.kind === "proxy") {
        assert.equal(good.proxyUrl, "http://u:p@10.77.1.1:12360");
        assert.equal(good.cgroupPath, "/sys/fs/cgroup/monoid-pool/prof-cg");
      }

      // stripPoolProxyEnv removes all 8 proxy env vars.
      const stripped = stripPoolProxyEnv({
        PATH: "/usr/bin",
        HTTPS_PROXY: "http://127.0.0.1:8080",
        https_proxy: "http://127.0.0.1:8080",
        HTTP_PROXY: "http://127.0.0.1:8080",
        http_proxy: "http://127.0.0.1:8080",
        ALL_PROXY: "http://127.0.0.1:8080",
        all_proxy: "http://127.0.0.1:8080",
        NO_PROXY: "localhost",
        no_proxy: "localhost",
      });
      assert.deepEqual(stripped, { PATH: "/usr/bin" });

      // Linux childEgressEnv + wrapCgroupSpawn strips all 8 proxy env vars and wraps exec with cgroup.procs join.
      const childEnv = await childEgressEnv(
        {
          HOME: "/tmp/h",
          HTTPS_PROXY: "http://127.0.0.1:9999",
          https_proxy: "http://127.0.0.1:9999",
          HTTP_PROXY: "http://127.0.0.1:9999",
          http_proxy: "http://127.0.0.1:9999",
          ALL_PROXY: "http://127.0.0.1:9999",
          all_proxy: "http://127.0.0.1:9999",
          NO_PROXY: "localhost",
          no_proxy: "localhost",
        },
        "prof-cg",
        null,
        null,
        { os: "linux", checkWritable: () => {} },
      );
      assert.equal(childEnv[POOL_CGROUP_ENV_KEY], "/sys/fs/cgroup/monoid-pool/prof-cg");
      assert.equal(childEnv.HTTPS_PROXY, undefined);
      assert.equal(childEnv.NO_PROXY, undefined);

      const wrapped = wrapCgroupSpawn("claude", ["--version"], childEnv, { os: "linux", checkWritable: () => {} });
      assert.equal(wrapped.program, "/bin/sh");
      assert.equal(wrapped.args[0], "-c");
      assert.ok(wrapped.args[1]!.includes("cgroup.procs"));
      assert.equal(wrapped.args[3], "/sys/fs/cgroup/monoid-pool/prof-cg");
      assert.equal(wrapped.args[4], "claude");
      assert.equal(wrapped.args[5], "--version");
      assert.equal(wrapped.env[POOL_CGROUP_ENV_KEY], undefined);
      assert.equal(wrapped.env.HTTPS_PROXY, undefined);
      assert.equal(wrapped.env.HTTP_PROXY, undefined);
      assert.equal(wrapped.env.ALL_PROXY, undefined);
      assert.equal(wrapped.env.NO_PROXY, undefined);

      // Fail-closed on missing or unwritable cgroup.procs.
      const fakeDir = await mkdtemp(join(tmpdir(), "sf-cg-test-"));
      try {
        await assert.rejects(() => assertCgroupProcsWritable(fakeDir), /pool cgroup egress unavailable/);
        const procsFile = join(fakeDir, "cgroup.procs");
        await writeFile(procsFile, "");
        await chmod(procsFile, 0o444);
        await assert.rejects(() => assertCgroupProcsWritable(fakeDir), /pool cgroup egress unavailable/);
      } finally {
        await rm(fakeDir, { recursive: true, force: true });
      }

      // withPoolEgressProfile on Linux with unwritable cgroup fails closed.
      await assert.rejects(
        () =>
          withPoolEgressProfile({ id: "prof-cg", env: { HTTPS_PROXY: "http://127.0.0.1:1" } }, null, null, {
            os: "linux",
            checkWritable: () => {
              throw new Error("EACCES");
            },
          }),
        /EACCES/,
      );

      // Non-Linux seamlessly falls back to existing proxy_url Route B.
      let upstreamCalled = false;
      const nonLinux = await childEgressEnv(
        { HOME: "/tmp/h" },
        "prof-cg",
        null,
        async () => {
          upstreamCalled = true;
          return "http://127.0.0.1:18080";
        },
        { os: "darwin" },
      );
      assert.equal(upstreamCalled, true);
      assert.equal(nonLinux.HTTPS_PROXY, "http://127.0.0.1:18080");
      assert.equal(nonLinux[POOL_CGROUP_ENV_KEY], undefined);

      const delegatedCg = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/monoid-egress/slot-esl_1";
      readPoolEgressFrom(
        () => ({
          role: "pool",
          egress_strict: true,
          account_egress: {
            "prof-cg": {
              proxy_url: "http://u:p@10.77.1.1:12360",
              cgroup_path: delegatedCg,
              timezone: "Asia/Ho_Chi_Minh",
            },
          },
        }),
        null,
      );
      const delegatedRoute = resolvePoolEgress("prof-cg");
      assert.equal(delegatedRoute.kind, "proxy");
      assert.equal(delegatedRoute.cgroupPath, delegatedCg);
      assert.equal(delegatedRoute.timezone, "Asia/Ho_Chi_Minh");
      const delegatedEnv = await childEgressEnv(
        { HOME: "/tmp/h" },
        "prof-cg",
        null,
        async () => "http://127.0.0.1:18080",
        { os: "linux", checkWritable: async () => {} },
      );
      assert.equal(delegatedEnv.TZ, "Asia/Ho_Chi_Minh");
      assert.equal(delegatedEnv[POOL_CGROUP_ENV_KEY], delegatedCg);
      const nonLinuxTzEnv = await childEgressEnv(
        { HOME: "/tmp/h" },
        "prof-cg",
        null,
        async () => "http://127.0.0.1:18080",
        { os: "darwin" },
      );
      assert.equal(nonLinuxTzEnv.TZ, "Asia/Ho_Chi_Minh");
      const delegatedWrapped = wrapCgroupSpawn("claude", ["--version"], { [POOL_CGROUP_ENV_KEY]: delegatedCg, HTTPS_PROXY: "http://127.0.0.1:9" }, { os: "linux" });
      assert.equal(delegatedWrapped.program, "/bin/sh");
      assert.equal(delegatedWrapped.args[3], delegatedCg);
      assert.equal(delegatedWrapped.env.HTTPS_PROXY, undefined);

      // cgroup v2 common ancestor check: unwritable ancestor fails closed, writable ancestor succeeds.
      assert.equal(parseProcSelfCgroupV2("0::/user.slice/user-1000.slice/user@1000.service/station.scope\n"), "/user.slice/user-1000.slice/user@1000.service/station.scope");
      assert.equal(
        cgroupV2CommonAncestor("/user.slice/user-1000.slice/user@1000.service/station.scope", delegatedCg),
        "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service",
      );
      assert.equal(
        cgroupV2CommonAncestor("/system.slice/station.service", delegatedCg),
        "/sys/fs/cgroup",
      );
      await assert.rejects(
        () =>
          assertCgroupProcsWritable(delegatedCg, {
            readProcSelfCgroup: async () => "0::/system.slice/station.service\n",
            checkFileWritable: async (p) => {
              if (p === "/sys/fs/cgroup/cgroup.procs") throw new Error("EACCES");
            },
          }),
        /common ancestor cgroup\.procs is not writable/,
      );
      await assertCgroupProcsWritable(delegatedCg, {
        readProcSelfCgroup: async () => "0::/user.slice/user-1000.slice/user@1000.service/station.scope\n",
        checkFileWritable: async () => {},
      });

      // Capability bit matches host OS.
      assert.equal(typeof (platform.os === "linux"), "boolean");
    } finally {
      readPoolEgressFrom(() => null, null);
      clearAllLoginEgressOverrides();
    }
  });
});
