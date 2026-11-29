// Dedicated one-shot client for `stillfail/rescue/1` (`station/native/rescue`):
// - Wire format: `[u32 BE header_len][JSON head][raw body bytes]` (1:1 with `station/native/rescue/src/proto.rs`).
// - NEVER shares `PeerCall` / connection pools; every call dials a fresh iroh connection with `givenUp`
//   cancellation and closes it in `finally`.
// - Fail-closed target resolution: workspace-scoped, refuses self/rig/unprotected peers, and re-verifies
//   the peer's domain-separated Ed25519 binding signature (`stationId -> rescueId`) before dialing.
//
// Synced 1:1 with `pion/station-main/packages/station_cloud/src/rescue_wire.pion` and
// `pion/station-main/packages/station_main/src/daemon_rescue_dial.pion`.
import type { Cloud } from "../cloud/state.ts";
import { UNPROTECTED } from "../cloud/state.ts";
import type { Addr, Endpoint, Stream } from "../mesh/endpoint.ts";
import { sameUrl } from "../mesh/ways.ts";
import { wall } from "../ops/fibers.ts";
import { rescuePlatformKey } from "../platform/text.ts";
import { sha256, verifyRescueFeed } from "../../../shared/release-signed.ts";
import { type RescuePeerCache, isValidRescueNodeId, verifyRescueBinding } from "./trust.ts";

export { rescuePlatformKey };

export const RESCUE_ALPN = Buffer.from("stillfail/rescue/1");
export const MAX_REQ_HEADER_BYTES = 1024 * 1024;
export const MAX_RESP_HEADER_BYTES = 4 * 1024 * 1024;
export const MAX_REQ_BODY_BYTES = 64 * 1024 * 1024;
export const MAX_RESP_BODY_BYTES = 4 * 1024 * 1024;

export const RESCUE_DEFAULT_TIMEOUT_MS = 30_000;
export const RESCUE_PING_TIMEOUT_MS = 2_000;
export const RESCUE_PRIMARY_CHECK_MS = 2_000;
export const RESCUE_MAX_TIMEOUT_MS = 120_000;
export const RESCUE_CONNECT_MAX_MS = 10_000;
export const RESCUE_MAX_DIRECT_CANDIDATES = 4;
export const RESCUE_MIN_DIRECT_PORT = 1024;
export const RESCUE_MIN_PHASE_CONNECT_MS = 250;

export type RescueTimeoutBudgets = {
  connectMs: number;
  execMs: number;
  maxTotalMs: number;
};

export type RescueDialPath = "relay" | "direct";

export type DirectDialPolicy = {
  /// Loopback (`127.0.0.0/8`, `::1`) is rejected by default in production and allowed
  /// only when explicitly enabled for local loopback tests.
  allowLoopback?: boolean;
};

export type RejectedDirectCandidate = {
  raw: string;
  reason: string;
};

export type DirectCandidateValidation = {
  accepted: string[];
  rejected: RejectedDirectCandidate[];
};

export type RescueConnectPlan = {
  relayConnectMs: number;
  directConnectMs: number;
};

export type RescueDialOptions = {
  directPolicy?: DirectDialPolicy;
  onPath?: (info: {
    path: RescueDialPath;
    fallback: boolean;
    rejectedDirect?: RejectedDirectCandidate[];
  }) => void;
};

/// Splits a rescue call timeout into independent connect and post-connect execution/read budgets,
/// bounded by `RESCUE_MAX_TIMEOUT_MS`. Prevents a slow cross-border cold QUIC dial / relay lookup
/// from consuming the execution and stream-read deadline for `ping` (2 s) or `exec` calls while
/// still failing fast (`<= RESCUE_CONNECT_MAX_MS`) when the target is unreachable.
export function splitRescueBudgets(timeoutMs = RESCUE_DEFAULT_TIMEOUT_MS): RescueTimeoutBudgets {
  const finiteMs = Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : RESCUE_DEFAULT_TIMEOUT_MS;
  const execMs = Math.max(500, Math.min(finiteMs, RESCUE_MAX_TIMEOUT_MS));
  const connectMs = Math.min(execMs, RESCUE_CONNECT_MAX_MS);
  const maxTotalMs = Math.min(RESCUE_MAX_TIMEOUT_MS, connectMs + execMs);
  return { connectMs, execMs, maxTotalMs };
}

/// Splits the connect budget between Phase 1 (relay) and Phase 2 (direct fallback).
/// When no validated direct candidates exist, relay receives 100% of `connectMs`
/// (exact `W1-C1` backward-compatible behavior).
export function planRescueConnectBudgets(connectMs: number, hasDirectCandidates: boolean): RescueConnectPlan {
  const bounded = Number.isFinite(connectMs) && connectMs > 0 ? Math.floor(connectMs) : 0;
  if (!hasDirectCandidates || bounded === 0) {
    return { relayConnectMs: bounded, directConnectMs: 0 };
  }
  const relayConnectMs = Math.min(bounded, Math.max(RESCUE_MIN_PHASE_CONNECT_MS, Math.floor((bounded * 6) / 10)));
  return { relayConnectMs, directConnectMs: Math.max(0, bounded - relayConnectMs) };
}

