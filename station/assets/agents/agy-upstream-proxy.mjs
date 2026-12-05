// Per-process loopback byte-level CONNECT proxy for Antigravity CLI (`agy`) consumer subscriptions.
//
// Bound exclusively to `127.0.0.1:0` on POSIX for the exact lifetime of its child `agy` process:
// - Never terminates TLS, generates certificates, overrides `CLOUD_CODE_URL`, or parses bytes inside a tunnel.
// - Rejects all plain-HTTP requests on the TCP proxy (`405 Method Not Allowed`, CONNECT-only). The station itself
//   serves `/mcp` on its own `0o600` Unix domain socket (`<data>/run/mcp.sock`) and passes `unix://<data>/run/mcp.sock`
//   to `agy` whenever the proxy is enabled, keeping the credential-bearing station MCP bearer token completely off
//   `AGY_LLM_GATEWAY_PROXY_URL` and the TCP proxy port.
// - Generates a fresh 192-bit random `Proxy-Authorization` Basic credential in wrapper RAM and passes it only to the
//   child `agy` process via `AGY_LLM_GATEWAY_PROXY_URL=http://<user>:<pass>@127.0.0.1:<port>` (never argv, never disk,
//   never `HTTPS_PROXY`, so `agy`'s `run_command` and stdio MCP subprocesses stay unaffected).
// - Applies bounded byte-direction stall fast-resets with jitter (`±8%`, Level 0: ~152–178 s, Level 1: ~189–221 s,
//   strictly below `AGY_STALL_MS = 240 s`, Level 2+: passthrough) ONLY to `daily-cloudcode-pa.googleapis.com:443`
//   (verified HTTP/1.1 on `agy 1.5.20` and `1.5.25`), arming the stall timer ONLY while client bytes are outstanding
//   (never on idle keep-alive tunnels) and notifying `<STILLFAIL_AGY_STATE_DIR>/_proxy_reset.json` so the station's ACP
//   stall watchdog re-arms across the bounded backoff ladder.
// - Relays all other authenticated `CONNECT` targets (`oauth2.googleapis.com:443`, `www.googleapis.com:443`,
//   `play.googleapis.com:443`, remote HTTPS MCPs) raw with no stall-kill.
// - Fails open (spawns `agy` directly with original env and no proxy) on Windows, when `STILLFAIL_AGY_STATE_DIR` is
//   missing, when any upstream proxy or `CLOUD_CODE_URL` env var is already configured, when `agy --version` is not in
//   the exact live-verified allowlist (`1.5.20`, `1.5.25`), or if binding loopback fails.
// - Bridges `agy` stdio via pipes when the proxy is active so abrupt wrapper death (`SIGKILL`/OOM) closes `agy`'s
//   stdin/stdout and the runner's output pipes immediately, while draining stdout/stderr completely on normal exit.
import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MONITORED_TARGET = "daily-cloudcode-pa.googleapis.com:443";
export const AGY_PROXY_RESET_FILE = "_proxy_reset.json";
export const AGY_STALL_WATCHDOG_MS = 240_000;
export const AGY_PROXY_WATCHDOG_MARGIN_MS = 15_000;
export const AGY_PROXY_MAX_STALL_MS = AGY_STALL_WATCHDOG_MS - AGY_PROXY_WATCHDOG_MARGIN_MS;
export const AGY_PROXY_JITTER_RATIO = 0.08;
/// Bounded stall thresholds for `daily-cloudcode-pa.googleapis.com:443`:
/// - Level 0: 165 s ± 8% -> [151.8 s, 178.2 s] (>= 150 s floor to avoid cutting healthy long thinking)
/// - Level 1: 205 s ± 8% -> [188.6 s, 221.4 s] (strictly <= 225 s, >= 15 s below `AGY_STALL_MS = 240 s`)
/// - Level 2+: passthrough (`stallMs: null`)
export const AGY_PROXY_LEVELS = Object.freeze([
  Object.freeze({ stallMs: 165_000 }),
  Object.freeze({ stallMs: 205_000 }),
]);
/// Exact live-verified `agy` CLI versions (bit-for-bit identical ClientHello + ALPN `http/1.1` + `unix://` MCP).
export const AGY_PROXY_VERIFIED_VERSIONS = Object.freeze(["1.5.20", "1.5.25"]);
const VERIFIED_VERSION_SET = new Set(AGY_PROXY_VERIFIED_VERSIONS);

