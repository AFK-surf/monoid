// Zero-CDP Linux X11 + OS netns backend for pool sign-in browsers (`PoolBrowserLike`).
// Launches Chromium inside an isolated netns (via `pool-netns` helper) with no `--remote-debugging-port`,
// no CDP Fetch interception, and no JS hooks; all outbound traffic goes through `PoolEgressProxy` over AF_UNIX.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, chmod, constants as fsConstants, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { profileFetch, sameIpAddress } from "../ops/agent-env.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { platform } from "../platform/index.ts";
import { HelperView } from "../screens/desktop.ts";
import { LinuxInput } from "../screens/linux-input.ts";
import { linuxScreenBinary, type LinuxNativeStart } from "../screens/linux-native.ts";
import type { Clip, Frame, ScreenInput } from "../screens/source.ts";
import { childPipe } from "../screens/win-desktop.ts";
import { EVDEV } from "../screens/x11-desktop.ts";
import { isPoolIpLiteral, redactPoolProxyUrl } from "../share/pool-login.ts";
import { readAccountPasskeys } from "./account-browsers.ts";
import { ACCOUNT_CHROME_ARGS } from "./chrome.ts";
import { POOL_BROWSER_CLIPBOARD_MOST, type PoolBrowserEnd, type PoolBrowserFit, type PoolBrowserNav, type PoolBrowserTabs, type PoolBrowserViewOptions } from "./pool-browser-wire.ts";
import { type PoolBrowserEvents, type PoolBrowserLike, type PoolBrowserState, type PoolBrowserView, sanitizePoolTitle } from "./pool-browser.ts";
import { PoolEgressProxy } from "./pool-egress-proxy.ts";
import { poolCallbackPort, poolRequestAllowed, poolTabUrl } from "./pool-navigation.ts";
import { HUMAN_COPY_WINDOW_MS } from "./view.ts";

const runExec = promisify(execFile);

export const DEFAULT_POOL_NETNS_HELPER = "/usr/lib/monoid/pool-netns";
export const X11_POOL_DISPLAY_MIN = 100;
export const X11_POOL_DISPLAY_MAX = 199;
export const X11_POOL_PRIMARY_TAB = "x11-primary";
export const X11_POOL_FB_WIDTH = 1280;
export const X11_POOL_FB_HEIGHT = 900;
const X11_POOL_REQUIRED_TOOLS = ["Xvfb", "openbox", "ffmpeg", "xdotool", "xclip"] as const;
const MAX_MJPEG_FRAME = 16 * 1024 * 1024;
const X11_POOL_H264_FPS = 60;
const X11_POOL_H264_INIT_BITRATE = 2_000_000;
const X11_POOL_H264_MIN_BITRATE = 400_000;
const TYPE_DELAY_MS = 20;
const QUALITY_STEPS = [5, 9, 14, 20, 28] as const;
const GRACEFUL_CLOSE_MS = 5_000;
const KILL_WAIT_MS = 2_000;
const POLL_MS = 50;
const XVFB_READY_MS = 5_000;
const CLIPBOARD_SAMPLE_MS = 400;
const EGRESS_PREFLIGHT_TIMEOUT_MS = 10_000;
const DEFAULT_PREFLIGHT_LOOPBACK_URL = "http://127.0.0.1:80/";
const DEFAULT_PREFLIGHT_TRACE_URL = "https://cloudflare.com/cdn-cgi/trace";
const WEBRTC_DISABLE_NON_PROXIED_UDP_ARG = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

const allocatedDisplays = new Set<number>();

export type PoolBrowserBackendMode = "auto" | "x11" | "cdp";

/// Parses `STILLFAIL_POOL_BROWSER_BACKEND` (`x11` | `cdp` | `auto`), defaulting to `auto`.
export function parsePoolBrowserBackend(value: string | undefined): PoolBrowserBackendMode {
  const norm = value?.trim().toLowerCase() ?? "";
  if (norm === "x11") return "x11";
  if (norm === "cdp") return "cdp";
  return "auto";
}

export function resolvePoolNetnsHelper(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.STILLFAIL_POOL_NETNS_HELPER?.trim();
  return raw && raw !== "" ? raw : DEFAULT_POOL_NETNS_HELPER;
}

export type X11PoolProbeDeps = {
  os?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  gid?: number;
  /// Resolved browser binary path (defaults to `platform.browsersSoon(env)[0]` when omitted).
  binary?: string;
  isExecutable?: (path: string) => Promise<boolean>;
  isDirectory?: (path: string) => Promise<boolean>;
  sudoOk?: () => Promise<boolean>;
  findTool?: (name: string) => Promise<string | null>;
  readPasskeys?: (profile: string) => Promise<unknown[] | null>;
};

/// Returns the managed policy directory for supported Chrome/Chromium binaries, or `null` for unsupported browsers.
export function poolBrowserPolicyDir(binary: string | undefined): string | null {
  if (!binary) return null;
  const trimmed = binary.trim();
  if (trimmed === "") return null;
  const base = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1).toLowerCase();
  if (base.startsWith("google-chrome") || base === "chrome") return "/etc/opt/chrome/policies/managed";
  if (base.startsWith("chromium")) return "/etc/chromium/policies/managed";
  return null;
}

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function checkSudoNoPass(): Promise<boolean> {
  try {
    await runExec("sudo", ["-n", "true"], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

/// Decides whether a pool login should use the zero-CDP X11 + netns backend.
/// In `auto` mode requires: Linux, executable `pool-netns` helper + privilege, Xvfb/openbox/ffmpeg/xdotool/xclip,
/// and no non-empty (or unreadable) legacy `stillfail-passkeys.json` in `profile`.
export async function shouldUseX11PoolBrowser(profile: string, deps: X11PoolProbeDeps = {}): Promise<boolean> {
  const env = deps.env ?? process.env;
  const mode = parsePoolBrowserBackend(env.STILLFAIL_POOL_BROWSER_BACKEND);
  if (mode === "cdp") return false;
  if (mode === "x11") return true;

  const os = deps.os ?? platform.os;
  if (os !== "linux") return false;

  const helper = resolvePoolNetnsHelper(env);
  const checkExec = deps.isExecutable ?? fileExecutable;
  if (!(await checkExec(helper))) return false;

  const uid = deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : -1);
  const gid = deps.gid ?? (typeof process.getgid === "function" ? process.getgid() : -1);
  // pool-netns strictly refuses --uid 0 / --gid 0; auto mode requires a non-root station user with sudo -n.
  if (uid <= 0 || gid <= 0) return false;
  const canSudo = deps.sudoOk ?? checkSudoNoPass;
  if (!(await canSudo())) return false;

  const findTool =
    deps.findTool ??
    (async (name: string) => {
      const found = await platform.findCommandSoon(name, env);
      return found?.real ?? null;
    });
  for (const tool of X11_POOL_REQUIRED_TOOLS) {
    if ((await findTool(tool)) === null) return false;
  }

  const resolvedBinary = deps.binary !== undefined ? deps.binary : (await platform.browsersSoon(env))[0];
  if (resolvedBinary !== undefined) {
    const policyDir = poolBrowserPolicyDir(resolvedBinary);
    if (policyDir === null) {
      log.warn("browser", "configured browser is not a supported Chrome/Chromium binary; falling back to CDP pool browser", { binary: resolvedBinary });
      return false;
    }
    const checkDir = deps.isDirectory ?? dirExists;
    if (!(await checkDir(policyDir))) {
      log.warn("browser", "browser managed policy directory is missing; falling back to CDP pool browser", { binary: resolvedBinary, policyDir });
      return false;
    }
  }

  const readKeys = deps.readPasskeys ?? ((p: string) => readAccountPasskeys(p));
  const passkeys = await readKeys(profile);
  if (passkeys === null || passkeys.length > 0) {
    log.warn("browser", "account profile has legacy virtual passkeys; falling back to CDP pool browser", {
      profile,
      unreadable: passkeys === null,
      count: passkeys?.length ?? -1,
    });
    return false;
  }
  return true;
}

/// Builds a standard binary `.Xauthority` (MIT-MAGIC-COOKIE-1) buffer containing both
/// FamilyLocal (hostname) and FamilyWild entries so Xvfb and Xlib accept auth across UTS namespaces.
export function buildXauthBuffer(host: string, displayNum: number, cookie: Buffer): Buffer {
  const numStr = String(displayNum);
  const proto = Buffer.from("MIT-MAGIC-COOKIE-1", "ascii");
  const entry = (family: number, addr: Buffer): Buffer => {
    const num = Buffer.from(numStr, "ascii");
    const out = Buffer.alloc(2 + 2 + addr.length + 2 + num.length + 2 + proto.length + 2 + cookie.length);
    let o = 0;
    out.writeUInt16BE(family, o); o += 2;
    out.writeUInt16BE(addr.length, o); o += 2;
    addr.copy(out, o); o += addr.length;
    out.writeUInt16BE(num.length, o); o += 2;
    num.copy(out, o); o += num.length;
    out.writeUInt16BE(proto.length, o); o += 2;
    proto.copy(out, o); o += proto.length;
    out.writeUInt16BE(cookie.length, o); o += 2;
    cookie.copy(out, o);
    return out;
  };
  return Buffer.concat([entry(256, Buffer.from(host, "utf8")), entry(65535, Buffer.alloc(0))]);
}

/// Computes the Chromium `intl.accept_languages` / `intl.selected_languages` value for a BCP-47 tag.
export function poolAcceptLanguages(lang: string): string {
  const trimmed = lang.trim();
  const base = trimmed.split("-")[0]!.toLowerCase();
  if (base === "en") {
    return trimmed.toLowerCase() === "en" ? "en" : `${trimmed},en`;
  }
  return `${trimmed},${base},en-US,en`;
}

function normalizeLocaleToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_]/g, "");
}

