// Security and protocol tests for PoolEgressProxy (AF_UNIX IP-pinning forward proxy for zero-CDP X11 pool browsers).
import assert from "node:assert/strict";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { Socket, createConnection, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PoolEgressProxy,
  allowedPlaintextCallbackUrl,
  hasOAuthCallbackParams,
  isDocumentNavigationHeaders,
  isPublicProxyHost,
  parseConnectAuthority,
} from "../src/browser/pool-egress-proxy.ts";
import { callbackErrorWord } from "../src/share/pool-login.ts";
import { callbackError } from "../src/ops/command-output.ts";

function rawUnixRequest(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    const chunks: Buffer[] = [];
    sock.on("error", reject);
    sock.on("data", (c) => chunks.push(c));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("connect", () => sock.write(payload));
  });
}

test("parseConnectAuthority allows public hosts on 443 and non-privileged ports and rejects private/loopback/credentials", () => {
  assert.deepEqual(parseConnectAuthority("accounts.google.com:443"), { host: "accounts.google.com", port: 443 });
  assert.deepEqual(parseConnectAuthority("example.com.:8443"), { host: "example.com", port: 8443 });
  assert.deepEqual(parseConnectAuthority("93.184.216.34:443"), { host: "93.184.216.34", port: 443 });
  assert.deepEqual(parseConnectAuthority("[2606:2800:220:1:248:1893:25c8:1946]:443"), {
    host: "2606:2800:220:1:248:1893:25c8:1946",
    port: 443,
  });

  for (const bad of [
    "",
    "example.com:80",
    "example.com:22",
    "example.com:0",
    "example.com:70000",
    "user:pass@example.com:443",
    "example.com/path:443",
    "localhost:443",
    "sub.localhost:443",
    "printer.local:443",
    "svc.m1.internal:443",
    "127.0.0.1:443",
    "10.77.0.2:443",
    "169.254.169.254:443",
    "172.16.0.1:443",
    "192.168.1.1:443",
    "100.64.0.1:443",
    "0.0.0.1:443",
    "[::1]:443",
    "[fd00::1]:443",
    "[fe80::1]:443",
    "[::ffff:127.0.0.1]:443",
    "[::ffff:10.77.0.2]:443",
  ]) {
    assert.equal(parseConnectAuthority(bad), null, bad);
  }
  assert.equal(isPublicProxyHost("example.com"), true);
  assert.equal(isPublicProxyHost("localhost"), false);
});

test("allowedPlaintextCallbackUrl permits only the exclusive loopback callbackPort", () => {
  assert.ok(allowedPlaintextCallbackUrl("http://localhost:7887/callback?code=abc", 7887));
  assert.ok(allowedPlaintextCallbackUrl("http://127.0.0.1:7887/callback?error=access_denied", 7887));
  assert.ok(allowedPlaintextCallbackUrl("http://[::1]:7887/done", 7887));

  assert.equal(allowedPlaintextCallbackUrl("http://localhost:7888/callback", 7887), null);
  assert.equal(allowedPlaintextCallbackUrl("http://localhost:7887/callback", null), null);
  assert.equal(allowedPlaintextCallbackUrl("http://example.com:7887/callback", 7887), null);
  assert.equal(allowedPlaintextCallbackUrl("https://localhost:7887/callback", 7887), null);
  assert.equal(allowedPlaintextCallbackUrl("http://u:p@localhost:7887/callback", 7887), null);
});