const CONNECT_DIAL_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONNECTIONS = 128;
const DEFAULT_MAX_PENDING_CONNECTIONS = 32;
const DEFAULT_MIN_SUCCESS_FLIGHTS = 2;
const DEFAULT_MIN_SUCCESS_CLIENT_BYTES = 128;
const DEFAULT_MIN_SUCCESS_UPSTREAM_BYTES = 1024;
const VERSION_PROBE_TIMEOUT_MS = 2_000;

const WRAPPER_SCRUBBED_DIAG_ENV = new Set([
  "node_debug",
  "node_debug_native",
  "node_trace_events",
  "node_diagnostic_dir",
  "node_options",
]);

const CUSTOM_UPSTREAM_ENV = new Set([
  "cloud_code_url",
  "agy_llm_gateway_proxy_url",
  "https_proxy",
  "http_proxy",
  "all_proxy",
]);

function cryptoRandomUnit() {
  return randomBytes(4).readUInt32BE(0) / 0x1_0000_0000;
}

export function jitterTimeoutMs(baseMs, jitterRatio = AGY_PROXY_JITTER_RATIO, random = cryptoRandomUnit, maxMs = Infinity) {
  if (typeof baseMs !== "number" || !Number.isFinite(baseMs) || baseMs <= 0) return null;
  let value;
  if (typeof jitterRatio !== "number" || !Number.isFinite(jitterRatio) || jitterRatio <= 0) {
    value = Math.round(baseMs);
  } else {
    const clamped = Math.min(0.5, jitterRatio);
    const u = Math.min(1, Math.max(0, Number(random())));
    const factor = 1 + (u * 2 - 1) * clamped;
    value = Math.max(1, Math.round(baseMs * factor));
  }
  if (typeof maxMs === "number" && Number.isFinite(maxMs) && maxMs > 0) {
    value = Math.min(value, Math.floor(maxMs));
  }
  return Math.max(1, value);
}

/// Parses an exact `MAJOR.MINOR.PATCH` release version token from `agy --version` output, strictly rejecting
/// prerelease (`-rc.1`), build metadata (`+...`), or 4-part version tokens.
export function parseAgyVersion(raw) {
  if (typeof raw !== "string") return null;
  const m = /(?:^|\s)v?(\d+\.\d+\.\d+)(?=$|\s)/.exec(raw.trim());
  return m === null ? null : m[1];
}

export function isVerifiedAgyVersion(raw) {
  const version = parseAgyVersion(raw);
  return version !== null && VERIFIED_VERSION_SET.has(version);
}

export function probeAgyVersion(command, env = process.env, timeoutMs = VERSION_PROBE_TIMEOUT_MS) {
  return new Promise((resolveProbe) => {
    try {
      execFile(
        command,
        ["--version"],
        { env, timeout: timeoutMs, maxBuffer: 4096, windowsHide: true },
        (err, stdout, stderr) => {
          if (err !== null) return resolveProbe(false);
          const out = `${stdout ?? ""}\n${stderr ?? ""}`;
          resolveProbe(isVerifiedAgyVersion(out));
        },
      );
    } catch {
      resolveProbe(false);
    }
  });
}

export function hasCustomUpstreamProxyEnv(env) {
  if (!env || typeof env !== "object") return false;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.trim() === "") continue;
    if (CUSTOM_UPSTREAM_ENV.has(k.toLowerCase())) return true;
  }
  return false;
}

