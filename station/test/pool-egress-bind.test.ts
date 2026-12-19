import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AccountBrowsers } from "../src/browser/account-browsers.ts";
import { x11PoolChromiumArgs, x11PoolLaunchArgs } from "../src/browser/pool-x11-browser.ts";
import { LoginPages } from "../src/logins/pages.ts";
import { profileFetch, readPoolEgressFrom, sameIpAddress, withProfileEgress } from "../src/ops/agent-env.ts";
import { poolMeet } from "../src/share/index.ts";
import { parsePoolLoginDirective, parsePoolLoginStart, PoolLoginRefused } from "../src/share/pool-login.ts";
import { emptyPool, isPoolIpLiteral, parsePoolConfig, POOL_ACCOUNT_EGRESS_MOST, PoolConfigError, readPoolKept } from "../src/share/pool.ts";

describe("pool account_egress, egress_strict, and login egress validation", () => {
  it("validates IPv4 and IPv6 literals strictly and rejects injection/malformed strings", () => {
    for (const ok of ["127.0.0.1", "10.0.0.1", "203.0.113.42", "::1", "2001:db8::1", "fe80::1"]) {
      assert.equal(isPoolIpLiteral(ok), true, `expected valid IP: ${ok}`);
    }
    for (const bad of [
      "",
      "localhost",
      "127.0.0.1/24",
      "127.0.0.1:8080",
      "[::1]",
      "fe80::1%eth0",
      " 127.0.0.1",
      "127.0.0.1 ",
      "127.0.0.1; id",
      "127.0.0.1 --extra",
      "$(whoami)",
      "999.1.1.1",
      "01.2.3.4",
    ]) {
      assert.equal(isPoolIpLiteral(bad), false, `expected invalid IP: ${bad}`);
    }
  });

  it("parses and persists account_egress and egress_strict with backwards compatibility", () => {
    const compat = parsePoolConfig({ revision: 1, role: "pool", leases: [] });
    assert.equal(compat.account_egress, undefined);
    assert.equal(compat.egress_strict, undefined);

    const cfg = parsePoolConfig({
      revision: 2,
      role: "pool",
      leases: [],
      egress_strict: true,
      account_egress: {
        "claude-1": { source_ip: "127.0.0.1", dns_server: "1.1.1.1" },
        "codex-2": { source_ip: "2001:db8::10" },
      },
      login: {
        id: "plg_1",
        action: "run",
        runtime: "claude",
        egress_source_ip: "127.0.0.1",
        egress_dns: "8.8.8.8",
      },
    });
    assert.equal(cfg.egress_strict, true);
    assert.deepEqual(cfg.account_egress, {
      "claude-1": { source_ip: "127.0.0.1", dns_server: "1.1.1.1" },
      "codex-2": { source_ip: "2001:db8::10" },
    });
    assert.equal(cfg.login?.egress_source_ip, "127.0.0.1");
    assert.equal(cfg.login?.egress_dns, "8.8.8.8");

    const kept = readPoolKept({
      revision: 2,
      role: "pool",
      egress_strict: true,
      account_egress: {
        "claude-1": { source_ip: "127.0.0.1", dns_server: "1.1.1.1" },
        "bad-ip": { source_ip: "not-an-ip" },
      },
    });
    assert.equal(kept.egress_strict, true);
    assert.deepEqual(kept.account_egress, {
      "claude-1": { source_ip: "127.0.0.1", dns_server: "1.1.1.1" },
    });
  });

  it("rejects invalid account_egress, egress_strict, and login egress fields", () => {
    assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", egress_strict: "yes" }), PoolConfigError);
    assert.throws(() => parsePoolConfig({ revision: 1, role: "consumer", account_egress: { p1: { source_ip: "127.0.0.1" } } }), PoolConfigError);
    assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", account_egress: { p1: { source_ip: "127.0.0.1; rm -rf /" } } }), PoolConfigError);
    assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", account_egress: { p1: { source_ip: "127.0.0.1", dns_server: "8.8.8.8 --bad" } } }), PoolConfigError);
    assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", account_egress: { p1: { source_ip: "127.0.0.1", extra: 1 } } }), PoolConfigError);

    const tooMany: Record<string, { source_ip: string }> = {};
    for (let i = 0; i <= POOL_ACCOUNT_EGRESS_MOST; i++) tooMany[`p${i}`] = { source_ip: "127.0.0.1" };
    assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", account_egress: tooMany }), PoolConfigError);

    assert.throws(() => parsePoolLoginStart({ id: "l1", runtime: "claude", egress_source_ip: "bad;ip" }), PoolLoginRefused);
    assert.throws(() => parsePoolLoginStart({ id: "l1", runtime: "claude", egress_dns: "1.1.1.1" }), PoolLoginRefused);
    assert.throws(() => parsePoolLoginDirective({ id: "l1", action: "run", runtime: "claude", egress_source_ip: "$(id)" }), PoolLoginRefused);
    // IP family mismatch between source_ip/dns_server and egress_source_ip/egress_dns must be rejected upfront.
    assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", account_egress: { p1: { source_ip: "127.0.0.1", dns_server: "2001:db8::1" } } }), PoolConfigError);
    assert.throws(() => parsePoolConfig({ revision: 1, role: "pool", account_egress: { p1: { source_ip: "2001:db8::1", dns_server: "1.1.1.1" } } }), PoolConfigError);
    assert.throws(() => parsePoolLoginStart({ id: "l1", runtime: "claude", egress_source_ip: "127.0.0.1", egress_dns: "::1" }), PoolLoginRefused);
    assert.throws(() => parsePoolLoginDirective({ id: "l1", action: "run", runtime: "claude", egress_source_ip: "::1", egress_dns: "8.8.8.8" }), PoolLoginRefused);
  });

  it("poolMeet intersects account_egress, ORs egress_strict, and clears egress_strict on non-pool role", () => {
    const before = {
      ...emptyPool(),
      revision: 1,
      role: "pool" as const,
      egress_strict: false,
      account_egress: {
        keep: { source_ip: "127.0.0.1", dns_server: "1.1.1.1" },
        changed: { source_ip: "10.0.0.1" },
        removed: { source_ip: "10.0.0.2" },
      },
    };
    const next = {
      ...emptyPool(),
      revision: 2,
      role: "pool" as const,
      egress_strict: true,
      account_egress: {
        keep: { source_ip: "127.0.0.1", dns_server: "1.1.1.1" },
        changed: { source_ip: "10.0.0.9" },
        added: { source_ip: "10.0.0.3" },
      },
    };
    const met = poolMeet(before, next, "ws", (_ws, _o, r) => r);
    assert.equal(met.egress_strict, true);
    assert.deepEqual(met.account_egress, { keep: { source_ip: "127.0.0.1", dns_server: "1.1.1.1" } });

    const left = poolMeet(before, { ...emptyPool(), revision: 2, role: "none" as const }, "ws", (_ws, _o, r) => r);
    assert.equal(left.egress_strict, undefined);
    assert.equal(left.account_egress, undefined);
  });
});