function parseStrictPort(portStr: string): { port: number } | { error: string } {
  if (portStr.length === 0 || portStr.length > 5 || !/^[0-9]+$/.test(portStr)) {
    return { error: "invalid port" };
  }
  if (portStr.length > 1 && portStr.startsWith("0")) {
    return { error: "non-canonical port rejected" };
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return { error: "invalid port" };
  }
  if (port === 0) return { error: "port 0 rejected" };
  if (port < RESCUE_MIN_DIRECT_PORT) return { error: "privileged port rejected" };
  return { port };
}

function parseStrictIpv4(host: string): { octets: [number, number, number, number] } | { error: string } {
  const parts = host.split(".");
  if (parts.length !== 4) return { error: "invalid literal ip:port" };
  const octets: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const p = parts[i]!;
    if (p.length === 0 || p.length > 3 || !/^[0-9]+$/.test(p)) {
      return { error: "invalid literal ip:port" };
    }
    if (p.length > 1 && p.startsWith("0")) {
      return { error: "non-canonical ipv4 encoding rejected" };
    }
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return { error: "invalid literal ip:port" };
    }
    octets[i] = n;
  }
  return { octets };
}

function parseStrictIpv6Groups(host: string): { groups: number[] } | { error: string } {
  if (host.length === 0 || host.includes(".") || host.includes("%")) {
    // Rejects dotted IPv4-mapped forms like `::ffff:169.254.169.254` and zone IDs outright.
    if (host.includes(".")) return { error: "ipv4-mapped/compatible ipv6 address rejected" };
    return { error: "invalid literal ip:port" };
  }
  const halves = host.split("::");
  if (halves.length > 2) return { error: "invalid literal ip:port" };
  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (tok.length === 0 || tok.length > 4 || !/^[0-9a-fA-F]+$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };
  const left = parseSide(halves[0]!);
  if (left === null) return { error: "invalid literal ip:port" };
  if (halves.length === 1) {
    if (left.length !== 8) return { error: "invalid literal ip:port" };
    return { groups: left };
  }
  const right = parseSide(halves[1]!);
  if (right === null) return { error: "invalid literal ip:port" };
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return { error: "invalid literal ip:port" };
  return { groups: [...left, ...Array<number>(missing).fill(0), ...right] };
}

function formatCanonicalIpv6(groups: number[]): string {
  return groups.map((g) => g.toString(16)).join(":");
}

