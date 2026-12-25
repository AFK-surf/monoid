// The variables a station's owners set for everything it starts for its agents (config.json `agentEnv`):
// an HTTP proxy the machine's network needs, mostly. They go to the runtimes (Claude Code, Codex, dsh), the logins
// (profiles' and the machine's command-line tools'), the CLI checks and the agents' background jobs, over the
// station's own environment and under a profile's variables. With a proxy among them the station's requests on a
// profile's behalf (a Claude login renewed, an allowance asked) go through it too; its own (still.fail cloud, Slack, the
// relays) never do, so a wrong proxy does not shut its pages out of the place it is fixed from.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { constants as fsConstants, readFileSync } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { platform as hostOs } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import { CodedRefusal, code, quote } from "./notice-code.ts";

/// What a variable may be called (as a shell takes it).
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/// At most this many variables.
export const MOST_VARS = 64;
/// A value at most this long.
export const MOST_VALUE = 4096;

const PROXIES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"];
/// What never goes through a proxy: this machine (the agents reach the station's tools here).
const LOCAL = ["localhost", "127.0.0.1", "::1"];

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

let source: () => unknown = () => null;

/// Where config.json is read from (once, at start; tests set their own).
export function readAgentEnvFrom(config: () => unknown) {
  source = config;
}

/// The variables config.json sets (`agentEnv`), those of a name a shell takes.
export function agentEnv(raw: unknown = source()): Record<string, string> {
  const set = isObject(raw) ? raw.agentEnv : undefined;
  if (!isObject(set)) return {};
  return Object.fromEntries(Object.entries(set).filter((e): e is [string, string] => ENV_NAME.test(e[0]) && typeof e[1] === "string"));
}

/// Throws what is wrong with config.json's `agentEnv` (accounts/check.ts).
export function checkAgentEnv(set: unknown) {
  if (set === undefined || set === null) return;
  if (!isObject(set)) throw new Error("agentEnv: a map of variables to their values");
  const entries = Object.entries(set);
  if (entries.length > MOST_VARS) throw new CodedRefusal(`agentEnv: at most ${MOST_VARS} variables`, { errorCode: code("station.refused.env.tooMany", { limit: MOST_VARS }) });
  for (const [key, value] of entries) {
    if (!ENV_NAME.test(key)) throw new Error(`agentEnv: invalid environment variable name ${key}`);
    if (typeof value !== "string") throw new Error(`agentEnv.${key}: a string`);
    if (value.length > MOST_VALUE || /[\0\n\r]/.test(value)) throw new CodedRefusal(`agentEnv.${key}: one line of at most ${MOST_VALUE} characters`, { errorCode: code("station.refused.env.valueTooLong", { name: quote(key), limit: MOST_VALUE }) });
  }
}

/// What is wrong with a line of the variables as written: its number (from 1), and which refusal.
export type EnvLineError = { line: number; why: "notPair" | "badName" | "tooLong" | "tooMany"; name?: string };

/// The variables as people write them (as a .env file): `NAME=value` a line, blank lines and `#` comments left out, an
/// `export ` before it and quotes round the value taken off, the last of a name kept. A value as the pages show a
/// secret of `shown` (masked) stands for the one kept: it is what was read, left as it was.
export function parseEnvText(text: string, kept: Record<string, string> = {}): Record<string, string> | EnvLineError {
  const env: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (/^export\s/.test(line)) line = line.slice(6).trimStart();
    const at = line.indexOf("=");
    if (at <= 0) return { line: i + 1, why: "notPair" };
    const name = line.slice(0, at).trim();
    if (!ENV_NAME.test(name)) return { line: i + 1, why: "badName", name };
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    if (value.length > MOST_VALUE) return { line: i + 1, why: "tooLong", name };
    const before = kept[name];
    env[name] = before !== undefined && secretValue(name, before) && value === maskValue(before) ? before : value;
  }
  if (Object.keys(env).length > MOST_VARS) return { line: 0, why: "tooMany" };
  return env;
}

/// A secret as the pages show it: its first five and last four characters.
export function maskValue(value: string): string {
  if (value === "") return "";
  const chars = [...value];
  if (chars.length <= 8) return "••••";
  return `${chars.slice(0, 5).join("")}…${chars.slice(-4).join("")}`;
}

/// A variable, whatever the case it is written in (proxies are read as `HTTPS_PROXY` and `https_proxy`).
const either = (env: Record<string, string | undefined>, name: string): string | undefined => env[name] || env[name.toLowerCase()] || undefined;

/// `env` going through a proxy (in any of the usual variables): this machine left out of it, in both cases of NO_PROXY,
/// added to what they name.
export function keepLocal(env: Record<string, string>): Record<string, string> {
  if (!PROXIES.some((p) => either(env, p) !== undefined)) return env;
  const named = (either(env, "NO_PROXY") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  if (named.includes("*")) return env;
  const kept = [...named, ...LOCAL.filter((h) => !named.includes(h))].join(",");
  return { ...env, NO_PROXY: kept, no_proxy: kept };
}

/// Internal env key carrying a resolved Linux cgroup path to the spawn wrapper; always stripped before exec.
export const POOL_CGROUP_ENV_KEY = "STILLFAIL_POOL_CGROUP_PATH";

/// The station's own variables, never given to what it starts: `STILLFAIL_MESH_FRONT` names the launcher's front, whose
/// socket binds the station's iroh endpoint, and a test an agent runs that found it took the station off the mesh.
export const STATION_INTERNAL = ["STILLFAIL_MESH_FRONT", POOL_CGROUP_ENV_KEY];

/// The environment for what the station starts for its agents: its own, these variables over it, less `scrubbed` and
/// the station's internal ones; this machine kept out of a proxy.
export function startEnv(scrubbed: string[] = []): Record<string, string> {
  const env = { ...process.env, ...agentEnv() };
  return keepLocal(Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !scrubbed.includes(e[0]) && !STATION_INTERNAL.includes(e[0]))));
}

/// Whether a value says more than it should be shown (a key, a token, a proxy's password): masked on the pages.
export const secretValue = (key: string, value: string) =>
  ["KEY", "TOKEN", "SECRET", "PASSWORD", "AUTH"].some((w) => key.toUpperCase().includes(w)) || /^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(value);

// ── the station's requests on a profile's behalf ─────────────────────────────────────────────────────────────────────

const agents = new Map<string, https.Agent>();

/// The agent for requests through the proxy `agentEnv` names (Node's own proxying, NO_PROXY honoured); none without one.
export function proxyAgent(env: Record<string, string> = keepLocal(agentEnv())): https.Agent | null {
  const proxyEnv: Record<string, string> = {};
  for (const name of [...PROXIES, "NO_PROXY"]) {
    const v = either(env, name);
    if (v !== undefined) proxyEnv[name] = v;
  }
  if (proxyEnv.HTTPS_PROXY === undefined && proxyEnv.ALL_PROXY !== undefined) proxyEnv.HTTPS_PROXY = proxyEnv.ALL_PROXY;
  if (proxyEnv.HTTPS_PROXY === undefined) return null;
  const key = JSON.stringify(proxyEnv);
  let agent = agents.get(key);
  if (agent === undefined) {
    for (const a of agents.values()) a.destroy();
    agents.clear();
    agent = new https.Agent({ keepAlive: true, proxyEnv } as https.AgentOptions);
    agents.set(key, agent);
  }
  return agent;
}

