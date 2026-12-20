import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AccountBrowsers } from "../src/browser/account-browsers.ts";
import { agyHasCustomUpstreamEnv } from "../src/agents/agy.ts";
import { profileEnv } from "../src/agents/profiles.ts";
import { closeAllPoolEgressTcpProxies, ensurePoolEgressTcpProxy, PoolEgressTcpProxy, selectPoolEgressTcpTargets } from "../src/ops/pool-egress-tcp-proxy.ts";
import { x11PoolChromiumArgs, x11PoolLaunchArgs } from "../src/browser/pool-x11-browser.ts";
import { LoginPages } from "../src/logins/pages.ts";
import {
  applyPoolEgressProxyEnv,
  profileFetch,
  readAgentEnvFrom,
  readPoolEgressFrom,
  resolvePoolEgress,
  sameIpAddress,
  setPoolEgressTcpProxyEnsurer,
  startEnv,
  withPoolEgressProfile,
  withProfileEgress,
} from "../src/ops/agent-env.ts";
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
    const consumerCfg = parsePoolConfig({
      revision: 1,
      role: "consumer",
      egress_strict: false,
      account_egress: { "sh-abc1234567890": { source_ip: "127.0.0.1", hosts: ["api.example.test", "api.example.test"] } },
    });
    assert.deepEqual(consumerCfg.account_egress, { "sh-abc1234567890": { source_ip: "127.0.0.1", hosts: ["api.example.test"] } });
    assert.throws(() => parsePoolConfig({ revision: 1, role: "none", account_egress: { p1: { source_ip: "127.0.0.1", hosts: ["UPPER.example.test"] } } }), PoolConfigError);
    assert.throws(() => parsePoolConfig({ revision: 1, role: "none", account_egress: { p1: { source_ip: "127.0.0.1", hosts: ["https://api.example.test"] } } }), PoolConfigError);
    assert.throws(() => parsePoolConfig({ revision: 1, role: "none", account_egress: { p1: { source_ip: "127.0.0.1", hosts: ["a..b.test"] } } }), PoolConfigError);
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

function sendProxyRequest(port: number, req: string, payload?: string): Promise<{ head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    let buf = "";
    let head = "";
    let body = "";
    let sentPayload = false;
    sock.on("error", reject);
    sock.on("connect", () => sock.write(req));
    sock.on("data", (chunk) => {
      const s = chunk.toString("latin1");
      if (head === "") {
        buf += s;
        const idx = buf.indexOf("\r\n\r\n");
        if (idx >= 0) {
          head = buf.slice(0, idx);
          const rest = buf.slice(idx + 4);
          if (payload !== undefined && head.startsWith("HTTP/1.1 200")) {
            body += rest;
            if (!sentPayload) {
              sentPayload = true;
              sock.write(payload);
            }
            if (body.length >= payload.length + 5) {
              sock.end();
            }
          } else {
            sock.end();
          }
        }
      } else {
        body += s;
        if (payload !== undefined && body.length >= payload.length + 5) {
          sock.end();
        }
      }
    });
    sock.on("close", () => resolve({ head, body }));
  });
}

