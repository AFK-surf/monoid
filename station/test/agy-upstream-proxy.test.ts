import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGY_PROXY_JITTER_RATIO,
  AGY_PROXY_LEVELS,
  AGY_PROXY_MAX_STALL_MS,
  AGY_PROXY_RESET_FILE,
  AGY_PROXY_VERIFIED_VERSIONS,
  AGY_STALL_WATCHDOG_MS,
  AgyStreamBackoff,
  MONITORED_TARGET,
  createAgyConnectProxy,
  hasCustomUpstreamProxyEnv,
  isVerifiedAgyVersion,
  jitterTimeoutMs,
  parseAgyVersion,
  parseCliArgs,
  parseConnectTarget,
  scrubDiagnosticEnv,
  stripIpv6Brackets,
  verifyProxyAuth,
  type AgyConnectProxyHandle,
} from "../assets/agents/agy-upstream-proxy.mjs";

const PROXY_SCRIPT = fileURLToPath(new URL("../assets/agents/agy-upstream-proxy.mjs", import.meta.url));
const FAKE_AGY = fileURLToPath(new URL("./fake/agy.mjs", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "agy-proxy-test-"));
const cleanups: (() => Promise<void> | void)[] = [];

after(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {}
  }
  rmSync(workDir, { recursive: true, force: true });
});

class FakeClock {
  #now = 1_000_000;
  #nextId = 1;
  #timers = new Map<number, { at: number; fn: () => void }>();

  now = () => this.#now;

  setTimer = (fn: () => void, ms: number) => {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, ms), fn });
    return id;
  };

  clearTimer = (handle: unknown) => {
    this.#timers.delete(handle as number);
  };

  get pending(): number {
    return this.#timers.size;
  }

  advance(ms: number) {
    const target = this.#now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of this.#timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.#timers.get(earliestId)!;
      this.#timers.delete(earliestId);
      this.#now = entry.at;
      entry.fn();
    }
    this.#now = target;
  }
}