/// Statuses whose answer has no body.
const BODILESS = [101, 204, 205, 304];

/// Pool egress configuration read on demand for outbound requests made on a profile's behalf.
export type PoolEgressConfig = {
  role: string;
  account_egress?: Record<string, { source_ip?: string; proxy_url?: string; cgroup_path?: string; dns_server?: string; hosts?: string[]; timezone?: string }>;
  egress_strict?: boolean;
  corrupt_reason?: string;
};

export type PoolEgressRoute =
  | { kind: "default" }
  | { kind: "proxy"; proxyUrl: string; hosts: string[]; cgroupPath?: string; timezone?: string }
  | { kind: "bind"; sourceIp: string; dnsServer?: string; hosts: string[]; cgroupPath?: string; timezone?: string }
  | { kind: "cgroup"; cgroupPath: string; timezone?: string }
  | { kind: "refused"; reason: string };

const POOL_CGROUP_PATH_RE = /^\/sys\/fs\/cgroup\/[A-Za-z0-9_.@/-]{1,200}$/;
const POOL_TIMEZONE_RE = /^[A-Za-z0-9_+./-]{1,64}$/;
const POOL_ALL_PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

/// Validates a Linux cgroup v2 directory path (`^/sys/fs/cgroup/[A-Za-z0-9_.@/-]{1,200}$`, allowing systemd `user@<uid>.service`, no `..`).
export function isValidPoolCgroupPath(v: unknown): v is string {
  return typeof v === "string" && POOL_CGROUP_PATH_RE.test(v) && !v.includes("..");
}

/// Strips all HTTP/HTTPS/ALL/NO proxy environment variables (both upper and lower case).
export function stripPoolProxyEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if ((POOL_ALL_PROXY_ENV_KEYS as readonly string[]).includes(k)) continue;
    out[k] = v;
  }
  return out;
}

const CGROUP_V2_ROOT = "/sys/fs/cgroup";

/// Extracts the cgroup v2 relative path (`0::<rel>`) from `/proc/self/cgroup` content.
export function parseProcSelfCgroupV2(content: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    if (rawLine.startsWith("0::")) {
      const rel = rawLine.slice(3).trim();
      return rel === "" ? "/" : rel;
    }
  }
  return null;
}

/// Computes the common ancestor directory under `/sys/fs/cgroup` of `selfRel` (from `/proc/self/cgroup`)
/// and `targetAbs` (a `/sys/fs/cgroup/...` path).
export function cgroupV2CommonAncestor(selfRel: string, targetAbs: string): string {
  const targetRel = targetAbs.startsWith(CGROUP_V2_ROOT) ? targetAbs.slice(CGROUP_V2_ROOT.length) : targetAbs;
  const selfParts = selfRel.split("/").filter((p) => p !== "");
  const targetParts = targetRel.split("/").filter((p) => p !== "");
  const common: string[] = [];
  const limit = Math.min(selfParts.length, targetParts.length);
  for (let i = 0; i < limit; i++) {
    if (selfParts[i] !== targetParts[i]) break;
    common.push(selfParts[i]!);
  }
  return common.length === 0 ? CGROUP_V2_ROOT : `${CGROUP_V2_ROOT}/${common.join("/")}`;
}

async function checkProcsFileWritable(procsPath: string): Promise<void> {
  await fsAccess(procsPath, fsConstants.W_OK);
  const st = await fsStat(procsPath);
  if ((st.mode & 0o222) === 0) {
    throw new Error(`cgroup.procs has no write permission bits: ${procsPath}`);
  }
}

/// Fail-closed async check that `<cgroupPath>/cgroup.procs` exists and is writable by the current process,
/// and when `cgroupPath` is under `/sys/fs/cgroup/` and `/proc/self/cgroup` exposes a v2 path, that the
/// cgroup v2 common ancestor's `cgroup.procs` is also writable (required by kernel `cgroup_procs_write_permission`).
export async function assertCgroupProcsWritable(
  cgroupPath: string,
  opts?: {
    readProcSelfCgroup?: () => Promise<string | null>;
    checkFileWritable?: (procsPath: string) => Promise<void>;
  },
): Promise<void> {
  const checkFile = opts?.checkFileWritable ?? checkProcsFileWritable;
  const procsPath = join(cgroupPath, "cgroup.procs");
  try {
    await checkFile(procsPath);
  } catch (err) {
    throw new Error(`pool cgroup egress unavailable (${procsPath}): ${(err as Error)?.message ?? String(err)}`);
  }
  if (cgroupPath.startsWith(`${CGROUP_V2_ROOT}/`)) {
    const readSelf =
      opts?.readProcSelfCgroup ??
      (async () => {
        try {
          return await fsReadFile("/proc/self/cgroup", "utf8");
        } catch {
          return null;
        }
      });
    const procSelf = await readSelf();
    if (procSelf !== null) {
      const selfRel = parseProcSelfCgroupV2(procSelf);
      if (selfRel !== null) {
        const ancestorDir = cgroupV2CommonAncestor(selfRel, cgroupPath);
        const ancestorProcs = join(ancestorDir, "cgroup.procs");
        if (ancestorProcs !== procsPath) {
          try {
            await checkFile(ancestorProcs);
          } catch (err) {
            throw new Error(
              `pool cgroup egress unavailable (${ancestorProcs}): common ancestor cgroup.procs is not writable: ${(err as Error)?.message ?? String(err)}`,
            );
          }
        }
      }
    }
  }
}

/// Wraps a child process launch on Linux when `STILLFAIL_POOL_CGROUP_PATH` is set in `env`:
/// - Always removes `STILLFAIL_POOL_CGROUP_PATH` from the child environment;
/// - On Linux with a cgroup path: validates path (and optional caller checkWritable hook),
///   strips all 8 proxy env vars, and joins `<cgroup_path>/cgroup.procs` before `exec`ing `program`
///   (failing closed with exit 126 if `<cgroup_path>/cgroup.procs` cannot be written).
export function wrapCgroupSpawn(
  program: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  opts?: { os?: string; checkWritable?: (cgroupPath: string) => void },
): { program: string; args: string[]; env: NodeJS.ProcessEnv } {
  const rawCgroup = env[POOL_CGROUP_ENV_KEY];
  const nextEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === POOL_CGROUP_ENV_KEY || v === undefined) continue;
    nextEnv[k] = v;
  }
  const os = opts?.os ?? hostOs();
  if (typeof rawCgroup !== "string" || rawCgroup === "" || os !== "linux") {
    return { program, args: [...args], env: nextEnv };
  }
  if (!isValidPoolCgroupPath(rawCgroup)) {
    throw new Error(`pool cgroup egress refused: invalid cgroup_path ${rawCgroup}`);
  }
  if (opts?.checkWritable !== undefined) opts.checkWritable(rawCgroup);
  const stripped = stripPoolProxyEnv(nextEnv);
  return {
    program: "/bin/sh",
    args: [
      "-c",
      'printf "%d\\n" "$$" > "$1/cgroup.procs" || exit 126; shift; exec "$@"',
      "_",
      rawCgroup,
      program,
      ...args,
    ],
    env: stripped,
  };
}

