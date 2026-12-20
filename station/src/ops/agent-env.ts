// The variables a station's owners set for everything it starts for its agents (config.json `agentEnv`):
// an HTTP proxy the machine's network needs, mostly. They go to the runtimes (Claude Code, Codex, dsh), the logins
// (profiles' and the machine's command-line tools'), the CLI checks and the agents' background jobs, over the
// station's own environment and under a profile's variables. With a proxy among them the station's requests on a
// profile's behalf (a Claude login renewed, an allowance asked) go through it too; its own (still.fail cloud, Slack, the
// relays) never do, so a wrong proxy does not shut its pages out of the place it is fixed from.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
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

/// The station's own variables, never given to what it starts: `STILLFAIL_MESH_FRONT` names the launcher's front, whose
/// socket binds the station's iroh endpoint, and a test an agent runs that found it took the station off the mesh.
export const STATION_INTERNAL = ["STILLFAIL_MESH_FRONT"];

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
  account_egress?: Record<string, { source_ip: string; dns_server?: string; hosts?: string[] }>;
  egress_strict?: boolean;
};

export type PoolEgressRoute =
  | { kind: "default" }
  | { kind: "bind"; sourceIp: string; dnsServer?: string; hosts: string[] }
  | { kind: "refused"; reason: string };

export type PoolEgressTcpProxyEnsurer = (sourceIp: string, hosts: readonly string[]) => Promise<string>;
export type PoolLoginEgress = { sourceIp: string; dnsServer?: string };

let poolEgressSource: () => PoolEgressConfig | null = () => null;
let poolEgressTcpProxyEnsurer: PoolEgressTcpProxyEnsurer | null = null;
const profileEgressStore = new AsyncLocalStorage<string>();
const pendingPoolEgress = new Map<string, PoolLoginEgress>();

/// Registers where pool egress config is read from (wired by `Sharing`; tests set their own).
export function readPoolEgressFrom(fn: () => PoolEgressConfig | null): void {
  poolEgressSource = fn;
}

/// Registers the lazy loopback TCP CONNECT egress proxy ensurer (wired by `AgentsLive`; keeps `agent-env.ts` free of `effect`).
export function setPoolEgressTcpProxyEnsurer(fn: PoolEgressTcpProxyEnsurer | null): void {
  poolEgressTcpProxyEnsurer = fn;
}

/// Ensures a loopback TCP CONNECT proxy bound to `sourceIp` (fail-closed if unavailable or bind fails).
export async function ensurePoolEgressProxyUrl(sourceIp: string, hosts: readonly string[] = []): Promise<string> {
  if (poolEgressTcpProxyEnsurer === null) {
    throw new Error(`pool egress TCP proxy unavailable for source_ip=${sourceIp}`);
  }
  return poolEgressTcpProxyEnsurer(sourceIp, hosts);
}

/// Registers a provisional/fallback egress binding for a freshly signed-in (or re-signed-in) pool profile
/// so immediate post-login checks (`afterSignIn`, `/api/oauth/profile`, `/v1/models`, quota fetch) bind to
/// `sourceIp` before Console delivers `PUT /v1/pool/config` with `account_egress`.
export function registerPendingPoolEgress(profileId: string, egress: PoolLoginEgress): void {
  if (!profileId || isIP(egress.sourceIp) === 0) return;
  const dnsServer = egress.dnsServer && isIP(egress.dnsServer) !== 0 ? egress.dnsServer : undefined;
  pendingPoolEgress.set(profileId, { sourceIp: egress.sourceIp, ...(dnsServer !== undefined ? { dnsServer } : {}) });
}

/// Reconciles provisional login egress entries against the latest pool config: clears all entries when leaving
/// pool role and removes any profile now covered by explicit Console `account_egress`.
export function reconcilePendingPoolEgress(pool: PoolEgressConfig | null): void {
  if (pool === null || pool.role !== "pool") {
    pendingPoolEgress.clear();
    return;
  }
  const cfg = pool.account_egress;
  if (!cfg) return;
  for (const pid of pendingPoolEgress.keys()) {
    if (cfg[pid] !== undefined) pendingPoolEgress.delete(pid);
  }
}

/// Clears provisional login egress entries (all when `profileId` is omitted).
export function clearPendingPoolEgress(profileId?: string): void {
  if (profileId === undefined) pendingPoolEgress.clear();
  else pendingPoolEgress.delete(profileId);
}