export function verifyProxyAuth(header, expected) {
  if (typeof header !== "string" || typeof expected !== "string" || expected === "") return false;
  const gotBuf = Buffer.from(header, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  return gotBuf.length === expBuf.length && timingSafeEqual(gotBuf, expBuf);
}

export function stripIpv6Brackets(host) {
  const s = String(host);
  return s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
}

export function parseConnectTarget(rawTarget) {
  if (typeof rawTarget !== "string" || rawTarget === "" || /[\r\n\0\s/@]/.test(rawTarget)) return null;
  let host = "";
  let portStr = "";
  if (rawTarget.startsWith("[")) {
    const close = rawTarget.indexOf("]");
    if (close <= 1 || rawTarget[close + 1] !== ":") return null;
    host = rawTarget.slice(1, close);
    portStr = rawTarget.slice(close + 2);
  } else {
    const colon = rawTarget.lastIndexOf(":");
    if (colon <= 0 || rawTarget.indexOf(":") !== colon) return null;
    host = rawTarget.slice(0, colon);
    portStr = rawTarget.slice(colon + 1);
  }
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const normHost = host.toLowerCase();
  if (normHost === "") return null;
  const canonical = normHost.includes(":") ? `[${normHost}]:${port}` : `${normHost}:${port}`;
  return { host: normHost, port, canonical };
}

function isLoopbackHost(host) {
  const lower = stripIpv6Brackets(host).toLowerCase();
  return (
    lower === "localhost" ||
    lower === "::1" ||
    lower === "0:0:0:0:0:0:0:1" ||
    lower === "::" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".localhost") ||
    /^::ffff:127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(lower) ||
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(lower)
  );
}

function isSelfLoop(host, port, ownPort) {
  return ownPort > 0 && port === ownPort && isLoopbackHost(host);
}

export class AgyStreamBackoff {
  #levels;
  #jitterRatio;
  #random;
  #maxStallMs;
  #resets = 0;
  #lastResetAt = -Infinity;
  #rearmedLevel = 0;

  constructor(options = {}) {
    this.#levels = options.levels ?? AGY_PROXY_LEVELS;
    this.#jitterRatio = options.jitterRatio ?? AGY_PROXY_JITTER_RATIO;
    this.#random = options.random ?? cryptoRandomUnit;
    this.#maxStallMs = options.maxStallMs ?? AGY_PROXY_MAX_STALL_MS;
  }

  get resets() {
    return this.#resets;
  }