/// Validates direct-dial candidate addresses fail-closed against SSRF, bogon, cloud metadata,
/// loopback (unless explicitly enabled for local tests), IPv4-mapped IPv6, privileged ports,
/// and candidate-count amplification rules.
/// 1:1 parity with Rust `station/native/rescue/src/direct.rs` and Pion `daemon_rescue_dial.pion`.
export function validateDirectDialCandidates(
  raw: readonly string[] | undefined,
  policy: DirectDialPolicy = {},
): DirectCandidateValidation {
  if (!raw || raw.length === 0) {
    return { accepted: [], rejected: [] };
  }
  if (raw.length > RESCUE_MAX_DIRECT_CANDIDATES) {
    return {
      accepted: [],
      rejected: [{ raw: `(${raw.length} candidates)`, reason: "too many direct candidates" }],
    };
  }
  const allowLoopback = policy.allowLoopback === true;
  const accepted: string[] = [];
  const rejected: RejectedDirectCandidate[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      item.length > 64 ||
      /[\s\x00-\x1f\x7f]/.test(item) ||
      item.includes("://") ||
      item.includes("/") ||
      item.includes("%")
    ) {
      rejected.push({ raw: String(item ?? ""), reason: "malformed candidate syntax" });
      continue;
    }

    if (item.startsWith("[")) {
      const closeIdx = item.indexOf("]:");
      if (closeIdx < 1) {
        rejected.push({ raw: item, reason: "invalid literal ip:port" });
        continue;
      }
      const host = item.slice(1, closeIdx);
      const portStr = item.slice(closeIdx + 2);
      const pRes = parseStrictPort(portStr);
      if ("error" in pRes) {
        rejected.push({ raw: item, reason: pRes.error });
        continue;
      }
      const gRes = parseStrictIpv6Groups(host);
      if ("error" in gRes) {
        rejected.push({ raw: item, reason: gRes.error });
        continue;
      }
      const g = gRes.groups;
      const isUnspecified = g.every((x) => x === 0);
      if (isUnspecified) {
        rejected.push({ raw: item, reason: "unspecified address rejected" });
        continue;
      }
      const isLoopback = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1;
      if (isLoopback) {
        if (!allowLoopback) {
          rejected.push({ raw: item, reason: "loopback address rejected" });
          continue;
        }
      } else {
        const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
        const isV4Compat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
        if (isV4Mapped || isV4Compat) {
          rejected.push({ raw: item, reason: "ipv4-mapped/compatible ipv6 address rejected" });
          continue;
        }
        if ((g[0]! & 0xffc0) === 0xfe80) {
          rejected.push({ raw: item, reason: "link-local/metadata address rejected" });
          continue;
        }
        if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
          rejected.push({ raw: item, reason: "cloud metadata address rejected" });
          continue;
        }
        if ((g[0]! & 0xff00) === 0xff00) {
          rejected.push({ raw: item, reason: "multicast address rejected" });
          continue;
        }
      }
      const canon = `[${formatCanonicalIpv6(g)}]:${pRes.port}`;
      if (!seen.has(canon)) {
        seen.add(canon);
        accepted.push(item);
      }
      continue;
    }

    const colon = item.lastIndexOf(":");
    if (colon <= 0) {
      rejected.push({ raw: item, reason: "invalid literal ip:port" });
      continue;
    }
    const host = item.slice(0, colon);
    if (host.includes(":")) {
      rejected.push({ raw: item, reason: "unbracketed ipv6 rejected" });
      continue;
    }
    const portStr = item.slice(colon + 1);
    const pRes = parseStrictPort(portStr);
    if ("error" in pRes) {
      rejected.push({ raw: item, reason: pRes.error });
      continue;
    }
    const v4Res = parseStrictIpv4(host);
    if ("error" in v4Res) {
      rejected.push({ raw: item, reason: v4Res.error });
      continue;
    }
    const [a, b, c, d] = v4Res.octets;
    if (a === 0) {
      rejected.push({ raw: item, reason: "unspecified address rejected" });
      continue;
    }
    if (a === 127) {
      if (!allowLoopback) {
        rejected.push({ raw: item, reason: "loopback address rejected" });
        continue;
      }
    } else if (a === 169 && b === 254) {
      rejected.push({ raw: item, reason: "link-local/metadata address rejected" });
      continue;
    } else if (a === 100 && b === 100 && c === 100 && d === 200) {
      rejected.push({ raw: item, reason: "cloud metadata address rejected" });
      continue;
    } else if (a >= 224 && a <= 239) {
      rejected.push({ raw: item, reason: "multicast address rejected" });
      continue;
    } else if (a >= 240) {
      rejected.push({ raw: item, reason: "reserved/broadcast address rejected" });
      continue;
    }
    const canon = `${a}.${b}.${c}.${d}:${pRes.port}`;
    if (!seen.has(canon)) {
      seen.add(canon);
      accepted.push(canon);
    }
  }

  return { accepted, rejected };
}

/// True for rescue actions that mutate host state or run arbitrary commands.
/// Read-only diagnostics (`ping`, `diag`, `file_stat`, `file_read`) and signed slow-channel rescue
/// upgrades (`upgrade_rescue`, which target the rescue daemon itself and verify Ed25519 + SHA-256
/// + `--self-check` on the target) return false so they are not blocked by the primary-liveness guard.
export function isRescueMutatingAction(action: string): boolean {
  return (
    action === "exec" ||
    action === "file_write" ||
    action === "rollback_app" ||
    action === "service" ||
    action === "config_patch" ||
    action === "kill_front"
  );
}

export type RescueWireRequest = {
  op: string;
  args: Record<string, unknown>;
  body?: Buffer;
};

export type RescueResponseHead = {
  ok: boolean;
  result?: unknown;
  error?: string;
  bodyLen?: number;
};

export type RescueWireResponse = {
  head: RescueResponseHead;
  body: Buffer;
  dialPath?: RescueDialPath;
};

export type RescueDialFn = (
  addr: Addr,
  req: RescueWireRequest,
  timeoutMs: number,
) => Promise<RescueWireResponse>;

export type ResolvedRescueTarget = {
  stationId: string;
  name: string;
  rescueId: string;
  addr: Addr;
};

export type ParsedRescueCall = {
  action: string;
  op: string;
  args: Record<string, unknown>;
  body: Buffer;
  timeoutMs: number;
  force: boolean;
  reason?: string;
  allowDowngrade?: boolean;
};

/// Encodes a `stillfail/rescue/1` request frame: `[u32 BE headLen][JSON head][body]`.
export function encodeRescueRequest(req: RescueWireRequest): Buffer {
  const body = req.body ?? Buffer.alloc(0);
  if (body.length > MAX_REQ_BODY_BYTES) {
    throw new Error(`rescue request body exceeds ${MAX_REQ_BODY_BYTES} bytes`);
  }
  const headJson = JSON.stringify({
    op: req.op,
    args: req.args ?? {},
    bodyLen: body.length,
  });
  const headBytes = Buffer.from(headJson, "utf8");
  if (headBytes.length === 0 || headBytes.length > MAX_REQ_HEADER_BYTES) {
    throw new Error(`rescue request header exceeds ${MAX_REQ_HEADER_BYTES} bytes`);
  }
  const out = Buffer.allocUnsafe(4 + headBytes.length + body.length);
  out.writeUInt32BE(headBytes.length, 0);
  headBytes.copy(out, 4);
  if (body.length > 0) body.copy(out, 4 + headBytes.length);
  return out;
}

