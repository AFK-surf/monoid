// Per-login host-side IP-pinning HTTP forward proxy listening on an AF_UNIX socket (<runDir>/egress.sock, 0600).
// Isolated netns Chromium reaches the outside world only through this proxy:
// - CONNECT host:port: public host & allowed port (443 or 1024..65535), resolves all A/AAAA records once,
//   verifies every returned IP is public (anti-DNS-rebinding), and connects directly to the pinned IP.
// - Plaintext HTTP: strictly whitelisted to the login's own loopback callbackPort; invokes noteRequest(url)
//   before forwarding so OAuth callback errors (e.g. account_on_hold) are always captured.
import { lookup } from "node:dns/promises";
import { chmod, rm } from "node:fs/promises";
import { connect as netConnect, createServer, isIP, type Server, type Socket } from "node:net";
import { isPublic } from "../links/preview.ts";
import { wall } from "../ops/fibers.ts";
import { dialUpstreamProxyConnect, parseUpstreamProxyUrl, type ParsedUpstreamProxy } from "../ops/pool-egress-tcp-proxy.ts";

export const POOL_EGRESS_HEADER_MOST = 16 * 1024;
export const POOL_EGRESS_HEADER_TIMEOUT_MS = 5_000;
export const POOL_EGRESS_DNS_TIMEOUT_MS = 2_500;
export const POOL_EGRESS_DIAL_TIMEOUT_MS = 5_000;
export const POOL_EGRESS_CONNS_MOST = 256;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const HEADER_END = Buffer.from("\r\n\r\n");

export type PoolEgressOptions = {
  socketPath: string;
  callbackPort: number | null;
  noteRequest: (url: string) => void;
  /// Injectable DNS resolver for deterministic unit tests (defaults to host `lookup(host, { all: true })` with 2.5s timeout).
  resolve?: (host: string) => Promise<{ address: string }[]>;
  /// Injectable TCP connector for deterministic unit tests (defaults to `net.connect({ host, port })`).
  dial?: (host: string, port: number) => Socket;
  /// Optional override for header read timeout in tests.
  headerTimeoutMs?: number;
  /// Optional override for per-IP TCP connect timeout in tests (defaults to 5s).
  dialTimeoutMs?: number;
  /// Optional override for max concurrent connections in tests.
  maxConnections?: number;
  /// Optional upstream HTTP CONNECT proxy URL (skips local DNS and fails closed on upstream error).
  upstreamProxyUrl?: string;
  /// Optional loopback destination host override for callback forwarding in tests.
  callbackHost?: string;
};

export type ConnectAuthority = { host: string; port: number };

/// Checks whether a normalized host (brackets and trailing dot removed, lowercase) is a public host.
export function isPublicProxyHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "" || host === "localhost") return false;
  if (isIP(host) !== 0) return isPublic(host);
  return host.includes(".") && ![".localhost", ".local", ".internal"].some((suffix) => host.endsWith(suffix));
}

/// Parses and validates a `CONNECT host:port` authority.
/// Allows port 443 or non-privileged ports 1024..65535 on public hosts only.
export function parseConnectAuthority(authority: string): ConnectAuthority | null {
  if (authority === "" || /[\s@/?#\\]/.test(authority)) return null;
  let host: string;
  let portStr: string;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 2 || authority[close + 1] !== ":") return null;
    host = authority.slice(1, close);
    portStr = authority.slice(close + 2);
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon <= 0 || authority.indexOf(":") !== colon) return null;
    host = authority.slice(0, colon);
    portStr = authority.slice(colon + 1);
  }
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!(port === 443 || (port >= 1024 && port <= 65535))) return null;
  const normalized = host.toLowerCase().replace(/\.$/, "");
  if (!isPublicProxyHost(normalized)) return null;
  return { host: normalized, port };
}

/// Validates a plaintext HTTP proxy request target against the login's exclusive loopback callbackPort.
/// Returns the canonical URL when allowed, or null when forbidden.
export function allowedPlaintextCallbackUrl(target: string, callbackPort: number | null): URL | null {
  if (callbackPort === null || !Number.isInteger(callbackPort) || callbackPort <= 0 || callbackPort > 65535) return null;
  if (!target.toLowerCase().startsWith("http://")) return null;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.username !== "" || url.password !== "") return null;
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.port !== String(callbackPort)) return null;
  return url;
}

