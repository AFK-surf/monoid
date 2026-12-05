// Per-process loopback HTTPS upstream proxy for Antigravity CLI (`agy`) consumer subscriptions.
//
// Bound exclusively to `127.0.0.1:0` on POSIX for the exact lifetime of its child `agy` process:
// - Generates a fresh 192-bit two-level `.localhost` DNS identity (`p-<24hex>.s-<24hex>.localhost`, RFC 6761),
//   verifies via `dns.lookup(..., { all: true })` that it resolves strictly to loopback including `127.0.0.1`
//   (falling back cleanly to direct Google HTTPS otherwise), and generates an ephemeral in-memory ECDSA P-256
//   keypair + self-signed X.509 v3 leaf certificate (`CA:FALSE`, `KeyUsage: digitalSignature`, `EKU: serverAuth`,
//   `SAN: DNS:<proxyHost>`) plus a 256-bit path token.
// - The private key stays strictly in wrapper RAM; only the public leaf cert is written to
//   `<STILLFAIL_AGY_STATE_DIR>/_proxy_ca.pem` (`O_CREAT|O_EXCL|O_NOFOLLOW`, `0o600`), and
//   `CLOUD_CODE_URL=https://<proxyHost>:<port>/<token>` + `AGY_CA_CERT=<cert>` are injected only into the
//   child `agy` environment (never argv, never runner metadata).
// - Spawns `agy` with clean stdio (no inherited listening socket fd, so `agy`'s tool/MCP subprocesses cannot
//   hold or accept on the proxy socket). Because RFC 6125 / Go `crypto/x509` rejects `127.0.0.1`, `localhost`,
//   `*.localhost` (single-label wildcard rule), and multi-label wildcards against a two-level random hostname,
//   no pre-existing service certificate issued by any system-trusted local or public CA can stand in for this
//   wrapper after abrupt wrapper death (`SIGKILL`/OOM) and port reuse.
// - Falls back cleanly to direct Google HTTPS on Windows, when `STILLFAIL_AGY_STATE_DIR` is missing, when
//   two-level `.localhost` does not resolve strictly to loopback, or if binding loopback or writing
//   `_proxy_ca.pem` / `_proxy_port.json` fails.
// - Forces `rejectUnauthorized: true` on upstream TLS (immune to inherited `NODE_TLS_REJECT_UNAUTHORIZED=0`,
//   while keeping trusted custom CAs via `NODE_EXTRA_CA_CERTS`), validates exact `Host` (`<proxyHost>:<port>`)
//   and rejects `Origin`, and publishes its ephemeral port in `<STILLFAIL_AGY_STATE_DIR>/_proxy_port.json`
//   before spawning `agy` so the station reserves it against mesh peer forwarding as best-effort defense-in-depth.
// - Applies conservative silent-stream fast-resets with adaptive backoff on streaming SSE calls, notifying
//   `<STILLFAIL_AGY_STATE_DIR>/_proxy_reset.json` so the station's ACP stall watchdog re-arms across the
//   bounded Level 0 -> Level 1 -> Level 2 (passthrough) ladder.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign as cryptoSign, timingSafeEqual } from "node:crypto";
import { Resolver, lookup as dnsLookup } from "node:dns/promises";
import { closeSync, constants, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const UPSTREAM_ORIGIN = "https://daily-cloudcode-pa.googleapis.com";
export const AGY_PROXY_RESET_FILE = "_proxy_reset.json";
export const AGY_PROXY_PORT_FILE = "_proxy_port.json";
export const AGY_PROXY_CA_FILE = "_proxy_ca.pem";
export const AGY_PROXY_LEVELS = Object.freeze([
  Object.freeze({ firstByteMs: 150_000, chunkIdleMs: 120_000 }),
  Object.freeze({ firstByteMs: 210_000, chunkIdleMs: 180_000 }),
]);

const STATIC_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const WRAPPER_SCRUBBED_DIAG_ENV = new Set([
  "node_debug",
  "node_debug_native",
  "node_trace_events",
  "node_diagnostic_dir",
  "node_options",
]);

export function generateProxyHostname() {
  // 2 + 24 + 1 + 2 + 24 + 10 = 63 chars (<= 64-char X.509 CN limit), 192 bits entropy, 2 labels under `.localhost`.
  return `p-${randomBytes(12).toString("hex")}.s-${randomBytes(12).toString("hex")}.localhost`;
}

export function goNetDnsMode(godebug) {
  if (typeof godebug !== "string" || godebug === "") return "auto";
  let mode = "auto";
  for (const part of godebug.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== "netdns") continue;
    // Go's net/conf.go splits netdns on `+` and accepts `go`/`cgo` in either position (e.g. `go+1` or `1+go`).
    for (const seg of part.slice(eq + 1).trim().split("+")) {
      if (seg === "go") mode = "go";
      else if (seg === "cgo") mode = "cgo";
    }
  }
  return mode;
}

