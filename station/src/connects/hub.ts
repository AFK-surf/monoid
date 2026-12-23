import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { runtimeKind } from "../agents/runtime.ts";
import { Refused } from "../api/request.ts";
import type { FeishuThreadsSnapshot } from "../feishu/threads.ts";
import { withBytes } from "../mesh/bus.ts";
import { fileBytes, oneBytes } from "../mesh/files.ts";
import type { HubClient } from "../mesh/hub-client.ts";
import { CONNECTOR_FILE_MAX } from "../mesh/hub-connector-streams.ts";
import { HUB_PEER } from "../mesh/hub-protocol.ts";
import { mime } from "../read/sessions.ts";
import type { ThreadRef } from "../sessions/chat.ts";
import { TIERS, autoBindOf } from "../sessions/config.ts";
import type { Attachment } from "../store/rows.ts";
import { isSlackWrite } from "../tools/mcp.ts";
import type { NameBook } from "./names.ts";
import { type Described, type Known, RemoteSurface } from "./remote.ts";

type ConnectorConfig = Record<string, any>;

const HUB_TOKEN_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function isHubConnectId(value: unknown): boolean {
  return typeof value === "string" && HUB_TOKEN_RE.test(value);
}

/// Deterministic Hub-valid connector ID (`[a-zA-Z0-9_-]{1,128}`) for any Station local connect ID.
/// Already-valid IDs pass through unchanged; legacy/moved IDs (`<id>@<origin>`, spaces, dots, Unicode, >128 chars)
/// map to `<sanitized-stem>-<sha256-16>` (or `c-<sha256-16>` if no ASCII stem remains).
export function hubConnectIdFor(localId: string): string {
  if (localId === "") return "";
  if (isHubConnectId(localId)) return localId;
  const at = localId.indexOf("@");
  const rawStem = at >= 0 ? localId.slice(0, at) : localId;
  const stem = rawStem
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48)
    .replace(/[-_]+$/, "");
  const digest = createHash("sha256").update(`hub-connect-id\n${localId}`, "utf8").digest("hex").slice(0, 16);
  return stem !== "" ? `${stem}-${digest}` : `c-${digest}`;
}

export function bareStationId(value: string): string {
  const trimmed = value.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1).trim() : trimmed;
}

function normalizeAllowlist(stations: unknown, station: unknown, here?: string): string[] {
  const seen = new Set<string>();
  const collect = (raw: unknown[]) => {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const bare = bareStationId(item);
      if (isHubConnectId(bare)) seen.add(bare);
    }
  };
  if (Array.isArray(stations)) collect(stations);
  if (seen.size === 0 && typeof station === "string") collect([station]);
  if (seen.size === 0 && typeof here === "string") collect([here]);
  return [...seen];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function rawNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeTeam(raw: unknown): { id?: string; name?: string } | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const team = raw as Record<string, unknown>;
  const id = nonEmptyString(team.id);
  const name = nonEmptyString(team.name);
  if (id === undefined && name === undefined) return undefined;
  return { ...(id !== undefined ? { id } : {}), ...(name !== undefined ? { name } : {}) };
}

function normalizeTenantAsTeam(raw: unknown): { id?: string; name?: string } | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const tenant = raw as Record<string, unknown>;
  const id = nonEmptyString(tenant.key) ?? nonEmptyString(tenant.id);
  const name = nonEmptyString(tenant.name);
  if (id === undefined && name === undefined) return undefined;
  return { ...(id !== undefined ? { id } : {}), ...(name !== undefined ? { name } : {}) };
}

function normalizeDescribedTeam(described?: Described | null): { id?: string; name?: string } | undefined {
  if (described == null) return undefined;
  const id = nonEmptyString(described.identity?.teamId) ?? nonEmptyString(described.team);
  const name = nonEmptyString(described.identity?.team);
  if (id === undefined && name === undefined) return undefined;
  return { ...(id !== undefined ? { id } : {}), ...(name !== undefined ? { name } : {}) };
}