/// Validates Fetch Metadata headers on plaintext loopback callback requests.
/// Requires `Sec-Fetch-Dest: document` (case-insensitive) and, if present, `Sec-Fetch-Mode: navigate`,
/// matching CDP's Document-only loopback guard and blocking `/favicon.ico` (`image`) or cross-site subresources.
export function isDocumentNavigationHeaders(rawLines: readonly string[]): boolean {
  let dest: string | null = null;
  let mode: string | null = null;
  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name === "sec-fetch-dest") dest = line.slice(colon + 1).trim().toLowerCase();
    else if (name === "sec-fetch-mode") mode = line.slice(colon + 1).trim().toLowerCase();
  }
  if (dest !== "document") return false;
  if (mode !== null && mode !== "navigate") return false;
  return true;
}

/// Checks whether a callback URL carries OAuth query parameters (`code=` or `error=`).
export function hasOAuthCallbackParams(rawUrl: string): boolean {
  const q = rawUrl.indexOf("?");
  if (q < 0) return false;
  const query = rawUrl.slice(q + 1);
  return /(?:^|&)(?:code|error)=/i.test(query);
}

function replyAndClose(socket: Socket, status: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

function rewriteCallbackHead(method: string, url: URL, version: string, rawLines: string[]): string {
  const originPath = (url.pathname || "/") + url.search;
  const out = [`${method} ${originPath} ${version}`];
  let hasHost = false;
  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name === "proxy-connection" || name === "proxy-authorization" || name === "connection") continue;
    if (name === "host") hasHost = true;
    out.push(line);
  }
  if (!hasHost) out.push(`Host: ${url.host}`);
  out.push("Connection: close");
  return out.join("\r\n") + "\r\n\r\n";
}

export class PoolEgressProxy {
  readonly socketPath: string;
  readonly #o: PoolEgressOptions;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #resolve: (host: string) => Promise<{ address: string }[]>;
  readonly #dial: (host: string, port: number) => Socket;
  readonly #headerTimeoutMs: number;
  readonly #dialTimeoutMs: number;
  readonly #maxConns: number;
  readonly #callbackHost: string | undefined;
  readonly #upstream: ParsedUpstreamProxy | null;
  #active = 0;
  #closed = false;
  #listening: Promise<void> | null = null;
  #closing: Promise<void> | null = null;

  constructor(options: PoolEgressOptions) {
    this.#o = options;
    this.socketPath = options.socketPath;
    if (options.upstreamProxyUrl !== undefined) {
      const parsed = parseUpstreamProxyUrl(options.upstreamProxyUrl);
      if (parsed === null) throw new Error("invalid upstream proxy URL");
      this.#upstream = parsed;
    } else {
      this.#upstream = null;
    }
    this.#resolve =
      options.resolve ??
      ((host) => wall.within(POOL_EGRESS_DNS_TIMEOUT_MS, lookup(host, { all: true }), "egress proxy DNS lookup timed out"));
    this.#dial = options.dial ?? ((host, port) => netConnect({ host, port }));
    this.#headerTimeoutMs = options.headerTimeoutMs ?? POOL_EGRESS_HEADER_TIMEOUT_MS;
    this.#dialTimeoutMs = options.dialTimeoutMs ?? POOL_EGRESS_DIAL_TIMEOUT_MS;
    this.#maxConns = options.maxConnections ?? POOL_EGRESS_CONNS_MOST;
    this.#callbackHost = options.callbackHost;
    this.#server = createServer((client) => this.#accept(client));
    this.#server.on("error", () => {});
  }

  async listen(): Promise<void> {
    if (this.#closed) throw new Error("egress proxy is closed");
    const run = (async () => {
      await rm(this.socketPath, { force: true }).catch(() => {});
      if (this.#closed) throw new Error("egress proxy is closed");
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.#server.off("listening", onListening);
          this.#server.off("close", onClose);
          reject(err);
        };
        const onListening = () => {
          this.#server.off("error", onError);
          this.#server.off("close", onClose);
          resolve();
        };
        const onClose = () => {
          this.#server.off("error", onError);
          this.#server.off("listening", onListening);
          reject(new Error("egress proxy is closed"));
        };
        this.#server.once("error", onError);
        this.#server.once("listening", onListening);
        this.#server.once("close", onClose);
        this.#server.listen(this.socketPath); // local-listen: the proxy's AF_UNIX socket in the login's run directory
      });
      if (this.#closed) {
        await this.#closeServerAndUnlink();
        throw new Error("egress proxy is closed");
      }
      try {
        await chmod(this.socketPath, 0o600);
      } catch (err) {
        await this.#closeServerAndUnlink();
        throw err;
      }
      if (this.#closed) {
        await this.#closeServerAndUnlink();
        throw new Error("egress proxy is closed");
      }
    })();
    this.#listening = run;
    try {
      await run;
    } finally {
      if (this.#listening === run) this.#listening = null;
    }
  }

