// CMFT v2 `/v1/connect` runtime for the default Node station:
// mirrors `pion/station-main` (#9813) so existing Monoid Workspaces running the default Node engine
// advertise `cmft_v2: 1` and `session_scoped_mcp: 1`, handle `cmft.dispatch` without requiring
// `STILLFAIL_MANAGED_PROFILES=1`, isolate per-session MCP servers (with strict same-origin SSRF
// validation, in-place Bearer token refresh, global server shadowing, and `_meta.source_message_ids`
// provenance), inject persisted `system_instructions`, and emit `cmft.usage` / `cmft.draft`
// JSON-RPC notifications over the owning Comma `/v1/connect` socket.
import { CMFT_REGISTER, CMFT_RETENTION } from "../store/cmft-retention.ts";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  channelDisplayName,
  cmftChannelAuthorName,
  extractLegacyCmftDisplay,
  isGenericCmftSender,
  parseProviderMessageHeader,
  sanitizeCmftSenderLabel,
  stripLeadingSystemReminders,
} from "../../../shared/cmft-display.ts";
import { latest as latestNote } from "../agents/migrations.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type Hub, newToken } from "../sessions/hub.ts";
import { allowedIn, type AutoBind, type Connect, type ConnectBind, type DefaultVisibility, runtimeNamed, type Tier, TIERS } from "../sessions/config.ts";
import { askOf } from "../sessions/model-tiers.ts";
import { chooseNew, visibilityOf } from "../sessions/visibility.ts";
import type { LiveMessage } from "../sessions/live.ts";
import { serves } from "../sessions/pool.ts";
import { STILLFAIL_SURFACE } from "../store/rows.ts";
import type { SessionRow, Store } from "../store/store.ts";
import { type FetchLike, type McpClient, type UpstreamTool, RemoteMcpClient } from "../tools/managed-mcp-client.ts";
import {
  MAX_TOOL_NAME_LEN,
  MOST_ENTRIES,
  MOST_SERVERS,
  type RemoteMcpServerConfig,
  checkServerName,
  exportedToolNames,
  localToolNames,
  mountDisplayName,
  piMountName,
} from "../tools/managed-mcp-config.ts";
import { HOST_CHAT_TOOL_SET, type SessionToolsSnapshot, type Tool, type ToolReply } from "../tools/mcp.ts";
import { parseMount } from "../tools/mcp-mounts.ts";
import { augmentCmftVfsTool, callCmftVfsTool } from "./cmft-vfs.ts";

type Json = any;

export const CLOUD_CHANNEL_PREFIX = "channel:";
export const CLOUD_CHANNEL_CONNECT_PREFIX = "channel:c:";
export const CMFT_PENDING_DELIVERIES_SQL =
  "SELECT thread, n FROM deliveries INDEXED BY deliveries_pending WHERE session = ?1 AND delivered_at IS NULL LIMIT 512";
export const CMFT_OPEN_TURN_ID_SQL =
  "SELECT id FROM turns INDEXED BY turns_by_end WHERE session_key = ?1 AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1";
// A turn's messages read for a call's `_meta` a page at a time (Pion `CMFT_META_PAGE`).
const CMFT_META_PAGE = 256;
// The CMFT sessions taken up after a handover, read a page at a time.
const CMFT_TAKE_UP_PAGE = 64;
const CMFT_MCP_WAKE_TIMEOUT_MS = 5_000;
const CMFT_DRAFT_THROTTLE_MS = 1_000;
/// A running turn repeats its `working` draft this often (Pion `CP_DRAFT_HEARTBEAT_MS`): Comma drops an external turn's
/// activity that no report renewed for 10 minutes, and a turn that runs tools without text reports nothing else.
export const CMFT_DRAFT_HEARTBEAT_MS = 2 * 60_000;
const CMFT_DRAFT_MAX_CHARS = 1_024;
const PROJECT_KNOWLEDGE_MAX_BYTES = 16_384;
const PRE_DELIVERIES_MAX_BYTES = 32_768;
const ALLOWED_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MOST_HEADER_VALUE = 16_384;

const CMFT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cloud_channel_sessions (
  chat_key TEXT PRIMARY KEY,
  thread_key TEXT NOT NULL DEFAULT '',
  outbound_mode TEXT NOT NULL,
  context_rev INTEGER NOT NULL DEFAULT 0,
  system_instructions TEXT NOT NULL DEFAULT '',
  session_mcp_json TEXT NOT NULL DEFAULT '{}',
  meta_json TEXT NOT NULL DEFAULT '{}',
  transport TEXT NOT NULL DEFAULT 'station',
  connect_id TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_channel_inbound (
  id TEXT PRIMARY KEY,
  chat_key TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  prompt_text TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cloud_channel_inbound_chat ON cloud_channel_inbound (chat_key, at DESC);
`;

export type CmftInbound = {
  id: string;
  workspaceId: string;
  threadKey: string;
  channel: string;
  title: string;
  sender: string;
  text: string;
  outboundMode: "mcp_only" | "channel_outbound";
  contextRev: number;
  systemInstructions: string;
  runtime: string;
  model: string;
  effort: string;
  sessionMcp: Record<string, Json> | null;
  metadata: Record<string, Json>;
  attachments: Json[];
};

export type CmftSessionRow = {
  chatKey: string;
  threadKey: string;
  outboundMode: string;
  contextRev: number;
  systemInstructions: string;
  sessionMcpJson: string;
  metaJson: string;
  transport: string;
  connectId: string;
  updatedAt: number;
};

export type ValidatedSessionMcpServer = {
  name: string;
  config: RemoteMcpServerConfig;
  headers: Record<string, string>;
};

export type CmftTurnUsage = {
  id: string;
  threadKey: string;
  chatKey: string;
  projectId: string;
  agentId: string;
  cftSessionId: string;
  role: string;
  runtime: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /// Of `cacheWriteTokens`, those written to the hour-long cache (sent besides, for a Cue that reads them).
  cacheWrite1hTokens?: number;
  /// Whether the turn's calls went mostly on the model's Fast tier (sent besides, for a Cue that reads it).
  fast?: boolean;
  durationMs: number;
  toolCalls: number;
  atMs: number;
};

export type CmftDraftUpdate = {
  threadKey: string;
  chatKey: string;
  projectId: string;
  agentId: string;
  cftSessionId: string;
  conversationId: string;
  status: string;
  preview: string;
  atMs: number;
  /// The tool the agent runs now on this machine (its runtime's name and call id); a tool of the session's own
  /// Comma MCP servers is never one (Comma shows those from its own call).
  step?: { name: string; id: string };
};

const isPlainObject = (v: unknown): v is Record<string, Json> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const strField = (obj: Record<string, Json>, key: string): string =>
  typeof obj[key] === "string" ? obj[key] : "";

export function cmftConnectSessionKey(connectId: string, threadKey: string): string {
  return `${CLOUD_CHANNEL_CONNECT_PREFIX}${connectId}:${threadKey}`;
}

export function cmftThreadKeyOf(sessionKey: string): string | null {
  if (sessionKey.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) {
    const rest = sessionKey.slice(CLOUD_CHANNEL_CONNECT_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep > 0 && sep + 1 < rest.length) return rest.slice(sep + 1);
    return null;
  }
  if (sessionKey.startsWith(CLOUD_CHANNEL_PREFIX) && sessionKey.length > CLOUD_CHANNEL_PREFIX.length) {
    return sessionKey.slice(CLOUD_CHANNEL_PREFIX.length);
  }
  return null;
}

export function cmftConnectIdOf(sessionKey: string): string | null {
  if (!sessionKey.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) return null;
  const rest = sessionKey.slice(CLOUD_CHANNEL_CONNECT_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep > 0 && sep + 1 < rest.length) return rest.slice(0, sep);
  return null;
}

export function normalizeCmftEffort(raw: string): string | null {
  const t = raw.trim().toLowerCase();
  return ALLOWED_EFFORTS.has(t) ? t : null;
}

/// Strictly normalize an HTTP(S) URL into canonical `scheme://host[:port]` origin form.
/// Rejects non-HTTP(S) schemes, whitespace/control chars, backslashes, userinfo (`@`),
/// empty hosts, and invalid ports to prevent SSRF bypasses.
export function strictUrlOrigin(raw: string): string | null {
  const u = raw.trim();
  if (u === "") return null;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c <= 32 || c === 127 || c === 92) return null;
  }
  const lower = u.toLowerCase();
  let scheme: "http" | "https";
  let rest: string;
  if (lower.startsWith("https://")) {
    scheme = "https";
    rest = lower.slice(8);
  } else if (lower.startsWith("http://")) {
    scheme = "http";
    rest = lower.slice(7);
  } else {
    return null;
  }
  let end = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charCodeAt(i);
    if (c === 47 || c === 63 || c === 35) {
      end = i;
      break;
    }
  }
  const auth = rest.slice(0, end);
  if (auth === "" || auth.includes("@")) return null;
  let host: string;
  let portStr: string | null = null;
  if (auth.startsWith("[")) {
    const rb = auth.indexOf("]");
    if (rb <= 1) return null;
    host = auth.slice(0, rb + 1);
    const after = auth.slice(rb + 1);
    if (after === "") {
      portStr = null;
    } else if (after.startsWith(":")) {
      portStr = after.slice(1);
    } else {
      return null;
    }
  } else {
    const colon = auth.indexOf(":");
    if (colon < 0) {
      host = auth;
    } else {
      host = auth.slice(0, colon);
      portStr = auth.slice(colon + 1);
      if (portStr.includes(":")) return null;
    }
  }
  if (host === "") return null;
  if (portStr === null) return `${scheme}://${host}`;
  if (portStr === "" || portStr.length > 5 || !/^[0-9]+$/.test(portStr)) return null;
  const portNum = Number(portStr);
  if (portNum < 1 || portNum > 65535) return null;
  const isDefault = (scheme === "https" && portNum === 443) || (scheme === "http" && portNum === 80);
  return isDefault ? `${scheme}://${host}` : `${scheme}://${host}:${portNum}`;
}

export function parseCmftInbound(
  frame: unknown,
  defaultOutboundMode: "mcp_only" | "channel_outbound" = "mcp_only",
): CmftInbound {
  if (!isPlainObject(frame)) throw new Error("channel_inbound: params must be an object");
  const id = strField(frame, "id").trim();
  if (id === "") throw new Error("channel_inbound: missing id");
  const threadKey = strField(frame, "thread_key").trim();
  if (threadKey === "") throw new Error("channel_inbound: missing thread_key");
  const workspaceId = strField(frame, "workspace_id").trim();
  const channel = strField(frame, "channel").trim();
  const title = strField(frame, "title").trim();
  const sender = strField(frame, "sender").trim();
  const text = strField(frame, "text");
  const rawMode = strField(frame, "outbound_mode").trim();
  let outboundMode: "mcp_only" | "channel_outbound";
  if (rawMode === "") {
    outboundMode = defaultOutboundMode;
  } else if (rawMode === "mcp_only" || rawMode === "channel_outbound") {
    outboundMode = rawMode;
  } else {
    throw new Error(`channel_inbound: invalid outbound_mode: ${rawMode}`);
  }
  const rawRev = frame.context_rev;
  const contextRev =
    typeof rawRev === "number" && Number.isSafeInteger(rawRev) && rawRev >= 0 ? rawRev : 0;
  const systemInstructions = strField(frame, "system_instructions");
  const runtime = strField(frame, "runtime").trim();
  const model = strField(frame, "model").trim();
  const effort = strField(frame, "effort").trim();
  let sessionMcp: Record<string, Json> | null = null;
  if (frame.session_mcp !== undefined && frame.session_mcp !== null) {
    if (!isPlainObject(frame.session_mcp)) throw new Error("channel_inbound: session_mcp must be an object");
    sessionMcp = frame.session_mcp;
  }
  const metadata = isPlainObject(frame.metadata) ? frame.metadata : {};
  const attachments = Array.isArray(frame.attachments) ? frame.attachments : [];
  const eventKind = strField(metadata, "event_kind").trim();
  if (text.trim() === "" && attachments.length === 0 && eventKind === "") {
    throw new Error("channel_inbound: missing text, attachments, and event_kind");
  }
  return {
    id,
    workspaceId,
    threadKey,
    channel,
    title,
    sender,
    text,
    outboundMode,
    contextRev,
    systemInstructions,
    runtime,
    model,
    effort,
    sessionMcp,
    metadata,
    attachments,
  };
}

/// Validates per-session MCP server declarations arriving over `/v1/connect`:
/// - Strictly HTTP/SSE only (no stdio commands over `/v1/connect`)
/// - Refuses `auth: "station_ed25519"` (only valid on `/v1/station` managed control-plane)
/// - Enforces strict same-origin matching against the connect's server URL to prevent SSRF
/// - Normalizes `auth: "bearer"` + `token` into an `Authorization: Bearer <token>` header
export function validateConnectSessionMcp(
  servers: Record<string, Json>,
  allowedServerUrl: string,
): ValidatedSessionMcpServer[] {
  const expectedOrigin = strictUrlOrigin(allowedServerUrl);
  if (expectedOrigin === null) {
    throw new Error("session_mcp over /v1/connect requires a valid connect server origin");
  }
  const entries = Object.entries(servers);
  if (entries.length > MOST_SERVERS) {
    throw new Error(`session_mcp: at most ${MOST_SERVERS} servers`);
  }
  const out: ValidatedSessionMcpServer[] = [];
  for (const [name, entry] of entries) {
    checkServerName(name);
    if (!isPlainObject(entry)) {
      throw new Error(`session_mcp.${name}: must be an object`);
    }
    if (entry.enabled === false) continue;
    const type = typeof entry.type === "string" ? entry.type.trim().toLowerCase() : "";
    if (type !== "http" && type !== "sse") {
      throw new Error(`session_mcp.${name}: type must be "http" or "sse"`);
    }
    const auth = typeof entry.auth === "string" ? entry.auth.trim().toLowerCase() : "";
    if (auth === "station_ed25519") {
      throw new Error(`session_mcp '${name}' over /v1/connect cannot use auth 'station_ed25519'`);
    }
    if (auth !== "" && auth !== "bearer" && auth !== "none") {
      throw new Error(`session_mcp.${name}: unsupported auth '${auth}'`);
    }
    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    const entryOrigin = strictUrlOrigin(url);
    if (entryOrigin === null || entryOrigin !== expectedOrigin) {
      throw new Error(`session_mcp '${name}' URL origin must strictly match the connect server origin`);
    }
    const headers: Record<string, string> = {};
    if (entry.headers !== undefined && entry.headers !== null) {
      if (!isPlainObject(entry.headers)) {
        throw new Error(`session_mcp.${name}.headers: must be an object`);
      }
      const headerEntries = Object.entries(entry.headers);
      if (headerEntries.length > MOST_ENTRIES) {
        throw new Error(`session_mcp.${name}.headers: at most ${MOST_ENTRIES} entries`);
      }
      for (const [hk, hv] of headerEntries) {
        if (!HEADER_NAME_RE.test(hk)) {
          throw new Error(`session_mcp.${name}.headers: invalid header name ${JSON.stringify(hk)}`);
        }
        if (typeof hv !== "string" || hv.length > MOST_HEADER_VALUE || /[\0\n\r]/.test(hv)) {
          throw new Error(`session_mcp.${name}.headers.${hk}: invalid header value`);
        }
        headers[hk] = hv;
      }
    }
    if (auth === "bearer") {
      const token = typeof entry.token === "string" ? entry.token.trim() : "";
      const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
      if (token !== "") {
        if (token.length > MOST_HEADER_VALUE || /[\0\n\r]/.test(token)) {
          throw new Error(`session_mcp.${name}.token: invalid bearer token`);
        }
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === "authorization") delete headers[k];
        }
        headers.Authorization = `Bearer ${token}`;
      } else if (!hasAuthHeader) {
        throw new Error(`session_mcp.${name}: bearer auth requires token or Authorization header`);
      }
    }
    out.push({
      name,
      config: { type, url, headers },
      headers,
    });
  }
  return out;
}

function truncateUtf8(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw, "utf8") <= maxBytes) return raw;
  let out = raw;
  while (Buffer.byteLength(out, "utf8") > maxBytes && out.length > 0) {
    out = out.slice(0, Math.max(0, out.length - Math.ceil((Buffer.byteLength(out, "utf8") - maxBytes) / 2)));
  }
  return out;
}

function sanitizeBoundaryId(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length && out.length < 48; i++) {
    const c = raw.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95) {
      out += raw[i]!;
    }
  }
  return out === "" ? "msg" : out;
}

function escapeAttr(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", " ")
    .replaceAll("\r", " ");
}

/// Neutralize case-insensitive `<cmft-event` / `</cmft-event` / `--- cmft-body-` / `--- /cmft-body-`
/// tokens inside untrusted text, attachment labels, or knowledge payloads.
export function escapeCmftTags(raw: string): string {
  return raw
    .replace(/<cmft-event/gi, "&lt;cmft-event")
    .replace(/<\/cmft-event/gi, "&lt;/cmft-event")
    .replace(/--- cmft-body-/gi, "-- - cmft-body-")
    .replace(/--- \/cmft-body-/gi, "-- - /cmft-body-");
}

export function formatCmftInboundText(msg: CmftInbound): string {
  const eventKind = strField(msg.metadata, "event_kind").trim();
  const sourceMsgId = strField(msg.metadata, "source_message_id").trim();
  const convId = strField(msg.metadata, "conversation_id").trim();
  const trustedOrigin =
    isPlainObject(msg.metadata.trusted_origin) && Object.keys(msg.metadata.trusted_origin).length > 0
      ? msg.metadata.trusted_origin
      : null;
  let replyTarget: string | null = null;
  if (isPlainObject(msg.metadata.reply_target) && Object.keys(msg.metadata.reply_target).length > 0) {
    replyTarget = JSON.stringify(msg.metadata.reply_target);
  } else if (typeof msg.metadata.reply_target === "string" && msg.metadata.reply_target.trim() !== "") {
    replyTarget = msg.metadata.reply_target.trim();
  }
  let projectKnowledge: string | null = null;
  if (typeof msg.metadata.project_knowledge === "string" && msg.metadata.project_knowledge.trim() !== "") {
    projectKnowledge = truncateUtf8(msg.metadata.project_knowledge.trim(), PROJECT_KNOWLEDGE_MAX_BYTES);
  } else if (
    (isPlainObject(msg.metadata.project_knowledge) && Object.keys(msg.metadata.project_knowledge).length > 0) ||
    (Array.isArray(msg.metadata.project_knowledge) && msg.metadata.project_knowledge.length > 0)
  ) {
    projectKnowledge = truncateUtf8(JSON.stringify(msg.metadata.project_knowledge), PROJECT_KNOWLEDGE_MAX_BYTES);
  }
  let preDeliveries: string | null = null;
  if (typeof msg.metadata.pre_deliveries === "string" && msg.metadata.pre_deliveries.trim() !== "") {
    preDeliveries = truncateUtf8(msg.metadata.pre_deliveries.trim(), PRE_DELIVERIES_MAX_BYTES);
  } else if (
    (Array.isArray(msg.metadata.pre_deliveries) && msg.metadata.pre_deliveries.length > 0) ||
    (isPlainObject(msg.metadata.pre_deliveries) && Object.keys(msg.metadata.pre_deliveries).length > 0)
  ) {
    preDeliveries = truncateUtf8(JSON.stringify(msg.metadata.pre_deliveries), PRE_DELIVERIES_MAX_BYTES);
  }
  const hasEnvelope =
    eventKind !== "" ||
    sourceMsgId !== "" ||
    convId !== "" ||
    trustedOrigin !== null ||
    replyTarget !== null ||
    projectKnowledge !== null ||
    preDeliveries !== null ||
    msg.channel !== "";
  const bid = sanitizeBoundaryId(msg.id);
  const parts: string[] = [];
  if (hasEnvelope) {
    let head = `<cmft-event id="${bid}"`;
    if (eventKind !== "") head += ` event_kind="${escapeAttr(eventKind)}"`;
    if (msg.channel !== "") head += ` channel="${escapeAttr(msg.channel)}"`;
    if (convId !== "") head += ` conversation_id="${escapeAttr(convId)}"`;
    if (sourceMsgId !== "") head += ` source_message_id="${escapeAttr(sourceMsgId)}"`;
    head += ">";
    const lines = [head];
    if (trustedOrigin !== null) lines.push(`trusted_origin: ${escapeCmftTags(JSON.stringify(trustedOrigin))}`);
    if (replyTarget !== null) lines.push(`reply_target: ${escapeCmftTags(replyTarget)}`);
    if (projectKnowledge !== null) lines.push(`project_knowledge:\n${escapeCmftTags(projectKnowledge)}`);
    if (preDeliveries !== null) lines.push(`pre_deliveries:\n${escapeCmftTags(preDeliveries)}`);
    lines.push(`</cmft-event id="${bid}">`);
    parts.push(lines.join("\n"));
  }
  if (msg.text !== "") {
    const safeText = escapeCmftTags(msg.text);
    if (hasEnvelope) {
      parts.push(`--- cmft-body-${bid} ---\n${safeText}\n--- /cmft-body-${bid} ---`);
    } else {
      parts.push(safeText);
    }
  }
  for (const a of msg.attachments) {
    if (!isPlainObject(a)) continue;
    const name = escapeCmftTags(typeof a.name === "string" && a.name !== "" ? a.name : "attachment");
    const mime = escapeCmftTags(strField(a, "mime").trim());
    const vfsPath = escapeCmftTags(strField(a, "vfs_path").trim());
    const attId = escapeCmftTags(strField(a, "attachment_id").trim());
    const url = escapeCmftTags(strField(a, "url").trim());
    const details: string[] = [];
    if (mime !== "") details.push(`mime=${mime}`);
    if (attId !== "") details.push(`attachment_id=${attId}`);
    if (vfsPath !== "") details.push(`vfs_path=${vfsPath}`);
    const label = details.length > 0 ? `${name} (${details.join(", ")})` : name;
    parts.push(url !== "" ? `[attachment: ${label}](${url})` : `[attachment: ${label}]`);
  }
  return parts.join("\n");
}

