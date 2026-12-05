// Per-process loopback HTTPS upstream proxy for Antigravity CLI (`station/assets/agents/agy-upstream-proxy.mjs`):
// verifies build packaging, per-wrapper 192-bit two-level `.localhost` ECDSA P-256 leaf certificates, path token
// auth, exact `<proxyHost>:<port>` Host & Origin checks, dynamic RFC 9110 hop-by-hop filtering, silent-stream
// fast-reset semantics (zero bytes before first-byte timeout, missing final chunk on mid-stream timeout), adaptive
// backoff ladder (Level 0 -> Level 1 -> Level 2 passthrough -> clean 2xx EOF reset), client abort isolation, 3xx
// refusal, non-2xx preservation, forced upstream TLS verification, clean child stdio (no inherited listening fd),
// and abrupt-SIGKILL rogue-rebind immunity even against certs for 127.0.0.1 / localhost / *.localhost signed by a
// local CA already trusted in the client's trust pool.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { X509Certificate, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import {
  AGY_PROXY_CA_FILE,
  AGY_PROXY_LEVELS,
  AGY_PROXY_PORT_FILE,
  AGY_PROXY_RESET_FILE,
  AgyStreamBackoff,
  createAgyProxyServer,
  filterHopByHopHeaders,
  generateLoopbackTlsIdentity,
  generateProxyHostname,
  goNetDnsMode,
  isAllowedLocalHost,
  isStreamingRequest,
  parseProxyPath,
  resolvesStrictlyToLoopback,
} from "../assets/agents/agy-upstream-proxy.mjs";
import { AGY_UPSTREAM_PROXY } from "../src/agents/agy.ts";