export type PoolEgressTcpProxyEnsurer = (sourceIp: string, hosts: readonly string[]) => Promise<string>;
export type PoolEgressUpstreamTcpProxyEnsurer = (proxyUrl: string, hosts: readonly string[]) => Promise<string>;

type LoginEgressOverrideEntry = {
  proxyUrl: string;
  prevConfigUrl: string;
  done: boolean;
  finishedAtMs: number | null;
};

/// Grace period after a pool login finishes before its temporary `proxy_url` override expires automatically.
export const LOGIN_EGRESS_OVERRIDE_TTL_MS = 60_000;
/// Default TCP dial + HTTP CONNECT handshake timeout when caller provides no `AbortSignal`.
const CONNECT_HANDSHAKE_TIMEOUT_MS = 15_000;

let poolEgressSource: () => PoolEgressConfig | null = () => null;
let poolEgressDataDir: string | null = null;
let poolEgressTcpProxyEnsurer: PoolEgressTcpProxyEnsurer | null = null;
let poolEgressUpstreamTcpProxyEnsurer: PoolEgressUpstreamTcpProxyEnsurer | null = null;
const profileEgressStore = new AsyncLocalStorage<string>();
/// Temporary per-profile `proxy_url` override active during fresh-login / re-login (takes priority over stale `account_egress`).
const loginEgressOverrides = new Map<string, LoginEgressOverrideEntry>();

function isPrivateOrLoopbackProxyHost(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (kind === 6) {
    const clean = ip.split("%")[0]!.toLowerCase();
    try {
      const v6 = new URL(`http://[${clean}]/`).hostname.slice(1, -1).toLowerCase();
      return v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
    } catch {
      return false;
    }
  }
  return false;
}

function isValidPoolProxyUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > 2048 || /[\s\r\n\0]/.test(v)) return false;
  if (!v.startsWith("http://")) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" || (u.pathname !== "" && u.pathname !== "/") || u.search !== "" || u.hash !== "") return false;
  const rest = v.slice("http://".length);
  const slash = rest.indexOf("/");
  const authority = slash >= 0 ? rest.slice(0, slash) : rest;
  const at = authority.lastIndexOf("@");
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  let portStr = "";
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 2 || hostPort[close + 1] !== ":") return false;
    portStr = hostPort.slice(close + 2);
  } else {
    const colon = hostPort.lastIndexOf(":");
    if (colon <= 0 || hostPort.indexOf(":") !== colon) return false;
    portStr = hostPort.slice(colon + 1);
  }
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return false;
  return isPrivateOrLoopbackProxyHost(u.hostname.replace(/^\[|\]$/g, ""));
}

function redactProxyUrlForError(raw: string): string {
  try {
    const u = new URL(raw);
    if (!u.hostname) return "[redacted]";
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return "[redacted]";
  }
}

/// Registers where pool egress config is read from (wired by `Sharing`; tests set their own).
export function readPoolEgressFrom(fn: () => PoolEgressConfig | null, dataDir?: string | null): void {
  poolEgressSource = fn;
  if (dataDir !== undefined) poolEgressDataDir = dataDir;
}

type PoolEgressDiskRead =
  | { kind: "missing" }
  | { kind: "ok"; config: PoolEgressConfig }
  | { kind: "error"; reason: string };

function readPoolEgressDisk(dir: string): PoolEgressDiskRead {
  let raw: string;
  try {
    raw = readFileSync(join(dir, "share", "pool.json"), "utf8"); // sync: fallback only when in-memory pool snapshot is unset; tiny pool.json fail-closed check
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "missing" };
    return { kind: "error", reason: `pool.json is unreadable: ${(err as Error)?.message ?? String(err)}` };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) return { kind: "error", reason: "pool.json is invalid (expected JSON object); refusing outbound request" };
    return { kind: "ok", config: parsed as PoolEgressConfig };
  } catch (err) {
    return { kind: "error", reason: `pool.json is corrupted: ${(err as Error)?.message ?? String(err)}` };
  }
}

/// Returns whether `egress_strict` is currently enabled in pool config.
/// Checks in-memory snapshot first (corrupted/throwing -> fail-closed `true`), then `<data>/share/pool.json` when
/// `dataDir` is known (`ENOENT` -> `false`, unreadable or invalid JSON -> fail-closed `true`).
export function isPoolEgressStrict(dataDir?: string): boolean {
  let snap: PoolEgressConfig | null;
  try {
    snap = poolEgressSource();
  } catch {
    return true;
  }
  if (snap !== null) {
    if (!isObject(snap)) return true;
    if (typeof snap.corrupt_reason === "string" && snap.corrupt_reason !== "") return true;
    return snap.egress_strict === true;
  }
  const dir = dataDir ?? poolEgressDataDir;
  if (typeof dir === "string" && dir !== "") {
    const disk = readPoolEgressDisk(dir);
    if (disk.kind === "missing") return false;
    if (disk.kind === "error") return true;
    return disk.config.egress_strict === true;
  }
  return false;
}

/// Registers a temporary login-lifecycle `proxy_url` override for `profileId` (takes priority over `account_egress`).
export function setLoginEgressOverride(profileId: string, proxyUrl: string): void {
  if (profileId === "" || !isValidPoolProxyUrl(proxyUrl)) return;
  let prevConfigUrl = "";
  try {
    const existing = poolEgressSource()?.account_egress?.[profileId]?.proxy_url;
    if (typeof existing === "string") prevConfigUrl = existing;
  } catch {
    prevConfigUrl = "";
  }
  loginEgressOverrides.set(profileId, { proxyUrl, prevConfigUrl, done: false, finishedAtMs: null });
}

/// Wall-clock ms without importing `effect` (`agent-env.ts` is loaded in contract tests without `station/node_modules`).
const nowWallMs = (): number => Math.trunc(performance.timeOrigin + performance.now());

/// Marks a login-lifecycle override as finished (`done`), starting its grace TTL and enabling sync-based pruning.
export function markLoginEgressOverrideDone(profileId: string, nowMs: number = nowWallMs()): void {
  if (profileId === "") return;
  const entry = loginEgressOverrides.get(profileId);
  if (entry === undefined) return;
  entry.done = true;
  entry.finishedAtMs = nowMs;
}