function isLoopbackDnsServer(server) {
  if (typeof server !== "string" || server === "") return false;
  let host = server.trim();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end < 0) return false;
    host = host.slice(1, end);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(host)) {
    host = host.slice(0, host.indexOf(":"));
  }
  return host === "::1" || /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(host);
}

function resolvConfHasHighNdotsSearch() {
  try {
    const text = readFileSync("/etc/resolv.conf", "utf8");
    let hasSearch = false;
    let ndots = 1;
    for (const raw of text.split("\n")) {
      const line = raw.replace(/[#;].*$/, "").trim();
      if (line === "") continue;
      if (/^(?:search|domain)\s+\S/.test(line)) hasSearch = true;
      const m = /\bndots:(\d+)/.exec(line);
      if (m !== null) ndots = Number(m[1]);
    }
    // Our hostname has 2 dots (`p-<hex>.s-<hex>.localhost`); if ndots >= 3 with a search list, Go's pure-Go
    // resolver tries `<host>.<search>` before `<host>.`.
    return hasSearch && ndots >= 3;
  } catch {
    return false;
  }
}

async function resolvesPureDnsStrictlyToLoopback(hostname) {
  if (resolvConfHasHighNdotsSearch()) return false;
  const resolver = new Resolver({ timeout: 500, tries: 1 });
  const servers = resolver.getServers();
  // Require every configured `/etc/resolv.conf` nameserver to be a local loopback resolver (e.g. systemd-resolved
  // `127.0.0.53`): never send random `.localhost` queries to external DNS or trust external answers for loopback.
  if (!Array.isArray(servers) || servers.length === 0 || !servers.every(isLoopbackDnsServer)) {
    return false;
  }
  let v4;
  try {
    v4 = await resolver.resolve4(hostname);
  } catch {
    return false;
  }
  if (!Array.isArray(v4) || v4.length === 0) return false;
  for (const ip of v4) {
    if (ip !== "127.0.0.1") return false;
  }
  try {
    const v6 = await resolver.resolve6(hostname);
    if (Array.isArray(v6)) {
      for (const ip of v6) {
        if (ip !== "::1") return false;
      }
    }
  } catch (err) {
    const code = err?.code;
    if (code !== "ENODATA" && code !== "ENOTFOUND" && code !== "NODATA" && code !== "NOTFOUND") {
      return false;
    }
  }
  return true;
}

export async function resolvesStrictlyToLoopback(hostname, env = process.env, platform = process.platform) {
  if (typeof hostname !== "string" || hostname === "") return false;
  try {
    const addrs = await dnsLookup(hostname, { all: true });
    if (!Array.isArray(addrs) || addrs.length === 0) return false;
    let hasIpv4Loopback = false;
    for (const entry of addrs) {
      if (entry.address === "127.0.0.1") hasIpv4Loopback = true;
      else if (entry.address !== "::1") return false;
    }
    if (!hasIpv4Loopback) return false;
  } catch {
    return false;
  }
  // On Darwin, Go uses Apple's libSystem `getaddrinfo` (matching `dnsLookup`) unless `GODEBUG` selects `netdns=go`.
  // On Linux (and other non-Darwin POSIX systems), static / default Go binaries use the pure-Go `/etc/resolv.conf`
  // resolver regardless of NSS modules, so require pure DNS against loopback nameservers to resolve strictly too.
  const mode = goNetDnsMode(env?.GODEBUG);
  if (mode === "go" || platform !== "darwin") {
    return resolvesPureDnsStrictlyToLoopback(hostname);
  }
  return true;
}

export function isStreamingRequest(method, rest) {
  return typeof method === "string" && method.toUpperCase() === "POST" && typeof rest === "string" && (rest.includes("alt=sse") || rest.includes(":stream"));
}

export function isAllowedLocalHost(hostHeader, port, expectedHost) {
  if (typeof hostHeader !== "string" || !Number.isInteger(port) || port <= 0) return false;
  if (typeof expectedHost === "string" && expectedHost !== "") {
    return hostHeader.toLowerCase() === `${expectedHost.toLowerCase()}:${port}`;
  }
  const m = /^(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/i.exec(hostHeader);
  return m !== null && Number(m[1]) === port;
}

export function parseProxyPath(rawPath, expectedToken) {
  if (typeof rawPath !== "string" || typeof expectedToken !== "string" || expectedToken === "") return null;
  if (/[\r\n\0]/.test(rawPath)) return null;
  const hash = rawPath.indexOf("#");
  const clean = hash >= 0 ? rawPath.slice(0, hash) : rawPath;
  if (!clean.startsWith("/")) return null;
  const slash = clean.indexOf("/", 1);
  if (slash <= 1) return null;
  const rawToken = clean.slice(1, slash);
  if (rawToken.includes("?")) return null;
  const gotBuf = Buffer.from(rawToken, "utf8");
  const expBuf = Buffer.from(expectedToken, "utf8");
  if (gotBuf.length !== expBuf.length || !timingSafeEqual(gotBuf, expBuf)) return null;
  const rest = clean.slice(slash);
  if (rest === "" || rest.startsWith("//")) return null;
  return rest;
}

export function filterHopByHopHeaders(rawHeaders, extraDrop = []) {
  const drop = new Set(STATIC_HOP_BY_HOP);
  for (const name of extraDrop) drop.add(name.toLowerCase());
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === "connection") {
      for (const token of rawHeaders[i + 1].split(",")) {
        const trimmed = token.trim().toLowerCase();
        if (trimmed !== "") drop.add(trimmed);
      }
    }
  }
  const out = {};
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    if (drop.has(name)) continue;
    const value = rawHeaders[i + 1];
    const existing = out[name];
    if (existing === undefined) {
      out[name] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      out[name] = [existing, value];
    }
  }
  return out;
}