/// Decodes a complete `stillfail/rescue/1` response buffer.
export function decodeRescueResponse(raw: Buffer): RescueWireResponse {
  if (raw.length < 4) throw new Error("truncated rescue response length prefix");
  const headLen = raw.readUInt32BE(0);
  if (headLen === 0 || headLen > MAX_RESP_HEADER_BYTES) {
    throw new Error(`invalid rescue response header length: ${headLen}`);
  }
  if (raw.length < 4 + headLen) throw new Error("truncated rescue response header");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.subarray(4, 4 + headLen).toString("utf8"));
  } catch (e) {
    throw new Error(`invalid rescue response JSON: ${(e as Error).message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("rescue response header must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.ok !== "boolean") throw new Error("rescue response header missing boolean ok");
  const bodyLen = typeof obj.bodyLen === "number" && Number.isInteger(obj.bodyLen) && obj.bodyLen >= 0 ? obj.bodyLen : 0;
  if (bodyLen > MAX_RESP_BODY_BYTES) {
    throw new Error(`rescue response body too large: ${bodyLen}`);
  }
  if (raw.length < 4 + headLen + bodyLen) {
    throw new Error(`truncated rescue response body: expected ${bodyLen}, got ${raw.length - 4 - headLen}`);
  }
  const body = Buffer.from(raw.subarray(4 + headLen, 4 + headLen + bodyLen));
  const head: RescueResponseHead = {
    ok: obj.ok,
    ...(obj.result !== undefined ? { result: obj.result } : {}),
    ...(typeof obj.error === "string" ? { error: obj.error } : {}),
    ...(bodyLen > 0 ? { bodyLen } : {}),
  };
  return { head, body };
}

async function readRescueStream(stream: Stream, deadlineAtMs: number): Promise<RescueWireResponse> {
  const chunks: Buffer[] = [];
  let total = 0;
  let headLen: number | null = null;
  let expectedTotal: number | null = null;

  const needRemainingMs = () => {
    const rem = deadlineAtMs - wall.now();
    if (rem <= 0) throw new Error("rescue request timed out");
    return rem;
  };

  while (true) {
    if (expectedTotal !== null && total >= expectedTotal) break;
    const chunk = await wall.within(needRemainingMs(), stream.read(), "rescue stream read timed out");
    if (chunk === null) break;
    if (chunk.length === 0) continue;
    total += chunk.length;
    if (total > 4 + MAX_RESP_HEADER_BYTES + MAX_RESP_BODY_BYTES) {
      throw new Error("rescue response exceeded maximum frame size");
    }
    chunks.push(chunk);
    if (headLen === null && total >= 4) {
      const merged = Buffer.concat(chunks, total);
      headLen = merged.readUInt32BE(0);
      if (headLen === 0 || headLen > MAX_RESP_HEADER_BYTES) {
        throw new Error(`invalid rescue response header length: ${headLen}`);
      }
      chunks.length = 0;
      chunks.push(merged);
    }
    if (headLen !== null && expectedTotal === null && total >= 4 + headLen) {
      const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
      let headObj: Record<string, unknown>;
      try {
        headObj = JSON.parse(merged.subarray(4, 4 + headLen).toString("utf8")) as Record<string, unknown>;
      } catch (e) {
        throw new Error(`invalid rescue response JSON: ${(e as Error).message}`);
      }
      const bodyLen = typeof headObj?.bodyLen === "number" && Number.isInteger(headObj.bodyLen) && headObj.bodyLen >= 0
        ? headObj.bodyLen
        : 0;
      if (bodyLen > MAX_RESP_BODY_BYTES) throw new Error(`rescue response body too large: ${bodyLen}`);
      expectedTotal = 4 + headLen + bodyLen;
      chunks.length = 0;
      chunks.push(merged);
    }
  }
  const full = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  return decodeRescueResponse(full);
}

async function connectRescueVerified(
  endpoint: Endpoint,
  addr: Addr,
  expectedRescueId: string,
  budgetMs: number,
  label: string,
): Promise<Awaited<ReturnType<Endpoint["connect"]>>> {
  let triggerGiveUp!: () => void;
  const givenUp = new Promise<void>((resolve) => {
    triggerGiveUp = resolve;
  });
  // timer: one-shot rescue connect handshake deadline
  const cancelConnectTimer = wall.after(budgetMs, () => triggerGiveUp());
  try {
    const conn = await wall.within(
      budgetMs,
      endpoint.connect(addr, RESCUE_ALPN, [], givenUp),
      `rescue ${label} dial timed out after ${budgetMs} ms`,
    );
    cancelConnectTimer();
    const remote = conn.remoteId().toLowerCase();
    if (remote !== expectedRescueId.toLowerCase()) {
      try {
        conn.close(403, "rescue-id-mismatch");
      } catch {
        // ignore close error on mismatched peer
      }
      throw new Error("rescue peer EndpointId mismatch");
    }
    return conn;
  } finally {
    cancelConnectTimer();
    triggerGiveUp();
  }
}

/// Dials a target `stillfail-rescue` daemon on a dedicated one-shot iroh connection (`stillfail/rescue/1`),
/// never sharing `PeerCall` connection pools. Splits the connect handshake budget from the post-connect
/// execution/read budget via `splitRescueBudgets`, validates any direct-dial `addr.ips` candidates fail-closed
/// against SSRF/bogon/amplification rules before touching the endpoint, attempts relay primary first, and
/// falls back at most once to direct QUIC dialing authenticated against `addr.id` within the remaining
/// connect budget. Always closes the connection in `finally`.
export async function dialRescueOnce(
  endpoint: Endpoint,
  addr: Addr,
  req: RescueWireRequest,
  timeoutMs = RESCUE_DEFAULT_TIMEOUT_MS,
  options: RescueDialOptions = {},
): Promise<RescueWireResponse> {
  if (!isValidRescueNodeId(addr.id)) {
    throw new Error("invalid rescue node id");
  }
  const validatedDirect = validateDirectDialCandidates(addr.ips, options.directPolicy);
  const hasDirect = validatedDirect.accepted.length > 0;
  const hasExplicitEmptyRelays = Array.isArray(addr.relays) && addr.relays.length === 0;
  if (addr.ips && addr.ips.length > 0 && !hasDirect && (hasExplicitEmptyRelays || addr.relays === undefined)) {
    const reasons = validatedDirect.rejected.map((r) => r.reason).join(", ");
    throw new Error(`all direct dial candidates rejected: ${reasons}`);
  }

  const budgets = splitRescueBudgets(timeoutMs);
  const startedAt = wall.now();
  const connectDeadlineAt = startedAt + budgets.connectMs;
  const totalDeadlineAt = startedAt + budgets.maxTotalMs;
  const frame = encodeRescueRequest(req);
  const plan = planRescueConnectBudgets(budgets.connectMs, hasDirect);

  let conn = null as Awaited<ReturnType<Endpoint["connect"]>> | null;
  let usedDirectFallback = false;
  let relayErr: Error | null = null;

  try {
    if (!hasExplicitEmptyRelays || !hasDirect) {
      const relayAddr: Addr = {
        id: addr.id,
        ...(addr.relays !== undefined ? { relays: addr.relays } : {}),
        ...(addr.disabledRelays !== undefined ? { disabledRelays: addr.disabledRelays } : {}),
        ips: [],
      };
      try {
        conn = await connectRescueVerified(endpoint, relayAddr, addr.id, Math.max(1, plan.relayConnectMs), "relay");
      } catch (err) {
        relayErr = err instanceof Error ? err : new Error(String(err));
        if (!hasDirect) {
          throw relayErr;
        }
      }
    }

    if (conn === null && hasDirect) {
      const remConnectMs = connectDeadlineAt - wall.now();
      if (remConnectMs <= 0) {
        throw relayErr ?? new Error(`rescue dial timed out after ${budgets.connectMs} ms`);
      }
      const directAddr: Addr = {
        id: addr.id,
        ips: validatedDirect.accepted,
        relays: [],
      };
      try {
        conn = await connectRescueVerified(endpoint, directAddr, addr.id, remConnectMs, "direct");
        usedDirectFallback = true;
      } catch (err) {
        const directErr = err instanceof Error ? err : new Error(String(err));
        if (relayErr !== null) {
          throw new Error(`relay failed (${relayErr.message}); direct fallback failed (${directErr.message})`);
        }
        throw directErr;
      }
    }

    if (conn === null) {
      throw relayErr ?? new Error("rescue dial failed");
    }

    const dialPath: RescueDialPath = usedDirectFallback ? "direct" : conn.via() === "direct" ? "direct" : "relay";
    options.onPath?.({
      path: dialPath,
      fallback: usedDirectFallback,
      ...(validatedDirect.rejected.length > 0 ? { rejectedDirect: validatedDirect.rejected } : {}),
    });

    const connectedAt = wall.now();
    const execDeadlineAt = Math.min(totalDeadlineAt, connectedAt + budgets.execMs);
    const stream = await wall.within(
      Math.max(1, execDeadlineAt - wall.now()),
      conn.openBi(),
      "rescue openBi timed out",
    );
    await wall.within(Math.max(1, execDeadlineAt - wall.now()), stream.write(frame), "rescue write timed out");
    await wall.within(Math.max(1, execDeadlineAt - wall.now()), stream.finish(), "rescue finish timed out");
    const resp = await readRescueStream(stream, execDeadlineAt);
    return { ...resp, dialPath };
  } finally {
    if (conn !== null) {
      try {
        conn.close(0, "rescue-done");
      } catch {
        // ignore close errors on already-closed connections
      }
    }
  }
}

export function mergeRescueRelays(
  liveRelays: string[],
  liveDisabled: string[],
  cachedRelays: string[],
  cachedDisabled: string[],
): { relays: string[]; disabledRelays: string[] } {
  const disabled: string[] = [];
  for (const u of [...liveDisabled, ...cachedDisabled]) {
    if (typeof u !== "string" || u.length === 0) continue;
    const norm = sameUrl(u);
    if (!disabled.some((x) => sameUrl(x) === norm)) disabled.push(u);
  }
  const relays: string[] = [];
  for (const u of [...liveRelays, ...cachedRelays]) {
    if (typeof u !== "string" || u.length === 0) continue;
    const norm = sameUrl(u);
    if (disabled.some((x) => sameUrl(x) === norm)) continue;
    if (!relays.some((x) => sameUrl(x) === norm)) relays.push(u);
  }
  return { relays, disabledRelays: disabled };
}

/// Fail-closed target resolution for `station_rescue` and `station_list` rescue probing:
/// - Scoped strictly to `workspace`.
/// - Refuses self, rigs (tasks-only stations), and safe-mode unprotected stations.
/// - Requires a cryptographically verified `stationId -> rescueId` binding in `RescuePeerCache`.
export async function resolveRescueTarget(
  cloud: Cloud,
  cache: RescuePeerCache,
  workspace: string,
  stationArg: string,
  addrFor: (stationId: string, workspace: string) => { relays: string[]; disabledRelays: string[]; ips?: string[] },
): Promise<ResolvedRescueTarget> {
  const named = stationArg.trim();
  if (named.length === 0) throw new Error("station is required (station_list lists them)");
  const m = cloud.membership(workspace);
  if (m === null || cloud.state === null || cloud.removed()) {
    throw new Error("station is not in this chat's workspace");
  }
  const selfId = cloud.state.station;
  if (named === selfId || named.toLowerCase() === (m.name || "").toLowerCase()) {
    throw new Error("station_rescue cannot target this station itself");
  }
  // Refuse rigs explicitly before peer lookup.
  const rigs = cloud.rigsNamed(workspace);
  const matchedRig = rigs.find((r) => r?.id === named || (typeof r?.name === "string" && r.name.toLowerCase() === named.toLowerCase()));
  if (matchedRig !== undefined) {
    throw new Error("station_rescue is refused for tasks-only stations (rigs)");
  }
  // Refuse unprotected stations explicitly under safe mode.
  const unprotected = cloud.unprotected(workspace);
  const matchedUnp = unprotected.find((p) => p?.id === named || (typeof p?.name === "string" && p.name.toLowerCase() === named.toLowerCase()));
  if (matchedUnp !== undefined) {
    throw new Error(UNPROTECTED);
  }

  await cache.load();
  const peers = (m.peers ?? []).filter((p) => typeof p?.id === "string" && p.id !== selfId);
  let stationId = "";
  let stationName = "";

  const exactId = peers.find((p) => p.id === named);
  if (exactId !== undefined) {
    stationId = exactId.id;
    stationName = typeof exactId.name === "string" && exactId.name.length > 0 ? exactId.name : stationId;
  } else {
    const byName = peers.filter((p) => typeof p.name === "string" && p.name.toLowerCase() === named.toLowerCase());
    if (byName.length > 1) {
      throw new Error(`more than one station is named ${named}: pass its station id`);
    }
    if (byName.length === 1) {
      stationId = byName[0]!.id;
      stationName = byName[0]!.name || stationId;
    } else if (isValidRescueNodeId(named)) {
      // Allow offline lookup ONLY if `named` is in this workspace's roster (checked above: not found -> refuse!).
      throw new Error(`no station ${named} in this chat's workspace`);
    } else {
      // Check cached names ONLY among current workspace peers (never cross-workspace!).
      const needle = String(named).toLowerCase();
      const cachedMatches = peers.filter((p) => {
        const entry = cache.get(p.id);
        return entry !== null && entry.name.toLowerCase() === needle;
      });
      if (cachedMatches.length === 1) {
        stationId = cachedMatches[0]!.id;
        stationName = cache.get(stationId)?.name || stationId;
      } else {
        throw new Error(`no station ${String(named)} in this chat's workspace`);
      }
    }
  }

  if (unprotected.some((p) => p?.id === stationId)) {
    throw new Error(UNPROTECTED);
  }

  const cached = cache.get(stationId);
  if (cached === null) {
    throw new Error(
      `no verified rescueId cached for ${stationName} (${stationId.slice(0, 12)}): that station must run stillfail-rescue and answer describe at least once before rescue is available`,
    );
  }
  if (!verifyRescueBinding(cached.stationId, cached.rescueId, cached.rescueBindSig)) {
    throw new Error(`cached rescueId binding signature for ${stationName} failed verification`);
  }

  const live = addrFor(stationId, workspace);
  const { relays, disabledRelays } = mergeRescueRelays(live.relays, live.disabledRelays, cached.relays, cached.disabledRelays);
  const validatedIps = validateDirectDialCandidates(live.ips);
  return {
    stationId,
    name: stationName,
    rescueId: cached.rescueId,
    addr: {
      id: cached.rescueId,
      ...(relays.length > 0 ? { relays } : {}),
      ...(disabledRelays.length > 0 ? { disabledRelays } : {}),
      ...(validatedIps.accepted.length > 0 ? { ips: validatedIps.accepted } : {}),
    },
  };
}