test("PoolEgressProxy blocks DNS rebinding to private/loopback/link-local IPs without dialing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-rebind-"));
  const sockPath = join(dir, "egress.sock");
  const dialed: Array<{ host: string; port: number }> = [];
  const dnsMap: Record<string, string[]> = {
    "rebind-loopback.example": ["127.0.0.1"],
    "rebind-lan.example": ["10.77.0.2"],
    "rebind-meta.example": ["169.254.169.254"],
    "rebind-v6-lo.example": ["::1"],
    "rebind-v6-ula.example": ["fd00::1"],
    "rebind-v4mapped.example": ["::ffff:127.0.0.1"],
    "rebind-mixed.example": ["93.184.216.34", "10.77.0.2"],
    "rebind-empty.example": [],
  };
  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: 7887,
    noteRequest: () => {},
    resolve: async (host) => (dnsMap[host] ?? []).map((address) => ({ address })),
    dial: (host, port) => {
      dialed.push({ host, port });
      throw new Error("should not dial blocked host");
    },
  });
  await proxy.listen();
  try {
    const mode = (await stat(sockPath)).mode & 0o777;
    assert.equal(mode, 0o600, "egress.sock must be 0600");

    for (const host of Object.keys(dnsMap)) {
      const res = await rawUnixRequest(sockPath, `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
      assert.ok(res.startsWith("HTTP/1.1 403 Forbidden"), `${host}: expected 403, got ${res}`);
    }
    assert.equal(dialed.length, 0, "blocked DNS rebinding targets must never be dialed");
  } finally {
    await proxy.close();
    await rm(dir, { recursive: true, force: true });
  }
  await assert.rejects(() => access(sockPath));
});

test("PoolEgressProxy pins CONNECT to the resolved public IP and pipes bidirectionally", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-pin-"));
  const sockPath = join(dir, "egress.sock");
  const echoServer = createTcpServer((c) => {
    c.on("data", (d) => c.write(Buffer.concat([Buffer.from("echo:"), d])));
  });
  await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
  const echoPort = (echoServer.address() as { port: number }).port;

  const dialed: Array<{ host: string; port: number }> = [];
  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: null,
    noteRequest: () => {},
    resolve: async (host) => (host === "auth.example.com" ? [{ address: "93.184.216.34" }] : []),
    dial: (host, port): Socket => {
      dialed.push({ host, port });
      // Redirect the pinned public IP dial to our local echo server in this unit test.
      return createConnection({ host: "127.0.0.1", port: echoPort });
    },
  });
  await proxy.listen();
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      const client = createConnection(sockPath);
      let established = false;
      let buf = "";
      client.on("error", reject);
      client.on("connect", () => {
        client.write("CONNECT auth.example.com:443 HTTP/1.1\r\nHost: auth.example.com:443\r\n\r\n");
      });
      client.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!established && buf.includes("\r\n\r\n")) {
          established = true;
          assert.ok(buf.startsWith("HTTP/1.1 200 Connection Established"));
          client.write("hello-tls");
        } else if (buf.includes("echo:hello-tls")) {
          client.end();
          resolve(buf);
        }
      });
    });
    assert.ok(reply.includes("echo:hello-tls"));
    assert.deepEqual(dialed, [{ host: "93.184.216.34", port: 443 }]);
  } finally {
    await proxy.close();
    await new Promise<void>((r) => echoServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("PoolEgressProxy rejects non-callback plaintext HTTP and forwards exclusive callbackPort while capturing account_on_hold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-cb-"));
  const sockPath = join(dir, "egress.sock");
  const seenPaths: string[] = [];
  const cbServer = createHttpServer((req, res) => {
    seenPaths.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("callback-received");
  });
  await new Promise<void>((r) => cbServer.listen(0, "127.0.0.1", r));
  const cbPort = (cbServer.address() as { port: number }).port;

  const noted: string[] = [];
  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: cbPort,
    noteRequest: (url) => noted.push(url),
  });
  await proxy.listen();
  try {
    // Non-callback plaintext HTTP must be 403 Forbidden and never noted.
    const wrongHost = await rawUnixRequest(sockPath, "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n");
    assert.ok(wrongHost.startsWith("HTTP/1.1 403 Forbidden"));

    const wrongPort = await rawUnixRequest(
      sockPath,
      `GET http://localhost:${cbPort + 1}/callback HTTP/1.1\r\nHost: localhost:${cbPort + 1}\r\n\r\n`,
    );
    assert.ok(wrongPort.startsWith("HTTP/1.1 403 Forbidden"));
    assert.equal(noted.length, 0);

    // Exclusive callbackPort with Document navigation Fetch Metadata must be forwarded and captured via noteRequest.
    const cbUrl = `http://localhost:${cbPort}/callback?error=access_denied&error_description=account_on_hold`;
    const okRes = await rawUnixRequest(
      sockPath,
      `GET ${cbUrl} HTTP/1.1\r\nHost: localhost:${cbPort}\r\nSec-Fetch-Dest: document\r\nSec-Fetch-Mode: navigate\r\nProxy-Connection: keep-alive\r\n\r\n`,
    );
    assert.ok(okRes.startsWith("HTTP/1.1 200 OK"), okRes);
    assert.ok(okRes.includes("callback-received"), okRes);
    assert.deepEqual(noted, [cbUrl]);
    assert.deepEqual(seenPaths, ["/callback?error=access_denied&error_description=account_on_hold"]);
    assert.equal(callbackError(noted[0]!), "access_denied: account_on_hold");
    assert.equal(callbackErrorWord(callbackError(noted[0]!)), "account is on hold");

    // Subsequent /favicon.ico (Sec-Fetch-Dest: image or missing Sec-Fetch-Dest) and non-navigate mode must be 403
    // and never forwarded or passed to noteRequest, preserving the OAuth callback error classification.
    const favImage = await rawUnixRequest(
      sockPath,
      `GET http://localhost:${cbPort}/favicon.ico HTTP/1.1\r\nHost: localhost:${cbPort}\r\nSec-Fetch-Dest: image\r\nSec-Fetch-Mode: no-cors\r\n\r\n`,
    );
    assert.ok(favImage.startsWith("HTTP/1.1 403 Forbidden"), favImage);

    const favMissing = await rawUnixRequest(
      sockPath,
      `GET http://localhost:${cbPort}/favicon.ico HTTP/1.1\r\nHost: localhost:${cbPort}\r\n\r\n`,
    );
    assert.ok(favMissing.startsWith("HTTP/1.1 403 Forbidden"), favMissing);

    const badMode = await rawUnixRequest(
      sockPath,
      `GET http://localhost:${cbPort}/callback HTTP/1.1\r\nHost: localhost:${cbPort}\r\nSec-Fetch-Dest: document\r\nSec-Fetch-Mode: cors\r\n\r\n`,
    );
    assert.ok(badMode.startsWith("HTTP/1.1 403 Forbidden"), badMode);

    assert.deepEqual(noted, [cbUrl]);
    assert.deepEqual(seenPaths, ["/callback?error=access_denied&error_description=account_on_hold"]);
    assert.equal(isDocumentNavigationHeaders(["GET / HTTP/1.1", "Sec-Fetch-Dest: document", "Sec-Fetch-Mode: navigate"]), true);
    assert.equal(isDocumentNavigationHeaders(["GET / HTTP/1.1", "Sec-Fetch-Dest: image"]), false);
    assert.equal(hasOAuthCallbackParams(cbUrl), true);
    assert.equal(hasOAuthCallbackParams(`http://localhost:${cbPort}/favicon.ico`), false);

    // Oversized header (> 16 KiB) must be rejected with 431.
    const bigHeader = `GET http://localhost:${cbPort}/callback HTTP/1.1\r\nX-Pad: ${"a".repeat(17 * 1024)}\r\n\r\n`;
    const tooBig = await rawUnixRequest(sockPath, bigHeader);
    assert.ok(tooBig.startsWith("HTTP/1.1 431"), tooBig);
  } finally {
    await proxy.close();
    await new Promise<void>((r) => cbServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("PoolEgressProxy enforces per-IP dial timeout and falls back across IPv4/IPv6 loopback callback targets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pool-egress-dial-"));
  const sockPath = join(dir, "egress.sock");
  const echoServer = createTcpServer((c) => {
    c.on("data", (d) => c.write(Buffer.concat([Buffer.from("ok:"), d])));
  });
  await new Promise<void>((r) => echoServer.listen(0, "127.0.0.1", r));
  const echoPort = (echoServer.address() as { port: number }).port;

  const cbServer = createHttpServer((_req, res) => {
    res.writeHead(200, { connection: "close" });
    res.end("cb-ok");
  });
  await new Promise<void>((r) => cbServer.listen(0, "127.0.0.1", r));
  const cbPort = (cbServer.address() as { port: number }).port;

  const dialed: string[] = [];
  const proxy = new PoolEgressProxy({
    socketPath: sockPath,
    callbackPort: cbPort,
    noteRequest: () => {},
    dialTimeoutMs: 60,
    resolve: async () => [{ address: "93.184.216.34" }, { address: "93.184.216.35" }],
    dial: (host, port): Socket => {
      dialed.push(`${host}:${port}`);
      if (host === "93.184.216.34" || host === "::1") {
        // Return an unconnected Socket that never emits connect/error so dialTimeoutMs must fire.
        return new Socket();
      }
      if (host === "127.0.0.1" && port === cbPort) {
        return createConnection({ host: "127.0.0.1", port: cbPort });
      }
      return createConnection({ host: "127.0.0.1", port: echoPort });
    },
  });
  await proxy.listen();
  try {
    // CONNECT: first public IP stalls past 60ms, falls back to second pinned public IP.
    const res = await new Promise<string>((resolve, reject) => {
      const client = createConnection(sockPath);
      let established = false;
      let buf = "";
      client.on("error", reject);
      client.on("connect", () => client.write("CONNECT dual.example:443 HTTP/1.1\r\nHost: dual.example:443\r\n\r\n"));
      client.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!established && buf.includes("\r\n\r\n")) {
          established = true;
          client.write("ping");
        } else if (buf.includes("ok:ping")) {
          client.end();
          resolve(buf);
        }
      });
    });
    assert.ok(res.includes("ok:ping"));
    assert.deepEqual(dialed.slice(0, 2), ["93.184.216.34:443", "93.184.216.35:443"]);

    // Plaintext [::1] callback tries ::1 first, then falls back to 127.0.0.1 on timeout.
    dialed.length = 0;
    const cbRes = await rawUnixRequest(
      sockPath,
      `GET http://[::1]:${cbPort}/done HTTP/1.1\r\nHost: [::1]:${cbPort}\r\nSec-Fetch-Dest: document\r\nSec-Fetch-Mode: navigate\r\n\r\n`,
    );
    assert.ok(cbRes.startsWith("HTTP/1.1 200 OK"), cbRes);
    assert.ok(cbRes.includes("cb-ok"), cbRes);
    assert.deepEqual(dialed, [`::1:${cbPort}`, `127.0.0.1:${cbPort}`]);
  } finally {
    await proxy.close();
    await new Promise<void>((r) => echoServer.close(() => r()));
    await new Promise<void>((r) => cbServer.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});