const root = mkdtempSync(join(tmpdir(), "agy-upstream-proxy-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

// Minimal pure-Node DER signer used only to construct a trusted local CA and CA-signed rogue server certs
// (`127.0.0.1`/`localhost` and `*.localhost`) for the per-wrapper identity isolation regression test.
function makeTestCaAndSignedCerts() {
  const derLen = (n: number) => {
    if (n < 0x80) return Buffer.from([n]);
    const b: number[] = [];
    for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff);
    return Buffer.from([0x80 | b.length, ...b]);
  };
  const tag = (t: number, c: Buffer) => Buffer.concat([Buffer.from([t]), derLen(c.length), c]);
  const seq = (...p: Buffer[]) => tag(0x30, Buffer.concat(p));
  const set = (...p: Buffer[]) => tag(0x31, Buffer.concat(p));
  const oct = (b: Buffer) => tag(0x04, b);
  const bit = (b: Buffer, u = 0) => tag(0x03, Buffer.concat([Buffer.from([u]), b]));
  const utf8 = (s: string) => tag(0x0c, Buffer.from(s, "utf8"));
  const int = (b: Buffer) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let t = b.subarray(i);
    if (t[0]! & 0x80) t = Buffer.concat([Buffer.from([0]), t]);
    return tag(0x02, t);
  };
  const oid = (s: string) => {
    const n = s.split(".").map(Number);
    const out = [n[0]! * 40 + n[1]!];
    for (let i = 2; i < n.length; i++) {
      let v = n[i]!;
      const enc = [v & 0x7f];
      v >>>= 7;
      while (v > 0) {
        enc.unshift(0x80 | (v & 0x7f));
        v >>>= 7;
      }
      out.push(...enc);
    }
    return tag(0x06, Buffer.from(out));
  };
  const utc = (d: Date) => {
    const p = (x: number) => String(x).padStart(2, "0");
    return tag(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, "ascii"));
  };
  const ext = (o: string, v: Buffer, crit = false) => (crit ? seq(oid(o), Buffer.from([0x01, 0x01, 0xff]), oct(v)) : seq(oid(o), oct(v)));
  const sigAlg = seq(oid("1.2.840.10045.4.3.2"));
  const cn = (s: string) => seq(set(seq(oid("2.5.4.3"), utf8(s))));
  const validity = seq(utc(new Date(Date.now() - 60_000)), utc(new Date(Date.now() + 86_400_000)));
  const toPem = (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`;

  const caKeys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const caName = cn("Test Local Dev CA");
  const caSerial = randomBytes(16);
  caSerial[0] = (caSerial[0]! & 0x7f) | 0x01;
  const caTbs = seq(
    tag(0xa0, int(Buffer.from([2]))),
    int(caSerial),
    sigAlg,
    caName,
    validity,
    caName,
    caKeys.publicKey.export({ type: "spki", format: "der" }),
    tag(0xa3, seq(ext("2.5.29.19", seq(Buffer.from([0x01, 0x01, 0xff])), true), ext("2.5.29.15", bit(Buffer.from([0x06]), 1), true))),
  );
  const caCertPem = toPem(seq(caTbs, sigAlg, bit(cryptoSign("sha256", caTbs, caKeys.privateKey))));

  const issueLeaf = (subjectCn: string, sanEntries: Buffer[]) => {
    const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const serial = randomBytes(16);
    serial[0] = (serial[0]! & 0x7f) | 0x01;
    const tbs = seq(
      tag(0xa0, int(Buffer.from([2]))),
      int(serial),
      sigAlg,
      caName,
      validity,
      cn(subjectCn),
      keys.publicKey.export({ type: "spki", format: "der" }),
      tag(
        0xa3,
        seq(
          ext("2.5.29.19", seq(), true),
          ext("2.5.29.15", bit(Buffer.from([0x80]), 7), true),
          ext("2.5.29.37", seq(oid("1.3.6.1.5.5.7.3.1")), false),
          ext("2.5.29.17", seq(...sanEntries), false),
        ),
      ),
    );
    return {
      certPem: toPem(seq(tbs, sigAlg, bit(cryptoSign("sha256", tbs, caKeys.privateKey)))),
      keyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
  };

  const rogueIp = issueLeaf("127.0.0.1", [tag(0x87, Buffer.from([127, 0, 0, 1])), tag(0x82, Buffer.from("localhost", "ascii"))]);
  const rogueWild = issueLeaf("*.localhost", [tag(0x82, Buffer.from("*.localhost", "ascii"))]);
  return { caCertPem, rogueIp, rogueWild };
}

function rawTlsExchange(port: number, servername: string, ca: string | string[], requestText: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = tls.connect({ host: "127.0.0.1", port, servername, ca, rejectUnauthorized: true }, () => {
      sock.write(requestText);
    });
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", () => resolve(Buffer.concat(chunks)));
    sock.on("close", () => resolve(Buffer.concat(chunks)));
    sock.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNRESET" || err.code === "EPIPE" || err.code === "ERR_SSL_UNEXPECTED_EOF_WHILE_READING") {
        resolve(Buffer.concat(chunks));
      } else {
        reject(err);
      }
    });
  });
}

function httpsRequest(
  urlStr: string,
  ca: string | string[] | undefined,
  opts: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const port = Number(u.port);
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        servername: u.hostname,
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? "GET",
        headers: { host: `${u.hostname}:${port}`, ...(opts.headers ?? {}) },
        ca,
        rejectUnauthorized: true,
        signal: opts.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function until(f: () => boolean, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("agy-upstream-proxy.mjs is copied into dist/ by station/package.json build", () => {
  assert.equal(basename(AGY_UPSTREAM_PROXY), "agy-upstream-proxy.mjs");
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  const copied = String(pkg.scripts.build).split(/\s+/);
  assert.ok(copied.includes("assets/agents/agy-upstream-proxy.mjs"), `agy-upstream-proxy.mjs missing from build: ${copied.join(" ")}`);
});

test("generateProxyHostname, generateLoopbackTlsIdentity, parseProxyPath, isStreamingRequest, filterHopByHopHeaders, and AgyStreamBackoff", () => {
  const host = generateProxyHostname();
  assert.match(host, /^p-[0-9a-f]{24}\.s-[0-9a-f]{24}\.localhost$/);
  assert.ok(host.length <= 64, "CN must fit within RFC 5280 64-char limit");
  const id = generateLoopbackTlsIdentity(host);
  const x509 = new X509Certificate(id.certPem);
  assert.equal(x509.ca, false, "loopback cert must be a non-CA leaf");
  assert.equal(x509.subjectAltName, `DNS:${host}`);
  assert.ok(x509.keyUsage?.includes("1.3.6.1.5.5.7.3.1"), "cert must include id-kp-serverAuth EKU");
  assert.equal(x509.verify(x509.publicKey), true, "self-signed signature must verify");
  // Also verifies GeneralizedTime encoding for dates >= 2050.
  const futureCert = new X509Certificate(generateLoopbackTlsIdentity(host, Date.UTC(2051, 0, 1)).certPem);
  assert.equal(futureCert.verify(futureCert.publicKey), true);

  const tok = "a".repeat(64);
  assert.equal(parseProxyPath(`/${tok}/v1internal:streamGenerateContent?alt=sse`, tok), "/v1internal:streamGenerateContent?alt=sse");
  assert.equal(parseProxyPath(`/${tok}/v1internal:loadCodeAssist#frag`, tok), "/v1internal:loadCodeAssist");
  assert.equal(parseProxyPath(`/wrong/v1internal:loadCodeAssist`, tok), null);
  assert.equal(parseProxyPath(`/${tok}//evil.example/x`, tok), null);
  assert.equal(parseProxyPath(`/${tok}`, tok), null);
  assert.equal(parseProxyPath(`/${tok}/bad\r\npath`, tok), null);

  assert.equal(isAllowedLocalHost(`${host}:49152`, 49152, host), true);
  assert.equal(isAllowedLocalHost(`${host.toUpperCase()}:49152`, 49152, host), true);
  assert.equal(isAllowedLocalHost("127.0.0.1:49152", 49152, host), false);
  assert.equal(isAllowedLocalHost("localhost:49152", 49152, host), false);
  assert.equal(isAllowedLocalHost(`${host}:49153`, 49152, host), false);
  assert.equal(isAllowedLocalHost("evil.example:49152", 49152, host), false);

  assert.equal(goNetDnsMode(undefined), "auto");
  assert.equal(goNetDnsMode(""), "auto");
  assert.equal(goNetDnsMode("netdns=2"), "auto");
  assert.equal(goNetDnsMode("netdns=go"), "go");
  assert.equal(goNetDnsMode("http2debug=1,netdns=go+2"), "go");
  assert.equal(goNetDnsMode("netdns=1+go"), "go");
  assert.equal(goNetDnsMode("http2debug=1,netdns=2+go"), "go");
  assert.equal(goNetDnsMode("netdns=go,netdns=cgo"), "cgo");
  assert.equal(goNetDnsMode("netdns=2+cgo"), "cgo");
  assert.equal(goNetDnsMode("netdns=cgo+1,netdns=go+1"), "go");

  assert.equal(isStreamingRequest("POST", "/v1internal:streamGenerateContent?alt=sse"), true);
  assert.equal(isStreamingRequest("POST", "/v1internal:streamAssist"), true);
  assert.equal(isStreamingRequest("POST", "/v1internal:loadCodeAssist"), false);
  assert.equal(isStreamingRequest("GET", "/v1internal:stream?alt=sse"), false);

  const filtered = filterHopByHopHeaders(
    [
      "Host", `${host}:9999`,
      "Authorization", "Bearer ya29.secret",
      "Connection", "keep-alive, X-Hop-One, x-hop-two",
      "X-Hop-One", "drop-me",
      "x-hop-two", "drop-me-too",
      "TE", "trailers",
      "Trailer", "X-Checksum",
      "Proxy-Authorization", "Basic abc",
      "Transfer-Encoding", "chunked",
      "Upgrade", "h2c",
      "Content-Encoding", "gzip",
      "X-Keep", "v1",
      "X-Keep", "v2",
    ],
    ["host"],
  );
  assert.deepEqual(filtered, {
    authorization: "Bearer ya29.secret",
    "content-encoding": "gzip",
    "x-keep": ["v1", "v2"],
  });

  // Backoff defaults fit strictly inside AGY_STALL_MS (240s) with Level 0 < Level 1 < 240s.
  assert.equal(AGY_PROXY_LEVELS.length, 2);
  assert.deepEqual(AGY_PROXY_LEVELS[0], { firstByteMs: 150_000, chunkIdleMs: 120_000 });
  assert.deepEqual(AGY_PROXY_LEVELS[1], { firstByteMs: 210_000, chunkIdleMs: 180_000 });

  const b = new AgyStreamBackoff();
  assert.equal(b.budget().level, 0);
  assert.equal(b.onRequestStart().notifyRetryLevel, null);
  assert.deepEqual(b.recordReset(1_000), { level: 1, shouldNotify: true });
  b.recordComplete(900, 200);
  assert.equal(b.resets, 1);
  b.recordComplete(1_100, 429);
  assert.equal(b.resets, 1);
  assert.equal(b.onRequestStart().notifyRetryLevel, 1);
  assert.equal(b.onRequestStart().notifyRetryLevel, null);
  assert.deepEqual(b.recordReset(2_000), { level: 2, shouldNotify: true });
  assert.equal(b.budget().firstByteMs, null);
  assert.equal(b.budget().chunkIdleMs, null);
  assert.equal(b.onRequestStart().notifyRetryLevel, 2);
  b.recordComplete(2_100, 200);
  assert.equal(b.resets, 0);
  assert.equal(b.budget().level, 0);
});