function normalizeAutoForHub(raw: unknown): ConnectorConfig | undefined {
  const parsed = autoBindOf(raw).auto;
  if (parsed === undefined) return undefined;
  const tiers: Record<string, ConnectorConfig> = {};
  for (const tier of TIERS) {
    const t = parsed.tiers[tier];
    const model = nonEmptyString(t.model);
    const effort = nonEmptyString(t.effort);
    tiers[tier] = {
      runtime: t.runtime,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  }
  return { decisionModel: parsed.decisionModel, tiers };
}

function normalizeBindForHub(raw: unknown): ConnectorConfig {
  const b = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const auto = normalizeAutoForHub(b.auto);
  const medium = auto !== undefined ? (auto.tiers as Record<string, ConnectorConfig>).medium! : null;
  const runtime = medium !== null ? medium.runtime : (runtimeKind(b.runtime) ?? "claude");
  const model = medium !== null ? nonEmptyString(medium.model) : nonEmptyString(b.model);
  const effort = medium !== null ? nonEmptyString(medium.effort) : nonEmptyString(b.effort);
  const profile = nonEmptyString(b.profile);
  const profiles = Array.isArray(b.profiles)
    ? [...new Set(b.profiles.map(nonEmptyString).filter((x): x is string => x !== undefined))]
    : [];
  return {
    runtime,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(auto === undefined && profile !== undefined ? { profile } : {}),
    ...(auto === undefined && profiles.length > 0 ? { profiles } : {}),
    ...(auto !== undefined ? { auto } : {}),
  };
}

export function hasRequiredCredentials(kind: string, own: unknown): boolean {
  const obj = own !== null && typeof own === "object" && !Array.isArray(own) ? (own as Record<string, unknown>) : {};
  if (kind === "feishu") return rawNonEmpty(obj.appId) !== undefined && rawNonEmpty(obj.appSecret) !== undefined;
  return rawNonEmpty(obj.appToken) !== undefined && rawNonEmpty(obj.botToken) !== undefined;
}

export function describeFromEntry(entry: ConnectorConfig, workspace: string): Described {
  const kind = entry.kind === "feishu" ? "feishu" : "slack";
  const own = entry[kind] !== null && typeof entry[kind] === "object" ? (entry[kind] as Record<string, unknown>) : {};
  const mode = entry.mode === "single-session" ? "single-session" : "multi-session";
  const requireMention = mode === "multi-session" ? true : entry.requireMention !== false;
  const bind = normalizeBindForHub(entry.bind);
  const botName = nonEmptyString(own.botName) ?? "";
  const team = kind === "slack" ? (normalizeTeam(own.team)?.id ?? null) : (normalizeTenantAsTeam(own.tenant)?.id ?? null);
  return {
    kind,
    workspace,
    mode,
    requireMention,
    ...(kind === "slack" && botName !== "" ? { botNameSaid: botName } : {}),
    bind: {
      runtime: bind.runtime,
      ...(typeof bind.model === "string" ? { model: bind.model } : {}),
      ...(typeof bind.effort === "string" ? { effort: bind.effort } : {}),
      ...(bind.auto !== undefined ? { auto: bind.auto } : {}),
    },
    botUserId: "",
    botName,
    identity: null,
    platform: kind === "feishu" && own.domain === "lark" ? "lark" : kind,
    team,
    cards: kind === "slack",
    loginCards: kind === "slack",
    mention: kind === "feishu" ? ['<at user_id="', '"></at>'] : ["<@", ">"],
    link: null,
    has: [],
  };
}

export function hubConfigFromStation(entry: ConnectorConfig, here: string, described?: Described | null): ConnectorConfig {
  const kind = entry.kind === "feishu" ? "feishu" : "slack";
  const own = entry[kind] !== null && typeof entry[kind] === "object" ? (entry[kind] as Record<string, unknown>) : {};
  const isLark = kind === "feishu" && own.domain === "lark";
  const mode = entry.mode === "single-session" ? "single-session" : "multi-session";
  const botName = nonEmptyString(own.botName) ?? nonEmptyString(described?.identity?.botName) ?? nonEmptyString(described?.botName);
  const botImage = nonEmptyString(own.botImage) ?? nonEmptyString(described?.identity?.botImage);
  const team = (kind === "feishu" ? normalizeTenantAsTeam(own.tenant) : undefined)
    ?? normalizeTeam(own.team)
    ?? normalizeDescribedTeam(described);
  const settings = kind === "slack"
    ? {
      ...(botName !== undefined ? { botName } : {}),
      ...(botImage !== undefined ? { botImage } : {}),
      ...(team !== undefined ? { team } : {}),
    }
    : {
      domain: isLark ? "lark" : "feishu",
      threads: own.threads === true,
      directThreads: own.directThreads === true,
      ...(botName !== undefined ? { botName } : {}),
      ...(botImage !== undefined ? { botImage } : {}),
      ...(team !== undefined ? { team } : {}),
    };
  return {
    kind: isLark ? "lark" : kind,
    enabled: false,
    credentials: kind === "slack"
      ? { appToken: rawNonEmpty(own.appToken) ?? "", botToken: rawNonEmpty(own.botToken) ?? "" }
      : { appId: rawNonEmpty(own.appId) ?? "", appSecret: rawNonEmpty(own.appSecret) ?? "" },
    settings,
    bind: normalizeBindForHub(entry.bind),
    mode,
    requireMention: mode === "multi-session" ? true : entry.requireMention !== false,
    autoStation: entry.autoStation === true,
    allowlist: normalizeAllowlist(entry.stations, entry.station, here),
  };
}

export function stationConfigFromHub(raw: ConnectorConfig | null, id: string, workspace: string): ConnectorConfig {
  if (raw == null || !["slack", "feishu", "lark"].includes(raw.kind) || !runtimeKind(raw.bind?.runtime) || raw.enabled !== false) {
    throw new Refused(400, "Export the stopped Hub connector before importing it");
  }
  const kind = raw.kind === "slack" ? "slack" : "feishu";
  const credentials = raw.credentials !== null && typeof raw.credentials === "object" ? (raw.credentials as Record<string, unknown>) : {};
  const settings = raw.settings !== null && typeof raw.settings === "object" ? (raw.settings as Record<string, unknown>) : {};
  const botName = nonEmptyString(settings.botName);
  const botImage = nonEmptyString(settings.botImage);
  const team = normalizeTeam(settings.team);
  const feishuTeam = team ?? normalizeTenantAsTeam(settings.tenant);
  const own = kind === "slack"
    ? {
      appToken: rawNonEmpty(credentials.appToken) ?? "",
      botToken: rawNonEmpty(credentials.botToken) ?? "",
      ...(botName !== undefined ? { botName } : {}),
      ...(botImage !== undefined ? { botImage } : {}),
      ...(team !== undefined ? { team } : {}),
    }
    : {
      appId: rawNonEmpty(credentials.appId) ?? "",
      appSecret: rawNonEmpty(credentials.appSecret) ?? "",
      domain: raw.kind === "lark" || settings.domain === "lark" ? "lark" : "feishu",
      threads: settings.threads === true,
      directThreads: settings.directThreads === true,
      ...(botName !== undefined ? { botName } : {}),
      ...(botImage !== undefined ? { botImage } : {}),
      ...(feishuTeam?.id !== undefined ? { tenant: { key: feishuTeam.id, name: feishuTeam.name ?? "" } } : {}),
    };
  if (!hasRequiredCredentials(kind, own)) throw new Refused(400, "The Hub connector export is missing its credentials");
  const mode = raw.mode === "single-session" ? "single-session" : "multi-session";
  const auto = normalizeAutoForHub(raw.bind.auto);
  const medium = auto !== undefined ? (auto.tiers as Record<string, ConnectorConfig>).medium! : null;
  const runtime = medium !== null ? medium.runtime : raw.bind.runtime;
  const model = medium !== null ? nonEmptyString(medium.model) : nonEmptyString(raw.bind.model);
  const effort = medium !== null ? nonEmptyString(medium.effort) : nonEmptyString(raw.bind.effort);
  const allowlist = normalizeAllowlist(raw.allowlist, undefined);
  return {
    id, workspace, kind, enabled: true, [kind]: own,
    bind: {
      runtime,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(auto !== undefined ? { auto } : {}),
    },
    mode,
    requireMention: mode === "multi-session" ? true : raw.requireMention !== false,
    ...(raw.autoStation === true ? { autoStation: true } : {}),
    ...(raw.autoStation !== true && allowlist.length > 0 ? { stations: allowlist } : {}),
  };
}

/// The thread a slack_api write through the Hub's connector lands in: the one it names, or the one a new message starts
/// (the channel as Slack says it: a person's id given opens their direct message). Null for a read or one in no thread.
export function slackWriteThread(method: unknown, params: any, answer: any): { channel: string; threadTs: string } | null {
  if (typeof method !== "string" || !isSlackWrite(method)) return null;
  const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const named = text(params?.thread_ts);
  const fresh = method === "chat.postMessage" ? text(answer?.ts) : null;
  const channel = (fresh !== null ? text(answer?.channel) : null) ?? text(params?.channel) ?? text(params?.channel_id);
  const threadTs = named ?? fresh;
  return channel !== null && threadTs !== null ? { channel, threadTs } : null;
}

/// A write a chat here made with slack_api took part in its thread (conversations.ts `slackApi`), so what is said there
/// comes to this station: the Hub routes a thread only by its route, and with none drops every reply that does not
/// mention the bot. A route another station holds stays its own; the write itself never fails for the route.
async function routeSlackWrite(client: HubClient, described: Described, connectId: string, args: unknown, answer: unknown): Promise<void> {
  if (described.kind !== "slack" || described.mode === "single-session" || !Array.isArray(args)) return;
  const thread = slackWriteThread(args[0], args[1], answer);
  if (thread === null) return;
  await client.connector({ type: "connect.route", workspace: described.workspace, connectId, ...thread, station: client.station, expectedRev: 0 }).catch(() => undefined);
}

function requireHubConnectId(connectId: string): string {
  const trimmed = connectId.trim();
  if (trimmed === "") throw new Error("Hub connector id is missing");
  return trimmed;
}

export class HubConnectSurface extends RemoteSurface {
  readonly #link: () => HubClient;

  constructor(id: string, known: Known, described: Described, link: () => HubClient, names: NameBook | null) {
    super(id, known, HUB_PEER, described, async (_station, request) => {
      const connectId = requireHubConnectId(known.id);
      const client = link();
      const { workspace, op, args } = request;
      if (op === "download" || (op === "api" && described.kind === "feishu")) {
        const { meta, bytes } = await client.connectorStreams.open(workspace, connectId, op, args);
        if (typeof meta.error === "string") throw new Error(meta.error);
        const answer = { result: meta };
        return op === "download" || "feishuFile" in meta ? withBytes(answer, oneBytes(bytes)) : answer;
      }
      const answer = await client.connector({ type: "connect.call", workspace, connectId, method: op, params: args });
      if (op === "api") await routeSlackWrite(client, described, connectId, args, answer.result?.answer);
      return { result: answer.result };
    }, names);
    this.#link = link;
  }

  #connectId(): string {
    return requireHubConnectId(this.known.id);
  }

  protected override async uploadFiles(files: Attachment[], channel: string, threadTs?: string): Promise<unknown[]> {
    const connectId = this.#connectId();
    const refs: unknown[] = [];
    for (const file of files) {
      const { size } = await stat(file.path);
      if (size > CONNECTOR_FILE_MAX) throw new Error("The Hub connector file exceeds 50 MB");
      const { meta } = await this.#link().connectorStreams.open(this.described.workspace, connectId, "upload",
        [{ name: file.name, mime: mime(file.name), size, channel, ...(this.described.kind === "feishu" && threadTs ? { threadTs } : {}) }], fileBytes(file.path, 0, size));
      if (typeof meta.error === "string") throw new Error(meta.error);
      refs.push(meta);
    }
    return refs;
  }

  override async begin(channel: string, text: string, title?: string, files?: Attachment[], card?: unknown): Promise<{ thread: ThreadRef; ts: string }> {
    const connectId = this.#connectId();
    const result = await super.begin(channel, text, title, files, card);
    const client = this.#link();
    if (typeof result?.thread?.channel !== "string" || typeof result.thread.threadTs !== "string" || typeof result.ts !== "string") {
      throw new Error("The Hub connector returned no thread after posting");
    }
    const route = { type: "connect.route" as const, workspace: this.described.workspace, connectId,
      channel: result.thread.channel, threadTs: result.thread.threadTs };
    try {
      await client.connector({ ...route, station: client.station, expectedRev: 0 });
    } catch (error) {
      const current = await client.connector({ ...route, read: true });
      if (current.station !== client.station) throw error;
    }
    return result;
  }

  async moveRoute(channel: string, threadTs: string, station: string): Promise<void> {
    const connectId = this.#connectId();
    const client = this.#link();
    const route = { type: "connect.route" as const, workspace: this.described.workspace, connectId, channel, threadTs };
    const current = await client.connector({ ...route, read: true });
    if (current.found === true && current.station === station) return;
    if (current.found !== true || current.station !== client.station) throw new Error("This station no longer owns the Hub connector thread");
    try {
      await client.connector({ ...route, station, expectedRev: current.revision });
    } catch (error) {
      if ((await client.connector({ ...route, read: true })).station !== station) throw error;
    }
  }
}