/// Runs `fn` with `profileId` bound as the active profile for nested `profileFetch` calls.
export function withProfileEgress<T>(profileId: string, fn: () => T): T {
  return profileEgressStore.run(profileId, fn);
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
/// Supports all roles (`pool`, `consumer`, `none`).
export function resolvePoolEgress(profileId: string, shareId?: string, poolBorrowed?: boolean): PoolEgressRoute {
  const pool = poolEgressSource();
  const effectiveShareId = shareId && shareId !== "" ? shareId : profileShareIdFromConfig(profileId);
  const keys = [profileId];
  if (effectiveShareId && effectiveShareId !== profileId) keys.push(effectiveShareId);
  if (pool !== null) {
    for (const k of keys) {
      if (!k) continue;
      const entry = pool.account_egress?.[k];
      if (entry !== undefined && typeof entry.source_ip === "string" && isIP(entry.source_ip) !== 0) {
        const dnsServer = typeof entry.dns_server === "string" && isIP(entry.dns_server) !== 0 ? entry.dns_server : undefined;
        const hosts = Array.isArray(entry.hosts) ? entry.hosts.filter((h): h is string => typeof h === "string" && h.length > 0) : [];
        return { kind: "bind", sourceIp: entry.source_ip, ...(dnsServer !== undefined ? { dnsServer } : {}), hosts };
      }
    }
  }
  if (pool === null || pool.role === "pool") {
    for (const k of keys) {
      if (!k) continue;
      const pending = pendingPoolEgress.get(k);
      if (pending !== undefined && isIP(pending.sourceIp) !== 0) {
        return { kind: "bind", sourceIp: pending.sourceIp, ...(pending.dnsServer !== undefined ? { dnsServer: pending.dnsServer } : {}), hosts: [] };
      }
    }
  }
  if (pool === null) return { kind: "default" };
  if (pool.egress_strict === true) {
    if (pool.role === "consumer") {
      const isBorrowed =
        poolBorrowed !== undefined ? poolBorrowed : isPoolBorrowedProfile(profileFromConfig(profileId));
      if (!isBorrowed) return { kind: "default" };
    }
    return { kind: "refused", reason: `egress_strict: pool profile ${profileId || effectiveShareId || ""} has no source_ip configured` };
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

/// Applies the loopback TCP egress proxy URL to a pool login CLI child environment:
/// binds `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` (upper and lower case) and strips `NO_PROXY`/`no_proxy`
/// down to loopback (`127.0.0.1,localhost,::1`) so OAuth loopback callbacks stay direct while no external
/// provider domain can bypass the proxy.
export function applyPoolEgressLoginProxyEnv(
  env: Record<string, string>,
  proxyUrl: string,
): Record<string, string> {
  const next = applyPoolEgressProxyEnv(env, proxyUrl, []);
  next.HTTP_PROXY = proxyUrl;
  next.http_proxy = proxyUrl;
  next.ALL_PROXY = proxyUrl;
  next.all_proxy = proxyUrl;
  return next;
}

/// Resolves pool egress for a CLI launch profile, returning the profile unchanged for `default`,
/// throwing fail-closed for `refused`, or returning a shallow copy with loopback TCP proxy env attached for `bind`.
export async function withPoolEgressProfile<T extends { id: string; [key: string]: unknown }>(
  profile: T,
  ensureProxy: PoolEgressTcpProxyEnsurer | null = poolEgressTcpProxyEnsurer,
): Promise<T> {
  const share = isObject(profile.share) ? profile.share : undefined;
  const shareId = typeof share?.id === "string" ? share.id : undefined;
  const route = resolvePoolEgress(profile.id, shareId, isPoolBorrowedProfile(profile));
  if (route.kind === "default") return profile;
  if (route.kind === "refused") throw new Error(route.reason);
  if (ensureProxy === null) throw new Error(`pool egress TCP proxy unavailable for source_ip=${route.sourceIp}`);
  const proxyUrl = await ensureProxy(route.sourceIp, route.hosts);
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

/// `fetch` for a request the station makes on a profile's behalf to its model's service:
/// when the active profile (or its `share.id` on consumer stations) has an `account_egress` binding whose optional
/// `hosts` filter matches the target host, binds the outbound socket to `source_ip` (and optionally resolves DNS via
/// `dns_server` over `source_ip`), failing closed under `egress_strict` without falling back to the default NIC;
/// otherwise routes through `agentEnv` proxy when set, else `fetch`.
export async function profileFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "manual"; profileId?: string; shareId?: string; poolBorrowed?: boolean; egress?: PoolLoginEgress } = {}): Promise<Response> {
  if (init.egress !== undefined) {
    const sourceIp = init.egress.sourceIp;
    const family = isIP(sourceIp);
    if (family !== 4 && family !== 6) {
      throw new Error(`invalid pool login egress source_ip: ${sourceIp}`);
    }
    const parsed = new URL(url);
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, "");
    const hostFamily = isIP(rawHost);
    if (hostFamily !== 0 && hostFamily !== family) {
      throw new Error(`target IP literal (${rawHost}) does not match source_ip (${sourceIp}) address family`);
    }
    const dnsServer = init.egress.dnsServer;
    const lookup: https.RequestOptions["lookup"] =
      dnsServer !== undefined && isIP(rawHost) === 0
        ? (hostname, _options, callback) => {
            resolveBoundDns(hostname, sourceIp, dnsServer).then(
              (r) => (callback as any)(null, r.address, r.family),
              (err) => (callback as any)(err),
            );
          }
        : undefined;
    return nodeRequestResponse(url, init, {
      localAddress: sourceIp,
      family,
      agent: false,
      ...(lookup !== undefined ? { lookup } : {}),
    });
  }
  const pid = init.profileId ?? profileEgressStore.getStore();
  if (pid !== undefined) {
    const route = resolvePoolEgress(pid, init.shareId, init.poolBorrowed);
    if (route.kind === "refused") {
      throw new Error(route.reason);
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