/// Clears a temporary login-lifecycle `proxy_url` override for `profileId`.
export function clearLoginEgressOverride(profileId: string): void {
  if (profileId === "") return;
  loginEgressOverrides.delete(profileId);
}

/// Clears all temporary login-lifecycle `proxy_url` overrides (e.g. when leaving pool role or in tests).
export function clearAllLoginEgressOverrides(): void {
  loginEgressOverrides.clear();
}

/// Prunes completed (`done`) login-lifecycle overrides once Console syncs the same URL, rotates to a different URL,
/// or the 60s grace TTL expires.
export function pruneSyncedLoginEgressOverrides(
  accountEgress: Record<string, { proxy_url?: string }> | undefined,
  nowMs: number = nowWallMs(),
): void {
  for (const [pid, entry] of [...loginEgressOverrides.entries()]) {
    if (!entry.done || entry.finishedAtMs === null) continue;
    const currentConfigUrl = typeof accountEgress?.[pid]?.proxy_url === "string" ? accountEgress[pid]!.proxy_url! : "";
    if (
      currentConfigUrl === entry.proxyUrl ||
      (currentConfigUrl !== "" && currentConfigUrl !== entry.prevConfigUrl) ||
      nowMs - entry.finishedAtMs >= LOGIN_EGRESS_OVERRIDE_TTL_MS
    ) {
      loginEgressOverrides.delete(pid);
    }
  }
}

/// Registers the lazy loopback TCP CONNECT egress proxy ensurer (wired by `AgentsLive`; keeps `agent-env.ts` free of `effect`).
export function setPoolEgressTcpProxyEnsurer(fn: PoolEgressTcpProxyEnsurer | null): void {
  poolEgressTcpProxyEnsurer = fn;
}

/// Registers the lazy loopback TCP CONNECT upstream-proxy ensurer (wired by `AgentsLive`).
export function setPoolEgressUpstreamTcpProxyEnsurer(fn: PoolEgressUpstreamTcpProxyEnsurer | null): void {
  poolEgressUpstreamTcpProxyEnsurer = fn;
}

/// Runs `fn` with `profileId` bound as the active profile for nested `profileFetch` calls.
export function withProfileEgress<T>(profileId: string, fn: () => T): T {
  return profileEgressStore.run(profileId, fn);
}

/// Returns the active profile id bound via `withProfileEgress`, if any.
export function activeProfileEgressId(): string | undefined {
  return profileEgressStore.getStore();
}

/// Whether `p` is a pool-borrowed profile (`share.borrowed === true && share.origin === "pool"`).
export function isPoolBorrowedProfile(p: unknown): boolean {
  if (p === null || typeof p !== "object") return false;
  const s = (p as { share?: unknown }).share as { borrowed?: unknown; origin?: unknown } | null | undefined;
  return s !== null && typeof s === "object" && s.borrowed === true && s.origin === "pool";
}

function profileFromConfig(profileId: string): Record<string, unknown> | undefined {
  const raw = source();
  if (!isObject(raw) || !Array.isArray(raw.profiles)) return undefined;
  for (const p of raw.profiles) {
    if (isObject(p) && p.id === profileId) return p;
  }
  return undefined;
}

function profileShareIdFromConfig(profileId: string): string | undefined {
  const p = profileFromConfig(profileId);
  if (p !== undefined && isObject(p.share) && typeof p.share.id === "string" && p.share.id !== "") {
    return p.share.id;
  }
  return undefined;
}

/// Checks whether a hostname matches the optional `hosts` filter (empty list matches all hosts).
export function poolEgressHostMatches(rawHost: string, hosts: readonly string[]): boolean {
  if (hosts.length === 0) return true;
  const h = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "") return false;
  return hosts.some((pat) => h === pat || h.endsWith(`.${pat}`));
}

/// Resolves outbound egress binding for `profileId` (with optional `shareId` fallback, also read from config.json).
/// Checks temporary `loginEgressOverrides` first, then in-memory `poolEgressSource()`, falling back to
/// `<dataDir>/share/pool.json` when unregistered (`ENOENT` -> `default`, unreadable/corrupted -> `refused`).
/// Supports all roles (`pool`, `consumer`, `none`).
export function resolvePoolEgress(
  profileId: string,
  shareId?: string,
  poolBorrowed?: boolean,
  nowMs: number = nowWallMs(),
  dataDir?: string,
): PoolEgressRoute {
  const effectiveShareId = shareId && shareId !== "" ? shareId : profileShareIdFromConfig(profileId);
  const keys = [profileId];
  if (effectiveShareId && effectiveShareId !== profileId) keys.push(effectiveShareId);
  for (const k of keys) {
    if (!k) continue;
    const override = loginEgressOverrides.get(k);
    if (override !== undefined) {
      if (override.done && override.finishedAtMs !== null && nowMs - override.finishedAtMs >= LOGIN_EGRESS_OVERRIDE_TTL_MS) {
        loginEgressOverrides.delete(k);
        continue;
      }
      if (!isValidPoolProxyUrl(override.proxyUrl)) {
        return { kind: "refused", reason: `invalid login egress override proxy_url for ${k}` };
      }
      return { kind: "proxy", proxyUrl: override.proxyUrl, hosts: [] };
    }
  }
  let pool: PoolEgressConfig | null;
  try {
    pool = poolEgressSource();
  } catch (err) {
    return { kind: "refused", reason: `pool egress snapshot failed: ${(err as Error)?.message ?? String(err)}` };
  }
  if (pool !== null && !isObject(pool)) {
    return { kind: "refused", reason: "in-memory pool egress snapshot is invalid; refusing outbound request" };
  }
  if (pool !== null && typeof pool.corrupt_reason === "string" && pool.corrupt_reason !== "") {
    return { kind: "refused", reason: pool.corrupt_reason };
  }
  if (pool === null) {
    const dir = dataDir ?? poolEgressDataDir;
    if (typeof dir !== "string" || dir === "") return { kind: "default" };
    const disk = readPoolEgressDisk(dir);
    if (disk.kind === "missing") return { kind: "default" };
    if (disk.kind === "error") return { kind: "refused", reason: disk.reason };
    pool = disk.config;
  }
  for (const k of keys) {
    if (!k) continue;
    const entry = pool.account_egress?.[k];
    if (entry === undefined) continue;
    const hosts = Array.isArray(entry.hosts) ? entry.hosts.filter((h): h is string => typeof h === "string" && h.length > 0) : [];
    let cgroupPath: string | undefined;
    if (entry.cgroup_path !== undefined) {
      if (!isValidPoolCgroupPath(entry.cgroup_path)) {
        return { kind: "refused", reason: `account_egress.${k}: invalid cgroup_path` };
      }
      cgroupPath = entry.cgroup_path;
    }
    const timezone = typeof entry.timezone === "string" && POOL_TIMEZONE_RE.test(entry.timezone) ? entry.timezone : undefined;
    if (entry.proxy_url !== undefined) {
      if (!isValidPoolProxyUrl(entry.proxy_url)) {
        return { kind: "refused", reason: `account_egress.${k}: invalid proxy_url` };
      }
      return { kind: "proxy", proxyUrl: entry.proxy_url, hosts, ...(cgroupPath !== undefined ? { cgroupPath } : {}), ...(timezone !== undefined ? { timezone } : {}) };
    }
    if (typeof entry.source_ip === "string" && isIP(entry.source_ip) !== 0) {
      const dnsServer = typeof entry.dns_server === "string" && isIP(entry.dns_server) !== 0 ? entry.dns_server : undefined;
      return { kind: "bind", sourceIp: entry.source_ip, ...(dnsServer !== undefined ? { dnsServer } : {}), hosts, ...(cgroupPath !== undefined ? { cgroupPath } : {}), ...(timezone !== undefined ? { timezone } : {}) };
    }
    if (cgroupPath !== undefined) {
      return { kind: "cgroup", cgroupPath, ...(timezone !== undefined ? { timezone } : {}) };
    }
  }
  if (pool.egress_strict === true) {
    if (pool.role === "consumer") {
      const isBorrowed =
        poolBorrowed !== undefined ? poolBorrowed : isPoolBorrowedProfile(profileFromConfig(profileId));
      if (!isBorrowed) return { kind: "default" };
    }
    return { kind: "refused", reason: `egress_strict: pool profile ${profileId || effectiveShareId || ""} has no egress proxy_url or source_ip configured` };
  }
  return { kind: "default" };
}