/// Validates `station_rescue` MCP tool arguments and maps them to `stillfail/rescue/1` wire ops.
export function parseRescueToolArgs(args: Record<string, unknown>): ParsedRescueCall {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  const rawTimeout = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms) ? Math.floor(args.timeout_ms) : RESCUE_DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.max(500, Math.min(rawTimeout, RESCUE_MAX_TIMEOUT_MS));
  const force = args.force === true;
  const rawReason = typeof args.reason === "string" ? args.reason.trim() : "";
  const reason = rawReason.length > 0 ? rawReason.slice(0, 512) : undefined;
  if (force && reason === undefined) {
    throw new Error("reason is required when force is true on station_rescue (recorded in rescue audit log)");
  }
  const withReason = (rpcArgs: Record<string, unknown>): Record<string, unknown> =>
    reason !== undefined ? { ...rpcArgs, reason } : rpcArgs;

  switch (action) {
    case "ping":
      return { action, op: "ping", args: withReason({}), body: Buffer.alloc(0), timeoutMs: Math.min(timeoutMs, 10_000), force, reason };
    case "diag":
      return { action, op: "diag", args: withReason({}), body: Buffer.alloc(0), timeoutMs, force, reason };
    case "exec": {
      const command = typeof args.command === "string" ? args.command : "";
      if (command.trim().length === 0) throw new Error("command is required for station_rescue exec");
      const rpcArgs: Record<string, unknown> = { command, timeoutMs };
      if (typeof args.cwd === "string" && args.cwd.trim().length > 0) rpcArgs.cwd = args.cwd.trim();
      return { action, op: "exec", args: withReason(rpcArgs), body: Buffer.alloc(0), timeoutMs: Math.min(RESCUE_MAX_TIMEOUT_MS, timeoutMs + 5_000), force, reason };
    }
    case "file_stat": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (path.length === 0) throw new Error("path is required for station_rescue file_stat");
      return { action, op: "file.stat", args: withReason({ path }), body: Buffer.alloc(0), timeoutMs, force, reason };
    }
    case "file_read": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (path.length === 0) throw new Error("path is required for station_rescue file_read");
      const rpcArgs: Record<string, unknown> = { path };
      if (typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0) rpcArgs.offset = args.offset;
      if (typeof args.max_bytes === "number" && Number.isInteger(args.max_bytes) && args.max_bytes > 0) rpcArgs.maxBytes = args.max_bytes;
      return { action, op: "file.read", args: withReason(rpcArgs), body: Buffer.alloc(0), timeoutMs, force, reason };
    }
    case "file_write": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (path.length === 0) throw new Error("path is required for station_rescue file_write");
      let body: Buffer;
      if (typeof args.content_base64 === "string") {
        body = Buffer.from(args.content_base64, "base64");
      } else if (typeof args.content === "string") {
        body = Buffer.from(args.content, "utf8");
      } else {
        throw new Error("content or content_base64 is required for station_rescue file_write");
      }
      const rpcArgs: Record<string, unknown> = { path };
      if (typeof args.mode === "number" && Number.isInteger(args.mode) && args.mode > 0) rpcArgs.mode = args.mode;
      return { action, op: "file.write", args: withReason(rpcArgs), body, timeoutMs, force, reason };
    }
    case "rollback_app":
      return { action, op: "control.rollback", args: withReason({}), body: Buffer.alloc(0), timeoutMs, force, reason };
    case "service": {
      const serviceAction = typeof args.service_action === "string" ? args.service_action.trim() : "";
      if (serviceAction !== "restart" && serviceAction !== "status") {
        throw new Error("service_action must be 'restart' or 'status' for station_rescue service");
      }
      return { action, op: "control.service", args: withReason({ action: serviceAction }), body: Buffer.alloc(0), timeoutMs, force, reason };
    }
    case "config_patch": {
      if (args.patch === null || typeof args.patch !== "object" || Array.isArray(args.patch)) {
        throw new Error("patch object is required for station_rescue config_patch");
      }
      return { action, op: "control.config_patch", args: withReason({ patch: args.patch }), body: Buffer.alloc(0), timeoutMs, force, reason };
    }
    case "kill_front":
      return { action, op: "control.kill_front", args: withReason({}), body: Buffer.alloc(0), timeoutMs, force, reason };
    case "upgrade_rescue": {
      const allowDowngrade = args.allow_downgrade === true;
      const upgradeTimeout =
        typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
          ? timeoutMs
          : 60_000;
      const rpcArgs: Record<string, unknown> = allowDowngrade ? { allowDowngrade: true } : {};
      return {
        action,
        op: "control.upgrade_rescue",
        args: withReason(rpcArgs),
        body: Buffer.alloc(0),
        timeoutMs: upgradeTimeout,
        force,
        reason,
        allowDowngrade,
      };
    }
    default:
      throw new Error("action must be one of ping, diag, exec, file_stat, file_read, file_write, rollback_app, service, config_patch, kill_front, upgrade_rescue");
  }
}

