import assert from "node:assert/strict";
import net from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyLoginEgressProxyEnv,
  childEgressEnv,
  clearAllLoginEgressOverrides,
  clearLoginEgressOverride,
  isPoolEgressStrict,
  LOGIN_EGRESS_OVERRIDE_TTL_MS,
  markLoginEgressOverrideDone,
  profileFetch,
  pruneSyncedLoginEgressOverrides,
  readPoolEgressFrom,
  resolvePoolEgress,
  setLoginEgressOverride,
  setPoolEgressUpstreamTcpProxyEnsurer,
  withProfileEgress,
} from "../src/ops/agent-env.ts";
import { claudeProbe } from "../src/accounts/claude-probe.ts";
import { checkProfile } from "../src/accounts/profiles.ts";
import { platform } from "../src/platform/index.ts";
import { PoolEgressTcpProxy } from "../src/ops/pool-egress-tcp-proxy.ts";
import { PoolEgressProxy } from "../src/browser/pool-egress-proxy.ts";
import { x11PoolLaunchArgs } from "../src/browser/pool-x11-browser.ts";
import { isPoolProxyUrl, parsePoolLoginStart, redactPoolProxyUrl } from "../src/share/pool-login.ts";
import { parsePoolConfig } from "../src/share/pool.ts";

interface UpstreamHit {
  target: string;
  auth: string | undefined;
}