export {
  channelDisplayName,
  cmftChannelAuthorName,
  extractLegacyCmftDisplay,
  parseProviderMessageHeader,
  stripLeadingSystemReminders,
};

/// Resolves a human-readable sender name for a CMFT inbound frame so `entries.author` / UI headers
/// never fall back to raw `channel:user`.
export function resolveCmftSender(msg: CmftInbound): string {
  if (!isGenericCmftSender(msg.sender)) return sanitizeCmftSenderLabel(msg.sender);
  const metaSender = isPlainObject(msg.metadata.sender) ? msg.metadata.sender : null;
  if (metaSender) {
    for (const key of ["name", "sender_name", "id"]) {
      const v = strField(metaSender, key);
      if (!isGenericCmftSender(v)) return sanitizeCmftSenderLabel(v);
    }
  }
  const origin = isPlainObject(msg.metadata.trusted_origin) ? msg.metadata.trusted_origin : null;
  const pctx = origin && isPlainObject(origin.provider_context) ? origin.provider_context : null;
  if (pctx) {
    for (const key of ["sender_name", "from_username", "api_key_name"]) {
      const v = strField(pctx, key);
      if (!isGenericCmftSender(v)) return sanitizeCmftSenderLabel(v);
    }
  }
  const parsed = parseProviderMessageHeader(stripLeadingSystemReminders(msg.text));
  if (parsed?.sender && !isGenericCmftSender(parsed.sender)) {
    return sanitizeCmftSenderLabel(parsed.sender);
  }
  const actorType = origin ? strField(origin, "source_actor_type").trim() : "";
  if (actorType === "agent") return "Router";
  const eventKind = strField(msg.metadata, "event_kind").trim();
  if (eventKind !== "" && eventKind !== "user_message") return "Comma";
  const provider = msg.channel || (origin ? strField(origin, "provider") : "");
  return channelDisplayName(provider) ?? "Comma";
}

/// Formats the human-facing message text stored in `entries.text` (chat body & sidebar preview),
/// keeping the `<cmft-event>` envelope and `<system-reminder>` blocks strictly in `cloud_channel_inbound.prompt_text`.
export function formatCmftDisplayText(msg: CmftInbound): string {
  const stripped = stripLeadingSystemReminders(msg.text);
  const parsed = parseProviderMessageHeader(stripped);
  let body = parsed !== null ? parsed.body : stripped;
  if (body === "") {
    const origin = isPlainObject(msg.metadata.trusted_origin) ? msg.metadata.trusted_origin : null;
    const srcText = origin ? strField(origin, "source_text").trim() : "";
    if (srcText !== "") body = srcText;
  }
  const parts: string[] = [];
  if (body !== "") parts.push(body);
  for (const a of msg.attachments) {
    if (!isPlainObject(a)) continue;
    const name = typeof a.name === "string" && a.name.trim() !== "" ? a.name.trim() : "attachment";
    const url = strField(a, "url").trim();
    parts.push(url !== "" ? `[attachment: ${name}](${url})` : `[attachment: ${name}]`);
  }
  if (parts.length > 0) return parts.join("\n");
  const eventKind = strField(msg.metadata, "event_kind").trim();
  return eventKind !== "" ? `[${eventKind}]` : "";
}

/// Looks up the full `<cmft-event>` agent prompt for a `channel:*` inbound message (fail-open to null).
export function readCmftInboundPromptText(db: DatabaseSync, chatKey: string, msgId: string): string | null {
  if (!chatKey.startsWith(CLOUD_CHANNEL_PREFIX) || msgId === "") return null;
  try {
    const row = db
      .prepare("SELECT prompt_text FROM cloud_channel_inbound WHERE id = ?1 AND chat_key = ?2 LIMIT 1")
      .get(msgId, chatKey) as { prompt_text?: string } | undefined;
    return typeof row?.prompt_text === "string" && row.prompt_text !== "" ? row.prompt_text : null;
  } catch {
    return null;
  }
}

export function resolveChannelInstructions(
  existing: { contextRev: number; systemInstructions: string } | null,
  incomingRev: number,
  incomingInstr: string,
): { contextRev: number; systemInstructions: string; changed: boolean } {
  const hasInstr = incomingInstr.trim() !== "";
  if (existing === null) {
    return { contextRev: incomingRev, systemInstructions: incomingInstr, changed: hasInstr };
  }
  if (hasInstr && (incomingRev !== existing.contextRev || (incomingRev === 0 && incomingInstr !== existing.systemInstructions))) {
    return { contextRev: incomingRev, systemInstructions: incomingInstr, changed: true };
  }
  return { contextRev: existing.contextRev, systemInstructions: existing.systemInstructions, changed: false };
}

const CMFT_APPLIED_TARGET_SIG_KEY = "_applied_target_sig";
/// The tier a session of a connect's automatic run started on (sessions/model-tiers.ts), kept so a later dispatch goes
/// on there and a changed automatic run puts it on that tier's run, never asking the decision again.
const CMFT_AUTO_TIER_KEY = "_auto_tier";
/// The inbound frame whose `session_mcp` last populated `session_mcp_json` (spoof-proof internal keys in `meta_json`).
const CMFT_SESSION_MCP_FRAME_ID_KEY = "_session_mcp_frame_id";
const CMFT_SESSION_MCP_SHA256_KEY = "_session_mcp_sha256";

function sessionMcpSha256(mcpJson: string): string {
  return createHash("sha256").update(mcpJson).digest("hex");
}

export function mergeSessionMetaJson(
  prevJson: string,
  incoming: Record<string, Json>,
  appliedTargetSig?: string,
  autoTier?: Tier | null,
  sessionMcpFrameId?: string,
  sessionMcpSha256Hex?: string,
): string {
  const merged: Record<string, Json> = {};
  try {
    const prev = JSON.parse(prevJson);
    if (isPlainObject(prev)) Object.assign(merged, prev);
  } catch {}
  for (const [k, v] of Object.entries(incoming)) {
    if (
      k === CMFT_APPLIED_TARGET_SIG_KEY ||
      k === CMFT_AUTO_TIER_KEY ||
      k === CMFT_SESSION_MCP_FRAME_ID_KEY ||
      k === CMFT_SESSION_MCP_SHA256_KEY
    ) continue;
    if (v === null || v === undefined) continue;
    if (typeof v === "string" && v === "") continue;
    merged[k] = v;
  }
  if (appliedTargetSig !== undefined) {
    merged[CMFT_APPLIED_TARGET_SIG_KEY] = appliedTargetSig;
  }
  if (autoTier === null) delete merged[CMFT_AUTO_TIER_KEY];
  else if (autoTier !== undefined) merged[CMFT_AUTO_TIER_KEY] = autoTier;
  if (sessionMcpFrameId !== undefined) {
    merged[CMFT_SESSION_MCP_FRAME_ID_KEY] = sessionMcpFrameId;
  }
  if (sessionMcpSha256Hex !== undefined) {
    merged[CMFT_SESSION_MCP_SHA256_KEY] = sessionMcpSha256Hex;
  }
  return JSON.stringify(merged);
}

function readSessionMcpFrameId(metaJson: string | null | undefined): string {
  if (!metaJson) return "";
  try {
    const parsed = JSON.parse(metaJson);
    const v = isPlainObject(parsed) ? parsed[CMFT_SESSION_MCP_FRAME_ID_KEY] : undefined;
    return typeof v === "string" ? v.trim() : "";
  } catch {
    return "";
  }
}

function readSessionMcpSha256(metaJson: string | null | undefined): string {
  if (!metaJson) return "";
  try {
    const parsed = JSON.parse(metaJson);
    const v = isPlainObject(parsed) ? parsed[CMFT_SESSION_MCP_SHA256_KEY] : undefined;
    return typeof v === "string" ? v.trim() : "";
  } catch {
    return "";
  }
}

/// The tier kept for a session (`_auto_tier`), none where it has none.
export function readAutoTier(metaJson: string | null | undefined): Tier | null {
  if (!metaJson) return null;
  try {
    const parsed = JSON.parse(metaJson);
    const tier = isPlainObject(parsed) ? parsed[CMFT_AUTO_TIER_KEY] : undefined;
    return tier === "low" || tier === "medium" || tier === "high" ? tier : null;
  } catch {}
  return null;
}

/// A connect's bind as a CMFT dispatch reads it (`connectBindFor`): its profiles sorted, so one pool in another order is
/// the same target (Pion `cp_bind_profiles`).
export function cmftBindOf(bind: Pick<ConnectBind, "runtime" | "model" | "effort" | "profile" | "profiles">): CmftConnectBind {
  const { runtime, model, effort, profile, profiles } = bind;
  const profileIds = profiles && profiles.length > 0 ? [...new Set(profiles)].sort() : profile ? [profile] : null;
  return { runtime, model: model ?? null, effort: effort ?? null, profileIds };
}

/// What an automatic run's sessions converge on, whichever tier each took: each tier's target as `msg` resolves it. A
/// change of a tier's run changes it; the decision model does not.
export function cmftAutoSignature(targets: Record<Tier, CmftSessionTarget>): string {
  return JSON.stringify(["auto", ...TIERS.map((t) => cmftTargetSignature(targets[t]))]);
}

/// Signature when an automatic tier fell back to `effective` (`cmft_auto_fallback_signature`):
/// stable while in the same fallback state (preserving manual model changes and `takeAcross`),
/// and flips back to `autoSig` automatically once the requested model becomes served again.
export function cmftAutoFallbackSignature(autoSig: string, effective: CmftSessionTarget): string {
  return JSON.stringify(["auto_fb", autoSig, cmftTargetSignature(effective)]);
}

export function readAppliedTargetSig(metaJson: string | null | undefined): string | null {
  if (!metaJson) return null;
  try {
    const parsed = JSON.parse(metaJson);
    if (isPlainObject(parsed) && typeof parsed[CMFT_APPLIED_TARGET_SIG_KEY] === "string") {
      return parsed[CMFT_APPLIED_TARGET_SIG_KEY];
    }
  } catch {}
  return null;
}

export function cmftTargetSignature(target: CmftSessionTarget): string {
  return JSON.stringify([
    target.runtime,
    target.model ?? "",
    target.effort,
    target.profileIds ? [...target.profileIds] : [],
  ]);
}

function collectSourceIds(meta: Record<string, Json>, out: string[], seen: Set<string>): void {
  const push = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const t = raw.trim();
    if (t !== "" && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  push(meta.source_message_id);
  if (Array.isArray(meta.source_message_ids)) {
    for (const item of meta.source_message_ids) push(item);
  }
}

export function buildChannelMcpMeta(
  threadKey: string,
  metadata: Record<string, Json>,
  sourceMessageIds: readonly string[] = [],
  sourceMessageIdsTruncated = false,
): Record<string, unknown> {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of sourceMessageIds) {
    const t = raw.trim();
    if (t !== "" && !seen.has(t)) {
      seen.add(t);
      ids.push(t);
    }
  }
  if (ids.length === 0) collectSourceIds(metadata, ids, seen);
  const meta: Record<string, unknown> = {
    thread_key: threadKey,
    source_message_ids: ids,
    metadata,
  };
  if (sourceMessageIdsTruncated) meta.source_message_ids_truncated = true;
  return meta;
}

export function buildCmftUsagePayload(u: CmftTurnUsage): Record<string, unknown> {
  return {
    id: u.id,
    thread_key: u.threadKey,
    chat_key: u.chatKey,
    project_id: u.projectId,
    agent_id: u.agentId,
    cft_session_id: u.cftSessionId,
    role: u.role,
    runtime: u.runtime,
    model: u.model,
    input_tokens: u.inputTokens,
    output_tokens: u.outputTokens,
    cache_read_tokens: u.cacheReadTokens,
    cache_write_tokens: u.cacheWriteTokens,
    ...(u.cacheWrite1hTokens !== undefined ? { cache_write_1h_tokens: u.cacheWrite1hTokens } : {}),
    ...(u.fast !== undefined ? { fast: u.fast } : {}),
    duration_ms: u.durationMs,
    tool_calls: u.toolCalls,
    at_ms: u.atMs,
  };
}

export function buildCmftDraftPayload(d: CmftDraftUpdate): Record<string, unknown> {
  return {
    thread_key: d.threadKey,
    chat_key: d.chatKey,
    project_id: d.projectId,
    agent_id: d.agentId,
    cft_session_id: d.cftSessionId,
    conversation_id: d.conversationId,
    status: d.status,
    preview: d.preview,
    at_ms: d.atMs,
    ...(d.step ? { step: { name: d.step.name, id: d.step.id } } : {}),
  };
}

/// Whether runtime tool `tool` (`mcp__stillfail__cft__reply`, `mcp__sf-cft__reply`, Pi's `mcp__sf_cft__reply`,
/// `stillfail.cft__reply`, `cft__reply`) is one of the session's own MCP servers' (`exportedToolNames`:
/// `<server>__<tool>` or split `sf-<server>`).
export function isSessionServerTool(tool: string, servers: Iterable<string>): boolean {
  // (a Pi mount's tool, `mcp__sf_<…>` or `mcp__sfx_<…>`: its mount segment alone, exactly `piMountName` of the server
  // or of its shortened display, so a server named `sf_cft` is never another's `mcp__sf_cft__…`)
  const pi = tool.startsWith("mcp__sf_") || tool.startsWith("mcp__sfx_");
  const end = pi ? tool.indexOf("__", 5) : -1;
  if (pi && end < 0) return false;
  const mount = pi ? tool.slice(5, end) : "";
  for (const server of servers) {
    if (pi) {
      if (mount === piMountName(server) || mount === piMountName(mountDisplayName(server))) return true;
      continue;
    }
    const exported = `${server}__`;
    if (
      tool.startsWith(exported) ||
      tool.includes(`__${exported}`) ||
      tool.includes(`__sf-${exported}`) ||
      // (its Claude mount's name, `sf-<display>`, a long name's display shortened)
      tool.includes(`__sf-${mountDisplayName(server)}__`) ||
      tool.includes(`.${exported}`)
    ) {
      return true;
    }
  }
  return false;
}

class DuplicateInboundError extends Error {
  readonly sameSession: boolean;
  constructor(sameSession: boolean) {
    super(sameSession ? "duplicate inbound" : "channel_inbound: duplicate id belongs to another session");
    this.sameSession = sameSession;
  }
}

type SessionServerEntry = {
  name: string;
  type: "http" | "sse";
  url: string;
  headers: Record<string, string>;
  client: McpClient | null;
  tools: UpstreamTool[];
  settled: boolean;
  failed: boolean;
  connectPromise: Promise<void> | null;
  generation: number;
  /// A `tools/list` told the session none of its tools (it was still opening, or failed): its warm process is opened
  /// again once it has some, a server at a time (Pion `CmftServer.empty_listed`).
  emptyListed: boolean;
};

type UsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  /// Short and hour-long cache writes together (`cache_write_tokens`); `cacheWriteLong` the hour-long alone.
  cacheWrite: number;
  cacheWriteLong: number;
};

/// A session's tokens so far by what made them (`usage_totals`: runtime, model and Fast), by `bucketKey`.
type UsageBuckets = Map<string, { model: string; fast: boolean; tokens: number }>;

/// A `cmft.usage` that could not be sent (its connect's socket was down): sent again, the same report under the same
/// `id` (Cue stores one report per id), before the next one of its connect and as Comma dispatches to it again.
type PendingUsage = { connectId: string; payload: Record<string, unknown> };

/// The `cmft.usage` reports kept to send again, at most: past it the oldest is dropped (logged).
export const CMFT_USAGE_PENDING_MAX = 256;
const CMFT_STAGED_MAX = 128, CMFT_TURN_FRAMES_MAX = 512, CMFT_META_SOURCE_CAP = 50;
type CmftFrameToken = {
  frameId: string;
  thread: number;
  n: number;
  metadata: Record<string, Json>;
  sourceMessageId: string;
  cftUrl: string;
  cftHeaders: Record<string, string> | null;
};
const isTaskCreateTool = (n: string) => n === "im_api.internal.task.create" || n === "im_api__internal__task__create";
function classifyTaskCreateCall(tool: string, args: Record<string, unknown>): { sourceId: string | null } | null {
  const inner = isTaskCreateTool(tool)
    ? args
    : tool === "cft_tool_call" && typeof args.name === "string" && isTaskCreateTool(args.name.trim())
      ? (isPlainObject(args.arguments) ? args.arguments : {})
      : null;
  if (inner === null) return null;
  const id = typeof inner.source_message_id === "string" ? inner.source_message_id.trim() : "";
  return { sourceId: id !== "" ? id : null };
}

type ActiveTurn = {
  turnSeq: number;
  turnId: string;
  adopted: boolean;
  windowUntrusted: boolean;
  unstagedInbound: boolean;
  ordinaryRouter: boolean;
  /// Its `cmft.usage`'s id.
  reportId: string;
  chatKey: string;
  threadKey: string;
  connectId: string;
  projectId: string;
  agentId: string;
  cftSessionId: string;
  role: string;
  conversationId: string;
  runtime: string;
  model: string;
  startedAtMs: number;
  batchAfterDeliveredAt: number;
  batchAfterRowid: number;
  baseUsage: UsageTotals;
  /// The session's tokens by runtime, model and Fast as the turn began: what it adds to each tells its model.
  baseBuckets: UsageBuckets;
  first50Ids: string[];
  idsTruncated: boolean;
  idCounts: Map<string, number>;
  first50Tokens: Map<string, CmftFrameToken>;
  lastConfirmed: CmftFrameToken | null;
  confirmedLog: CmftFrameToken[];
  confirmedLogTruncated: boolean;
  confirmedFrameIds: Set<string>;
  unnamedBlocked: boolean;
  overflowed: boolean;
  mcpToolCalls: number;
  preview: string;
  lastDraftSentMs: number;
  lastSentPreview: string;
  suppressDraft: boolean;
  textStepIds: Set<string>;
  /// The main agent's tools running now on this machine, by call id: their tool names.
  toolStepIds: Map<string, string>;
  /// Stops the turn's `working` heartbeat.
  stopHeartbeat: () => void;
};