export class AgyStreamBackoff {
  #levels;
  #resets = 0;
  #lastResetAt = -Infinity;
  #rearmedLevel = 0;

  constructor(options = {}) {
    this.#levels = options.levels ?? AGY_PROXY_LEVELS;
  }

  get resets() {
    return this.#resets;
  }

  budget() {
    if (this.#resets < this.#levels.length) {
      const entry = this.#levels[this.#resets];
      return { level: this.#resets, firstByteMs: entry.firstByteMs, chunkIdleMs: entry.chunkIdleMs };
    }
    return { level: this.#levels.length, firstByteMs: null, chunkIdleMs: null };
  }

  onRequestStart() {
    const b = this.budget();
    let notifyRetryLevel = null;
    if (this.#resets > 0 && this.#resets <= this.#levels.length && this.#rearmedLevel < this.#resets) {
      this.#rearmedLevel = this.#resets;
      notifyRetryLevel = this.#resets;
    }
    return { ...b, notifyRetryLevel };
  }

  recordReset(at) {
    this.#resets += 1;
    this.#lastResetAt = at;
    return { level: this.#resets, shouldNotify: this.#resets <= this.#levels.length };
  }

  recordComplete(startedAt, statusCode) {
    if (statusCode >= 200 && statusCode < 300 && startedAt >= this.#lastResetAt) {
      this.#resets = 0;
      this.#rearmedLevel = 0;
    }
  }
}

function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const derSeq = (...parts) => derTag(0x30, Buffer.concat(parts));
const derSet = (...parts) => derTag(0x31, Buffer.concat(parts));
const derOctet = (buf) => derTag(0x04, buf);
const derBitString = (buf, unusedBits = 0) => derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
const derUtf8 = (s) => derTag(0x0c, Buffer.from(s, "utf8"));
const derBoolTrue = () => Buffer.from([0x01, 0x01, 0xff]);

function derInt(buf) {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  let trimmed = buf.subarray(start);
  if (trimmed[0] & 0x80) trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  return derTag(0x02, trimmed);
}

function derOid(dotStr) {
  const nums = dotStr.split(".").map(Number);
  const out = [nums[0] * 40 + nums[1]];
  for (let i = 2; i < nums.length; i++) {
    let v = nums[i];
    const enc = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      enc.unshift(0x80 | (v & 0x7f));
      v >>>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(date) {
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const year = date.getUTCFullYear();
  const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year < 2050) {
    return derTag(0x17, Buffer.from(`${pad(year % 100)}${rest}`, "ascii"));
  }
  return derTag(0x18, Buffer.from(`${pad(year, 4)}${rest}`, "ascii"));
}

function derExtension(oid, valueDer, critical = false) {
  return critical ? derSeq(derOid(oid), derBoolTrue(), derOctet(valueDer)) : derSeq(derOid(oid), derOctet(valueDer));
}

export function generateLoopbackTlsIdentity(hostname = generateProxyHostname(), nowMs = Date.now()) {
  if (typeof hostname !== "string" || !/^[a-z0-9.-]+$/i.test(hostname) || hostname.length > 64) {
    throw new Error(`invalid loopback TLS hostname: ${String(hostname)}`);
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(hostname))));
  const validity = derSeq(derTime(new Date(nowMs - 5 * 60_000)), derTime(new Date(nowMs + 365 * 24 * 60 * 60_000)));
  const extensions = derSeq(
    derExtension("2.5.29.19", derSeq(), true), // BasicConstraints: critical, CA:FALSE
    derExtension("2.5.29.15", derBitString(Buffer.from([0x80]), 7), true), // KeyUsage: critical, digitalSignature
    derExtension("2.5.29.37", derSeq(derOid("1.3.6.1.5.5.7.3.1")), false), // ExtendedKeyUsage: serverAuth
    derExtension("2.5.29.17", derSeq(derTag(0x82, Buffer.from(hostname, "ascii"))), false), // SAN: DNS:<hostname>
  );

  const tbs = derSeq(derTag(0xa0, derInt(Buffer.from([2]))), derInt(serial), sigAlg, name, validity, name, spkiDer, derTag(0xa3, extensions));
  const signature = cryptoSign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature, 0));
  const b64 = certDer.toString("base64").replace(/.{1,64}/g, "$&\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  return { host: hostname, certPem, keyPem };
}

function writeAtomicExclusive(stateDir, fileName, content) {
  if (typeof stateDir !== "string" || stateDir === "") return false;
  let tmp = "";
  let fd = -1;
  try {
    mkdirSync(stateDir, { recursive: true });
    const file = join(stateDir, fileName);
    tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmp, flags, 0o600);
    writeFileSync(fd, content, "utf8");
    closeSync(fd);
    fd = -1;
    renameSync(tmp, file);
    tmp = "";
    return true;
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {}
    }
    if (tmp !== "") {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
    return false;
  }
}