/// Resolves POSIX `LANG`/`LC_ALL` and `LANGUAGE` values from a BCP-47 language tag.
/// When `availableLocales` (from `locale -a`) is supplied and does not include the requested locale,
/// falls back to `en_US.UTF-8` if present, otherwise `C.UTF-8`.
export function resolveX11PoolPosixLocale(
  egressLang: string,
  availableLocales?: readonly string[],
): { posix: string; language: string } {
  const trimmed = egressLang.trim();
  const base = trimmed.split("-")[0]!;
  const posixBase = trimmed.replace(/-/g, "_");
  const candidate = `${posixBase}.UTF-8`;
  const language = trimmed === base ? base : `${posixBase}:${base}`;
  if (availableLocales !== undefined) {
    const has = (loc: string) => {
      const target = normalizeLocaleToken(loc);
      return availableLocales.some((entry) => normalizeLocaleToken(entry) === target);
    };
    if (has(candidate)) return { posix: candidate, language };
    if (has("en_US.UTF-8")) return { posix: "en_US.UTF-8", language };
    return { posix: "C.UTF-8", language };
  }
  return { posix: candidate, language };
}

async function listSystemLocales(env: NodeJS.ProcessEnv): Promise<string[]> {
  try {
    const { stdout } = await runExec("locale", ["-a"], { env, timeout: 2_000 });
    return stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  } catch {
    return [];
  }
}

/// Pre-writes `<profileDir>/Default/Preferences` (`0700` dir, `0600` file), shallow-merging any existing JSON.
/// Always enables third-party cookies for OAuth flows and disables non-proxied WebRTC UDP.
export async function writeX11PoolPreferences(profileDir: string, egressLang?: string): Promise<void> {
  const defaultDir = join(profileDir, "Default");
  const prefsPath = join(defaultDir, "Preferences");
  await mkdir(defaultDir, { recursive: true, mode: 0o700 });
  await chmod(defaultDir, 0o700);
  let root: Record<string, unknown> = {};
  try {
    const raw = await readFile(prefsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      root = { ...(parsed as Record<string, unknown>) };
    }
  } catch {}
  const sub = (key: string): Record<string, unknown> => {
    const cur = root[key];
    return cur !== null && typeof cur === "object" && !Array.isArray(cur) ? { ...(cur as Record<string, unknown>) } : {};
  };
  root.profile = { ...sub("profile"), cookie_controls_mode: 0 };
  root.webrtc = {
    ...sub("webrtc"),
    ip_handling_policy: "disable_non_proxied_udp",
    multiple_routes_enabled: false,
    nonproxied_udp_enabled: false,
  };
  const lang = typeof egressLang === "string" ? egressLang.trim() : "";
  if (lang !== "") {
    const accept = poolAcceptLanguages(lang);
    root.intl = {
      ...sub("intl"),
      accept_languages: accept,
      selected_languages: accept,
    };
  }
  await writeFile(prefsPath, `${JSON.stringify(root)}\n`, { mode: 0o600 });
  await chmod(prefsPath, 0o600);
}

/// Parses the `ip=` line from a Cloudflare `/cdn-cgi/trace` response body.
export function parseCloudflareTraceIp(body: string): string | null {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("ip=")) continue;
    const value = line.slice(3).trim();
    return isPoolIpLiteral(value) ? value : null;
  }
  return null;
}

export type PoolEgressPreflightFetch = (
  url: string,
  opts: { proxyUrl: string; signal: AbortSignal; connectTimeoutMs: number },
) => Promise<Response>;