/// What a turn ended is settled from, standing on its own.
type SettlingTurn = Pick<
  ActiveTurn,
  "reportId" | "chatKey" | "threadKey" | "connectId" | "projectId" | "agentId" | "cftSessionId" | "role" | "conversationId" | "runtime" | "model" | "startedAtMs" | "batchAfterDeliveredAt" | "batchAfterRowid" | "baseUsage" | "baseBuckets" | "mcpToolCalls"
>;

const settlingOf = (t: ActiveTurn): SettlingTurn => ({
  reportId: t.reportId, chatKey: t.chatKey, threadKey: t.threadKey, connectId: t.connectId, projectId: t.projectId, agentId: t.agentId,
  cftSessionId: t.cftSessionId, role: t.role, conversationId: t.conversationId, runtime: t.runtime, model: t.model, startedAtMs: t.startedAtMs,
  batchAfterDeliveredAt: t.batchAfterDeliveredAt, batchAfterRowid: t.batchAfterRowid, baseUsage: { ...t.baseUsage }, baseBuckets: new Map(t.baseBuckets),
  mcpToolCalls: t.mcpToolCalls,
});

export type CmftRuntimeDeps = {
  hub: Hub;
  store: Store;
  dataDir: string;
  /// Sends a JSON-RPC notification (`cmft.usage` / `cmft.draft`) over connect `connectId`'s active Comma socket.
  sendNotification: (connectId: string, method: string, params: Record<string, unknown>) => boolean;
  /// Returns the configured server URL for Comma connect `connectId`, used to rehydrate mid-turn `session_mcp` after handover.
  connectServerUrl?: (connectId: string) => string | null;
  /// Injectable MCP client factory for deterministic tests.
  makeClient?: (name: string, cfg: RemoteMcpServerConfig) => McpClient;
  fetchImpl?: FetchLike;
  /// Runs `f` every `ms` until the returned function is called (`wall.every`; a test drives it by hand).
  every?: (ms: number, f: () => void) => () => void;
  /// The process before gone (the launcher's `previous.exited`): what it left in the store is taken up only after, so
  /// no turn it ended or began in the overlap is missed. None: at once.
  previousGone?: Promise<void>;
};

function cmftSessionWorkspaceDir(dataDir: string, chatKey: string): string {
  const hash = createHash("sha256").update(chatKey).digest("hex").slice(0, 24);
  return join(dataDir, "sessions", "channel", `c-${hash}`, "workspace");
}

/// A `UsageBuckets` key: runtime, model and Fast, as `usage_totals` tells them apart.
const bucketKey = (runtime: string, model: string | null, fast: boolean): string => `${runtime}\u0000${model ?? ""}\u0000${fast ? 1 : 0}`;

/// What a turn spent most on, of what it added to each bucket from `before` to `after` (the first of equals, in
/// `usage_totals` order); none when it added nothing.
function turnMost(before: UsageBuckets, after: UsageBuckets): { model: string; fast: boolean } | null {
  let most: { model: string; fast: boolean } | null = null;
  let mostTokens = 0;
  for (const [key, b] of after) {
    const added = b.tokens - (before.get(key)?.tokens ?? 0);
    if (added > mostTokens && b.model !== "") {
      most = { model: b.model, fast: b.fast };
      mostTokens = added;
    }
  }
  return most;
}

function clampDelta(end: number, start: number): number {
  const d = end - start;
  return d > 0 ? d : 0;
}

export type CmftConnectBind = {
  runtime: string;
  model: string | null;
  effort: string | null;
  profileIds: readonly string[] | null;
};

export type CmftSessionTarget = {
  runtime: string;
  model: string | null;
  effort: string;
  profileIds: readonly string[] | null;
  fromConnectBind: boolean;
};

/// Whether a session landed where its CMFT target says: its runtime, model and effort where the target names them, and
/// an account among the target's where it binds any (Pion `cp_matches_target`).
export function matchesCmftTarget(
  landed: Pick<SessionRow, "runtime" | "model" | "effort" | "profile">,
  target: CmftSessionTarget,
): boolean {
  const effort = normalizeCmftEffort(target.effort);
  return (
    (target.runtime === "" || landed.runtime === target.runtime) &&
    (target.model === null || landed.model === target.model) &&
    (effort === null || landed.effort === effort) &&
    (target.profileIds === null || target.profileIds.length === 0 || target.profileIds.includes(landed.profile))
  );
}

/// Whether a `/v1/connect` dispatch is to a Worker (its own run, `workerBind`) rather than a Router: as its
/// `metadata.role` says, else by its thread key (`cmft:worker:…`; a Router's `cmft:router:…`).
export function isCmftWorker(msg: Pick<CmftInbound, "metadata" | "threadKey">): boolean {
  const role = strField(msg.metadata, "role").trim().toLowerCase();
  return role !== "" ? role === "worker" : msg.threadKey.startsWith("cmft:worker:");
}

/// Whether a `/v1/connect` dispatch belongs to an ordinary persistent Router (excludes Workers and `swarm_task_request`).
export function isOrdinaryCmftRouter(metadata: Record<string, Json>, threadKey: string): boolean {
  return (
    !isCmftWorker({ metadata, threadKey }) &&
    threadKey.startsWith("cmft:router:") &&
    strField(metadata, "event_kind").trim() !== "swarm_task_request" &&
    !threadKey.startsWith("cmft:swarm_request:")
  );
}

/// Resolves the effective `{runtime, model, effort, profileIds}` for a `/v1/connect` `cmft.dispatch`
/// turn by combining explicit Cue frame overrides with the owning Comma connect's `bind` settings.
/// Explicit frame fields always take precedence; when Cue omits `runtime`/`model`/`effort`, the
/// session inherits `connect.bind` just like Comma Tasks. Cross-runtime or different-model overrides
/// never leak `connect.bind`'s model, effort, or pinned profiles from the unrelated target.
export function resolveCmftConnectTarget(
  msg: Pick<CmftInbound, "runtime" | "model" | "effort">,
  connectBind: CmftConnectBind | null,
  inferRuntimeForModel?: (model: string, preferredRuntime: string) => string,
): CmftSessionTarget {
  const mr = msg.runtime.trim();
  const mm = msg.model.trim();
  const me = msg.effort.trim();

  if (connectBind === null) {
    const inferred = mr === "" && mm !== "" && inferRuntimeForModel ? inferRuntimeForModel(mm, "") : mr;
    return {
      runtime: inferred,
      model: mm !== "" ? mm : null,
      effort: me,
      profileIds: null,
      fromConnectBind: false,
    };
  }

  const br = connectBind.runtime.trim();
  const bm = connectBind.model;
  const be = connectBind.effort ?? "";
  const bp = connectBind.profileIds;

  // Case 1: Cue omitted both runtime and model -> inherit connect.bind wholesale (explicit msg.effort still wins).
  if (mr === "" && mm === "") {
    return {
      runtime: br,
      model: bm,
      effort: me !== "" ? me : be,
      profileIds: bp,
      fromConnectBind: true,
    };
  }

  // Case 2: Cue requested a different runtime than connect.bind -> do not carry over connect.bind's model/effort/profiles.
  if (mr !== "" && mr !== br) {
    return {
      runtime: mr,
      model: mm !== "" ? mm : null,
      effort: me,
      profileIds: null,
      fromConnectBind: true,
    };
  }

  // Case 3: Cue requested the same runtime as connect.bind.
  if (mr !== "") {
    if (mm !== "") {
      const sameModel = bm !== null && mm === bm;
      return {
        runtime: mr,
        model: mm,
        effort: me !== "" ? me : sameModel ? be : "",
        profileIds: sameModel ? bp : null,
        fromConnectBind: true,
      };
    }
    return {
      runtime: mr,
      model: bm,
      effort: me !== "" ? me : be,
      profileIds: bp,
      fromConnectBind: true,
    };
  }

  // Case 4: Cue specified a model without runtime -> infer runtime (preferring connect.bind.runtime when it serves it).
  const inferred = inferRuntimeForModel ? inferRuntimeForModel(mm, br) : br;
  const sameBindModel = inferred === br && bm !== null && mm === bm;
  return {
    runtime: inferred,
    model: mm,
    effort: me !== "" ? me : sameBindModel ? be : "",
    profileIds: sameBindModel ? bp : null,
    fromConnectBind: true,
  };
}

export class CmftConnectRuntime {
  private readonly deps: CmftRuntimeDeps;
  private tablesPresent = false;
  private tablesMigrated = false;
  private closed = false;
  private turnSeq = 0;
  private readonly sessionServers = new Map<string, Map<string, SessionServerEntry>>();
  /// Sessions with a server listed to their process with no tools and none yet: their process is said `stale` at a
  /// handover (hub.ts `setHandoverReopen`), so the next station starts their next turn anew. Kept apart from
  /// `sessionServers`, which `close` lets go before the handover is written (Pion `CmftState.reopen_on_end`).
  private readonly handoverReopenSessions = new Set<string>();
  /// Negative cache for sessions with no persisted `session_mcp` so `resolveSessionToolsFor` skips repeated DB reads.
  private readonly hydratedEmpty = new Set<string>();
  private readonly instructionsCache = new Map<string, string>();
  /// Each CMFT session's `outbound_mode` as last read or written (`hostIsolated`).
  private readonly outboundModeCache = new Map<string, string>();
  /// Bounded in-memory inbound frames awaiting confirmation by initial prompt or steer (never persisted to SQLite).
  private readonly stagedFrames = new Map<string, CmftFrameToken[]>();
  private readonly stagedOverflow = new Set<string>();
  /// Pure rollback buffer for frames confirmed in a just-ended turn whose `markUndelivered` SQLite write arrives after
  /// `setRunning(false)` / `endTurn` (`actor_run_turn.pion` -> `actor_store.pion`). Never read for tool authorization.
  private readonly recentlyEndedFrames = new Map<string, { frames: CmftFrameToken[]; truncated: boolean }>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly lastReportedUsage = new Map<string, UsageTotals>();
  private readonly pendingUsage: PendingUsage[] = [];
  /// A turn's last draft (`idle`) its connect could not take, by session (Pion `pending_idle`).
  private readonly pendingIdle = new Map<string, { connectId: string; payload: Record<string, unknown> }>();
  private readonly runningState = new Map<string, boolean>();
  private takeUpDone = false;
  private readonly failedTakeUp = new Set<string>();
  /// The server names a session's `session_mcp` declares that could not be mounted when last tried.
  private readonly declaredServers = new Map<string, Set<string>>();
  private stopStore: (() => void) | null = null;
  private stopLive: (() => void) | null = null;

  constructor(deps: CmftRuntimeDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.closed) return;
    this.stopStore?.();
    this.stopLive?.();
    const takeUp = () => {
      if (!this.closed) this.takeUpAfterHandover();
    };
    if (this.deps.previousGone) void this.deps.previousGone.then(takeUp, takeUp);
    else takeUp();
    this.stopStore = this.deps.store.subscribe((change) => {
      if (change.type === "sessionRemoved") {
        if (change.key.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) {
          this.onSessionClosed(change.key);
        }
        return;
      }
      if (change.type !== "session" || !change.key.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) return;
      const row = this.deps.store.getSession(change.key);
      if (row === null || row.archivedAt !== null) {
        this.onSessionClosed(change.key);
        return;
      }
      const wasRunning = this.runningState.get(change.key);
      const nowRunning = row.running === true;
      this.runningState.set(change.key, nowRunning);
      if (!nowRunning) this.failedTakeUp.delete(change.key);
      const openTurnId = this.readOpenTurnId(change.key);
      const active = this.activeTurns.get(change.key);
      if (active) {
        const rotated = !nowRunning || (active.turnId !== "" && openTurnId !== active.turnId) || (active.turnId === "" && openTurnId !== null);
        this.reconcileUndelivered(change.key, active);
        if (rotated) this.onTurnEnded(row);
      }
      this.reconcileRecentlyEnded(change.key);
      if (nowRunning && !this.activeTurns.has(change.key)) {
        const mustAdopt = this.failedTakeUp.has(change.key) || (wasRunning === undefined && !this.takeUpDone);
        if (openTurnId !== null) this.onTurnStarted(row, mustAdopt, openTurnId);
        else if (wasRunning !== true) this.onTurnStarted(row, mustAdopt, "");
      }
    });
    this.stopLive = this.deps.hub.live.addHeldListener((key, message) => {
      if (!key.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) return;
      this.onLiveMessage(key, message);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopStore?.();
    this.stopStore = null;
    this.stopLive?.();
    this.stopLive = null;
    for (const turn of this.activeTurns.values()) turn.stopHeartbeat();
    this.activeTurns.clear();
    this.stagedFrames.clear();
    this.stagedOverflow.clear();
    this.recentlyEndedFrames.clear();
    this.runningState.clear();
    this.instructionsCache.clear();
    this.outboundModeCache.clear();
    const closes: Promise<void>[] = [];
    for (const map of this.sessionServers.values()) {
      for (const entry of map.values()) {
        entry.generation++;
        if (entry.client) {
          const c = entry.client;
          entry.client = null;
          closes.push(c.close().catch(() => {}));
        }
      }
    }
    this.sessionServers.clear();
    this.hydratedEmpty.clear();
    await Promise.all(closes);
  }

  /// What the process before left, once it is gone (`previousGone`): `session_mcp` and the turn of each CMFT
  /// `/v1/connect` session mid-turn (`running = 1`, its kept turn gone on with as it was) or waking with pending
  /// deliveries, every one a page at a time by an index; a kept turn whose session runs no more ended as that process
  /// would have; and every report it kept unsent settled or sent again under its id. Each session on its own: one that
  /// fails is said and the rest go on.
  private takeUpAfterHandover(): void {
    if (!this.hasTables()) return;
    const db = this.deps.store.db;
    const hydrated = new Set<string>();
    const hydrateRow = (r: { chat_key?: string; session_mcp_json?: string; connect_id?: string }) => {
      const chatKey = typeof r.chat_key === "string" ? r.chat_key : "";
      if (chatKey === "" || hydrated.has(chatKey)) return;
      hydrated.add(chatKey);
      if (!this.deps.connectServerUrl) return;
      const cid = typeof r.connect_id === "string" ? r.connect_id : "";
      const raw = typeof r.session_mcp_json === "string" ? r.session_mcp_json : "";
      if (cid === "" || raw.length <= 2) return;
      const serverUrl = this.deps.connectServerUrl(cid);
      if (!serverUrl) return;
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) return;
      const validated = validateConnectSessionMcp(parsed, serverUrl);
      if (validated.length > 0) void this.syncSessionServers(chatKey, validated, 0);
    };
    const each = (what: string, key: string, f: () => void) => {
      try {
        f();
      } catch (error) {
        if (what === "running" && key !== "") this.failedTakeUp.add(key);
        log.warn("comma", `a CMFT session could not be taken up (${what})`, { session: key, error: (error as Error).message });
      }
    };
    const page = (sql: string, f: (r: { chat_key?: string; session_mcp_json?: string; connect_id?: string }) => void) => {
      const stmt = db.prepare(sql);
      for (let after = ""; ; ) {
        const rows = stmt.all(after, CMFT_TAKE_UP_PAGE) as { chat_key?: string; session_mcp_json?: string; connect_id?: string }[];
        for (const r of rows) f(r);
        if (rows.length < CMFT_TAKE_UP_PAGE) return;
        after = String(rows[rows.length - 1]!.chat_key ?? "");
      }
    };
    try {
      page(
        `SELECT c.chat_key, c.session_mcp_json, c.connect_id
         FROM sessions s
         JOIN cloud_channel_sessions c ON c.chat_key = s.key
         WHERE s.key > ?1 AND s.archived_at IS NULL AND s.running = 1 AND c.transport = 'connect'
         ORDER BY s.key ASC LIMIT ?2`,
        (r) => {
          const chatKey = typeof r.chat_key === "string" ? r.chat_key : "";
          // (its servers and its turn each taken up on their own: servers that cannot be read keep no turn from it)
          each("servers", chatKey, () => hydrateRow(r));
          each("running", chatKey, () => {
            const srow = this.deps.store.getSession(chatKey);
            if (srow !== null && srow.archivedAt === null && srow.running === true && !this.activeTurns.has(chatKey)) {
              this.onTurnStarted(srow, true, this.readOpenTurnId(chatKey) ?? "");
              this.runningState.set(chatKey, true);
            }
          });
        },
      );
      page(
        `SELECT DISTINCT c.chat_key, c.session_mcp_json, c.connect_id
         FROM deliveries d INDEXED BY deliveries_pending
         JOIN sessions s ON s.key = d.session
         JOIN cloud_channel_sessions c ON c.chat_key = d.session
         WHERE d.session > ?1 AND d.delivered_at IS NULL AND s.archived_at IS NULL AND c.transport = 'connect'
         ORDER BY d.session ASC LIMIT ?2`,
        (r) => each("waking", String(r.chat_key ?? ""), () => hydrateRow(r)),
      );
      this.takeUpDone = true;
    } catch (error) {
      log.warn("comma", "CMFT sessions could not be read as the station took over", { error: (error as Error).message });
    }
  }