async function flushIo(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function listenTcp(
  handler: (socket: net.Socket) => void,
  host = "127.0.0.1",
): Promise<{ server: net.Server; port: number; sockets: Set<net.Socket> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    handler(sock);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { server, port, sockets };
}

function openConnectTunnel(
  proxyPort: number,
  target: string,
  authHeader?: string,
): Promise<{ status: number; rawHeader: string; socket: net.Socket; extra: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port: proxyPort });
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      socket.off("data", onData);
      socket.off("error", onErr);
      const rawHeader = buf.subarray(0, idx).toString("utf8");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(rawHeader)?.[1] ?? 0);
      const extra = buf.subarray(idx + 4);
      resolve({ status, rawHeader, socket, extra });
    };
    const onErr = (err: Error) => {
      socket.off("data", onData);
      reject(err);
    };
    socket.on("data", onData);
    socket.on("error", onErr);
    socket.once("connect", () => {
      const authLine = authHeader !== undefined ? `Proxy-Authorization: ${authHeader}\r\n` : "";
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authLine}\r\n`);
    });
  });
}

function basicAuth(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

function waitSocketData(socket: net.Socket, minBytes = 1): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length >= minBytes) {
        cleanup();
        resolve(acc);
      }
    };
    const onClose = () => {
      cleanup();
      resolve(acc);
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onErr);
    };
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.once("error", onErr);
  });
}

function waitSocketClose(socket: net.Socket): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

async function untilCond(cond: () => boolean, maxTicks = 200): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (cond()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.ok(cond(), "condition was not satisfied");
}

test("exact verified agy version gate rejects prereleases and unverified versions, and CLI args support --verified", () => {
  assert.deepEqual([...AGY_PROXY_VERIFIED_VERSIONS], ["1.5.20", "1.5.25"]);
  assert.equal(parseAgyVersion("1.5.20"), "1.5.20");
  assert.equal(parseAgyVersion("agy 1.5.25\n"), "1.5.25");
  assert.equal(parseAgyVersion("v1.5.20"), "1.5.20");
  assert.equal(parseAgyVersion("1.5.20-rc.1"), null);
  assert.equal(parseAgyVersion("1.5.25-beta.2"), null);
  assert.equal(parseAgyVersion("1.5.20+build.1"), null);
  assert.equal(parseAgyVersion("1.5.20.1"), null);

  assert.equal(isVerifiedAgyVersion("1.5.20"), true);
  assert.equal(isVerifiedAgyVersion("1.5.25"), true);
  assert.equal(isVerifiedAgyVersion("antigravity-cli v1.5.20\n"), true);
  assert.equal(isVerifiedAgyVersion("1.5.20-rc.1"), false);
  assert.equal(isVerifiedAgyVersion("1.5.25-beta.1"), false);
  assert.equal(isVerifiedAgyVersion("1.5.25+dirty"), false);
  assert.equal(isVerifiedAgyVersion("1.5.19"), false);
  assert.equal(isVerifiedAgyVersion("1.5.21"), false);
  assert.equal(isVerifiedAgyVersion("1.6.0"), false);
  assert.equal(isVerifiedAgyVersion(""), false);

  assert.deepEqual(parseCliArgs(["--", "agy", "acp"]), { verified: false, command: "agy", args: ["acp"] });
  assert.deepEqual(parseCliArgs(["--verified", "--", "agy", "acp"]), { verified: true, command: "agy", args: ["acp"] });
  assert.equal(parseCliArgs(["--unknown", "--", "agy"]), null);
  assert.equal(parseCliArgs(["--"]), null);
});

test("jittered backoff budgets stay >= 150s at Level 0, strictly below AGY_STALL_MS at Level 1, and escalate cleanly", () => {
  assert.equal(AGY_STALL_WATCHDOG_MS, 240_000);
  assert.equal(AGY_PROXY_MAX_STALL_MS, 225_000);

  // Verify exact bounds across extreme random values (0.0 and 1.0).
  for (const levelIdx of [0, 1]) {
    const base = AGY_PROXY_LEVELS[levelIdx]!.stallMs;
    const lo = jitterTimeoutMs(base, AGY_PROXY_JITTER_RATIO, () => 0, AGY_PROXY_MAX_STALL_MS)!;
    const hi = jitterTimeoutMs(base, AGY_PROXY_JITTER_RATIO, () => 1, AGY_PROXY_MAX_STALL_MS)!;
    assert.ok(lo < hi, `level ${levelIdx} jitter must span a range`);
    assert.ok(hi <= AGY_PROXY_MAX_STALL_MS, `level ${levelIdx} max ${hi} must stay <= ${AGY_PROXY_MAX_STALL_MS}`);
    assert.ok(hi < AGY_STALL_WATCHDOG_MS, `level ${levelIdx} max ${hi} must stay strictly below AGY_STALL_MS`);
    if (levelIdx === 0) {
      assert.ok(lo >= 150_000, `level 0 min ${lo} must stay >= 150s to protect healthy long thinking`);
    }
  }
  const l0Max = jitterTimeoutMs(AGY_PROXY_LEVELS[0]!.stallMs, AGY_PROXY_JITTER_RATIO, () => 1, AGY_PROXY_MAX_STALL_MS)!;
  const l1Min = jitterTimeoutMs(AGY_PROXY_LEVELS[1]!.stallMs, AGY_PROXY_JITTER_RATIO, () => 0, AGY_PROXY_MAX_STALL_MS)!;
  assert.ok(l1Min > l0Max, `Level 1 min (${l1Min}) must exceed Level 0 max (${l0Max})`);

  // Even an oversized custom base gets hard-clamped to maxStallMs.
  assert.equal(jitterTimeoutMs(235_000, 0.15, () => 1, AGY_PROXY_MAX_STALL_MS), AGY_PROXY_MAX_STALL_MS);

  const backoff = new AgyStreamBackoff({ jitterRatio: 0 });
  assert.equal(backoff.currentBudget().stallMs, 165_000);
  assert.deepEqual(backoff.recordReset(1000), { level: 1, shouldNotify: true });
  assert.equal(backoff.currentBudget().stallMs, 205_000);
  assert.equal(backoff.noteRetryStart(), 1);
  assert.equal(backoff.noteRetryStart(), 0);
  assert.equal(backoff.recordSuccess(999), false);
  assert.deepEqual(backoff.recordReset(2000), { level: 2, shouldNotify: true });
  assert.equal(backoff.currentBudget().stallMs, null);
  assert.equal(backoff.noteRetryStart(), 2);
  assert.deepEqual(backoff.recordReset(3000), { level: 3, shouldNotify: false });
  assert.equal(backoff.recordSuccess(3001), true);
  assert.equal(backoff.resets, 0);
  assert.equal(backoff.currentBudget().level, 0);
});

test("auth, env detection, diagnostic scrubbing, and CONNECT target parsing helpers", () => {
  assert.equal(hasCustomUpstreamProxyEnv({ PATH: "/usr/bin" }), false);
  assert.equal(hasCustomUpstreamProxyEnv({ CLOUD_CODE_URL: "https://example.com" }), true);
  assert.equal(hasCustomUpstreamProxyEnv({ AGY_LLM_GATEWAY_PROXY_URL: "http://127.0.0.1:8888" }), true);
  assert.equal(hasCustomUpstreamProxyEnv({ https_proxy: "http://127.0.0.1:8080" }), true);
  assert.equal(hasCustomUpstreamProxyEnv({ HTTP_PROXY: "http://127.0.0.1:8080" }), true);
  assert.equal(hasCustomUpstreamProxyEnv({ ALL_PROXY: "socks5://127.0.0.1:1080" }), true);
  assert.equal(hasCustomUpstreamProxyEnv({ CLOUD_CODE_URL: "  " }), false);

  assert.equal(verifyProxyAuth("Basic abc", "Basic abc"), true);
  assert.equal(verifyProxyAuth("Basic abd", "Basic abc"), false);
  assert.equal(verifyProxyAuth(undefined, "Basic abc"), false);

  assert.equal(stripIpv6Brackets("[::1]"), "::1");
  assert.equal(stripIpv6Brackets("127.0.0.1"), "127.0.0.1");

  assert.deepEqual(parseConnectTarget("Daily-CloudCode-PA.googleapis.com:443"), {
    host: "daily-cloudcode-pa.googleapis.com",
    port: 443,
    canonical: MONITORED_TARGET,
  });
  assert.deepEqual(parseConnectTarget("[::1]:8443"), { host: "::1", port: 8443, canonical: "[::1]:8443" });
  assert.equal(parseConnectTarget("bad/host:443"), null);
  assert.equal(parseConnectTarget("host:99999"), null);

  const scrubbed = scrubDiagnosticEnv({
    PATH: "/usr/bin",
    NODE_DEBUG: "http,child_process",
    NODE_OPTIONS: "--inspect",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/ca.pem",
  });
  assert.equal(scrubbed.NODE_DEBUG, undefined);
  assert.equal(scrubbed.NODE_OPTIONS, undefined);
  assert.equal(scrubbed.NODE_EXTRA_CA_CERTS, "/etc/ssl/ca.pem");
});

test("CONNECT-only TCP proxy rejects plain HTTP (405), checks auth (407), blocks literal & resolved-IP self-loops (508), and relays IPv6 CONNECT", async () => {
  const clock = new FakeClock();
  const echoV4 = await listenTcp((sock) => {
    sock.on("data", (chunk) => sock.write(chunk));
  }, "127.0.0.1");

  const proxy: AgyConnectProxyHandle = await createAgyConnectProxy({
    stateDir: join(workDir, "connect-only"),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    lookup: (hostname, opts, cb) => {
      const callback = typeof opts === "function" ? opts : cb;
      if (hostname === "loop-alias.test") {
        if (typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all) {
          (callback as (err: null, addrs: { address: string; family: number }[]) => void)(null, [{ address: "127.0.0.1", family: 4 }]);
        } else {
          (callback as (err: null, addr: string, family: number) => void)(null, "127.0.0.1", 4);
        }
        return;
      }
      if (hostname === "::1") {
        if (typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all) {
          (callback as (err: null, addrs: { address: string; family: number }[]) => void)(null, [{ address: "::1", family: 6 }]);
        } else {
          (callback as (err: null, addr: string, family: number) => void)(null, "::1", 6);
        }
        return;
      }
      if (typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all) {
        (callback as (err: null, addrs: { address: string; family: number }[]) => void)(null, [{ address: "127.0.0.1", family: 4 }]);
      } else {
        (callback as (err: null, addr: string, family: number) => void)(null, "127.0.0.1", 4);
      }
    },
  });
  cleanups.push(() => proxy.close());
  const auth = basicAuth(proxy.authUser, proxy.authPass);

  // 1. Unauthenticated and wrong-password CONNECT -> 407.
  const noAuth = await openConnectTunnel(proxy.port, `127.0.0.1:${echoV4.port}`);
  assert.equal(noAuth.status, 407);
  noAuth.socket.destroy();

  const badAuth = await openConnectTunnel(proxy.port, `127.0.0.1:${echoV4.port}`, basicAuth(proxy.authUser, "wrong"));
  assert.equal(badAuth.status, 407);
  badAuth.socket.destroy();

  // 2. Plain HTTP (even authenticated with a bearer header) -> 405 Method Not Allowed (never relayed).
  const plainStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxy.port,
        method: "POST",
        path: `http://127.0.0.1:${echoV4.port}/mcp`,
        headers: {
          "Proxy-Authorization": auth,
          Authorization: "Bearer must-not-relay",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
  assert.equal(plainStatus, 405, "plain HTTP must be unconditionally rejected on CONNECT-only proxy");

  // 3. Literal self-loop -> 508.
  const selfLit = await openConnectTunnel(proxy.port, `127.0.0.1:${proxy.port}`, auth);
  assert.equal(selfLit.status, 508);
  selfLit.socket.destroy();

  // 4. Resolved-IP self-loop (non-literal hostname resolving to 127.0.0.1:<proxyPort>) -> 508.
  const selfAlias = await openConnectTunnel(proxy.port, `loop-alias.test:${proxy.port}`, auth);
  assert.equal(selfAlias.status, 508, "resolved loopback peer matching own port must return 508");
  selfAlias.socket.destroy();

  // 5. Authenticated CONNECT to IPv4 echoes bytes transparently.
  const okV4 = await openConnectTunnel(proxy.port, `127.0.0.1:${echoV4.port}`, auth);
  assert.equal(okV4.status, 200);
  const payload = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5]);
  const echoedP = waitSocketData(okV4.socket, payload.length);
  okV4.socket.write(payload);
  assert.deepEqual(await echoedP, payload);
  okV4.socket.destroy();

  // 6. Authenticated CONNECT to IPv6 literal `[::1]:<port>` works when IPv6 loopback is available.
  let echoV6: { server: net.Server; port: number } | null = null;
  try {
    echoV6 = await listenTcp((sock) => sock.on("data", (c) => sock.write(c)), "::1");
  } catch {}
  if (echoV6 !== null) {
    const okV6 = await openConnectTunnel(proxy.port, `[::1]:${echoV6.port}`, auth);
    assert.equal(okV6.status, 200);
    const v6EchoP = waitSocketData(okV6.socket, 4);
    okV6.socket.write("ipv6");
    assert.equal((await v6EchoP).toString("utf8"), "ipv6");
    okV6.socket.destroy();
  }
});