  currentBudget() {
    if (this.#resets >= this.#levels.length) {
      return { level: this.#resets, stallMs: null };
    }
    const base = this.#levels[this.#resets];
    return {
      level: this.#resets,
      stallMs: jitterTimeoutMs(base.stallMs, this.#jitterRatio, this.#random, this.#maxStallMs),
    };
  }

  recordReset(nowMs) {
    this.#resets += 1;
    this.#lastResetAt = nowMs;
    return { level: this.#resets, shouldNotify: this.#resets <= this.#levels.length };
  }

  noteRetryStart() {
    if (this.#resets > 0 && this.#resets <= this.#levels.length && this.#rearmedLevel < this.#resets) {
      this.#rearmedLevel = this.#resets;
      return this.#resets;
    }
    return 0;
  }

  recordSuccess(startedAtMs) {
    if (this.#resets > 0 && startedAtMs > this.#lastResetAt) {
      this.#resets = 0;
      this.#rearmedLevel = 0;
      return true;
    }
    return false;
  }
}

function writePrivateAtomic(dir, filename, content) {
  if (typeof dir !== "string" || dir === "") return false;
  let tmp = "";
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, filename);
    tmp = join(dir, `.${filename}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(tmp, flags, 0o600);
    try {
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
    return true;
  } catch {
    if (tmp !== "") {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
    return false;
  }
}

export function writeProxySignal(stateDir, payload) {
  return writePrivateAtomic(stateDir, AGY_PROXY_RESET_FILE, `${JSON.stringify(payload)}\n`);
}

export function scrubDiagnosticEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (WRAPPER_SCRUBBED_DIAG_ENV.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function sendHttpError(res, status, message) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
  res.end(`${message}\n`);
}

function sendConnectRejection(socket, statusLine, extraHeaders = "") {
  if (socket.destroyed) return;
  try {
    socket.end(`HTTP/1.1 ${statusLine}\r\n${extraHeaders}Connection: close\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

export async function createAgyConnectProxy(options = {}) {
  const monitoredTargets = new Set(
    (options.monitoredTargets ?? [MONITORED_TARGET]).map((t) => String(t).toLowerCase()),
  );
  const stateDir = options.stateDir ?? "";
  const now = options.now ?? (() => Date.now());
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const dialTimeoutMs = options.dialTimeoutMs ?? CONNECT_DIAL_TIMEOUT_MS;
  const headersTimeoutMs = options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxPendingConnections = options.maxPendingConnections ?? DEFAULT_MAX_PENDING_CONNECTIONS;
  // Backoff success requires ALPN-independent post-handshake evidence on a non-errored exchange:
  // at least 2 upstream flights (Flight 1 = TLS handshake, Flight 2+ = post-handshake) AND sufficient
  // client/upstream byte volume to exclude TLS 1.3 `NewSessionTicket` (~200-350 B) or h2 control frames.
  const minSuccessFlights = options.minSuccessFlights ?? DEFAULT_MIN_SUCCESS_FLIGHTS;
  const minSuccessClientBytes = options.minSuccessClientBytes ?? DEFAULT_MIN_SUCCESS_CLIENT_BYTES;
  const minSuccessUpstreamBytes = options.minSuccessUpstreamBytes ?? DEFAULT_MIN_SUCCESS_UPSTREAM_BYTES;
  const lookup = options.lookup;
  const authUser = options.authUser ?? "p";
  const authPass = options.authPass ?? randomBytes(24).toString("hex");
  const expectedAuth = `Basic ${Buffer.from(`${authUser}:${authPass}`).toString("base64")}`;
  const backoff = new AgyStreamBackoff({
    levels: options.levels ?? AGY_PROXY_LEVELS,
    jitterRatio: options.jitterRatio ?? AGY_PROXY_JITTER_RATIO,
    random: options.random ?? cryptoRandomUnit,
    maxStallMs: options.maxStallMs ?? AGY_PROXY_MAX_STALL_MS,
  });
  let signalSeq = 0;
  let port = 0;
  const activeSockets = new Set();
  const pendingSockets = new Map();

  const emitSignal = (event, level) => {
    signalSeq += 1;
    const payload = { seq: signalSeq, event, level, at: now() };
    writeProxySignal(stateDir, payload);
    options.onSignal?.(payload);
  };

  const trackSocket = (sock) => {
    activeSockets.add(sock);
    sock.once("close", () => activeSockets.delete(sock));
  };

  const releasePending = (sock) => {
    const timer = pendingSockets.get(sock);
    if (timer !== undefined) {
      cancel(timer);
      pendingSockets.delete(sock);
    }
  };

  // CONNECT-only TCP proxy: plain HTTP is unconditionally rejected so credential-bearing local HTTP never traverses
  // the TCP proxy port.
  const server = http.createServer((_req, res) => {
    sendHttpError(res, 405, "CONNECT method required");
  });

  server.on("connection", (sock) => {
    trackSocket(sock);
    if (pendingSockets.size >= maxPendingConnections) {
      sock.destroy();
      return;
    }
    const timer = schedule(() => {
      pendingSockets.delete(sock);
      if (!sock.destroyed) sock.destroy();
    }, headersTimeoutMs);
    pendingSockets.set(sock, timer);
    sock.once("close", () => releasePending(sock));
  });

  server.on("connect", (req, clientSocket, head) => {
    trackSocket(clientSocket);
    if (!verifyProxyAuth(req.headers["proxy-authorization"], expectedAuth)) {
      releasePending(clientSocket);
      sendConnectRejection(clientSocket, "407 Proxy Authentication Required", 'Proxy-Authenticate: Basic realm="agy-proxy"\r\n');
      return;
    }

    const parsed = parseConnectTarget(req.url);
    if (parsed === null) {
      releasePending(clientSocket);
      sendConnectRejection(clientSocket, "400 Bad Request");
      return;
    }
    if (isSelfLoop(parsed.host, parsed.port, port)) {
      releasePending(clientSocket);
      sendConnectRejection(clientSocket, "508 Loop Detected");
      return;
    }

    // Auth and request-line checks passed; detach from unauthenticated pending-connection cap/deadline.
    releasePending(clientSocket);

    const monitored = monitoredTargets.has(parsed.canonical);
    let connected = false;
    let closed = false;
    let timedOut = false;
    let upstreamErrored = false;
    let stallTimer = null;

    // Monitored tunnel byte-direction state (zero TLS/HTTP parsing).
    // The stall timer is armed ONLY while client bytes are outstanding (`awaitingResponse === true`) and disarmed
    // immediately upon any upstream->client bytes so idle keep-alive tunnels are never killed as stalls.
    let awaitingResponse = false;
    let responseStarted = false;
    let exchangeStartedAt = 0;
    let exchangeClientBytes = 0;
    let exchangeUpstreamBytes = 0;
    let upstreamFlights = 0;
    let budget = null;

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        cancel(stallTimer);
        stallTimer = null;
      }
    };

    const connectOpts = lookup !== undefined ? { host: parsed.host, port: parsed.port, lookup } : { host: parsed.host, port: parsed.port };
    const upstreamSocket = net.connect(connectOpts);
    trackSocket(upstreamSocket);

    const dialTimer = schedule(() => {
      if (connected || closed) return;
      upstreamErrored = true;
      upstreamSocket.destroy();
      sendConnectRejection(clientSocket, "504 Gateway Timeout");
    }, dialTimeoutMs);

    const clearDialTimer = () => cancel(dialTimer);

    const maybeRecordSuccess = () => {
      if (
        monitored &&
        !timedOut &&
        !upstreamErrored &&
        responseStarted &&
        upstreamFlights >= minSuccessFlights &&
        exchangeClientBytes >= minSuccessClientBytes &&
        exchangeUpstreamBytes >= minSuccessUpstreamBytes
      ) {
        backoff.recordSuccess(exchangeStartedAt);
      }
    };

    const armStallTimer = (ms) => {
      clearStallTimer();
      if (!monitored || closed || timedOut || ms === null || ms <= 0) return;
      stallTimer = schedule(() => {
        if (closed || timedOut) return;
        timedOut = true;
        clearStallTimer();
        const rec = backoff.recordReset(now());
        if (rec.shouldNotify) emitSignal("reset", rec.level);
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      }, ms);
    };

    const onClientBytes = (byteLen) => {
      if (!monitored || closed || timedOut || byteLen <= 0) return;
      const t = now();
      if (!awaitingResponse) {
        maybeRecordSuccess();
        awaitingResponse = true;
        responseStarted = false;
        exchangeStartedAt = t;
        exchangeClientBytes = byteLen;
        exchangeUpstreamBytes = 0;
        const retryLevel = backoff.noteRetryStart();
        if (retryLevel > 0) emitSignal("retry", retryLevel);
        budget = backoff.currentBudget();
      } else {
        exchangeClientBytes += byteLen;
      }
      if (budget !== null && budget.stallMs !== null) {
        armStallTimer(budget.stallMs);
      }
    };

    const onUpstreamBytes = (byteLen) => {
      if (!monitored || closed || timedOut || byteLen <= 0) return;
      // Disarm immediately on any upstream bytes so finished keep-alive tunnels never time out while idle.
      clearStallTimer();
      awaitingResponse = false;
      exchangeUpstreamBytes += byteLen;
      if (!responseStarted) {
        responseStarted = true;
        upstreamFlights += 1;
      }
      maybeRecordSuccess();
    };

    const teardown = () => {
      if (closed) return;
      closed = true;
      clearDialTimer();
      clearStallTimer();
      maybeRecordSuccess();
    };

    upstreamSocket.once("connect", () => {
      clearDialTimer();
      if (closed || clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      // Verify resolved remote address against our own listener port so `/etc/hosts` or DNS aliases cannot self-loop.
      if (isSelfLoop(upstreamSocket.remoteAddress ?? "", upstreamSocket.remotePort ?? parsed.port, port)) {
        upstreamErrored = true;
        upstreamSocket.destroy();
        sendConnectRejection(clientSocket, "508 Loop Detected");
        return;
      }
      connected = true;
      clientSocket.setNoDelay(true);
      upstreamSocket.setNoDelay(true);
      clientSocket.setTimeout(0);
      upstreamSocket.setTimeout(0);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head !== undefined && head.length > 0) {
        onClientBytes(head.length);
        if (!upstreamSocket.write(head)) clientSocket.pause();
      }

      clientSocket.on("data", (chunk) => {
        onClientBytes(chunk.length);
        if (!upstreamSocket.destroyed && !upstreamSocket.write(chunk)) {
          clientSocket.pause();
        }
      });
      upstreamSocket.on("drain", () => {
        if (!clientSocket.destroyed) clientSocket.resume();
      });

      upstreamSocket.on("data", (chunk) => {
        onUpstreamBytes(chunk.length);
        if (!clientSocket.destroyed && !clientSocket.write(chunk)) {
          upstreamSocket.pause();
        }
      });
      clientSocket.on("drain", () => {
        if (!upstreamSocket.destroyed) upstreamSocket.resume();
      });

      clientSocket.on("end", () => {
        if (!upstreamSocket.destroyed) upstreamSocket.end();
      });
      upstreamSocket.on("end", () => {
        if (!clientSocket.destroyed) clientSocket.end();
      });
    });

    upstreamSocket.on("error", () => {
      upstreamErrored = true;
      clearDialTimer();
      clearStallTimer();
      if (!connected) {
        sendConnectRejection(clientSocket, "502 Bad Gateway");
      } else if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });

    clientSocket.on("error", () => {
      clearDialTimer();
      clearStallTimer();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    });

    clientSocket.on("close", () => {
      teardown();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    });

    upstreamSocket.on("close", () => {
      teardown();
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  });

  server.headersTimeout = headersTimeoutMs;
  server.requestTimeout = options.requestTimeoutMs ?? headersTimeoutMs;
  server.maxConnections = maxConnections;

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const proxyUrl = `http://${authUser}:${authPass}@127.0.0.1:${port}`;

  const close = () =>
    new Promise((resolveClose) => {
      for (const timer of pendingSockets.values()) {
        cancel(timer);
      }
      pendingSockets.clear();
      for (const sock of activeSockets) {
        if (!sock.destroyed) sock.destroy();
      }
      activeSockets.clear();
      server.closeAllConnections?.();
      server.close(() => resolveClose());
    });

  return { server, port, authUser, authPass, proxyUrl, backoff, close };
}

export function parseCliArgs(argv) {
  const sep = argv.indexOf("--");
  if (sep < 0 || sep + 1 >= argv.length) return null;
  let verified = false;
  for (let i = 0; i < sep; i += 1) {
    if (argv[i] === "--verified") verified = true;
    else return null;
  }
  return { verified, command: argv[sep + 1], args: argv.slice(sep + 2) };
}

function flushStream(stream) {
  return new Promise((resolveFlush) => {
    if (stream.destroyed || stream.writableEnded) return resolveFlush();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      stream.off("error", finish);
      stream.off("close", finish);
      resolveFlush();
    };
    stream.once("error", finish);
    stream.once("close", finish);
    const wait = () => {
      if (done || stream.destroyed || stream.writableEnded) return finish();
      if (stream.writableNeedDrain || stream.writableLength > 0) {
        stream.once("drain", wait);
        return;
      }
      try {
        stream.write(Buffer.alloc(0), finish);
      } catch {
        finish();
      }
    };
    wait();
  });
}

async function runCli() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed === null) {
    process.stderr.write("usage: agy-upstream-proxy.mjs [--verified] -- <command> [args...]\n");
    process.exit(2);
  }

  const stateDir = process.env.STILLFAIL_AGY_STATE_DIR ?? "";
  const rawEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    rawEnv[k] = v;
  }