const POOL_EGRESS_PROXY_ENV_SYM = Symbol.for("stillfail.poolEgressProxyEnv");

/// Returns the consumer/pool loopback egress proxy env attached by `withPoolEgressProfile`, if any.
export function getPoolEgressProxyEnv(profile: unknown): Record<string, string> | null {
  if (!isObject(profile)) return null;
  const attached = (profile as Record<PropertyKey, unknown>)[POOL_EGRESS_PROXY_ENV_SYM];
  return isObject(attached) ? (attached as Record<string, string>) : null;
}

function noProxyCoversAnyHost(rawEntry: string, hosts: readonly string[]): boolean {
  let pat = rawEntry.trim().toLowerCase();
  if (pat === "" || pat === "*") return true;
  if (pat.startsWith("[")) {
    const close = pat.indexOf("]");
    if (close > 1) pat = pat.slice(1, close);
  } else {
    const colon = pat.lastIndexOf(":");
    if (colon > 0 && pat.indexOf(":") === colon) pat = pat.slice(0, colon);
  }
  while (pat.startsWith("*.")) pat = pat.slice(2);
  while (pat.startsWith(".")) pat = pat.slice(1);
  while (pat.endsWith(".")) pat = pat.slice(0, -1);
  if (pat === "" || pat === "*") return true;
  return hosts.some((rawHost) => {
    let nh = rawHost.trim().toLowerCase();
    while (nh.startsWith(".")) nh = nh.slice(1);
    while (nh.endsWith(".")) nh = nh.slice(0, -1);
    if (nh === "") return false;
    return nh === pat || nh.endsWith(`.${pat}`) || pat.endsWith(`.${nh}`);
  });
}

/// Applies the loopback TCP egress proxy URL to an environment map, injecting only `HTTPS_PROXY`/`https_proxy`,
/// clearing `ALL_PROXY`/`all_proxy`, and setting/merging `NO_PROXY`/`no_proxy` so local loopback stays direct
/// while no prior `NO_PROXY` rule can bypass matched `hosts`.
export function applyPoolEgressProxyEnv(
  env: Record<string, string>,
  proxyUrl: string,
  hosts: readonly string[] = [],
): Record<string, string> {
  const next: Record<string, string> = { ...env };
  delete next.ALL_PROXY;
  delete next.all_proxy;
  next.HTTPS_PROXY = proxyUrl;
  next.https_proxy = proxyUrl;
  const kept: string[] = [];
  if (hosts.length > 0) {
    const existing = either(next, "NO_PROXY") ?? "";
    for (const raw of existing.split(",")) {
      const item = raw.trim();
      if (item !== "" && !noProxyCoversAnyHost(item, hosts) && !kept.includes(item)) kept.push(item);
    }
  }
  for (const local of ["127.0.0.1", "localhost", "::1"]) {
    if (!kept.includes(local)) kept.push(local);
  }
  const merged = kept.join(",");
  next.NO_PROXY = merged;
  next.no_proxy = merged;
  return next;
}

/// Applies a dedicated login-CLI loopback TCP proxy URL to an environment map:
/// injects `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` (and lowercase variants) and resets `NO_PROXY`/`no_proxy`
/// to `localhost,127.0.0.1,::1` so host residue cannot bypass the login proxy.
export function applyLoginEgressProxyEnv(
  env: Record<string, string>,
  localProxyUrl: string,
): Record<string, string> {
  return {
    ...env,
    HTTPS_PROXY: localProxyUrl,
    https_proxy: localProxyUrl,
    HTTP_PROXY: localProxyUrl,
    http_proxy: localProxyUrl,
    ALL_PROXY: localProxyUrl,
    all_proxy: localProxyUrl,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
  };
}