test("finite headersTimeout and maxPendingConnections bound unauthenticated local clients deterministically", async () => {
  const clock = new FakeClock();
  const proxy = await createAgyConnectProxy({
    stateDir: join(workDir, "pending-cap"),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    headersTimeoutMs: 5_000,
    maxPendingConnections: 2,
  });
  cleanups.push(() => proxy.close());

  const s1 = net.connect({ host: "127.0.0.1", port: proxy.port });
  const s2 = net.connect({ host: "127.0.0.1", port: proxy.port });
  await Promise.all([
    new Promise<void>((r) => s1.once("connect", () => r())),
    new Promise<void>((r) => s2.once("connect", () => r())),
  ]);
  await untilCond(() => clock.pending === 2);

  // 3rd unauthenticated connection exceeds maxPendingConnections=2 and is immediately closed.
  const s3 = net.connect({ host: "127.0.0.1", port: proxy.port });
  s3.on("error", () => {});
  await waitSocketClose(s3);

  // Advancing fake clock to headersTimeoutMs closes stalled pending sockets s1 and s2.
  const c1 = waitSocketClose(s1);
  const c2 = waitSocketClose(s2);
  clock.advance(5_000);
  await Promise.all([c1, c2]);
  assert.equal(clock.pending, 0);
});

test("deterministic stall ladder: idle keep-alive tunnels never time out, NewSessionTicket/h2 frames never clear backoff, and genuine post-handshake payload recovers", async () => {
  const clock = new FakeClock();
  const stateDir = join(workDir, "ladder");
  const signals: { seq: number; event: string; level: number; at: number }[] = [];

  // Scriptable upstream server representing daily-cloudcode-pa.googleapis.com:443.
  let mode: "idle-keepalive" | "blackhole" | "nst-then-stall" | "recover" = "idle-keepalive";
  let upstreamSeen = 0;
  const monitoredUpstream = await listenTcp((sock) => {
    let flight = 0;
    sock.on("data", () => {
      upstreamSeen += 1;
      flight += 1;
      if (mode === "idle-keepalive") {
        // Flight 1: TLS ServerHello (~2 KB); Flight 2+: HTTP response (~1.5 KB).
        sock.write(Buffer.alloc(flight === 1 ? 2048 : 1536, 0x61));
      } else if (mode === "blackhole") {
        // Flight 1: TLS handshake succeeds; Flight 2 (HTTP POST): silent blackhole!
        if (flight === 1) sock.write(Buffer.alloc(2048, 0x62));
      } else if (mode === "nst-then-stall") {
        // Flight 1: TLS ServerHello; Flight 2: tiny 250 B TLS 1.3 NewSessionTicket / h2 SETTINGS, then stall!
        if (flight === 1) sock.write(Buffer.alloc(2048, 0x63));
        else if (flight === 2) sock.write(Buffer.alloc(250, 0x64));
      } else if (mode === "recover") {
        sock.write(Buffer.alloc(flight === 1 ? 2048 : 1536, 0x65));
      }
    });
  });

  // Unmonitored upstream (e.g., oauth2.googleapis.com:443) stays completely silent.
  let unmonitoredSeen = 0;
  const unmonitoredUpstream = await listenTcp((sock) => {
    sock.on("data", () => {
      unmonitoredSeen += 1;
    });
  });

  const proxy = await createAgyConnectProxy({
    stateDir,
    monitoredTargets: [`127.0.0.1:${monitoredUpstream.port}`],
    levels: [{ stallMs: 165_000 }, { stallMs: 205_000 }],
    jitterRatio: 0,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onSignal: (s) => signals.push(s),
  });
  cleanups.push(() => proxy.close());
  const auth = basicAuth(proxy.authUser, proxy.authPass);

  // 1. Unmonitored target is NEVER stall-killed even after 10x stallMs.
  const unmon = await openConnectTunnel(proxy.port, `127.0.0.1:${unmonitoredUpstream.port}`, auth);
  assert.equal(unmon.status, 200);
  unmon.socket.write(Buffer.alloc(256, 0x41));
  await untilCond(() => unmonitoredSeen === 1);
  clock.advance(2_000_000);
  await flushIo();
  assert.equal(unmon.socket.destroyed, false, "non-monitored CONNECT tunnel must never be stall-killed");
  assert.equal(signals.length, 0);
  unmon.socket.destroy();

  // 2. Idle keep-alive tunnel NEVER times out after finishing an exchange (P1 #3).
  mode = "idle-keepalive";
  const ka = await openConnectTunnel(proxy.port, `127.0.0.1:${monitoredUpstream.port}`, auth);
  assert.equal(ka.status, 200);
  const hs1 = waitSocketData(ka.socket, 2048);
  ka.socket.write(Buffer.alloc(200, 0x16)); // ClientHello
  await hs1;
  const resp1 = waitSocketData(ka.socket, 1536);
  ka.socket.write(Buffer.alloc(300, 0x17)); // HTTP POST 1
  await resp1;
  await flushIo();
  assert.equal(clock.pending, 0, "stall timer must be disarmed as soon as upstream responds");
  clock.advance(2_000_000); // Sit idle for >33 minutes on keep-alive!
  await flushIo();
  assert.equal(ka.socket.destroyed, false, "idle keep-alive tunnel must NEVER be killed as a stall");
  assert.equal(proxy.backoff.resets, 0);
  assert.equal(signals.length, 0);
  // Second request on the SAME keep-alive tunnel still works cleanly.
  const resp2 = waitSocketData(ka.socket, 1536);
  ka.socket.write(Buffer.alloc(300, 0x17));
  assert.equal((await resp2).length, 1536);
  ka.socket.destroy();
  await flushIo();

  // 3. Client abort before stallMs never increments backoff or emits signals.
  mode = "blackhole";
  const aborted = await openConnectTunnel(proxy.port, `127.0.0.1:${monitoredUpstream.port}`, auth);
  const hsAb = waitSocketData(aborted.socket, 2048);
  aborted.socket.write(Buffer.alloc(200, 0x16));
  await hsAb;
  const seenBeforeAb = upstreamSeen;
  aborted.socket.write(Buffer.alloc(300, 0x17));
  await untilCond(() => upstreamSeen > seenBeforeAb);
  clock.advance(100_000);
  aborted.socket.destroy();
  await flushIo();
  clock.advance(200_000);
  assert.equal(proxy.backoff.resets, 0);
  assert.equal(signals.length, 0);

  // 4. Level 0 blackhole triggers reset at 165_000 ms -> backoff.resets = 1, signal "reset" level 1.
  const t0 = await openConnectTunnel(proxy.port, `127.0.0.1:${monitoredUpstream.port}`, auth);
  const hs0 = waitSocketData(t0.socket, 2048);
  t0.socket.write(Buffer.alloc(200, 0x16));
  await hs0;
  const seenBefore0 = upstreamSeen;
  const closed0 = waitSocketClose(t0.socket);
  t0.socket.write(Buffer.alloc(300, 0x17));
  await untilCond(() => upstreamSeen > seenBefore0);
  clock.advance(164_999);
  assert.equal(t0.socket.destroyed, false, "must not reset before Level 0 budget");
  clock.advance(1);
  await closed0;
  assert.equal(proxy.backoff.resets, 1);
  assert.equal(signals.at(-1)?.event, "reset");
  assert.equal(signals.at(-1)?.level, 1);
  const onDisk = JSON.parse(readFileSync(join(stateDir, AGY_PROXY_RESET_FILE), "utf8"));
  assert.equal(onDisk.event, "reset");
  assert.equal(onDisk.level, 1);

  // 5. Post-handshake TLS 1.3 NewSessionTicket (250 B) / h2 SETTINGS does NOT clear backoff (P1 #4).
  mode = "nst-then-stall";
  const tNst = await openConnectTunnel(proxy.port, `127.0.0.1:${monitoredUpstream.port}`, auth);
  const hsNst = waitSocketData(tNst.socket, 2048);
  tNst.socket.write(Buffer.alloc(200, 0x16));
  await hsNst;
  // Retry start signal emitted once for Level 1.
  assert.equal(signals.at(-1)?.event, "retry");
  assert.equal(signals.at(-1)?.level, 1);
  const nstData = waitSocketData(tNst.socket, 250);
  tNst.socket.write(Buffer.alloc(300, 0x17));
  assert.equal((await nstData).length, 250);
  tNst.socket.destroy();
  await flushIo();
  assert.equal(proxy.backoff.resets, 1, "250 B NewSessionTicket / h2 SETTINGS must NEVER clear backoff");

  // 6. Level 1 blackhole triggers reset at 205_000 ms -> backoff.resets = 2 (Level 2 passthrough).
  mode = "blackhole";
  const t1 = await openConnectTunnel(proxy.port, `127.0.0.1:${monitoredUpstream.port}`, auth);
  const hs1b = waitSocketData(t1.socket, 2048);
  t1.socket.write(Buffer.alloc(200, 0x16));
  await hs1b;
  const seenBefore1 = upstreamSeen;
  const closed1 = waitSocketClose(t1.socket);
  t1.socket.write(Buffer.alloc(300, 0x17));
  await untilCond(() => upstreamSeen > seenBefore1);
  clock.advance(204_999);
  assert.equal(t1.socket.destroyed, false, "must not reset before Level 1 budget");
  clock.advance(1);
  await closed1;
  assert.equal(proxy.backoff.resets, 2);
  assert.equal(signals.at(-1)?.event, "reset");
  assert.equal(signals.at(-1)?.level, 2);

  // 7. Level 2 passthrough never resets even after 10x stallMs, and emits retry level 2 once.
  const t2 = await openConnectTunnel(proxy.port, `127.0.0.1:${monitoredUpstream.port}`, auth);
  const hs2 = waitSocketData(t2.socket, 2048);
  t2.socket.write(Buffer.alloc(200, 0x16));
  await hs2;
  assert.equal(signals.at(-1)?.event, "retry");
  assert.equal(signals.at(-1)?.level, 2);
  const seenBefore2 = upstreamSeen;
  t2.socket.write(Buffer.alloc(300, 0x17));
  await untilCond(() => upstreamSeen > seenBefore2);
  clock.advance(2_000_000);
  await flushIo();
  assert.equal(t2.socket.destroyed, false, "Level 2 passthrough must never stall-kill");
  t2.socket.destroy();
  await flushIo();

  // 8. Genuine post-handshake response (>= 128 B client + >= 1024 B upstream across >= 2 flights) resets backoff to 0.
  mode = "recover";
  clock.advance(10);
  const tRec = await openConnectTunnel(proxy.port, `127.0.0.1:${monitoredUpstream.port}`, auth);
  const hsRec = waitSocketData(tRec.socket, 2048);
  tRec.socket.write(Buffer.alloc(200, 0x16));
  await hsRec;
  const respRec = waitSocketData(tRec.socket, 1536);
  tRec.socket.write(Buffer.alloc(300, 0x17));
  assert.equal((await respRec).length, 1536);
  await untilCond(() => proxy.backoff.resets === 0);
  assert.equal(proxy.backoff.currentBudget().level, 0);
  tRec.socket.destroy();
});