  async #closeServerAndUnlink(): Promise<void> {
    await new Promise<void>((resolve) => {
      try {
        this.#server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await rm(this.socketPath, { force: true }).catch(() => {});
  }

  close(): Promise<void> {
    if (this.#closing !== null) return this.#closing;
    this.#closed = true;
    const doClose = async () => {
      for (const sock of [...this.#sockets]) sock.destroy();
      this.#sockets.clear();
      const pendingListen = this.#listening;
      if (pendingListen !== null) await pendingListen.catch(() => {});
      for (const sock of [...this.#sockets]) sock.destroy();
      this.#sockets.clear();
      await this.#closeServerAndUnlink();
    };
    this.#closing = doClose();
    return this.#closing;
  }

  #track(sock: Socket): void {
    if (sock.listenerCount("error") === 0) {
      sock.on("error", () => {
        if (!sock.destroyed) sock.destroy();
      });
    }
    if (this.#closed) {
      if (!sock.destroyed) sock.destroy();
      return;
    }
    if (this.#sockets.has(sock)) return;
    this.#sockets.add(sock);
    sock.once("close", () => this.#sockets.delete(sock));
  }

  #accept(client: Socket): void {
    client.on("error", () => client.destroy());
    if (this.#closed || this.#active >= this.#maxConns) {
      replyAndClose(client, "503 Service Unavailable");
      return;
    }
    this.#active++;
    this.#track(client);
    client.once("close", () => {
      this.#active = Math.max(0, this.#active - 1);
    });

    let head: Buffer = Buffer.alloc(0);
    let settled = false;
    const stopTimer = wall.after(this.#headerTimeoutMs, () => {
      if (settled) return;
      settled = true;
      client.off("data", onData);
      replyAndClose(client, "408 Request Timeout");
    }); // timer: cap HTTP proxy request header read

    const finishHead = (buf: Buffer, endIdx: number) => {
      if (settled) return;
      settled = true;
      stopTimer();
      client.off("data", onData);
      client.pause();
      const headBytes = buf.subarray(0, endIdx);
      const rest = buf.subarray(endIdx + 4);
      void this.#handleRequest(client, headBytes.toString("latin1"), rest).catch(() => {
        replyAndClose(client, "502 Bad Gateway");
      });
    };

    const onData = (chunk: Buffer) => {
      if (settled || this.#closed) return;
      head = head.length === 0 ? chunk : Buffer.concat([head, chunk]);
      const idx = head.indexOf(HEADER_END);
      if (idx >= 0) {
        if (idx > POOL_EGRESS_HEADER_MOST) {
          settled = true;
          stopTimer();
          client.off("data", onData);
          replyAndClose(client, "431 Request Header Fields Too Large");
          return;
        }
        finishHead(head, idx);
        return;
      }
      if (head.length > POOL_EGRESS_HEADER_MOST) {
        settled = true;
        stopTimer();
        client.off("data", onData);
        replyAndClose(client, "431 Request Header Fields Too Large");
      }
    };

    client.on("data", onData);
    client.once("close", () => {
      settled = true;
      stopTimer();
      client.off("data", onData);
    });
  }

  async #handleRequest(client: Socket, rawHead: string, rest: Buffer): Promise<void> {
    const lines = rawHead.split("\r\n");
    const requestLine = lines[0] ?? "";
    const parts = requestLine.split(" ");
    if (parts.length !== 3) {
      replyAndClose(client, "400 Bad Request");
      return;
    }
    const [method, target, version] = parts as [string, string, string];
    if (!/^HTTP\/1\.[01]$/.test(version) || !/^[A-Z]+$/.test(method)) {
      replyAndClose(client, "400 Bad Request");
      return;
    }

    if (method === "CONNECT") {
      await this.#handleConnect(client, target, rest);
      return;
    }

    await this.#handlePlaintext(client, method, target, version, lines, rest);
  }

  async #handleConnect(client: Socket, authority: string, rest: Buffer): Promise<void> {
    const parsed = parseConnectAuthority(authority);
    if (parsed === null) {
      replyAndClose(client, "403 Forbidden");
      return;
    }

    if (this.#upstream !== null) {
      // Defense in depth: reject non-public IP literals locally without triggering DNS.
      if (isIP(parsed.host) !== 0 && !isPublic(parsed.host)) {
        replyAndClose(client, "403 Forbidden");
        return;
      }
      if (this.#closed || client.destroyed) return;
      // Zero local DNS: forward CONNECT directly to upstream proxy_url; fail closed with 502 on any error.
      const tun = await dialUpstreamProxyConnect(
        this.#upstream,
        parsed.host,
        parsed.port,
        this.#dialTimeoutMs,
        this.#dial,
        { track: (sock) => this.#track(sock), client },
      );
      if (tun === null || tun.socket.destroyed) {
        replyAndClose(client, "502 Bad Gateway");
        return;
      }
      if (this.#closed || client.destroyed) {
        tun.socket.destroy();
        return;
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (tun.trailing.length > 0) client.write(tun.trailing);
      if (rest.length > 0) tun.socket.write(rest);
      this.#bridge(client, tun.socket);
      return;
    }

    let pinned: string[];
    if (isIP(parsed.host) !== 0) {
      if (!isPublic(parsed.host)) {
        replyAndClose(client, "403 Forbidden");
        return;
      }
      pinned = [parsed.host];
    } else {
      const addresses = await this.#resolve(parsed.host).catch(() => []);
      if (addresses.length === 0 || !addresses.every((a) => isPublic(a.address))) {
        replyAndClose(client, "403 Forbidden");
        return;
      }
      pinned = addresses.map((a) => a.address);
    }

    if (this.#closed || client.destroyed) return;
    const upstream = await this.#dialPinned(pinned, parsed.port, client);
    if (upstream === null || upstream.destroyed) {
      replyAndClose(client, "502 Bad Gateway");
      return;
    }
    if (this.#closed || client.destroyed) {
      upstream.destroy();
      return;
    }

    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (rest.length > 0) upstream.write(rest);
    this.#bridge(client, upstream);
  }

  async #handlePlaintext(client: Socket, method: string, target: string, version: string, lines: string[], rest: Buffer): Promise<void> {
    const url = allowedPlaintextCallbackUrl(target, this.#o.callbackPort);
    if (url === null || !isDocumentNavigationHeaders(lines)) {
      replyAndClose(client, "403 Forbidden");
      return;
    }
    // Capture the OAuth loopback callback URL immediately before forwarding.
    this.#o.noteRequest(url.href);

    if (this.#closed || client.destroyed) return;
    const targets = this.#callbackHost !== undefined
      ? [this.#callbackHost]
      : url.hostname === "[::1]"
        ? ["::1", "127.0.0.1"]
        : ["127.0.0.1", "::1"];
    const upstream = await this.#dialPinned(targets, Number(url.port), client);
    if (upstream === null || upstream.destroyed) {
      replyAndClose(client, "502 Bad Gateway");
      return;
    }
    if (this.#closed || client.destroyed) {
      upstream.destroy();
      return;
    }

    upstream.write(rewriteCallbackHead(method, url, version, lines));
    if (rest.length > 0) upstream.write(rest);
    this.#bridge(client, upstream);
  }

  async #dialPinned(ips: string[], port: number, client: Socket): Promise<Socket | null> {
    for (const ip of ips) {
      if (this.#closed || client.destroyed) return null;
      const sock = await new Promise<Socket | null>((resolve) => {
        let settled = false;
        let s: Socket;
        try {
          s = this.#dial(ip, port);
        } catch {
          resolve(null);
          return;
        }
        this.#track(s);
        if (s.destroyed || this.#closed || client.destroyed) {
          if (!s.destroyed) s.destroy();
          resolve(null);
          return;
        }
        const cleanup = () => {
          stopTimer();
          s.off("connect", onConnect);
          s.off("error", onFail);
          s.off("close", onFail);
          client.off("close", onFail);
        };
        const onFail = () => {
          if (settled) return;
          settled = true;
          cleanup();
          if (!s.destroyed) s.destroy();
          resolve(null);
        };
        const onConnect = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(s);
        };
        const stopTimer = wall.after(this.#dialTimeoutMs, onFail); // timer: cap upstream TCP connect per pinned IP
        s.once("connect", onConnect);
        s.once("error", onFail);
        s.once("close", onFail);
        client.once("close", onFail);
      });
      if (sock !== null && !sock.destroyed) return sock;
    }
    return null;
  }

  #bridge(client: Socket, upstream: Socket): void {
    const shut = () => {
      if (!client.destroyed) client.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    if (client.destroyed || upstream.destroyed) {
      shut();
      return;
    }
    let upstreamEnded = upstream.readableEnded;
    upstream.once("end", () => {
      upstreamEnded = true;
    });
    client.on("error", shut);
    upstream.on("error", shut);
    client.once("close", shut);
    upstream.once("close", () => {
      if (!upstreamEnded) shut();
    });
    client.pipe(upstream);
    upstream.pipe(client);
    client.resume();
  }
}