  let proxy = null;
  const cleanupResources = async () => {
    if (proxy !== null) {
      const p = proxy;
      proxy = null;
      await p.close().catch(() => {});
    }
  };

  // Fail-open gate: only enable the loopback proxy on POSIX with a state dir, no user-configured proxy/CLOUD_CODE_URL,
  // and a verified `agy` version (`1.5.20` or `1.5.25`; skipped when the caller already verified via `--verified`).
  // Any failure falls back cleanly to spawning `agy` directly with the original env intact.
  const versionOk = parsed.verified || (await probeAgyVersion(parsed.command, rawEnv));
  if (
    process.platform !== "win32" &&
    stateDir !== "" &&
    !hasCustomUpstreamProxyEnv(rawEnv) &&
    versionOk
  ) {
    try {
      proxy = await createAgyConnectProxy({ stateDir });
    } catch {
      proxy = null;
    }
  }

  // Only scrub Node diagnostic env vars when the proxy is actually active.
  const childEnv =
    proxy !== null ? { ...scrubDiagnosticEnv(rawEnv), AGY_LLM_GATEWAY_PROXY_URL: proxy.proxyUrl } : rawEnv;

  // When the proxy is active, bridge stdio via pipes rather than inheriting stdout/stderr directly: if the wrapper
  // dies abruptly (SIGKILL/OOM), the kernel immediately delivers EOF on agy's stdin and closes the runner's output
  // pipes so agy exits and the station's existing restart path recovers the session instead of hanging.
  const child = spawn(parsed.command, parsed.args, {
    stdio: proxy !== null ? ["pipe", "pipe", "pipe"] : "inherit",
    env: childEnv,
  });