/// Resolves pool egress for a CLI launch profile, returning the profile unchanged for `default`,
/// throwing fail-closed for `refused`, attaching zero-proxy `cgroupPath` on Linux when configured,
/// or returning a shallow copy with loopback TCP proxy env attached for `proxy`/`bind`.
export async function withPoolEgressProfile<T extends { id: string; [key: string]: unknown }>(
  profile: T,
  ensureProxy: PoolEgressTcpProxyEnsurer | null = poolEgressTcpProxyEnsurer,
  ensureUpstreamProxy: PoolEgressUpstreamTcpProxyEnsurer | null = poolEgressUpstreamTcpProxyEnsurer,
  opts?: { os?: string; checkWritable?: (cgroupPath: string) => void | Promise<void> },
): Promise<T> {
  const share = isObject(profile.share) ? profile.share : undefined;
  const shareId = typeof share?.id === "string" ? share.id : undefined;
  const route = resolvePoolEgress(profile.id, shareId, isPoolBorrowedProfile(profile));
  if (route.kind === "default") return profile;
  if (route.kind === "refused") throw new Error(route.reason);
  const os = opts?.os ?? hostOs();
  const cgroupPath = route.kind === "cgroup" ? route.cgroupPath : route.cgroupPath;
  if (os === "linux" && cgroupPath !== undefined) {
    await (opts?.checkWritable ?? assertCgroupProcsWritable)(cgroupPath);
    const existingProfileEnv = isObject(profile.env)
      ? stripPoolProxyEnv(Object.fromEntries(Object.entries(profile.env).filter((e): e is [string, string] => typeof e[1] === "string")))
      : {};
    const egressOverlay: Record<string, string> = { [POOL_CGROUP_ENV_KEY]: cgroupPath, ...(route.timezone !== undefined ? { TZ: route.timezone } : {}) };
    const nextProfileEnv: Record<string, string> = { ...existingProfileEnv, ...egressOverlay };
    const wrapped = { ...profile, env: nextProfileEnv };
    Object.defineProperty(wrapped, POOL_EGRESS_PROXY_ENV_SYM, {
      value: egressOverlay,
      enumerable: false,
      configurable: true,
    });
    return wrapped;
  }
  if (route.kind === "cgroup") {
    if (route.timezone === undefined) return profile;
    const existingProfileEnv = isObject(profile.env)
      ? Object.fromEntries(Object.entries(profile.env).filter((e): e is [string, string] => typeof e[1] === "string"))
      : {};
    return { ...profile, env: { ...existingProfileEnv, TZ: route.timezone } };
  }
  let proxyUrl: string;
  if (route.kind === "proxy") {
    if (ensureUpstreamProxy === null) {
      throw new Error(`pool egress upstream TCP proxy unavailable for proxy=${redactProxyUrlForError(route.proxyUrl)}`);
    }
    proxyUrl = await ensureUpstreamProxy(route.proxyUrl, route.hosts);
  } else {
    if (ensureProxy === null) throw new Error(`pool egress TCP proxy unavailable for source_ip=${route.sourceIp}`);
    proxyUrl = await ensureProxy(route.sourceIp, route.hosts);
  }
  const existingProfileEnv = isObject(profile.env)
    ? Object.fromEntries(Object.entries(profile.env).filter((e): e is [string, string] => typeof e[1] === "string"))
    : {};
  const mergedBase = { ...agentEnv(), ...existingProfileEnv };
  const updated = applyPoolEgressProxyEnv(mergedBase, proxyUrl, route.hosts);
  const egressOverlay: Record<string, string> = {
    HTTPS_PROXY: updated.HTTPS_PROXY!,
    https_proxy: updated.https_proxy!,
    ALL_PROXY: "",
    all_proxy: "",
    NO_PROXY: updated.NO_PROXY!,
    no_proxy: updated.no_proxy!,
    ...(route.timezone !== undefined ? { TZ: route.timezone } : {}),
  };
  const nextProfileEnv: Record<string, string> = {
    ...existingProfileEnv,
    ...egressOverlay,
  };
  const wrapped = { ...profile, env: nextProfileEnv };
  Object.defineProperty(wrapped, POOL_EGRESS_PROXY_ENV_SYM, {
    value: egressOverlay,
    enumerable: false,
    configurable: true,
  });
  return wrapped;
}

/// Resolves pool egress for a profile's CLI subprocess (`checkProfile`, `claudeProbe`, `agyRenew`, etc.),
/// automatically reading the active `withProfileEgress` profile id when `profile` is omitted.
/// Returns `env` unchanged for `default`, throws fail-closed for `refused` or unwritable cgroup / missing proxy ensurer,
/// strips all proxy env vars and attaches `STILLFAIL_POOL_CGROUP_PATH` on Linux when `cgroup_path` is set,
/// or returns a copy with loopback TCP proxy env applied (`HTTPS_PROXY`/`https_proxy`, cleared `ALL_PROXY`, filtered `NO_PROXY`).
export async function childEgressEnv(
  env: Record<string, string | undefined>,
  profile: { id: string; share?: unknown } | string | undefined = profileEgressStore.getStore(),
  ensureProxy: PoolEgressTcpProxyEnsurer | null = poolEgressTcpProxyEnsurer,
  ensureUpstreamProxy: PoolEgressUpstreamTcpProxyEnsurer | null = poolEgressUpstreamTcpProxyEnsurer,
  opts?: { os?: string; checkWritable?: (cgroupPath: string) => void | Promise<void> },
): Promise<Record<string, string | undefined>> {
  if (profile === undefined) return env;
  const profileId = typeof profile === "string" ? profile : profile.id;
  const share = typeof profile === "object" && profile !== null && isObject(profile.share) ? profile.share : undefined;
  const shareId = typeof share?.id === "string" && share.id !== "" ? share.id : undefined;
  if (profileId === "" && shareId === undefined) return env;
  const poolBorrowed = typeof profile === "object" && profile !== null ? isPoolBorrowedProfile(profile) : undefined;
  const route = resolvePoolEgress(profileId, shareId, poolBorrowed);
  if (route.kind === "default") return env;
  if (route.kind === "refused") throw new Error(route.reason);
  const os = opts?.os ?? hostOs();
  const cgroupPath = route.kind === "cgroup" ? route.cgroupPath : route.cgroupPath;
  if (os === "linux" && cgroupPath !== undefined) {
    await (opts?.checkWritable ?? assertCgroupProcsWritable)(cgroupPath);
    const stripped = stripPoolProxyEnv(env);
    stripped[POOL_CGROUP_ENV_KEY] = cgroupPath;
    if (route.timezone !== undefined) stripped.TZ = route.timezone;
    return stripped;
  }
  if (route.kind === "cgroup") {
    return route.timezone !== undefined ? { ...env, TZ: route.timezone } : env;
  }
  let proxyUrl: string;
  if (route.kind === "proxy") {
    if (ensureUpstreamProxy === null) {
      throw new Error(`pool egress upstream TCP proxy unavailable for proxy=${redactProxyUrlForError(route.proxyUrl)}`);
    }
    proxyUrl = await ensureUpstreamProxy(route.proxyUrl, route.hosts);
  } else {
    if (ensureProxy === null) throw new Error(`pool egress TCP proxy unavailable for source_ip=${route.sourceIp}`);
    proxyUrl = await ensureProxy(route.sourceIp, route.hosts);
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) clean[k] = v;
  }
  const out = applyPoolEgressProxyEnv(clean, proxyUrl, route.hosts);
  if (route.timezone !== undefined) out.TZ = route.timezone;
  return out;
}

/// Encodes a single-question RFC 1035 DNS query (A=1 or AAAA=28) with a random 16-bit transaction id.
function encodeDnsQuery(id: number, hostname: string, qtype: 1 | 28): Buffer {
  const labels = hostname.replace(/\.$/, "").split(".");
  let nameLen = 1;
  for (const label of labels) {
    const len = Buffer.byteLength(label, "ascii");
    if (len === 0 || len > 63) throw new Error(`invalid DNS hostname: ${hostname}`);
    nameLen += 1 + len;
  }
  const buf = Buffer.alloc(12 + nameLen + 4);
  buf.writeUInt16BE(id, 0);
  buf.writeUInt16BE(0x0100, 2); // standard query, RD=1
  buf.writeUInt16BE(1, 4); // QDCOUNT=1
  let off = 12;
  for (const label of labels) {
    const b = Buffer.from(label, "ascii");
    buf[off++] = b.length;
    b.copy(buf, off);
    off += b.length;
  }
  buf[off++] = 0;
  buf.writeUInt16BE(qtype, off);
  buf.writeUInt16BE(1, off + 2); // IN
  return buf;
}

