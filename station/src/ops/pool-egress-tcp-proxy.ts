// Loopback TCP CONNECT egress-binding proxy for CLI child processes (mirrors Pion `pool_egress_proxy.pion` TCP mode).
// Listens on 127.0.0.1:0 with per-instance random Basic Proxy-Authorization, binds matched public targets to
// `source_ip` (fail-closed 502 on bind failure), and passes non-public/internal/Tailscale/unmatched targets through
// via the default route.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect as netConnect, createServer, isIP, type AddressInfo, type Server, type Socket } from "node:net";
import { poolEgressHostMatches } from "./agent-env.ts";
import { wall } from "./fibers.ts";

export const POOL_EGRESS_TCP_HEADER_MOST = 16 * 1024;
export const POOL_EGRESS_TCP_HEADER_TIMEOUT_MS = 5_000;
export const POOL_EGRESS_TCP_DNS_TIMEOUT_MS = 2_500;
export const POOL_EGRESS_TCP_DIAL_TIMEOUT_MS = 5_000;
export const POOL_EGRESS_TCP_CONNS_MOST = 1024;

const HEADER_END = Buffer.from("\r\n\r\n");

export type ConnectAuthority = { host: string; port: number };

export type PoolEgressTcpOptions = {
  sourceIp?: string;
  upstreamProxyUrl?: string;
  hosts?: readonly string[];
  /// Injectable DNS resolver for deterministic unit tests.
  resolve?: (host: string) => Promise<{ address: string }[]>;
  /// Test-only: bypasses the resolved-IP public check (still binds `sourceIp` on public hostnames).
  allowTestLoopback?: boolean;
  headerTimeoutMs?: number;
  dialTimeoutMs?: number;
  maxConnections?: number;
};

export type ParsedUpstreamProxy = {
  host: string;
  port: number;
  authHeader?: string;
};