  /// Lazily creates `cloud_channel_sessions` and `cloud_channel_inbound` (exact Pion schema).
  /// Must ONLY be called from top-level `dispatch()` outside any active store transaction.
  ensureTables(): void {
    if (this.tablesMigrated) return;
    const db = this.deps.store.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(CMFT_SCHEMA_SQL);
      const cols = new Set((db.prepare("PRAGMA table_info(cloud_channel_sessions)").all() as { name: string }[]).map((r) => r.name));
      if (!cols.has("thread_key")) {
        db.exec("ALTER TABLE cloud_channel_sessions ADD COLUMN thread_key TEXT NOT NULL DEFAULT ''");
      }
      const inCols = new Set((db.prepare("PRAGMA table_info(cloud_channel_inbound)").all() as { name: string }[]).map((r) => r.name));
      if (!inCols.has("prompt_text")) {
        db.exec("ALTER TABLE cloud_channel_inbound ADD COLUMN prompt_text TEXT NOT NULL DEFAULT ''");
      }
      db.exec("COMMIT");
      this.tablesPresent = true;
      this.tablesMigrated = true;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  /// Read-only table presence check (safe inside `store.subscribe` listeners: never opens a write transaction
  /// and never marks migrations complete before `ensureTables()` runs).
  private hasTables(): boolean {
    if (this.tablesPresent) return true;
    const row = this.deps.store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cloud_channel_sessions' LIMIT 1")
      .get();
    if (row !== undefined) {
      this.tablesPresent = true;
      return true;
    }
    return false;
  }

  private loadSessionRow(db: DatabaseSync, chatKey: string): CmftSessionRow | null {
    const r = db
      .prepare(
        "SELECT chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at FROM cloud_channel_sessions WHERE chat_key = ?1 LIMIT 1",
      )
      .get(chatKey) as Json | undefined;
    if (!r) return null;
    return {
      chatKey: String(r.chat_key ?? ""),
      threadKey: String(r.thread_key ?? ""),
      outboundMode: String(r.outbound_mode ?? "mcp_only"),
      contextRev: Number(r.context_rev ?? 0),
      systemInstructions: String(r.system_instructions ?? ""),
      sessionMcpJson: String(r.session_mcp_json ?? "{}"),
      metaJson: String(r.meta_json ?? "{}"),
      transport: String(r.transport ?? "station"),
      connectId: String(r.connect_id ?? ""),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  /// Extra system instructions for a CMFT session (`Hub.setExtraInstructions`).
  extraInstructions(sessionKey: string): string {
    if (!sessionKey.startsWith(CLOUD_CHANNEL_PREFIX)) return "";
    const cached = this.instructionsCache.get(sessionKey);
    if (cached !== undefined) return cached;
    if (!this.hasTables()) return "";
    const row = this.loadSessionRow(this.deps.store.db, sessionKey);
    const instr = row?.systemInstructions ?? "";
    this.instructionsCache.set(sessionKey, instr);
    return instr;
  }

  /// Whether a CMFT session is host-isolated (`Hub.setHostIsolated`, actor.ts `SessionDeps.hostIsolated`): an
  /// `mcp_only` one, whose owner's `system_instructions` are its only behavior contract and which answers only through
  /// the owner's MCP tools. It is told no still.fail chat rules or host memory and is declared none of `HOST_CHAT_TOOLS`
  /// (`sessionToolsFor`). A `channel_outbound` session, and any session that is not CMFT's, is not.
  hostIsolated(sessionKey: string): boolean {
    if (!sessionKey.startsWith(CLOUD_CHANNEL_PREFIX)) return false;
    let mode = this.outboundModeCache.get(sessionKey);
    if (mode === undefined) {
      if (!this.hasTables()) return false;
      mode = this.loadSessionRow(this.deps.store.db, sessionKey)?.outboundMode ?? "";
      this.outboundModeCache.set(sessionKey, mode);
    }
    return mode === "mcp_only";
  }

  private hasFailedSessionServer(chatKey: string): boolean {
    const map = this.sessionServers.get(chatKey);
    if (!map) return false;
    for (const entry of map.values()) {
      if (entry.failed) return true;
    }
    return false;
  }

  /// Lazily mounts persisted `session_mcp_json` for a `/v1/connect` session that has no in-memory servers yet
  /// (or has a previously failed server to retry after a hot handover or a dispatch that omitted `session_mcp`).
  private async hydrateSessionMcpFromDb(chatKey: string, waitMs: number, retryFailed = false): Promise<void> {
    if (!chatKey.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) return;
    if (this.hydratedEmpty.has(chatKey)) return;
    if (this.sessionServers.has(chatKey) && !(retryFailed && this.hasFailedSessionServer(chatKey))) return;
    if (!this.deps.connectServerUrl || !this.hasTables()) return;
    const row = this.loadSessionRow(this.deps.store.db, chatKey);
    if (row) this.outboundModeCache.set(chatKey, row.outboundMode);
    if (!row || row.transport !== "connect" || row.connectId === "" || row.sessionMcpJson === "") {
      this.hydratedEmpty.add(chatKey);
      return;
    }
    // (not read as an object of servers: which are its own is not known, never taken as none: `unreadable`)
    const parsed: unknown = JSON.parse(row.sessionMcpJson);
    if (!isPlainObject(parsed)) throw new Error("session_mcp is not an object of servers");
    if (Object.keys(parsed).length === 0) {
      this.hydratedEmpty.add(chatKey);
      return;
    }
    // (its connect off or gone: the names it declared stay its own, a global server of one hidden from it and a call
    // of one to be asked again: Pion `cmft_hydrate_from_db`'s `declared`)
    const serverUrl = this.deps.connectServerUrl(row.connectId);
    if (!serverUrl) {
      this.declaredServers.set(chatKey, new Set(Object.keys(parsed)));
      return;
    }
    this.declaredServers.delete(chatKey);
    let validated: ValidatedSessionMcpServer[];
    try {
      validated = validateConnectSessionMcp(parsed, serverUrl);
    } catch {
      // (declared yet refused as it stands now: still its own, never a global one's)
      this.declaredServers.set(chatKey, new Set(Object.keys(parsed)));
      return;
    }
    if (validated.length === 0) {
      this.hydratedEmpty.add(chatKey);
      return;
    }
    await this.syncSessionServers(chatKey, validated, waitMs);
  }

  /// Async per-session isolated MCP tools for `McpEndpoint.setSessionTools`: hydrates persisted `session_mcp` on
  /// first access after a handover and awaits any in-flight handshake up to `CMFT_MCP_WAKE_TIMEOUT_MS` so an agent's
  /// initial `tools/list` never caches an incomplete tool set (e.g. `station_tool` enum missing `cft__*`).
  async resolveSessionToolsFor(sessionKey: string, server?: string): Promise<SessionToolsSnapshot> {
    try {
      return await this.resolvingSessionTools(sessionKey, server);
    } catch (error) {
      // (its `session_mcp` not read: none of its asks of a server goes to a global one meanwhile: Pion `unreadable`)
      if (!sessionKey.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) throw error;
      log.warn("comma", "a CMFT session's MCP servers could not be read", { session: sessionKey, error: (error as Error).message });
      // (what it is withheld as its mode was last read, with no read again; its mode never read: withheld as isolated,
      // and nothing of it answered until it is: `modeUnknown`)
      const mode = this.outboundModeCache.get(sessionKey);
      if (mode === undefined) return { tools: [], unreadable: true, modeUnknown: true, withheld: HOST_CHAT_TOOL_SET };
      return mode === "mcp_only" ? { tools: [], unreadable: true, withheld: HOST_CHAT_TOOL_SET } : { tools: [], unreadable: true };
    }
  }

  private async resolvingSessionTools(sessionKey: string, server?: string): Promise<SessionToolsSnapshot> {
    // (a runtime let go as the station stops knows no session's servers: asked again, never told none or an unknown tool)
    const closing = () => sessionKey.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX) && this.closed;
    if (closing()) throw new Error("station is closing");
    if (sessionKey.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX)) {
      if (!this.sessionServers.has(sessionKey)) {
        await this.hydrateSessionMcpFromDb(sessionKey, CMFT_MCP_WAKE_TIMEOUT_MS);
      } else {
        const mounted = this.sessionServers.get(sessionKey);
        if (mounted) {
          // (`/mcp/x/<server>` waits for that session server alone: a slow one holds no other back)
          // (one naming no server of the session's waits for none of them)
          const own = server === undefined ? undefined : mounted.has(server) ? server : parseMount(server).server;
          const asked = own === undefined ? [...mounted.values()] : mounted.has(own) ? [mounted.get(own)!] : [];
          const pending: Promise<void>[] = [];
          let hasSettledFailed = false;
          for (const entry of asked) {
            if (!entry.settled && entry.connectPromise) pending.push(entry.connectPromise);
            else if (entry.settled && entry.failed) hasSettledFailed = true;
          }
          if (pending.length > 0) {
            // (each request its own while from when it came, whatever the session's delivery hold says)
            await Promise.race([
              Promise.all(pending),
              wall.sleep(CMFT_MCP_WAKE_TIMEOUT_MS), // timer: bounded fail-open wait for in-flight session_mcp handshake on tools/list
            ]);
          } else if (hasSettledFailed) {
            await this.hydrateSessionMcpFromDb(sessionKey, CMFT_MCP_WAKE_TIMEOUT_MS, true);
          }
        }
      }
    }
    if (closing()) throw new Error("station is closing");
    const snapshot = this.sessionToolsFor(sessionKey);
    // (each server listed with none of its tools marked, to reopen the session once it has some; with some cleared)
    for (const [name, entry] of this.sessionServers.get(sessionKey) ?? []) {
      if (server === undefined || name === server || name === parseMount(server).server) entry.emptyListed = entry.tools.length === 0;
    }
    this.syncHandoverReopen(sessionKey);
    const connecting = new Set<string>();
    for (const [name, entry] of this.sessionServers.get(sessionKey) ?? []) if (!entry.settled && !entry.failed) connecting.add(name);
    if (!this.sessionServers.has(sessionKey)) for (const name of this.declaredServers.get(sessionKey) ?? []) connecting.add(name);
    return connecting.size > 0 ? { ...snapshot, connecting } : snapshot;
  }

  /// The station's own tools a session is withheld, at once and with no session server's handshake waited on (what
  /// `/mcp/core` reads): `HOST_CHAT_TOOLS` for a host-isolated one.
  withheldFor(sessionKey: string): ReadonlySet<string> | undefined {
    return this.hostIsolated(sessionKey) ? HOST_CHAT_TOOL_SET : undefined;
  }

  /// Per-session isolated MCP tools (synchronous in-memory snapshot); a host-isolated session's withholds
  /// `HOST_CHAT_TOOLS`.
  sessionToolsFor(sessionKey: string): SessionToolsSnapshot {
    const withheld = this.withheldFor(sessionKey);
    const servers = this.sessionServers.get(sessionKey);
    if (!servers || servers.size === 0) {
      const declared = this.declaredServers.get(sessionKey);
      const shadow = declared && declared.size > 0 ? { shadowedServers: declared } : {};
      return withheld === undefined ? { tools: [], ...shadow } : { tools: [], withheld, ...shadow };
    }
    const shadowedServers = new Set<string>();
    const tools: Tool[] = [];
    for (const [srvName, entry] of servers) {
      shadowedServers.add(srvName);
      if (!entry.client || entry.tools.length === 0) continue;
      const rawToolNames = entry.tools.map((t) => t.name);
      const exported = exportedToolNames(srvName, rawToolNames);
      // (named for its mount, `sf-<display>`: a long server name's display is shortened, mcp.ts `externalServersFor`)
      const localNames = localToolNames(mountDisplayName(srvName), rawToolNames);
      for (const upstream of entry.tools) {
        const expName = exported.get(upstream.name);
        const localName = localNames.get(upstream.name);
        if (!expName || !localName || expName.length > MAX_TOOL_NAME_LEN) continue;
        const origName = upstream.name;
        const augmented = augmentCmftVfsTool(origName, upstream.description, upstream.inputSchema);
        tools.push({
          name: expName,
          mcpServer: srvName,
          mcpTool: localName,
          description: augmented.description ? `[${srvName}] ${augmented.description}` : `[${srvName}] ${origName}`,
          inputSchema: augmented.inputSchema,
          outward: true,
          run: async () => {
            throw new Error("session-scoped MCP tools run via content()");
          },
          content: async (callerSession, args, signal): Promise<ToolReply> => {
            if (callerSession !== sessionKey) {
              return { content: [{ type: "text", text: "session-scoped MCP tool is isolated to its owning session" }], isError: true };
            }
            const current = this.sessionServers.get(sessionKey)?.get(srvName);
            if (!current || !current.client) {
              return { content: [{ type: "text", text: `Session MCP server ${srvName} is not connected` }], isError: true };
            }
            const turn = this.activeTurns.get(sessionKey);
            if (turn) turn.mcpToolCalls += 1;
            const resolved = this.resolveCallMetaAndHeaders(sessionKey, srvName, current, origName, args);
            if ("error" in resolved) {
              return { content: [{ type: "text", text: resolved.error }], isError: true };
            }
            const client = current.client;
            const workspaceDir = this.deps.store.getSession(sessionKey)?.workspace || cmftSessionWorkspaceDir(this.deps.dataDir, sessionKey);
            return await callCmftVfsTool(origName, args, workspaceDir, (toolName, forwardedArgs, maxResultBytes) =>
              client.callTool(toolName, forwardedArgs, signal, resolved.meta ?? undefined, resolved.headersOverride, maxResultBytes),
            );
          },
        });
      }
    }
    return withheld === undefined ? { tools, shadowedServers } : { tools, shadowedServers, withheld };
  }

  private stageFrame(chatKey: string, frame: CmftFrameToken, prepend = false): void {
    const kept = (this.stagedFrames.get(chatKey) ?? []).filter((f) => f.frameId !== frame.frameId);
    const next = prepend ? [frame, ...kept] : [...kept, frame];
    if (next.length > CMFT_STAGED_MAX) {
      next.splice(0, next.length - CMFT_STAGED_MAX);
      this.stagedOverflow.add(chatKey);
      const turn = this.activeTurns.get(chatKey);
      if (turn && turn.ordinaryRouter) turn.overflowed = true;
    }
    this.stagedFrames.set(chatKey, next);
  }

  private applyConfirmedFrame(turn: ActiveTurn, frame: CmftFrameToken): void {
    const sid = frame.sourceMessageId;
    if (sid !== "") {
      const prev = turn.idCounts.get(sid);
      if (prev !== undefined) {
        turn.idCounts.set(sid, prev + 1);
        turn.first50Tokens.delete(sid);
      } else if (turn.first50Ids.length < CMFT_META_SOURCE_CAP) {
        turn.first50Ids.push(sid);
        turn.idCounts.set(sid, 1);
        turn.first50Tokens.set(sid, frame);
      } else {
        turn.idsTruncated = true;
      }
    }
    turn.lastConfirmed = frame;
  }

  /// Restores the single inbound frame owning persisted `session_mcp_json` (`_session_mcp_frame_id`)
  /// when adopting an ordinary-router turn with a trusted window. Older frames stay fail-closed;
  /// any strictly later inbound delivery in this turn latches `unnamedBlocked`.
  private restoreAdoptedMcpFrame(turn: ActiveTurn, cc: CmftSessionRow, windowUntrusted: boolean): void {
    if (!turn.ordinaryRouter || turn.overflowed || windowUntrusted) return;
    if (!this.deps.connectServerUrl) return;
    const frameId = readSessionMcpFrameId(cc.metaJson);
    const wantSha = readSessionMcpSha256(cc.metaJson);
    if (frameId === "" || wantSha === "" || cc.connectId === "" || cc.sessionMcpJson.length <= 2) return;
    if (sessionMcpSha256(cc.sessionMcpJson) !== wantSha) return;
    const serverUrl = this.deps.connectServerUrl(cc.connectId);
    if (!serverUrl) return;
    let cftUrl = "";
    let cftHeaders: Record<string, string> | null = null;
    try {
      const parsed = JSON.parse(cc.sessionMcpJson);
      if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) return;
      const validated = validateConnectSessionMcp(parsed, serverUrl);
      const cftHttp = validated.find((s) => s.name === "cft" && s.config.type === "http");
      if (!cftHttp || Object.keys(cftHttp.headers).length === 0) return;
      cftUrl = cftHttp.config.url;
      cftHeaders = { ...cftHttp.headers };
    } catch {
      return;
    }
    const db = this.deps.store.db;
    let tok: CmftFrameToken;
    let dr: { thread?: number; n?: number; delivered_at?: number | null; rid?: number } | undefined;
    try {
      const inbound = db
        .prepare("SELECT thread_key, metadata_json FROM cloud_channel_inbound WHERE id = ?1 AND chat_key = ?2 LIMIT 1")
        .get(frameId, turn.chatKey) as { thread_key?: string; metadata_json?: string } | undefined;
      if (!inbound || typeof inbound.metadata_json !== "string") return;
      const meta = JSON.parse(inbound.metadata_json);
      if (!isPlainObject(meta)) return;
      const inboundTk = typeof inbound.thread_key === "string" && inbound.thread_key !== "" ? inbound.thread_key : turn.threadKey;
      if (!isOrdinaryCmftRouter(meta, inboundTk)) return;
      dr = db
        .prepare(
          `SELECT d.thread, d.n, d.delivered_at, d.rowid AS rid
           FROM deliveries d
           JOIN entries e ON e.thread = d.thread AND e.n = d.n
           WHERE d.session = ?1 AND e.ts = ?2
           ORDER BY d.delivered_at DESC, d.rowid DESC
           LIMIT 1`,
        )
        .get(turn.chatKey, frameId) as { thread?: number; n?: number; delivered_at?: number | null; rid?: number } | undefined;
      if (!dr || typeof dr.thread !== "number" || typeof dr.n !== "number") return;
      tok = {
        frameId,
        thread: dr.thread,
        n: dr.n,
        metadata: meta,
        sourceMessageId: strField(meta, "source_message_id").trim(),
        cftUrl,
        cftHeaders,
      };
    } catch {
      return;
    }
    if (dr.delivered_at === null || dr.delivered_at === undefined) {
      this.stageFrame(turn.chatKey, tok);
      return;
    }
    if (typeof dr.delivered_at !== "number" || typeof dr.rid !== "number") return;
    if (dr.delivered_at > turn.batchAfterDeliveredAt || (dr.delivered_at === turn.batchAfterDeliveredAt && dr.rid > turn.batchAfterRowid)) {
      if (turn.confirmedFrameIds.size < CMFT_TURN_FRAMES_MAX) turn.confirmedFrameIds.add(tok.frameId);
      this.applyConfirmedFrame(turn, tok);
      if (turn.confirmedLog.length < CMFT_TURN_FRAMES_MAX) turn.confirmedLog.push(tok);
      else turn.confirmedLogTruncated = true;
      this.syncCftHeaders(turn.chatKey, tok);
      try {
        const later = db
          .prepare(
            `SELECT 1 FROM deliveries d
             JOIN entries e ON e.thread = d.thread AND e.n = d.n
             JOIN cloud_channel_inbound ci ON ci.id = e.ts AND ci.chat_key = d.session
             WHERE d.session = ?1 AND d.delivered_at IS NOT NULL
               AND (d.delivered_at > ?2 OR (d.delivered_at = ?2 AND d.rowid > ?3))
             LIMIT 1`,
          )
          .get(turn.chatKey, dr.delivered_at, dr.rid);
        if (later !== undefined) turn.unnamedBlocked = true;
      } catch {
        turn.unnamedBlocked = true;
      }
    }
  }

  private syncCftHeaders(chatKey: string, frame: CmftFrameToken | null): void {
    if (!frame?.cftUrl || !frame.cftHeaders || Object.keys(frame.cftHeaders).length === 0) return;
    const cft = this.sessionServers.get(chatKey)?.get("cft");
    if (cft?.type === "http" && cft.url === frame.cftUrl && cft.client && !cft.failed) {
      cft.headers = { ...frame.cftHeaders };
      cft.client.updateHeaders?.(cft.headers);
    }
  }

  private isInboundFrame(chatKey: string, frameId: string): boolean {
    if (!this.hasTables()) return true;
    try {
      return this.deps.store.db.prepare("SELECT 1 FROM cloud_channel_inbound WHERE id = ?1 AND chat_key = ?2 LIMIT 1").get(frameId, chatKey) !== undefined;
    } catch {
      return true;
    }
  }

  private hasOtherTurnSourceId(sessionKey: string, turn: ActiveTurn, frameId: string, targetId: string): boolean {
    if (!this.hasTables()) return true;
    const db = this.deps.store.db;
    try {
      const page = db.prepare(
        `SELECT ci.id AS cid, ci.metadata_json, d.delivered_at, d.rowid AS rid
         FROM deliveries d
         JOIN entries e ON e.thread = d.thread AND e.n = d.n
         JOIN cloud_channel_inbound ci ON ci.id = e.ts AND ci.chat_key = d.session
         WHERE d.session = ?1
           AND d.delivered_at IS NOT NULL
           AND (d.delivered_at > ?2 OR (d.delivered_at = ?2 AND d.rowid > ?3))
         ORDER BY d.delivered_at ASC, d.rowid ASC
         LIMIT ${CMFT_META_PAGE}`,
      );
      let at = turn.batchAfterDeliveredAt;
      let rid = turn.batchAfterRowid;
      for (;;) {
        const got = page.all(sessionKey, at, rid) as { cid: string; metadata_json: string; delivered_at: number; rid: number }[];
        for (const r of got) {
          if (r.cid === frameId) continue;
          const parsed = JSON.parse(r.metadata_json);
          if (!isPlainObject(parsed)) return true;
          const sid = typeof parsed.source_message_id === "string" ? parsed.source_message_id.trim() : "";
          if (sid === targetId) return true;
        }
        if (got.length < CMFT_META_PAGE) break;
        at = got[got.length - 1]!.delivered_at;
        rid = got[got.length - 1]!.rid;
      }
    } catch {
      return true;
    }
    return false;
  }