  if (proxy !== null) {
    process.stdin.on("error", () => {});
    process.stdout.on("error", () => {});
    process.stderr.on("error", () => {});
    if (child.stdin !== null) {
      child.stdin.on("error", () => {});
      process.stdin.pipe(child.stdin);
    }
    if (child.stdout !== null) {
      child.stdout.on("error", () => {});
      child.stdout.pipe(process.stdout, { end: false });
    }
    if (child.stderr !== null) {
      child.stderr.on("error", () => {});
      child.stderr.pipe(process.stderr, { end: false });
    }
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
    process.exit(1);
  };
  process.on("uncaughtException", failClosed);
  process.on("unhandledRejection", failClosed);

  child.on("error", (err) => {
    process.stderr.write(`agy-upstream-proxy: failed to start ${parsed.command}: ${err.message}\n`);
    void Promise.all([cleanupResources(), flushStream(process.stderr)]).finally(() => process.exit(127));
  });

  // Wait for `"close"` AND drain bridged stdout/stderr buffers before exiting so the tail of a large ACP frame is
  // never truncated on fast exit.
  child.on("close", (code, signal) => {
    void (async () => {
      await Promise.all([
        cleanupResources(),
        flushStream(process.stdout),
        flushStream(process.stderr),
      ]);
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
    })();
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