export function writeProxyResetSignal(stateDir, payload) {
  return writeAtomicExclusive(stateDir, AGY_PROXY_RESET_FILE, JSON.stringify(payload));
}

export function writeProxyPortFile(stateDir, port) {
  return writeAtomicExclusive(stateDir, AGY_PROXY_PORT_FILE, JSON.stringify({ port }));
}

export function writeProxyCertFile(stateDir, certPem) {
  return writeAtomicExclusive(stateDir, AGY_PROXY_CA_FILE, certPem);
}

function removeProxyStateFile(stateDir, fileName) {
  if (typeof stateDir !== "string" || stateDir === "") return;
  try {
    rmSync(join(stateDir, fileName), { force: true });
  } catch {}
}

function sendPlain(res, status, reason, text) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(text, "utf8");
  try {
    res.writeHead(status, reason, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(body.length),
      connection: "close",
    });
    res.end(body);
  } catch {}
}

function hasAmbiguousFraming(rawHeaders) {
  let hasCL = false;
  let hasTE = false;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    if (name === "content-length") hasCL = true;
    else if (name === "transfer-encoding") hasTE = true;
  }
  return hasCL && hasTE;
}

function scrubDiagnosticEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (WRAPPER_SCRUBBED_DIAG_ENV.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

export async function createAgyProxyServer(options = {}) {
  const upstreamOrigin = options.upstreamOrigin ?? UPSTREAM_ORIGIN;
  const upstreamUrl = new URL(upstreamOrigin);
  if (upstreamUrl.protocol !== "https:" && upstreamUrl.protocol !== "http:") {
    throw new Error(`unsupported upstream protocol: ${upstreamUrl.protocol}`);
  }
  const isHttps = upstreamUrl.protocol === "https:";
  const token = options.token ?? randomBytes(32).toString("hex");
  const stateDir = options.stateDir ?? "";
  const now = options.now ?? (() => Date.now());
  const backoff = new AgyStreamBackoff({ levels: options.levels });
  const agent = options.agent ?? (isHttps ? new https.Agent({ keepAlive: true, maxSockets: 16, rejectUnauthorized: true }) : new http.Agent({ keepAlive: true, maxSockets: 16 }));
  const ownsAgent = options.agent === undefined;
  let seq = 0;
  let port = 0;

  const emitSignal = (event, level) => {
    seq += 1;
    writeProxyResetSignal(stateDir, { seq, event, level, at: now() });
  };

  const host = options.host ?? options.tls?.host ?? generateProxyHostname();
  const tlsIdentity = options.tls ?? generateLoopbackTlsIdentity(host);

  const server = https.createServer({ key: tlsIdentity.keyPem, cert: tlsIdentity.certPem, minVersion: "TLSv1.2" }, (req, res) => {
    if (req.headers.origin !== undefined || !isAllowedLocalHost(req.headers.host, port, host)) {
      sendPlain(res, 403, "Forbidden", "forbidden");
      return;
    }
    const rest = parseProxyPath(req.url ?? "", token);
    if (rest === null) {
      sendPlain(res, 403, "Forbidden", "forbidden");
      return;
    }
    if (hasAmbiguousFraming(req.rawHeaders)) {
      sendPlain(res, 400, "Bad Request", "ambiguous framing");
      return;
    }

    const method = req.method ?? "GET";
    const streaming = isStreamingRequest(method, rest);
    const startedAt = now();
    const budget = streaming ? backoff.onRequestStart() : { level: 0, firstByteMs: null, chunkIdleMs: null, notifyRetryLevel: null };
    if (budget.notifyRetryLevel !== null) {
      emitSignal("retry", budget.notifyRetryLevel);
    }

    const reqHeaders = filterHopByHopHeaders(req.rawHeaders, ["host"]);
    let target;
    try {
      target = new URL(rest, upstreamUrl);
    } catch {
      sendPlain(res, 400, "Bad Request", "invalid request path");
      return;
    }
    if (target.origin !== upstreamUrl.origin) {
      sendPlain(res, 403, "Forbidden", "forbidden");
      return;
    }

    let done = false;
    let clientAborted = false;
    let timedOut = false;
    let headersSent = false;
    let firstByteSeen = false;
    let firstByteTimer = null;
    let chunkIdleTimer = null;

    const clearTimers = () => {
      if (firstByteTimer !== null) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
      if (chunkIdleTimer !== null) {
        clearTimeout(chunkIdleTimer);
        chunkIdleTimer = null;
      }
    };

    const transport = isHttps ? https : http;
    const reqOpts = isHttps
      ? { method, headers: reqHeaders, agent, rejectUnauthorized: true }
      : { method, headers: reqHeaders, agent };
    const upReq = transport.request(
      target,
      reqOpts,
      (upRes) => {
        if (done || clientAborted || timedOut) {
          upRes.destroy();
          return;
        }
        const status = upRes.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          done = true;
          clearTimers();
          upRes.destroy();
          sendPlain(res, 502, "Bad Gateway", "upstream redirect refused");
          return;
        }

        const is2xx = status >= 200 && status < 300;
        const deferHeaders = streaming && is2xx;
        const respHeaders = filterHopByHopHeaders(upRes.rawHeaders, deferHeaders ? ["content-length"] : []);

        if (!deferHeaders) {
          if (firstByteTimer !== null) {
            clearTimeout(firstByteTimer);
            firstByteTimer = null;
          }
          headersSent = true;
          res.writeHead(status, respHeaders);
        }

        upRes.on("data", (chunk) => {
          if (done || clientAborted || timedOut) return;
          if (!chunk || chunk.length === 0) return;
          if (!firstByteSeen) {
            firstByteSeen = true;
            if (firstByteTimer !== null) {
              clearTimeout(firstByteTimer);
              firstByteTimer = null;
            }
            if (!headersSent) {
              headersSent = true;
              res.writeHead(status, respHeaders);
            }
          }
          if (deferHeaders && budget.chunkIdleMs !== null) {
            if (chunkIdleTimer !== null) clearTimeout(chunkIdleTimer);
            chunkIdleTimer = setTimeout(triggerTimeout, budget.chunkIdleMs);
          }
          if (!res.write(chunk)) {
            upRes.pause();
            res.once("drain", () => {
              if (!done && !upRes.destroyed) upRes.resume();
            });
          }
        });

        upRes.on("end", () => {
          if (done || clientAborted || timedOut) return;
          if (!upRes.complete) {
            done = true;
            clearTimers();
            if (headersSent) {
              const sock = res.socket ?? req.socket;
              if (sock && !sock.destroyed) sock.destroy();
            } else {
              sendPlain(res, 502, "Bad Gateway", "upstream truncated");
            }
            return;
          }
          done = true;
          clearTimers();
          if (!headersSent) {
            headersSent = true;
            res.writeHead(status, respHeaders);
          }
          res.end();
          if (streaming) backoff.recordComplete(startedAt, status);
        });

        const onUpStreamErr = () => {
          if (done || clientAborted || timedOut) return;
          done = true;
          clearTimers();
          if (headersSent) {
            const sock = res.socket ?? req.socket;
            if (sock && !sock.destroyed) sock.destroy();
          } else {
            sendPlain(res, 502, "Bad Gateway", "upstream stream error");
          }
        };
        upRes.on("error", onUpStreamErr);
        upRes.on("aborted", onUpStreamErr);
      },
    );

    const triggerTimeout = () => {
      if (done || clientAborted || timedOut) return;
      timedOut = true;
      done = true;
      clearTimers();
      const rec = backoff.recordReset(now());
      if (rec.shouldNotify) emitSignal("reset", rec.level);
      req.unpipe(upReq);
      upReq.destroy();
      const sock = res.socket ?? req.socket;
      if (sock && !sock.destroyed) sock.destroy();
    };

    const onClientAbort = () => {
      if (done || clientAborted || timedOut) return;
      clientAborted = true;
      done = true;
      clearTimers();
      req.unpipe(upReq);
      upReq.destroy();
    };

    req.on("aborted", onClientAbort);
    req.on("error", onClientAbort);
    res.on("close", () => {
      if (!res.writableEnded) onClientAbort();
    });

    upReq.on("error", () => {
      if (done || clientAborted || timedOut) return;
      done = true;
      clearTimers();
      if (headersSent) {
        const sock = res.socket ?? req.socket;
        if (sock && !sock.destroyed) sock.destroy();
      } else {
        sendPlain(res, 502, "Bad Gateway", "upstream connection failed");
      }
    });

    if (streaming && budget.firstByteMs !== null) {
      firstByteTimer = setTimeout(triggerTimeout, budget.firstByteMs);
    }

    req.pipe(upReq);
  });

  // Never let Node's 5-minute default requestTimeout cut off legitimate long SSE turns or Level 2 passthrough.
  server.requestTimeout = 0;

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const baseUrl = `https://${host}:${port}/${token}`;

  const close = () =>
    new Promise((resolveClose) => {
      if (ownsAgent) agent.destroy();
      server.closeAllConnections?.();
      server.close(() => resolveClose());
    });

  return { server, host, port, token, baseUrl, certPem: tlsIdentity.certPem, backoff, close };
}