  /// Promotes staged frames into the live turn ONLY after initial prompt succeeds or `steer` returns true.
  confirmTurnFrames(chatKey: string, turnId: string, frameIds: readonly string[]): void {
    const turn = this.activeTurns.get(chatKey);
    const list = this.stagedFrames.get(chatKey);
    if (!chatKey.startsWith(CLOUD_CHANNEL_CONNECT_PREFIX) || turnId === "" || !turn || !turn.ordinaryRouter || turn.turnId === "" || turn.turnId !== turnId || frameIds.length === 0) {
      return;
    }
    if (!list?.length) {
      for (const id of frameIds) {
        if (turn.confirmedFrameIds.has(id)) continue;
        if (this.isInboundFrame(chatKey, id)) {
          turn.unnamedBlocked = true;
          turn.unstagedInbound = true;
          turn.idsTruncated = true;
          return;
        }
      }
      return;
    }
    for (const id of frameIds) {
      const idx = list.findIndex((f) => f.frameId === id);
      if (idx < 0) {
        if (!turn.confirmedFrameIds.has(id) && this.isInboundFrame(chatKey, id)) {
          turn.unnamedBlocked = true;
          turn.unstagedInbound = true;
          turn.idsTruncated = true;
        }
        continue;
      }
      const frame = list.splice(idx, 1)[0]!;
      if (turn.confirmedFrameIds.size < CMFT_TURN_FRAMES_MAX) turn.confirmedFrameIds.add(frame.frameId);
      this.applyConfirmedFrame(turn, frame);
      if (turn.confirmedLog.length < CMFT_TURN_FRAMES_MAX) turn.confirmedLog.push(frame);
      else turn.confirmedLogTruncated = true;
      this.syncCftHeaders(chatKey, frame);
    }
    if (list.length === 0) {
      this.stagedFrames.delete(chatKey);
      this.stagedOverflow.delete(chatKey);
    }
  }

  /// Reconciles confirmed frames rolled back to `delivered_at IS NULL` in SQLite (including `actor_store.pion` direct writes).
  private reconcileUndelivered(chatKey: string, turn: ActiveTurn): void {
    if (!turn.ordinaryRouter || (turn.confirmedLog.length === 0 && turn.lastConfirmed === null)) return;
    const db = this.deps.store.db;
    const pendingRows = db
      .prepare(CMFT_PENDING_DELIVERIES_SQL)
      .all(chatKey) as { thread: number; n: number }[];
    if (pendingRows.length === 0) return;
    const pendingKeys = pendingRows.length < 512 ? new Set(pendingRows.map((r) => `${r.thread}:${r.n}`)) : null;
    const isUndelivered = (f: CmftFrameToken) =>
      pendingKeys !== null
        ? pendingKeys.has(`${f.thread}:${f.n}`)
        : db.prepare("SELECT 1 FROM deliveries WHERE thread = ?1 AND n = ?2 AND session = ?3 AND delivered_at IS NULL LIMIT 1").get(f.thread, f.n, chatKey) !== undefined;
    const kept: CmftFrameToken[] = [];
    const withdrawn: CmftFrameToken[] = [];
    for (const f of turn.confirmedLog) {
      if (isUndelivered(f)) withdrawn.push(f);
      else kept.push(f);
    }
    const lastWithdrawn =
      turn.lastConfirmed !== null && !turn.confirmedLog.includes(turn.lastConfirmed) && isUndelivered(turn.lastConfirmed);
    if (lastWithdrawn && turn.lastConfirmed) withdrawn.push(turn.lastConfirmed);
    const stagedKeys = new Set((this.stagedFrames.get(chatKey) ?? []).map((f) => `${f.thread}:${f.n}`));
    const hasUnstagedPending =
      pendingRows.length >= 512 || pendingRows.some((r) => !stagedKeys.has(`${r.thread}:${r.n}`));
    if (withdrawn.length === 0 && !(turn.confirmedLogTruncated && hasUnstagedPending)) return;
    for (let i = withdrawn.length - 1; i >= 0; i--) {
      turn.confirmedFrameIds.delete(withdrawn[i]!.frameId);
      this.stageFrame(chatKey, withdrawn[i]!, true);
    }
    if (turn.confirmedLogTruncated) {
      turn.confirmedFrameIds.clear();
      turn.overflowed = true;
      turn.lastConfirmed = null;
      turn.first50Ids = [];
      turn.idsTruncated = true;
      turn.idCounts.clear();
      turn.first50Tokens.clear();
      turn.confirmedLog = [];
      this.stagedOverflow.add(chatKey);
      return;
    }
    turn.confirmedLog = kept;
    turn.first50Ids = [];
    turn.idsTruncated = turn.ordinaryRouter && (turn.windowUntrusted || turn.unstagedInbound);
    turn.idCounts.clear();
    turn.first50Tokens.clear();
    turn.lastConfirmed = null;
    for (const f of kept) this.applyConfirmedFrame(turn, f);
    this.syncCftHeaders(chatKey, turn.lastConfirmed);
  }

  /// Restores frames rolled back to `delivered_at IS NULL` after `endTurn`/`setRunning(false)` removed `activeTurns`.
  private reconcileRecentlyEnded(chatKey: string): void {
    const ended = this.recentlyEndedFrames.get(chatKey);
    if (!ended) return;
    const db = this.deps.store.db;
    const pendingRows = db
      .prepare(CMFT_PENDING_DELIVERIES_SQL)
      .all(chatKey) as { thread: number; n: number }[];
    if (pendingRows.length === 0) return;
    const pendingKeys = pendingRows.length < 512 ? new Set(pendingRows.map((r) => `${r.thread}:${r.n}`)) : null;
    const isUndelivered = (f: CmftFrameToken) =>
      pendingKeys !== null
        ? pendingKeys.has(`${f.thread}:${f.n}`)
        : db.prepare("SELECT 1 FROM deliveries WHERE thread = ?1 AND n = ?2 AND session = ?3 AND delivered_at IS NULL LIMIT 1").get(f.thread, f.n, chatKey) !== undefined;
    const remaining: CmftFrameToken[] = [];
    const moved: CmftFrameToken[] = [];
    for (const f of ended.frames) {
      if (isUndelivered(f)) moved.push(f);
      else remaining.push(f);
    }
    for (let i = moved.length - 1; i >= 0; i--) this.stageFrame(chatKey, moved[i]!, true);
    ended.frames = remaining;
    if (ended.truncated) {
      const stagedKeys = new Set((this.stagedFrames.get(chatKey) ?? []).map((f) => `${f.thread}:${f.n}`));
      const hasUnstagedPending =
        pendingRows.length >= 512 || pendingRows.some((r) => !stagedKeys.has(`${r.thread}:${r.n}`));
      if (moved.length > 0 || hasUnstagedPending) this.stagedOverflow.add(chatKey);
    }
    if (ended.frames.length === 0 && !ended.truncated) this.recentlyEndedFrames.delete(chatKey);
  }

  private isSessionOrdinaryRouter(sessionKey: string): boolean {
    const threadKey = cmftThreadKeyOf(sessionKey);
    if (threadKey === null || !threadKey.startsWith("cmft:router:") || threadKey.startsWith("cmft:swarm_request:")) return false;
    const active = this.activeTurns.get(sessionKey);
    if (active) return active.ordinaryRouter;
    if (!this.hasTables()) return true;
    const cc = this.loadSessionRow(this.deps.store.db, sessionKey);
    if (!cc) return true;
    let meta: Record<string, Json> = {};
    try {
      const parsed = JSON.parse(cc.metaJson);
      if (isPlainObject(parsed)) meta = parsed;
    } catch {}
    return isOrdinaryCmftRouter(meta, cc.threadKey || threadKey);
  }

  private resolveCallMetaAndHeaders(
    sessionKey: string, srvName: string, entry: SessionServerEntry, origName: string, args: Record<string, unknown>,
  ): { meta: Record<string, unknown> | null; headersOverride?: Record<string, string> } | { error: string } {
    const useLiveTokens = srvName === "cft" && entry.type === "http" && this.isSessionOrdinaryRouter(sessionKey);
    const turn = this.activeTurns.get(sessionKey);
    if (useLiveTokens && turn && turn.ordinaryRouter) this.reconcileUndelivered(sessionKey, turn);
    const classified = useLiveTokens ? classifyTaskCreateCall(origName, args) : null;
    const metaTarget = classified?.sourceId ?? turn?.lastConfirmed?.sourceMessageId ?? "";
    const meta = this.buildCallMeta(sessionKey, useLiveTokens, metaTarget);
    if (!useLiveTokens) return { meta };
    if (classified !== null) {
      if (classified.sourceId !== null) {
        const targetId = classified.sourceId;
        if (!turn || !turn.ordinaryRouter || turn.overflowed || turn.idCounts.get(targetId) !== 1) {
          const why = turn?.adopted ? " (or arrived before a station handover; wait for the next turn or ask for a follow-up)" : "";
          return { error: `task_source_invalid: no unique active-turn credentials for source_message_id ${targetId}${why}` };
        }
        const matched = turn.first50Tokens.get(targetId);
        if (!matched || matched.cftUrl !== entry.url || !matched.cftHeaders || Object.keys(matched.cftHeaders).length === 0) {
          return { error: `task_source_invalid: source_message_id ${targetId} has no matching HTTP credentials` };
        }
        if (turn.adopted && this.hasOtherTurnSourceId(sessionKey, turn, matched.frameId, targetId)) {
          return { error: `task_source_invalid: source_message_id ${targetId} is ambiguous across handover or could not be verified` };
        }
        return { meta, headersOverride: { ...matched.cftHeaders } };
      }
      if (!turn || !turn.ordinaryRouter || turn.overflowed || turn.unnamedBlocked || !turn.lastConfirmed || turn.lastConfirmed.cftUrl !== entry.url || !turn.lastConfirmed.cftHeaders || Object.keys(turn.lastConfirmed.cftHeaders).length === 0) {
        const why = turn?.adopted && turn.unnamedBlocked && !turn.overflowed
          ? " (an unstaged pre-handover message was delivered; pass source_message_id explicitly)"
          : turn?.adopted && !turn.lastConfirmed
            ? " (turn was adopted across a station handover; wait for a new message or the next turn)"
            : "";
        return { error: `task_source_invalid: no active-turn last-confirmed HTTP credentials for unnamed task.create${why}` };
      }
      return { meta, headersOverride: { ...turn.lastConfirmed.cftHeaders } };
    }
    if (turn && turn.ordinaryRouter && turn.lastConfirmed && turn.lastConfirmed.cftUrl === entry.url && turn.lastConfirmed.cftHeaders && Object.keys(turn.lastConfirmed.cftHeaders).length > 0) {
      return { meta, headersOverride: { ...turn.lastConfirmed.cftHeaders } };
    }
    return { meta, headersOverride: { ...entry.headers } };
  }