test("wrapper CLI drains 2 MiB stdout and 512 KiB stderr without truncating a single byte before exit", async () => {
  if (process.platform === "win32") return;
  const stateDir = join(workDir, "drain-2mb");
  const expectedOut = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < expectedOut.length; i += 1) expectedOut[i] = (i * 31 + 7) & 0xff;
  const expectedErr = Buffer.alloc(512 * 1024);
  for (let i = 0; i < expectedErr.length; i += 1) expectedErr[i] = (i * 17 + 3) & 0xff;
  const expectedOutHash = createHash("sha256").update(expectedOut).digest("hex");
  const expectedErrHash = createHash("sha256").update(expectedErr).digest("hex");

  const childScript = [
    "const out = Buffer.alloc(2 * 1024 * 1024);",
    "for (let i = 0; i < out.length; i++) out[i] = (i * 31 + 7) & 0xff;",
    "const err = Buffer.alloc(512 * 1024);",
    "for (let i = 0; i < err.length; i++) err[i] = (i * 17 + 3) & 0xff;",
    "process.stdout.write(out);",
    "process.stderr.write(err);",
  ].join("");

  const proc = spawn(process.execPath, [PROXY_SCRIPT, "--verified", "--", process.execPath, "-e", childScript], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
  });
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  proc.stdout.on("data", (c: Buffer) => outChunks.push(c));
  proc.stderr.on("data", (c: Buffer) => errChunks.push(c));
  const code = await new Promise<number | null>((resolve) => proc.once("close", resolve));
  assert.equal(code, 0);
  const gotOut = Buffer.concat(outChunks);
  const gotErr = Buffer.concat(errChunks);
  assert.equal(gotOut.length, expectedOut.length, "2 MiB stdout must not truncate even 1 byte");
  assert.equal(gotErr.length, expectedErr.length, "512 KiB stderr must not truncate even 1 byte");
  assert.equal(createHash("sha256").update(gotOut).digest("hex"), expectedOutHash);
  assert.equal(createHash("sha256").update(gotErr).digest("hex"), expectedErrHash);
});