async function startFakeUpstreamProxy(
  mode: "ok-echo" | "reject-407" | "drop",
): Promise<{ url: string; hits: UpstreamHit[]; close: () => Promise<void> }> {
  const hits: UpstreamHit[] = [];
  const server = net.createServer((sock) => {
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", onData);
      const head = buf.slice(0, end);
      const rest = buf.slice(end + 4);
      const lines = head.split("\r\n");
      const reqLine = lines[0] ?? "";
      const parts = reqLine.split(" ");
      const target = parts[1] ?? "";
      let auth: string | undefined;
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(":");
        if (idx > 0 && lines[i].slice(0, idx).trim().toLowerCase() === "proxy-authorization") {
          auth = lines[i].slice(idx + 1).trim();
        }
      }
      hits.push({ target, auth });
      if (mode === "reject-407") {
        sock.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      if (mode === "drop") {
        sock.destroy();
        return;
      }
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const reply = (data: Buffer | string) => {
        const s = typeof data === "string" ? data : data.toString("utf8");
        if (s.length > 0) sock.write(`ECHO:${target}:${s}`);
      };
      if (rest.length > 0) reply(rest);
      sock.on("data", (d) => reply(d));
    };
    sock.on("data", onData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://slot-42:super-secret-slot-token@127.0.0.1:${addr.port}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function rawConnect(
  connectOpts: net.NetConnectOpts,
  target: string,
  proxyAuth?: string,
): Promise<{ statusLine: string; socket: net.Socket }> {
  return await new Promise((resolve, reject) => {
    const sock = net.connect(connectOpts);
    sock.once("error", reject);
    sock.once("connect", () => {
      const authLine = proxyAuth ? `Proxy-Authorization: ${proxyAuth}\r\n` : "";
      sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authLine}\r\n`);
    });
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", onData);
      const statusLine = buf.slice(0, buf.indexOf("\r\n"));
      resolve({ statusLine, socket: sock });
    };
    sock.on("data", onData);
  });
}

test("isPoolProxyUrl and redactPoolProxyUrl validate scheme/host/port and redact passwords", () => {
  assert.equal(isPoolProxyUrl("http://slot1:s3cr3t@10.77.1.1:12360"), true);
  assert.equal(isPoolProxyUrl("http://slot1:s3cr3t@127.0.0.1:8080"), true);
  assert.equal(isPoolProxyUrl("http://172.16.0.5:3128"), true);
  assert.equal(isPoolProxyUrl("http://192.168.1.10:3128"), true);
  assert.equal(isPoolProxyUrl("http://100.64.0.1:12360"), true);
  assert.equal(isPoolProxyUrl("http://[::1]:12360"), true);
  assert.equal(isPoolProxyUrl("http://[fd00::1]:12360"), true);
  assert.equal(isPoolProxyUrl("http://[fe80::1]:12360"), true);

  // Reject non-http, public IP, hostname, missing port
  assert.equal(isPoolProxyUrl("https://slot1:s3cr3t@10.77.1.1:12360"), false);
  assert.equal(isPoolProxyUrl("socks5://10.77.1.1:1080"), false);
  assert.equal(isPoolProxyUrl("http://198.51.100.10:12360"), false);
  assert.equal(isPoolProxyUrl("http://proxy.example.com:12360"), false);
  assert.equal(isPoolProxyUrl("http://10.77.1.1"), false);
  assert.equal(isPoolProxyUrl("http://10.77.1.1:0"), false);
  assert.equal(isPoolProxyUrl(""), false);

  const redacted = redactPoolProxyUrl("http://slot-99:top-secret-password@10.77.1.1:12360");
  assert.ok(!redacted.includes("top-secret-password"), `password leaked in: ${redacted}`);
  assert.ok(redacted.includes("10.77.1.1:12360"), `host:port missing in: ${redacted}`);
});

test("parsePoolConfig and parsePoolLoginStart accept valid proxy_url and reject invalid ones", () => {
  const cfg = parsePoolConfig({
    revision: 1,
    role: "pool",
    egress_strict: true,
    account_egress: {
      "prof-1": { proxy_url: "http://s1:tok@10.77.1.1:12360", hosts: ["api.anthropic.com"] },
    },
  });
  assert.equal(cfg.egress_strict, true);
  assert.equal(cfg.account_egress?.["prof-1"]?.proxy_url, "http://s1:tok@10.77.1.1:12360");
  assert.deepEqual(cfg.account_egress?.["prof-1"]?.hosts, ["api.anthropic.com"]);

  assert.throws(() => parsePoolConfig({
    revision: 1,
    role: "pool",
    account_egress: { "prof-1": { proxy_url: "http://198.51.100.1:12360" } },
  }));

  const login = parsePoolLoginStart({
    id: "login-1",
    runtime: "claude",
    egress_proxy_url: "http://s1:tok@10.77.1.1:12360",
  });
  assert.equal(login.egress_proxy_url, "http://s1:tok@10.77.1.1:12360");

  assert.throws(() => parsePoolLoginStart({
    id: "login-2",
    runtime: "claude",
    egress_proxy_url: "https://10.77.1.1:12360",
  }));
});

test("PoolEgressTcpProxy upstream proxy_url mode: CONNECT passthrough, 403 on private, 502 on upstream 407/drop, hosts split", async () => {
  const upOk = await startFakeUpstreamProxy("ok-echo");
  const proxy = new PoolEgressTcpProxy({ upstreamProxyUrl: upOk.url, hosts: [] });
  await proxy.listen();
  try {
    const parsedLocal = new URL(proxy.url);
    assert.equal(parsedLocal.hostname, "127.0.0.1");
    // Must not expose upstream slot credentials in local proxy URL
    assert.ok(!proxy.url.includes("super-secret-slot-token"));
    const localAuth = "Basic " + Buffer.from(`${parsedLocal.username}:${parsedLocal.password}`).toString("base64");

    // 1. Strict mode (hosts=[]): private/loopback/metadata targets return 403 without hitting upstream
    for (const priv of ["127.0.0.1:443", "169.254.169.254:80", "10.0.0.1:443"]) {
      const res = await rawConnect({ host: "127.0.0.1", port: Number(parsedLocal.port) }, priv, localAuth);
      assert.match(res.statusLine, /^HTTP\/1\.1 403 /, `expected 403 for ${priv}, got ${res.statusLine}`);
      res.socket.destroy();
    }
    assert.equal(upOk.hits.length, 0);

    // 2. Public domain (not resolvable locally — zero local DNS!): forwarded to upstream with upstream Basic auth
    const okRes = await rawConnect({ host: "127.0.0.1", port: Number(parsedLocal.port) }, "api.nonexistent.example:443", localAuth);
    assert.match(okRes.statusLine, /^HTTP\/1\.1 200 /);
    okRes.socket.write("hello");
    const echoed = await new Promise<string>((resolve) => {
      okRes.socket.once("data", (d) => resolve(d.toString("utf8")));
    });
    assert.equal(echoed, "ECHO:api.nonexistent.example:443:hello");
    okRes.socket.destroy();
    assert.equal(upOk.hits.length, 1);
    assert.equal(upOk.hits[0]?.target, "api.nonexistent.example:443");
    assert.equal(
      upOk.hits[0]?.auth,
      "Basic " + Buffer.from("slot-42:super-secret-slot-token").toString("base64"),
    );
  } finally {
    await proxy.close();
    await upOk.close();
  }

  // 3. Upstream 407 -> Fail-Closed 502
  const up407 = await startFakeUpstreamProxy("reject-407");
  const proxy407 = new PoolEgressTcpProxy({ upstreamProxyUrl: up407.url, hosts: [] });
  await proxy407.listen();
  try {
    const parsedLocal = new URL(proxy407.url);
    const localAuth = "Basic " + Buffer.from(`${parsedLocal.username}:${parsedLocal.password}`).toString("base64");
    const res = await rawConnect({ host: "127.0.0.1", port: Number(parsedLocal.port) }, "api.anthropic.com:443", localAuth);
    assert.match(res.statusLine, /^HTTP\/1\.1 502 /);
    res.socket.destroy();
  } finally {
    await proxy407.close();
    await up407.close();
  }

  // 4. Upstream drop -> Fail-Closed 502
  const upDrop = await startFakeUpstreamProxy("drop");
  const proxyDrop = new PoolEgressTcpProxy({ upstreamProxyUrl: upDrop.url, hosts: [] });
  await proxyDrop.listen();
  try {
    const parsedLocal = new URL(proxyDrop.url);
    const localAuth = "Basic " + Buffer.from(`${parsedLocal.username}:${parsedLocal.password}`).toString("base64");
    const res = await rawConnect({ host: "127.0.0.1", port: Number(parsedLocal.port) }, "api.anthropic.com:443", localAuth);
    assert.match(res.statusLine, /^HTTP\/1\.1 502 /);
    res.socket.destroy();
  } finally {
    await proxyDrop.close();
    await upDrop.close();
  }

  // 5. Hosts split (hosts=["api.anthropic.com"]): matched -> upstream, unmatched -> direct
  const directEcho = net.createServer((s) => s.on("data", (d) => s.write(`DIRECT:${d.toString("utf8")}`)));
  await new Promise<void>((resolve) => directEcho.listen(0, "127.0.0.1", resolve));
  const directPort = (directEcho.address() as net.AddressInfo).port;
  const upSplit = await startFakeUpstreamProxy("ok-echo");
  const proxySplit = new PoolEgressTcpProxy({ upstreamProxyUrl: upSplit.url, hosts: ["api.anthropic.com"] });
  await proxySplit.listen();
  try {
    const parsedLocal = new URL(proxySplit.url);
    const localAuth = "Basic " + Buffer.from(`${parsedLocal.username}:${parsedLocal.password}`).toString("base64");

    const matched = await rawConnect({ host: "127.0.0.1", port: Number(parsedLocal.port) }, "api.anthropic.com:443", localAuth);
    assert.match(matched.statusLine, /^HTTP\/1\.1 200 /);
    matched.socket.write("ping");
    const mData = await new Promise<string>((r) => matched.socket.once("data", (d) => r(d.toString("utf8"))));
    assert.equal(mData, "ECHO:api.anthropic.com:443:ping");
    matched.socket.destroy();
    assert.equal(upSplit.hits.length, 1);

    const unmatched = await rawConnect({ host: "127.0.0.1", port: Number(parsedLocal.port) }, `127.0.0.1:${directPort}`, localAuth);
    assert.match(unmatched.statusLine, /^HTTP\/1\.1 200 /);
    unmatched.socket.write("pong");
    const uData = await new Promise<string>((r) => unmatched.socket.once("data", (d) => r(d.toString("utf8"))));
    assert.equal(uData, "DIRECT:pong");
    unmatched.socket.destroy();
    assert.equal(upSplit.hits.length, 1, "unmatched host must not hit upstream proxy");
  } finally {
    await proxySplit.close();
    await upSplit.close();
    await new Promise<void>((resolve) => directEcho.close(() => resolve()));
  }
});

test("PoolEgressProxy (Unix socket) upstream proxy_url mode: zero local DNS, 502 on 407, 403 on private", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-egress-unix-"));
  const sockPath = join(dir, "egress.sock");
  const upOk = await startFakeUpstreamProxy("ok-echo");
  const proxy = new PoolEgressProxy({ socketPath: sockPath, upstreamProxyUrl: upOk.url, callbackPort: 45123, noteRequest: () => {} });
  await proxy.listen();
  try {
    // Public domain forwarded without local DNS
    const okRes = await rawConnect({ path: sockPath }, "accounts.nonexistent.example:443");
    assert.match(okRes.statusLine, /^HTTP\/1\.1 200 /);
    okRes.socket.write("hi");
    const echoed = await new Promise<string>((r) => okRes.socket.once("data", (d) => r(d.toString("utf8"))));
    assert.equal(echoed, "ECHO:accounts.nonexistent.example:443:hi");
    okRes.socket.destroy();
    assert.equal(upOk.hits.length, 1);

    // Private target rejected 403
    const privRes = await rawConnect({ path: sockPath }, "169.254.169.254:443");
    assert.match(privRes.statusLine, /^HTTP\/1\.1 403 /);
    privRes.socket.destroy();
  } finally {
    await proxy.close();
    await upOk.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("login_egress_override lifecycle: active not pruned, done pruned on match/rotation/60s TTL, and auto-expires on read", () => {
  clearAllLoginEgressOverrides();
  const oldUrl = "http://slot-old:tok1@10.77.1.1:12360";
  const newUrl = "http://slot-new:tok2@10.77.1.1:12360";
  const rotatedUrl = "http://slot-new:tok3@10.77.1.1:12360";
  let currentCfg: { role: "pool" | "none"; egress_strict: boolean; account_egress: Record<string, { proxy_url?: string }> } = {
    role: "pool",
    egress_strict: true,
    account_egress: { "prof-a": { proxy_url: oldUrl } },
  };
  readPoolEgressFrom(() => currentCfg);
  try {
    // 1. Active (not done) override beats stale account_egress and is NOT pruned while login is still running.
    setLoginEgressOverride("prof-a", newUrl);
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 1000), { kind: "proxy", proxyUrl: newUrl, hosts: [] });
    pruneSyncedLoginEgressOverrides({ "prof-a": { proxy_url: newUrl } }, 100_000);
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 100_000), { kind: "proxy", proxyUrl: newUrl, hosts: [] });

    // 2. Once marked done, stale config keeps override until TTL, while matching sync prunes it.
    markLoginEgressOverrideDone("prof-a", 10_000);
    pruneSyncedLoginEgressOverrides({ "prof-a": { proxy_url: oldUrl } }, 20_000);
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 20_000), { kind: "proxy", proxyUrl: newUrl, hosts: [] });
    currentCfg = { role: "pool", egress_strict: true, account_egress: { "prof-a": { proxy_url: newUrl } } };
    pruneSyncedLoginEgressOverrides(currentCfg.account_egress, 25_000);
    // Switch currentCfg to oldUrl to prove override was truly deleted (not merely shadowed).
    currentCfg = { role: "pool", egress_strict: true, account_egress: { "prof-a": { proxy_url: oldUrl } } };
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 25_000), { kind: "proxy", proxyUrl: oldUrl, hosts: [] });

    // 3. Token rotation (tok3 !== tok1 prevConfigUrl): prunes immediately so rotated token is never shadowed.
    setLoginEgressOverride("prof-a", newUrl);
    markLoginEgressOverrideDone("prof-a", 30_000);
    currentCfg = { role: "pool", egress_strict: true, account_egress: { "prof-a": { proxy_url: rotatedUrl } } };
    pruneSyncedLoginEgressOverrides(currentCfg.account_egress, 31_000);
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 31_000), { kind: "proxy", proxyUrl: rotatedUrl, hosts: [] });

    // 4. Console refuses bind / unbinds: 60s grace TTL expires on prune AND automatically on resolvePoolEgress read.
    currentCfg = { role: "pool", egress_strict: true, account_egress: { "prof-a": { proxy_url: oldUrl } } };
    setLoginEgressOverride("prof-a", newUrl);
    markLoginEgressOverrideDone("prof-a", 50_000);
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 50_000 + LOGIN_EGRESS_OVERRIDE_TTL_MS - 1), { kind: "proxy", proxyUrl: newUrl, hosts: [] });
    // Read-time auto-expiry without any put_pool_config / prune call:
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 50_000 + LOGIN_EGRESS_OVERRIDE_TTL_MS), { kind: "proxy", proxyUrl: oldUrl, hosts: [] });

    // Prune-time TTL expiry when account_egress removed the profile:
    setLoginEgressOverride("prof-a", newUrl);
    markLoginEgressOverrideDone("prof-a", 120_000);
    pruneSyncedLoginEgressOverrides({}, 120_000 + LOGIN_EGRESS_OVERRIDE_TTL_MS);
    assert.deepEqual(resolvePoolEgress("prof-a", undefined, undefined, 120_000 + LOGIN_EGRESS_OVERRIDE_TTL_MS), { kind: "proxy", proxyUrl: oldUrl, hosts: [] });
  } finally {
    clearAllLoginEgressOverrides();
    readPoolEgressFrom(() => null);
  }
});

test("parsePoolConfig rejects dns_server without source_ip even when proxy_url is present", () => {
  assert.throws(
    () =>
      parsePoolConfig({
        revision: 1,
        role: "pool",
        account_egress: {
          "prof-a": { proxy_url: "http://slot1:tok@10.77.1.1:12360", dns_server: "10.77.1.1" },
        },
      }),
    /dns_server requires source_ip/,
  );
});

test("isPoolEgressStrict returns false when pool.json is missing (ENOENT) and fails closed (true) when corrupted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-egress-strict-"));
  readPoolEgressFrom(() => null, null);
  try {
    // Missing pool.json -> false (ordinary non-pool station)
    assert.equal(isPoolEgressStrict(dir), false);

    // Corrupted JSON -> true (fail-closed)
    await mkdir(join(dir, "share"), { recursive: true });
    await writeFile(join(dir, "share", "pool.json"), "{not-valid-json", "utf8");
    assert.equal(isPoolEgressStrict(dir), true);

    // Non-object JSON -> true (fail-closed)
    await writeFile(join(dir, "share", "pool.json"), "[]", "utf8");
    assert.equal(isPoolEgressStrict(dir), true);

    // Valid JSON with egress_strict: false -> false
    await writeFile(join(dir, "share", "pool.json"), JSON.stringify({ role: "pool", egress_strict: false }), "utf8");
    assert.equal(isPoolEgressStrict(dir), false);

    // Valid JSON with egress_strict: true -> true
    await writeFile(join(dir, "share", "pool.json"), JSON.stringify({ role: "pool", egress_strict: true }), "utf8");
    assert.equal(isPoolEgressStrict(dir), true);

    // Throwing in-memory snapshot -> true (fail-closed)
    readPoolEgressFrom(() => {
      throw new Error("corrupt");
    });
    assert.equal(isPoolEgressStrict(dir), true);
  } finally {
    readPoolEgressFrom(() => null, null);
    await rm(dir, { recursive: true, force: true });
  }
});

test("profileFetch via proxy_url times out on hanging CONNECT handshake when no AbortSignal is supplied", async () => {
  const openSockets = new Set<net.Socket>();
  const hangingProxy = net.createServer((sock) => {
    openSockets.add(sock);
    sock.on("close", () => openSockets.delete(sock));
    // Intentionally never responds to CONNECT
  });
  await new Promise<void>((resolve) => hangingProxy.listen(0, "127.0.0.1", resolve));
  const port = (hangingProxy.address() as net.AddressInfo).port;
  try {
    await assert.rejects(
      () =>
        profileFetch("http://api.nonexistent.example/v1/test", {
          proxyUrl: `http://slot1:secret@127.0.0.1:${port}`,
          connectTimeoutMs: 120,
        }),
      /CONNECT handshake timed out/,
    );
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise<void>((resolve) => hangingProxy.close(() => resolve()));
  }
});