/// Parses an `http://[user:pass@]host:port` upstream proxy URL into host, port, and optional Basic auth header.
export function parseUpstreamProxyUrl(raw: string): ParsedUpstreamProxy | null {
  if (typeof raw !== "string" || raw === "" || !raw.startsWith("http://")) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:") return null;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "") return null;
  const port = u.port !== "" ? Number(u.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let authHeader: string | undefined;
  if (u.username !== "" || u.password !== "") {
    const user = decodeURIComponent(u.username);
    const pass = decodeURIComponent(u.password);
    authHeader = `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
  }
  return { host, port, ...(authHeader !== undefined ? { authHeader } : {}) };
}

/// Dials an upstream HTTP CONNECT proxy directly (no local DNS for the target), sends `CONNECT target`,
/// and returns `{ socket, trailing }` only on a `200` response. Fails closed (`null`) on 407, non-200, error, or timeout.
export async function dialUpstreamProxyConnect(
  upstream: ParsedUpstreamProxy,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  dial: (host: string, port: number) => Socket = (host, port) => netConnect({ host, port }),
  opts?: { track?: (sock: Socket) => void; client?: Socket },
): Promise<{ socket: Socket; trailing: Buffer } | null> {
  if (opts?.client?.destroyed) return null;
  const authority = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
  return await new Promise<{ socket: Socket; trailing: Buffer } | null>((resolve) => {
    let settled = false;
    let s: Socket;
    try {
      s = dial(upstream.host, upstream.port);
    } catch {
      resolve(null);
      return;
    }
    if (s.listenerCount("error") === 0) {
      s.on("error", () => {
        if (!s.destroyed) s.destroy();
      });
    }
    opts?.track?.(s);
    if (s.destroyed || opts?.client?.destroyed) {
      if (!s.destroyed) s.destroy();
      resolve(null);
      return;
    }
    let buf: Buffer = Buffer.alloc(0);
    const cleanup = () => {
      stopTimer();
      s.off("connect", onConnect);
      s.off("data", onData);
      s.off("error", fail);
      s.off("close", fail);
      opts?.client?.off("close", fail);
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!s.destroyed) s.destroy();
      resolve(null);
    };
    const stopTimer = wall.after(timeoutMs, fail); // timer: cap upstream HTTP CONNECT handshake
    const onConnect = () => {
      if (settled) return;
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (upstream.authHeader !== undefined) lines.push(`Proxy-Authorization: ${upstream.authHeader}`);
      lines.push("", "");
      s.write(lines.join("\r\n"));
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(HEADER_END);
      if (idx < 0) {
        if (buf.length > POOL_EGRESS_TCP_HEADER_MOST) fail();
        return;
      }
      const head = buf.subarray(0, idx).toString("latin1");
      const firstLine = head.split("\r\n")[0] ?? "";
      if (!/^HTTP\/1\.[01]\s+200(?:\s|$)/.test(firstLine)) {
        fail();
        return;
      }
      settled = true;
      cleanup();
      s.pause();
      const trailing = buf.subarray(idx + 4);
      resolve({ socket: s, trailing });
    };
    s.once("connect", onConnect);
    s.on("data", onData);
    s.once("error", fail);
    s.once("close", fail);
    opts?.client?.once("close", fail);
  });
}

function isPublicIp(address: string): boolean {
  const kind = isIP(address);
  if (kind === 0) return false;
  const v6 = kind === 6 ? new URL(`http://[${address.split("%")[0]}]/`).hostname.slice(1, -1) : "";
  const mapped = /^::ffff:([0-9a-f]+):[0-9a-f]+$/.exec(v6);
  if (kind === 4 || mapped) {
    const high = mapped ? parseInt(mapped[1]!, 16) : 0;
    const [a, b] = kind === 4 ? (address.split(".").map(Number) as [number, number]) : [high >> 8, high & 255];
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  return !(v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("ff"));
}

/// Selects whether a matched public target should bind `sourceIp` and which resolved IPs to dial.
/// When an explicit `hosts` allowlist is active (outside test loopback override), filters out non-public IPs
/// and returns `null` (fail-closed 502) if no public IPs remain.
export function selectPoolEgressTcpTargets(
  hosts: readonly string[],
  resolved: readonly string[],
  allowTestLoopback: boolean,
): { bindThis: boolean; pinned: string[] } | null {
  if (hosts.length > 0 && !allowTestLoopback) {
    const publicPinned = resolved.filter((ip) => isPublicIp(ip));
    if (publicPinned.length === 0) return null;
    return { bindThis: true, pinned: publicPinned };
  }
  const pinned = [...resolved];
  return { bindThis: allowTestLoopback || pinned.every((ip) => isPublicIp(ip)), pinned };
}

function isPublicProxyHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "" || host === "localhost") return false;
  if (isIP(host) !== 0) return isPublicIp(host);
  return host.includes(".") && ![".localhost", ".local", ".internal"].some((suffix) => host.endsWith(suffix));
}

/// Parses any syntactically valid `CONNECT host:port` authority (port 1..65535), without restricting to public hosts.
export function parseConnectAuthorityAny(authority: string): ConnectAuthority | null {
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
  if (port < 1 || port > 65535) return null;
  const normalized = host.toLowerCase().replace(/\.$/, "");
  if (normalized === "") return null;
  return { host: normalized, port };
}

function constTimeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function checkProxyAuthHeader(lines: readonly string[], expected: string): boolean {
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name === "proxy-authorization") {
      return constTimeEq(line.slice(colon + 1).trim(), expected);
    }
  }
  return false;
}

function replyAndClose(socket: Socket, status: string): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

function reply407AndClose(socket: Socket): void {
  if (socket.destroyed) return;
  socket.end(
    'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="egress"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
    () => socket.destroy(),
  );
}