/// Skips a DNS wire-format name (handling compression pointers) and returns the offset after it, or -1 if malformed.
function skipDnsName(buf: Buffer, off: number): number {
  let pos = off;
  let steps = 0;
  while (pos < buf.length && steps++ < 128) {
    const len = buf[pos]!;
    if (len === 0) return pos + 1;
    if ((len & 0xc0) === 0xc0) return pos + 2 <= buf.length ? pos + 2 : -1;
    pos += 1 + len;
  }
  return -1;
}

type DnsParseResult = { kind: "ignore" } | { kind: "rcode"; rcode: number } | { kind: "addr"; address: string };

/// Parses a DNS response packet: validates transaction ID and QR=1, fails fast on non-zero RCODE,
/// and extracts the first matching A (4-byte) or AAAA (16-byte) answer.
function parseDnsAnswer(buf: Buffer, expectedId: number, qtype: 1 | 28): DnsParseResult {
  if (buf.length < 12 || buf.readUInt16BE(0) !== expectedId) return { kind: "ignore" };
  const flags = buf.readUInt16BE(2);
  if ((flags & 0x8000) === 0) return { kind: "ignore" };
  const rcode = flags & 0x0f;
  if (rcode !== 0) return { kind: "rcode", rcode };
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qdcount; i++) {
    off = skipDnsName(buf, off);
    if (off < 0 || off + 4 > buf.length) return { kind: "ignore" };
    off += 4;
  }
  for (let i = 0; i < ancount; i++) {
    off = skipDnsName(buf, off);
    if (off < 0 || off + 10 > buf.length) return { kind: "ignore" };
    const type = buf.readUInt16BE(off);
    const rdlen = buf.readUInt16BE(off + 8);
    off += 10;
    if (off + rdlen > buf.length) return { kind: "ignore" };
    if (type === qtype && qtype === 1 && rdlen === 4) {
      return { kind: "addr", address: `${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}` };
    }
    if (type === qtype && qtype === 28 && rdlen === 16) {
      const groups: string[] = [];
      for (let g = 0; g < 16; g += 2) groups.push(buf.readUInt16BE(off + g).toString(16));
      return { kind: "addr", address: groups.join(":") };
    }
    off += rdlen;
  }
  return { kind: "rcode", rcode: 0 };
}

function parseIpv4Bytes(ip: string): Uint8Array | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!/^\d{1,3}$/.test(parts[i]!) || n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

function parseIpv6Bytes(ip: string): Uint8Array | null {
  const clean = ip.split("%")[0]!.toLowerCase();
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Bytes(tok);
        if (v4 === null) return null;
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };
  const left = parseSide(halves[0]!);
  if (left === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const right = parseSide(halves[1]!);
    if (right === null || left.length + right.length >= 8) return null;
    groups = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[i * 2] = (groups[i]! >> 8) & 0xff;
    out[i * 2 + 1] = groups[i]! & 0xff;
  }
  return out;
}

/// Canonical byte-level IP equality (handles IPv6 zero-compression, leading zeros, and case differences).
export function sameIpAddress(a: string, b: string): boolean {
  if (a === b) return true;
  const fa = isIP(a.split("%")[0]!);
  const fb = isIP(b.split("%")[0]!);
  if (fa === 0 || fa !== fb) return false;
  const ba = fa === 4 ? parseIpv4Bytes(a) : parseIpv6Bytes(a);
  const bb = fb === 4 ? parseIpv4Bytes(b) : parseIpv6Bytes(b);
  if (ba === null || bb === null || ba.length !== bb.length) return false;
  for (let i = 0; i < ba.length; i++) {
    if (ba[i] !== bb[i]) return false;
  }
  return true;
}

/// Resolves `hostname` via UDP to `dnsServer:53` using a socket explicitly bound to `sourceIp` (no fallback to system DNS).
export function resolveBoundDns(hostname: string, sourceIp: string, dnsServer: string, timeoutMs = 5_000): Promise<{ address: string; family: 4 | 6 }> {
  const ipFamily = isIP(sourceIp);
  const dnsFamily = isIP(dnsServer);
  if (ipFamily !== 4 && ipFamily !== 6) return Promise.reject(new Error(`invalid source_ip: ${sourceIp}`));
  if (dnsFamily !== 4 && dnsFamily !== 6) return Promise.reject(new Error(`invalid dns_server: ${dnsServer}`));
  if (ipFamily !== dnsFamily) return Promise.reject(new Error(`source_ip (${sourceIp}) and dns_server (${dnsServer}) address families do not match`));
  const qtype: 1 | 28 = ipFamily === 6 ? 28 : 1;
  const id = randomBytes(2).readUInt16BE(0);
  const packet = encodeDnsQuery(id, hostname, qtype);
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(dnsFamily === 6 ? "udp6" : "udp4");
    let settled = false;
    const sig = AbortSignal.timeout(timeoutMs);
    const onAbort = () => done(new Error(`bound DNS lookup timed out for ${hostname} via ${dnsServer}`));
    const done = (err: Error | null, res?: { address: string; family: 4 | 6 }) => {
      if (settled) return;
      settled = true;
      sig.removeEventListener("abort", onAbort);
      try { sock.close(); } catch {}
      if (err) reject(err);
      else resolve(res!);
    };
    sig.addEventListener("abort", onAbort, { once: true });
    sock.once("error", (err) => done(err));
    sock.on("message", (msg, rinfo) => {
      if (rinfo.port !== 53 || !sameIpAddress(rinfo.address, dnsServer)) return;
      const parsed = parseDnsAnswer(msg, id, qtype);
      if (parsed.kind === "ignore") return;
      if (parsed.kind === "rcode") {
        done(new Error(parsed.rcode === 0 ? `bound DNS returned no matching record for ${hostname}` : `bound DNS error rcode=${parsed.rcode} for ${hostname}`));
        return;
      }
      done(null, { address: parsed.address, family: ipFamily as 4 | 6 });
    });
    sock.bind({ address: sourceIp, port: 0 }, () => { // local-discovery: outbound UDP DNS client on ephemeral port 0 bound to configured sourceIp, for timeoutMs (<= 5 s)
      sock.send(packet, 53, dnsServer, (err) => {
        if (err) done(err);
      });
    });
  });
}

function nodeRequestResponse(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
  opts: https.RequestOptions,
): Promise<Response> {
  const parsed = new URL(url);
  const mod = parsed.protocol === "https:" ? https : http;
  return new Promise<Response>((resolve, reject) => {
    // Its length said, as fetch does (not chunked).
    const headers = init.body === undefined ? init.headers : { "content-length": String(Buffer.byteLength(init.body)), ...init.headers };
    const req = mod.request(url, { ...opts, method: init.method ?? "GET", headers, signal: init.signal }, (res) => {
      const answered = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const one of v) answered.append(k, one);
        else if (v !== undefined) answered.set(k, v);
      }
      const status = res.statusCode ?? 502;
      const body = BODILESS.includes(status) || init.method === "HEAD" ? (res.resume(), null) : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers: answered }));
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