export type RescueFetchFn = (url: string, timeoutMs: number) => Promise<{ status: number; body: Buffer }>;

async function defaultRescueFetch(url: string, timeoutMs: number): Promise<{ status: number; body: Buffer }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_REQ_BODY_BYTES) {
    throw new Error(`rescue download exceeded ${MAX_REQ_BODY_BYTES} bytes (${url})`);
  }
  return { status: res.status, body: buf };
}

/// Orchestrates `station_rescue { action: "upgrade_rescue" }`:
/// 1. Dials `ping` on the target rescue daemon to discover its authoritative `{ os, arch }`.
/// 2. Fetches `<origin>/releases/rescue.json` and verifies its Ed25519 signature via `verifyRescueFeed`.
/// 3. Fetches `<origin>/releases/<build.file>` and verifies exact byte size and SHA-256.
/// 4. Pushes `{ manifest, allowDowngrade?, reason? }` + raw binary bytes via `control.upgrade_rescue`,
///    where the target daemon independently re-verifies Ed25519 + SHA-256 + `--self-check` and relaunches.
export async function executeRescueUpgrade(
  target: ResolvedRescueTarget,
  parsed: ParsedRescueCall,
  origin: string,
  dial: RescueDialFn,
  fetchFn: RescueFetchFn = defaultRescueFetch,
): Promise<Record<string, unknown>> {
  const base = origin.trim().replace(/\/+$/, "");
  if (base.length === 0) {
    throw new Error("station cloud origin is unavailable for upgrade_rescue");
  }
  const pingRes = await dial(target.addr, { op: "ping", args: {} }, 5_000);
  if (!pingRes.head.ok) {
    throw new Error(pingRes.head.error || "rescue ping failed before upgrade_rescue");
  }
  const pingResult = pingRes.head.result as Record<string, unknown> | undefined;
  const platform = rescuePlatformKey(pingResult?.os, pingResult?.arch);
  if (platform === null) {
    throw new Error(`unsupported rescue target platform: ${String(pingResult?.os ?? "")}/${String(pingResult?.arch ?? "")}`);
  }

  const feedUrl = `${base}/releases/rescue.json`;
  const feedRes = await fetchFn(feedUrl, 15_000);
  if (feedRes.status !== 200) {
    throw new Error(`failed to fetch ${feedUrl}: HTTP ${feedRes.status}`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(feedRes.body.toString("utf8"));
  } catch (e) {
    throw new Error(`invalid JSON in ${feedUrl}: ${(e as Error).message}`);
  }
  const verified = verifyRescueFeed(manifest);
  const build = verified.builds[platform];
  if (!build) {
    throw new Error(`rescue release ${verified.version} has no build for ${platform}`);
  }
  if (build.size > MAX_REQ_BODY_BYTES) {
    throw new Error(`rescue release ${verified.version} (${platform}) exceeds ${MAX_REQ_BODY_BYTES} bytes`);
  }

  const binUrl = `${base}/releases/${build.file}`;
  const binRes = await fetchFn(binUrl, Math.min(60_000, parsed.timeoutMs));
  if (binRes.status !== 200) {
    throw new Error(`failed to fetch ${binUrl}: HTTP ${binRes.status}`);
  }
  if (binRes.body.length !== build.size) {
    throw new Error(`rescue binary size mismatch for ${platform}: expected ${build.size}, got ${binRes.body.length}`);
  }
  const actualSha = sha256(binRes.body);
  if (actualSha !== build.sha256) {
    throw new Error(`rescue binary sha256 mismatch for ${platform}`);
  }

  const upgradeArgs: Record<string, unknown> = { ...parsed.args, manifest };
  const res = await dial(
    target.addr,
    { op: "control.upgrade_rescue", args: upgradeArgs, body: binRes.body },
    parsed.timeoutMs,
  );
  return formatRescueToolResult(parsed.action, target, res, { force: parsed.force, reason: parsed.reason });
}

export function formatRescueToolResult(
  action: string,
  target: ResolvedRescueTarget,
  res: RescueWireResponse,
  audit?: { force?: boolean; reason?: string },
): Record<string, unknown> {
  if (!res.head.ok) {
    throw new Error(res.head.error || `rescue ${action} failed`);
  }
  const base: Record<string, unknown> = {
    station: target.name,
    stationId: target.stationId,
    rescueId: target.rescueId,
    action,
    ...(audit?.force ? { force: true } : {}),
    ...(audit?.reason ? { reason: audit.reason } : {}),
    result: res.head.result ?? null,
  };
  if (res.body.length > 0) {
    // Check UTF-8 validity cleanly: round-trip check detects binary payloads without throwing.
    const text = res.body.toString("utf8");
    const isUtf8 = Buffer.from(text, "utf8").equals(res.body);
    if (isUtf8) {
      base.content = text;
    } else {
      base.contentBase64 = res.body.toString("base64");
    }
    base.bytes = res.body.length;
  }
  return base;
}