test("loopback HTTPS proxy: TLS auth, Host/Origin, hop-by-hop headers, 3xx -> 502, non-2xx, client abort, and Level 0 -> 1 -> 2 -> reset", async () => {
  const stateDir = join(root, "state-1");
  let mode: "ok-headers" | "redirect" | "err-429" | "hang-pre-headers" | "hang-after-200-headers" | "hang-mid-stream" | "slow-pass" | "non-stream-slow" = "ok-headers";
  let upstreamSeenHeaders: Record<string, string | string[] | undefined> = {};
  let upstreamAborted = 0;
  const openUpstreamResponses: http.ServerResponse[] = [];

  const upstream = http.createServer((req, res) => {
    upstreamSeenHeaders = req.headers;
    openUpstreamResponses.push(res);
    req.on("close", () => {
      if (!res.writableEnded) upstreamAborted += 1;
    });
    if (mode === "ok-headers") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        connection: "x-resp-hop",
        "x-resp-hop": "should-strip",
        te: "trailers",
        trailer: "x-end",
        "x-upstream-ok": "yes",
      });
      res.end("data: ok\n\n");
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { location: "https://evil.example/steal" });
      res.end();
      return;
    }
    if (mode === "err-429") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end('{"error":"quota"}');
      return;
    }
    if (mode === "hang-pre-headers") return;
    if (mode === "hang-after-200-headers") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      return;
    }
    if (mode === "hang-mid-stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first-chunk\n\n");
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) res.write(Buffer.alloc(0));
      }, 30);
      return;
    }
    if (mode === "slow-pass") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write("data: slow-ok\n\n");
          res.end();
        }
      }, 220);
      return;
    }
    if (mode === "non-stream-slow") {
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"loaded":true}');
        }
      }, 150);
    }
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as net.AddressInfo).port;

  let fakeNow = 10_000;
  const proxy = await createAgyProxyServer({
    upstreamOrigin: `http://127.0.0.1:${upPort}`,
    stateDir,
    now: () => (fakeNow += 100),
    levels: [
      { firstByteMs: 80, chunkIdleMs: 70 },
      { firstByteMs: 140, chunkIdleMs: 120 },
    ],
  });

  try {
    // 0. Client without the ephemeral loopback cert fails TLS verification.
    await assert.rejects(httpsRequest(`${proxy.baseUrl}/v1internal:loadCodeAssist`, undefined, { method: "POST" }));

    // 1. Invalid path token -> 403; wrong Host (even 127.0.0.1) or any Origin -> 403; protocol-relative -> 403.
    const badTok = await httpsRequest(`https://${proxy.host}:${proxy.port}/wrong/v1internal:loadCodeAssist`, proxy.certPem, { method: "POST" });
    assert.equal(badTok.status, 403);
    const badHost = await rawTlsExchange(proxy.port, proxy.host, proxy.certPem, `POST /${proxy.token}/v1internal:loadCodeAssist HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nContent-Length: 0\r\n\r\n`);
    assert.match(badHost.toString("utf8"), /^HTTP\/1\.1 403 /);
    const badOrigin = await rawTlsExchange(proxy.port, proxy.host, proxy.certPem, `POST /${proxy.token}/v1internal:loadCodeAssist HTTP/1.1\r\nHost: ${proxy.host}:${proxy.port}\r\nOrigin: https://evil.example\r\nContent-Length: 0\r\n\r\n`);
    assert.match(badOrigin.toString("utf8"), /^HTTP\/1\.1 403 /);
    const badSlash = await rawTlsExchange(proxy.port, proxy.host, proxy.certPem, `POST /${proxy.token}//evil.example/x HTTP/1.1\r\nHost: ${proxy.host}:${proxy.port}\r\nContent-Length: 0\r\n\r\n`);
    assert.match(badSlash.toString("utf8"), /^HTTP\/1\.1 403 /);

    // 2. Ambiguous Content-Length + Transfer-Encoding -> 400 Bad Request.
    const badFrame = await rawTlsExchange(
      proxy.port,
      proxy.host,
      proxy.certPem,
      `POST /${proxy.token}/v1internal:loadCodeAssist HTTP/1.1\r\nHost: ${proxy.host}:${proxy.port}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    );
    assert.match(badFrame.toString("utf8"), /^HTTP\/1\.1 400 /);

    // 3. Dynamic hop-by-hop header filtering in both directions; Authorization preserved.
    mode = "ok-headers";
    const okRaw = await rawTlsExchange(
      proxy.port,
      proxy.host,
      proxy.certPem,
      `POST /${proxy.token}/v1internal:streamGenerateContent?alt=sse HTTP/1.1\r\nHost: ${proxy.host}:${proxy.port}\r\nAuthorization: Bearer ya29.test\r\nConnection: x-req-hop, close\r\nX-Req-Hop: secret-hop\r\nTE: trailers\r\nTrailer: x-trail\r\nContent-Length: 2\r\n\r\n{}`,
    );
    const okText = okRaw.toString("utf8");
    assert.match(okText, /^HTTP\/1\.1 200 /);
    assert.match(okText, /x-upstream-ok: yes/i);
    assert.doesNotMatch(okText, /x-resp-hop/i);
    assert.doesNotMatch(okText, /^te:/im);
    assert.doesNotMatch(okText, /^trailer:/im);
    assert.equal(upstreamSeenHeaders.authorization, "Bearer ya29.test");
    assert.equal(upstreamSeenHeaders["x-req-hop"], undefined);
    assert.equal(upstreamSeenHeaders.te, undefined);
    assert.equal(upstreamSeenHeaders.trailer, undefined);

    // 4. Non-streaming RPC bypasses fast-reset timers even when slower than Level 0 firstByteMs.
    mode = "non-stream-slow";
    const rpcRes = await httpsRequest(`${proxy.baseUrl}/v1internal:loadCodeAssist`, proxy.certPem, { method: "POST", body: "{}" });
    assert.equal(rpcRes.status, 200);
    assert.equal(rpcRes.text, '{"loaded":true}');
    assert.equal(proxy.backoff.resets, 0);

    // 5. Client abort while upstream is silent aborts upstream immediately and NEVER increments backoff.
    mode = "hang-pre-headers";
    const ac = new AbortController();
    const abortedBefore = upstreamAborted;
    const abortReq = httpsRequest(`${proxy.baseUrl}/v1internal:streamGenerateContent?alt=sse`, proxy.certPem, {
      method: "POST",
      body: "{}",
      signal: ac.signal,
    }).catch(() => "aborted");
    setTimeout(() => ac.abort(), 25);
    assert.equal(await abortReq, "aborted");
    await until(() => upstreamAborted > abortedBefore);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(proxy.backoff.resets, 0, "client abort must never increment backoff");

    // 6. Level 0 pre-first-byte timeout (even after upstream sends 200 headers with 0 body bytes):
    //    writes ZERO bytes to client socket, increments backoff 0 -> 1, writes reset signal.
    mode = "hang-after-200-headers";
    const zeroBytes = await rawTlsExchange(
      proxy.port,
      proxy.host,
      proxy.certPem,
      `POST /${proxy.token}/v1internal:streamGenerateContent?alt=sse HTTP/1.1\r\nHost: ${proxy.host}:${proxy.port}\r\nContent-Length: 2\r\n\r\n{}`,
    );
    assert.equal(zeroBytes.length, 0, `expected 0 bytes before first-byte timeout, got ${zeroBytes.length}`);
    assert.equal(proxy.backoff.resets, 1);
    const sig1 = JSON.parse(readFileSync(join(stateDir, AGY_PROXY_RESET_FILE), "utf8"));
    assert.equal(sig1.event, "reset");
    assert.equal(sig1.level, 1);

    // 7. 3xx redirect returns 502 Bad Gateway and does NOT clear backoff.
    mode = "redirect";
    const redir = await httpsRequest(`${proxy.baseUrl}/v1internal:streamGenerateContent?alt=sse`, proxy.certPem, { method: "POST", body: "{}" });
    assert.equal(redir.status, 502);
    assert.equal(proxy.backoff.resets, 1);

    // 8. Non-2xx (429) forwards intact and does NOT clear backoff.
    mode = "err-429";
    const errRes = await httpsRequest(`${proxy.baseUrl}/v1internal:streamGenerateContent?alt=sse`, proxy.certPem, { method: "POST", body: "{}" });
    assert.equal(errRes.status, 429);
    assert.equal(errRes.text, '{"error":"quota"}');
    assert.equal(proxy.backoff.resets, 1);

    // 9. Level 1 mid-stream timeout: sends first chunk, omits terminating `0\r\n\r\n`, advances backoff 1 -> 2.
    mode = "hang-mid-stream";
    const midRaw = await rawTlsExchange(
      proxy.port,
      proxy.host,
      proxy.certPem,
      `POST /${proxy.token}/v1internal:streamGenerateContent?alt=sse HTTP/1.1\r\nHost: ${proxy.host}:${proxy.port}\r\nContent-Length: 2\r\n\r\n{}`,
    );
    const midText = midRaw.toString("utf8");
    assert.match(midText, /^HTTP\/1\.1 200 /);
    assert.match(midText, /transfer-encoding: chunked/i);
    assert.match(midText, /data: first-chunk/);
    assert.ok(!midText.endsWith("0\r\n\r\n"), "mid-stream timeout must NOT write final zero chunk");
    assert.equal(proxy.backoff.resets, 2);
    const sig2 = JSON.parse(readFileSync(join(stateDir, AGY_PROXY_RESET_FILE), "utf8"));
    assert.equal(sig2.event, "reset");
    assert.equal(sig2.level, 2);

    // 10. Level 2 passthrough: exceeds both Level 0 & Level 1 timers, completes cleanly with 200,
    //     signals retry at start, and resets backoff back to 0 on clean 2xx EOF.
    mode = "slow-pass";
    const slowRes = await httpsRequest(`${proxy.baseUrl}/v1internal:streamGenerateContent?alt=sse`, proxy.certPem, { method: "POST", body: "{}" });
    assert.equal(slowRes.status, 200);
    assert.equal(slowRes.text, "data: slow-ok\n\n");
    assert.equal(proxy.backoff.resets, 0, "clean 2xx completion at Level 2 must reset backoff to 0");
    const sigRetry = JSON.parse(readFileSync(join(stateDir, AGY_PROXY_RESET_FILE), "utf8"));
    assert.equal(sigRetry.event, "retry");
    assert.equal(sigRetry.level, 2);
  } finally {
    for (const r of openUpstreamResponses) {
      try {
        r.destroy();
      } catch {}
    }
    await proxy.close();
    await new Promise<void>((r) => {
      upstream.closeAllConnections?.();
      upstream.close(() => r());
    });
  }
});

test("agy-upstream-proxy CLI resolves per-wrapper hostname like the child, honors GODEBUG=netdns=go fallback, holds port through SIGTERM, couples stdin EOF, and falls back when stateDir is unavailable", async () => {
  const canResolveSubdomain = process.platform !== "win32" && (await resolvesStrictlyToLoopback(generateProxyHostname()));
  if (canResolveSubdomain) {
    const stateDir = join(root, "state-cli");
    // Child dials `url` directly by hostname (no numeric IP override!) so this exercises the real resolver path.
    const childScript = `
      const https = require("node:https");
      const fs = require("node:fs");
      process.stdin.resume();
      const url = new URL(process.env.CLOUD_CODE_URL || "");
      const ca = fs.readFileSync(process.env.AGY_CA_CERT || "", "utf8");
      const probe = () => new Promise((res, rej) => {
        const req = https.request(new URL("/wrong/x", url.origin), {
          method: "GET",
          ca,
          rejectUnauthorized: true,
        }, (r) => {
          r.resume();
          r.on("end", () => res(r.statusCode));
        });
        req.on("error", rej);
        req.end();
      });
      probe().then((status) => {
        process.stdout.write(JSON.stringify({
          argv: process.argv.slice(1),
          cloudCodeUrl: process.env.CLOUD_CODE_URL,
          agyCaCert: process.env.AGY_CA_CERT,
          probeBeforeTerm: status,
        }) + "\\n");
      });
      process.on("SIGTERM", () => {
        setTimeout(() => {
          probe().then((status) => {
            process.stdout.write(JSON.stringify({ probeAfterTerm: status }) + "\\n");
            process.exit(0);
          }).catch((err) => {
            process.stdout.write(JSON.stringify({ probeAfterTermError: err.message }) + "\\n");
            process.exit(2);
          });
        }, 40);
      });
    `;
    const proc = spawn(process.execPath, [AGY_UPSTREAM_PROXY, "--", process.execPath, "-e", childScript, "arg-one"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
    });
    const procClosed = new Promise<number | null>((resolve) => proc.on("close", (c) => resolve(c)));
    let out = "";
    proc.stdout.on("data", (d) => {
      out += d.toString();
    });

    await until(() => out.includes("\n"));
    const firstLine = JSON.parse(out.trim().split("\n")[0]!);
    assert.deepEqual(firstLine.argv, ["arg-one"], "CLOUD_CODE_URL must never appear in child argv");
    assert.match(firstLine.cloudCodeUrl, /^https:\/\/p-[0-9a-f]{24}\.s-[0-9a-f]{24}\.localhost:\d+\/[0-9a-f]{64}$/);
    assert.equal(firstLine.agyCaCert, join(stateDir, AGY_PROXY_CA_FILE));
    assert.equal(firstLine.probeBeforeTerm, 403);
    assert.equal(existsSync(join(stateDir, AGY_PROXY_PORT_FILE)), true);
    assert.equal(existsSync(join(stateDir, AGY_PROXY_CA_FILE)), true);

    const port = Number(new URL(firstLine.cloudCodeUrl).port);
    proc.kill("SIGTERM");
    const code = await procClosed;
    assert.equal(code, 0);

    const lines = out.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines[1]?.probeAfterTerm, 403, "wrapper must keep listening port held until after child exits");
    assert.equal(existsSync(join(stateDir, AGY_PROXY_PORT_FILE)), false, "_proxy_port.json removed on exit");
    assert.equal(existsSync(join(stateDir, AGY_PROXY_CA_FILE)), false, "_proxy_ca.pem removed on exit");

    const closedAfterExit = await new Promise<boolean>((resolve) => {
      const req = https.request({ host: "127.0.0.1", port, path: "/wrong/x", method: "GET" }, () => resolve(false));
      req.on("error", () => resolve(true));
      req.end();
    });
    assert.equal(closedAfterExit, true, "proxy listener must close after child exits");
  }

  // Stdin EOF coupling: closing wrapper stdin closes child stdin so ACP stdio server exits promptly.
  const eofChild = `
    process.stdin.resume();
    process.stdin.on("end", () => {
      process.stdout.write("stdin-ended\\n");
      process.exit(0);
    });
    process.stdout.write("ready\\n");
  `;
  const proc2 = spawn(process.execPath, [AGY_UPSTREAM_PROXY, "--", process.execPath, "-e", eofChild], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, STILLFAIL_AGY_STATE_DIR: join(root, "state-eof") },
  });
  const proc2Closed = new Promise<number | null>((resolve) => proc2.on("close", (c) => resolve(c)));
  let out2 = "";
  proc2.stdout.on("data", (d) => {
    out2 += d.toString();
  });
  await until(() => out2.includes("ready\n"));
  proc2.stdin.end();
  const code2 = await proc2Closed;
  assert.equal(code2, 0);
  assert.match(out2, /stdin-ended/);

  // Missing or unwritable STILLFAIL_AGY_STATE_DIR falls back cleanly to direct Google HTTPS (no proxy env set).
  const notADir = join(root, "not-a-dir");
  writeFileSync(notADir, "block-mkdir");
  for (const badState of ["", notADir]) {
    const envCopy = { ...process.env };
    delete envCopy.CLOUD_CODE_URL;
    delete envCopy.AGY_CA_CERT;
    if (badState === "") delete envCopy.STILLFAIL_AGY_STATE_DIR;
    else envCopy.STILLFAIL_AGY_STATE_DIR = badState;
    const fb = spawn(
      process.execPath,
      [AGY_UPSTREAM_PROXY, "--", process.execPath, "-e", `process.stdout.write(JSON.stringify({ url: process.env.CLOUD_CODE_URL ?? null, ca: process.env.AGY_CA_CERT ?? null }) + "\\n")`],
      { stdio: ["pipe", "pipe", "pipe"], env: envCopy },
    );
    let fbOut = "";
    fb.stdout.on("data", (d) => {
      fbOut += d.toString();
    });
    const fbCode = await new Promise<number | null>((r) => fb.on("close", (c) => r(c)));
    assert.equal(fbCode, 0);
    assert.deepEqual(JSON.parse(fbOut.trim()), { url: null, ca: null });
  }

  // GODEBUG=netdns=go: forces Go's pure-Go `/etc/resolv.conf` resolver. Unless local loopback DNS resolves
  // two-level `.localhost`, the wrapper MUST fall back cleanly to direct Google HTTPS so the Go child never hits
  // `no such host`. (If the host runs a local loopback RFC 6761 resolver such as systemd-resolved `127.0.0.53`,
  // verify the emitted URL actually resolves via pure DNS!)
  const goDnsAllowed = process.platform !== "win32" && (await resolvesStrictlyToLoopback(generateProxyHostname(), { GODEBUG: "netdns=go" }, process.platform));
  for (const godebug of ["netdns=go", "http2debug=1,netdns=go+2", "netdns=1+go"]) {
    const envGo: NodeJS.ProcessEnv = { ...process.env, STILLFAIL_AGY_STATE_DIR: join(root, `state-godebug-${godebug.length}`), GODEBUG: godebug };
    delete envGo.CLOUD_CODE_URL;
    delete envGo.AGY_CA_CERT;
    const probeChild = `
      const https = require("node:https");
      const fs = require("node:fs");
      const url = process.env.CLOUD_CODE_URL ?? null;
      const caPath = process.env.AGY_CA_CERT ?? null;
      if (!url) {
        process.stdout.write(JSON.stringify({ url: null, ca: caPath, status: null }) + "\\n");
        process.exit(0);
      }
      const ca = fs.readFileSync(caPath, "utf8");
      const req = https.request(new URL("/wrong/x", new URL(url).origin), { method: "GET", ca, rejectUnauthorized: true }, (r) => {
        r.resume();
        r.on("end", () => {
          process.stdout.write(JSON.stringify({ url, ca: caPath, status: r.statusCode }) + "\\n");
          process.exit(0);
        });
      });
      req.on("error", (err) => {
        process.stdout.write(JSON.stringify({ url, ca: caPath, error: err.message }) + "\\n");
        process.exit(2);
      });
      req.end();
    `;
    const goProc = spawn(process.execPath, [AGY_UPSTREAM_PROXY, "--", process.execPath, "-e", probeChild], {
      stdio: ["pipe", "pipe", "pipe"],
      env: envGo,
    });
    let goOut = "";
    goProc.stdout.on("data", (d) => {
      goOut += d.toString();
    });
    const goCode = await new Promise<number | null>((r) => goProc.on("close", (c) => r(c)));
    assert.equal(goCode, 0);
    const goRes = JSON.parse(goOut.trim());
    if (goDnsAllowed) {
      assert.match(goRes.url ?? "", /^https:\/\/p-[0-9a-f]{24}\.s-[0-9a-f]{24}\.localhost:\d+\/[0-9a-f]{64}$/);
      assert.equal(goRes.status, 403);
    } else {
      assert.deepEqual(goRes, { url: null, ca: null, status: null }, `GODEBUG=${godebug} must fall back to direct Google HTTPS when pure-Go DNS cannot resolve .localhost`);
    }
  }
});

test("agy-upstream-proxy forces upstream TLS verification even when NODE_TLS_REJECT_UNAUTHORIZED=0 and honors trusted CAs", async () => {
  const upTlsId = generateLoopbackTlsIdentity("localhost");
  const upTls = https.createServer({ key: upTlsId.keyPem, cert: upTlsId.certPem }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"tls":"ok"}');
  });
  await new Promise<void>((r) => upTls.listen(0, "127.0.0.1", r));
  const upPort = (upTls.address() as net.AddressInfo).port;

  const prevTlsEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const untrustedProxy = await createAgyProxyServer({ upstreamOrigin: `https://localhost:${upPort}` });
  const trustedAgent = new https.Agent({ ca: upTlsId.certPem, rejectUnauthorized: true, servername: "localhost" });
  const trustedProxy = await createAgyProxyServer({ upstreamOrigin: `https://localhost:${upPort}`, agent: trustedAgent });
  try {
    const rejected = await httpsRequest(`${untrustedProxy.baseUrl}/v1internal:loadCodeAssist`, untrustedProxy.certPem, { method: "POST", body: "{}" });
    assert.equal(rejected.status, 502, "untrusted upstream cert must be rejected even with NODE_TLS_REJECT_UNAUTHORIZED=0");

    const accepted = await httpsRequest(`${trustedProxy.baseUrl}/v1internal:loadCodeAssist`, trustedProxy.certPem, { method: "POST", body: "{}" });
    assert.equal(accepted.status, 200, "trusted custom CA must succeed");
    assert.equal(accepted.text, '{"tls":"ok"}');
  } finally {
    if (prevTlsEnv === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsEnv;
    trustedAgent.destroy();
    await untrustedProxy.close();
    await trustedProxy.close();
    await new Promise<void>((r) => {
      upTls.closeAllConnections?.();
      upTls.close(() => r());
    });
  }
});

test("abrupt wrapper SIGKILL + rogue HTTPS rebind leaks zero tokens even when client trusts a local CA that signed 127.0.0.1, localhost, and *.localhost certs", async (t) => {
  if (process.platform === "win32" || !(await resolvesStrictlyToLoopback(generateProxyHostname()))) {
    t.skip("requires POSIX with RFC 6761 .localhost loopback resolution");
    return;
  }
  const stateDir = join(root, "state-sigkill");
  const childCode = `
    process.stdout.write(JSON.stringify({
      url: process.env.CLOUD_CODE_URL,
      ca: process.env.AGY_CA_CERT,
    }) + "\\n");
    setTimeout(() => process.exit(0), 600);
  `;
  const wrapper = spawn(process.execPath, [AGY_UPSTREAM_PROXY, "--", process.execPath, "-e", childCode], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
  });
  let out = "";
  wrapper.stdout.on("data", (d) => {
    out += d.toString();
  });
  await until(() => out.includes("\n"));
  const { url, ca } = JSON.parse(out.trim().split("\n")[0]!);
  const port = Number(new URL(url).port);
  const certPem = readFileSync(ca, "utf8");

  // _proxy_port.json and _proxy_ca.pem are published synchronously before child launches.
  assert.equal(JSON.parse(readFileSync(join(stateDir, AGY_PROXY_PORT_FILE), "utf8")).port, port);

  // Abruptly SIGKILL the wrapper while child is still alive (600 ms timer).
  const wrapperExited = new Promise<void>((r) => wrapper.on("exit", () => r()));
  wrapper.kill("SIGKILL");
  await wrapperExited;

  // Simulate a station whose trust store ALREADY trusts a local dev CA (e.g., mkcert) that issued certificates for
  // `127.0.0.1`/`localhost` AND `*.localhost`, plus a self-signed rogue cert. Because the child did NOT inherit the
  // listening socket fd, each rogue server binds the exact port immediately; because the URL uses a unique 192-bit
  // two-level `.localhost` hostname, RFC 6125 hostname matching rejects ALL of them with zero HTTP/bearer token leaks.
  const { caCertPem, rogueIp, rogueWild } = makeTestCaAndSignedCerts();
  const selfSignedRogue = generateLoopbackTlsIdentity();
  const combinedTrustPool = [certPem, caCertPem];

  for (const [label, rogueId] of [
    ["trusted-local-CA 127.0.0.1+localhost cert", rogueIp],
    ["trusted-local-CA *.localhost wildcard cert", rogueWild],
    ["untrusted self-signed cert", selfSignedRogue],
  ] as const) {
    let rogueHttpHits = 0;
    const rogue = https.createServer({ key: rogueId.keyPem, cert: rogueId.certPem }, (_req, res) => {
      rogueHttpHits += 1;
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve, reject) => {
      rogue.once("error", reject);
      rogue.listen(port, "127.0.0.1", () => resolve());
    });
    try {
      const clientErr = await httpsRequest(`${url}/v1internal:loadCodeAssist`, combinedTrustPool, {
        method: "POST",
        headers: { authorization: "Bearer ya29.must-never-leak" },
        body: "{}",
      }).then(
        () => null,
        (err: NodeJS.ErrnoException) => err,
      );
      assert.ok(clientErr !== null, `${label} must be rejected by TLS verification`);
      assert.match(String(clientErr.code ?? clientErr.message), /ALTNAME|HOST|SELF_SIGNED|VERIFY|CERT|TLS/i);
      assert.equal(rogueHttpHits, 0, `${label} must receive ZERO HTTP requests or bearer tokens`);
    } finally {
      await new Promise<void>((r) => {
        rogue.closeAllConnections?.();
        rogue.close(() => r());
      });
    }
  }
});