export class PoolEgressTcpProxy {
  readonly sourceIp: string;
  readonly upstreamProxyUrl: string | undefined;
  readonly #upstream: ParsedUpstreamProxy | null;
  readonly hosts: readonly string[];
  readonly token: string;
  readonly #expectedAuth: string;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #resolve: (host: string) => Promise<{ address: string }[]>;
  readonly #allowTestLoopback: boolean;
  readonly #headerTimeoutMs: number;
  readonly #dialTimeoutMs: number;
  readonly #maxConns: number;
  #port = 0;
  #active = 0;
  #closed = false;
  #listening: Promise<void> | null = null;
  #closing: Promise<void> | null = null;

  constructor(options: PoolEgressTcpOptions) {
    this.sourceIp = options.sourceIp ?? "";
    this.upstreamProxyUrl = options.upstreamProxyUrl;
    if (options.upstreamProxyUrl !== undefined) {
      const parsed = parseUpstreamProxyUrl(options.upstreamProxyUrl);
      if (parsed === null) throw new Error("invalid upstream proxy URL");
      this.#upstream = parsed;
    } else {
      this.#upstream = null;
    }
    this.hosts = [...(options.hosts ?? [])];
    this.token = randomBytes(16).toString("hex");
    this.#expectedAuth = `Basic ${Buffer.from(`u:${this.token}`, "utf8").toString("base64")}`;
    this.#resolve =
      options.resolve ??
      ((host) => wall.within(POOL_EGRESS_TCP_DNS_TIMEOUT_MS, lookup(host, { all: true }), "egress proxy DNS lookup timed out"));
    this.#allowTestLoopback = options.allowTestLoopback === true;
    this.#headerTimeoutMs = options.headerTimeoutMs ?? POOL_EGRESS_TCP_HEADER_TIMEOUT_MS;
    this.#dialTimeoutMs = options.dialTimeoutMs ?? POOL_EGRESS_TCP_DIAL_TIMEOUT_MS;
    this.#maxConns = options.maxConnections ?? POOL_EGRESS_TCP_CONNS_MOST;
    this.#server = createServer((client) => this.#accept(client));
    this.#server.on("error", () => {});
  }

  get port(): number {
    return this.#port;
  }

  get url(): string {
    return `http://u:${this.token}@127.0.0.1:${this.#port}`;
  }

  get alive(): boolean {
    return !this.#closed && this.#server.listening;
  }