describe("consumer role egress resolution, loopback TCP CONNECT proxy, and CLI env injection", () => {
  it("resolves share_id fallback on role=none and injects proxy env into CLI launch profile", async () => {
    readAgentEnvFrom(() => ({
      agentEnv: { NO_PROXY: "*,corp.internal,.example.test", ALL_PROXY: "socks5://global.invalid:1080", all_proxy: "socks5://global-lower.invalid:1080" },
      profiles: [
        { id: "pool-sh-abc1234567890", share: { id: "sh-abc1234567890", borrowed: true } },
        { id: "local-own" },
      ],
    }));
    readPoolEgressFrom(() => ({
      role: "none",
      egress_strict: false,
      account_egress: {
        "sh-abc1234567890": { source_ip: "127.0.0.1", hosts: ["api.example.test"] },
      },
    }));
    setPoolEgressTcpProxyEnsurer((ip, hosts) => ensurePoolEgressTcpProxy(ip, hosts));
    try {
      const route = resolvePoolEgress("pool-sh-abc1234567890");
      assert.deepEqual(route, { kind: "bind", sourceIp: "127.0.0.1", hosts: ["api.example.test"] });
      assert.deepEqual(resolvePoolEgress("local-own"), { kind: "default" });

      const borrowed = await withPoolEgressProfile({
        id: "pool-sh-abc1234567890",
        runtime: "claude" as const,
        home: "/tmp/p1",
        share: { id: "sh-abc1234567890", borrowed: true },
        env: { HTTPS_PROXY: "http://old.invalid:8080", ALL_PROXY: "socks5://old.invalid:1080" },
      });
      const env = borrowed.env as Record<string, string>;
      assert.match(env.HTTPS_PROXY!, /^http:\/\/u:[0-9a-f]+@127\.0\.0\.1:\d+$/);
      assert.equal(env.https_proxy, env.HTTPS_PROXY);
      assert.equal(env.HTTP_PROXY, undefined, "HTTP_PROXY must not be injected");
      assert.equal(env.http_proxy, undefined, "http_proxy must not be injected");
      assert.equal(env.ALL_PROXY, "");
      assert.equal(env.all_proxy, "");
      // P0-1: profileEnv() must preserve the consumer egress proxy on borrowed profiles despite customEnv() stripping host proxies.
      const resolvedClaudeEnv = profileEnv(borrowed, "claude");
      assert.equal(resolvedClaudeEnv.HTTPS_PROXY, env.HTTPS_PROXY);
      assert.equal(resolvedClaudeEnv.https_proxy, env.HTTPS_PROXY);
      assert.equal(resolvedClaudeEnv.HTTP_PROXY, undefined);
      assert.equal(resolvedClaudeEnv.ALL_PROXY, "");
      const mergedChild = { ...startEnv(), ...resolvedClaudeEnv };
      assert.equal(mergedChild.ALL_PROXY, "");
      assert.equal(mergedChild.all_proxy, "");
      assert.ok(!resolvedClaudeEnv.NO_PROXY!.includes("*"));
      assert.ok(!resolvedClaudeEnv.NO_PROXY!.includes(".example.test"), "NO_PROXY entry covering bound host must be stripped");
      assert.ok(resolvedClaudeEnv.NO_PROXY!.includes("corp.internal"));
      assert.ok(resolvedClaudeEnv.NO_PROXY!.includes("127.0.0.1"));
      assert.ok(resolvedClaudeEnv.NO_PROXY!.includes("localhost"));
      assert.ok(resolvedClaudeEnv.NO_PROXY!.includes("::1"));
      assert.equal(resolvedClaudeEnv.no_proxy, resolvedClaudeEnv.NO_PROXY);

      // agyHasCustomUpstreamEnv must detect the injected HTTPS_PROXY on a borrowed agy profile.
      const borrowedAgy = await withPoolEgressProfile({
        id: "pool-sh-abc1234567890",
        runtime: "agy" as const,
        home: "/tmp/p-agy",
        share: { id: "sh-abc1234567890", borrowed: true },
      });
      assert.equal(agyHasCustomUpstreamEnv(profileEnv(borrowedAgy, "agy")), true);

      const localProfile = { id: "local-own", env: { HTTPS_PROXY: "http://old.invalid:8080" } };
      const unchanged = await withPoolEgressProfile(localProfile);
      assert.equal(unchanged, localProfile);

      readPoolEgressFrom(() => ({ role: "none", egress_strict: true, account_egress: {} }));
      await assert.rejects(() => withPoolEgressProfile(localProfile), /egress_strict/);
    } finally {
      readPoolEgressFrom(() => null);
      readAgentEnvFrom(() => null);
      setPoolEgressTcpProxyEnsurer(null);
      await closeAllPoolEgressTcpProxies();
    }
  });

  it("PoolEgressTcpProxy enforces Basic auth, anti-SSRF, bind(source_ip), fail-closed 502, and hosts filter", async () => {
    const echo = net.createServer((sock) => {
      sock.on("data", (d) => sock.write(`ECHO:${d.toString("latin1")}`));
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = (echo.address() as net.AddressInfo).port;
    const resolveLoopback = async () => [{ address: "127.0.0.1" }];

    const okProxy = new PoolEgressTcpProxy({ sourceIp: "127.0.0.1", resolve: resolveLoopback, allowTestLoopback: true });
    const badProxy = new PoolEgressTcpProxy({ sourceIp: "192.0.2.1", resolve: resolveLoopback, allowTestLoopback: true });
    const filtProxy = new PoolEgressTcpProxy({ sourceIp: "192.0.2.1", hosts: ["api.example.test"], resolve: resolveLoopback, allowTestLoopback: true });
    try {
      await okProxy.listen();
      await badProxy.listen();
      await filtProxy.listen();
      const okAuth = `Basic ${Buffer.from(`u:${okProxy.token}`, "utf8").toString("base64")}`;
      const badAuth = `Basic ${Buffer.from(`u:${badProxy.token}`, "utf8").toString("base64")}`;
      const filtAuth = `Basic ${Buffer.from(`u:${filtProxy.token}`, "utf8").toString("base64")}`;

      const r407 = await sendProxyRequest(okProxy.port, `CONNECT api.example.test:${echoPort} HTTP/1.1\r\n\r\n`);
      assert.ok(r407.head.startsWith("HTTP/1.1 407"), `expected 407, got ${r407.head}`);

      const r403Plain = await sendProxyRequest(okProxy.port, `GET http://api.example.test/ HTTP/1.1\r\nProxy-Authorization: ${okAuth}\r\n\r\n`);
      assert.ok(r403Plain.head.startsWith("HTTP/1.1 403"), `expected 403 on plaintext, got ${r403Plain.head}`);

      // With hosts=[] (default), non-public loopback/private targets pass through via default route (200, no 403).
      const r200LoopDefault = await sendProxyRequest(okProxy.port, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${okAuth}\r\n\r\n`, "loop-ok");
      assert.ok(r200LoopDefault.head.startsWith("HTTP/1.1 200"), `expected 200 on hosts=[] loopback passthrough, got ${r200LoopDefault.head}`);
      assert.equal(r200LoopDefault.body, "ECHO:loop-ok");

      const r200 = await sendProxyRequest(okProxy.port, `CONNECT api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${okAuth}\r\n\r\n`, "hi-node");
      assert.ok(r200.head.startsWith("HTTP/1.1 200"), `expected 200, got ${r200.head}`);
      assert.equal(r200.body, "ECHO:hi-node");

      const r502 = await sendProxyRequest(badProxy.port, `CONNECT api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${badAuth}\r\n\r\n`);
      assert.ok(r502.head.startsWith("HTTP/1.1 502"), `expected 502 on bad source_ip, got ${r502.head}`);

      const r502Exact = await sendProxyRequest(filtProxy.port, `CONNECT api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${filtAuth}\r\n\r\n`);
      assert.ok(r502Exact.head.startsWith("HTTP/1.1 502"), `expected 502 on matched host, got ${r502Exact.head}`);

      const r502Sub = await sendProxyRequest(filtProxy.port, `CONNECT sub.api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${filtAuth}\r\n\r\n`);
      assert.ok(r502Sub.head.startsWith("HTTP/1.1 502"), `expected 502 on suffix-matched host, got ${r502Sub.head}`);

      const r200Other = await sendProxyRequest(filtProxy.port, `CONNECT other.example.net:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${filtAuth}\r\n\r\n`, "pass");
      assert.ok(r200Other.head.startsWith("HTTP/1.1 200"), `expected 200 on unmatched host, got ${r200Other.head}`);
      assert.equal(r200Other.body, "ECHO:pass");

      // P1-3b: unmatched loopback/private host under non-empty `hosts` passes through via default route (no 403).
      const r200Loop = await sendProxyRequest(filtProxy.port, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${filtAuth}\r\n\r\n`, "local");
      assert.ok(r200Loop.head.startsWith("HTTP/1.1 200"), `expected 200 on unmatched loopback passthrough, got ${r200Loop.head}`);
      assert.equal(r200Loop.body, "ECHO:local");
    } finally {
      await okProxy.close();
      await badProxy.close();
      await filtProxy.close();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it("applyPoolEgressProxyEnv strips NO_PROXY subdomains and wildcard prefixes of bound hosts without false positives", () => {
    const stripped = applyPoolEgressProxyEnv(
      { NO_PROXY: "api.example.test,.app.example.test,internal.corp" },
      "http://u:tok@127.0.0.1:4321",
      ["example.test", "app.example.test"],
    );
    const items = stripped.NO_PROXY!.split(",");
    assert.equal(items.includes("api.example.test"), false, `subdomain NO_PROXY must be stripped: ${stripped.NO_PROXY}`);
    assert.equal(items.includes(".app.example.test"), false, `leading-dot NO_PROXY must be stripped: ${stripped.NO_PROXY}`);
    assert.equal(items.includes("internal.corp"), true, `unrelated entry must be kept: ${stripped.NO_PROXY}`);
    assert.equal(items.includes("127.0.0.1"), true);
    assert.equal(items.includes("localhost"), true);
    assert.equal(items.includes("::1"), true);
    assert.equal(stripped.no_proxy, stripped.NO_PROXY);

    const preserved = applyPoolEgressProxyEnv(
      { NO_PROXY: "notexample.test,example.test.evil.test" },
      "http://u:tok@127.0.0.1:4321",
      ["example.test"],
    );
    const preservedItems = preserved.NO_PROXY!.split(",");
    assert.equal(preservedItems.includes("notexample.test"), true, `non-subdomain suffix must be kept: ${preserved.NO_PROXY}`);
    assert.equal(preservedItems.includes("example.test.evil.test"), true, `prefix-only match must be kept: ${preserved.NO_PROXY}`);

    const wildSub = applyPoolEgressProxyEnv(
      { NO_PROXY: "*.example.test,*.sub.example.test,notexample.test" },
      "http://u:tok@127.0.0.1:4321",
      ["api.example.test"],
    );
    const wildSubItems = wildSub.NO_PROXY!.split(",");
    assert.equal(wildSubItems.includes("*.example.test"), false, `wildcard parent must be stripped: ${wildSub.NO_PROXY}`);
    assert.equal(wildSubItems.includes("notexample.test"), true, `non-subdomain suffix must be kept: ${wildSub.NO_PROXY}`);

    const wildApex = applyPoolEgressProxyEnv(
      { NO_PROXY: "*.example.test,*.sub.example.test,notexample.test" },
      "http://u:tok@127.0.0.1:4321",
      ["example.test"],
    );
    const wildApexItems = wildApex.NO_PROXY!.split(",");
    assert.equal(wildApexItems.includes("*.example.test"), false, `wildcard apex must be stripped: ${wildApex.NO_PROXY}`);
    assert.equal(wildApexItems.includes("*.sub.example.test"), false, `wildcard subdomain must be stripped: ${wildApex.NO_PROXY}`);
    assert.equal(wildApexItems.includes("notexample.test"), true, `non-subdomain suffix must be kept: ${wildApex.NO_PROXY}`);
  });

  it("PoolEgressTcpProxy fails closed on non-public DNS and filters mixed DNS under explicit hosts allowlist", async () => {
    assert.deepEqual(
      selectPoolEgressTcpTargets(["example.test"], ["198.51.100.1", "10.0.0.1"], false),
      { bindThis: true, pinned: ["198.51.100.1"] },
    );
    assert.equal(selectPoolEgressTcpTargets(["example.test"], ["127.0.0.1"], false), null);
    assert.equal(selectPoolEgressTcpTargets(["example.test"], ["10.0.0.1"], false), null);
    assert.deepEqual(
      selectPoolEgressTcpTargets([], ["198.51.100.1", "10.0.0.1"], false),
      { bindThis: false, pinned: ["198.51.100.1", "10.0.0.1"] },
    );

    let echoHits = 0;
    const echo = net.createServer((sock) => {
      echoHits++;
      sock.on("data", (d) => sock.write(`ECHO:${d.toString("latin1")}`));
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const echoPort = (echo.address() as net.AddressInfo).port;

    const mixedProxy = new PoolEgressTcpProxy({
      sourceIp: "192.0.2.1",
      hosts: ["api.example.test"],
      resolve: async () => [{ address: "198.51.100.1" }, { address: "127.0.0.1" }],
      allowTestLoopback: false,
    });
    const loopOnlyProxy = new PoolEgressTcpProxy({
      sourceIp: "127.0.0.1",
      hosts: ["api.example.test"],
      resolve: async () => [{ address: "127.0.0.1" }],
      allowTestLoopback: false,
    });
    const rfc1918OnlyProxy = new PoolEgressTcpProxy({
      sourceIp: "127.0.0.1",
      hosts: ["api.example.test"],
      resolve: async () => [{ address: "10.0.0.1" }],
      allowTestLoopback: false,
    });
    const splitHorizonWildcardProxy = new PoolEgressTcpProxy({
      sourceIp: "192.0.2.1",
      hosts: [],
      resolve: async () => [{ address: "127.0.0.1" }],
      allowTestLoopback: false,
    });
    try {
      await mixedProxy.listen();
      await loopOnlyProxy.listen();
      await rfc1918OnlyProxy.listen();
      await splitHorizonWildcardProxy.listen();
      const auth = (tok: string) => `Basic ${Buffer.from(`u:${tok}`, "utf8").toString("base64")}`;

      // Mixed [public, 127.0.0.1] under explicit hosts must filter out 127.0.0.1 and bind sourceIp -> 502 (never hits echo).
      const rMixed = await sendProxyRequest(
        mixedProxy.port,
        `CONNECT api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${auth(mixedProxy.token)}\r\n\r\n`,
      );
      assert.ok(rMixed.head.startsWith("HTTP/1.1 502"), `expected 502 on mixed DNS with unbindable source_ip, got ${rMixed.head}`);
      assert.equal(echoHits, 0, "mixed DNS must not fall back to dialing 127.0.0.1");

      // Non-public-only DNS under explicit hosts must fail closed with 502 without dialing default route.
      const rLoop = await sendProxyRequest(
        loopOnlyProxy.port,
        `CONNECT api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${auth(loopOnlyProxy.token)}\r\n\r\n`,
      );
      assert.ok(rLoop.head.startsWith("HTTP/1.1 502"), `expected 502 on loopback-only DNS under explicit hosts, got ${rLoop.head}`);
      assert.equal(echoHits, 0, "loopback-only DNS under explicit hosts must not dial default route");

      const rPriv = await sendProxyRequest(
        rfc1918OnlyProxy.port,
        `CONNECT api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${auth(rfc1918OnlyProxy.token)}\r\n\r\n`,
      );
      assert.ok(rPriv.head.startsWith("HTTP/1.1 502"), `expected 502 on RFC1918-only DNS under explicit hosts, got ${rPriv.head}`);

      // Empty hosts=[] preserves split-horizon default-route passthrough for non-public DNS answers.
      const rSplit = await sendProxyRequest(
        splitHorizonWildcardProxy.port,
        `CONNECT api.example.test:${echoPort} HTTP/1.1\r\nProxy-Authorization: ${auth(splitHorizonWildcardProxy.token)}\r\n\r\n`,
        "split-ok",
      );
      assert.ok(rSplit.head.startsWith("HTTP/1.1 200"), `expected 200 on hosts=[] split-horizon passthrough, got ${rSplit.head}`);
      assert.equal(rSplit.body, "ECHO:split-ok");
      assert.equal(echoHits, 1);
    } finally {
      await mixedProxy.close();
      await loopOnlyProxy.close();
      await rfc1918OnlyProxy.close();
      await splitHorizonWildcardProxy.close();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
  });

  it("resolvePoolEgress scopes egress_strict on consumer role to pool-borrowed profiles only", async () => {
    try {
      readAgentEnvFrom(() => ({
        profiles: [
          { id: "local-p1" },
          { id: "pool-local" },
          { id: "own-lent", share: { id: "sh_own", allow: ["s1"] } },
          { id: "ws-borrowed", share: { id: "sh_ws", borrowed: true, host: "peer-1" } },
          { id: "pool-sh_pool", share: { id: "sh_pool", borrowed: true, origin: "pool" } },
        ],
      }));
      readPoolEgressFrom(() => ({ role: "consumer", egress_strict: true, account_egress: {} }));

      // Local normal profile, own lent-out profile, workspace teammate borrowed profile, and local "pool-local" -> default.
      assert.deepEqual(resolvePoolEgress("local-p1"), { kind: "default" });
      assert.deepEqual(resolvePoolEgress("own-lent"), { kind: "default" });
      assert.deepEqual(resolvePoolEgress("ws-borrowed"), { kind: "default" });
      assert.deepEqual(resolvePoolEgress("pool-local"), { kind: "default" });

      // True pool-borrowed profile (share.borrowed === true && share.origin === "pool") -> refused.
      assert.equal(resolvePoolEgress("pool-sh_pool").kind, "refused");
      // Explicit poolBorrowed override also works without config lookup.
      assert.equal(resolvePoolEgress("unlisted-pool", "sh_x", true).kind, "refused");
      assert.deepEqual(resolvePoolEgress("pool-sh_pool", "sh_pool", false), { kind: "default" });

      // withPoolEgressProfile passes isPoolBorrowedProfile(profile) directly.
      const ownLentProfile = { id: "own-lent", share: { id: "sh_own", allow: ["s1"] } };
      assert.equal(await withPoolEgressProfile(ownLentProfile), ownLentProfile);
      await assert.rejects(
        () => withPoolEgressProfile({ id: "pool-sh_pool", share: { id: "sh_pool", borrowed: true, origin: "pool" } }),
        /egress_strict/,
      );

      // Pool + egress_strict: any unmapped profile is still refused.
      readPoolEgressFrom(() => ({ role: "pool", egress_strict: true, account_egress: {} }));
      assert.equal(resolvePoolEgress("local-p1").kind, "refused");
    } finally {
      readPoolEgressFrom(() => null);
      readAgentEnvFrom(() => null);
    }
  });
});