/// Fail-closed egress proxy preflight before launching Chromium:
/// 1. Loopback target (`http://127.0.0.1:80/`) through the proxy must NOT return 2xx.
/// 2. Upstream trace (`https://cloudflare.com/cdn-cgi/trace`) through the proxy must succeed with a valid `ip=`
///    and match `expectedIp` when provided.
export async function runPoolEgressPreflight(o: {
  proxyUrl: string;
  expectedIp?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: PoolEgressPreflightFetch;
}): Promise<{ ip: string }> {
  const env = o.env ?? process.env;
  if (env.STILLFAIL_POOL_EGRESS_PREFLIGHT_SKIP === "1") {
    return { ip: o.expectedIp?.trim() || "0.0.0.0" };
  }
  const doFetch: PoolEgressPreflightFetch =
    o.fetch ??
    ((url, opts) =>
      profileFetch(url, {
        method: "GET",
        proxyUrl: opts.proxyUrl,
        signal: opts.signal,
        connectTimeoutMs: opts.connectTimeoutMs,
      }));
  const loopbackUrl = env.STILLFAIL_POOL_EGRESS_PREFLIGHT_LOOPBACK_URL?.trim() || DEFAULT_PREFLIGHT_LOOPBACK_URL;
  const traceUrl = env.STILLFAIL_POOL_EGRESS_PREFLIGHT_TRACE_URL?.trim() || DEFAULT_PREFLIGHT_TRACE_URL;
  const safeProxy = redactPoolProxyUrl(o.proxyUrl);

  // Check 1: loopback interception through proxy must fail or return non-2xx.
  const loopAc = new AbortController();
  const stopLoop = wall.after(EGRESS_PREFLIGHT_TIMEOUT_MS, () => loopAc.abort()); // timer: cap loopback egress preflight probe
  let loopbackReachable = false;
  try {
    const res = await doFetch(loopbackUrl, {
      proxyUrl: o.proxyUrl,
      signal: loopAc.signal,
      connectTimeoutMs: EGRESS_PREFLIGHT_TIMEOUT_MS,
    });
    if (res.status >= 200 && res.status < 300) {
      loopbackReachable = true;
    }
    try { await res.body?.cancel(); } catch {}
  } catch {
    // Expected: proxy rejected loopback target.
  } finally {
    stopLoop();
  }
  if (loopbackReachable) {
    log.warn("browser", "egress proxy preflight rejected: loopback target was reachable", { proxy: safeProxy });
    throw new Error("egress proxy preflight failed: loopback target was reachable");
  }

  // Check 2: upstream trace liveness and IP check.
  const traceAc = new AbortController();
  const stopTrace = wall.after(EGRESS_PREFLIGHT_TIMEOUT_MS, () => traceAc.abort()); // timer: cap upstream trace egress preflight probe
  let traceBody = "";
  try {
    const res = await doFetch(traceUrl, {
      proxyUrl: o.proxyUrl,
      signal: traceAc.signal,
      connectTimeoutMs: EGRESS_PREFLIGHT_TIMEOUT_MS,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    traceBody = await res.text();
  } catch {
    log.warn("browser", "egress proxy preflight rejected: upstream trace unreachable", { proxy: safeProxy });
    throw new Error(`egress proxy preflight failed: upstream trace unreachable via ${safeProxy}`);
  } finally {
    stopTrace();
  }

  const ip = parseCloudflareTraceIp(traceBody);
  if (ip === null) {
    log.warn("browser", "egress proxy preflight rejected: empty egress ip", { proxy: safeProxy });
    throw new Error(`egress proxy preflight failed: empty egress ip via ${safeProxy}`);
  }
  const expected = o.expectedIp?.trim() ?? "";
  if (expected !== "" && !sameIpAddress(ip, expected)) {
    log.warn("browser", "egress proxy preflight rejected: egress ip mismatch", { proxy: safeProxy, ip, expected });
    throw new Error(`egress proxy preflight failed: egress ip ${ip} did not match expected ${expected} via ${safeProxy}`);
  }
  return { ip };
}

/// Builds the Chromium arguments for zero-CDP X11 pool sign-in (never includes `--remote-debugging-port`).
/// When `transparentEgress` is true (`pool-netns` transparent veth+SNAT mode), omits `--proxy-server` and
/// `--proxy-bypass-list` so Chromium connects directly inside its isolated netns without proxy flags.
export function x11PoolChromiumArgs(
  profile: string,
  initialUrl: string,
  width = 1280,
  height = 900,
  transparentEgress = false,
  egressLang?: string,
): string[] {
  const lang = typeof egressLang === "string" ? egressLang.trim() : "";
  return [
    `--user-data-dir=${profile}`,
    ...(transparentEgress ? [] : ["--proxy-server=@POOL_PROXY_URL@", "--proxy-bypass-list=<-loopback>"]),
    WEBRTC_DISABLE_NON_PROXIED_UDP_ARG,
    ...(lang !== "" ? [`--lang=${lang}`] : []),
    "--window-position=0,0",
    `--window-size=${width},${height}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    ...ACCOUNT_CHROME_ARGS,
    initialUrl,
  ];
}

/// Builds the full `sudo -n <helper> ... --env DISPLAY=... -- <chromium> ...` argv for launching isolated Chromium.
/// When `egressSourceIp` is set, passes `--egress-source-ip` (and optional `--egress-dns`) to `pool-netns` and
/// launches Chromium without `--proxy-server` (transparent veth+SNAT mode).
export function x11PoolLaunchArgs(o: {
  helper: string;
  uid: number;
  gid: number;
  proxySock: string;
  chromium: string;
  profile: string;
  initialUrl: string;
  display: string;
  xauthority: string;
  home?: string;
  lang?: string;
  egressTimezone?: string;
  egressLang?: string;
  availableLocales?: readonly string[];
  width?: number;
  height?: number;
  egressProxyUrl?: string;
  egressSourceIp?: string;
  egressDns?: string;
  callbackPort?: number;
}): { program: string; args: string[] } {
  const transparentEgress = typeof o.egressSourceIp === "string" && o.egressSourceIp.trim() !== "";
  const egressLang = typeof o.egressLang === "string" ? o.egressLang.trim() : "";
  const egressTimezone = typeof o.egressTimezone === "string" ? o.egressTimezone.trim() : "";
  const args = [
    "-n",
    o.helper,
    "--uid",
    String(o.uid),
    "--gid",
    String(o.gid),
    "--proxy-sock",
    o.proxySock,
  ];
  if (transparentEgress) {
    args.push("--egress-source-ip", o.egressSourceIp!.trim());
    if (typeof o.egressDns === "string" && o.egressDns.trim() !== "") {
      args.push("--egress-dns", o.egressDns.trim());
    }
    if (typeof o.callbackPort === "number" && Number.isInteger(o.callbackPort) && o.callbackPort >= 1024 && o.callbackPort <= 65535) {
      args.push("--callback-port", String(o.callbackPort));
    }
  }
  args.push(
    "--watch-stdin",
    "--env",
    `DISPLAY=${o.display}`,
    "--env",
    `XAUTHORITY=${o.xauthority}`,
  );
  if (o.home) args.push("--env", `HOME=${o.home}`);
  if (egressLang !== "") {
    const resolved = resolveX11PoolPosixLocale(egressLang, o.availableLocales);
    args.push("--env", `LANG=${resolved.posix}`, "--env", `LC_ALL=${resolved.posix}`, "--env", `LANGUAGE=${resolved.language}`);
  } else {
    args.push("--env", `LANG=${o.lang || "en_US.UTF-8"}`);
  }
  if (egressTimezone !== "") {
    args.push("--env", `TZ=${egressTimezone}`);
  }
  args.push("--", o.chromium, ...x11PoolChromiumArgs(o.profile, o.initialUrl, o.width ?? 1280, o.height ?? 900, transparentEgress, egressLang || undefined));
  return { program: "sudo", args };
}

/// Builds the `sudo -n <helper> --no-policy --env ... -- <chromium> --user-data-dir=<profile> <url>` argv
/// to open a new tab in the running isolated Chromium via `<profile>/SingletonSocket` with no network access.
export function x11PoolOpenTabArgs(o: {
  helper: string;
  uid: number;
  gid: number;
  chromium: string;
  profile: string;
  url: string;
  display: string;
  xauthority: string;
  home?: string;
  lang?: string;
  egressTimezone?: string;
  egressLang?: string;
  availableLocales?: readonly string[];
}): { program: string; args: string[] } {
  const egressLang = typeof o.egressLang === "string" ? o.egressLang.trim() : "";
  const egressTimezone = typeof o.egressTimezone === "string" ? o.egressTimezone.trim() : "";
  const args = [
    "-n",
    o.helper,
    "--uid",
    String(o.uid),
    "--gid",
    String(o.gid),
    "--no-policy",
    "--env",
    `DISPLAY=${o.display}`,
    "--env",
    `XAUTHORITY=${o.xauthority}`,
  ];
  if (o.home) args.push("--env", `HOME=${o.home}`);
  if (egressLang !== "") {
    const resolved = resolveX11PoolPosixLocale(egressLang, o.availableLocales);
    args.push("--env", `LANG=${resolved.posix}`, "--env", `LC_ALL=${resolved.posix}`, "--env", `LANGUAGE=${resolved.language}`);
  } else {
    args.push("--env", `LANG=${o.lang || "en_US.UTF-8"}`);
  }
  if (egressTimezone !== "") {
    args.push("--env", `TZ=${egressTimezone}`);
  }
  args.push("--", o.chromium, `--user-data-dir=${o.profile}`, o.url);
  return { program: "sudo", args };
}

/// Fits and even-aligns a target X11 pool output frame size inside `360..1280 x 300..900`
/// while preserving the fixed `1280:900` framebuffer aspect ratio so text/CAPTCHAs never stretch.
export function clampX11PoolSize(width: number, height: number): { width: number; height: number } {
  const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(Number.isFinite(v) ? v : min)));
  const fw = clamp(width, 360, X11_POOL_FB_WIDTH);
  const fh = clamp(height, 300, X11_POOL_FB_HEIGHT);
  const s = Math.min(fw / X11_POOL_FB_WIDTH, fh / X11_POOL_FB_HEIGHT);
  return {
    width: Math.max(2, Math.floor((X11_POOL_FB_WIDTH * s) / 2) * 2),
    height: Math.max(2, Math.floor((X11_POOL_FB_HEIGHT * s) / 2) * 2),
  };
}

function keycodeOf(code: string): string | null {
  const evdev = EVDEV[code];
  return evdev === undefined ? null : String(evdev + 8);
}

const MODS = [
  { bit: 1, keys: [keycodeOf("AltLeft")!, keycodeOf("AltRight")!] },
  { bit: 2, keys: [keycodeOf("ControlLeft")!, keycodeOf("ControlRight")!] },
  { bit: 4, keys: [keycodeOf("MetaLeft")!, keycodeOf("MetaRight")!] },
  { bit: 8, keys: [keycodeOf("ShiftLeft")!, keycodeOf("ShiftRight")!] },
];
const BUTTONS = [{ bit: 1, button: 1 }, { bit: 2, button: 3 }, { bit: 4, button: 2 }];

async function stopChild(child: ChildProcess | null, gracefulMs: number, closeStdinFirst = false): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (pid === undefined || pid <= 0) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  if (closeStdinFirst && child.stdin && !child.stdin.destroyed) {
    // Signal `pool-netns --watch-stdin` via stdin EOF so root helper gracefully SIGTERMs Chromium (5s) then SIGKILLs.
    try { child.stdin.end(); } catch {}
    await Promise.race([
      exited,
      wall.sleep(gracefulMs + 1_000), // timer: waiting for pool-netns --watch-stdin graceful Chromium shutdown
    ]);
    if (child.exitCode !== null || child.signalCode !== null) return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  await Promise.race([
    exited,
    wall.sleep(gracefulMs), // timer: waiting for graceful child exit
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {}
    await Promise.race([
      exited,
      wall.sleep(KILL_WAIT_MS), // timer: waiting for OS reaping after SIGKILL
    ]);
  }
}

/// Builds the child environment for `stillfail-screen-linux view` against an isolated pool Xvfb.
/// Explicitly deletes `XDG_SESSION_TYPE` and `WAYLAND_DISPLAY` because `view.rs` probes Wayland first.
export function x11PoolScreenLinuxEnv(
  baseEnv: NodeJS.ProcessEnv,
  display: string,
  xauthority: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, DISPLAY: display, XAUTHORITY: xauthority };
  delete env.XDG_SESSION_TYPE;
  delete env.WAYLAND_DISPLAY;
  return env;
}

/// Validates a CSS cursor shape for the pool browser wire (non-custom, 1..24 lowercase ASCII/hyphen).
export function sanitizePoolCursorShape(shape: string | null | undefined): string {
  if (typeof shape === "string" && /^[a-z-]{1,24}$/.test(shape)) return shape;
  return "default";
}

export type X11PoolViewOptions = {
  env: NodeJS.ProcessEnv;
  display: string;
  xauthority?: string;
  screen: { width: number; height: number };
  outSize: { width: number; height: number };
  now: () => number;
  used: () => void;
  onClose: () => void;
  /// Override `stillfail-screen-linux` binary path (`null` forces `ffmpeg` + `xdotool` fallback).
  screenLinuxBinary?: string | null;
  /// Override spawning `stillfail-screen-linux` (used by deterministic unit tests).
  startScreenLinux?: LinuxNativeStart;
  /// Override spawning `ffmpeg` fallback capture (used by deterministic unit tests).
  spawnFfmpeg?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /// Override spawning `xclip` clipboard write (used by deterministic unit tests).
  spawnXclip?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /// Negotiated H.264 mode (defaults to JPEG for backward compatibility).
  h264?: boolean;
};

type QueuedX11Action =
  | { t: "input"; event: ScreenInput; resolve: () => void }
  | { t: "paste"; text: string; resolve: () => void; reject: (err: Error) => void };

export class X11PoolView implements PoolBrowserView {
  readonly #env: NodeJS.ProcessEnv;
  readonly #display: string;
  readonly #xauthority: string;
  readonly #now: () => number;
  readonly #used: () => void;
  readonly #onClose: () => void;
  readonly #startScreenLinux: LinuxNativeStart;
  readonly #spawnFfmpegProc: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  readonly #spawnXclipProc: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  readonly #wantH264: boolean;
  #screen: { width: number; height: number };
  #outSize: { width: number; height: number };
  #qualityIdx = 0;
  #bitrate = X11_POOL_H264_INIT_BITRATE;
  #native: HelperView | null = null;
  #nativePending: HelperView | null = null;
  #nativeReady: Promise<HelperView | null> | null = null;
  #nativeCursorOff: (() => void) | null = null;
  #cursorShape: string | null = null;
  #cursorListener: ((shape: string) => void) | null = null;
  #child: ChildProcess | null = null;
  #carry: Buffer = Buffer.alloc(0);
  #latest: { data: Buffer; ts: number } | null = null;
  #waiting: ((frame: Frame | null) => void)[] = [];
  #needConfig = true;
  #lastTs = 0;
  #ended = false;
  readonly #pendingActions: QueuedX11Action[] = [];
  #drainingActions = false;
  #actionTail: Promise<void> = Promise.resolve();
  readonly #heldKeys = new Set<string>();
  readonly #heldButtons = new Set<number>();
  #wheel = { x: 0, y: 0 };
  #lastHumanAt = 0;
  #lastClip = "";
  #pasteGen = 0;
  #activeXclip: ChildProcess | null = null;
  #clipListener: ((clip: Clip) => void) | null = null;
  #clipTimer: (() => void) | null = null;

  constructor(opts: X11PoolViewOptions) {
    this.#env = opts.env;
    this.#display = opts.display;
    this.#xauthority = opts.xauthority ?? opts.env.XAUTHORITY ?? "";
    this.#screen = { ...opts.screen };
    this.#outSize = { ...opts.outSize };
    this.#now = opts.now;
    this.#used = opts.used;
    this.#onClose = opts.onClose;
    this.#startScreenLinux =
      opts.startScreenLinux ?? ((binary, args, env) => spawn(binary, args, { env, stdio: ["pipe", "pipe", "ignore"] }));
    this.#spawnFfmpegProc =
      opts.spawnFfmpeg ?? ((args, env) => spawn("ffmpeg", args, { env, stdio: ["pipe", "pipe", "pipe"] }));
    this.#spawnXclipProc =
      opts.spawnXclip ?? ((args, env) => spawn("xclip", args, { env, stdio: ["pipe", "ignore", "ignore"] }));
    this.#wantH264 = opts.h264 === true;
    const binary = opts.screenLinuxBinary !== undefined ? opts.screenLinuxBinary : linuxScreenBinary(opts.env);
    if (binary !== null) {
      this.#nativeReady = this.#startNative(binary);
    } else {
      this.#spawnFfmpeg();
    }
  }

  #fallbackFromNative(reason: string): void {
    if (this.#ended || this.#child !== null) return;
    const oldNative = this.#native;
    const oldPending = this.#nativePending;
    this.#native = null;
    this.#nativePending = null;
    this.#nativeReady = null;
    this.#nativeCursorOff?.();
    this.#nativeCursorOff = null;
    if (oldPending !== null && oldPending !== oldNative) {
      oldPending.close();
    }
    if (oldNative !== null) {
      oldNative.close();
    }
    log.warn("browser", "stillfail-screen-linux failed for pool X11 view; falling back to ffmpeg+xdotool", { reason });
    this.#spawnFfmpeg();
  }

  async #startNative(binary: string): Promise<HelperView | null> {
    const env = x11PoolScreenLinuxEnv(this.#env, this.#display, this.#xauthority);
    const askedW = this.#outSize.width;
    const askedH = this.#outSize.height;
    let helper: HelperView | null = null;
    try {
      const child = this.#startScreenLinux(binary, ["view"], env);
      child.stdin?.on("error", (err: Error) => {
        this.#fallbackFromNative(`stdin error: ${err.message}`);
      });
      const codec = this.#wantH264 ? "h264" : "jpeg";
      const view = new HelperView(
        codec,
        childPipe(child),
        () => {
          if (!this.#ended && (this.#native === view || this.#nativePending === view)) {
            this.#fallbackFromNative("stillfail-screen-linux exited unexpectedly");
          }
        },
        new LinuxInput(),
        "X11 (MIT-SHM+XDamage)",
        false,
        false,
      );
      helper = view;
      this.#nativePending = view;
      this.#nativeCursorOff = view.watchCursor((cursor) => {
        const shape = sanitizePoolCursorShape(cursor.shape);
        if (shape === this.#cursorShape) return;
        this.#cursorShape = shape;
        this.#cursorListener?.(shape);
      });
      const startReq = this.#wantH264
        ? { codec: "h264", maxWidth: askedW, maxHeight: askedH, fps: X11_POOL_H264_FPS, bitrate: this.#bitrate }
        : { codec: "jpeg", maxWidth: askedW, maxHeight: askedH, fps: 15 };
      child.stdin?.write(`${JSON.stringify(startReq)}\n`);
      await view.ready;
      if (this.#ended || this.#child !== null) {
        this.#nativeCursorOff?.();
        this.#nativeCursorOff = null;
        view.close();
        return null;
      }
      this.#native = view;
      if (this.#outSize.width !== askedW || this.#outSize.height !== askedH) {
        view.bounds(this.#outSize.width, this.#outSize.height);
      }
      if (this.#wantH264 && this.#bitrate !== X11_POOL_H264_INIT_BITRATE) {
        view.rate(this.#bitrate);
        view.keyframe();
      }
      return view;
    } catch (err) {
      if (!this.#ended) {
        this.#fallbackFromNative((err as Error).message);
      } else {
        this.#nativeCursorOff?.();
        this.#nativeCursorOff = null;
        helper?.close();
      }
      return null;
    } finally {
      if (this.#nativePending === helper) this.#nativePending = null;
      this.#nativeReady = null;
    }
  }

  #spawnFfmpeg(): void {
    const prev = this.#child;
    this.#child = null;
    if (prev) {
      prev.removeAllListeners();
      try { prev.kill("SIGTERM"); } catch {}
    }
    this.#carry = Buffer.alloc(0);
    this.#needConfig = true;
    const q = QUALITY_STEPS[this.#qualityIdx] ?? 28;
    const args = [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "x11grab",
      "-draw_mouse",
      "0",
      "-framerate",
      "15",
      "-video_size",
      `${this.#screen.width}x${this.#screen.height}`,
      "-i",
      this.#display,
      "-vf",
      `scale=${this.#outSize.width}:${this.#outSize.height}:flags=fast_bilinear`,
      "-c:v",
      "mjpeg",
      "-q:v",
      String(q),
      "-threads",
      "1",
      "-f",
      "image2pipe",
      "pipe:1",
    ];
    const child = this.#spawnFfmpegProc(args, this.#env);
    this.#child = child;
    child.stdin?.end();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.#child === child) this.#readJpeg(chunk);
    });
    child.on("error", () => {
      if (this.#child === child) this.close();
    });
    child.on("close", () => {
      if (this.#child === child) this.close();
    });
  }

  #readJpeg(chunk: Buffer): void {
    if (this.#ended) return;
    this.#carry = this.#carry.length === 0 ? chunk : Buffer.concat([this.#carry, chunk]);
    while (this.#carry.length > 0) {
      const start = this.#carry.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) {
        this.#carry = this.#carry.subarray(Math.max(0, this.#carry.length - 1));
        return;
      }
      if (start > 0) this.#carry = this.#carry.subarray(start);
      const end = this.#carry.indexOf(Buffer.from([0xff, 0xd9]), 2);
      if (end < 0) {
        if (this.#carry.length > MAX_MJPEG_FRAME) this.#carry = Buffer.alloc(0);
        return;
      }
      const data = this.#carry.subarray(0, end + 2);
      this.#carry = this.#carry.subarray(end + 2);
      const ts = Math.max(this.#lastTs + 1, Number(process.hrtime.bigint() / 1000n));
      this.#lastTs = ts;
      const waiter = this.#waiting.shift();
      if (waiter) waiter(this.#makeFrame(data, ts));
      else this.#latest = { data, ts };
    }
  }

  #makeFrame(data: Buffer, ts: number): Frame {
    const config = this.#needConfig ? { config: { codec: "jpeg" as const, width: this.#outSize.width, height: this.#outSize.height } } : {};
    this.#needConfig = false;
    return { ...config, key: true, ts, data };
  }

  #nextFfmpeg(): Promise<Frame | null> {
    if (this.#ended) return Promise.resolve(null);
    if (this.#latest) {
      const { data, ts } = this.#latest;
      this.#latest = null;
      return Promise.resolve(this.#makeFrame(data, ts));
    }
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  async next(): Promise<Frame | null> {
    if (this.#ended) return null;
    if (this.#native !== null) {
      const frame = await this.#native.next();
      if (frame !== null) return frame;
      if (!this.#ended && this.#child !== null) return this.#nextFfmpeg();
      return null;
    }
    if (this.#nativeReady !== null) {
      const helper = await this.#nativeReady;
      if (this.#ended) return null;
      if (helper !== null) {
        const frame = await helper.next();
        if (frame !== null) return frame;
        if (!this.#ended && this.#child !== null) return this.#nextFfmpeg();
        return null;
      }
      return this.#nextFfmpeg();
    }
    return this.#nextFfmpeg();
  }

  reduceFrameSize(): void {
    if (this.#ended) return;
    if (this.#wantH264 && this.#native !== null) {
      this.#bitrate = Math.max(X11_POOL_H264_MIN_BITRATE, Math.round(this.#bitrate * 0.7));
      this.#native.rate(this.#bitrate);
      this.#native.keyframe();
      return;
    }
    if (this.#wantH264 && this.#nativeReady !== null) {
      this.#bitrate = Math.max(X11_POOL_H264_MIN_BITRATE, Math.round(this.#bitrate * 0.7));
      return;
    }
    if (this.#native !== null) {
      this.#outSize = clampX11PoolSize(Math.floor((this.#outSize.width * 4) / 5), Math.floor((this.#outSize.height * 4) / 5));
      this.#native.bounds(this.#outSize.width, this.#outSize.height);
      return;
    }
    if (this.#nativeReady !== null) {
      // Native startup is still awaiting `view.ready`: shrink `#outSize` only so `#startNative` applies
      // `view.bounds(...)` once ready without spawning a concurrent `ffmpeg` capture process.
      this.#outSize = clampX11PoolSize(Math.floor((this.#outSize.width * 4) / 5), Math.floor((this.#outSize.height * 4) / 5));
      return;
    }
    if (this.#qualityIdx + 1 < QUALITY_STEPS.length) {
      this.#qualityIdx++;
    } else {
      this.#outSize = clampX11PoolSize(Math.floor((this.#outSize.width * 4) / 5), Math.floor((this.#outSize.height * 4) / 5));
    }
    this.#spawnFfmpeg();
  }

  requestKeyframe(): void {
    if (this.#ended) return;
    this.#native?.keyframe();
  }

  watchClipboard(cb: (clip: Clip) => void): () => void {
    if (this.#ended) return () => {};
    this.#clipListener = cb;
    return () => {
      if (this.#clipListener === cb) this.#clipListener = null;
      this.#clipTimer?.();
      this.#clipTimer = null;
    };
  }

  watchCursor(cb: (shape: string) => void): () => void {
    if (this.#ended) return () => {};
    this.#cursorListener = cb;
    if (this.#cursorShape !== null) cb(this.#cursorShape);
    return () => {
      if (this.#cursorListener === cb) this.#cursorListener = null;
    };
  }

  #noteHumanGesture(): void {
    this.#lastHumanAt = this.#now();
    this.#used();
    this.#scheduleClipboardSample();
  }

  #scheduleClipboardSample(): void {
    if (this.#ended || !this.#clipListener) return;
    this.#clipTimer?.();
    this.#clipTimer = wall.after(CLIPBOARD_SAMPLE_MS, () => {
      this.#clipTimer = null;
      void this.#sampleClipboard();
    }); // timer: sample X11 clipboard shortly after human copy gesture
  }

  async #sampleClipboard(): Promise<void> {
    if (this.#ended || !this.#clipListener) return;
    const now = this.#now();
    if (this.#lastHumanAt <= 0 || now - this.#lastHumanAt > HUMAN_COPY_WINDOW_MS) return;
    try {
      const { stdout } = await runExec("xclip", ["-selection", "clipboard", "-o"], {
        env: this.#env,
        timeout: 1_500,
        maxBuffer: POOL_BROWSER_CLIPBOARD_MOST + 1024,
      });
      if (this.#ended || !this.#clipListener) return;
      if (stdout !== "" && stdout !== this.#lastClip && Buffer.byteLength(stdout, "utf8") <= POOL_BROWSER_CLIPBOARD_MOST) {
        this.#lastClip = stdout;
        this.#clipListener({ type: "text", text: stdout });
      }
    } catch {}
  }

  async #xdotool(args: string[], timeout = 3_000): Promise<void> {
    await runExec("xdotool", args, { env: this.#env, timeout });
  }

  async #xdotoolInput(event: ScreenInput): Promise<void> {
    const pt = (x: number, y: number) => [
      String(Math.max(0, Math.min(this.#screen.width - 1, Math.round(x * (this.#screen.width - 1))))),
      String(Math.max(0, Math.min(this.#screen.height - 1, Math.round(y * (this.#screen.height - 1))))),
    ];
    if (event.t === "pointer") {
      await this.#xdotool(["mousemove", ...pt(event.x, event.y)]);
      for (const { bit, button } of BUTTONS) {
        const down = (event.buttons & bit) !== 0;
        const was = this.#heldButtons.has(button);
        if (down === was) continue;
        await this.#xdotool([down ? "mousedown" : "mouseup", String(button)]);
        if (down) this.#heldButtons.add(button);
        else this.#heldButtons.delete(button);
      }
    } else if (event.t === "wheel") {
      if (event.x >= 0) await this.#xdotool(["mousemove", ...pt(event.x, event.y)]);
      this.#wheel.x += event.dx / 100;
      this.#wheel.y += event.dy / 100;
      for (const axis of ["x", "y"] as const) {
        const whole = Math.trunc(this.#wheel[axis]);
        if (!whole) continue;
        const count = Math.min(20, Math.abs(whole));
        this.#wheel[axis] -= Math.sign(whole) * count;
        const button = axis === "y" ? (whole > 0 ? 5 : 4) : whole > 0 ? 7 : 6;
        await this.#xdotool(["click", "--repeat", String(count), "--delay", "0", String(button)]);
      }
    } else if (event.t === "key") {
      const key = keycodeOf(event.code);
      if (!key) {
        if (event.kind === "down" && Array.from(event.key).length === 1 && (event.mods & 6) === 0) {
          await this.#xdotool(["type", "--delay", String(TYPE_DELAY_MS), "--", event.key], 5_000);
        }
        return;
      }
      if (event.kind === "up") {
        await this.#xdotool(["keyup", key]);
        this.#heldKeys.delete(key);
        return;
      }
      const temp = MODS.filter((m) => (event.mods & m.bit) !== 0 && !m.keys.includes(key) && !m.keys.some((k) => this.#heldKeys.has(k))).map((m) => m.keys[0]!);
      for (const mod of temp) {
        await this.#xdotool(["keydown", mod]);
        this.#heldKeys.add(mod);
      }
      await this.#xdotool(["keydown", key]);
      this.#heldKeys.add(key);
      for (const mod of temp.reverse()) {
        await this.#xdotool(["keyup", mod]);
        this.#heldKeys.delete(mod);
      }
    } else if (event.t === "text" && event.text !== "") {
      await this.#xdotool(["type", "--delay", String(TYPE_DELAY_MS), "--", event.text], 5_000 + Array.from(event.text).length * TYPE_DELAY_MS * 3);
    }
  }

  #kickActions(): void {
    if (this.#drainingActions) return;
    this.#drainingActions = true;
    const run = (async () => {
      try {
        if (this.#nativeReady !== null && this.#native === null) {
          await this.#nativeReady;
        }
        while (!this.#ended && this.#pendingActions.length > 0) {
          const item = this.#pendingActions.shift()!;
          if (item.t === "input") {
            try {
              if (this.#native !== null) await this.#native.input(item.event);
              else await this.#xdotoolInput(item.event);
            } catch {}
            item.resolve();
          } else {
            const myPasteGen = this.#pasteGen;
            try {
              await new Promise<void>((resolve, reject) => {
                if (this.#ended || myPasteGen !== this.#pasteGen) {
                  resolve();
                  return;
                }
                const child = this.#spawnXclipProc(["-selection", "clipboard", "-i"], this.#env);
                this.#activeXclip = child;
                let settled = false;
                const stop = wall.after(3_000, () => {
                  try { child.kill("SIGKILL"); } catch {}
                  finish(new Error("xclip timed out"));
                }); // timer: cap xclip clipboard write
                const finish = (err?: Error) => {
                  if (settled) return;
                  settled = true;
                  stop();
                  if (this.#activeXclip === child) this.#activeXclip = null;
                  if (!err || this.#ended || myPasteGen !== this.#pasteGen) resolve();
                  else reject(err);
                };
                child.stdin?.on("error", (err: Error) => {
                  try { child.kill("SIGKILL"); } catch {}
                  finish(err);
                });
                child.once("error", (err: Error) => finish(err));
                child.once("exit", (code) => {
                  finish(code === 0 ? undefined : new Error(`xclip exited with ${code}`));
                });
                child.stdin?.end(item.text, "utf8");
              });
              if (this.#ended || myPasteGen !== this.#pasteGen) {
                item.resolve();
                continue;
              }
              this.#lastClip = item.text;
              if (this.#native !== null) {
                await this.#native.input({ t: "key", kind: "down", key: "v", code: "KeyV", mods: 2 });
                await this.#native.input({ t: "key", kind: "up", key: "v", code: "KeyV", mods: 2 });
              } else {
                await this.#xdotool(["key", "--clearmodifiers", "ctrl+v"]);
              }
              item.resolve();
            } catch (err) {
              if (this.#ended || myPasteGen !== this.#pasteGen) item.resolve();
              else item.reject(err as Error);
            }
          }
        }
      } finally {
        this.#drainingActions = false;
        if (!this.#ended && this.#pendingActions.length > 0) this.#kickActions();
      }
    })();
    this.#actionTail = run.catch(() => {});
  }

  input(event: ScreenInput): Promise<void> {
    if (this.#ended) return Promise.resolve();
    if (
      (event.t === "pointer" && (event.kind === "down" || event.kind === "up")) ||
      (event.t === "key" && event.kind === "down") ||
      (event.t === "text" && event.text !== "")
    ) {
      this.#noteHumanGesture();
    } else {
      this.#used();
    }
    if (this.#native !== null && !this.#drainingActions && this.#pendingActions.length === 0) {
      return this.#native.input(event);
    }
    return new Promise<void>((resolve) => {
      const isAbsMove = event.t === "pointer" && event.kind === "move" && !event.relative;
      const tail = this.#pendingActions.at(-1);
      if (isAbsMove && tail?.t === "input" && tail.event.t === "pointer" && tail.event.kind === "move" && !tail.event.relative) {
        const prevResolve = tail.resolve;
        tail.event = event;
        tail.resolve = () => {
          prevResolve();
          resolve();
        };
      } else {
        this.#pendingActions.push({ t: "input", event, resolve });
      }
      this.#kickActions();
    });
  }

  paste(text: string): Promise<void> {
    if (this.#ended || text === "") return Promise.resolve();
    this.#noteHumanGesture();
    return new Promise<void>((resolve, reject) => {
      this.#pendingActions.push({ t: "paste", text, resolve, reject });
      this.#kickActions();
    });
  }

  cancelPaste(): void {
    this.#pasteGen++;
    const active = this.#activeXclip;
    this.#activeXclip = null;
    if (active) {
      try { active.kill("SIGKILL"); } catch {}
    }
    for (let i = this.#pendingActions.length - 1; i >= 0; i--) {
      const item = this.#pendingActions[i]!;
      if (item.t === "paste") {
        this.#pendingActions.splice(i, 1);
        item.resolve();
      }
    }
  }

  cursorShape(): Promise<string | null> {
    return Promise.resolve(this.#cursorShape);
  }

  close(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.cancelPaste();
    this.#clipTimer?.();
    this.#clipTimer = null;
    this.#clipListener = null;
    this.#cursorListener = null;
    this.#nativeCursorOff?.();
    this.#nativeCursorOff = null;
    for (const item of this.#pendingActions.splice(0)) {
      if (item.t === "input") item.resolve();
      else item.resolve();
    }
    const pending = this.#nativePending;
    this.#nativePending = null;
    const native = this.#native;
    this.#native = null;
    if (pending !== null && pending !== native) {
      pending.close();
    }
    if (native !== null) {
      native.close();
    }
    const child = this.#child;
    this.#child = null;
    if (child) {
      child.removeAllListeners();
      try { child.kill("SIGTERM"); } catch {}
    }
    this.#latest = null;
    for (const waiter of this.#waiting.splice(0)) waiter(null);
    if (native === null && pending === null) {
      void this.#actionTail.then(async () => {
        for (const key of this.#heldKeys) await this.#xdotool(["keyup", key], 1_000).catch(() => {});
        for (const button of this.#heldButtons) await this.#xdotool(["mouseup", String(button)], 1_000).catch(() => {});
        this.#heldKeys.clear();
        this.#heldButtons.clear();
      });
    }
    this.#onClose();
  }
}

export type X11PoolBrowserOptions = {
  runDir: string;
  profile: string;
  chromium: string;
  helper?: string;
  env?: NodeJS.ProcessEnv;
  egressProxyUrl?: string;
  egressSourceIp?: string;
  egressDns?: string;
  egressTimezone?: string;
  egressLang?: string;
  egressExpectedIp?: string;
  preflightFetch?: PoolEgressPreflightFetch;
  noteRequest: (url: string) => void;
  noteNavigation?: (url: string) => void;
  now: () => number;
  used: () => void;
  dispose?: () => void;
};

export class X11PoolBrowser implements PoolBrowserLike {
  readonly #o: X11PoolBrowserOptions;
  readonly #listeners = new Set<PoolBrowserEvents>();
  readonly #views = new Set<X11PoolView>();
  #displayNum: number | null = null;
  #display = "";
  #xauthPath = "";
  #egressSock = "";
  #profileDir = "";
  #availableLocales: string[] | undefined = undefined;
  #childEnv: NodeJS.ProcessEnv = {};
  #xvfb: ChildProcess | null = null;
  #openbox: ChildProcess | null = null;
  #chromium: ChildProcess | null = null;
  #proxy: PoolEgressProxy | null = null;
  #size = { width: 1280, height: 900 };
  #title = "";
  #started = false;
  #end: PoolBrowserEnd | null = null;
  #stopping: Promise<void> | null = null;

  constructor(options: X11PoolBrowserOptions) {
    this.#o = options;
  }

  get open(): boolean {
    return this.#end === null && this.#started;
  }

  async start(url: string): Promise<string> {
    const callbackPort = poolCallbackPort(url);
    if (!poolRequestAllowed(url, callbackPort)) {
      throw new Error("the sign-in did not give an allowed browser URL");
    }
    const baseEnv = this.#o.env ?? process.env;
    const helper = this.#o.helper ?? resolvePoolNetnsHelper(baseEnv);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const gid = typeof process.getgid === "function" ? process.getgid() : 0;

    const useUpstreamProxy = typeof this.#o.egressProxyUrl === "string" && this.#o.egressProxyUrl !== "";
    if (useUpstreamProxy) {
      await runPoolEgressPreflight({
        proxyUrl: this.#o.egressProxyUrl!,
        ...(this.#o.egressExpectedIp !== undefined ? { expectedIp: this.#o.egressExpectedIp } : {}),
        env: baseEnv,
        ...(this.#o.preflightFetch !== undefined ? { fetch: this.#o.preflightFetch } : {}),
      });
    }

    await mkdir(this.#o.runDir, { recursive: true, mode: 0o700 });
    this.#egressSock = join(this.#o.runDir, "egress.sock");
    this.#xauthPath = join(this.#o.runDir, "xauth");
    // Ephemeral profile inside runDir so it is always destroyed on browser exit (no residual cookies/history).
    this.#profileDir = join(this.#o.runDir, "profile");
    await mkdir(this.#profileDir, { recursive: true, mode: 0o700 });
    await chmod(this.#profileDir, 0o700);
    await writeX11PoolPreferences(this.#profileDir, this.#o.egressLang);

    try {
      const displayNum = await this.#startXvfb(baseEnv);
      this.#displayNum = displayNum;
      this.#display = `:${displayNum}`;
      this.#childEnv = { ...baseEnv, DISPLAY: this.#display, XAUTHORITY: this.#xauthPath };

      this.#openbox = spawn("openbox", [], { env: this.#childEnv, stdio: "ignore" });
      this.#openbox.on("error", () => {});

      this.#proxy = new PoolEgressProxy({
        socketPath: this.#egressSock,
        callbackPort,
        noteRequest: (asked) => this.#o.noteRequest(asked),
        ...(this.#o.egressProxyUrl !== undefined ? { upstreamProxyUrl: this.#o.egressProxyUrl } : {}),
      });
      await this.#proxy.listen();

      if (typeof this.#o.egressLang === "string" && this.#o.egressLang.trim() !== "") {
        this.#availableLocales = await listSystemLocales(baseEnv);
      }
      const launch = x11PoolLaunchArgs({
        helper,
        uid,
        gid,
        proxySock: this.#egressSock,
        chromium: this.#o.chromium,
        profile: this.#profileDir,
        initialUrl: url,
        display: this.#display,
        xauthority: this.#xauthPath,
        home: baseEnv.HOME,
        lang: baseEnv.LANG,
        ...(this.#o.egressTimezone !== undefined ? { egressTimezone: this.#o.egressTimezone } : {}),
        ...(this.#o.egressLang !== undefined ? { egressLang: this.#o.egressLang } : {}),
        ...(this.#availableLocales !== undefined ? { availableLocales: this.#availableLocales } : {}),
        width: this.#size.width,
        height: this.#size.height,
        ...(!useUpstreamProxy && this.#o.egressSourceIp !== undefined ? { egressSourceIp: this.#o.egressSourceIp } : {}),
        ...(!useUpstreamProxy && this.#o.egressDns !== undefined ? { egressDns: this.#o.egressDns } : {}),
        ...(callbackPort != null ? { callbackPort } : {}),
      });
      // Keep stdin pipe open so `pool-netns --watch-stdin` tears down isolated Chromium cleanly on EOF;
      // capture up to 2 KiB of trailing stderr asynchronously for abnormal exit diagnostics.
      const chromium = spawn(launch.program, launch.args, { env: this.#childEnv, stdio: ["pipe", "ignore", "pipe"] });
      chromium.stdin?.on("error", () => {});
      let stderrTail = "";
      chromium.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
      });
      this.#chromium = chromium;
      chromium.once("error", (err) => {
        log.warn("browser", "isolated pool Chromium spawn error", { error: err.message });
        this.close("error");
      });
      chromium.once("exit", (code, signal) => {
        if (this.#end === null && (code !== 0 || signal !== null)) {
          log.warn("browser", "isolated pool Chromium exited abnormally", { code, signal, stderr: stderrTail.trim() });
        }
        this.close("tab_closed");
      });

      this.#started = true;
      return X11_POOL_PRIMARY_TAB;
    } catch (err) {
      await this.stop("error");
      throw err;
    }
  }

  async #startXvfb(baseEnv: NodeJS.ProcessEnv): Promise<number> {
    for (let num = X11_POOL_DISPLAY_MIN; num <= X11_POOL_DISPLAY_MAX; num++) {
      if (allocatedDisplays.has(num)) continue;
      const unixSock = `/tmp/.X11-unix/X${num}`;
      const exists = await access(unixSock, fsConstants.F_OK).then(() => true, () => false);
      if (exists) continue;
      allocatedDisplays.add(num);
      const cookie = randomBytes(16);
      await writeFile(this.#xauthPath, buildXauthBuffer(hostname(), num, cookie), { mode: 0o600 });
      await chmod(this.#xauthPath, 0o600);
      const child = spawn("Xvfb", [`:${num}`, "-screen", "0", `${this.#size.width}x${this.#size.height}x24`, "-nolisten", "tcp", "-auth", this.#xauthPath, "+extension", "RANDR"], {
        env: baseEnv,
        stdio: "ignore",
      });
      let exited = false;
      child.once("error", () => { exited = true; });
      child.once("exit", () => { exited = true; });
      const deadline = wall.mono() + XVFB_READY_MS;
      while (!exited && wall.mono() < deadline) {
        const ready = await access(unixSock, fsConstants.F_OK).then(() => true, () => false);
        if (ready) {
          this.#xvfb = child;
          return num;
        }
        await wall.sleep(POLL_MS); // timer: waiting for Xvfb display socket readiness
      }
      await stopChild(child, 500);
      allocatedDisplays.delete(num);
    }
    throw new Error("no free X11 display available for pool sign-in");
  }

  tabs(): PoolBrowserTabs {
    return {
      active: X11_POOL_PRIMARY_TAB,
      tabs: [{ id: X11_POOL_PRIMARY_TAB, host: "", title: this.#title, primary: true }],
    };
  }

  watch(events: PoolBrowserEvents): () => void {
    if (this.#end !== null) events.ended(this.#end);
    else {
      for (const prev of [...this.#listeners]) prev.ended("replaced");
      this.#listeners.clear();
      this.#listeners.add(events);
    }
    return () => void this.#listeners.delete(events);
  }

  async openTab(raw: string, valid: () => boolean): Promise<void> {
    if (!this.open) return;
    const url = await poolTabUrl(raw);
    if (url === null || !valid() || !this.open) return;
    const baseEnv = this.#o.env ?? process.env;
    const helper = this.#o.helper ?? resolvePoolNetnsHelper(baseEnv);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const gid = typeof process.getgid === "function" ? process.getgid() : 0;
    const cmd = x11PoolOpenTabArgs({
      helper,
      uid,
      gid,
      chromium: this.#o.chromium,
      profile: this.#profileDir || this.#o.profile,
      url,
      display: this.#display,
      xauthority: this.#xauthPath,
      home: baseEnv.HOME,
      lang: baseEnv.LANG,
      ...(this.#o.egressTimezone !== undefined ? { egressTimezone: this.#o.egressTimezone } : {}),
      ...(this.#o.egressLang !== undefined ? { egressLang: this.#o.egressLang } : {}),
      ...(this.#availableLocales !== undefined ? { availableLocales: this.#availableLocales } : {}),
    });
    await runExec(cmd.program, cmd.args, { env: this.#childEnv, timeout: 10_000 }).catch(() => {});
    this.#changed();
  }

  switchTab(_id: string): void {}

  async closeTab(_id: string): Promise<void> {}

  async state(id: string): Promise<PoolBrowserState | null> {
    if (!this.open || id !== X11_POOL_PRIMARY_TAB) return null;
    try {
      const { stdout } = await runExec("xdotool", ["getactivewindow", "getwindowname"], { env: this.#childEnv, timeout: 1_500 });
      this.#title = sanitizePoolTitle(stdout);
    } catch {}
    return { tabId: X11_POOL_PRIMARY_TAB, host: "", title: this.#title, canBack: true, canForward: true, loading: false };
  }

  async navigate(id: string, action: PoolBrowserNav, valid: () => boolean): Promise<void> {
    if (!this.open || id !== X11_POOL_PRIMARY_TAB || !valid()) return;
    const combo = action === "back" ? "alt+Left" : action === "forward" ? "alt+Right" : "ctrl+r";
    await runExec("xdotool", ["key", "--clearmodifiers", combo], { env: this.#childEnv, timeout: 3_000 }).catch(() => {});
    this.#changed();
  }

  async view(id: string, fit: PoolBrowserFit, options?: PoolBrowserViewOptions): Promise<PoolBrowserView> {
    if (!this.open || id !== X11_POOL_PRIMARY_TAB) throw new Error("the browser tab closed");
    // Keep Xvfb framebuffer and Chromium window fixed at 1280x900 so normalized pointer coordinates never drift;
    // ffmpeg scales the output frame to `clampX11PoolSize(fit.width, fit.height)`.
    const outSize = clampX11PoolSize(fit.width, fit.height);
    const view = new X11PoolView({
      env: this.#childEnv,
      display: this.#display,
      xauthority: this.#xauthPath,
      screen: this.#size,
      outSize,
      now: this.#o.now,
      used: this.#o.used,
      onClose: () => this.#views.delete(view),
      h264: options?.h264 === true,
    });
    this.#views.add(view);
    return view;
  }

  close(reason: PoolBrowserEnd): void {
    void this.stop(reason);
  }

  detach(): void {
    void this.stop("cancelled");
  }

  stopped(): Promise<void> {
    return this.#stopping ?? Promise.resolve();
  }

  stop(reason: PoolBrowserEnd): Promise<void> {
    if (this.#end === null) {
      this.#end = reason;
      for (const listener of [...this.#listeners]) listener.ended(reason);
      this.#listeners.clear();
      this.#o.dispose?.();
    }
    this.#stopping ??= this.#cleanup();
    return this.#stopping;
  }

  async #cleanup(): Promise<void> {
    for (const view of [...this.#views]) view.close();
    this.#views.clear();
    await stopChild(this.#chromium, GRACEFUL_CLOSE_MS, true);
    this.#chromium = null;
    await stopChild(this.#openbox, 1_500);
    this.#openbox = null;
    await stopChild(this.#xvfb, 1_500);
    this.#xvfb = null;
    if (this.#proxy) {
      await this.#proxy.close().catch(() => {});
      this.#proxy = null;
    }
    if (this.#displayNum !== null) {
      allocatedDisplays.delete(this.#displayNum);
      this.#displayNum = null;
    }
    await rm(this.#o.runDir, { recursive: true, force: true }).catch(() => {});
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) listener.changed();
  }
}