const CONNECT_HEADER_END = Buffer.from("\r\n\r\n");

/// Executes an HTTP/HTTPS request strictly through an explicit upstream HTTP CONNECT proxy (zero local DNS, fail-closed).
async function fetchViaHttpConnectProxy(
  url: string,
  proxyUrl: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; connectTimeoutMs?: number },
): Promise<Response> {
  if (!isValidPoolProxyUrl(proxyUrl)) {
    throw new Error(`invalid pool egress proxy URL: ${redactProxyUrlForError(proxyUrl)}`);
  }
  const target = new URL(url);
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
  const proxyPort = proxy.port !== "" ? Number(proxy.port) : 80;
  const targetHost = target.hostname.replace(/^\[|\]$/g, "");
  const isHttps = target.protocol === "https:";
  const targetPort = target.port !== "" ? Number(target.port) : isHttps ? 443 : 80;
  const authority = targetHost.includes(":") ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
  const authHeader =
    proxy.username !== "" || proxy.password !== ""
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`, "utf8").toString("base64")}`
      : undefined;

  const rawSocket = await new Promise<Socket>((resolve, reject) => {
    const connectSignal = init.signal ?? AbortSignal.timeout(init.connectTimeoutMs ?? CONNECT_HANDSHAKE_TIMEOUT_MS);
    if (connectSignal.aborted) {
      reject(
        init.signal !== undefined
          ? (connectSignal.reason instanceof Error ? connectSignal.reason : new Error("request aborted"))
          : new Error(`egress proxy ${redactProxyUrlForError(proxyUrl)} CONNECT handshake timed out`),
      );
      return;
    }
    let settled = false;
    const sock = netConnect({ host: proxyHost, port: proxyPort });
    let buf: Buffer = Buffer.alloc(0);
    const cleanup = () => {
      connectSignal.removeEventListener("abort", onAbort);
      sock.off("connect", onConnect);
      sock.off("data", onData);
      sock.off("error", onError);
      sock.off("close", onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };
    const onAbort = () =>
      fail(
        init.signal !== undefined
          ? (connectSignal.reason instanceof Error ? connectSignal.reason : new Error("request aborted"))
          : new Error(`egress proxy ${redactProxyUrlForError(proxyUrl)} CONNECT handshake timed out`),
      );
    const onError = (err: Error) => fail(new Error(`egress proxy ${redactProxyUrlForError(proxyUrl)} connection failed: ${err.message}`));
    const onClose = () => fail(new Error(`egress proxy ${redactProxyUrlForError(proxyUrl)} closed before CONNECT established`));
    const onConnect = () => {
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
      if (authHeader !== undefined) lines.push(`Proxy-Authorization: ${authHeader}`);
      lines.push("", "");
      sock.write(lines.join("\r\n"));
    };
    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(CONNECT_HEADER_END);
      if (idx < 0) {
        if (buf.length > 16 * 1024) fail(new Error(`egress proxy ${redactProxyUrlForError(proxyUrl)} response header too large`));
        return;
      }
      const firstLine = buf.subarray(0, idx).toString("latin1").split("\r\n")[0] ?? "";
      if (!/^HTTP\/1\.[01]\s+200(?:\s|$)/.test(firstLine)) {
        fail(new Error(`egress proxy ${redactProxyUrlForError(proxyUrl)} rejected CONNECT (${firstLine || "empty response"})`));
        return;
      }
      settled = true;
      cleanup();
      const trailing = buf.subarray(idx + 4);
      if (trailing.length > 0) sock.unshift(trailing);
      resolve(sock);
    };
    connectSignal.addEventListener("abort", onAbort, { once: true });
    sock.once("connect", onConnect);
    sock.on("data", onData);
    sock.once("error", onError);
    sock.once("close", onClose);
  });

  const conn: Socket = isHttps
    ? tls.connect({
        socket: rawSocket,
        servername: isIP(targetHost) === 0 ? targetHost : undefined,
      })
    : rawSocket;

  const oneShotAgent = new (isHttps ? https.Agent : http.Agent)({ keepAlive: false });
  oneShotAgent.createConnection = () => conn;
  return nodeRequestResponse(url, init, {
    agent: oneShotAgent,
  });
}

/// `fetch` for a request the station makes on a profile's behalf to its model's service:
/// when an explicit `proxyUrl` is given or the active profile (or its `share.id` on consumer stations) has an
/// `account_egress` / `loginEgressOverrides` entry whose optional `hosts` filter matches the target host,
/// routes via `proxy_url` (explicit HTTP CONNECT, zero local DNS, fail-closed) or binds `source_ip` (and optional
/// `dns_server`), failing closed under `egress_strict` without falling back to the default NIC;
/// otherwise routes through `agentEnv` proxy when set, else `fetch`.
export async function profileFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "manual"; profileId?: string; shareId?: string; poolBorrowed?: boolean; proxyUrl?: string; connectTimeoutMs?: number } = {}): Promise<Response> {
  if (init.proxyUrl !== undefined) {
    return fetchViaHttpConnectProxy(url, init.proxyUrl, init);
  }
  const pid = init.profileId ?? profileEgressStore.getStore();
  if (pid !== undefined) {
    const route = resolvePoolEgress(pid, init.shareId, init.poolBorrowed);
    if (route.kind === "refused") {
      throw new Error(route.reason);
    }
    if (route.kind === "proxy") {
      const parsed = new URL(url);
      const rawHost = parsed.hostname.replace(/^\[|\]$/g, "");
      if (poolEgressHostMatches(rawHost, route.hosts)) {
        return fetchViaHttpConnectProxy(url, route.proxyUrl, init);
      }
    }
    if (route.kind === "bind") {
      const parsed = new URL(url);
      const rawHost = parsed.hostname.replace(/^\[|\]$/g, "");
      if (poolEgressHostMatches(rawHost, route.hosts)) {
        const family = isIP(route.sourceIp) === 6 ? 6 : 4;
        const dnsServer = route.dnsServer;
        const hostFamily = isIP(rawHost);
        if (hostFamily !== 0 && hostFamily !== family) {
          throw new Error(`target IP literal (${rawHost}) does not match source_ip (${route.sourceIp}) address family`);
        }
        const lookup: https.RequestOptions["lookup"] =
          dnsServer !== undefined && isIP(rawHost) === 0
            ? (hostname, _options, callback) => {
                resolveBoundDns(hostname, route.sourceIp, dnsServer).then(
                  (r) => (callback as any)(null, r.address, r.family),
                  (err) => (callback as any)(err),
                );
              }
            : undefined;
        return nodeRequestResponse(url, init, {
          localAddress: route.sourceIp,
          family,
          agent: false,
          ...(lookup !== undefined ? { lookup } : {}),
        });
      }
    }
  }
  const agent = url.startsWith("https:") ? proxyAgent(keepLocal(agentEnv())) : null;
  if (agent === null) return fetch(url, init);
  return nodeRequestResponse(url, init, { agent });
}