test("applyLoginEgressProxyEnv sets loopback proxy vars and strips host NO_PROXY", () => {
  const env = applyLoginEgressProxyEnv({
    HTTP_PROXY: "http://stale:9999",
    NO_PROXY: "*.anthropic.com,localhost",
    no_proxy: "*",
  }, "http://u1:p1@127.0.0.1:44444");
  assert.equal(env.HTTPS_PROXY, "http://u1:p1@127.0.0.1:44444");
  assert.equal(env.https_proxy, "http://u1:p1@127.0.0.1:44444");
  assert.equal(env.HTTP_PROXY, "http://u1:p1@127.0.0.1:44444");
  assert.equal(env.ALL_PROXY, "http://u1:p1@127.0.0.1:44444");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(env.no_proxy, "localhost,127.0.0.1,::1");
});

test("profileFetch via proxy_url routes through upstream HTTP CONNECT proxy and fails closed on upstream 407", async () => {
  const hits: UpstreamHit[] = [];
  const openSockets = new Set<net.Socket>();
  const connectProxy = net.createServer((sock) => {
    openSockets.add(sock);
    sock.on("close", () => openSockets.delete(sock));
    let buf = "";
    const onConnect = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", onConnect);
      const lines = buf.slice(0, end).split("\r\n");
      const target = (lines[0] ?? "").split(" ")[1] ?? "";
      let auth: string | undefined;
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(":");
        if (idx > 0 && lines[i].slice(0, idx).trim().toLowerCase() === "proxy-authorization") {
          auth = lines[i].slice(idx + 1).trim();
        }
      }
      hits.push({ target, auth });
      if (target.startsWith("reject.example:")) {
        sock.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      let reqBuf = buf.slice(end + 4);
      const maybeAnswer = () => {
        if (!reqBuf.includes("\r\n\r\n")) return;
        const payload = JSON.stringify({ ok: true, via: "connect-proxy" });
        sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`);
      };
      maybeAnswer();
      sock.on("data", (d) => {
        reqBuf += d.toString("latin1");
        maybeAnswer();
      });
    };
    sock.on("data", onConnect);
  });
  await new Promise<void>((resolve) => connectProxy.listen(0, "127.0.0.1", resolve));
  const port = (connectProxy.address() as net.AddressInfo).port;
  const proxyUrl = `http://slot-7:secret7@127.0.0.1:${port}`;
  try {
    const res = await profileFetch("http://api.nonexistent.example/v1/test", {
      proxyUrl,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, via: "connect-proxy" });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.target, "api.nonexistent.example:80");
    assert.equal(hits[0]?.auth, "Basic " + Buffer.from("slot-7:secret7").toString("base64"));

    // Fail-Closed when upstream returns 407 (must reject, never fall back to direct)
    await assert.rejects(
      () => withProfileEgress("p1", () => profileFetch("http://reject.example/v1/test", { proxyUrl, signal: AbortSignal.timeout(3000) })),
    );
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise<void>((resolve) => connectProxy.close(() => resolve()));
  }
});

test("X11PoolBrowser launch args with egressProxyUrl use pool-netns --proxy-sock and @POOL_PROXY_URL@ placeholder", () => {
  const { args } = x11PoolLaunchArgs({
    helper: "/usr/local/bin/pool-netns",
    uid: 1000,
    gid: 1000,
    proxySock: "/tmp/run/egress.sock",
    chromium: "/usr/bin/google-chrome-stable",
    profile: "/tmp/profile",
    initialUrl: "https://accounts.google.com",
    display: ":99",
    xauthority: "/tmp/run/xauth",
    width: 1280,
    height: 900,
  });
  assert.ok(args.includes("--proxy-sock"));
  assert.ok(args.includes("/tmp/run/egress.sock"));
  assert.ok(args.includes("--proxy-server=@POOL_PROXY_URL@"));
  assert.ok(args.includes("--proxy-bypass-list=<-loopback>"));
  assert.ok(!args.includes("--egress-source-ip"));
  assert.ok(!args.some((a) => a.startsWith("--remote-debugging-port")));
});

test("resolvePoolEgress falls back to <dataDir>/share/pool.json when poolEgressSource returns null", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-pool-egress-disk-fallback-"));
  try {
    // Missing pool.json -> default (non-pool station)
    readPoolEgressFrom(() => null, dir);
    assert.deepEqual(resolvePoolEgress("prof-1"), { kind: "default" });

    // Valid pool.json -> resolves proxy_url and egress_strict before Sharing starts
    await mkdir(join(dir, "share"), { recursive: true });
    await writeFile(
      join(dir, "share", "pool.json"),
      JSON.stringify({
        role: "pool",
        egress_strict: true,
        account_egress: {
          "prof-1": { proxy_url: "http://slot1:secret@127.0.0.1:18080", hosts: ["api.anthropic.com"] },
        },
      }),
    );
    const route = resolvePoolEgress("prof-1");
    assert.deepEqual(route, {
      kind: "proxy",
      proxyUrl: "http://slot1:secret@127.0.0.1:18080",
      hosts: ["api.anthropic.com"],
    });
    const unmapped = resolvePoolEgress("prof-unmapped");
    assert.equal(unmapped.kind, "refused");

    // Corrupted pool.json -> fail-closed refused
    await writeFile(join(dir, "share", "pool.json"), "{corrupt-json");
    const broken = resolvePoolEgress("prof-1");
    assert.equal(broken.kind, "refused");
  } finally {
    readPoolEgressFrom(() => null, null);
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkProfile injects loopback egress proxy env for claude auth status and fails closed under egress_strict", async (t) => {
  if (platform.os === "windows") {
    t.skip("POSIX shell stub");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "sf-pool-egress-check-profile-"));
  const binDir = join(dir, "bin");
  const homeDir = join(dir, "home");
  const envLog = join(dir, "env.json");
  const invokedMarker = join(dir, "invoked");
  await mkdir(binDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  const stub = join(binDir, "claude");
  await writeFile(
    stub,
    `#!/bin/sh
touch "${invokedMarker}"
printf '{"HTTPS_PROXY":"%s","https_proxy":"%s","ALL_PROXY":"%s","NO_PROXY":"%s","no_proxy":"%s"}\n' "$HTTPS_PROXY" "$https_proxy" "$ALL_PROXY" "$NO_PROXY" "$no_proxy" > "${envLog}"
printf '{"loggedIn":false}\n'
exit 1
`,
  );
  await chmod(stub, 0o755);

  const ensured: Array<{ proxyUrl: string; hosts: readonly string[] }> = [];
  readPoolEgressFrom(() => ({
    role: "pool",
    egress_strict: true,
    account_egress: {
      "prof-claude-bound": { proxy_url: "http://slot9:pass9@127.0.0.1:18089" },
    },
  }));
  setPoolEgressUpstreamTcpProxyEnsurer(async (proxyUrl, hosts) => {
    ensured.push({ proxyUrl, hosts });
    return "http://127.0.0.1:41999";
  });

  try {
    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      ALL_PROXY: "http://10.0.0.1:9999",
      NO_PROXY: "*,api.anthropic.com,example.com",
      no_proxy: "*,api.anthropic.com",
    };

    // 1. Bound profile: claude auth status receives loopback proxy env and scrubbed NO_PROXY/ALL_PROXY
    const res = await checkProfile({
      runtime: "claude",
      kind: "subscription",
      key: "",
      via: {},
      profile: {
        id: "prof-claude-bound",
        name: "claude-bound",
        home: homeDir,
        access: { kind: "subscription" },
        runtimes: ["claude"],
        models: [],
        named: [],
        backgroundOnMessage: true,
      },
      home: homeDir,
      env: baseEnv,
      machine: false,
    });
    assert.equal(res.state, "login");
    assert.equal(ensured.length, 1);
    assert.equal(ensured[0]?.proxyUrl, "http://slot9:pass9@127.0.0.1:18089");
    const seen = JSON.parse(await readFile(envLog, "utf8")) as Record<string, string>;
    assert.equal(seen.HTTPS_PROXY, "http://127.0.0.1:41999");
    assert.equal(seen.https_proxy, "http://127.0.0.1:41999");
    assert.equal(seen.ALL_PROXY, "");
    assert.equal(seen.NO_PROXY, "127.0.0.1,localhost,::1");
    assert.equal(seen.no_proxy, "127.0.0.1,localhost,::1");

    // 2. Unbound profile under egress_strict: fail-closed, never spawns claude subprocess
    await rm(invokedMarker, { force: true });
    const refused = await checkProfile({
      runtime: "claude",
      kind: "subscription",
      key: "",
      via: {},
      profile: {
        id: "prof-claude-unbound",
        name: "claude-unbound",
        home: homeDir,
        access: { kind: "subscription" },
        runtimes: ["claude"],
        models: [],
        named: [],
        backgroundOnMessage: true,
      },
      home: homeDir,
      env: baseEnv,
      machine: false,
    });
    assert.equal(refused.state, "failed");
    assert.match(refused.detail, /egress_strict/);
    await assert.rejects(() => readFile(invokedMarker, "utf8"), { code: "ENOENT" });

    // 3. claudeProbe under egress_strict unbound profile: fail-closed, never spawns claude subprocess
    const probeRes = await withProfileEgress("prof-claude-unbound", () =>
      claudeProbe(baseEnv, homeDir, "tok-test", 5_000),
    );
    assert.deepEqual(probeRes, { failed: true });
    await assert.rejects(() => readFile(invokedMarker, "utf8"), { code: "ENOENT" });

    // 4. childEgressEnv auto-reads ALS profile id from withProfileEgress
    const envFromAls = await withProfileEgress("prof-claude-bound", () => childEgressEnv(baseEnv));
    assert.equal(envFromAls.HTTPS_PROXY, "http://127.0.0.1:41999");
    assert.equal(envFromAls.ALL_PROXY, undefined);
    assert.equal(envFromAls.NO_PROXY, "127.0.0.1,localhost,::1");

    // 5. corrupt_reason in in-memory poolEgressConfig fails closed without degrading to default
    readPoolEgressFrom(() => ({ role: "pool", egress_strict: true, corrupt_reason: "pool.json is corrupted" }));
    assert.equal(isPoolEgressStrict(), true);
    assert.deepEqual(resolvePoolEgress("prof-claude-bound"), { kind: "refused", reason: "pool.json is corrupted" });
  } finally {
    setPoolEgressUpstreamTcpProxyEnsurer(null);
    readPoolEgressFrom(() => null, null);
    await rm(dir, { recursive: true, force: true });
  }
});