test("wrapper CLI only scrubs diagnostic env when proxy is active and skips duplicate --version probe under --verified", async () => {
  if (process.platform === "win32") return;

  const fakeAgyBin = join(workDir, "fake-agy-shim.sh");
  writeFileSync(fakeAgyBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_AGY)} "$@"\n`, "utf8");
  chmodSync(fakeAgyBin, 0o755);

  // 1. Fail-open on unverified version (1.5.20-rc.1): original NODE_DEBUG preserved, no proxy.
  const stateFailOpen = join(workDir, "cli-fail-open");
  const dumpFailOpen = join(workDir, "cli-fail-open.dump");
  const pFail = spawn(process.execPath, [PROXY_SCRIPT, "--", fakeAgyBin, "acp", "--gemini-dir", join(workDir, "g1")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_AGY_STATE_DIR: stateFailOpen,
      FAKE_AGY_CLI_VERSION: "1.5.20-rc.1",
      FAKE_DUMP: dumpFailOpen,
      NODE_DEBUG: "http",
    },
  });
  pFail.stdin.end();
  await new Promise<void>((resolve) => pFail.once("close", () => resolve()));
  const recFail = JSON.parse(readFileSync(dumpFailOpen, "utf8").trim().split("\n")[0]!);
  assert.equal(recFail.agyProxyUrl, null, "prerelease version must fail open");
  assert.equal(recFail.nodeDebug, "http", "diagnostic env must NOT be scrubbed when proxy is inactive");
  // Wrapper probed --version once when --verified was not passed.
  assert.equal(readFileSync(`${dumpFailOpen}.version`, "utf8").trim().split("\n").length, 1);

  // 2. Active proxy with --verified skips --version probe, scrubs NODE_DEBUG, and sets AGY_LLM_GATEWAY_PROXY_URL.
  const stateActive = join(workDir, "cli-active");
  const dumpActive = join(workDir, "cli-active.dump");
  const pOk = spawn(process.execPath, [PROXY_SCRIPT, "--verified", "--", fakeAgyBin, "acp", "--gemini-dir", join(workDir, "g2")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      STILLFAIL_AGY_STATE_DIR: stateActive,
      FAKE_DUMP: dumpActive,
      NODE_DEBUG: "http",
    },
  });
  const firstReply = new Promise<string>((resolve) => {
    let buf = "";
    const onData = (c: Buffer) => {
      buf += c.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        pOk.stdout.off("data", onData);
        resolve(buf.slice(0, nl));
      }
    };
    pOk.stdout.on("data", onData);
  });
  pOk.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: 1 } })}\n`);
  assert.ok((await firstReply).includes('"protocolVersion":1'));
  pOk.stdin.end();
  await new Promise<void>((resolve) => pOk.once("close", () => resolve()));
  const recOk = JSON.parse(readFileSync(dumpActive, "utf8").trim().split("\n")[0]!);
  assert.match(recOk.agyProxyUrl ?? "", /^http:\/\/p:[0-9a-f]{48}@127\.0\.0\.1:\d+$/);
  assert.equal(recOk.nodeDebug, null, "NODE_DEBUG must be scrubbed when proxy is active");
  assert.equal(existsSync(`${dumpActive}.version`), false, "--verified must skip duplicate --version probe");
});