  private buildCallMeta(sessionKey: string, useLiveTokens: boolean, targetId = ""): Record<string, unknown> | null {
    const threadKey = cmftThreadKeyOf(sessionKey);
    if (threadKey === null || !this.hasTables()) return null;
    const db = this.deps.store.db;
    const turn = this.activeTurns.get(sessionKey);
    // Live non-adopted ordinary-router `cft` HTTP turns read strictly from `first50Ids` / `idsTruncated` / `lastConfirmed`.
    // Adopted turns stay on SQLite paging so pre- and post-handover sources both stay visible to Cue's provenance checks.
    if (useLiveTokens) {
      if (turn && turn.ordinaryRouter && !turn.adopted) {
        return turn.lastConfirmed
          ? buildChannelMcpMeta(threadKey, turn.lastConfirmed.metadata, turn.first50Ids, turn.idsTruncated || turn.overflowed)
          : buildChannelMcpMeta(threadKey, {}, [], turn.idsTruncated || turn.overflowed);
      }
      if (!turn) return buildChannelMcpMeta(threadKey, {}, []);
    }
    // Pre-PR SQLite delivery paging for adopted turns, non-ordinary routers (Worker / swarm_task_request),
    // legacy `type: "sse"`, and non-`cft` servers.
    let rows: { metadata_json: string }[] = [];
    if (turn) {
      const page = db.prepare(
        `SELECT ci.metadata_json, d.delivered_at, d.rowid AS rid
         FROM deliveries d
         JOIN entries e ON e.thread = d.thread AND e.n = d.n
         JOIN cloud_channel_inbound ci ON ci.id = e.ts AND ci.chat_key = d.session
         WHERE d.session = ?1
           AND d.delivered_at IS NOT NULL
           AND (d.delivered_at > ?2 OR (d.delivered_at = ?2 AND d.rowid > ?3))
         ORDER BY d.delivered_at ASC, d.rowid ASC
         LIMIT ${CMFT_META_PAGE}`,
      );
      let at = turn.batchAfterDeliveredAt;
      let rid = turn.batchAfterRowid;
      for (;;) {
        const got = page.all(sessionKey, at, rid) as { metadata_json: string; delivered_at: number; rid: number }[];
        rows.push(...got);
        if (got.length < CMFT_META_PAGE) break;
        at = got[got.length - 1]!.delivered_at;
        rid = got[got.length - 1]!.rid;
      }
    }
    if (rows.length === 0) {
      rows = db
        .prepare(
          `SELECT ci.metadata_json
           FROM deliveries d
           JOIN entries e ON e.thread = d.thread AND e.n = d.n
           JOIN cloud_channel_inbound ci ON ci.id = e.ts AND ci.chat_key = d.session
           WHERE d.session = ?1
             AND d.delivered_at IS NOT NULL
           ORDER BY d.delivered_at DESC, d.rowid DESC
           LIMIT 1`,
        )
        .all(sessionKey) as { metadata_json: string }[];
    }
    if (rows.length === 0) return null;
    const ids: string[] = [];
    const seen = new Set<string>();
    let latest: Record<string, Json> = {};
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.metadata_json);
        if (isPlainObject(parsed)) {
          collectSourceIds(parsed, ids, seen);
          latest = parsed;
        }
      } catch {}
    }
    let metaTrunc = useLiveTokens && turn !== undefined && turn.adopted && (turn.overflowed || turn.idsTruncated);
    let outIds = ids;
    if (useLiveTokens && turn !== undefined && turn.adopted && ids.length > CMFT_META_SOURCE_CAP) {
      metaTrunc = true;
      outIds = ids.slice(0, CMFT_META_SOURCE_CAP);
      if (targetId !== "" && !outIds.includes(targetId) && ids.includes(targetId)) {
        outIds[CMFT_META_SOURCE_CAP - 1] = targetId;
      }
    }
    return buildChannelMcpMeta(threadKey, latest, outIds, metaTrunc);
  }

  /// Mounts or refreshes per-session MCP servers (isolated from global `config.json`).
  /// Updates Bearer headers in-place when `type` + `url` are unchanged, and awaits initial
  /// handshake up to `CMFT_MCP_WAKE_TIMEOUT_MS` (fail-open) so first-turn tools are ready.
  async syncSessionServers(
    chatKey: string,
    validated: readonly ValidatedSessionMcpServer[],
    waitMs = CMFT_MCP_WAKE_TIMEOUT_MS,
    // (a session already running its turns before, though none mounted here: its first server added is a change)
    existingSession = false,
  ): Promise<void> {
    let map = this.sessionServers.get(chatKey);
    if (!map) {
      map = new Map();
      this.sessionServers.set(chatKey, map);
    }
    const desiredNames = new Set(validated.map((s) => s.name));
    // (a session already mounted whose servers' names changed: its warm process mounts them anew; new headers alone
    // keep it: Pion `CmftState::mount`)
    const renamed = (map.size > 0 || existingSession) && (map.size !== desiredNames.size || [...desiredNames].some((n) => !map!.has(n)));
    if (renamed) void this.deps.hub.notifySessionChanged(chatKey, true).catch(() => {});
    this.declaredServers.delete(chatKey);
    const closes: Promise<void>[] = [];
    for (const [existingName, entry] of [...map.entries()]) {
      if (!desiredNames.has(existingName)) {
        entry.generation++;
        map.delete(existingName);
        if (entry.client) {
          const c = entry.client;
          entry.client = null;
          closes.push(c.close().catch(() => {}));
        }
      }
    }
    if (closes.length > 0) void Promise.all(closes);

    if (validated.length > 0) this.hydratedEmpty.delete(chatKey);
    const pendingConnects: Promise<void>[] = [];
    for (const srv of validated) {
      const existing = map.get(srv.name);
      if (existing && existing.type === srv.config.type && existing.url === srv.config.url && existing.client && !existing.failed) {
        // Never overwrite an active ordinary-router turn's `cft` HTTP default headers before confirmation.
        const active = this.activeTurns.get(chatKey);
        if (!(srv.name === "cft" && srv.config.type === "http" && active?.ordinaryRouter === true)) {
          existing.headers = { ...srv.headers };
          existing.client.updateHeaders?.(existing.headers);
        }
        if (!existing.settled && existing.connectPromise) {
          pendingConnects.push(existing.connectPromise);
        }
        continue;
      }
      if (existing) {
        existing.generation++;
        if (existing.client) {
          const old = existing.client;
          existing.client = null;
          void old.close().catch(() => {});
        }
      }
      const entry: SessionServerEntry = {
        name: srv.name,
        type: srv.config.type,
        url: srv.config.url,
        headers: { ...srv.headers },
        client: null,
        tools: [],
        settled: false,
        failed: false,
        connectPromise: null,
        generation: (existing?.generation ?? 0) + 1,
        // (a server listed empty before is still owed its reopen when the one replacing it has tools)
        emptyListed: existing?.emptyListed ?? false,
      };
      const gen = entry.generation;
      const client: McpClient = this.deps.makeClient
        ? this.deps.makeClient(srv.name, srv.config)
        : new RemoteMcpClient(
            srv.name,
            srv.config,
            {
              onToolsChanged: () => {
                if (this.closed || entry.generation !== gen || entry.client !== client) return;
                void client
                  .listTools()
                  .then((tools) => {
                    if (entry.generation === gen && entry.client === client) {
                      entry.tools = tools;
                      if (tools.length > 0 && entry.emptyListed) {
                        entry.emptyListed = false;
                        this.syncHandoverReopen(chatKey);
                        void this.deps.hub.notifySessionChanged(chatKey, true).catch(() => {});
                      }
                    }
                  })
                  .catch(() => {});
              },
              onExit: () => {
                if (entry.generation === gen && entry.client === client) {
                  entry.tools = [];
                  entry.failed = true;
                }
              },
            },
            this.deps.fetchImpl,
          );
      entry.client = client;
      const p = client
        .connect()
        .then(async (tools) => {
          if (this.closed || entry.generation !== gen || entry.client !== client) {
            void client.close().catch(() => {});
            return;
          }
          entry.tools = tools;
          entry.settled = true;
          entry.failed = false;
          if (tools.length > 0 && entry.emptyListed) {
            entry.emptyListed = false;
            this.syncHandoverReopen(chatKey);
            await this.deps.hub.notifySessionChanged(chatKey, true).catch(() => {});
          }
        })
        .catch((error) => {
          if (entry.generation === gen) {
            entry.settled = true;
            entry.failed = true;
            log.warn("comma", "session-scoped MCP handshake failed", {
              session: chatKey,
              server: srv.name,
              error: (error as Error).message,
            });
          }
        });
      entry.connectPromise = p;
      map.set(srv.name, entry);
      pendingConnects.push(p);
    }
    if (map.size === 0) this.sessionServers.delete(chatKey);
    this.syncHandoverReopen(chatKey);
    if (pendingConnects.length > 0 && waitMs > 0) {
      await Promise.race([
        Promise.all(pendingConnects),
        wall.sleep(waitMs), // timer: bounded fail-open readiness wait for newly mounted session_mcp servers
      ]);
    }
  }

  removeSessionServers(chatKey: string): void {
    this.hydratedEmpty.delete(chatKey);
    this.handoverReopenSessions.delete(chatKey);
    const map = this.sessionServers.get(chatKey);
    if (!map) return;
    this.sessionServers.delete(chatKey);
    for (const entry of map.values()) {
      entry.generation++;
      if (entry.client) {
        const c = entry.client;
        entry.client = null;
        void c.close().catch(() => {});
      }
    }
  }

  /// Whether session `chatKey` has a server listed with no tools and none yet, kept for a handover.
  private syncHandoverReopen(chatKey: string): void {
    const listedEmpty = [...(this.sessionServers.get(chatKey)?.values() ?? [])].some((entry) => entry.emptyListed);
    if (listedEmpty) this.handoverReopenSessions.add(chatKey);
    else this.handoverReopenSessions.delete(chatKey);
  }

  /// Whether session `chatKey`'s process is to be said `stale` at a handover (hub.ts `setHandoverReopen`).
  handoverReopen(chatKey: string): boolean {
    return this.handoverReopenSessions.has(chatKey);
  }

  /// The sessions `handoverReopen` names, as of now: taken before `close`, read by the handover after it.
  handoverReopenSnapshot(): Set<string> {
    return new Set(this.handoverReopenSessions);
  }

  private onSessionClosed(chatKey: string): void {
    this.removeSessionServers(chatKey);
    this.declaredServers.delete(chatKey);
    this.pendingIdle.delete(chatKey);
    this.activeTurns.get(chatKey)?.stopHeartbeat();
    this.activeTurns.delete(chatKey);
    this.stagedFrames.delete(chatKey);
    this.stagedOverflow.delete(chatKey);
    this.recentlyEndedFrames.delete(chatKey);
    this.runningState.delete(chatKey);
    this.instructionsCache.delete(chatKey);
    this.outboundModeCache.delete(chatKey);
  }

  /// What a dispatch to connect `connectId` runs on when Cue does not say: a Worker's its own (`workerBind`), where it
  /// has one, else the connect's `bind` (a Router's always).
  private connectBindFor(connectId: string, worker: boolean): CmftConnectBind | null {
    const bind = this.bindOfConnect(connectId, worker);
    return bind ? cmftBindOf(bind) : null;
  }

  private bindOfConnect(connectId: string, worker: boolean): ConnectBind | undefined {
    const found = this.connectOf(connectId);
    return (worker ? found?.workerBind : undefined) ?? found?.bind;
  }

  private connectOf(connectId: string): Connect | undefined {
    const connects = this.deps.hub.config().connects;
    return Array.isArray(connects) ? connects.find((c) => c.id === connectId) : undefined;
  }

  /// The automatic run of what a dispatch to connect `connectId` runs on (`bind.auto`; a Worker's `workerBind.auto`).
  private connectAutoFor(connectId: string, worker: boolean): AutoBind | undefined {
    return this.bindOfConnect(connectId, worker)?.auto;
  }

  private isTargetServed(targetWs: string | null, target: CmftSessionTarget): boolean {
    const rt = target.runtime !== "" ? runtimeNamed(target.runtime) : null;
    if (rt === null) return false;
    const config = this.deps.hub.config();
    const home = this.deps.hub.workspaces()[0] ?? null;
    const bound = target.profileIds !== null && target.profileIds.length > 0 ? target.profileIds : null;
    return config.profiles.some(
      (p) =>
        p.enabled !== false &&
        allowedIn(p, targetWs, home) &&
        (bound === null || bound.includes(p.id)) &&
        p.runtimes.includes(rt) &&
        serves(p, target.model),
    );
  }

  private bindFallbacksFor(
    connectId: string,
    effort: string,
    infer: (model: string, preferredRuntime: string) => string,
  ): CmftSessionTarget[] {
    const out: CmftSessionTarget[] = [];
    const fallbackMsg = { runtime: "", model: "", effort };
    const wb = this.connectBindFor(connectId, true);
    if (wb !== null) out.push(resolveCmftConnectTarget(fallbackMsg, wb, infer));
    const rb = this.connectBindFor(connectId, false);
    if (rb !== null) {
      const t = resolveCmftConnectTarget(fallbackMsg, rb, infer);
      if (out.length === 0 || cmftTargetSignature(out[0]!) !== cmftTargetSignature(t)) out.push(t);
    }
    return out;
  }

  /// Monotonic fallback for an `auto` tier target whose explicit `model` is not served by any enabled workspace account.
  /// Mirrors Pion `cmft_resolve_auto_target`: falls back to served `medium`, then explicit `bind`, before runtime default.
  private resolveAutoTarget(
    targetWs: string | null,
    connectId: string,
    tier: Tier,
    requested: CmftSessionTarget,
    medium: CmftSessionTarget | null,
    effort: string,
    infer: (model: string, preferredRuntime: string) => string,
  ): { target: CmftSessionTarget; warn: Record<string, unknown> | null } {
    if (requested.model === null) return { target: requested, warn: null };
    if (this.isTargetServed(targetWs, requested)) return { target: requested, warn: null };
    let effective: CmftSessionTarget = { ...requested, model: null };
    let fallback: "medium" | "bind" | "runtime_default" = "runtime_default";
    if (medium !== null && medium.model !== null && this.isTargetServed(targetWs, medium)) {
      effective = medium;
      fallback = "medium";
    } else {
      for (const b of this.bindFallbacksFor(connectId, effort, infer)) {
        if (b.model !== null && this.isTargetServed(targetWs, b)) {
          effective = b;
          fallback = "bind";
          break;
        }
      }
    }
    return {
      target: effective,
      warn: {
        connect_id: connectId,
        tier,
        runtime: requested.runtime,
        model: requested.model,
        fallback,
        fallback_runtime: effective.runtime,
        fallback_model: effective.model,
      },
    };
  }

  /// Shared auto-tier decision resolver for both `dispatchNow` and `putOnTier`:
  /// computes the effective target and matching `_applied_target_sig` (`auto` or `auto_fb(auto, effective)`).
  private resolveAutoDecision(
    targetWs: string | null,
    connectId: string,
    tier: Tier,
    targets: Record<Tier, CmftSessionTarget>,
    effort: string,
    infer: (model: string, preferredRuntime: string) => string,
  ): { target: CmftSessionTarget; nextSig: string; warn: Record<string, unknown> | null } {
    const requested = targets[tier];
    const { target: effective, warn } = this.resolveAutoTarget(
      targetWs,
      connectId,
      tier,
      requested,
      tier !== "medium" ? targets.medium : null,
      effort,
      infer,
    );
    const baseSig = cmftAutoSignature(targets);
    const nextSig = warn !== null ? cmftAutoFallbackSignature(baseSig, effective) : baseSig;
    return { target: effective, nextSig, warn };
  }

  private inferRuntimeForModel(
    targetWs: string | null,
    model: string,
    preferredRuntime: string,
  ): string {
    const config = this.deps.hub.config();
    const home = this.deps.hub.workspaces()[0] ?? null;
    const enabled = config.profiles.filter(
      (p) => p.enabled !== false && allowedIn(p, targetWs, home),
    );
    const prefRt = preferredRuntime !== "" ? runtimeNamed(preferredRuntime) : null;
    if (prefRt !== null && enabled.some((p) => p.runtimes.includes(prefRt) && serves(p, model))) {
      return prefRt;
    }
    for (const p of enabled) {
      if (!serves(p, model)) continue;
      const rt = p.runtimes[0];
      if (rt !== undefined && rt !== "acp") return rt;
    }
    return preferredRuntime;
  }

  private pickRuntimeAndProfile(
    targetWs: string | null,
    wantRuntime: string,
    wantModel: string | null,
    boundProfileIds: readonly string[] | null = null,
  ): {
    runtime: string;
    profileId: string;
    model: string | null;
    profilePinned: boolean;
    profiles: string[] | null;
  } {
    const config = this.deps.hub.config();
    const home = this.deps.hub.workspaces()[0] ?? null;
    const enabled = config.profiles.filter(
      (p) => p.enabled !== false && allowedIn(p, targetWs, home),
    );
    const pickFrom = (pool: typeof enabled, model: string | null, runtime: NonNullable<ReturnType<typeof runtimeNamed>>) => {
      const boundFits =
        boundProfileIds !== null && boundProfileIds.length > 0
          ? pool.filter((p) => boundProfileIds.includes(p.id))
          : [];
      const picked =
        boundFits.length === 1
          ? boundFits[0]!
          : this.deps.hub.accounts.pick(boundFits.length > 0 ? boundFits : pool, model, false, { newChat: runtime });
      // The session keeps the whole pool it is bound to, not the part running now, so one back later is rotated onto;
      // it is pinned only to a pool of one it is on (Pion keeps `sessions.profiles` the same).
      const bound = boundProfileIds !== null && boundProfileIds.length > 0 ? [...boundProfileIds] : null;
      return {
        profileId: picked.id,
        profilePinned: bound !== null && bound.length === 1 && bound[0] === picked.id,
        profiles: bound,
      };
    };
    const wantedRt = wantRuntime !== "" ? runtimeNamed(wantRuntime) : null;
    if (wantedRt === "acp") {
      const id = boundProfileIds?.length === 1 ? boundProfileIds[0] : undefined;
      const profile = enabled.find((p) => p.id === id && p.runtime === "acp" && serves(p, wantModel));
      if (profile === undefined) throw new Error("The ACP connect must bind one enabled profile that serves its model in the home workspace");
      return { runtime: wantedRt, profileId: profile.id, model: wantModel, profilePinned: true, profiles: [profile.id] };
    }
    if (wantedRt !== null) {
      const boundRt =
        boundProfileIds !== null && boundProfileIds.length > 0
          ? enabled.filter((p) => boundProfileIds.includes(p.id) && p.runtimes.includes(wantedRt))
          : [];
      const rtCandidates = boundRt.length > 0 ? boundRt : enabled.filter((p) => p.runtimes.includes(wantedRt));
      const fitsModel = rtCandidates.filter((p) => serves(p, wantModel));
      if (fitsModel.length > 0) {
        const chosen = pickFrom(fitsModel, wantModel, wantedRt);
        return { runtime: wantedRt, model: wantModel, ...chosen };
      }
      if (rtCandidates.length > 0) {
        const chosen = pickFrom(rtCandidates, null, wantedRt);
        return { runtime: wantedRt, model: null, ...chosen };
      }
    }
    for (const p of enabled) {
      const rt = p.runtimes[0];
      if (rt !== undefined && rt !== "acp") {
        const fits = enabled.filter((cand) => cand.runtimes.includes(rt));
        const chosen = pickFrom(fits, null, rt);
        return { runtime: rt, model: null, ...chosen };
      }
    }
    throw new Error("no enabled agent profile is available in this workspace for cmft.dispatch");
  }

  private resolveAllowedEffort(
    targetWs: string | null,
    runtime: string,
    model: string | null,
    rawEffort: string,
    profile: string | null,
  ): string | null {
    const normalized = normalizeCmftEffort(rawEffort);
    if (normalized === null) return null;
    const rt = runtimeNamed(runtime);
    if (rt === null) return null;
    const accounts = this.deps.hub.accounts;
    if (typeof accounts.modelEfforts === "function") {
      try {
        const home = this.deps.hub.workspaces()[0] ?? null;
        // The levels of the account it runs on, as `connects.ts` checked them against it.
        const allowed = accounts.modelEfforts(
          rt,
          model,
          profile,
          (p) => p.enabled !== false && allowedIn(p, targetWs, home),
        );
        if (allowed.length > 0 && !allowed.includes(normalized)) {
          return null;
        }
      } catch {}
    }
    return normalized;
  }

  /// Checks whether `row` landed on `target`, validating `target.effort` against what `row`'s actual
  /// `(runtime, model, profile)` allows so a legally downgraded effort still counts as landed.
  private rowLandedOnTarget(targetWs: string | null, row: SessionRow, target: CmftSessionTarget): boolean {
    const allowed = this.resolveAllowedEffort(targetWs, row.runtime, row.model, target.effort, row.profile);
    return matchesCmftTarget(row, { ...target, effort: allowed ?? "" });
  }

  /// Wakes a still-pending delivery when a replayed `cmft.dispatch` hits dedupe after an interrupted wake.
  private async wakePendingOnReplay(
    chatKey: string,
    msgId: string,
    formattedText: string,
    targetWs: string,
  ): Promise<void> {
    // (a session still held for its tier is woken as its tier is put, never on `medium` by a frame sent again)
    if (this.tierHeld.has(chatKey)) return;
    const thread =
      this.deps.store.sessionHomeThread(chatKey)?.thread ??
      this.deps.store.threadAt(STILLFAIL_SURFACE, "CHAT", chatKey);
    if (!thread) return;
    const existingN = this.deps.store.messageNumberAt(thread.id, msgId);
    if (existingN === null) return;
    if (!this.deps.store.deliveryPending(thread.id, existingN, chatKey)) return;
    // (the servers the store keeps for it now, never the ones the frame sent again named: a newer one may have changed them)
    const mounted = this.sessionServers.get(chatKey);
    if (!mounted || this.hasFailedSessionServer(chatKey)) {
      await this.hydrateSessionMcpFromDb(chatKey, CMFT_MCP_WAKE_TIMEOUT_MS, true);
    } else {
      const pending: Promise<void>[] = [];
      for (const entry of mounted.values()) {
        if (!entry.settled && entry.connectPromise) pending.push(entry.connectPromise);
      }
      if (pending.length > 0) {
        await Promise.race([
          Promise.all(pending),
          wall.sleep(CMFT_MCP_WAKE_TIMEOUT_MS), // timer: wait for in-flight session_mcp handshake on replay
        ]);
      }
    }
    if (!this.deps.store.deliveryPending(thread.id, existingN, chatKey)) return;
    this.deps.hub.deliver(thread.id, existingN, [chatKey], formattedText, {
      retryPending: true,
      workspace: targetWs || null,
    });
  }

  /// Handles `cmft.dispatch` JSON-RPC requests arriving over a Comma `/v1/connect` socket.
  /// Never requires `STILLFAIL_MANAGED_PROFILES=1`; reuses the workspace's own accounts/models.
  /// A session's dispatches one at a time, in the order Comma sent them (by chat key: another session's never waits);
  /// one that failed lets the next go.
  private readonly dispatching = new Map<string, Promise<void>>();
  /// New sessions of an automatic run held, their turns waiting, while their tier is asked (model-tiers.ts).
  private readonly tierHeld = new Map<string, Promise<void>>();
  /// Each hold's own number: a tier asked under a hold let go meanwhile (a frame naming its runtime or model) is dropped.
  private readonly tierHolds = new Map<string, number>();
  private tierHoldsMade = 0;

  /// Once every tier asked now is put and its session let go (tests).
  async tiersSettled(): Promise<void> {
    await Promise.all([...this.tierHeld.values()]);
  }

  async dispatch(
    connectId: string,
    serverUrl: string,
    workspace: string | null,
    params: unknown,
  ): Promise<{ ok: true; chat_key: string }> {
    let key = "";
    try {
      key = cmftConnectSessionKey(connectId.trim(), parseCmftInbound(params, "mcp_only").threadKey);
    } catch {}
    if (key === "") return this.dispatchNow(connectId, serverUrl, workspace, params);
    const before = this.dispatching.get(key) ?? Promise.resolve();
    const run = before.then(() => this.dispatchNow(connectId, serverUrl, workspace, params));
    const settled = run.then(() => {}, () => {});
    this.dispatching.set(key, settled);
    void settled.then(() => {
      if (this.dispatching.get(key) === settled) this.dispatching.delete(key);
    });
    return run;
  }

  /// A new session of an automatic run, made on `medium` and answered at once (Comma waits 3.5 s for the answer): its
  /// tier asked of its first message, within TIER_DECISION_MS, its turns held meanwhile; it goes on that tier where it
  /// is still as it was made (no turn, not changed by a person, not archived), then its pending input is delivered.
  /// Its listing asked with its tier where its connect's `visibility` is `auto` (sessions/visibility.ts), and the chat
  /// `thread` kept out of the lists where so decided.
  private async tierThenWake(chatKey: string, cid: string, auto: AutoBind, targets: Record<Tier, CmftSessionTarget>, effort: string, text: string, targetWs: string, made: SessionRow, wake: () => void, visibility: DefaultVisibility, thread: number): Promise<void> {
    // (held before anything is awaited: a dispatch after it delivers nothing of its own until this lets it go)
    const hold = ++this.tierHoldsMade;
    this.tierHolds.set(chatKey, hold);
    this.tierHeld.set(chatKey, Promise.resolve());
    const mine = () => this.tierHolds.get(chatKey) === hold;
    try {
      const both = await this.chooseNew(auto.decisionModel, targetWs, text, true, visibility);
      const choice = both.tier!;
      // (its listing came within its deadline whatever became of its tier: a frame naming a model drops the tier alone)
      if (both.hidden) this.hideNew(chatKey, thread);
      if (!mine()) {
        log.info("cmft", "automatic run's tier dropped", { chat: chatKey, tier: choice.tier });
        return;
      }
      log.info("cmft", "automatic run's tier chosen", { chat: chatKey, tier: choice.tier, ...(choice.decided ? {} : { fallback: choice.why }) });
      if (choice.tier !== "medium") this.putOnTier(chatKey, cid, choice.tier, targets, effort, targetWs, made);
    } catch (error) {
      log.warn("cmft", "automatic run's tier not put", { chat: chatKey, error: (error as Error).message });
    } finally {
      if (mine()) {
        this.tierHolds.delete(chatKey);
        this.tierHeld.delete(chatKey);
        // (the station stopping or the session gone meanwhile: its input stays pending for the next to take up)
        try {
          wake();
        } catch (error) {
          log.warn("cmft", "automatic run's held session not woken", { chat: chatKey, error: (error as Error).message });
        }
      }
    }
  }

  /// A new session's tier and listing (sessions/visibility.ts), asked of decision model `model` (none: none usable).
  /// Never fails: no transport to be had is none usable.
  private chooseNew(model: string | undefined, targetWs: string, text: string, tier: boolean, visibility: DefaultVisibility) {
    let transport: ReturnType<Hub["decisionTransport"]> | undefined;
    try {
      transport = model === undefined ? undefined : this.deps.hub.decisionTransport(model, targetWs || null);
    } catch (error) {
      log.warn("cmft", "no decision model for a new session", { error: (error as Error).message });
      transport = undefined;
    }
    return chooseNew(text, { tier, visibility }, askOf(transport), this.deps.hub.clock);
  }

  /// Chat `thread` of new session `chatKey` kept out of the lists (store.ts `hideNew`); a failure only said.
  private hideNew(chatKey: string, thread: number): void {
    try {
      this.deps.store.hideNew(thread);
    } catch (error) {
      log.warn("cmft", "new session not kept out of the lists", { chat: chatKey, error: (error as Error).message });
    }
  }

  /// A session held for its tier let go at once, its tier no longer asked (a frame that names its runtime or model).
  private letTierGo(chatKey: string): void {
    if (!this.tierHolds.delete(chatKey)) return;
    this.tierHeld.delete(chatKey);
    log.info("cmft", "automatic run's tier let go", { chat: chatKey });
  }

  private putOnTier(chatKey: string, cid: string, tier: Tier, targets: Record<Tier, CmftSessionTarget>, msgEffort: string, targetWs: string, made: SessionRow): void {
    const now = this.deps.store.getSession(chatKey);
    if (now === null || now.archivedAt !== null || now.runtime !== made.runtime || now.model !== made.model || now.effort !== made.effort || now.profile !== made.profile) return;
    if (this.deps.store.db.prepare("SELECT 1 FROM turns WHERE session_key = ?1 LIMIT 1").get(chatKey) !== undefined) return;
    const infer = (model: string, preferredRuntime: string) => this.inferRuntimeForModel(targetWs || null, model, preferredRuntime);
    const { target: effective, nextSig, warn } = this.resolveAutoDecision(targetWs || null, cid, tier, targets, msgEffort, infer);
    if (warn !== null) log.warn("cmft", "auto tier model unserved, falling back", warn);
    let picked: ReturnType<CmftConnectRuntime["pickRuntimeAndProfile"]> | null = null;
    try {
      picked = this.pickRuntimeAndProfile(targetWs || null, effective.runtime, effective.model, effective.profileIds);
    } catch (error) {
      log.warn("cmft", "auto tier profile unavailable, deferring convergence", {
        chat: chatKey,
        tier,
        runtime: effective.runtime,
        error: (error as Error).message,
      });
    }
    if (picked !== null) {
      const effort = this.resolveAllowedEffort(targetWs || null, picked.runtime, picked.model, effective.effort, picked.profileId);
      const nowProfiles = now.profiles ?? null;
      const pickedProfiles = picked.profiles ?? null;
      const sameProfiles =
        (nowProfiles === null && pickedProfiles === null) ||
        (nowProfiles !== null &&
          pickedProfiles !== null &&
          nowProfiles.length === pickedProfiles.length &&
          nowProfiles.every((id, i) => id === pickedProfiles[i]));
      const unchanged =
        now.runtime === picked.runtime &&
        now.profile === picked.profileId &&
        now.profilePinned === picked.profilePinned &&
        now.model === picked.model &&
        now.effort === effort &&
        sameProfiles;
      if (!unchanged) {
        const clearCtx = picked.runtime !== now.runtime || picked.model !== now.model;
        this.deps.store.setSessionRuntime(chatKey, picked.runtime, picked.profileId, picked.profilePinned, picked.model, effort, now.fast, clearCtx ? null : now.context, picked.profiles);
        if (clearCtx) this.deps.store.setSessionContextBefore(chatKey, null);
      }
    }
    const after = this.deps.store.getSession(chatKey);
    if (after === null) return;
    const landed = picked !== null && this.rowLandedOnTarget(targetWs || null, after, effective);
    const sigToStore = landed ? nextSig : "";
    this.deps.store.db
      .prepare("UPDATE cloud_channel_sessions SET meta_json = json_set(CASE WHEN json_valid(meta_json) THEN meta_json ELSE '{}' END, '$._auto_tier', ?1, '$._applied_target_sig', ?2) WHERE chat_key = ?3")
      .run(tier, sigToStore, chatKey);
  }

  private async dispatchNow(
    connectId: string,
    serverUrl: string,
    workspace: string | null,
    params: unknown,
  ): Promise<{ ok: true; chat_key: string }> {
    const cid = connectId.trim();
    if (cid === "") throw new Error("cmft.dispatch: missing connect_id");
    // Comma reached this connect again: what it missed of the turns before goes first.
    this.flushPendingUsage(cid);
    const msg = parseCmftInbound(params, "mcp_only");
    const validatedMcp =
      msg.sessionMcp !== null ? validateConnectSessionMcp(msg.sessionMcp, serverUrl) : null;
    const chatKey = cmftConnectSessionKey(cid, msg.threadKey);
    const homeWs = this.deps.hub.workspaces()[0] ?? "";
    const baseWs = (workspace ?? "").trim() || homeWs;
    const targetWs = msg.workspaceId !== "" ? msg.workspaceId : baseWs;
    if (baseWs !== "" && targetWs !== baseWs) {
      throw new Error("workspace mismatch");
    }
    this.ensureTables();
    const db = this.deps.store.db;
    const existingCcRow = this.loadSessionRow(db, chatKey);
    const existingSrow = this.deps.store.getSession(chatKey);

    // Ownership check BEFORE any mutation: refuse cross-transport, cross-connect, or cross-workspace takeover.
    if (existingCcRow !== null && (existingCcRow.transport !== "connect" || existingCcRow.connectId !== cid)) {
      throw new Error("channel session ownership mismatch");
    }
    if (existingSrow !== null) {
      const curWs = (existingSrow.ws ?? "").trim();
      if (curWs !== "" && targetWs !== "" && curWs !== targetWs) {
        throw new Error("channel session workspace mismatch");
      }
    }

    const promptText = formatCmftInboundText(msg);
    const displayText = formatCmftDisplayText(msg);

    // Fast pre-check dedupe: replayed frames NEVER mutate session config, instructions, or session_mcp.
    // If a prior commit succeeded but the station crashed/failed before waking the actor, retry the pending wake.
    const dupRow = db
      .prepare("SELECT chat_key FROM cloud_channel_inbound WHERE id = ?1 LIMIT 1")
      .get(msg.id) as { chat_key?: string } | undefined;
    if (dupRow !== undefined) {
      if (dupRow.chat_key === chatKey) {
        await this.wakePendingOnReplay(chatKey, msg.id, displayText, targetWs);
        return { ok: true, chat_key: chatKey };
      }
      throw new Error("channel_inbound: duplicate id belongs to another session");
    }

    const worker = isCmftWorker(msg);
    const connectBind = this.connectBindFor(cid, worker);
    const infer = (model: string, preferredRuntime: string) => this.inferRuntimeForModel(targetWs || null, model, preferredRuntime);
    // A connect's automatic run applies only to single-task Workers (`worker === true`) when Cue names no runtime or
    // model (model-tiers.ts): persistent Routers (`worker === false`) always converge on explicit `bind`.
    const auto = worker && msg.runtime.trim() === "" && msg.model.trim() === "" ? this.connectAutoFor(cid, true) : undefined;
    // (a frame naming its runtime or model wins over a tier still asked for its session: let go, the answer dropped)
    if (auto === undefined && (msg.runtime.trim() !== "" || msg.model.trim() !== "")) this.letTierGo(chatKey);
    let autoTier: Tier | undefined;
    let tiering: { auto: AutoBind; targets: Record<Tier, CmftSessionTarget> } | null = null;
    let target: CmftSessionTarget;
    let nextTargetSig: string;
    let fbWarn: Record<string, unknown> | null = null;
    if (auto !== undefined) {
      // (a new one made on `medium` and held for its tier after the answer: tierThenWake)
      autoTier = existingSrow === null ? "medium" : (readAutoTier(existingCcRow?.metaJson) ?? "medium");
      const targets = Object.fromEntries(TIERS.map((t) => [t, resolveCmftConnectTarget(msg, cmftBindOf(auto.tiers[t]), infer)])) as Record<Tier, CmftSessionTarget>;
      if (existingSrow === null) tiering = { auto, targets };
      const resolved = this.resolveAutoDecision(targetWs || null, cid, autoTier, targets, msg.effort, infer);
      target = resolved.target;
      nextTargetSig = resolved.nextSig;
      fbWarn = resolved.warn;
    } else {
      target = resolveCmftConnectTarget(msg, connectBind, infer);
      nextTargetSig = cmftTargetSignature(target);
    }
    const prevTargetSig = readAppliedTargetSig(existingCcRow?.metaJson);
    const targetSigChanged = prevTargetSig !== nextTargetSig;
    if (fbWarn !== null && (targetSigChanged || existingSrow === null)) {
      log.warn("cmft", "auto tier model unserved, falling back", fbWarn);
    }
    const now = this.deps.store.now();
    const title = msg.title !== "" ? msg.title : msg.threadKey;
    const author = `${CLOUD_CHANNEL_PREFIX}${resolveCmftSender(msg)}`;

    let existedBefore = false;
    let sessionCfgChanged = false;
    let targetApplied = true;
    let threadId = 0;

    if (existingSrow !== null) {
      existedBefore = true;
      if (existingSrow.archivedAt !== null) {
        this.deps.hub.unarchiveSession(chatKey);
      }
      // Only converge runtime/model/effort/profile when the resolved target fingerprint changed
      // (legacy session migration, live `connect.bind` edit, Cue model override change, or entering/leaving
      // an `auto_fb` fallback state). Leaving an unchanged target alone avoids fighting `accounts.takeAcross`
      // cross-runtime failovers and preserves manual model changes made on the station.
      if (targetSigChanged) {
        const wantedRt = target.runtime !== "" ? runtimeNamed(target.runtime) : null;
        const targetRt = wantedRt ?? runtimeNamed(existingSrow.runtime);
        if (wantedRt !== null && wantedRt !== existingSrow.runtime) {
          try {
            const picked = this.pickRuntimeAndProfile(
              targetWs || null,
              wantedRt,
              target.model,
              target.profileIds,
            );
            if (picked.runtime === wantedRt) {
              const nextEffort = this.resolveAllowedEffort(
                targetWs || null,
                picked.runtime,
                picked.model,
                target.effort,
                picked.profileId,
              );
              // Match `lifecycle.configure` (`movedRuntime`): record prior runtime session in `ranIn`
              // and preserve `runtimeSessionId` while clearing `context_before` so `startsAfresh`
              // hands context across runtimes instead of treating it as a manual clear.
              if (existingSrow.runtimeSessionId) {
                this.deps.store.ranIn(chatKey, existingSrow.runtimeSessionId, existingSrow.profile);
              }
              this.deps.store.setSessionRuntime(
                chatKey,
                picked.runtime,
                picked.profileId,
                picked.profilePinned,
                picked.model,
                nextEffort,
                existingSrow.fast,
                null,
                picked.profiles,
              );
              this.deps.store.setSessionContextBefore(chatKey, null);
              sessionCfgChanged = true;
            } else {
              targetApplied = false;
            }
          } catch {
            // Requested runtime unavailable in workspace: keep current runtime and retry on later dispatch.
            targetApplied = false;
          }
        } else if (targetRt !== null) {
          const config = this.deps.hub.config();
          const home = this.deps.hub.workspaces()[0] ?? null;
          const enabled = config.profiles.filter(
            (p) => p.enabled !== false && allowedIn(p, targetWs || null, home),
          );
          let nextModel = existingSrow.model;
          if (target.model !== null) {
            const served = enabled.some((p) => p.runtimes.includes(targetRt) && serves(p, target.model));
            if (served) nextModel = target.model;
          } else if (target.fromConnectBind) {
            nextModel = null;
          }
          let nextEffort = existingSrow.effort;
          if (target.effort !== "") {
            const resolved = this.resolveAllowedEffort(targetWs || null, targetRt, nextModel, target.effort, existingSrow.profile);
            nextEffort = resolved ?? (target.fromConnectBind ? null : existingSrow.effort);
          } else if (target.fromConnectBind) {
            nextEffort = null;
          }
          const curProf = enabled.find((p) => p.id === existingSrow.profile);
          const profileIncompatible =
            curProf === undefined || !curProf.runtimes.includes(targetRt) || !serves(curProf, nextModel);
          const expectedProfiles =
            target.profileIds !== null && target.profileIds.length > 0 ? [...target.profileIds] : null;
          const curProfiles = existingSrow.profiles ?? null;
          const profilesChanged =
            target.fromConnectBind &&
            ((expectedProfiles === null) !== (curProfiles === null) ||
              (expectedProfiles !== null &&
                curProfiles !== null &&
                (expectedProfiles.length !== curProfiles.length ||
                  expectedProfiles.some((id, idx) => curProfiles[idx] !== id))));
          const boundMismatch =
            expectedProfiles !== null && !expectedProfiles.includes(existingSrow.profile);
          if (profileIncompatible || boundMismatch || profilesChanged) {
            try {
              const picked = this.pickRuntimeAndProfile(
                targetWs || null,
                targetRt,
                nextModel,
                target.profileIds,
              );
              const pickedEffort =
                target.effort !== ""
                  ? this.resolveAllowedEffort(targetWs || null, picked.runtime, picked.model, target.effort, picked.profileId)
                  : target.fromConnectBind
                    ? null
                    : existingSrow.effort;
              if (picked.runtime !== existingSrow.runtime && existingSrow.runtimeSessionId) {
                this.deps.store.ranIn(chatKey, existingSrow.runtimeSessionId, existingSrow.profile);
              }
              const clearCtx = picked.runtime !== existingSrow.runtime || picked.model !== existingSrow.model;
              this.deps.store.setSessionRuntime(
                chatKey,
                picked.runtime,
                picked.profileId,
                picked.profilePinned,
                picked.model,
                pickedEffort,
                existingSrow.fast,
                clearCtx ? null : existingSrow.context,
                picked.profiles,
              );
              if (clearCtx) {
                this.deps.store.setSessionContextBefore(chatKey, null);
              }
              // (picked again onto the account it is on, while its target's run nothing: nothing to restart for)
              sessionCfgChanged ||=
                picked.runtime !== existingSrow.runtime ||
                picked.profileId !== existingSrow.profile ||
                picked.model !== existingSrow.model ||
                pickedEffort !== existingSrow.effort;
            } catch {
              // Keep existing profile when no replacement profile is available.
            }
          } else if (nextModel !== existingSrow.model || nextEffort !== existingSrow.effort) {
            this.deps.store.setSessionModel(chatKey, nextModel, nextEffort);
            if (nextModel !== existingSrow.model) {
              this.deps.store.setSessionContext(chatKey, null);
              this.deps.store.setSessionContextBefore(chatKey, null);
            }
            sessionCfgChanged = true;
          }
        }
      }
      const homeThread =
        this.deps.store.sessionHomeThread(chatKey)?.thread ??
        this.deps.store.threadAt(STILLFAIL_SURFACE, "CHAT", chatKey) ??
        this.deps.store.openThreadOf(STILLFAIL_SURFACE, "CHAT", chatKey, title, author, chatKey);
      this.deps.store.joinThread(homeThread.id, chatKey, "channel");
      threadId = homeThread.id;
    } else {
      const picked = this.pickRuntimeAndProfile(
        targetWs || null,
        target.runtime,
        target.model,
        target.profileIds,
      );
      const wantEffort = this.resolveAllowedEffort(targetWs || null, picked.runtime, picked.model, target.effort, picked.profileId);
      const workspaceDir = cmftSessionWorkspaceDir(this.deps.dataDir, chatKey);
      await Promise.all([
        mkdir(workspaceDir, { recursive: true }),
        mkdir(join(this.deps.dataDir, "repos"), { recursive: true }),
      ]);
      // Guard against concurrent first-dispatch race for the same chatKey.
      if (this.deps.store.getSession(chatKey) === null) {
        this.deps.store.insertSession({
          key: chatKey,
          connect: "channel",
          scope: "all",
          title,
          createdBy: author,
          runtime: picked.runtime,
          profile: picked.profileId,
          profilePinned: picked.profilePinned,
          profiles: picked.profiles,
          model: picked.model,
          effort: wantEffort,
          fast: null,
          workspace: workspaceDir,
          cwd: null,
          runtimeSessionId: null,
          token: newToken(),
          createdAt: now,
          lastActiveAt: now,
          ws: targetWs !== "" ? targetWs : null,
          toldNotes: latestNote({ projectsOn: this.deps.hub.projectsOn() }),
        }, () => {
          if (!worker || msg.outboundMode !== "mcp_only" || msg.attachments.length !== 0) return;
          db.exec(CMFT_RETENTION);
          db.prepare(CMFT_REGISTER).run(chatKey, msg.id, JSON.stringify(msg.metadata), msg.threadKey);
        });
      }
      const homeThread = this.deps.store.openThreadOf(STILLFAIL_SURFACE, "CHAT", chatKey, title, author, chatKey);
      this.deps.store.joinThread(homeThread.id, chatKey, "channel");
      threadId = homeThread.id;
    }

    // Applied only where the session landed as its target says; one moved or made short of it (an account borrowed
    // while the target's ran nothing, its model dropped while none ran it) has its record cleared, so the next dispatch
    // tries again and a target changed back is never taken as already there (Pion `cp_matches_target`).
    const converged = targetSigChanged || !existedBefore;
    if (converged) {
      const landed = this.deps.store.getSession(chatKey);
      if (landed === null || !this.rowLandedOnTarget(targetWs || null, landed, target)) targetApplied = false;
    }

    const metaJson = JSON.stringify(msg.metadata);
    let instrChanged = false;
    let modeChanged = false;
    let nextInstructions = "";
    let entryN = 0;
    let inserted = false;

    try {
      [entryN, inserted] = this.deps.store.insertMessage(
        {
          thread: threadId,
          ts: msg.id,
          authorKind: "person",
          author,
          text: displayText,
          attachments: [],
          quotes: [],
          declared: null,
          client: msg.id,
          at: now,
        },
        () => {
          // Runs inside Store's `BEGIN IMMEDIATE` transaction: dedupe FIRST, then upsert session + inbound row.
          const inTxDup = db
            .prepare("SELECT chat_key FROM cloud_channel_inbound WHERE id = ?1 LIMIT 1")
            .get(msg.id) as { chat_key?: string } | undefined;
          if (inTxDup !== undefined) {
            throw new DuplicateInboundError(inTxDup.chat_key === chatKey);
          }
          const prev = this.loadSessionRow(db, chatKey);
          const resolved = resolveChannelInstructions(
            prev === null ? null : { contextRev: prev.contextRev, systemInstructions: prev.systemInstructions },
            msg.contextRev,
            msg.systemInstructions,
          );
          instrChanged = resolved.changed;
          modeChanged = prev !== null && prev.outboundMode !== msg.outboundMode;
          nextInstructions = resolved.systemInstructions;
          const nextMcpJson =
            msg.sessionMcp !== null ? JSON.stringify(msg.sessionMcp) : (prev?.sessionMcpJson ?? "{}");
          const appliedSig = targetApplied ? nextTargetSig : converged ? "" : (prevTargetSig ?? undefined);
          const nextMetaJson = mergeSessionMetaJson(
            prev?.metaJson ?? "{}",
            msg.metadata,
            appliedSig,
            worker ? autoTier : null,
            msg.sessionMcp !== null ? msg.id : undefined,
            msg.sessionMcp !== null ? sessionMcpSha256(nextMcpJson) : undefined,
          );
          db.prepare(
            `INSERT INTO cloud_channel_sessions
               (chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'connect', ?8, ?9)
             ON CONFLICT(chat_key) DO UPDATE SET
               thread_key = excluded.thread_key,
               outbound_mode = excluded.outbound_mode,
               context_rev = excluded.context_rev,
               system_instructions = excluded.system_instructions,
               session_mcp_json = excluded.session_mcp_json,
               meta_json = excluded.meta_json,
               transport = excluded.transport,
               connect_id = excluded.connect_id,
               updated_at = excluded.updated_at`,
          ).run(
            chatKey,
            msg.threadKey,
            msg.outboundMode,
            resolved.contextRev,
            resolved.systemInstructions,
            nextMcpJson,
            nextMetaJson,
            cid,
            now,
          );
          db.prepare(
            "INSERT INTO cloud_channel_inbound (id, chat_key, thread_key, metadata_json, prompt_text, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
          ).run(msg.id, chatKey, msg.threadKey, metaJson, promptText, now);
        },
        (n) => {
          // Persist the pending delivery row in the EXACT SAME `BEGIN IMMEDIATE` transaction as the message
          // so a crash or restart before actor wakeup never loses the delivery on replay.
          db.prepare(
            `INSERT OR IGNORE INTO deliveries (thread, n, session)
             SELECT ?1, ?2, ?3 WHERE NOT EXISTS
               (SELECT 1 FROM deliveries WHERE thread = ?1 AND n = ?2 AND session = ?3)`,
          ).run(threadId, n, chatKey);
        },
      );
    } catch (error) {
      if (error instanceof DuplicateInboundError) {
        if (error.sameSession) {
          await this.wakePendingOnReplay(chatKey, msg.id, displayText, targetWs);
          return { ok: true, chat_key: chatKey };
        }
        throw new Error("channel_inbound: duplicate id belongs to another session");
      }
      throw error;
    }

    if (!inserted) {
      await this.wakePendingOnReplay(chatKey, msg.id, displayText, targetWs);
      return { ok: true, chat_key: chatKey };
    }
    if (isOrdinaryCmftRouter(msg.metadata, msg.threadKey)) {
      const cftHttp = validatedMcp?.find((s) => s.name === "cft" && s.config.type === "http");
      this.stageFrame(chatKey, {
        frameId: msg.id,
        thread: threadId,
        n: entryN,
        metadata: msg.metadata,
        sourceMessageId: strField(msg.metadata, "source_message_id").trim(),
        cftUrl: cftHttp?.config.url ?? "",
        cftHeaders: cftHttp ? { ...cftHttp.headers } : null,
      });
    }
    this.instructionsCache.set(chatKey, nextInstructions);
    this.outboundModeCache.set(chatKey, msg.outboundMode);

    // If system_instructions or runtime/model/effort changed on an existing session, mark the live
    // actor for clean reopen before delivering the new turn.
    // (an `outbound_mode` change moves it in or out of host isolation: its instructions change with it)
    if (existedBefore && (instrChanged || sessionCfgChanged || modeChanged)) {
      await this.deps.hub.notifySessionChanged(chatKey, true).catch(() => {});
    }

    // Mount/refresh per-session MCP BEFORE waking the actor so turn 1 has `cft__*` tools ready.
    if (validatedMcp !== null) {
      this.hydratedEmpty.delete(chatKey);
      await this.syncSessionServers(chatKey, validatedMcp, CMFT_MCP_WAKE_TIMEOUT_MS, existedBefore);
    } else if (!this.sessionServers.has(chatKey) || this.hasFailedSessionServer(chatKey)) {
      await this.hydrateSessionMcpFromDb(chatKey, CMFT_MCP_WAKE_TIMEOUT_MS, true);
    }

    // Wake the actor for the atomically persisted pending delivery (`retryPending: true`): a session held for its tier
    // once its tier is put (its input meanwhile kept pending, delivered then).
    const wake = () =>
      this.deps.hub.deliver(threadId, entryN, [chatKey], displayText, {
        retryPending: true,
        workspace: targetWs || null,
      });
    // A new session's listing (sessions/visibility.ts, a Router's always shown): kept out of the lists at once (`hide`),
    // or asked of its first message after the answer (`auto`), with its tier where it waits for one.
    const visibility = existedBefore ? "show" : visibilityOf(this.connectOf(cid) ?? { kind: "comma" as const }, worker);
    if (visibility === "hide") this.hideNew(chatKey, threadId);
    const made = tiering !== null && !existedBefore ? this.deps.store.getSession(chatKey) : null;
    if (tiering !== null && made !== null) {
      const asked = this.tierThenWake(chatKey, cid, tiering.auto, tiering.targets, msg.effort, promptText, targetWs, made, wake, visibility, threadId).catch((error) => {
        log.warn("cmft", "automatic run's tier failed", { chat: chatKey, error: (error as Error).message });
      });
      if (this.tierHeld.has(chatKey)) this.tierHeld.set(chatKey, asked);
    } else {
      if (visibility === "auto") {
        let first: string | undefined;
        try {
          first = this.deps.hub.firstDecisionModel?.(targetWs || null);
        } catch (error) {
          log.warn("cmft", "no decision model for a new session", { chat: chatKey, error: (error as Error).message });
        }
        void this.chooseNew(first, targetWs, promptText, false, visibility)
          .then((choice) => {
            log.info("cmft", "new session's listing decided", { chat: chatKey, hidden: choice.hidden, ...(choice.listed?.decided ? {} : { fallback: choice.listed?.why ?? "" }) });
            if (choice.hidden) this.hideNew(chatKey, threadId);
          })
          .catch((error) => log.warn("cmft", "new session's listing not decided", { chat: chatKey, error: (error as Error).message }));
      }
      if (!this.tierHeld.has(chatKey)) wake();
    }
    return { ok: true, chat_key: chatKey };
  }

  // ── Per-turn usage (`cmft.usage`) & throttled draft (`cmft.draft`) telemetry ───────────────────

  private readSessionUsage(chatKey: string): { totals: UsageTotals; buckets: UsageBuckets } {
    const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0 };
    const buckets: UsageBuckets = new Map();
    for (const g of this.deps.store.usageOfSession(chatKey)) {
      const long = g.cacheWriteLong ?? 0;
      const tokens = (g.input ?? 0) + (g.output ?? 0) + (g.cacheRead ?? 0) + (g.cacheWrite ?? 0) + long;
      totals.input += g.input ?? 0;
      totals.output += g.output ?? 0;
      totals.cacheRead += g.cacheRead ?? 0;
      totals.cacheWrite += (g.cacheWrite ?? 0) + long;
      totals.cacheWriteLong += long;
      buckets.set(bucketKey(g.runtime, g.model, g.fast), { model: g.model ?? "", fast: g.fast, tokens });
    }
    return { totals, buckets };
  }

  private readOpenTurnId(chatKey: string): string | null {
    try {
      const r = this.deps.store.db
        .prepare(CMFT_OPEN_TURN_ID_SQL)
        .get(chatKey) as { id?: string } | undefined;
      return typeof r?.id === "string" && r.id !== "" ? r.id : null;
    } catch {
      return null;
    }
  }

  private readTurnMetaById(chatKey: string, turnId: string): { id: string; startedAt: number; kind: string } | null {
    try {
      const r = this.deps.store.db
        .prepare("SELECT id, started_at, kind FROM turns WHERE id = ?1 AND session_key = ?2 LIMIT 1")
        .get(turnId, chatKey) as { id?: string; started_at?: number; kind?: string } | undefined;
      if (!r || typeof r.id !== "string") return null;
      return {
        id: r.id,
        startedAt: typeof r.started_at === "number" ? r.started_at : 0,
        kind: typeof r.kind === "string" ? r.kind : "",
      };
    } catch {
      return null;
    }
  }

  private readLatestTurnMeta(chatKey: string): { id: string; startedAt: number; kind: string } | null {
    try {
      const r = this.deps.store.db
        .prepare("SELECT id, started_at, kind FROM turns WHERE session_key = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 1")
        .get(chatKey) as { id?: string; started_at?: number; kind?: string } | undefined;
      if (!r) return null;
      return {
        id: typeof r.id === "string" ? r.id : "",
        startedAt: typeof r.started_at === "number" ? r.started_at : 0,
        kind: typeof r.kind === "string" ? r.kind : "",
      };
    } catch {
      return null;
    }
  }

  private readDeliveryWatermark(chatKey: string, beforeMs = -1): { deliveredAt: number; rowid: number } {
    const r = (
      beforeMs > 0
        ? this.deps.store.db
            .prepare(
              "SELECT delivered_at, rowid AS rid FROM deliveries WHERE session = ?1 AND delivered_at IS NOT NULL AND delivered_at < ?2 ORDER BY delivered_at DESC, rowid DESC LIMIT 1",
            )
            .get(chatKey, beforeMs)
        : this.deps.store.db
            .prepare(
              "SELECT delivered_at, rowid AS rid FROM deliveries WHERE session = ?1 AND delivered_at IS NOT NULL ORDER BY delivered_at DESC, rowid DESC LIMIT 1",
            )
            .get(chatKey)
    ) as { delivered_at?: number; rid?: number } | undefined;
    return {
      deliveredAt: typeof r?.delivered_at === "number" ? r.delivered_at : 0,
      rowid: typeof r?.rid === "number" ? r.rid : 0,
    };
  }

  private onTurnStarted(row: SessionRow, adopted = false, turnId?: string): void {
    this.reconcileRecentlyEnded(row.key);
    this.recentlyEndedFrames.delete(row.key);
    if (!this.hasTables()) return;
    const cc = this.loadSessionRow(this.deps.store.db, row.key);
    if (!cc || cc.transport !== "connect" || cc.connectId === "") return;
    let meta: Record<string, Json> = {};
    try {
      const parsed = JSON.parse(cc.metaJson);
      if (isPlainObject(parsed)) meta = parsed;
    } catch {}
    const now = this.deps.store.now();
    const turnMeta = turnId !== undefined && turnId !== "" ? this.readTurnMetaById(row.key, turnId) : this.readLatestTurnMeta(row.key);
    const resolvedTurnId = turnId !== undefined ? turnId : (turnMeta?.id ?? "");
    const turnStartedAt = turnMeta && turnMeta.startedAt > 0 ? turnMeta.startedAt : now;
    const windowUntrusted = adopted && (resolvedTurnId === "" || turnMeta === null || turnMeta.startedAt <= 0);
    const cur = this.readSessionUsage(row.key);
    const curUsage = cur.totals;
    const prevReported = this.lastReportedUsage.get(row.key);
    const baseUsage: UsageTotals = {
      input: Math.max(curUsage.input, prevReported?.input ?? 0),
      output: Math.max(curUsage.output, prevReported?.output ?? 0),
      cacheRead: Math.max(curUsage.cacheRead, prevReported?.cacheRead ?? 0),
      cacheWrite: Math.max(curUsage.cacheWrite, prevReported?.cacheWrite ?? 0),
      cacheWriteLong: Math.max(curUsage.cacheWriteLong, prevReported?.cacheWriteLong ?? 0),
    };
    // Match Pion `cp_read_session_delivery_watermark(before_ms=started_at)` so deliveries taken by this
    // turn are strictly AFTER the watermark and all appear in `_meta.source_message_ids`.
    const wm = windowUntrusted
      ? { deliveredAt: 0, rowid: 0 }
      : this.readDeliveryWatermark(row.key, turnMeta && turnMeta.startedAt > 0 ? turnMeta.startedAt : -1);
    const role = strField(meta, "role").trim();
    const threadKey = cc.threadKey || cmftThreadKeyOf(row.key) || "";
    const ordinaryRouter = isOrdinaryCmftRouter(meta, threadKey);
    const suppressDraft = turnMeta !== null && (turnMeta.kind === "title" || turnMeta.kind === "nudge");
    const turnSeq = ++this.turnSeq;
    const turn: ActiveTurn = {
      turnSeq,
      turnId: resolvedTurnId,
      adopted,
      windowUntrusted,
      unstagedInbound: false,
      ordinaryRouter,
      reportId: `${row.key}:${turnSeq}:${turnStartedAt}`,
      chatKey: row.key,
      threadKey,
      connectId: cc.connectId,
      projectId: strField(meta, "project_id").trim(),
      agentId: strField(meta, "agent_id").trim(),
      cftSessionId: strField(meta, "cft_session_id").trim(),
      role,
      conversationId: strField(meta, "conversation_id").trim(),
      runtime: row.runtime,
      model: row.model ?? "",
      startedAtMs: turnStartedAt,
      batchAfterDeliveredAt: wm.deliveredAt,
      batchAfterRowid: wm.rowid,
      baseUsage,
      baseBuckets: cur.buckets,
      first50Ids: [],
      idsTruncated: ordinaryRouter && windowUntrusted,
      idCounts: new Map(),
      first50Tokens: new Map(),
      lastConfirmed: null,
      confirmedLog: [],
      confirmedLogTruncated: false,
      confirmedFrameIds: new Set(),
      unnamedBlocked: false,
      overflowed: ordinaryRouter && this.stagedOverflow.has(row.key),
      mcpToolCalls: 0,
      preview: "",
      lastDraftSentMs: 0,
      lastSentPreview: "",
      suppressDraft,
      textStepIds: new Set(),
      toolStepIds: new Map(),
      stopHeartbeat: () => {},
    };
    this.activeTurns.get(row.key)?.stopHeartbeat();
    this.activeTurns.set(row.key, turn);
    if (adopted) this.restoreAdoptedMcpFrame(turn, cc, windowUntrusted);
    this.pendingIdle.delete(row.key);
    if (!adopted) this.emitDraft(turn, "working", "", now);
    if (!turn.suppressDraft) {
      const every = this.deps.every ?? wall.every;
      // timer: heartbeat; the turn's `working` report keeps its activity live in Comma while it runs tools in silence.
      turn.stopHeartbeat = every(CMFT_DRAFT_HEARTBEAT_MS, () => this.heartbeat(turn));
    }
  }

  private onLiveMessage(chatKey: string, message: LiveMessage): void {
    const turn = this.activeTurns.get(chatKey);
    if (!turn || turn.suppressDraft) return;
    if (message.type !== "step") return;
    const ev = message.event;
    if (ev.kind === "start") {
      if (ev.step === "text" && ev.subagent !== true) turn.textStepIds.add(ev.id);
      // The main agent's own tool is the turn's step (a subagent's runs inside its own); Comma names the tools of the
      // session's Comma MCP servers from their calls.
      if (ev.step === "tool" && ev.subagent !== true && ev.tool) {
        if (isSessionServerTool(ev.tool, this.sessionServers.get(chatKey)?.keys() ?? [])) return;
        turn.toolStepIds.set(ev.id, ev.tool);
        this.emitDraft(turn, "working", "", this.deps.store.now(), { name: ev.tool, id: ev.id });
      }
      return;
    }
    if (ev.kind === "end") {
      turn.textStepIds.delete(ev.id);
      // The last running tool ended: the agent thinks again.
      if (turn.toolStepIds.delete(ev.id) && turn.toolStepIds.size === 0) {
        this.emitDraft(turn, "working", "", this.deps.store.now());
      }
      return;
    }
    if (ev.kind === "delta" && ev.field === "text" && ev.text !== "") {
      // Strict allowlist: ONLY main-agent text steps may stream into user-visible drafts (never thinking or subagents).
      if (!turn.textStepIds.has(ev.id)) return;
      const combined = turn.preview + ev.text;
      turn.preview = combined.length > CMFT_DRAFT_MAX_CHARS ? combined.slice(-CMFT_DRAFT_MAX_CHARS) : combined;
      const now = wall.now();
      if (turn.lastDraftSentMs === 0 || now - turn.lastDraftSentMs >= CMFT_DRAFT_THROTTLE_MS) {
        turn.lastDraftSentMs = now;
        turn.lastSentPreview = turn.preview;
        // Cue `CmftRuntimeEvents.session_draft` accepts only `"working"` (with preview) or `"idle"`.
        this.emitDraft(turn, "working", turn.preview, now);
      }
    }
  }

  private onTurnEnded(row: SessionRow): void {
    const turn = this.activeTurns.get(row.key);
    if (!turn) return;
    if (turn.ordinaryRouter && (turn.confirmedLog.length > 0 || turn.lastConfirmed !== null)) {
      const frames =
        turn.lastConfirmed && !turn.confirmedLog.includes(turn.lastConfirmed)
          ? [...turn.confirmedLog, turn.lastConfirmed]
          : [...turn.confirmedLog];
      this.recentlyEndedFrames.set(row.key, { frames, truncated: turn.confirmedLogTruncated });
    }
    this.activeTurns.delete(row.key);
    turn.stopHeartbeat();
    const endMs = this.deps.store.now();
    // Flush latest buffered preview with `"working"` right before `"idle"` so throttled tail text is never lost.
    if (turn.preview !== "" && turn.preview !== turn.lastSentPreview) {
      this.emitDraft(turn, "working", turn.preview, endMs);
    }
    this.emitDraft(turn, "idle", "", endMs);
    const settling = settlingOf(turn);
    this.settle(settling, endMs);
  }

  /// A turn's `cmft.usage`, once the usage counter flushed what it spent.
  private settle(turn: SettlingTurn, endMs: number): void {
    void this.deps.hub.live
      .flushUsage(turn.chatKey)
      .catch(() => {})
      .then(() => {
        if (this.closed) return;
        const row = this.deps.store.getSession(turn.chatKey);
        const end = this.readSessionUsage(turn.chatKey);
        const endUsage = end.totals;
        const inp = clampDelta(endUsage.input, turn.baseUsage.input);
        const outp = clampDelta(endUsage.output, turn.baseUsage.output);
        const cr = clampDelta(endUsage.cacheRead, turn.baseUsage.cacheRead);
        const cw = clampDelta(endUsage.cacheWrite, turn.baseUsage.cacheWrite);
        const cwLong = clampDelta(endUsage.cacheWriteLong, turn.baseUsage.cacheWriteLong);
        const prev = this.lastReportedUsage.get(turn.chatKey);
        const nextReported: UsageTotals = {
          input: Math.max(prev?.input ?? 0, endUsage.input),
          output: Math.max(prev?.output ?? 0, endUsage.output),
          cacheRead: Math.max(prev?.cacheRead ?? 0, endUsage.cacheRead),
          cacheWrite: Math.max(prev?.cacheWrite ?? 0, endUsage.cacheWrite),
          cacheWriteLong: Math.max(prev?.cacheWriteLong ?? 0, endUsage.cacheWriteLong),
        };
        this.lastReportedUsage.set(turn.chatKey, nextReported);
        const nextTurn = this.activeTurns.get(turn.chatKey);
        if (nextTurn) {
          nextTurn.baseUsage.input = Math.max(nextTurn.baseUsage.input, nextReported.input);
          nextTurn.baseUsage.output = Math.max(nextTurn.baseUsage.output, nextReported.output);
          nextTurn.baseUsage.cacheRead = Math.max(nextTurn.baseUsage.cacheRead, nextReported.cacheRead);
          nextTurn.baseUsage.cacheWrite = Math.max(nextTurn.baseUsage.cacheWrite, nextReported.cacheWrite);
          nextTurn.baseUsage.cacheWriteLong = Math.max(nextTurn.baseUsage.cacheWriteLong, nextReported.cacheWriteLong);
          // What this turn made is not the next one's.
          for (const [key, b] of end.buckets) {
            const had = nextTurn.baseBuckets.get(key);
            if (had === undefined || had.tokens < b.tokens) nextTurn.baseBuckets.set(key, b);
          }
        }
        // The turn's model: the one it spent most on (a session that ran model A before and runs B now is B's).
        const most = turnMost(turn.baseBuckets, end.buckets);
        const durationMs = Math.max(0, endMs - turn.startedAtMs);
        const payload = buildCmftUsagePayload({
          id: turn.reportId,
          threadKey: turn.threadKey,
          chatKey: turn.chatKey,
          projectId: turn.projectId,
          agentId: turn.agentId,
          cftSessionId: turn.cftSessionId,
          role: turn.role,
          runtime: row?.runtime || turn.runtime,
          model: most?.model || row?.model || turn.model,
          inputTokens: inp,
          outputTokens: outp,
          cacheReadTokens: cr,
          cacheWriteTokens: cw,
          cacheWrite1hTokens: cwLong,
          fast: most?.fast ?? false,
          durationMs,
          toolCalls: turn.mcpToolCalls,
          atMs: endMs,
        });
        this.sendUsage(turn.connectId, payload);
      });
  }

  /// Repeats what the turn shows now: the tool running last, else the text sent so far (empty while it thinks).
  private heartbeat(turn: ActiveTurn): void {
    if (this.closed || this.activeTurns.get(turn.chatKey) !== turn) return turn.stopHeartbeat();
    const now = this.deps.store.now();
    const running = [...turn.toolStepIds].at(-1);
    if (running) this.emitDraft(turn, "working", "", now, { name: running[1], id: running[0] });
    else this.emitDraft(turn, "working", turn.lastSentPreview, now);
  }

  /// Sends a turn's `cmft.usage` after any its connect could not take before, keeping it to send again when the
  /// connect's socket is down (`sendNotification` false), within CMFT_USAGE_PENDING_MAX.
  private sendUsage(connectId: string, payload: Record<string, unknown>): void {
    this.flushPendingUsage(connectId);
    if (this.pendingUsage.some((p) => p.connectId === connectId) || !this.deps.sendNotification(connectId, "cmft.usage", payload)) {
      this.pendingUsage.push({ connectId, payload });
      if (this.pendingUsage.length > CMFT_USAGE_PENDING_MAX) {
        const dropped = this.pendingUsage.shift()!;
        log.warn("comma", "a turn's usage report could not be kept to send again", { connect: dropped.connectId, id: dropped.payload.id });
      }
    }
  }

  /// Sends again, in order, the `cmft.usage` reports connect `connectId` could not take, until one is refused again.
  flushPendingUsage(connectId: string): void {
    for (const [chatKey, idle] of this.pendingIdle) {
      if (idle.connectId === connectId && this.deps.sendNotification(connectId, "cmft.draft", idle.payload)) this.pendingIdle.delete(chatKey);
    }
    for (let i = 0; i < this.pendingUsage.length; ) {
      const p = this.pendingUsage[i]!;
      if (p.connectId !== connectId) {
        i++;
        continue;
      }
      if (!this.deps.sendNotification(connectId, "cmft.usage", p.payload)) return;
      this.pendingUsage.splice(i, 1);
    }
  }

  /// The `cmft.usage` reports kept to send again (tests).
  pendingUsageReports(): Record<string, unknown>[] {
    return this.pendingUsage.map((p) => p.payload);
  }

  private emitDraft(
    turn: ActiveTurn,
    status: string,
    preview: string,
    atMs: number,
    step?: { name: string; id: string },
  ): void {
    if (turn.suppressDraft) return;
    const payload = buildCmftDraftPayload({
      threadKey: turn.threadKey,
      chatKey: turn.chatKey,
      projectId: turn.projectId,
      agentId: turn.agentId,
      cftSessionId: turn.cftSessionId,
      conversationId: turn.conversationId,
      status,
      preview,
      atMs,
      step,
    });
    // (a newer draft of the session's in place of an `idle` still unsent; an `idle` its connect could not take kept, to
    // go as Comma reaches the connect again: `flushPendingUsage`)
    this.pendingIdle.delete(turn.chatKey);
    if (!this.deps.sendNotification(turn.connectId, "cmft.draft", payload) && status === "idle" && this.pendingIdle.size < CMFT_USAGE_PENDING_MAX) {
      this.pendingIdle.set(turn.chatKey, { connectId: turn.connectId, payload });
    }
  }
}