export type FeishuThreadsLane = "chats" | "topics" | "seen";
export type FeishuThreadsCursor = { lane: FeishuThreadsLane; after: string };

const FEISHU_LANES: readonly FeishuThreadsLane[] = ["chats", "topics", "seen"];

const utf8Cmp = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

/// Paginate a normalized Feishu threads snapshot by serialized UTF-8 byte budget and entry count.
export function pageFeishuThreadsSnapshot(
  snap: FeishuThreadsSnapshot | null,
  opts: { lane?: string; after?: string; maxBytes?: number; maxEntries?: number } = {},
): { feishuThreads: FeishuThreadsSnapshot | null; next: FeishuThreadsCursor | null } {
  const lane = opts.lane ?? "";
  const after = opts.after ?? "";
  const startLane = lane === "" || lane === "chats" ? 0 : lane === "topics" ? 1 : lane === "seen" ? 2 : -1;
  if (startLane < 0) throw new Error("Invalid feishuThreads cursor lane");
  if (snap === null) return { feishuThreads: null, next: null };

  const rawBytes = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) ? Math.trunc(opts.maxBytes) : 163_840;
  const budgetBytes = Math.min(196_608, Math.max(8_192, rawBytes));
  const rawEntries = typeof opts.maxEntries === "number" && Number.isFinite(opts.maxEntries) ? Math.trunc(opts.maxEntries) : 500;
  const budgetEntries = Math.min(1_000, Math.max(1, rawEntries));

  const out: FeishuThreadsSnapshot = { chats: {}, topics: {}, seen: {} };
  const laneCounts = [0, 0, 0];
  // Base empty JSON object: {"chats":{},"topics":{},"seen":{}} = 34 UTF-8 bytes.
  let usedBytes = 34;
  let count = 0;
  let hasMore = false;
  let lastLane: FeishuThreadsLane = "chats";
  let lastKey = "";

  for (let li = startLane; li < FEISHU_LANES.length; li += 1) {
    const lname = FEISHU_LANES[li]!;
    const bucket = snap[lname];
    const keys = Object.keys(bucket).sort(utf8Cmp);
    for (const k of keys) {
      if (lane !== "" && li === startLane && utf8Cmp(k, after) <= 0) continue;
      const v = bucket[k]!;
      const addBytes = Buffer.byteLength(JSON.stringify(k)) + 1 + Buffer.byteLength(JSON.stringify(v)) + (laneCounts[li]! > 0 ? 1 : 0);
      if (count >= budgetEntries || (count > 0 && usedBytes + addBytes > budgetBytes)) {
        hasMore = true;
        break;
      }
      if (lname === "seen") out.seen[k] = v as number;
      else out[lname][k] = v as string;
      laneCounts[li]! += 1;
      usedBytes += addBytes;
      count += 1;
      lastLane = lname;
      lastKey = k;
    }
    if (hasMore) break;
  }

  if (count === 0) return { feishuThreads: null, next: null };
  return {
    feishuThreads: out,
    next: hasMore ? { lane: lastLane, after: lastKey } : null,
  };
}