  async listen(): Promise<string> {
    if (this.#closed) throw new Error("egress TCP proxy is closed");
    const run = (async () => {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.#server.off("listening", onListening);
          this.#server.off("close", onClose);
          reject(err);
        };
        const onListening = () => {
          this.#server.off("error", onError);
          this.#server.off("close", onClose);
          const addr = this.#server.address() as AddressInfo | null;
          this.#port = addr?.port ?? 0;
          resolve();
        };
        const onClose = () => {
          this.#server.off("error", onError);
          this.#server.off("listening", onListening);
          reject(new Error("egress TCP proxy is closed"));
        };
        this.#server.once("error", onError);
        this.#server.once("listening", onListening);
        this.#server.once("close", onClose);
        this.#server.listen(0, "127.0.0.1"); // local-listen: per-(source_ip, hosts) loopback CONNECT egress proxy with Basic auth
      });
      if (this.#closed) {
        await this.#closeServer();
        throw new Error("egress TCP proxy is closed");
      }
    })();
    this.#listening = run;
    try {
      await run;
    } finally {
      if (this.#listening === run) this.#listening = null;
    }
    return this.url;
  }

  async #closeServer(): Promise<void> {
    await new Promise<void>((resolve) => {
      try {
        this.#server.close(() => resolve());
      } catch {
        resolve();
      }
    });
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
      await this.#closeServer();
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
    }); // timer: cap HTTP CONNECT proxy request header read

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
        if (idx > POOL_EGRESS_TCP_HEADER_MOST) {
          settled = true;
          stopTimer();
          client.off("data", onData);
          replyAndClose(client, "431 Request Header Fields Too Large");
          return;
        }
        finishHead(head, idx);
        return;
      }
      if (head.length > POOL_EGRESS_TCP_HEADER_MOST) {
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
    const parts = (lines[0] ?? "").split(" ");
    if (parts.length !== 3 || !/^HTTP\/1\.[01]$/.test(parts[2]!) || !/^[A-Z]+$/.test(parts[0]!)) {
      replyAndClose(client, "400 Bad Request");
      return;
    }
    if (!checkProxyAuthHeader(lines, this.#expectedAuth)) {
      reply407AndClose(client);
      return;
    }
    const [method, target] = parts as [string, string, string];
    if (method !== "CONNECT") {
      replyAndClose(client, "403 Forbidden");
      return;
    }
    const parsedAny = parseConnectAuthorityAny(target);
    if (parsedAny === null) {
      replyAndClose(client, "403 Forbidden");
      return;
    }
    if (this.#upstream !== null) {
      const matched = poolEgressHostMatches(parsedAny.host, this.hosts);
      if (this.hosts.length === 0) {
        // Strict pool/login mode: reject any non-public/private/loopback/metadata target with 403, never direct.
        if (!isPublicProxyHost(parsedAny.host)) {
          replyAndClose(client, "403 Forbidden");
          return;
        }
      }
      if (matched) {
        if (!isPublicProxyHost(parsedAny.host)) {
          replyAndClose(client, "403 Forbidden");
          return;
        }
        if (this.#closed || client.destroyed) return;
        // Zero local DNS: forward CONNECT directly to upstream proxy_url; fail closed with 502 on any error.
        const tun = await dialUpstreamProxyConnect(
          this.#upstream,
          parsedAny.host,
          parsedAny.port,
          this.#dialTimeoutMs,
          undefined,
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
      // Non-empty `hosts` and unmatched target: direct via host default route (no source_ip bind).
      let directPinned: string[];
      if (isIP(parsedAny.host) !== 0) {
        directPinned = [parsedAny.host];
      } else {
        const addresses = await this.#resolve(parsedAny.host).catch(() => []);
        if (addresses.length === 0) {
          replyAndClose(client, "502 Bad Gateway");
          return;
        }
        directPinned = addresses.map((a) => a.address);
      }
      if (this.#closed || client.destroyed) return;
      const direct = await this.#dialPinned(directPinned, parsedAny.port, client, undefined);
      if (direct === null || direct.destroyed) {
        replyAndClose(client, "502 Bad Gateway");
        return;
      }
      if (this.#closed || client.destroyed) {
        direct.destroy();
        return;
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest.length > 0) direct.write(rest);
      this.#bridge(client, direct);
      return;
    }
    const wantsBind = poolEgressHostMatches(parsedAny.host, this.hosts);
    let bindThis = false;
    let pinned: string[];
    if (!wantsBind) {
      // Unmatched host under a non-empty `hosts` filter: pass through via default route.
      if (isIP(parsedAny.host) !== 0) {
        pinned = [parsedAny.host];
      } else {
        const addresses = await this.#resolve(parsedAny.host).catch(() => []);
        if (addresses.length === 0) {
          replyAndClose(client, "502 Bad Gateway");
          return;
        }
        pinned = addresses.map((a) => a.address);
      }
    } else if (isPublicProxyHost(parsedAny.host)) {
      // Public target matching `hosts` (or `hosts` empty): under an explicit `hosts` allowlist (outside test override),
      // keep only public IPs and fail closed with 502 if none remain; when `hosts` is empty, split-horizon non-public
      // IPs pass through via default route.
      if (isIP(parsedAny.host) !== 0) {
        bindThis = true;
        pinned = [parsedAny.host];
      } else {
        const addresses = await this.#resolve(parsedAny.host).catch(() => []);
        if (addresses.length === 0) {
          replyAndClose(client, "502 Bad Gateway");
          return;
        }
        const selected = selectPoolEgressTcpTargets(
          this.hosts,
          addresses.map((a) => a.address),
          this.#allowTestLoopback,
        );
        if (selected === null) {
          replyAndClose(client, "502 Bad Gateway");
          return;
        }
        bindThis = selected.bindThis;
        pinned = selected.pinned;
      }
    } else {
      // Non-public target (loopback, RFC1918, Tailscale 100.64/10, localhost, .local, .internal, single-label):
      // pass through via default route without binding `sourceIp` and without returning 403.
      if (isIP(parsedAny.host) !== 0) {
        pinned = [parsedAny.host];
      } else {
        const addresses = await this.#resolve(parsedAny.host).catch(() => []);
        if (addresses.length === 0) {
          replyAndClose(client, "502 Bad Gateway");
          return;
        }
        pinned = addresses.map((a) => a.address);
      }
    }

    if (this.#closed || client.destroyed) return;
    const bindFamily = isIP(this.sourceIp);
    const candidates = bindThis ? pinned.filter((ip) => isIP(ip) === bindFamily) : pinned;
    const upstream = await this.#dialPinned(candidates, parsedAny.port, client, bindThis ? this.sourceIp : undefined);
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

  async #dialPinned(ips: string[], port: number, client: Socket, localAddress?: string): Promise<Socket | null> {
    const family = localAddress !== undefined ? (isIP(localAddress) === 6 ? 6 : 4) : undefined;
    for (const ip of ips) {
      if (this.#closed || client.destroyed) return null;
      const sock = await new Promise<Socket | null>((resolve) => {
        let settled = false;
        let s: Socket;
        try {
          s = netConnect({
            host: ip,
            port,
            ...(localAddress !== undefined ? { localAddress, family } : {}),
          });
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

const tcpProxyCache = new Map<string, Promise<PoolEgressTcpProxy>>();

function tcpProxyCacheKey(mode: string, target: string, hosts: readonly string[]): string {
  const norm = [...new Set(hosts.filter((h) => h.length > 0))].sort();
  return `${mode}\n${target}\n${norm.join(",")}`;
}

async function ensureCachedTcpProxy(key: string, make: () => PoolEgressTcpProxy): Promise<string> {
  let pending = tcpProxyCache.get(key);
  if (pending !== undefined) {
    try {
      const existing = await pending;
      if (existing.alive) return existing.url;
      await existing.close().catch(() => {});
    } catch {}
    if (tcpProxyCache.get(key) === pending) tcpProxyCache.delete(key);
    pending = undefined;
  }
  const proxy = make();
  pending = proxy.listen().then( // local-listen: PoolEgressTcpProxy always binds 127.0.0.1
    () => proxy,
    (err) => {
      if (tcpProxyCache.get(key) === pending) tcpProxyCache.delete(key);
      throw err;
    },
  );
  tcpProxyCache.set(key, pending);
  const ready = await pending;
  return ready.url;
}

/// Lazily starts and caches a loopback TCP CONNECT egress proxy per `(sourceIp, hosts)` for the station's lifetime.
export async function ensurePoolEgressTcpProxy(sourceIp: string, hosts: readonly string[] = []): Promise<string> {
  return ensureCachedTcpProxy(tcpProxyCacheKey("bind", sourceIp, hosts), () => new PoolEgressTcpProxy({ sourceIp, hosts }));
}

/// Lazily starts and caches a loopback TCP CONNECT egress proxy per `(upstreamProxyUrl, hosts)` for the station's lifetime.
export async function ensurePoolEgressUpstreamTcpProxy(upstreamProxyUrl: string, hosts: readonly string[] = []): Promise<string> {
  return ensureCachedTcpProxy(
    tcpProxyCacheKey("proxy", upstreamProxyUrl, hosts),
    () => new PoolEgressTcpProxy({ upstreamProxyUrl, hosts }),
  );
}

/// Closes all cached loopback TCP CONNECT egress proxies (called on station shutdown and in tests).
export async function closeAllPoolEgressTcpProxies(): Promise<void> {
  const entries = [...tcpProxyCache.values()];
  tcpProxyCache.clear();
  await Promise.all(
    entries.map(async (p) => {
      try {
        const proxy = await p;
        await proxy.close();
      } catch {}
    }),
  );
}