describe("profileFetch source_ip binding and egress_strict fail-closed", () => {
  it("binds localAddress=127.0.0.1, fails closed when unmapped under egress_strict, and never falls back on bind failure", async () => {
    const seenPeers: string[] = [];
    const server = http.createServer((req, res) => {
      seenPeers.push(req.socket.remoteAddress ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, remote: req.socket.remoteAddress ?? "" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = `http://127.0.0.1:${addr.port}/ping`;

    try {
      readPoolEgressFrom(() => ({
        role: "pool",
        egress_strict: true,
        account_egress: {
          "bound-ok": { source_ip: "127.0.0.1" },
          "bound-bad": { source_ip: "192.0.2.1" },
        },
      }));

      // 1. Mapped valid local IP succeeds with localAddress=127.0.0.1.
      const res = await withProfileEgress("bound-ok", () => profileFetch(url));
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; remote: string };
      assert.equal(body.ok, true);
      assert.equal(body.remote, "127.0.0.1");
      assert.equal(seenPeers.length, 1);

      // 2. Unmapped profile under egress_strict fails closed without touching server.
      await assert.rejects(
        () => withProfileEgress("unmapped", () => profileFetch(url)),
        /egress_strict: pool profile unmapped has no source_ip configured/,
      );
      assert.equal(seenPeers.length, 1);

      // 3. Unassignable local IP (TEST-NET-1 192.0.2.1) fails on bind(source_ip), never falls back to default NIC.
      await assert.rejects(() => withProfileEgress("bound-bad", () => profileFetch(url)));
      assert.equal(seenPeers.length, 1);

      // 3b. Cross-family IP literal (IPv4 source_ip -> IPv6 [::1] target) is refused upfront.
      await assert.rejects(
        () => withProfileEgress("bound-ok", () => profileFetch(`http://[::1]:${addr.port}/ping`)),
        /does not match source_ip/,
      );
      assert.equal(seenPeers.length, 1);

      // 4. With egress_strict: false, unmapped profile uses default path.
      readPoolEgressFrom(() => ({
        role: "pool",
        egress_strict: false,
        account_egress: { "bound-ok": { source_ip: "127.0.0.1" } },
      }));
      const res2 = await withProfileEgress("unmapped", () => profileFetch(url));
      assert.equal(res2.status, 200);
      assert.equal(seenPeers.length, 2);
    } finally {
      readPoolEgressFrom(() => null);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("x11PoolLaunchArgs transparent pool-netns mode", () => {
  it("passes --egress-source-ip/--egress-dns and omits --proxy-server when egressSourceIp is set", () => {
    const transparent = x11PoolLaunchArgs({
      helper: "/usr/lib/monoid/pool-netns",
      uid: 1000,
      gid: 1000,
      proxySock: "/tmp/run/egress.sock",
      chromium: "/usr/bin/chromium",
      profile: "/tmp/home/.stillfail-browser-profile",
      initialUrl: "https://claude.ai/oauth/authorize",
      display: ":100",
      xauthority: "/tmp/run/xauth",
      egressSourceIp: "203.0.113.10",
      egressDns: "1.1.1.1",
      callbackPort: 1455,
    });
    assert.equal(transparent.program, "sudo");
    const sep = transparent.args.indexOf("--");
    assert.ok(sep > 0);
    const helperArgs = transparent.args.slice(0, sep);
    const chromeArgs = transparent.args.slice(sep + 1);
    assert.ok(helperArgs.includes("--egress-source-ip"));
    assert.equal(helperArgs[helperArgs.indexOf("--egress-source-ip") + 1], "203.0.113.10");
    assert.ok(helperArgs.includes("--egress-dns"));
    assert.equal(helperArgs[helperArgs.indexOf("--egress-dns") + 1], "1.1.1.1");
    assert.ok(helperArgs.includes("--callback-port"));
    assert.equal(helperArgs[helperArgs.indexOf("--callback-port") + 1], "1455");
    assert.ok(helperArgs.includes("--proxy-sock"));
    assert.equal(chromeArgs.some((a) => a.startsWith("--proxy-server")), false);
    assert.equal(chromeArgs.some((a) => a.startsWith("--proxy-bypass-list")), false);

    // Without callbackPort, --callback-port is omitted even in transparent mode.
    const transparentNoCb = x11PoolLaunchArgs({
      helper: "/usr/lib/monoid/pool-netns",
      uid: 1000,
      gid: 1000,
      proxySock: "/tmp/run/egress.sock",
      chromium: "/usr/bin/chromium",
      profile: "/tmp/home/.stillfail-browser-profile",
      initialUrl: "https://claude.ai/oauth/authorize",
      display: ":100",
      xauthority: "/tmp/run/xauth",
      egressSourceIp: "203.0.113.10",
    });
    assert.equal(transparentNoCb.args.includes("--callback-port"), false);

    // Without egressSourceIp, 100% original behavior (even if callbackPort is passed).
    const legacy = x11PoolLaunchArgs({
      helper: "/usr/lib/monoid/pool-netns",
      uid: 1000,
      gid: 1000,
      proxySock: "/tmp/run/egress.sock",
      chromium: "/usr/bin/chromium",
      profile: "/tmp/home/.stillfail-browser-profile",
      initialUrl: "https://claude.ai/oauth/authorize",
      display: ":100",
      xauthority: "/tmp/run/xauth",
      callbackPort: 1455,
    });
    const sepLegacy = legacy.args.indexOf("--");
    const helperLegacy = legacy.args.slice(0, sepLegacy);
    const chromeLegacy = legacy.args.slice(sepLegacy + 1);
    assert.equal(helperLegacy.includes("--egress-source-ip"), false);
    assert.equal(helperLegacy.includes("--egress-dns"), false);
    assert.equal(helperLegacy.includes("--callback-port"), false);
    assert.ok(helperLegacy.includes("--proxy-sock"));
    assert.ok(chromeLegacy.includes("--proxy-server=@POOL_PROXY_URL@"));
    assert.ok(chromeLegacy.includes("--proxy-bypass-list=<-loopback>"));
    assert.ok(x11PoolChromiumArgs("/p", "https://example.com").includes("--proxy-server=@POOL_PROXY_URL@"));
    assert.equal(x11PoolChromiumArgs("/p", "https://example.com", 1280, 900, true).includes("--proxy-server=@POOL_PROXY_URL@"), false);
  });

  it("AccountBrowsers fails closed when poolEgress is set and X11 pool-netns backend is unavailable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-pool-egress-browser-"));
    const home = join(dir, "acct-home");
    await mkdir(home, { recursive: true });
    let chromeCalled = false;
    const accounts = new AccountBrowsers({
      dir: join(dir, "accounts"),
      chrome: () => {
        chromeCalled = true;
        throw new Error("must not invoke unbound Chrome fallback");
      },
    });
    try {
      await assert.rejects(
        () => accounts.open(home, "g1", "https://claude.ai/oauth/authorize", {
          pool: true,
          poolEgress: { sourceIp: "203.0.113.10" },
        }),
        /egress_source_ip requires the zero-CDP X11 pool-netns browser backend/,
      );
      assert.equal(chromeCalled, false, "unbound Chrome factory must never be called");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("LoginPages fails closed when poolEgress is set without an isolated account browser", async () => {
    let defaultTabCalled = false;
    const fakeBrowser = {
      openTab: async () => {
        defaultTabCalled = true;
        return "tab-1";
      },
      closeTab: async () => {},
      onTabs: () => () => {},
    } as any;
    const pages = new LoginPages(fakeBrowser, () => () => {});
    await assert.rejects(
      () => pages.open("login-1", "https://claude.ai/oauth/authorize", {
        pool: true,
        poolEgress: { sourceIp: "203.0.113.10" },
      }),
      /egress_source_ip requires an isolated account X11 browser/,
    );
    assert.equal(defaultTabCalled, false, "station default browser openTab must never be called");
  });

  it("sameIpAddress compares IPv4 and IPv6 addresses canonically by bytes", () => {
    assert.equal(sameIpAddress("2001:0db8::1", "2001:db8::1"), true);
    assert.equal(sameIpAddress("2001:DB8:0000:0000:0000:0000:0000:0001", "2001:db8::1"), true);
    assert.equal(sameIpAddress("::0001", "::1"), true);
    assert.equal(sameIpAddress("127.0.0.1", "127.0.0.1"), true);
    assert.equal(sameIpAddress("2001:db8::1", "2001:db8::2"), false);
    assert.equal(sameIpAddress("127.0.0.1", "::1"), false);
  });
});