function parseCliArgs(argv) {
  const sep = argv.indexOf("--");
  if (sep < 0 || sep + 1 >= argv.length) return null;
  return { command: argv[sep + 1], args: argv.slice(sep + 2) };
}

async function runCli() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed === null) {
    process.stderr.write("usage: agy-upstream-proxy.mjs -- <command> [args...]\n");
    process.exit(2);
  }

  const stateDir = process.env.STILLFAIL_AGY_STATE_DIR ?? "";
  let proxy = null;
  let certPath = "";
  const cleanupStateFiles = () => {
    removeProxyStateFile(stateDir, AGY_PROXY_PORT_FILE);
    removeProxyStateFile(stateDir, AGY_PROXY_CA_FILE);
  };

  const baseEnv = scrubDiagnosticEnv(process.env);
  if (process.platform !== "win32" && stateDir !== "") {
    let candidate = null;
    try {
      const proxyHost = generateProxyHostname();
      // Only enable the loopback proxy when the two-level random `.localhost` hostname resolves strictly to loopback
      // under both the OS resolver and (whenever Go may use its pure-Go resolver: `GODEBUG=netdns=go` or Linux)
      // local loopback `/etc/resolv.conf` DNS; otherwise fall back cleanly to direct Google HTTPS.
      if (await resolvesStrictlyToLoopback(proxyHost, baseEnv, process.platform)) {
        candidate = await createAgyProxyServer({
          upstreamOrigin: UPSTREAM_ORIGIN,
          stateDir,
          host: proxyHost,
        });
        // Publish both the public leaf certificate and the ephemeral port synchronously before launching `agy`.
        // If either write fails, fall back cleanly to direct Google HTTPS rather than running unauthenticated or
        // leaving the mesh port unadvertised.
        if (writeProxyCertFile(stateDir, candidate.certPem) && writeProxyPortFile(stateDir, candidate.port)) {
          proxy = candidate;
          certPath = join(stateDir, AGY_PROXY_CA_FILE);
        } else {
          cleanupStateFiles();
          await candidate.close();
        }
      }
    } catch {
      cleanupStateFiles();
      if (candidate !== null) await candidate.close().catch(() => {});
      proxy = null;
      certPath = "";
    }
  }

  const childEnv = proxy !== null ? { ...baseEnv, CLOUD_CODE_URL: proxy.baseUrl, AGY_CA_CERT: certPath } : baseEnv;
  const child = spawn(parsed.command, parsed.args, {
    stdio: proxy !== null ? ["pipe", "inherit", "inherit"] : "inherit",
    env: childEnv,
  });

  if (proxy !== null && child.stdin !== null) {
    child.stdin.on("error", () => {});
    process.stdin.on("error", () => {});
    process.stdin.pipe(child.stdin);
  }

  const forward = (sig) => {
    try {
      child.kill(sig);
    } catch {}
  };
  const onTerm = () => forward("SIGTERM");
  const onInt = () => forward("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  const failClosed = () => {
    try {
      child.kill("SIGKILL");
    } catch {}
    cleanupStateFiles();
    // Private key dies with wrapper RAM; even if another local process rebinds the port before the child
    // finishes exiting, `agy` refuses the TLS handshake before sending any token or Authorization header.
    process.exit(1);
  };
  process.on("uncaughtException", failClosed);
  process.on("unhandledRejection", failClosed);

  child.on("error", (err) => {
    process.stderr.write(`agy-upstream-proxy: failed to start ${parsed.command}: ${err.message}\n`);
    cleanupStateFiles();
    const finish = () => process.exit(127);
    if (proxy !== null) void proxy.close().finally(finish);
    else finish();
  });

  child.on("exit", (code, signal) => {
    cleanupStateFiles();
    const finish = () => {
      if (signal) {
        process.off("SIGTERM", onTerm);
        process.off("SIGINT", onInt);
        try {
          process.kill(process.pid, signal);
        } catch {
          process.exit(1);
        }
      } else {
        process.exit(code ?? 0);
      }
    };
    if (proxy !== null) void proxy.close().finally(finish);
    else finish();
  });
}

const isEntrypoint = (() => {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isEntrypoint) {
  void runCli();
}
